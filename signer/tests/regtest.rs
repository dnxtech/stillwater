//! The same spend, checked by a real Zebra node on a private chain with NU8 active from block 1.
//!
//! Run with `ZEBRAD=/path/to/zebrad cargo test --test regtest -- --ignored --nocapture`.
//! The note is a shielded coinbase mined to the split-key address: no funds are involved.

use std::{
    fs,
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use stillwater_signer::{
    chain,
    chain::{Chain, ZebraRpc},
    claim, keys, note,
};
use zcash_address::unified::{self, Encoding, Receiver, Revision, Uitem};
use zcash_protocol::{
    consensus::{BlockHeight, NetworkType, NetworkUpgrade},
    local_consensus::LocalNetwork,
    memo::MemoBytes,
};

struct Node(Child);
impl Drop for Node {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn unified_address(a: &orchard::Address) -> String {
    unified::Address::try_from_items(
        Revision::R0,
        vec![Uitem::Data(Receiver::Orchard(a.to_raw_address_bytes()))],
    )
    .unwrap()
    .encode(&NetworkType::Regtest)
}

#[test]
#[ignore = "needs a zebrad binary"]
fn zebra_accepts_a_split_key_spend_under_nu8() {
    let zebrad = std::env::var("ZEBRAD").expect("set ZEBRAD to the zebrad binary");
    let dir = std::env::temp_dir().join(format!("stillwater-regtest-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();

    let mut rng = rand::rng();
    let shared = [9u8; 32];
    let (a, b) = (keys::random_share(&mut rng), keys::random_share(&mut rng));
    let fvk = keys::joint_fvk(
        &keys::public_point(&a).unwrap(),
        &keys::public_point(&b).unwrap(),
        &shared,
    )
    .unwrap();
    let address = keys::joint_address(&fvk);

    let port = 20_000 + (std::process::id() % 20_000);
    let config = format!(
        r#"
[network]
network = "Regtest"
listen_addr = "127.0.0.1:0"
cache_dir = false

[network.testnet_parameters.activation_heights]
NU5 = 1
NU6 = 1
"NU6.1" = 1
"NU6.2" = 1
"NU6.3" = 1
NU7 = 1
NU8 = 1

[rpc]
listen_addr = "127.0.0.1:{port}"
enable_cookie_auth = false

[state]
ephemeral = true

[mempool]
debug_enable_at_height = 0

[mining]
miner_address = "{}"

[tracing]
filter = "warn"
"#,
        unified_address(&address)
    );
    let config_path = dir.join("zebrad.toml");
    fs::write(&config_path, config).unwrap();
    let log = fs::File::create(dir.join("zebrad.log")).unwrap();
    let node = Node(
        Command::new(zebrad)
            .arg("-c")
            .arg(&config_path)
            .arg("start")
            .stdout(Stdio::from(log.try_clone().unwrap()))
            .stderr(Stdio::from(log))
            .spawn()
            .expect("start zebrad"),
    );

    let rpc = ZebraRpc::new(format!("http://127.0.0.1:{port}"));
    let started = Instant::now();
    while rpc.tip_height().is_err() {
        assert!(
            started.elapsed() < Duration::from_secs(120),
            "zebrad did not start; see {}",
            dir.join("zebrad.log").display()
        );
        thread::sleep(Duration::from_millis(500));
    }

    // Blocks 1 and 2: the second coinbase pays the joint address after activation.
    rpc.call("generate", serde_json::json!([2])).expect("mine");
    let height = rpc.tip_height().unwrap();
    let info = rpc
        .call("getblockchaininfo", serde_json::json!([]))
        .unwrap();
    println!(
        "chain: {} tip {height} consensus {}",
        info["chain"], info["consensus"]
    );

    let notes = note::find_notes(
        &fvk,
        &rpc.ironwood_tree(height - 1).unwrap(),
        &rpc.block_transactions(height).unwrap(),
    )
    .unwrap();
    let joint = notes
        .into_iter()
        .next()
        .expect("coinbase pays the split-key address");
    let value = joint.note.value().inner();
    println!("joint note: {value} zatoshis");

    let net = LocalNetwork::new(&[(NetworkUpgrade::Nu8, BlockHeight::from_u32(1))]).unwrap();
    let fresh = keys::joint_fvk(
        &keys::public_point(&keys::random_share(&mut rng)).unwrap(),
        &keys::public_point(&keys::random_share(&mut rng)).unwrap(),
        &[1u8; 32],
    )
    .unwrap();
    let tx = claim::build_claim(
        net,
        BlockHeight::from_u32(height + 1),
        &fvk,
        &a,
        &b,
        joint,
        keys::joint_address(&fresh),
        None,
        MemoBytes::empty(),
    )
    .expect("build claim");
    let raw = chain::serialize(&tx).unwrap();

    // Consensus negative: either action's spend signature with one bit flipped must be refused.
    for (i, action) in tx.ironwood_bundle().unwrap().actions().iter().enumerate() {
        let signature = <[u8; 64]>::from(action.authorization());
        let at = raw
            .windows(64)
            .position(|w| w == signature)
            .expect("signature bytes");
        let mut forged = raw.clone();
        forged[at + 32] ^= 1;
        let refused = rpc
            .send_raw(&forged)
            .expect_err("forged signature must be refused");
        println!("forged signature on action {i} refused: {refused}");
    }

    rpc.send_raw(&raw)
        .expect("zebra accepts the split-key spend");
    let txid = tx.txid().to_string();
    let mempool_wait = Instant::now();
    loop {
        rpc.call("generate", serde_json::json!([1])).expect("mine");
        let tip = rpc.tip_height().unwrap();
        if rpc.block_txids(tip).unwrap().contains(&txid) {
            println!("mined split-key spend {txid} in block {tip}");
            let claimed = note::find_notes(
                &fresh,
                &rpc.ironwood_tree(tip - 1).unwrap(),
                &rpc.block_transactions(tip).unwrap(),
            )
            .unwrap();
            assert_eq!(claimed.len(), 1);
            let received = claimed[0].note.value().inner();
            let fee = value - received;
            assert!(fee > 0 && fee <= 10_000, "unexpected fee {fee}");
            println!("recipient received {received} zatoshis (fee {fee})");
            break;
        }
        assert!(
            mempool_wait.elapsed() < Duration::from_secs(60),
            "spend was never mined"
        );
        thread::sleep(Duration::from_millis(500));
    }

    drop(node);
    let _ = fs::remove_dir_all(&dir);
}
