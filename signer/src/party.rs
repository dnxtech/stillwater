//! One party's side of an offer: derive, post, check the other side, and sweep.

use crate::{
    chain::{self, Chain},
    claim::{self, JointNote},
    keys::{self, Scalar},
    net::Net,
    note,
};
use ff::Field;
use group::{Group, GroupEncoding};
use orchard::keys::FullViewingKey;
use pasta_curves::pallas;
use secp256k1::{PublicKey, SecretKey, ecdh::SharedSecret};
use sha3::{Digest, Keccak256};
use zcash_protocol::{consensus::BlockHeight, memo::MemoBytes};

pub const K: usize = 8;
pub const SAVER: u8 = 0;
pub const BUYER: u8 = 1;

pub type Word = [u8; 32];
/// An affine point as the contract stores it: x then y, big-endian.
pub type Point = [Word; 2];

/// What ties keys and proofs to one offer on one contract.
#[derive(Clone, Copy)]
pub struct Context {
    pub chain_id: u64,
    pub contract: [u8; 20],
    pub offer_id: u64,
}

impl Context {
    fn bytes(&self) -> Vec<u8> {
        [
            &self.chain_id.to_le_bytes()[..],
            &self.contract,
            &self.offer_id.to_le_bytes(),
        ]
        .concat()
    }
}

fn hash64(personal: &[u8; 16], parts: &[&[u8]]) -> [u8; 64] {
    let mut h = blake2b_simd::Params::new()
        .hash_length(64)
        .personal(personal)
        .to_state();
    for p in parts {
        h.update(&(p.len() as u64).to_le_bytes());
        h.update(p);
    }
    h.finalize().as_bytes().try_into().expect("64 bytes")
}

/// Everything a party needs for one offer, derived from their seed and a per-offer nonce.
pub struct Identity<'a> {
    pub seed: &'a Word,
    pub nonce: Word,
}

impl Identity<'_> {
    fn derive(&self, label: &[u8], index: u8) -> [u8; 64] {
        hash64(
            b"Stillwater_seed_",
            &[self.seed, &self.nonce, label, &[index]],
        )
    }

    fn secret_key(&self) -> Result<SecretKey, String> {
        let bytes: Word = self.derive(b"ecdh", 0)[..32].try_into().expect("32 bytes");
        SecretKey::from_secret_bytes(bytes).map_err(|e| format!("ecdh key: {e}"))
    }

    pub fn public_key(&self) -> Result<[u8; 33], String> {
        Ok(PublicKey::from_secret_key(&self.secret_key()?).serialize())
    }

    pub fn share(&self, index: u8) -> Scalar {
        keys::scalar_from_be_reduced(
            &self.derive(b"share", index)[..32]
                .try_into()
                .expect("32 bytes"),
        )
    }

    /// The secret only the two parties can compute, bound to this offer.
    pub fn shared(&self, peer: &[u8; 33], ctx: &Context) -> Result<Word, String> {
        let peer =
            PublicKey::from_byte_array_compressed(*peer).map_err(|e| format!("peer key: {e}"))?;
        let dh = SharedSecret::new(&peer, &self.secret_key()?).to_secret_bytes();
        Ok(hash64(b"Stillwater_share", &[&dh, &ctx.bytes()])[..32]
            .try_into()
            .expect("32 bytes"))
    }
}

pub fn mask_commitment(mask: &Scalar) -> Word {
    Keccak256::digest(keys::scalar_be(mask)).into()
}

fn mask_for(shared: &Word, ctx: &Context, role: u8, index: u8) -> Scalar {
    keys::mask(shared, ctx.offer_id, role, index)
}

fn encode(point: &pallas::Point) -> Result<Point, String> {
    let (x, y) = keys::affine(point)?;
    Ok([x, y])
}

fn decode(point: &Point) -> Result<pallas::Point, String> {
    keys::point_from_affine(&point[0], &point[1]).ok_or_else(|| "not a point on Pallas".into())
}

// ------------------------------------------------------------------- proofs of knowledge

fn challenge(ctx: &Context, role: u8, index: u8, poster: &[u8; 20], r: &Word, x: &Word) -> Scalar {
    keys::scalar_from_be_reduced(
        &hash64(
            b"Stillwater_pok__",
            &[&ctx.bytes(), &[role, index], poster, r, x],
        )[..32]
            .try_into()
            .expect("32 bytes"),
    )
}

/// Schnorr proof that the poster knows the scalar behind a candidate point. Without it, a second
/// poster could choose `[z]G - (first poster's point)` and own the joint address alone.
pub fn prove(
    share: &Scalar,
    ctx: &Context,
    role: u8,
    index: u8,
    poster: &[u8; 20],
) -> Result<[u8; 64], String> {
    let k = keys::random_share(&mut rand::rng());
    let r = keys::public_point(&k)?.to_bytes();
    let x = keys::public_point(share)?.to_bytes();
    let s = k + challenge(ctx, role, index, poster, &r, &x) * share;
    let mut proof = [0u8; 64];
    proof[..32].copy_from_slice(&r);
    proof[32..].copy_from_slice(&keys::scalar_be(&s));
    Ok(proof)
}

pub fn verify_proof(
    point: &pallas::Point,
    proof: &[u8],
    ctx: &Context,
    role: u8,
    index: u8,
    poster: &[u8; 20],
) -> bool {
    let Ok(r_bytes) = <Word>::try_from(&proof[..32]) else {
        return false;
    };
    let Ok(s_bytes) = <Word>::try_from(&proof[32..]) else {
        return false;
    };
    let (Some(r), s) = (
        Option::<pallas::Point>::from(pallas::Point::from_bytes(&r_bytes)),
        keys::scalar_from_be_reduced(&s_bytes),
    ) else {
        return false;
    };
    if bool::from(point.is_identity()) || bool::from(s.is_zero()) {
        return false;
    }
    let e = challenge(ctx, role, index, poster, &r_bytes, &point.to_bytes());
    keys::public_point(&s).is_ok_and(|lhs| lhs == r + point * e)
}

// ------------------------------------------------------------------- posting and checking

pub struct Posted {
    pub points: [Point; K],
    pub commitments: [Word; K],
    pub proofs: Vec<u8>,
    /// The masked halves, to be FHE-encrypted before they leave this machine.
    pub values: [Word; K],
}

pub fn candidates(
    id: &Identity,
    peer: &[u8; 33],
    ctx: &Context,
    role: u8,
    poster: &[u8; 20],
) -> Result<Posted, String> {
    let shared = id.shared(peer, ctx)?;
    let mut posted = Posted {
        points: [[[0; 32]; 2]; K],
        commitments: [[0; 32]; K],
        proofs: Vec::with_capacity(64 * K),
        values: [[0; 32]; K],
    };
    for i in 0..K {
        let share = id.share(i as u8);
        let mask = mask_for(&shared, ctx, role, i as u8);
        posted.points[i] = encode(&keys::public_point(&share)?)?;
        posted.commitments[i] = mask_commitment(&mask);
        posted
            .proofs
            .extend(prove(&share, ctx, role, i as u8, poster)?);
        posted.values[i] = keys::scalar_be(&(share + mask));
    }
    Ok(posted)
}

/// Checks everything about the other side's candidates that can be checked without decrypting:
/// points on the curve, knowledge of their scalars, and commitments to the agreed masks.
#[allow(clippy::too_many_arguments)]
pub fn check_candidates(
    id: &Identity,
    peer: &[u8; 33],
    ctx: &Context,
    peer_role: u8,
    poster: &[u8; 20],
    points: &[Point],
    commitments: &[Word],
    proofs: &[u8],
) -> Result<(), String> {
    if points.len() != K || commitments.len() != K || proofs.len() != 64 * K {
        return Err("expected 8 candidates".into());
    }
    let shared = id.shared(peer, ctx)?;
    for i in 0..K {
        let index = i as u8;
        let point = decode(&points[i]).map_err(|e| format!("candidate {i}: {e}"))?;
        if !verify_proof(
            &point,
            &proofs[64 * i..64 * (i + 1)],
            ctx,
            peer_role,
            index,
            poster,
        ) {
            return Err(format!("candidate {i}: no proof of knowledge"));
        }
        if commitments[i] != mask_commitment(&mask_for(&shared, ctx, peer_role, index)) {
            return Err(format!("candidate {i}: commits to the wrong mask"));
        }
    }
    Ok(())
}

/// Unmasks a decrypted half and compares it with its point. Returns whether it is honest, and the
/// mask a dispute would reveal.
pub fn check_half(
    id: &Identity,
    peer: &[u8; 33],
    ctx: &Context,
    peer_role: u8,
    index: u8,
    value: &Word,
    point: &Point,
) -> Result<(bool, Word), String> {
    let mask = mask_for(&id.shared(peer, ctx)?, ctx, peer_role, index);
    let half = keys::scalar_from_be_reduced(value) - mask;
    let honest = keys::public_point(&half).is_ok_and(|p| encode(&p).is_ok_and(|p| p == *point));
    Ok((honest, keys::scalar_be(&mask)))
}

/// The viewing key of the address made from the two sealed candidates.
pub fn joint_fvk(
    id: &Identity,
    peer: &[u8; 33],
    ctx: &Context,
    saver_point: &Point,
    buyer_point: &Point,
) -> Result<FullViewingKey, String> {
    let shared = id.shared(peer, ctx)?;
    keys::joint_fvk(&decode(saver_point)?, &decode(buyer_point)?, &shared)
        .ok_or_else(|| "these halves make no valid address".into())
}

// ------------------------------------------------------------------- the chain

pub struct Unspent {
    pub joint: JointNote,
    pub height: u32,
}

/// Unspent notes paid to `fvk` in blocks from `from` to the tip.
pub fn scan(
    chain: &dyn Chain,
    fvk: &FullViewingKey,
    from: u32,
) -> Result<(u32, Vec<Unspent>), String> {
    let tip = chain.tip_height()?;
    let mut found = Vec::new();
    let scan = chain.scan_ironwood(from.max(1), tip, fvk)?;
    for height in scan.hits {
        let before = chain.ironwood_tree(height - 1)?;
        for joint in note::find_notes(fvk, &before, &chain.ironwood_block(height)?)? {
            found.push(Unspent { joint, height });
        }
    }
    found.retain(|u| !scan.spent.contains(&u.joint.note.nullifier(fvk).to_bytes()));
    Ok((tip, found))
}

/// Spends one note with both halves and broadcasts it. Returns the transaction ID.
#[allow(clippy::too_many_arguments)]
pub fn spend(
    chain: &dyn Chain,
    net: Net,
    tip: u32,
    fvk: &FullViewingKey,
    a: &Scalar,
    b: &Scalar,
    joint: JointNote,
    to: orchard::Address,
    amount: Option<u64>,
) -> Result<String, String> {
    let tx = claim::build_claim(
        net,
        BlockHeight::from_u32(tip + 1),
        fvk,
        a,
        b,
        joint,
        to,
        amount,
        MemoBytes::empty(),
    )?;
    chain.send_raw(&chain::serialize(&tx)?)?;
    Ok(tx.txid().to_string())
}

/// Most transactions one sweep sends. Sweeping again moves what is left.
const MAX_SWEEP: usize = 8;

pub struct Sweep {
    pub txids: Vec<String>,
    pub zatoshis: u64,
}

/// After the other side's sealed half has opened: rebuild the joint key and empty the address.
#[allow(clippy::too_many_arguments)]
pub fn sweep(
    chain: &dyn Chain,
    net: Net,
    id: &Identity,
    peer: &[u8; 33],
    ctx: &Context,
    role: u8,
    my_index: u8,
    peer_index: u8,
    peer_value: &Word,
    saver_point: &Point,
    buyer_point: &Point,
    to: orchard::Address,
    from: u32,
) -> Result<Sweep, String> {
    let peer_role = 1 - role;
    let peer_point = if peer_role == SAVER {
        saver_point
    } else {
        buyer_point
    };
    let (honest, mask) = check_half(id, peer, ctx, peer_role, peer_index, peer_value, peer_point)?;
    if !honest {
        return Err("the other side's half is wrong: dispute it".into());
    }
    let theirs = keys::scalar_from_be_reduced(peer_value) - keys::scalar_from_be_reduced(&mask);
    let mine = id.share(my_index);
    let (a, b) = if role == SAVER {
        (mine, theirs)
    } else {
        (theirs, mine)
    };
    let points = [
        encode(&keys::public_point(&a)?)?,
        encode(&keys::public_point(&b)?)?,
    ];
    if points != [*saver_point, *buyer_point] {
        return Err("the halves do not match the address".into());
    }

    let fvk = joint_fvk(id, peer, ctx, saver_point, buyer_point)?;
    let (tip, mut notes) = scan(chain, &fvk, from)?;
    if notes.is_empty() {
        return Err("nothing to sweep at the joint address".into());
    }
    // Anyone who knows the address can send dust to it, so the largest notes go first and a note that
    // cannot be spent never stops the others. Each note is its own transaction.
    notes.sort_by_key(|n| std::cmp::Reverse(n.joint.note.value().inner()));
    let mut sweep = Sweep {
        txids: Vec::new(),
        zatoshis: 0,
    };
    let mut failure = None;
    for unspent in notes {
        if sweep.txids.len() == MAX_SWEEP {
            break;
        }
        let value = unspent.joint.note.value().inner();
        match spend(chain, net, tip, &fvk, &a, &b, unspent.joint, to, None) {
            Ok(txid) => {
                sweep.zatoshis += value;
                sweep.txids.push(txid);
            }
            Err(e) => {
                failure.get_or_insert(e);
            }
        }
    }
    match failure {
        Some(e) if sweep.txids.is_empty() => Err(e),
        _ => Ok(sweep),
    }
}
