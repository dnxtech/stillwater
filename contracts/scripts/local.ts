/** Starts the local Zcash chain and helper processes that the end-to-end run and local demo use. */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { closeSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { helperClient } from '../../app/src/lib/helper.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
export const SIGNER = process.env.SIGNER ?? join(root, 'signer/target/release/stillwater-signer');
export const ZEBRAD = process.env.ZEBRAD ?? 'zebrad';
const RPC_PORT = Number(process.env.REGTEST_RPC_PORT ?? 18232);

export async function until<T>(what: string, run: () => Promise<T>, seconds = 120): Promise<T> {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    try {
      return await run();
    } catch (error) {
      if (Date.now() > end) throw new Error(`${what} did not start: ${String(error)}`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

/**
 * A Zebra regtest node (NU8 from block 1) plus one helper per name, each with its own seed.
 * The first name's helper owns the mining address, so it is the one that can fund deposits.
 */
export async function startZcash(names: string[], opts: { dir?: string; basePort?: number; origin?: string } = {}) {
  const dir = opts.dir ?? join(tmpdir(), `stillwater-${process.pid}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const processes: ChildProcess[] = [];
  let exited = '';
  const start = (file: string, args: string[], log: string) => {
    const out = openSync(join(dir, log), 'w');
    const child = spawn(file, args, { stdio: ['ignore', out, out] });
    closeSync(out);
    child.on('error', (e) => (exited = `${file}: ${e.message}`));
    child.on('exit', (code) => (exited ||= `${file} exited with code ${code}; see ${join(dir, log)}`));
    processes.push(child);
  };
  const stop = () => {
    for (const p of processes) p.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  };
  process.on('exit', () => processes.forEach((p) => p.kill('SIGKILL')));

  const seed = (name: string) => join(dir, `${name}.seed`);
  const config = execFileSync(SIGNER, ['devnet-config', '--rpc-port', String(RPC_PORT), '--seed-file', seed(names[0])]);
  writeFileSync(join(dir, 'zebrad.toml'), config);
  start(ZEBRAD, ['-c', join(dir, 'zebrad.toml'), 'start'], 'zebrad.log');

  const helpers = names.map((name, i) => {
    const port = (opts.basePort ?? 8787) + i;
    const token = `local-${name}-${process.pid}`;
    start(
      SIGNER,
      ['serve', '--network', 'regtest', '--rpc', `http://127.0.0.1:${RPC_PORT}`, '--port', String(port),
        '--token', token, '--seed-file', seed(name), '--origin', opts.origin ?? 'http://localhost:5173'],
      `${name}.log`,
    );
    const url = `http://127.0.0.1:${port}`;
    return { url, token, client: helperClient(url, token) };
  });
  await until('zebrad and the helpers', async () => {
    if (exited) return exited;
    await Promise.all(helpers.map((h) => h.client.info()));
  });
  if (exited) throw new Error(exited);
  return { helpers, stop, dir };
}
