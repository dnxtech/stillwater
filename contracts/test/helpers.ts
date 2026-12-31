import assert from 'node:assert/strict';
import { network } from 'hardhat';
import { encodeAbiParameters, keccak256, toHex, type Address, type Hex } from 'viem';
import vectors from './pallas-vectors.json' with { type: 'json' };

export const Q = 0x40000000000000000000000000000000224698fc0994a8dd8c46eb2100000001n;
export const SAVER = 0;
export const BUYER = 1;
export const State = {
  None: 0, Offered: 1, Accepted: 2, Answered: 3, Picked: 4, Active: 5,
  Exercised: 6, Expired: 7, Cancelled: 8, Disputed: 9, Settled: 10, Closed: 11,
} as const;

export const usd = (n: number) => BigInt(n) * 1_000_000n;
export const FEE = usd(2);
export const PRICE = usd(100);
export const BOND = usd(20);
export const STEP = 600n;
export const FUND = 1800n;
export const DISPUTE = 600n;
export const RESOLVE = 1800n;
const CARD = `0x02${'11'.repeat(64)}` as Hex;

const hash = (label: string) => BigInt(keccak256(toHex(label)));
const word = (v: bigint) => encodeAbiParameters([{ type: 'uint256' }], [v]);

export type Party = {
  halves: bigint[];
  masks: bigint[];
  values: bigint[];
  candidates: { points: readonly bigint[]; commitments: readonly Hex[] };
};

/** Eight real Pallas candidates. `bad` posts a masked value that does not match its point. */
export function party(label: 'saver' | 'buyer', bad?: number): Party {
  const rows = vectors.slice(label === 'saver' ? 0 : 2, label === 'saver' ? 8 : 10);
  const halves = rows.map((r) => BigInt(r.k));
  const masks = rows.map((_, i) => hash(`${label}-mask-${i}`) % Q);
  const values = halves.map((x, i) => (x + masks[i] + (i === bad ? 1n : 0n)) % Q);
  return {
    halves,
    masks,
    values,
    candidates: {
      points: rows.flatMap((r) => [BigInt(r.x), BigInt(r.y)]),
      commitments: masks.map((m) => keccak256(word(m))),
    },
  };
}

export async function setup() {
  const { viem, fhevm } = await network.create();
  const client = await viem.getPublicClient();
  const test = await viem.getTestClient();
  const [saver, buyer, stranger] = await viem.getWalletClients();
  const token = await viem.deployContract('MockUSD');
  const contract = await viem.deployContract('Stillwater', [token.address, STEP, FUND, DISPUTE, RESOLVE]);

  const mine = async (hash: Hex) => {
    const receipt = await client.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, 'success');
    return receipt;
  };
  for (const who of [saver, buyer]) {
    await mine(await token.write.mint([who.account.address, usd(1000)]));
    await mine(await token.write.approve([contract.address, usd(1000)], { account: who.account }));
  }

  const warp = async (seconds: bigint) => {
    await test.increaseTime({ seconds: Number(seconds) });
    await test.mine({ blocks: 1 });
  };
  const now = async () => (await client.getBlock()).timestamp;

  const encrypt = async (values: bigint[], user: Address) => {
    const input = await fhevm.client.encryptValues({
      values: values.map((value) => ({ type: 'euint256' as const, value })),
      contractAddress: contract.address,
      userAddress: user,
    });
    return { handles: input.encryptedValues as Hex[], proof: input.inputProof as Hex };
  };

  const open = async (id: bigint, role: number, index: number, as: Address) =>
    fhevm.helpers.decryptUint256({
      euint256: await contract.read.halfHandle([id, role, index]),
      contractAddress: contract.address,
      userAddress: as,
    });

  const offer = async (life = 7n * 24n * 3600n) => {
    const terms = {
      zecAmount: 1_000_000n, price: PRICE, fee: FEE, bond: BOND,
      expiry: (await now()) + life, zcashBirthday: 100,
    };
    await mine(await contract.write.offer([terms, CARD], { account: saver.account }));
    return contract.read.offerCount();
  };

  const accept = async (id: bigint, p: Party) => {
    const enc = await encrypt(p.values, buyer.account.address);
    await mine(await contract.write.accept(
      [id, CARD, p.candidates as never, '0x', enc.handles as never, enc.proof],
      { account: buyer.account },
    ));
  };

  const respond = async (id: bigint, p: Party, buyerSealed: number) => {
    const enc = await encrypt(p.values, saver.account.address);
    await mine(await contract.write.respond(
      [id, p.candidates as never, '0x', enc.handles as never, enc.proof, buyerSealed],
      { account: saver.account },
    ));
  };

  /** Runs the offer up to a fixed address: saver's candidate 3 and buyer's candidate 5 stay sealed. */
  const picked = async (s = party('saver'), b = party('buyer')) => {
    const id = await offer();
    await accept(id, b);
    await respond(id, s, 5);
    await mine(await contract.write.pick([id, 3], { account: buyer.account }));
    return { id, s, b };
  };

  const active = async (s = party('saver'), b = party('buyer')) => {
    const run = await picked(s, b);
    await mine(await contract.write.confirm([run.id], { account: buyer.account }));
    return run;
  };

  const dispute = async (id: bigint, index: number, account: typeof saver.account) =>
    mine(await contract.write.dispute([id, index], { account }));

  /** What anyone can do once a half is publicly decryptable. */
  const resolve = async (id: bigint, accused: number, index: number, p: Party, mask = p.masks[index]) => {
    const result = await fhevm.helpers.decryptPublicUint256WithSignatures({
      euint256: await contract.read.halfHandle([id, accused, index]),
    });
    return mine(await contract.write.resolve(
      [id, result.clearValue, result.checkSignaturesArgs.decryptionProof, p.candidates as never, mask],
      { account: stranger.account },
    ));
  };

  const state = async (id: bigint) => (await contract.read.getOffer([id]))[0].state;
  const credit = (who: { account: { address: Address } }) => contract.read.credit([who.account.address]);

  /** Once an offer is over, every unit in the contract is owed to someone, and paying out empties it. */
  const drained = async (expected: { saver: bigint; buyer: bigint }) => {
    const got = { saver: await credit(saver), buyer: await credit(buyer) };
    assert.deepEqual(got, expected);
    assert.equal(await token.read.balanceOf([contract.address]), got.saver + got.buyer);
    for (const who of [saver, buyer]) await mine(await contract.write.withdraw({ account: who.account }));
    assert.equal(await token.read.balanceOf([contract.address]), 0n);
  };

  return {
    viem, client, contract, token, saver, buyer, stranger, mine, warp, now, encrypt, open,
    offer, accept, respond, picked, active, dispute, resolve, state, credit, drained,
  };
}
