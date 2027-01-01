import { useCallback, useEffect, useState } from 'react';
import { parseUnits } from 'viem';
import { OfferCard } from './OfferCard.tsx';
import { deployed, isLocal, loadLocal, localSession, noirShieldedAddress, sendWithNoirWallet, testnetSession,
  type LocalConfig, type Role } from './env.ts';
import { dollars, short, zec } from './format.ts';
import * as flow from './lib/protocol.ts';
import { mockUSDAbi } from './lib/mockusd.abi.ts';
import { stillwaterAbi } from './lib/stillwater.abi.ts';

type Books = { offers: flow.Offer[]; wallet: bigint; credit: bigint; zec?: bigint; now: bigint };

async function read(s: flow.Session, local: LocalConfig | undefined, role: Role): Promise<Books> {
  const [offers, wallet, credit, block] = await Promise.all([
    flow.listOffers(s),
    s.publicClient.readContract({ address: s.token, abi: mockUSDAbi, functionName: 'balanceOf', args: [s.account] }),
    s.publicClient.readContract({ address: s.contract, abi: stillwaterAbi, functionName: 'credit', args: [s.account] }),
    s.publicClient.getBlock(),
  ]);
  // Local mode shows the test wallet's ZEC, so the movement is visible without a second app.
  const balance = local ? BigInt((await s.helper.devBalance(role)).zatoshis) : undefined;
  return { offers, wallet, credit, zec: balance, now: block.timestamp };
}

const message = (e: unknown) => {
  const text = e instanceof Error ? e.message : String(e);
  return (e as { shortMessage?: string }).shortMessage ?? text.split('\n')[0];
};

export function App() {
  const [local, setLocal] = useState<LocalConfig>();
  const [role, setRole] = useState<Role>('saver');
  const [session, setSession] = useState<flow.Session>();
  const [books, setBooks] = useState<Books>();
  const [busy, setBusy] = useState('');
  const [log, setLog] = useState<{ ok: boolean; text: string }>();
  const [helperUrl, setHelperUrl] = useState(localStorage.getItem('helperUrl') ?? 'http://127.0.0.1:8787');
  const [helperToken, setHelperToken] = useState(localStorage.getItem('helperToken') ?? '');
  const [destination, setDestination] = useState('');
  const [form, setForm] = useState({ zec: '0.5', price: '100', fee: '2', bond: '20', days: '7' });

  useEffect(() => {
    if (isLocal) loadLocal().then(setLocal, (e) => setLog({ ok: false, text: message(e) }));
  }, []);
  useEffect(() => {
    if (local) setSession(localSession(local, role));
  }, [local, role]);

  const refresh = useCallback(async () => {
    if (session) setBooks(await read(session, local, role));
  }, [session, local, role]);

  useEffect(() => {
    setBooks(undefined);
    refresh().catch((e) => setLog({ ok: false, text: message(e) }));
    const timer = setInterval(() => void refresh().catch(() => {}), isLocal ? 5000 : 15000);
    return () => clearInterval(timer);
  }, [refresh]);

  const run = (label: string, action: () => Promise<string | void>) => {
    setBusy(label);
    setLog(undefined);
    action()
      .then((text) => setLog({ ok: true, text: text ?? `${label}: done` }))
      .catch((e) => setLog({ ok: false, text: `${label}: ${message(e)}` }))
      .finally(() => {
        setBusy('');
        void refresh().catch(() => {});
      });
  };

  const connect = () =>
    run('Connect wallet', async () => {
      localStorage.setItem('helperUrl', helperUrl);
      localStorage.setItem('helperToken', helperToken);
      const s = await testnetSession(helperUrl, helperToken);
      const info = await s.helper.info();
      if (info.network !== 'testnet') throw new Error('Start the helper with --network testnet');
      setSession(s);
      return `Connected. Helper at Zcash testnet block ${info.tip}.`;
    });

  const create = () =>
    run('Create offer', async () => {
      const s = session!;
      const now = (await s.publicClient.getBlock()).timestamp;
      const id = await flow.createOffer(s, {
        zecAmount: parseUnits(form.zec, 8),
        price: parseUnits(form.price, 6),
        fee: parseUnits(form.fee, 6),
        bond: parseUnits(form.bond, 6),
        expiry: now + BigInt(Math.round(Number(form.days) * 86400)),
        zcashBirthday: (await s.helper.info()).tip,
      });
      return `Offer #${id} created.`;
    });

  const zecDestination = async () => {
    if (local) return (await session!.helper.devAddress(role)).address;
    if (!destination) throw new Error('Enter the shielded address the ZEC should go to');
    return destination;
  };
  const fund = local
    ? async (address: string, zatoshis: bigint) => (await session!.helper.devFund(address, Number(zatoshis))).txid
    : sendWithNoirWallet;

  const warp = (seconds: number) =>
    run('Advance the local clock', async () => {
      for (const [method, params] of [['evm_increaseTime', [seconds]], ['evm_mine', []]] as const) {
        await session!.publicClient.request({ method, params } as never);
      }
      return `Local chain time moved ${seconds} s ahead.`;
    });

  const field = (key: keyof typeof form, label: string) => (
    <label>
      {label}
      <input inputMode="decimal" value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })} />
    </label>
  );

  return (
    <main>
      <header className="top">
        <div>
          <h1>Stillwater</h1>
          <p>Get paid a fee for offering your shielded ZEC for sale at your price.</p>
        </div>
        <span className={`mode ${isLocal ? 'local' : ''}`}>
          {isLocal ? 'LOCAL TEST · mock FHE, Zcash regtest, no real funds' : 'BSC testnet + Zcash testnet'}
        </span>
      </header>

      {isLocal && (
        <nav className="roles">
          {(['saver', 'buyer'] as const).map((r) => (
            <button key={r} className={r === role ? 'on' : 'quiet'} disabled={!!busy} onClick={() => setRole(r)}>
              Act as the {r}
            </button>
          ))}
          <span className="spacer" />
          {session && (
            <>
              <button className="quiet" disabled={!!busy} onClick={() => warp(1801)}>+30 min</button>
              <button className="quiet" disabled={!!busy} onClick={() => warp(7 * 86400)}>+7 days</button>
            </>
          )}
        </nav>
      )}

      {!isLocal && !deployed && (
        <p className="banner">
          The contract is not deployed to BSC testnet yet. Run <code>npm run deploy</code> in <code>contracts/</code>, or
          try the full flow locally at <a href="?local">?local</a>.
        </p>
      )}
      {!isLocal && deployed && !session && (
        <section className="panel">
          <h2>Connect</h2>
          <p>
            Start the helper on your machine, then paste the token it prints. Your Zcash keys never leave it. If your browser
            asks to let this page reach apps on your device, click Allow: that is how it talks to the helper.
          </p>
          <code>stillwater-signer serve --network testnet --origin {location.origin}</code>
          <label>
            Helper address
            <input value={helperUrl} onChange={(e) => setHelperUrl(e.target.value)} />
          </label>
          <label>
            Helper token
            <input value={helperToken} onChange={(e) => setHelperToken(e.target.value)} />
          </label>
          <button disabled={!!busy || !helperToken} onClick={connect}>Connect wallet</button>
          <p>
            No helper running? <a href="https://dnxtech.github.io/stillwater/demo/stillwater-demo.mp4">Watch the demo</a>,
            or read <a href="https://github.com/dnxtech/stillwater#run-it-on-testnet">how to run it</a>.
          </p>
        </section>
      )}

      {(busy || log) && (
        <p className={`status ${log && !log.ok ? 'bad' : ''}`} role="status">
          {busy ? `${busy}… Zcash proving and Zama decryption can take a while.` : log?.text}
        </p>
      )}

      {session && books && (
        <>
          <section className="balances">
            <div><dt>Wallet</dt><dd>{dollars(books.wallet)}</dd></div>
            <div><dt>Owed to you</dt><dd>{dollars(books.credit)}</dd></div>
            {books.zec !== undefined && <div><dt>ZEC received</dt><dd>{zec(books.zec)} ZEC</dd></div>}
            <div><dt>Account</dt><dd>{short(session.account)}</dd></div>
            <button disabled={!!busy || books.credit === 0n} onClick={() => run('Withdraw', async () => void (await flow.withdraw(session)))}>
              Withdraw
            </button>
            <button className="quiet" disabled={!!busy}
              onClick={() => run('Get test dollars', async () => void (await flow.mintTestDollars(session, 500_000_000n)))}>
              Get test dollars
            </button>
          </section>

          {!local && (
            <section className="panel row">
              <label>
                Send ZEC you take to
                <input placeholder="utest1…" value={destination} onChange={(e) => setDestination(e.target.value)} />
              </label>
              <button className="quiet" disabled={!!busy}
                onClick={() => run('Read NoirWallet address', async () => setDestination(await noirShieldedAddress()))}>
                Use my NoirWallet address
              </button>
            </section>
          )}

          <section className="panel">
            <h2>Offer your ZEC</h2>
            <div className="fields">
              {field('zec', 'ZEC offered')}
              {field('price', 'Price (test dollars)')}
              {field('fee', 'Fee you earn')}
              {field('bond', 'Bond, each side')}
              {field('days', 'Days to buy')}
            </div>
            <button disabled={!!busy} onClick={create}>Create offer</button>
          </section>

          <section>
            <h2>Offers</h2>
            {books.offers.length === 0 && <p>No offers yet.</p>}
            {books.offers.map((offer) => (
              <OfferCard key={`${offer.id}:${session.account}`} offer={offer} session={session} now={books.now}
                local={!!local} busy={!!busy} run={run} fund={fund} zecDestination={zecDestination} />
            ))}
          </section>
        </>
      )}

      <footer>
        The ZEC sits at an address whose spend key is split in two. Each side posts 8 sealed candidates and the other
        picks one, so a wrong half slips through 1 time in 8 and otherwise costs the cheat their bond. Unaudited, testnet
        only.
      </footer>
    </main>
  );
}
