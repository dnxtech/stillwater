# Proof of flow on the public testnets

Three offers run on **BSC testnet (chain 97)** and **Zcash testnet** on 2026-12-31 (UTC), with Zama's real relayer and
key network and real shielded TAZ. The raw record is [evidence/testnet-run.json](evidence/testnet-run.json). It was
written by [`app/scripts/testnet-run.ts`](../app/scripts/testnet-run.ts), which drives the app's own flow module.

| | |
|---|---|
| Stillwater contract | [`0x484518c5709392589bc5d0de771e9071df4ebdae`](https://testnet.bscscan.com/address/0x484518c5709392589bc5d0de771e9071df4ebdae) |
| MockUSD (test stablecoin) | [`0x0b22a5d612be9db2673af5e8b8261190b9a010d0`](https://testnet.bscscan.com/address/0x0b22a5d612be9db2673af5e8b8261190b9a010d0) |
| Amount per offer | 0.01 TAZ, at a price of 100 MockUSD, fee 2, bond 20 |
| Dispute window on this demo copy | 600 seconds (the default is 24 hours) |

**What stands in for what.** Both BNB Chain keys are throwaway testnet keys run by one script on one machine, with two
helpers and two seeds. † The saver's deposit was sent by a demo wallet inside the helper, **not by NoirWallet**. In the
third offer the saver's helper was tampered with on purpose so that it posted wrong halves.

The Zcash rows are shielded transactions: the explorer shows that each one is in a block, not who paid whom or how much.

## Purchase (offer #2)

The saver funds the joint address, the buyer confirms, buys, and moves the TAZ out alone.

Joint shielded address: `utest16qvtjft9aur9pepskuqynprffx49ekacw7644wj2yl5lkfy0efm5z5dvnpqpddrczg7v6vd8lgmr2z83s0clpefwfgnykzs2ngs38phz`

| Time (UTC) | Step | Chain | Transaction |
|---|---|---|---|
| 19:41:38 | saver: approve | BSC testnet | [`0xe6587eda…22cc53`](https://testnet.bscscan.com/tx/0xe6587eda512af3d4618f5b8d905fcfb6147fa1883ac6519dc284e203e922cc53) |
| 19:41:38 | saver: offer | BSC testnet | [`0x01d67d8d…55e111`](https://testnet.bscscan.com/tx/0x01d67d8df2dacb0ec7ab7513f648eed9b09ef8ad42f7398808ebc29d1a55e111) |
| 19:42:25 | buyer: approve | BSC testnet | [`0xfc27d6fe…938e3c`](https://testnet.bscscan.com/tx/0xfc27d6feee02e3f2ad963b975c54c28d0f70dfed8ca93a1d7dfc8dbf65938e3c) |
| 19:42:27 | buyer: accept | BSC testnet | [`0xbb6d64e3…e90939`](https://testnet.bscscan.com/tx/0xbb6d64e34d3edc2accd0204a7b0a34a38b4841b15f0e4e11dbb9679273e90939) |
| 19:43:20 | saver: respond | BSC testnet | [`0xdb3f1e69…baa63f`](https://testnet.bscscan.com/tx/0xdb3f1e69eb3c7df4743da5bea311be60f8df72b250943a80a96f616f99baa63f) |
| 19:44:14 | buyer: pick | BSC testnet | [`0x91dc14f5…7928cd`](https://testnet.bscscan.com/tx/0x91dc14f50eacb7e96e14ed024742e9b7e7d320550d8c67494925f1eab07928cd) |
| 19:46:29 | saver: deposit 0.01 TAZ to the joint address † | Zcash testnet, block 4,808,274 | [`4be4e924d7…8f613f`](https://testnet.zecblock.com/tx/4be4e924d777d24a9fa6aba5da2e2482834cb5ec3ac8308094266ced878f613f) |
| 19:48:13 | buyer: confirm | BSC testnet | [`0x61e502d0…9415be`](https://testnet.bscscan.com/tx/0x61e502d0be9add16ae9fa4aec82c2da3d4324174068c2ce397be24096c9415be) |
| 19:48:35 | buyer: approve | BSC testnet | [`0x2baefc66…546259`](https://testnet.bscscan.com/tx/0x2baefc664741bd5ed41f01dbbd2b28843681af54b2bfa01df9aee771ee546259) |
| 19:48:37 | buyer: exercise | BSC testnet | [`0x3793c379…2fd797`](https://testnet.bscscan.com/tx/0x3793c379370ff2addd31979193aacf0122d18a00ca3a1f875bdbd6683e2fd797) |
| 19:49:09 | buyer: sweep the joint address | Zcash testnet, block 4,808,280 | [`3ae75b4b7e…7c4722`](https://testnet.zecblock.com/tx/3ae75b4b7ef3cabee5d27cddc792c3000ccb0d3cdf6d1a1462db6e49897c4722) |
| 19:58:40 | buyer: settle | BSC testnet | [`0x8787e38f…aee939`](https://testnet.bscscan.com/tx/0x8787e38f6fafe7431097589d15d7531bb7fb62d16a556bec0f6d92bd53aee939) |
| 19:59:02 | saver: withdraw | BSC testnet | [`0x628328e8…d38107`](https://testnet.bscscan.com/tx/0x628328e80fc52180cae16b255617c7521c92f36196b7ac49aa064b8d18d38107) |
| 19:59:04 | buyer: withdraw | BSC testnet | [`0xd635ec6e…0092a3`](https://testnet.bscscan.com/tx/0xd635ec6e5149804363143e4287c98f1b460c4f022bd977206f3c060d280092a3) |

## Expiry (offer #1)

Nobody buys. After the date the contract opens the buyer's half to the saver, who takes the TAZ back.

Joint shielded address: `utest1f56jm9j025qgfaw5mryt7xcs2utnlxrp0ej9vh0hau4rhxtfsf8euv5gnkqy29tfkc770rdnlhu9s5udau9d0etfl44u5cucwssswwqt`

| Time (UTC) | Step | Chain | Transaction |
|---|---|---|---|
| 19:41:35 | saver: approve | BSC testnet | [`0xa85a8e6d…3b2924`](https://testnet.bscscan.com/tx/0xa85a8e6d32f39f14bb325faaf0f34685ae64588dc1d9efaa0c75428c053b2924) |
| 19:41:36 | saver: offer | BSC testnet | [`0x43304538…867ce8`](https://testnet.bscscan.com/tx/0x433045385c6bd4ee38938a40045e500f45718f1abea1fe6dabcc1509b2867ce8) |
| 19:42:18 | buyer: approve | BSC testnet | [`0xfa0eda65…b747ca`](https://testnet.bscscan.com/tx/0xfa0eda6514bcc4d0e9fafe65916448aa77c006180ec4be98aa9c857fa0b747ca) |
| 19:42:19 | buyer: accept | BSC testnet | [`0xe5b9ccc8…c1de23`](https://testnet.bscscan.com/tx/0xe5b9ccc8a4a2adf4972c1b525b7043d6e5e51f00c300c2a87b72ad9e77c1de23) |
| 19:43:07 | saver: respond | BSC testnet | [`0x1974c6a2…77fc25`](https://testnet.bscscan.com/tx/0x1974c6a2bd52d0329a3b7e626dbdac3a6e3db623dea0861fbebd1f91f877fc25) |
| 19:44:03 | buyer: pick | BSC testnet | [`0xacafd21d…895ecd`](https://testnet.bscscan.com/tx/0xacafd21d78858d566adaa1944cfb74cafbdf8fd8d2041c326fe80c313f895ecd) |
| 19:45:02 | saver: deposit 0.01 TAZ to the joint address † | Zcash testnet, block 4,808,268 | [`f259699782…f6e3c2`](https://testnet.zecblock.com/tx/f259699782a50e892db39d1e8c9a9eac70b410df71310ad202c3452d06f6e3c2) |
| 19:46:21 | buyer: confirm | BSC testnet | [`0xcfe98243…d1993b`](https://testnet.bscscan.com/tx/0xcfe98243251b5162454ec53018a87e798530529715f0517e75196254a2d1993b) |
| 20:39:54 | saver: expire | BSC testnet | [`0x1612cfe8…78b7f7`](https://testnet.bscscan.com/tx/0x1612cfe84c7789932d6d899977c080bbcf0f57cbb06047c76c3248edbf78b7f7) |
| 20:40:30 | saver: sweep the joint address | Zcash testnet, block 4,808,405 | [`8519afe749…9c3137`](https://testnet.zecblock.com/tx/8519afe74984c5c49649ea341101c091e7c7fd3dec5a3262ae9403d7259c3137) |
| 20:50:07 | saver: settle | BSC testnet | [`0x0567a76c…9b7583`](https://testnet.bscscan.com/tx/0x0567a76c4911a1f1e4dd6a06ffa04a50d3240687f2e2ed790652c3f0459b7583) |
| 20:50:29 | saver: withdraw | BSC testnet | [`0x2b5d08da…c713d0`](https://testnet.bscscan.com/tx/0x2b5d08da886b8e0783e49abb14a9c08a2dc7d979dcf71146a2e3a7fcebc713d0) |
| 20:50:35 | buyer: withdraw | BSC testnet | [`0xb177484a…5e93f9`](https://testnet.bscscan.com/tx/0xb177484a679b06eb1a73b4164e5b7ecfbe8a217ec24c56cd6b0b27a0385e93f9) |

## Caught cheat (offer #3)

The saver posts wrong halves. The buyer disputes, the contract checks the publicly decrypted half against its curve point, and the buyer is refunded and receives the bond. No ZEC is ever sent.

| Time (UTC) | Step | Chain | Transaction |
|---|---|---|---|
| 19:41:40 | saver: approve | BSC testnet | [`0x85fe0676…206b48`](https://testnet.bscscan.com/tx/0x85fe06763d34f479a66708e1585dd2209efc669bd6ea5dfb63b6532efe206b48) |
| 19:41:45 | saver: offer | BSC testnet | [`0x8aa3c83c…76f05e`](https://testnet.bscscan.com/tx/0x8aa3c83c12d821cb00aaeb02a225783360dc1676ba22ee5038ea4722b076f05e) |
| 19:42:33 | buyer: approve | BSC testnet | [`0x20aba3b3…135937`](https://testnet.bscscan.com/tx/0x20aba3b319965d3192191dafe7dfc5cbb23815ffa5aecaafd3a3f64238135937) |
| 19:42:34 | buyer: accept | BSC testnet | [`0x5eb5d87f…f497eb`](https://testnet.bscscan.com/tx/0x5eb5d87f8be2119cb240561f79b67f8465bdc5a90d2e5f4a0c78c81d10f497eb) |
| 19:43:33 | saver: respond | BSC testnet | [`0x8df794b8…1a36b4`](https://testnet.bscscan.com/tx/0x8df794b8ac43a0d14058631f2b6e36868dd17a0fe551bade7e36575f0f1a36b4) |
| 19:44:24 | buyer: pick | BSC testnet | [`0xccefcf43…a9a77d`](https://testnet.bscscan.com/tx/0xccefcf431edbcab189cb10c929fa02bc10f684448bb4351e2a37a54fd3a9a77d) |
| 19:44:31 | buyer: dispute | BSC testnet | [`0xc6397270…eed59b`](https://testnet.bscscan.com/tx/0xc63972706c52d191c8cdb9558a50430381cd9f428b0c10d8f3ecaa5c68eed59b) |
| 19:45:20 | buyer: resolve | BSC testnet | [`0xb6f4bb50…de0ac7`](https://testnet.bscscan.com/tx/0xb6f4bb50db3eff57605c1c168a89477b5b212d659623405ca71708fd57de0ac7) |
| 19:45:52 | buyer: withdraw | BSC testnet | [`0xcb687d05…84dd64`](https://testnet.bscscan.com/tx/0xcb687d050477a9ab441d2054f7198e721ce33a24c885057cada01cfbb184dd64) |

## The web app in a browser (offer #4)

The same contract driven from the web app itself in headless Chrome, with a throwaway-key wallet standing in for a
browser extension. Offer, accept, respond and pick, including a real user decryption of the 7 opened halves on each
side. It was left unfunded.

| Step | Transaction |
|---|---|
| saver: approve bond | [`0xf48a356a…2c080f`](https://testnet.bscscan.com/tx/0xf48a356a2560f53eea84e9b1d54da0dbeb867c52dc8fac5d74bdaee7882c080f) |
| saver: create offer | [`0xb654b3e8…1bba46`](https://testnet.bscscan.com/tx/0xb654b3e8bab48985f3d3d384cd5896da57e5dda9705fb83a0d97fb6fea1bba46) |
| buyer: approve fee and bond | [`0x5f76d69e…58687e`](https://testnet.bscscan.com/tx/0x5f76d69eaffaaa0ddc11c00b6875e3aab4a6035ecdfa66f86aa968043358687e) |
| buyer: accept | [`0xb06844e0…11772f`](https://testnet.bscscan.com/tx/0xb06844e0fa75a20f2fd7e3953245089a3478d616aaa7f3ad5a044277a511772f) |
| saver: respond | [`0xe02a0b9a…055278`](https://testnet.bscscan.com/tx/0xe02a0b9ad6588db7585f2a6e661773cc38bce7691b1b6757c49f558b4d055278) |
| buyer: pick | [`0xf174d05a…25964a`](https://testnet.bscscan.com/tx/0xf174d05a915c694872722634d76bd5efe5891201eaced0e79f88f8427025964a) |
