/**
 * Every path of an offer, end to end, on two local chains:
 *   - Zcash: a Zebra regtest node with NU8 active. ZEC really moves, under real consensus rules and proofs.
 *   - BSC side: Hardhat with Zama's MOCK coprocessor. Access control is enforced; nothing is really encrypted.
 * The saver and the buyer each run their own helper with their own seed.
 *
 * Run: ZEBRAD=/path/to/zebrad npm run e2e   (after `cargo build --release` in signer/)
 */
import assert from 'node:assert/strict';
import { network } from 'hardhat';
import type { Fhe } from '../../app/src/lib/fhe.ts';
import type { Helper } from '../../app/src/lib/helper.ts';
import * as flow from '../../app/src/lib/protocol.ts';
import { mockFhe } from './fhe-mock.ts';
import { startZcash } from './local.ts';

const ZEC = 50_000_000n; // 0.5 ZEC in zatoshis
const usd = (n: number) => BigInt(n) * 1_000_000n;
const terms = { zecAmount: ZEC, price: usd(100), fee: usd(2), bond: usd(20) };

const { viem, fhevm } = await network.create();
const publicClient = await viem.getPublicClient();
const clock = await viem.getTestClient();
const [deployer, saverWallet, buyerWallet] = await viem.getWalletClients();
const token = await viem.deployContract('MockUSD');
const contract = await viem.deployContract('Stillwater', [token.address, 600n, 1800n, 600n, 1800n]);
const fhe = mockFhe(fhevm);

const zcash = await startZcash(['saver', 'buyer']);
const [saverHelper, buyerHelper] = zcash.helpers.map((h) => h.client);

const session = (wallet: typeof deployer, helper: Helper, extra: Partial<flow.Session> = {}): flow.Session => ({
  publicClient,
  wallet,
  account: wallet.account.address,
  contract: contract.address,
  token: token.address,
  fhe,
  helper,
  ...extra,
});

const warp = async (seconds: number) => {
  await clock.increaseTime({ seconds });
  await clock.mine({ blocks: 1 });
};
const dollars = async (who: typeof deployer) => token.read.balanceOf([who.account.address]);
const zec = async (helper: Helper, label: string) => BigInt((await helper.devBalance(label)).zatoshis);
const step = (text: string) => console.log(`  - ${text}`);
const state = async (s: flow.Session, id: bigint) => (await flow.readOffer(s, id)).state;

for (const who of [saverWallet, buyerWallet]) {
  await token.write.mint([who.account.address, usd(1000)]);
}

type Cheat = { index: number | 'all'; by?: 'buyer' };

/** A helper that posts masked halves which do not match their points. */
const tamper = (helper: Helper, cheat: Cheat): Helper => ({
  ...helper,
  async candidates(req) {
    const posted = await helper.candidates(req);
    posted.values = posted.values.map((v, i) =>
      cheat.index === 'all' || cheat.index === i ? (`0x${(BigInt(v) + 1n).toString(16)}` as const) : v,
    );
    return posted;
  },
});

async function start(cheat?: Cheat, chooseSaver?: number) {
  const byBuyer = cheat?.by === 'buyer';
  const saver = session(saverWallet, cheat && !byBuyer ? tamper(saverHelper, cheat) : saverHelper, {
    choose: () => 0,
  });
  const buyer = session(buyerWallet, byBuyer ? tamper(buyerHelper, cheat) : buyerHelper, {
    choose: () => chooseSaver ?? 0,
  });
  const now = (await publicClient.getBlock()).timestamp;
  const birthday = (await saverHelper.info()).tip;
  const id = await flow.createOffer(saver, { ...terms, expiry: now + 7n * 86400n, zcashBirthday: birthday });
  await flow.acceptOffer(buyer, id);
  return { id, saver, buyer };
}

/** Offer through to a picked address. Both sides check the other's opened halves as they go. */
async function open(cheat?: Cheat, chooseSaver?: number) {
  const run = await start(cheat, chooseSaver);
  assert.deepEqual(await flow.respond(run.saver, run.id), [], 'the buyer posted honest halves');
  await flow.pick(run.buyer, run.id);
  return run;
}

async function fund(saver: flow.Session, buyer: flow.Session, id: bigint) {
  const address = await flow.jointAddress(saver, id);
  assert.equal(await flow.jointAddress(buyer, id), address, 'both sides derive the same address');
  await saverHelper.devFund(address, Number(ZEC));
  step(`saver sent ${Number(ZEC) / 1e8} ZEC to the joint address ${address.slice(0, 24)}…`);
}

const buyerZec = (await buyerHelper.devAddress('buyer')).address;
const saverZec = (await saverHelper.devAddress('saver')).address;

try {
  console.log('\n1. Buy: the buyer pays and takes the ZEC while the saver does nothing');
  {
    const { id, saver, buyer } = await open();
    assert.deepEqual(await flow.verifyOpened(buyer, id), []);
    // Anyone who knows the address can send dust to it. It must not count, or block the sweep.
    await saverHelper.devFund(await flow.jointAddress(saver, id), 1);
    assert.equal((await flow.deposit(buyer, id)).zatoshis, 1);
    await assert.rejects(flow.confirm(buyer, id, 1), /largest payment/);
    await fund(saver, buyer, id);
    const before = await dollars(saverWallet);
    await flow.confirm(buyer, id, 1);
    step('buyer saw the deposit and confirmed; the 2 dollar fee is owed to the saver');
    await assert.rejects(flow.sweep(saver, id, saverZec), 'the saver cannot read the buyer half');
    await assert.rejects(flow.sweep(buyer, id, buyerZec), 'nor can the buyer read the saver half before paying');

    await flow.exercise(buyer, id);
    const had = await zec(buyerHelper, 'buyer');
    const swept = await flow.sweep(buyer, id, buyerZec);
    const got = (await zec(buyerHelper, 'buyer')) - had;
    step(`buyer paid 100 dollars and swept ${Number(got) / 1e8} ZEC (tx ${swept.txids[0].slice(0, 16)}…)`);
    assert.equal(got, ZEC - 2000n, 'the whole deposit less the Zcash fee');
    assert.equal((await flow.deposit(saver, id)).zatoshis, 1, 'only the unspendable dust is left');

    await warp(601);
    await flow.settle(buyer, id);
    await flow.withdraw(saver);
    await flow.withdraw(buyer);
    assert.equal((await dollars(saverWallet)) - before, usd(2 + 100 + 20), 'fee, price and bond back');
    step('saver received fee + price + bond; buyer received their bond back');
  }

  console.log('\n2. Expire: nobody buys; the saver takes the ZEC back and keeps the fee');
  {
    const { id, saver, buyer } = await open();
    await fund(saver, buyer, id);
    await flow.confirm(buyer, id, 1);
    await warp(7 * 86400);
    await flow.expire(saver, id);
    const had = await zec(saverHelper, 'saver');
    await flow.sweep(saver, id, saverZec);
    const got = (await zec(saverHelper, 'saver')) - had;
    assert.equal(got, ZEC - 2000n);
    step(`saver swept back ${Number(got) / 1e8} ZEC`);
    await warp(601);
    await flow.settle(saver, id);
    assert.equal(await state(saver, id), 'Settled');
  }

  console.log('\n3. Cancel: the buyer never confirms; the saver recovers');
  {
    const { id, saver, buyer } = await open();
    await fund(saver, buyer, id);
    await warp(1801);
    await flow.cancel(saver, id);
    const had = await zec(saverHelper, 'saver');
    await flow.sweep(saver, id, saverZec);
    assert.equal((await zec(saverHelper, 'saver')) - had, ZEC - 2000n);
    await warp(601);
    await flow.settle(saver, id);
    step('saver recovered the ZEC; the buyer got the fee back');
  }

  console.log('\n4. Cheat, caught before funding: the saver posts wrong halves');
  {
    const { id, buyer } = await open({ index: 'all' });
    assert.equal((await flow.verifyOpened(buyer, id)).length, 7);
    assert.equal(await state(buyer, id), 'Disputed', 'picking disputes a wrong half at once');
    await flow.resolve(buyer, id);
    assert.equal(await state(buyer, id), 'Closed');
    step('buyer proved it on chain (KMS decryption + Pallas check) and took the saver bond');
  }

  console.log('\n5. A cheating buyer cannot walk away and retry: the saver disputes as soon as halves open');
  {
    const { id, saver } = await start({ index: 2, by: 'buyer' });
    assert.deepEqual(await flow.respond(saver, id), [2]);
    assert.equal(await state(saver, id), 'Disputed');
    await flow.resolve(saver, id);
    assert.equal(await state(saver, id), 'Closed');
    step('saver proved it before the buyer picked and took the buyer bond');
  }

  console.log('\n6. Cheat that survives the check (1 in 8, forced here): the sealed half is wrong');
  {
    const { id, saver, buyer } = await open({ index: 4 }, 4);
    assert.deepEqual(await flow.verifyOpened(buyer, id), [], 'the seven opened halves are fine');
    await fund(saver, buyer, id);
    await flow.confirm(buyer, id, 1);
    // Empty what earlier paths owe the buyer, so only this offer's money is measured.
    await flow.withdraw(buyer);
    const before = await dollars(buyerWallet);
    await flow.exercise(buyer, id);
    assert.equal(await flow.sealedIsHonest(buyer, id), false);
    await assert.rejects(flow.sweep(buyer, id, buyerZec), /dispute it/);
    await flow.dispute(buyer, id, 4);
    await flow.resolve(buyer, id);
    await flow.withdraw(buyer);
    assert.equal((await dollars(buyerWallet)) - before, usd(20 + 20), 'price refunded, both bonds to the buyer');
    step('buyer got the price back plus the saver bond');
  }

  console.log('\nAll six paths passed. Zcash: regtest NU8. BSC side: Hardhat with MOCK FHE.');
} finally {
  zcash.stop();
}
