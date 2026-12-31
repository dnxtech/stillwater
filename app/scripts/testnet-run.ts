/**
 * Real offers on BSC testnet and Zcash testnet, driven by the app's own flow (`src/lib/protocol.ts`) with the
 * real Zama relayer. Writes every transaction hash to docs/evidence/testnet-run.json and resumes from it.
 *
 * Stand-ins, stated plainly: the EVM keys are throwaway keys read from the environment, and the saver's deposit
 * is sent by a demo wallet inside the helper, not by NoirWallet.
 *
 * Needs two helpers (`serve --network testnet`, one per side, different ports and seed files), the saver's demo
 * wallet funded with TAZ, and:
 *   SAVER_PK=0x… BUYER_PK=0x… SAVER_HELPER=http://127.0.0.1:8790 BUYER_HELPER=http://127.0.0.1:8791 HELPER_TOKEN=…
 *   WALLET_BIRTHDAY=<Zcash height before the wallet was funded>  node scripts/testnet-run.ts
 */
import { ZamaSDK } from '@zama-fhe/sdk';
import { bscTestnet as fheBscTestnet } from '@zama-fhe/sdk/chains';
import { node } from '@zama-fhe/sdk/node';
import { createConfig } from '@zama-fhe/sdk/viem';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, fallback, formatUnits, http, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bscTestnet } from 'viem/chains';
import deployment from '../src/deployment.json' with { type: 'json' };
import { zamaFhe } from '../src/lib/fhe-zama.ts';
import { helperClient, type Helper } from '../src/lib/helper.ts';
import { mockUSDAbi } from '../src/lib/mockusd.abi.ts';
import * as flow from '../src/lib/protocol.ts';

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
};

type Kind = 'buy' | 'expire' | 'cheat';
type Run = {
  kind: Kind;
  id?: string;
  done?: boolean;
  steps: { step: string; chain: 'bsc' | 'zcash'; tx: string; at: string }[];
  address?: string;
  swept?: boolean;
  notes: string[];
};
type State = { network: string; contract: string; token: string; runs: Run[] };

const file = new URL('../../docs/evidence/testnet-run.json', import.meta.url);
mkdirSync(new URL('.', file), { recursive: true });
const state: State = existsSync(file)
  ? (JSON.parse(readFileSync(file, 'utf8')) as State)
  : { network: 'BSC testnet (97) + Zcash testnet', contract: deployment.stillwater, token: deployment.token, runs: [] };
if (state.contract !== deployment.stillwater) throw new Error('The evidence file is for another deployment');
const save = () => writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);

const ZEC = 1_000_000n; // 0.01 TAZ per offer
const usd = (n: number) => BigInt(n) * 1_000_000n;
const birthday = Number(env('WALLET_BIRTHDAY'));
const rpcs = ['https://bsc-testnet-rpc.publicnode.com', 'https://bsc-testnet.drpc.org'];
const transport = fallback(rpcs.map((url) => http(url)));
const publicClient = createPublicClient({ chain: bscTestnet, transport });
const token = env('HELPER_TOKEN');

let current: Run | undefined;
const record = (step: string, chain: 'bsc' | 'zcash', tx: string) => {
  current!.steps.push({ step, chain, tx, at: new Date().toISOString() });
  console.log(`[${current!.kind} #${current!.id ?? '?'}] ${step} ${tx}`);
  save();
};

function side(key: string, helperUrl: string) {
  const account = privateKeyToAccount(env(key) as Hex);
  const wallet = createWalletClient({ account, chain: bscTestnet, transport });
  const write = wallet.writeContract.bind(wallet);
  wallet.writeContract = (async (request: Parameters<typeof write>[0]) => {
    const hash = await write(request);
    record(`${key === 'SAVER_PK' ? 'saver' : 'buyer'}: ${request.functionName}`, 'bsc', hash);
    return hash;
  }) as typeof wallet.writeContract;
  const fheChain = { ...fheBscTestnet, network: rpcs[0] };
  const sdk = new ZamaSDK(
    createConfig({ chains: [fheChain], publicClient, walletClient: wallet, relayers: { [fheChain.id]: node() } }),
  );
  const session: flow.Session = {
    publicClient,
    wallet,
    account: account.address,
    contract: deployment.stillwater as Address,
    token: deployment.token as Address,
    fhe: zamaFhe(sdk),
    helper: helperClient(helperUrl, token),
  };
  return session;
}

const saver = side('SAVER_PK', env('SAVER_HELPER'));
const buyer = side('BUYER_PK', env('BUYER_HELPER'));

/** A helper that posts wrong masked halves, to show the dispute working with the real KMS. */
const cheating: Helper = {
  ...saver.helper,
  async candidates(req) {
    const posted = await saver.helper.candidates(req);
    posted.values = posted.values.map((v) => `0x${(BigInt(v) + 1n).toString(16)}` as const);
    return posted;
  },
};

const wallet = (s: flow.Session, label: string) =>
  ({
    address: async () => (await s.helper.devAddress(label)).address,
    balance: async () => BigInt((await s.helper.devBalance(label, birthday)).zatoshis),
  });
const saverWallet = wallet(saver, 'saver-wallet');
const buyerWallet = wallet(buyer, 'buyer-wallet');

const chainNow = async () => (await publicClient.getBlock()).timestamp;

/** Takes one step of one offer, if a step is possible now. */
async function advance(run: Run): Promise<void> {
  current = run;
  const saverSide = run.kind === 'cheat' ? { ...saver, helper: cheating } : saver;

  if (!run.id) {
    const now = await chainNow();
    // The expiry offer is just long enough to be accepted: two steps and the fund window, plus margin.
    const life = run.kind === 'expire' ? 58n * 60n : 3n * 86400n;
    const id = await flow.createOffer(saverSide, {
      zecAmount: ZEC, price: usd(100), fee: usd(2), bond: usd(20),
      expiry: now + life, zcashBirthday: (await saver.helper.info()).tip,
    });
    run.id = id.toString();
    save();
    return;
  }

  const id = BigInt(run.id);
  const offer = await flow.readOffer(saver, id);
  const past = (await chainNow()) > offer.deadline;

  switch (offer.state) {
    case 'Offered':
      await flow.acceptOffer(buyer, id);
      return;
    case 'Accepted':
      await flow.respond(saverSide, id);
      return;
    case 'Answered': {
      const bad = await flow.verifyOpened(saver, id);
      if (bad.length) throw new Error(`the buyer sent wrong halves: ${bad.join(', ')}`);
      run.notes.push('saver checked the 7 opened buyer halves: all correct');
      await flow.pick(buyer, id);
      return;
    }
    case 'Picked': {
      const bad = await flow.verifyOpened(buyer, id);
      if (bad.length) {
        run.notes.push(`buyer found wrong saver halves: ${bad.join(', ')}`);
        await flow.dispute(buyer, id, bad[0]);
        return;
      }
      if (!run.address) {
        run.address = await flow.jointAddress(saver, id);
        if ((await flow.jointAddress(buyer, id)) !== run.address) throw new Error('the two sides disagree on the address');
        save();
      }
      const seen = await flow.deposit(buyer, id);
      if (BigInt(seen.zatoshis) >= ZEC) {
        if (seen.confirmations >= 3) await flow.confirm(buyer, id, 3);
        return;
      }
      if (!run.steps.some((s) => s.step.startsWith('saver: deposit'))) {
        const { txid } = await saver.helper.devFund(run.address, Number(ZEC), 'saver-wallet', birthday);
        record('saver: deposit 0.01 TAZ to the joint address (helper demo wallet)', 'zcash', txid);
      }
      return;
    }
    case 'Active':
      if (run.kind === 'buy') await flow.exercise(buyer, id);
      else if ((await chainNow()) >= offer.terms.expiry) await flow.expire(saver, id);
      return;
    case 'Exercised':
    case 'Expired': {
      const [session, to, who] = offer.state === 'Exercised'
        ? [buyer, await buyerWallet.address(), 'buyer'] as const
        : [saver, await saverWallet.address(), 'saver'] as const;
      if (!run.swept) {
        if (!(await flow.sealedIsHonest(session, id))) throw new Error('the sealed half is wrong');
        const result = await flow.sweep(session, id, to);
        for (const txid of result.txids) record(`${who}: sweep the joint address`, 'zcash', txid);
        run.notes.push(`${who} opened the other half and swept ${formatUnits(BigInt(result.zatoshis), 8)} TAZ, less the fee`);
        run.swept = true;
        save();
        return;
      }
      if (past) await flow.settle(session, id);
      return;
    }
    case 'Disputed':
      await flow.resolve(buyer, id);
      return;
    case 'Settled':
    case 'Closed':
      for (const s of [saver, buyer]) {
        const credit = await publicClient.readContract({
          address: s.contract, abi: (await import('../src/lib/stillwater.abi.ts')).stillwaterAbi,
          functionName: 'credit', args: [s.account],
        });
        if (credit > 0n) await flow.withdraw(s);
      }
      run.notes.push(`ended ${offer.state}`);
      run.done = true;
      save();
      return;
    default:
      throw new Error(`unexpected state ${offer.state}`);
  }
}

// Test dollars for both sides.
current = { kind: 'buy', steps: [], notes: [] };
for (const s of [saver, buyer]) {
  const have = await publicClient.readContract({ address: s.token, abi: mockUSDAbi, functionName: 'balanceOf', args: [s.account] });
  if (have < usd(500)) await flow.mintTestDollars(s, usd(1000));
}

if (state.runs.length === 0) {
  // The expiry offer goes first: its date keeps running while the others are worked.
  for (const kind of ['expire', 'buy', 'cheat'] as const) state.runs.push({ kind, steps: [], notes: [] });
  save();
}

const failures = new Map<Run, number>();
while (state.runs.some((r) => !r.done)) {
  for (const run of state.runs.filter((r) => !r.done)) {
    try {
      await advance(run);
      failures.delete(run);
    } catch (e) {
      const text = e instanceof Error ? ((e as { shortMessage?: string }).shortMessage ?? e.message) : String(e);
      console.log(`[${run.kind} #${run.id ?? '?'}] not yet: ${text.split('\n').slice(0, 3).join(' | ')}`);
      failures.set(run, (failures.get(run) ?? 0) + 1);
      if (failures.get(run)! > 60) throw new Error(`${run.kind} is stuck: ${text}`);
    }
  }
  await new Promise((r) => setTimeout(r, 20_000));
}

console.log('\nAll runs finished.');
console.log(`buyer demo wallet holds ${formatUnits(await buyerWallet.balance(), 8)} TAZ`);
console.log(`saver demo wallet holds ${formatUnits(await saverWallet.balance(), 8)} TAZ`);
process.exit(0);
