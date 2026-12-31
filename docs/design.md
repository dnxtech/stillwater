# Stillwater: design

Written 2026-12-31, updated after review on 2027-01-01. Defaults taken are listed under Open decisions.

## What it is

A saver is paid a fee in test dollars on BSC testnet. In return the buyer may buy the saver's shielded ZEC at a
set price before a date. The ZEC sits at a Zcash address neither side can spend alone.

## Parts

| Part | Does | Never does |
|---|---|---|
| `contracts/` | Escrows dollars, holds FHE-encrypted key halves, decides who may open which half, settles disputes | Sees a Zcash key, touches ZEC |
| `signer/` (Rust, on the user's machine) | Makes key halves and the joint address, checks the other side, finds the deposit, spends it | Sends its seed anywhere |
| `app/` (web) | Runs the offer flow: wallet, Zama encrypt and decrypt, calls to the local helper | Stores keys |

## Keys

- Spend-authorizing scalar `ask = a + b` (Pallas). `a` is the saver's half, `b` the buyer's.
- Each side makes a per-offer secp256k1 key. ECDH plus chain ID, contract and offer ID gives the shared secret
  `S`. `nk`, `rivk` and all masks derive from `S`.
- Each side posts 8 candidate halves. For candidate `i`: point `X_i = [x_i]G`, a Schnorr proof of knowledge of
  `x_i`, the masked half `y_i = x_i + m_i mod q` (FHE-encrypted), and `keccak256(m_i)`.
- The proof of knowledge is required. Without it a second poster could pick `X = [z]G - (the other side's point)`
  and own the joint address alone.
- The other side picks which candidate stays sealed, after all 8 are posted. The other 7 are opened to them and
  checked. A bad sealed half slips through 1 time in 8.
- Everything derives from one local seed and a per-offer nonce, so one backup recovers every offer.

## Contract states

`Offered → Accepted → Answered → Picked → Active → Exercised | Expired → Settled`

| From | Call | By | To | Money and keys |
|---|---|---|---|---|
| – | `offer` | saver | Offered | saver bond in |
| Offered | `accept` | buyer | Accepted | fee + buyer bond in; buyer's 8 halves |
| Offered | `withdrawOffer` | saver | Closed | saver bond back |
| Accepted | `respond` | saver | Answered | saver's 8 halves; saver picks the buyer's sealed one and may now read the other 7 |
| Answered | `pick` | buyer | Picked | buyer picks the saver's sealed one and may read the other 7; address is fixed |
| Accepted, Answered | `abort` | either, after the step deadline | Closed | everyone refunded (nothing is funded yet) |
| Picked | `confirm` | buyer, after seeing the deposit | Active | fee to saver |
| Picked | `cancel` | saver, after the fund deadline | Cancelled | fee back to buyer; saver may read the buyer's sealed half |
| Active | `exercise` | buyer, before expiry | Exercised | price in; buyer may read the saver's sealed half |
| Active | `expire` | anyone, after expiry | Expired | saver may read the buyer's sealed half |
| Answered, Picked | `dispute` an opened half | its recipient | Disputed | see Disputes |
| Exercised | `settle` | anyone, after the dispute window | Settled | price + saver bond to saver; buyer bond back |
| Expired, Cancelled | `settle` | anyone, after the dispute window | Settled | both bonds back |

Every state has a deadline, and each funded path opens exactly one half.

### Disputes

`dispute(index)` asks Zama's KMS to decrypt one posted half publicly. `resolve` takes the KMS-signed value and
the mask, checks `keccak256(mask)` against the commitment, computes `x = y - m` and checks `[x]G` on chain.

- Who may dispute: the recipient of an opened candidate (the saver from Answered, either side in Picked), or of the
  sealed half after it opens (Exercised, Expired, Cancelled, within the window). The disputer needs an unspent bond.
  The saver's right in Answered matters: the buyer sees there which candidate was sealed, and could otherwise walk
  away from a bad one at no cost and retry until the bad one is sealed. The app checks and disputes by itself after
  `respond` and `pick`.
- Half proven bad: its poster's bond goes to the disputer. Picked: fee back to buyer, offer Closed; if the buyer
  was the cheat, the saver may still read the buyer's sealed half. Exercised: price back to buyer. Expired or
  Cancelled: saver bond back.
- Half proven good (false dispute): the disputer's bond goes to the accused and the earlier state is restored,
  so a false dispute never removes the other side's way to their ZEC.
- Nobody resolves before the resolve deadline: earlier state restored with a fresh window, no penalty, and the
  dispute can be raised again. This is the case where Zama's decryption is down.
- An opened half stays readable by its recipient for good, so the ZEC can be moved long after the offer is settled.
  Only the claim on the other side's bond has a deadline.

Only the fee, price and bonds move on BSC. All payouts are pull payments (`withdraw`).

## Zcash side

- NU8, consensus branch ID `0x42E13092`, Ironwood pool. Amounts and addresses stay shielded.
- The offer records the Zcash height at creation. The helper scans from there with the joint viewing key, so no
  transaction ID is ever posted on BSC.
- The buyer confirms only when **one** payment of at least the offered amount has enough confirmations, and never
  after the expiry. A deposit split into pieces does not count: anyone can send dust to a known address.
- The buyer's app refuses an offer whose scan height is in the future or more than about 15 days old.
- After a half opens, the helper builds, proves, signs and broadcasts the sweep.
- Two chain backends: Zebra JSON-RPC (local regtest) and lightwalletd gRPC (testnet).

## Two run modes

| | local | testnet |
|---|---|---|
| EVM | Hardhat node, Zama **mock** coprocessor | BSC testnet, real Zama |
| Zcash | Zebra regtest, NU8 | public testnet |
| Saver funds with | a helper-held regtest wallet | NoirWallet shielded send (not yet tried; the scripted run used a helper wallet) |
| EVM wallet | Hardhat test keys | injected wallet |

Local mode is labelled on screen as local with mock FHE.

## Limits, stated plainly

- A cheater succeeds 1 time in 8 and otherwise loses their bond, **provided the other side is online to dispute
  within the window**. A buyer who posts a bad sealed half can leave the saver's ZEC stuck (the saver gets the bond,
  not the ZEC). A saver who is away for the whole dispute window gets neither.
- The buyer can decline to confirm at no cost. The saver's ZEC then waits out the fund window before `cancel`.
- The helper's token is as powerful as the key itself: a page holding it could sweep. Give it only to this app.
- An offer needs a matching buyer; there is no order book.
- Zama's KMS is a trust point: it could open both halves. Masks mean it still learns no key without a party's `S`.
- Contract code and helper are unaudited. Testnet only.

## Open decisions (defaults taken)

| Question | Default |
|---|---|
| Bond size | 20 test dollars each side (fee 2, price 100) |
| Windows | step 10 min, fund 30 min, resolve 30 min; dispute 24 h on testnet (`DISPUTE_SECONDS` shortens it for a demo), 10 min locally |
| Confirmations before the buyer confirms | 3 on testnet, 1 locally |
| Stablecoin | own `MockUSD` (free mint) |
| Web hosting | static files; each user runs their own helper |
