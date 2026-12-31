/** Zama's mock coprocessor behind the app's `Fhe` interface. Local runs only: nothing is really encrypted. */
import type { Hex } from 'viem';
import type { Fhe } from '../../app/src/lib/fhe.ts';

export function mockFhe(fhevm: any): Fhe {
  return {
    async encrypt(values, contract, user) {
      const input = await fhevm.client.encryptValues({
        values: values.map((value) => ({ type: 'euint256' as const, value })),
        contractAddress: contract,
        userAddress: user,
      });
      return { handles: input.encryptedValues as Hex[], inputProof: input.inputProof as Hex };
    },
    async decrypt(handles, contract, user) {
      const clear: bigint[] = [];
      for (const euint256 of handles) {
        clear.push(await fhevm.helpers.decryptUint256({ euint256, contractAddress: contract, userAddress: user }));
      }
      return clear;
    },
    async decryptPublic(handle) {
      const result = await fhevm.helpers.decryptPublicUint256WithSignatures({ euint256: handle });
      return { value: result.clearValue, proof: result.checkSignaturesArgs.decryptionProof };
    },
  };
}
