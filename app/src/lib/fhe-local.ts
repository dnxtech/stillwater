import type { Hex } from 'viem';
import type { Fhe } from './fhe.ts';

/** LOCAL ONLY: forwards to the mock coprocessor in `contracts/scripts/local-demo.ts`. Nothing is encrypted. */
export function localFhe(url: string): Fhe {
  async function call<T>(path: string, body: unknown): Promise<T> {
    const response = await fetch(`${url}/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body, (_, v) => (typeof v === 'bigint' ? v.toString() : v)),
    });
    const reply = (await response.json()) as T & { error?: string };
    if (!response.ok) throw new Error(`Mock FHE: ${reply.error ?? response.status}`);
    return reply;
  }
  return {
    encrypt: (values, contract, user) =>
      call<{ handles: Hex[]; inputProof: Hex }>('encrypt', { values, contract, user }),
    decrypt: async (handles, contract, user) =>
      (await call<string[]>('decrypt', { handles, contract, user })).map(BigInt),
    decryptPublic: async (handle) => {
      const r = await call<{ value: string; proof: Hex }>('public', { handle });
      return { value: BigInt(r.value), proof: r.proof };
    },
  };
}
