import { ZamaSDK } from '@zama-fhe/sdk';
import type { Address, Hex } from 'viem';
import type { Fhe } from './fhe.ts';

/** The real Zama relayer on BSC testnet, through `@zama-fhe/sdk`. */
export function zamaFhe(sdk: ZamaSDK): Fhe {
  return {
    async encrypt(values, contract, user) {
      const input = await sdk.encrypt({
        values: values.map((value) => ({ type: 'euint256' as const, value })),
        contractAddress: contract,
        userAddress: user,
      });
      return { handles: input.encryptedValues as Hex[], inputProof: input.inputProof };
    },
    async decrypt(handles, contract) {
      // The wallet signs one permit; after that only this browser learns the values.
      await sdk.permits.grantPermit([contract]);
      const clear = await sdk.decryption.decryptValues(
        handles.map((encryptedValue) => ({ encryptedValue, contractAddress: contract as Address })),
      );
      return handles.map((handle) => clear[handle] as bigint);
    },
    async decryptPublic(handle) {
      const result = await sdk.decryption.decryptPublicValues([handle]);
      return { value: result.clearValues[handle] as bigint, proof: result.decryptionProof };
    },
  };
}
