/** Builds the two kinds of session the app runs with: local test chains, or the public testnets. */
import { detectEvmProvider, getNoirWallet } from '@noir-wallet/sdk';
import { ZamaSDK } from '@zama-fhe/sdk';
import { bscTestnet as fheBscTestnet } from '@zama-fhe/sdk/chains';
import { createConfig } from '@zama-fhe/sdk/viem';
import { web } from '@zama-fhe/sdk/web';
import {
  createPublicClient, createWalletClient, custom, defineChain, http, type Address, type EIP1193Provider,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { bscTestnet } from 'viem/chains';
import deployment from './deployment.json';
import { localFhe } from './lib/fhe-local.ts';
import { zamaFhe } from './lib/fhe-zama.ts';
import { helperClient } from './lib/helper.ts';
import type { Session } from './lib/protocol.ts';

export type Role = 'saver' | 'buyer';

export type LocalConfig = {
  rpc: string;
  fhe: string;
  contract: Address;
  token: Address;
  helpers: Record<Role, { url: string; token: string }>;
};

export const isLocal = new URLSearchParams(location.search).has('local');
export const deployed = !/^0x0{40}$/.test(deployment.stillwater);

export async function loadLocal(): Promise<LocalConfig> {
  const response = await fetch('/local.json', { cache: 'no-store' });
  if (!response.ok || !response.headers.get('content-type')?.includes('json')) {
    throw new Error('The local backend is not running. In contracts/: ZEBRAD=… npm run local');
  }
  return response.json();
}

/** Hardhat's public test accounts 1 and 2. Worthless anywhere but the local chain. */
export function localSession(config: LocalConfig, role: Role): Session {
  const chain = defineChain({
    id: 31337,
    name: 'Local Hardhat',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [config.rpc] } },
  });
  const account = mnemonicToAccount('test test test test test test test test test test test junk', {
    addressIndex: role === 'saver' ? 1 : 2,
  });
  const helper = config.helpers[role];
  return {
    publicClient: createPublicClient({ chain, transport: http(config.rpc), pollingInterval: 200 }),
    wallet: createWalletClient({ account, chain, transport: http(config.rpc) }),
    account: account.address,
    contract: config.contract,
    token: config.token,
    fhe: localFhe(config.fhe),
    helper: helperClient(helper.url, helper.token),
  };
}

/** NoirWallet's EVM provider if present, else whatever wallet the browser injects. */
export async function testnetSession(helperUrl: string, helperToken: string): Promise<Session> {
  const noir = getNoirWallet()?.ethereum ?? (await detectEvmProvider().catch(() => null));
  const ethereum = (noir ?? (window as { ethereum?: unknown }).ethereum) as EIP1193Provider | undefined;
  if (!ethereum) throw new Error('No browser wallet found');
  const [account] = (await ethereum.request({ method: 'eth_requestAccounts' })) as Address[];
  const wallet = createWalletClient({ account, chain: bscTestnet, transport: custom(ethereum) });
  try {
    await wallet.switchChain({ id: bscTestnet.id });
  } catch {
    await wallet.addChain({ chain: bscTestnet });
    await wallet.switchChain({ id: bscTestnet.id });
  }
  const rpc = 'https://bsc-testnet-rpc.publicnode.com';
  const publicClient = createPublicClient({ chain: bscTestnet, transport: http(rpc) });
  const fheChain = { ...fheBscTestnet, network: rpc };
  const sdk = new ZamaSDK(
    createConfig({ chains: [fheChain], publicClient, walletClient: wallet, ethereum, relayers: { [fheChain.id]: web() } }),
  );
  return {
    publicClient,
    wallet,
    account,
    contract: deployment.stillwater as Address,
    token: deployment.token as Address,
    fhe: zamaFhe(sdk),
    helper: helperClient(helperUrl, helperToken),
  };
}

async function noirZcash() {
  const wallet = getNoirWallet();
  if (!wallet) throw new Error('NoirWallet is not installed in this browser');
  await wallet.zcash.connect();
  return wallet.zcash;
}

/** A shielded send from NoirWallet (testnet mode). Amounts are decimal ZEC strings. */
export async function sendWithNoirWallet(to: string, zatoshis: bigint) {
  const zcash = await noirZcash();
  const amount = `${zatoshis / 100_000_000n}.${(zatoshis % 100_000_000n).toString().padStart(8, '0')}`;
  return zcash.sendTransaction({ to, amount, fundingSource: 'shielded' });
}

export async function noirShieldedAddress() {
  return (await (await noirZcash()).getAddresses()).shielded;
}
