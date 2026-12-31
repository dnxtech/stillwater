import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import vectors from './pallas-vectors.json' with { type: 'json' };
import { Q } from './helpers.js';

describe('PallasCheck', async () => {
  const { viem } = await network.create();
  const harness = await viem.deployContract('PallasHarness');
  const check = (k: bigint, x: bigint, y: bigint) => harness.read.isMulBase([k, x, y]);

  it('agrees with the Rust curve on every vector', async () => {
    for (const v of vectors) assert.equal(await check(BigInt(v.k), BigInt(v.x), BigInt(v.y)), true, v.k);
  });

  it('rejects a wrong scalar, a wrong point and the identity', async () => {
    const [g, two] = vectors;
    assert.equal(await check(BigInt(g.k) + 1n, BigInt(g.x), BigInt(g.y)), false);
    assert.equal(await check(BigInt(g.k), BigInt(two.x), BigInt(two.y)), false);
    assert.equal(await check(0n, 0n, 0n), false);
    assert.equal(await check(Q, BigInt(g.x), BigInt(g.y)), false);
  });
});
