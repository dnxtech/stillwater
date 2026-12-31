/**
 * The web app's local backend: a Hardhat chain with Zama's MOCK coprocessor, a Zebra regtest chain with
 * NU8, and one helper each for saver and buyer. Nothing here is real money and nothing is really encrypted.
 *
 * Run: ZEBRAD=/path/to/zebrad npm run local    then, in app/: npm run dev   and open /?local
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { network } from 'hardhat';
import { mockFhe } from './fhe-mock.ts';
import { startZcash } from './local.ts';

const APP_ORIGIN = process.env.APP_ORIGIN ?? 'http://localhost:5173';
const PORT = Number(process.env.BRIDGE_PORT ?? 8546);

const { viem, fhevm, provider } = await network.create();
const [, saver, buyer] = await viem.getWalletClients();
const token = await viem.deployContract('MockUSD');
const contract = await viem.deployContract('Stillwater', [token.address, 600n, 1800n, 600n, 1800n]);
for (const who of [saver, buyer]) await token.write.mint([who.account.address, 1000_000_000n]);
const fhe = mockFhe(fhevm);
const zcash = await startZcash(['saver', 'buyer'], { origin: APP_ORIGIN });

const json = (value: unknown) => JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? v.toString() : v));

async function handle(path: string, body: any): Promise<unknown> {
  if (path === '/rpc') {
    try {
      const result = await provider.request({ method: body.method, params: body.params });
      return { jsonrpc: '2.0', id: body.id, result };
    } catch (e: any) {
      return { jsonrpc: '2.0', id: body.id, error: { code: e.code ?? -32000, message: e.message, data: e.data } };
    }
  }
  if (path === '/fhe/encrypt') return fhe.encrypt(body.values.map(BigInt), body.contract, body.user);
  if (path === '/fhe/decrypt') return fhe.decrypt(body.handles, body.contract, body.user);
  if (path === '/fhe/public') return fhe.decryptPublic(body.handle);
  throw new Error('unknown path');
}

const server = createServer((request, response) => {
  const headers = {
    'content-type': 'application/json',
    'access-control-allow-origin': APP_ORIGIN,
    'access-control-allow-headers': 'content-type',
    'access-control-allow-private-network': 'true',
  };
  const reply = (status: number, value: unknown) => response.writeHead(status, headers).end(json(value));
  // Only the local app, and only by a local name, may drive the test chain.
  const host = request.headers.host ?? '';
  const origin = request.headers.origin;
  if (![`127.0.0.1:${PORT}`, `localhost:${PORT}`].includes(host) || (origin && origin !== APP_ORIGIN)) {
    return reply(403, { error: 'not allowed' });
  }
  if (request.method === 'OPTIONS') return response.writeHead(204, headers).end();
  let text = '';
  request.on('data', (chunk) => {
    text += chunk;
    if (text.length > 1_000_000) request.destroy();
  });
  request.on('end', async () => {
    try {
      reply(200, await handle(request.url ?? '', JSON.parse(text || '{}')));
    } catch (e) {
      reply(400, { error: e instanceof Error ? e.message : String(e) });
    }
  });
});

const publicDir = fileURLToPath(new URL('../../app/public', import.meta.url));
const config = `${publicDir}/local.json`;
mkdirSync(publicDir, { recursive: true });
server.listen(PORT, '127.0.0.1', () => {
  writeFileSync(
    config,
    json({
      rpc: `http://127.0.0.1:${PORT}/rpc`,
      fhe: `http://127.0.0.1:${PORT}/fhe`,
      contract: contract.address,
      token: token.address,
      helpers: {
        saver: { url: zcash.helpers[0].url, token: zcash.helpers[0].token },
        buyer: { url: zcash.helpers[1].url, token: zcash.helpers[1].token },
      },
    }),
  );
  console.log(`Local backend ready. In app/: npm run dev, then open ${APP_ORIGIN}/?local`);
});

const quit = () => {
  zcash.stop();
  rmSync(config, { force: true });
  process.exit(0);
};
process.on('SIGINT', quit);
process.on('SIGTERM', quit);
