/**
 * Runs the funded part of an offer against the real Zama contracts on BSC testnet without sending anything:
 * real relayer encryption of eight 256-bit values per side, then `eth_simulateV1` over live chain state.
 * No key, no funds, no transaction. Public decryption is not covered; that needs a real transaction.
 *
 * Run from app/ after `npx hardhat build` in contracts/:  node scripts/simulate-testnet.ts
 */
import { ZamaSDK } from '@zama-fhe/sdk';
import { bscTestnet as fheBscTestnet } from '@zama-fhe/sdk/chains';
import { node } from '@zama-fhe/sdk/node';
import { createConfig } from '@zama-fhe/sdk/viem';
import { readFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, encodeDeployData, encodeFunctionData, getContractAddress,
  http, parseEther, toHex, type Abi, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { bscTestnet } from 'viem/chains';

const rpc = process.env.RPC_URL ?? 'https://bsc-testnet-rpc.publicnode.com';
const publicClient = createPublicClient({ chain: bscTestnet, transport: http(rpc) });
const [deployer, saver, buyer] = [0, 1, 2].map(() => privateKeyToAccount(generatePrivateKey()));
const fheChain = { ...fheBscTestnet, network: rpc };
const sdk = new ZamaSDK(createConfig({
  chains: [fheChain],
  publicClient,
  walletClient: createWalletClient({ account: saver, chain: bscTestnet, transport: http(rpc) }),
  relayers: { [fheChain.id]: node() },
}));

const artifact = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../contracts/artifacts/contracts/${name}.sol/${name}.json`, import.meta.url), 'utf8')) as
    { abi: Abi; bytecode: Hex };
const token = artifact('MockUSD');
const stillwater = artifact('Stillwater');
const tokenAt = getContractAddress({ from: deployer.address, nonce: 0n });
const at = getContractAddress({ from: deployer.address, nonce: 1n });

const usd = (n: number) => BigInt(n) * 1_000_000n;
const card = `0x02${'11'.repeat(64)}` as Hex;
const candidates = { points: Array<bigint>(16).fill(1n), commitments: Array<Hex>(8).fill(toHex(1n, { size: 32 })) };
const proofs = toHex(new Uint8Array(512));

async function encrypted(user: Address) {
  const started = Date.now();
  const input = await sdk.encrypt({
    values: Array.from({ length: 8 }, (_, i) => ({ type: 'euint256' as const, value: (1n << 254n) + BigInt(i) })),
    contractAddress: at,
    userAddress: user,
  });
  console.log(`relayer encrypted 8 x euint256 in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  return [input.encryptedValues as Hex[], input.inputProof] as const;
}

const call = (from: Address, functionName: string, args: unknown[], to = at, abi = stillwater.abi) => ({
  label: functionName,
  account: from,
  to,
  data: encodeFunctionData({ abi, functionName, args }),
});
const deploy = (label: string, code: { abi: Abi; bytecode: Hex }, args: unknown[]) => ({
  label,
  account: deployer.address,
  data: encodeDeployData({ abi: code.abi, bytecode: code.bytecode, args }),
});

const now = (await publicClient.getBlock()).timestamp;
const terms = { zecAmount: 1_000_000n, price: usd(100), fee: usd(2), bond: usd(20), expiry: now + 7n * 86400n, zcashBirthday: 1 };
const [buyerHandles, buyerProof] = await encrypted(buyer.address);
const [saverHandles, saverProof] = await encrypted(saver.address);

const calls = [
  deploy('deploy MockUSD', token, []),
  deploy('deploy Stillwater', stillwater, [tokenAt, 600n, 1800n, 600n, 1800n]),
  call(deployer.address, 'mint', [saver.address, usd(1000)], tokenAt, token.abi),
  call(deployer.address, 'mint', [buyer.address, usd(1000)], tokenAt, token.abi),
  call(saver.address, 'approve', [at, usd(1000)], tokenAt, token.abi),
  call(buyer.address, 'approve', [at, usd(1000)], tokenAt, token.abi),
  call(saver.address, 'offer', [terms, card]),
  call(buyer.address, 'accept', [1n, card, candidates, proofs, buyerHandles, buyerProof]),
  call(saver.address, 'respond', [1n, candidates, proofs, saverHandles, saverProof, 5]),
  call(buyer.address, 'pick', [1n, 3]),
  call(buyer.address, 'confirm', [1n]),
  call(buyer.address, 'exercise', [1n]),
  call(buyer.address, 'dispute', [1n, 3]),
];

const [block] = await publicClient.simulateBlocks({
  blocks: [{
    calls: calls.map(({ label, ...c }) => c),
    stateOverrides: [deployer, saver, buyer].map((a) => ({ address: a.address, balance: parseEther('10') })),
  }],
});
let failed = 0;
block.calls.forEach((result, i) => {
  if (result.status !== 'success') failed++;
  console.log(`${result.status === 'success' ? 'ok  ' : 'FAIL'} ${calls[i].label.padEnd(18)} gas ${result.gasUsed}` +
    (result.status === 'success' ? '' : `  ${result.error?.message.split('\n')[0]}`));
});
console.log(failed ? `${failed} calls failed` : 'all calls succeeded against the live chain-97 Zama contracts (simulated)');
process.exit(failed ? 1 : 0);
