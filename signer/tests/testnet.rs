//! Read-only check of the testnet backend against a public lightwalletd. Sends nothing.
//!
//! `cargo test --test testnet -- --ignored --nocapture`

use orchard::tree::MerkleHashOrchard;
use stillwater_signer::{
    chain::{Chain, Lightwalletd},
    keys,
    net::Net,
};
use zcash_primitives::merkle_tree::read_commitment_tree;

type Tree = incrementalmerkletree::frontier::CommitmentTree<MerkleHashOrchard, 32>;

fn tree(hex_state: &str) -> Tree {
    let bytes = hex::decode(hex_state).unwrap();
    if bytes.is_empty() {
        Tree::empty()
    } else {
        read_commitment_tree(&bytes[..]).unwrap()
    }
}

#[test]
#[ignore = "needs the public testnet"]
fn testnet_blocks_rebuild_the_servers_ironwood_tree() {
    let url = std::env::var("LIGHTWALLETD").unwrap_or("https://testnet.zec.rocks:443".into());
    let chain = Lightwalletd::connect(&url, Net::Test).unwrap();
    let tip = chain.tip_height().unwrap();
    println!("testnet tip {tip}");

    // Scan with a key that owns nothing: only the block stream and its nullifiers matter here.
    let (a, b) = (
        keys::random_share(&mut rand::rng()),
        keys::random_share(&mut rand::rng()),
    );
    let fvk = keys::joint_fvk(
        &keys::public_point(&a).unwrap(),
        &keys::public_point(&b).unwrap(),
        &[5; 32],
    )
    .unwrap();
    let from = tip - 1_000;
    let started = std::time::Instant::now();
    let scan = chain.scan_ironwood(from, tip, &fvk).unwrap();
    println!(
        "scanned {} blocks in {:?}: {} nullifiers, {} hits",
        tip - from + 1,
        started.elapsed(),
        scan.spent.len(),
        scan.hits.len()
    );
    assert!(scan.hits.is_empty() && !scan.spent.is_empty());
    let height = scan.last_active.expect("a recent Ironwood transaction");
    let txs = chain.ironwood_block(height).unwrap();
    assert!(!txs.is_empty());
    let mut rebuilt = tree(&chain.ironwood_tree(height - 1).unwrap());
    let mut actions = 0;
    for tx in &txs {
        println!(
            "block {height}: tx {} version {:?} branch {:?}",
            tx.txid(),
            tx.version(),
            tx.consensus_branch_id()
        );
        for action in tx.ironwood_bundle().unwrap().actions() {
            rebuilt
                .append(MerkleHashOrchard::from_cmx(action.cmx()))
                .unwrap();
            actions += 1;
        }
    }
    let server = tree(&chain.ironwood_tree(height).unwrap());
    assert_eq!(rebuilt.root(), server.root(), "tree after block {height}");
    println!("rebuilt block {height} from {actions} actions: roots match");
}
