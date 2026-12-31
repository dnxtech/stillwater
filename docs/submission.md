# Stillwater: submission note

**Problem.** Someone holding shielded ZEC who would sell some at a price above today's gets nothing for that
willingness unless they hand the coins to a custodian or wrap them onto a public chain.

**ZEC use case.** Earn on ZEC without giving it up or showing it. The saver sends ZEC to a shielded address whose
spend key is split between them and a buyer. The buyer pays a fee for the right to buy that ZEC at a set price
before a date. If they buy, the key half they need opens and they take the ZEC; if not, the saver takes it back and
keeps the fee. The amount and addresses stay inside Zcash's shielded pool; the Zcash transaction is never posted on
BNB Chain.

**Value to BNB Chain.** The money side lives on BNB Chain: fees, prices and bonds are paid and escrowed in
stablecoins, and every step is a BNB Chain transaction. It gives stablecoin holders there a way to buy exposure to
native, shielded ZEC with no bridge, wrapped token or custodian.

**What is private and who can decrypt.**

| Data | Where | Who can read it |
|---|---|---|
| Key halves | BNB Chain, FHE-encrypted and masked | Only the party the contract allows; Zama's KMS could decrypt, but sees only masked values |
| ZEC amount deposited, addresses, transactions | Zcash shielded pool | The two parties, with the shared viewing key |
| Offer terms (ZEC amount offered, price, fee, date) | BNB Chain | **Public** |
| The two BNB Chain addresses | BNB Chain | **Public** |

**Proof of flow.** A purchase, an expiry and a caught cheat ran on **BSC testnet and Zcash testnet** with real Zama
encryption and real shielded TAZ: [every transaction hash](proof-of-flow.md), and a [demo video](demo/stillwater-demo.mp4).
The saver's deposit there was sent by a test wallet inside the helper; a NoirWallet send has not been tried. The other
paths run locally with `npm run e2e` in `contracts/` (Zcash regtest, Zama's mock coprocessor).

**Honest limits.** A cheater succeeds 1 time in 8 and otherwise loses their bond. Offers need a matching buyer. Zama's
KMS is a trust point for liveness and masked values. Unaudited.
