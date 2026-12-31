// Records the demo video: drives the real web app in headless Chrome, narrates with macOS `say`, and joins the
// shots with ffmpeg. Scenes of the app are the LOCAL mode (mock FHE, Zcash regtest), and the page says so.
// The testnet scene lists the transactions in docs/evidence/testnet-run.json.
//
// Needs `npm run local` (contracts/) and `npm run dev` (app/) running.  Run: node scripts/record-demo.mjs
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const APP = process.env.APP ?? 'http://localhost:5173';
const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const FFMPEG = process.env.FFMPEG
  ?? (existsSync('/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg') ? '/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg' : 'ffmpeg');
const out = join(root, 'docs/demo');
const work = mkdtempSync(join(tmpdir(), 'stillwater-video-'));
mkdirSync(out, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ a very small DevTools client

const PORT = 9333;
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${join(work, 'chrome')}`,
  '--no-first-run', '--hide-scrollbars', 'about:blank'], { stdio: 'ignore' });
process.on('exit', () => chrome.kill('SIGKILL'));

let page;
for (let i = 0; i < 100 && !page; i++) {
  await sleep(200);
  page = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json())
    .then((l) => l.find((t) => t.type === 'page')).catch(() => undefined);
}
if (!page) throw new Error('Chrome did not start');
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((ok, no) => { socket.onopen = ok; socket.onerror = no; });
let next = 0;
const waiting = new Map();
socket.onmessage = (m) => {
  const data = JSON.parse(m.data);
  if (data.id) { waiting.get(data.id)?.(data); waiting.delete(data.id); }
};
const cdp = (method, params = {}) => new Promise((ok, no) => {
  const id = ++next;
  waiting.set(id, (d) => (d.error ? no(new Error(`${method}: ${d.error.message}`)) : ok(d.result)));
  socket.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression) => {
  const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};
await cdp('Page.enable');
await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1.5, mobile: false });

// ------------------------------------------------------------------ driving the page

const driver = `
  window.press = async (label) => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let button;
    for (let i = 0; i < 300 && !button; i++) {
      button = [...document.querySelectorAll('button')].find((b) => b.textContent.startsWith(label) && !b.disabled);
      if (!button) await sleep(100);
    }
    if (!button) throw new Error('no enabled button: ' + label + ' | ' + document.querySelector('.status')?.textContent);
    button.click();
    await sleep(200);
    for (let i = 0; i < 1800; i++) {
      const s = document.querySelector('.status')?.textContent ?? '';
      if (!s.includes('can take a while')) { await sleep(900); return s; }
      await sleep(100);
    }
    throw new Error(label + ' is still busy');
  };
  // Test only: makes the saver's helper post wrong halves, to show the dispute.
  const real = window.fetch;
  window.cheat = false;
  window.fetch = async (url, init) => {
    const response = await real(url, init);
    if (!window.cheat || !String(url).endsWith('/candidates')) return response;
    const body = await response.json();
    body.values = body.values.map((v) => '0x' + (BigInt(v) + 1n).toString(16));
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };`;

const press = async (...labels) => {
  for (const label of labels) console.log(`    ${label} -> ${await evaluate(`press(${JSON.stringify(label)})`)}`);
};
/** Puts the newest offer card in view, with the status line above it. */
const showCard = () => evaluate(`(() => { const c = document.querySelector('.offer'); if (c) scrollTo(0, c.getBoundingClientRect().top + scrollY - 190); })()`);
const top = () => evaluate('scrollTo(0, 0)');

const shots = [];
/** One shot, held for as long as its narration. */
async function shot(narration, caption = narration) {
  const n = shots.length;
  await evaluate(`(() => {
    document.getElementById('caption')?.remove();
    const d = document.createElement('div');
    d.id = 'caption';
    d.textContent = ${JSON.stringify(caption)};
    d.style.cssText = 'position:fixed;left:0;right:0;bottom:0;padding:16px 60px;background:rgba(12,26,32,.93);color:#fff;font:19px/1.4 system-ui;text-align:center;z-index:99';
    document.body.append(d);
  })()`);
  await sleep(250);
  const png = await cdp('Page.captureScreenshot', { format: 'png' });
  const image = join(work, `${n}.png`);
  writeFileSync(image, Buffer.from(png.data, 'base64'));
  const audio = join(work, `${n}.aiff`);
  execFileSync('say', ['-v', 'Samantha', '-r', '178', '-o', audio, narration]);
  const seconds = Number(execFileSync('afinfo', [audio]).toString().match(/estimated duration: ([\d.]+)/)[1]) + 0.8;
  shots.push({ image, audio, seconds });
  console.log(`  shot ${n} (${seconds.toFixed(1)}s)`);
  await evaluate(`document.getElementById('caption')?.remove()`);
}

const html = async (body) => {
  const doc = `<!doctype html><meta charset="utf-8"><body style="margin:0;background:#f4f7f7;color:#14222b;font:22px/1.5 system-ui">
    <div style="padding:56px 90px">${body}</div></body>`;
  await cdp('Page.navigate', { url: `data:text/html;charset=utf-8,${encodeURIComponent(doc)}` });
  await sleep(500);
};
const h1 = (t) => `<h1 style="font:600 52px/1.15 Georgia,serif;margin:0 0 24px">${t}</h1>`;

// ------------------------------------------------------------------ the story

await html(`${h1('Stillwater')}<p style="font-size:32px;max-width:900px">Get paid a fee for offering your shielded ZEC for sale at your price.</p>
  <p style="color:#5b6b73;margin-top:40px">Zcash shielded pool &nbsp;+&nbsp; Zama FHE on BNB Chain</p>`);
await shot('If you hold shielded Zcash and would sell some at a price above today’s, that willingness earns you nothing, unless you hand your coins to a custodian. Stillwater pays you a fee for it.', 'A willingness to sell higher should earn something, without giving up custody.');

await html(`${h1('One address, two halves')}
  <p>The ZEC sits at a shielded address whose spend key is split: <b>ask = a + b</b>. Neither side can spend alone.</p>
  <p>A contract on BNB Chain holds each half <b>encrypted</b> and decides who may open which one.</p>
  <table style="margin-top:20px;border-collapse:collapse;font-size:22px">
    <tr><td style="padding:8px 40px 8px 0"><b>The buyer buys</b></td><td>the buyer gets the saver’s half, the saver gets the price</td></tr>
    <tr><td style="padding:8px 40px 8px 0"><b>The date passes</b></td><td>the saver gets the buyer’s half, and keeps the fee</td></tr>
    <tr><td style="padding:8px 40px 8px 0"><b>A half is wrong</b></td><td>proved on chain, the cheat loses a bond</td></tr></table>`);
await shot('The Zcash sits at a shielded address whose spending key is split in two. A contract on B N B Chain holds each half encrypted, and opens exactly one: to the buyer if they buy, or back to the saver if the date passes.', 'The contract opens exactly one half, to exactly one side.');

await cdp('Page.navigate', { url: `${APP}/?local` });
await sleep(1500);
await evaluate(driver);
await evaluate(`press('Get test dollars')`);
await top();
await shot('This is the app, running locally, with a mock of the encryption and a private Zcash test chain. The saver offers half a Zcash at a price of one hundred test dollars, for a two dollar fee.', 'Local mode: mock FHE, Zcash regtest. The saver sets amount, price and fee.');

await press('Create offer', 'Act as the buyer', 'Accept as buyer');
await showCard();
await shot('The buyer accepts, paying the fee into escrow, and posts eight encrypted candidates for their half of the key.', 'The buyer pays the fee into escrow and posts 8 encrypted candidate halves.');

await press('Act as the saver', 'Check buyer and post', 'Act as the buyer', 'Check saver and pick');
await showCard();
await shot('Each side seals one of the other’s eight candidates and opens the other seven to check them. A wrong half slips through one time in eight, and otherwise costs the cheat their bond.', 'Cut and choose: 7 of 8 are opened and checked, 1 stays sealed.');

await press('Act as the saver', 'Check their 7', 'Show the joint address');
await showCard();
await shot('Both sides now derive the same shielded address on their own machines. The saver funds it with one ordinary shielded payment. Nothing about the split key is visible to the wallet that sends it.', 'Both sides derive the same shielded address. One ordinary payment funds it.');

await press('Send ZEC', 'Act as the buyer', 'Check their 7', 'Check the deposit', 'Confirm deposit');
await showCard();
await shot('The buyer sees the deposit with the shared viewing key, and confirms. The fee goes to the saver.', 'The buyer sees the deposit and confirms. The saver earns the fee.');

await press('Buy for');
await press('Take the ZEC');
await top();
await shot('Later the buyer decides to buy. They pay the price, the contract opens the saver’s half, and the buyer moves the Zcash by themselves. The saver can be offline the whole time.', 'The buyer pays, opens the saver’s half and takes the ZEC. The saver can be offline.');

await press('Act as the saver', 'Create offer', 'Act as the buyer', 'Accept as buyer', 'Act as the saver');
await evaluate('window.cheat = true');
await press('Check buyer and post');
await evaluate('window.cheat = false');
await press('Act as the buyer', 'Check saver and pick');
await showCard();
await shot('Now a cheating saver posts wrong halves. The buyer’s app notices when the seven open, and disputes at once. Zama’s network decrypts one half publicly.', 'A cheating saver: the buyer’s app finds wrong halves and disputes.');
await press('Resolve with the KMS proof');
await showCard();
await shot('The contract checks it against its curve point on chain, refunds the buyer, and gives them the cheat’s bond.', 'The contract checks the curve point on chain. The cheat loses the bond.');

const evidence = join(root, 'docs/evidence/testnet-run.json');
if (existsSync(evidence)) {
  const { contract, runs } = JSON.parse(readFileSync(evidence, 'utf8'));
  const pick = (kind, names) => {
    const run = runs.find((r) => r.kind === kind);
    return (run?.steps ?? []).filter((s) => names.some((n) => s.step.includes(n)));
  };
  const rows = [
    ...pick('buy', ['offer', 'deposit', 'confirm', 'exercise', 'sweep']),
    ...pick('expire', ['expire', 'sweep']),
    ...pick('cheat', ['dispute', 'resolve']),
  ];
  await html(`${h1('On the public testnets')}<p style="font-size:18px;margin:0 0 14px">Stillwater at <code>${contract}</code>, BSC testnet. Real Zama encryption, real Zcash testnet.</p>
    <table style="border-collapse:collapse;font:15px/1.7 ui-monospace,Menlo,monospace">${rows.map((r) => `<tr>
    <td style="padding-right:18px">${r.chain === 'bsc' ? 'BSC' : 'Zcash'}</td><td style="padding-right:18px">${r.step.replace(' (helper demo wallet)', '')}</td>
    <td style="color:#0d6e6e">${r.tx.slice(0, 26)}…</td></tr>`).join('')}</table>`);
  await shot('The same flow has run on the public testnets, with real Zama encryption and real shielded Zcash: a purchase, an expiry, and a dispute. Every transaction hash is in the repository. The deposit there was sent by a test wallet inside the helper.', 'Real transactions on BSC testnet and Zcash testnet. The deposit came from a helper test wallet.');
}

await html(`${h1('Honest limits')}
  <ul style="max-width:960px"><li>A cheat succeeds 1 time in 8, if the other side is online to dispute the rest.</li>
  <li>An offer needs a matching buyer.</li><li>Zama’s key network is a trust point. The code is unaudited. Testnet only.</li></ul>
  <p style="margin-top:36px;font-size:28px">Earn on your ZEC while it stays shielded, with no custodian and no bridge.</p>`);
await shot('The limits, plainly: a cheat still works one time in eight, offers need a matching buyer, and the code is unaudited. But your Zcash earns while it stays shielded, with no custodian and no bridge.', 'Unaudited, testnet only. No custodian, no bridge.');

// ------------------------------------------------------------------ joining

const parts = shots.map((s, i) => {
  const part = join(work, `part${i}.mp4`);
  execFileSync(FFMPEG, ['-y', '-loglevel', 'error', '-loop', '1', '-i', s.image, '-i', s.audio, '-t', String(s.seconds),
    '-vf', 'scale=1920:1080,format=yuv420p', '-r', '25', '-c:v', 'libx264', '-tune', 'stillimage', '-af', 'apad',
    '-c:a', 'aac', '-ar', '48000', '-ac', '2', part]);
  return part;
});
writeFileSync(join(work, 'list.txt'), parts.map((p) => `file '${p}'`).join('\n'));
const video = join(out, 'stillwater-demo.mp4');
execFileSync(FFMPEG, ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', join(work, 'list.txt'), '-c', 'copy', video]);
console.log(`\n${video}: ${Math.round(shots.reduce((a, s) => a + s.seconds, 0))} seconds`);
socket.close();
chrome.kill('SIGKILL');
await sleep(500);
rmSync(work, { recursive: true, force: true });
process.exit(0);
