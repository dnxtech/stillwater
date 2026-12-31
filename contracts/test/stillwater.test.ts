import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BOND, BUYER, DISPUTE, FEE, FUND, PRICE, RESOLVE, SAVER, STEP, State, party, setup, usd,
} from './helpers.js';

describe('the three demo paths', () => {
  it('buy: the buyer pays and only then can read the saver half', async () => {
    const t = await setup();
    const { id, s } = await t.active();
    assert.equal(await t.credit(t.saver), FEE);
    await assert.rejects(t.open(id, SAVER, 3, t.buyer.account.address));

    await t.mine(await t.contract.write.exercise([id], { account: t.buyer.account }));
    assert.equal(await t.open(id, SAVER, 3, t.buyer.account.address), s.values[3]);
    // The saver does not get the buyer's half on this path.
    await assert.rejects(t.open(id, BUYER, 5, t.saver.account.address));

    await assert.rejects(t.contract.write.settle([id]), /TooEarly/);
    await t.warp(DISPUTE + 1n);
    await t.mine(await t.contract.write.settle([id]));
    await t.drained({ saver: FEE + PRICE + BOND, buyer: BOND });
  });

  it('expire: the saver gets the buyer half and keeps the fee', async () => {
    const t = await setup();
    const { id, b } = await t.active();
    await assert.rejects(t.contract.write.expire([id]), /TooEarly/);
    await t.warp(7n * 24n * 3600n);
    await assert.rejects(t.contract.write.exercise([id], { account: t.buyer.account }), /TooLate/);
    await t.mine(await t.contract.write.expire([id]));
    assert.equal(await t.open(id, BUYER, 5, t.saver.account.address), b.values[5]);
    await assert.rejects(t.open(id, SAVER, 3, t.buyer.account.address));
    await t.warp(DISPUTE + 1n);
    await t.mine(await t.contract.write.settle([id]));
    await t.drained({ saver: FEE + BOND, buyer: BOND });
  });

  it('cancel: an unconfirmed deposit returns the fee and opens the buyer half to the saver', async () => {
    const t = await setup();
    const { id, b } = await t.picked();
    await assert.rejects(t.contract.write.cancel([id], { account: t.saver.account }), /TooEarly/);
    await t.warp(FUND + 1n);
    await assert.rejects(t.contract.write.confirm([id], { account: t.buyer.account }), /TooLate/);
    await t.mine(await t.contract.write.cancel([id], { account: t.saver.account }));
    assert.equal(await t.open(id, BUYER, 5, t.saver.account.address), b.values[5]);
    await t.warp(DISPUTE + 1n);
    await t.mine(await t.contract.write.settle([id]));
    await t.drained({ saver: BOND, buyer: FEE + BOND });
  });
});

describe('cut and choose', () => {
  it('opens the seven unsealed candidates to the other side and keeps the sealed one closed', async () => {
    const t = await setup();
    const { id, s, b } = await t.picked();
    for (let i = 0; i < 8; i++) {
      if (i !== 3) assert.equal(await t.open(id, SAVER, i, t.buyer.account.address), s.values[i]);
      if (i !== 5) assert.equal(await t.open(id, BUYER, i, t.saver.account.address), b.values[i]);
    }
    await assert.rejects(t.open(id, SAVER, 3, t.buyer.account.address));
    await assert.rejects(t.open(id, BUYER, 5, t.saver.account.address));
    await assert.rejects(t.open(id, SAVER, 0, t.stranger.account.address));
    await assert.rejects(t.dispute(id, 3, t.buyer.account), /BadCandidate/);
    await assert.rejects(t.dispute(id, 0, t.stranger.account), /NotYourCall/);
  });
});

describe('disputes', () => {
  it('a bad saver half found on exercise refunds the price and takes the saver bond', async () => {
    const t = await setup();
    const s = party('saver', 3);
    const { id } = await t.active(s);
    await t.mine(await t.contract.write.exercise([id], { account: t.buyer.account }));
    await assert.rejects(t.dispute(id, 3, t.saver.account), /NotYourCall/);
    await t.dispute(id, 3, t.buyer.account);
    await assert.rejects(t.contract.write.settle([id]), /WrongState/);
    await t.resolve(id, SAVER, 3, s);
    assert.equal(await t.state(id), State.Closed);
    await t.drained({ saver: FEE, buyer: PRICE + 2n * BOND });
  });

  it('a bad buyer half found on expiry takes the buyer bond', async () => {
    const t = await setup();
    const b = party('buyer', 5);
    const { id } = await t.active(party('saver'), b);
    await t.warp(7n * 24n * 3600n);
    await t.mine(await t.contract.write.expire([id]));
    await t.dispute(id, 5, t.saver.account);
    await t.resolve(id, BUYER, 5, b);
    await t.drained({ saver: FEE + 2n * BOND, buyer: 0n });
  });

  it('a bad opened saver candidate voids the offer and never gives the saver the buyer half', async () => {
    const t = await setup();
    const s = party('saver', 1);
    const { id } = await t.picked(s);
    await t.dispute(id, 1, t.buyer.account);
    await t.resolve(id, SAVER, 1, s);
    assert.equal(await t.state(id), State.Closed);
    await assert.rejects(t.open(id, BUYER, 5, t.saver.account.address));
    await t.drained({ saver: 0n, buyer: FEE + 2n * BOND });
  });

  it('a bad opened buyer candidate voids the offer and still lets the saver recover a deposit', async () => {
    const t = await setup();
    const b = party('buyer', 0);
    const { id } = await t.picked(party('saver'), b);
    await t.dispute(id, 0, t.saver.account);
    await t.resolve(id, BUYER, 0, b);
    assert.equal(await t.open(id, BUYER, 5, t.saver.account.address), b.values[5]);
    await t.drained({ saver: 2n * BOND, buyer: FEE });
  });

  it('a false dispute costs the disputer their bond and leaves the offer standing', async () => {
    const t = await setup();
    const { id, s } = await t.picked();
    await t.dispute(id, 0, t.buyer.account);
    await t.resolve(id, SAVER, 0, s);
    assert.equal(await t.state(id), State.Picked);
    assert.equal(await t.credit(t.saver), BOND);
    await assert.rejects(t.dispute(id, 1, t.buyer.account), /NoBond/);
    // The saver's way out is intact.
    await t.warp(FUND + STEP + 1n);
    await t.mine(await t.contract.write.cancel([id], { account: t.saver.account }));
    await t.warp(DISPUTE + 1n);
    await t.mine(await t.contract.write.settle([id]));
    await t.drained({ saver: 2n * BOND, buyer: FEE });
  });

  it('a false dispute after exercise still pays the saver', async () => {
    const t = await setup();
    const { id, s } = await t.active();
    await t.mine(await t.contract.write.exercise([id], { account: t.buyer.account }));
    await t.dispute(id, 3, t.buyer.account);
    await t.resolve(id, SAVER, 3, s);
    await t.warp(1n);
    await t.mine(await t.contract.write.settle([id]));
    await t.drained({ saver: FEE + PRICE + 2n * BOND, buyer: 0n });
  });

  it('accepts only the committed mask and the posted candidates', async () => {
    const t = await setup();
    const s = party('saver', 1);
    const { id } = await t.picked(s);
    await t.dispute(id, 1, t.buyer.account);
    await assert.rejects(t.resolve(id, SAVER, 1, s, s.masks[1] + 1n), /BadMask/);
    await assert.rejects(t.resolve(id, SAVER, 1, party('buyer'), s.masks[1]), /BadCandidate/);
  });

  it('lapses without penalty when no decryption arrives', async () => {
    const t = await setup();
    const { id } = await t.active();
    await t.mine(await t.contract.write.exercise([id], { account: t.buyer.account }));
    await t.dispute(id, 3, t.buyer.account);
    await assert.rejects(t.contract.write.lapse([id]), /TooEarly/);
    await t.warp(RESOLVE + 1n);
    await t.mine(await t.contract.write.lapse([id]));
    // The window starts again, so an outage does not use up the buyer's only chance.
    await assert.rejects(t.contract.write.settle([id]), /TooEarly/);
    await t.dispute(id, 3, t.buyer.account);
    await t.warp(RESOLVE + 1n);
    await t.mine(await t.contract.write.lapse([id]));
    await t.warp(DISPUTE + 1n);
    await t.mine(await t.contract.write.settle([id]));
    await t.drained({ saver: FEE + PRICE + BOND, buyer: BOND });
  });

  it('lets the saver catch a bad buyer candidate before the buyer picks', async () => {
    const t = await setup();
    const b = party('buyer', 0);
    const id = await t.offer();
    await t.accept(id, b);
    await assert.rejects(t.dispute(id, 0, t.saver.account), /WrongState/);
    await t.respond(id, party('saver'), 5);
    await assert.rejects(t.dispute(id, 0, t.buyer.account), /WrongState/);
    await assert.rejects(t.dispute(id, 5, t.saver.account), /BadCandidate/);
    await t.dispute(id, 0, t.saver.account);
    await t.resolve(id, BUYER, 0, b);
    assert.equal(await t.state(id), State.Closed);
    await t.drained({ saver: 2n * BOND, buyer: FEE });
  });
});

describe('after the fact', () => {
  it('takes no fee for an option that is already past its date', async () => {
    const t = await setup();
    const id = await t.offer(STEP * 2n + FUND + 120n);
    await t.accept(id, party('buyer'));
    await t.respond(id, party('saver'), 5);
    await t.mine(await t.contract.write.pick([id, 3], { account: t.buyer.account }));
    // A false dispute that lapses late stretches the step past the expiry.
    await t.warp(FUND - 1n);
    await t.dispute(id, 0, t.buyer.account);
    await t.warp(RESOLVE + 1n);
    await t.mine(await t.contract.write.lapse([id]));
    await assert.rejects(t.contract.write.confirm([id], { account: t.buyer.account }), /TooLate/);
  });

  it('records which sealed half was opened and lists each wallet’s offers', async () => {
    const t = await setup();
    const { id } = await t.active();
    const opened = async () => (await t.contract.read.getOffer([id])).slice(1).map((s: any) => s.sealedOpen);
    assert.deepEqual(await opened(), [false, false]);
    await t.mine(await t.contract.write.exercise([id], { account: t.buyer.account }));
    await t.warp(DISPUTE + 1n);
    await t.mine(await t.contract.write.settle([id]));
    assert.deepEqual(await opened(), [true, false]);
    assert.deepEqual(await t.contract.read.offersOf([t.saver.account.address]), [id]);
    assert.deepEqual(await t.contract.read.offersOf([t.buyer.account.address]), [id]);
    assert.deepEqual(await t.contract.read.offersOf([t.stranger.account.address]), []);
  });
});

describe('before funding', () => {
  it('lets the saver withdraw an unaccepted offer', async () => {
    const t = await setup();
    const id = await t.offer();
    await assert.rejects(t.contract.write.withdrawOffer([id], { account: t.buyer.account }), /NotYourCall/);
    await t.mine(await t.contract.write.withdrawOffer([id], { account: t.saver.account }));
    await t.drained({ saver: BOND, buyer: 0n });
  });

  it('refunds both sides when a step stalls', async () => {
    for (const stall of ['respond', 'pick'] as const) {
      const t = await setup();
      const id = await t.offer();
      await t.accept(id, party('buyer'));
      if (stall === 'pick') await t.respond(id, party('saver'), 5);
      await assert.rejects(t.contract.write.abort([id], { account: t.buyer.account }), /TooEarly/);
      await t.warp(STEP + 1n);
      await t.mine(await t.contract.write.abort([id], { account: t.buyer.account }));
      await t.drained({ saver: BOND, buyer: FEE + BOND });
    }
  });

  it('refuses short-dated or malformed offers and the saver buying their own', async () => {
    const t = await setup();
    await assert.rejects(t.offer(100n), /BadTerms/);
    const id = await t.offer();
    await t.mine(await t.token.write.mint([t.saver.account.address, usd(100)]));
    const p = party('buyer');
    const enc = await t.encrypt(p.values, t.saver.account.address);
    await assert.rejects(
      t.contract.write.accept(
        [id, `0x02${'22'.repeat(64)}`, p.candidates as never, '0x', enc.handles as never, enc.proof],
        { account: t.saver.account },
      ),
      /NotYourCall/,
    );
  });
});
