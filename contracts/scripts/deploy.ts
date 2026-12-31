/**
 * Deploys to BSC testnet and writes the addresses the web app reads. Needs a throwaway key with a little tBNB.
 *
 * Run: DEPLOYER_PK=0x… npm run deploy
 */
import { writeFileSync } from 'node:fs';
import { network } from 'hardhat';

const { viem } = await network.create('bscTestnet');
const publicClient = await viem.getPublicClient();
if ((await publicClient.getChainId()) !== 97) throw new Error('not BSC testnet');

// 10 min per step, 30 min to fund and confirm, 30 min to resolve. The dispute window is a day by default,
// because whoever is given a half must be online within it to claim a bad one; a demo can shorten it.
const disputeSeconds = BigInt(process.env.DISPUTE_SECONDS ?? 86400);
const token = await viem.deployContract('MockUSD');
console.log(`MockUSD    ${token.address}`);
const contract = await viem.deployContract('Stillwater', [token.address, 600n, 1800n, disputeSeconds, 1800n]);
console.log(`Stillwater ${contract.address}`);

writeFileSync(
  new URL('../../app/src/deployment.json', import.meta.url),
  `${JSON.stringify({ stillwater: contract.address, token: token.address }, null, 2)}\n`,
);
