import fhevm from '@fhevm/hardhat-plugin-v3';
import nodeTestRunner from '@nomicfoundation/hardhat-node-test-runner';
import hardhatViem from '@nomicfoundation/hardhat-viem';
import { configVariable, defineConfig } from 'hardhat/config';

export default defineConfig({
  plugins: [hardhatViem, nodeTestRunner, fhevm],
  networks: {
    // Only `npm run deploy` uses this. The key is read from the environment at that moment, never stored.
    bscTestnet: {
      type: 'http',
      url: 'https://bsc-testnet-rpc.publicnode.com',
      chainId: 97,
      accounts: [configVariable('DEPLOYER_PK')],
    },
  },
  solidity: {
    version: '0.8.28',
    settings: { evmVersion: 'cancun', viaIR: true, optimizer: { enabled: true, runs: 200 } },
  },
});
