import type { Address, Hex } from 'viem';

/**
 * The three things the flow asks of Zama. The testnet app answers them with the real relayer
 * (`fhe-zama.ts`); local runs answer them with Zama's mock coprocessor.
 */
export interface Fhe {
  /** Encrypts 256-bit values for `contract`, to be sent by `user`. */
  encrypt(values: bigint[], contract: Address, user: Address): Promise<{ handles: Hex[]; inputProof: Hex }>;
  /** A private decryption of handles `user` has been allowed to read. */
  decrypt(handles: Hex[], contract: Address, user: Address): Promise<bigint[]>;
  /** A KMS-signed public decryption of a handle the contract has made decryptable. */
  decryptPublic(handle: Hex): Promise<{ value: bigint; proof: Hex }>;
}
