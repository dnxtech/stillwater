# Stillwater

Get paid a fee for offering your shielded ZEC for sale at your price.

A buyer pays you a fee in stablecoins today. In return they may buy your shielded ZEC at a set price before a date.
If they buy, you get the price. If they do not, you keep the fee and take your ZEC back. (In finance terms: a
physically settled covered call.)

Built for the BNB Privacy Hackathon, Shielded Labs x NoirWallet ZEC track.

## Status

| | State |
|---|---|
| Purchase, expiry, caught cheat on **BSC testnet + Zcash testnet** | Done, with real Zama encryption and real shielded TAZ: [transaction hashes](docs/proof-of-flow.md) |
| Cancel and two more cheating paths | Run end to end locally (Zcash **regtest** with NU8, Zama's **mock** coprocessor) |
| Web app in testnet mode | Checked in a headless browser with a throwaway-key wallet: offer, accept, respond, pick, decrypt |
| Saver's deposit | Sent by a demo wallet inside the helper. The app's **Send with NoirWallet** button has **not** been tried with the wallet |
| Contracts on BSC testnet | Stillwater [`0x484518c5…4ebdae`](https://testnet.bscscan.com/address/0x484518c5709392589bc5d0de771e9071df4ebdae), MockUSD [`0x0b22a5d6…9010d0`](https://testnet.bscscan.com/address/0x0b22a5d612be9db2673af5e8b8261190b9a010d0) |
| Hosted web app | <https://dnxtech.github.io/stillwater/> (needs a helper running on your own machine) |
| Audit | None. Testnet only |

Demo video: [watch](https://dnxtech.github.io/stillwater/demo/stillwater-demo.mp4) (also in [docs/demo](docs/demo/stillwater-demo.mp4)). Its app scenes are local mode (mock encryption, private Zcash chain);
its transaction table is from the public testnets.

## How it works

The saver's ZEC sits at a shielded address whose spend key is split in two: `ask = a + b`. Neither side can spend
alone. A contract on BNB Chain holds each half **encrypted** (Zama FHE) and decides who may open which one:

| Outcome | Who gets the other half | Money |
|---|---|---|
| Buyer buys | Buyer, so the buyer takes the ZEC | Saver gets the price |
| Date passes | Saver, so the saver takes the ZEC back | Saver keeps the fee |
| Buyer never confirms the deposit | Saver | Buyer gets the fee back |

The contract cannot read the halves, so it cannot check them when they are posted. Instead each side posts **8**
candidates, and the other side picks one to stay sealed. The other 7 are opened and checked at once. A wrong opened half is
proved on chain (Zama decrypts it publicly, the contract checks it against its curve point) and the cheater loses
their bond. **A cheat therefore succeeds 1 time in 8**, and otherwise costs the bond, as long as the other side is
online to dispute before the deadline.

**Not for real funds as designed.** The spend key here is two random halves, not derived from a seed phrase. On
23 December 2026 the [Zcash Foundation advised against building anything new on FROST](https://zfnd.org/frost-on-zcash-stop-new-deployments-and-move-funds-out-of-frost-multisigs),
because the planned post-quantum recovery does not work for FROST's keys, which have no seed phrase either.
Stillwater does not use FROST, but we expect the same limit: ZEC held at a Stillwater address may not be recoverable
after that upgrade.

The full design, the state table and the limits are in the
[design document](docs/design.md).

```
contracts/   Solidity: escrow, encrypted halves, disputes. Hardhat tests, local backend, deploy script
signer/      Rust helper on your machine: keys, joint address, deposit detection, sweep
app/         React web app. app/src/lib/protocol.ts is the whole offer flow
```

## Run it locally

No accounts, keys or funds needed. Requirements:

- Node 22 or later (built with 26)
- Rust 1.92 or later
- Zebra 8.0.1, for the local Zcash chain: `cargo install zebrad --version 8.0.1 --locked` (a long build)

```bash
(cd signer && cargo build --release)
```

```bash
(cd contracts && npm ci)
```

```bash
(cd app && npm ci)
```

**Every path, in the terminal** (about a minute):

```bash
(cd contracts && npm run e2e)
```

**The web app.** Start the local backend and leave it running:

```bash
(cd contracts && npm run local)
```

Then, in a second terminal:

```bash
(cd app && npm run dev)
```

Open <http://localhost:5173/?local>. The page is labelled **LOCAL TEST**. Walk through one purchase:

1. As the **saver**: Create offer.
2. As the **buyer**: Accept as buyer.
3. Saver: Check buyer and post my halves.
4. Buyer: Check saver and pick.
5. Saver: Check their 7 opened halves → Show the joint address → Send ZEC.
6. Buyer: Check their 7 opened halves → Check the deposit → Confirm deposit.
7. Buyer: Buy → Take the ZEC. The "ZEC received" figure goes up.

For the expiry path, stop after step 6, press **+7 days**, then as the saver: Expire → Take my ZEC back.

If `zebrad` or the helper is not where the scripts look, set `ZEBRAD=/path/to/zebrad` and
`SIGNER=/path/to/stillwater-signer`.

## Tests

```bash
(cd contracts && npm test)
```

```bash
(cd signer && cargo test)
```

The two tests that need more are ignored by default: `ZEBRAD=… cargo test --test regtest -- --ignored` (spends a
split-key note on a real Zebra node) and `cargo test --test testnet -- --ignored` (reads public testnet blocks).

To check the contract against the live Zama contracts on BSC testnet without sending anything:

```bash
(cd contracts && npx hardhat build) && (cd app && node scripts/simulate-testnet.ts)
```

## Run it on testnet

The contracts are deployed and the app already points at them (`app/src/deployment.json`). What you need, all free:

| Need | For | Source |
|---|---|---|
| A wallet with about 0.001 tBNB per offer | Gas, for saver and buyer | BNB testnet faucet |
| TAZ: the offered amount plus the send fee | The saver's deposit | <https://faucet.testnet.valargroup.dev> or <https://fauzec.com> |
| NoirWallet in testnet mode (Developer Settings) | The saver's shielded send | NoirWallet |

1. Build the helper and start it (each side runs their own). It prints a token:

   ```bash
   signer/target/release/stillwater-signer serve --network testnet --origin http://localhost:5173
   ```

2. `(cd app && npm run dev)`, open <http://localhost:5173>, paste the token, connect the wallet.

   Or use the hosted app, <https://dnxtech.github.io/stillwater/>: start the helper with
   `--origin https://dnxtech.github.io` instead, and click **Allow** when the browser asks to let the page reach apps on
   your device.

To try both sides on one machine, give the second helper `--port 8788 --seed-file ~/.stillwater/buyer.seed` and use a
second browser profile.

Send the deposit as **one** payment. The helper reads only the Ironwood pool (a faucet send lands there), and whether
a NoirWallet send does has not been checked: **try a tiny amount first** (offer that amount and use "Check the
deposit").

**Back up `~/.stillwater/seed`.** Every offer's key material derives from it; without it you cannot take your ZEC.

**The scripted run** behind the proof of flow drives a purchase, an expiry and a caught cheat through the app's own
flow, and resumes if stopped. It is [`app/scripts/testnet-run.ts`](app/scripts/testnet-run.ts); its header lists the
variables it needs.

**Deploying your own copy:** `(cd contracts && DEPLOYER_PK=0x… npm run deploy)` with a throwaway testnet key. The
dispute window defaults to 24 hours; the deployed demo copy uses `DISPUTE_SECONDS=600`.

## Integrating

**The flow** is one TypeScript module with no UI in it, [`app/src/lib/protocol.ts`](app/src/lib/protocol.ts). Give it
a session and call it:

```ts
const session = { publicClient, wallet, account, contract, token, fhe: zamaFhe(sdk), helper: helperClient(url, token) };
const id = await createOffer(session, { zecAmount, price, fee, bond, expiry, zcashBirthday });
// buyer: acceptOffer(session, id) · saver: respond(session, id) · buyer: pick(session, id)
// both:  verifyOpened(session, id) · saver: jointAddress(session, id), then fund it from any Zcash wallet
// buyer: confirm(session, id, 3), exercise(session, id), sweep(session, id, myZecAddress)
```

**A Zcash wallet** only has to send to an ordinary unified address. Nothing about the split key is visible to it, so
NoirWallet needs no change.

**Another app** can talk to the helper over HTTP: `POST` JSON to `127.0.0.1:8787` with `Authorization: Bearer <token>`
from the one allowed origin. The routes are in [`signer/src/server.rs`](signer/src/server.rs).

**Another contract or frontend** reads offers with `getOffer(id)` and follows the events in
[`contracts/contracts/Stillwater.sol`](contracts/contracts/Stillwater.sol).

After changing a contract, regenerate the app's ABIs with `scripts/abi.sh`.

## More

- [Submission note: problem, ZEC use case, value to BNB Chain](docs/submission.md)
- [Proof of flow: every testnet transaction](docs/proof-of-flow.md)
