//! Two parties, each with their own seed, going through the offline steps of an offer.

use group::GroupEncoding;
use stillwater_signer::{
    keys,
    party::{self, BUYER, Context, Identity, SAVER},
};

const CTX: Context = Context {
    chain_id: 97,
    contract: [0xab; 20],
    offer_id: 1,
};
const SAVER_ADDR: [u8; 20] = [1; 20];
const BUYER_ADDR: [u8; 20] = [2; 20];

fn identities() -> ([u8; 32], [u8; 32]) {
    ([11; 32], [22; 32])
}

#[test]
fn both_sides_agree_on_checks_halves_and_address() {
    let (saver_seed, buyer_seed) = identities();
    let saver = Identity {
        seed: &saver_seed,
        nonce: [3; 32],
    };
    let buyer = Identity {
        seed: &buyer_seed,
        nonce: [4; 32],
    };
    let (saver_pub, buyer_pub) = (saver.public_key().unwrap(), buyer.public_key().unwrap());
    assert_eq!(
        saver.shared(&buyer_pub, &CTX).unwrap(),
        buyer.shared(&saver_pub, &CTX).unwrap()
    );

    let s = party::candidates(&saver, &buyer_pub, &CTX, SAVER, &SAVER_ADDR).unwrap();
    let b = party::candidates(&buyer, &saver_pub, &CTX, BUYER, &BUYER_ADDR).unwrap();
    party::check_candidates(
        &buyer,
        &saver_pub,
        &CTX,
        SAVER,
        &SAVER_ADDR,
        &s.points,
        &s.commitments,
        &s.proofs,
    )
    .expect("honest saver");
    party::check_candidates(
        &saver,
        &buyer_pub,
        &CTX,
        BUYER,
        &BUYER_ADDR,
        &b.points,
        &b.commitments,
        &b.proofs,
    )
    .expect("honest buyer");

    let (honest, mask) = party::check_half(
        &buyer,
        &saver_pub,
        &CTX,
        SAVER,
        2,
        &s.values[2],
        &s.points[2],
    )
    .unwrap();
    assert!(honest);
    assert_eq!(
        party::mask_commitment(&keys::scalar_from_be_reduced(&mask)),
        s.commitments[2]
    );
    let (honest, _) = party::check_half(
        &buyer,
        &saver_pub,
        &CTX,
        SAVER,
        2,
        &s.values[3],
        &s.points[2],
    )
    .unwrap();
    assert!(!honest, "another candidate's value must not pass");

    let mine = party::joint_fvk(&saver, &buyer_pub, &CTX, &s.points[1], &b.points[6]).unwrap();
    let theirs = party::joint_fvk(&buyer, &saver_pub, &CTX, &s.points[1], &b.points[6]).unwrap();
    assert_eq!(mine.to_bytes(), theirs.to_bytes());
}

#[test]
fn a_rigged_point_and_a_wrong_commitment_are_refused() {
    let (saver_seed, buyer_seed) = identities();
    let saver = Identity {
        seed: &saver_seed,
        nonce: [3; 32],
    };
    let buyer = Identity {
        seed: &buyer_seed,
        nonce: [4; 32],
    };
    let (saver_pub, buyer_pub) = (saver.public_key().unwrap(), buyer.public_key().unwrap());
    let s = party::candidates(&saver, &buyer_pub, &CTX, SAVER, &SAVER_ADDR).unwrap();
    let b = party::candidates(&buyer, &saver_pub, &CTX, BUYER, &BUYER_ADDR).unwrap();

    // Rogue key: the saver posts [z]G - B so that the joint key is z, known to the saver alone.
    let z = keys::random_share(&mut rand::rng());
    let b_point = keys::point_from_affine(&b.points[0][0], &b.points[0][1]).unwrap();
    let rigged = keys::public_point(&z).unwrap() - b_point;
    let (x, y) = keys::affine(&rigged).unwrap();
    let mut points = s.points;
    points[0] = [x, y];
    // The best the saver can do is prove knowledge of z, which is not the rigged point's scalar.
    let mut proofs = s.proofs.clone();
    proofs[..64].copy_from_slice(&party::prove(&z, &CTX, SAVER, 0, &SAVER_ADDR).unwrap());
    let err = party::check_candidates(
        &buyer,
        &saver_pub,
        &CTX,
        SAVER,
        &SAVER_ADDR,
        &points,
        &s.commitments,
        &proofs,
    )
    .unwrap_err();
    assert!(err.contains("proof of knowledge"), "{err}");
    assert_ne!(rigged.to_bytes(), b_point.to_bytes());

    let mut commitments = s.commitments;
    commitments[5][0] ^= 1;
    let err = party::check_candidates(
        &buyer,
        &saver_pub,
        &CTX,
        SAVER,
        &SAVER_ADDR,
        &s.points,
        &commitments,
        &s.proofs,
    )
    .unwrap_err();
    assert!(err.contains("wrong mask"), "{err}");

    // A proof is bound to its poster, so it cannot be replayed by someone else.
    party::check_candidates(
        &buyer,
        &saver_pub,
        &CTX,
        SAVER,
        &BUYER_ADDR,
        &s.points,
        &s.commitments,
        &s.proofs,
    )
    .unwrap_err();
}
