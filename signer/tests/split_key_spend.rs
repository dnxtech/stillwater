//! Offline proof that a note owned by a split key can be spent once both halves are known.

use incrementalmerkletree::{Hashable, Level};
use orchard::{
    Note,
    note::{ExtractedNoteCommitment, NoteVersion, RandomSeed, Rho},
    tree::{MerkleHashOrchard, MerklePath},
    value::NoteValue,
};
use stillwater_signer::{claim, keys, note};
use zcash_protocol::{
    consensus::{BlockHeight, NetworkUpgrade},
    local_consensus::LocalNetwork,
    memo::MemoBytes,
};

fn empty_path() -> [MerkleHashOrchard; 32] {
    core::array::from_fn(|i| MerkleHashOrchard::empty_root(Level::from(i as u8)))
}

#[test]
fn both_halves_spend_the_joint_note_and_one_half_does_not() {
    let mut rng = rand::rng();
    let shared = [7u8; 32];
    let (a, b) = (keys::random_share(&mut rng), keys::random_share(&mut rng));
    let (pa, pb) = (
        keys::public_point(&a).unwrap(),
        keys::public_point(&b).unwrap(),
    );
    let fvk = keys::joint_fvk(&pa, &pb, &shared).expect("valid viewing key");

    let rho = Rho::from_bytes(&[1u8; 32]).unwrap();
    let note = Note::from_parts(
        keys::joint_address(&fvk),
        NoteValue::from_raw(1_000_000),
        rho,
        RandomSeed::from_bytes([3u8; 32], &rho).unwrap(),
        NoteVersion::V3,
    )
    .unwrap();
    let path = MerklePath::from_parts(0, empty_path());
    let anchor = path.root(ExtractedNoteCommitment::from(note.commitment()));

    let net = LocalNetwork::new(&[(NetworkUpgrade::Nu8, BlockHeight::from_u32(1))]).unwrap();
    let joint = || claim::JointNote {
        note,
        path: path.clone(),
        anchor,
    };
    let build = |x: &keys::Scalar, y: &keys::Scalar| {
        claim::build_claim(
            net,
            BlockHeight::from_u32(10),
            &fvk,
            x,
            y,
            joint(),
            keys::joint_address(&fvk),
            None,
            MemoBytes::empty(),
        )
    };

    let tx = build(&a, &b).expect("spend with both halves");
    assert_eq!(
        tx.consensus_branch_id(),
        zcash_protocol::consensus::BranchId::Nu8
    );
    assert_eq!(
        tx.ironwood_bundle()
            .expect("ironwood bundle")
            .actions()
            .len(),
        2
    );

    // The compact form lightwalletd streams must find the same output.
    let ivk = fvk.to_ivk(orchard::keys::Scope::External).prepare();
    let paid = tx
        .ironwood_bundle()
        .unwrap()
        .actions()
        .iter()
        .filter(|action| {
            let sealed = action.encrypted_note();
            note::pays_compact(
                &ivk,
                &action.nullifier().to_bytes(),
                &action.cmx().to_bytes(),
                &sealed.epk_bytes,
                &sealed.enc_ciphertext.as_ref()[..52],
            )
        })
        .count();
    assert_eq!(paid, 1);

    let wrong = keys::random_share(&mut rng);
    let err = build(&a, &wrong).expect_err("a wrong half must not sign");
    assert!(err.contains("signature rejected"), "{err}");
}
