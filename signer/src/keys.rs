//! Split spend-authorizing keys.
//!
//! The Orchard/Ironwood spend-authorizing scalar is `ask = a + b` on Pallas. The public key is
//! `ak = [a]G + [b]G`, so both parties can build the address without either knowing `ask`.
//! Ironwood requires `ak` to have an even y coordinate. If `[a]G + [b]G` is odd, `ak` is its
//! negation and the claimant signs with `-(a + b)`; the shares themselves are never changed.

use ff::{Field, FromUniformBytes, PrimeField};
use group::{Curve, Group, GroupEncoding};
use orchard::keys::{FullViewingKey, Scope};
use pasta_curves::{
    arithmetic::{Coordinates, CurveAffine},
    pallas,
};
use rand::{CryptoRng, Rng};
use reddsa::{SigningKey, VerificationKey, orchard::SpendAuth};

pub type Scalar = pallas::Scalar;

fn hash64(domain: &[u8; 16], parts: &[&[u8]]) -> [u8; 64] {
    let mut h = blake2b_simd::Params::new()
        .hash_length(64)
        .personal(domain)
        .to_state();
    for p in parts {
        h.update(&(p.len() as u64).to_le_bytes());
        h.update(p);
    }
    h.finalize().as_bytes().try_into().expect("64 bytes")
}

/// A uniformly random non-zero share.
pub fn random_share<R: Rng + CryptoRng>(rng: &mut R) -> Scalar {
    loop {
        let mut wide = [0u8; 64];
        rng.fill_bytes(&mut wide);
        let s = Scalar::from_uniform_bytes(&wide);
        if !bool::from(s.is_zero()) {
            return s;
        }
    }
}

pub fn scalar_bytes(s: &Scalar) -> [u8; 32] {
    s.to_repr()
}

pub fn scalar_from_bytes(b: [u8; 32]) -> Option<Scalar> {
    Scalar::from_repr(b).into()
}

/// `[s]G` on the Ironwood spend-authorization base point.
pub fn public_point(s: &Scalar) -> Result<pallas::Point, String> {
    let sk =
        SigningKey::<SpendAuth>::from_bytes(&s.to_repr()).map_err(|e| format!("bad share: {e}"))?;
    let bytes: [u8; 32] = VerificationKey::<SpendAuth>::from(&sk).into();
    Option::from(pallas::Point::from_bytes(&bytes)).ok_or_else(|| "bad point".to_string())
}

/// The mask that hides one candidate share from anyone who decrypts it without the shared secret.
pub fn mask(shared: &[u8; 32], offer: u64, role: u8, index: u8) -> Scalar {
    Scalar::from_uniform_bytes(&hash64(
        b"Stillwater_mask_",
        &[shared, &offer.to_le_bytes(), &[role, index]],
    ))
}

/// The viewing key of the joint address. `nk` and `rivk` come from the shared secret, so both
/// parties (and nobody else) can see the note. Returns `None` for the negligible invalid cases.
pub fn joint_fvk(
    a: &pallas::Point,
    b: &pallas::Point,
    shared: &[u8; 32],
) -> Option<FullViewingKey> {
    let sum = a + b;
    if bool::from(sum.is_identity()) {
        return None;
    }
    let mut ak = sum.to_bytes();
    ak[31] &= 0x7f; // clearing the sign bit selects the even-y point, sum or -sum
    let nk = pallas::Base::from_uniform_bytes(&hash64(b"Stillwater_nk___", &[shared]));
    let rivk = Scalar::from_uniform_bytes(&hash64(b"Stillwater_rivk_", &[shared]));
    let mut raw = [0u8; 96];
    raw[..32].copy_from_slice(&ak);
    raw[32..64].copy_from_slice(&nk.to_repr());
    raw[64..].copy_from_slice(&rivk.to_repr());
    FullViewingKey::from_bytes(&raw)
}

pub fn joint_address(fvk: &FullViewingKey) -> orchard::Address {
    fvk.address_at(0u32, Scope::External)
}

/// The spend-authorizing scalar matching [`joint_fvk`], once both shares are known.
pub fn joint_ask(a: &Scalar, b: &Scalar) -> Result<Scalar, String> {
    let sum = *a + *b;
    let point = public_point(&sum)?;
    Ok(if point.to_bytes()[31] & 0x80 != 0 {
        -sum
    } else {
        sum
    })
}

/// Signs `msg` with `ask` randomized by `alpha`, as a RedPallas spend authorization.
pub fn sign_spend<R: Rng + CryptoRng>(
    ask: &Scalar,
    alpha: &Scalar,
    msg: &[u8; 32],
    rng: &mut R,
) -> Result<[u8; 64], String> {
    let sk =
        SigningKey::<SpendAuth>::from_bytes(&ask.to_repr()).map_err(|e| format!("bad key: {e}"))?;
    Ok(sk.randomize(alpha).sign(rng, msg).into())
}

fn reversed(mut b: [u8; 32]) -> [u8; 32] {
    b.reverse();
    b
}

/// A scalar as the big-endian integer the contract works with.
pub fn scalar_be(s: &Scalar) -> [u8; 32] {
    reversed(s.to_repr())
}

/// Any 256-bit big-endian integer reduced mod q, as the contract does.
pub fn scalar_from_be_reduced(be: &[u8; 32]) -> Scalar {
    let mut wide = [0u8; 64];
    wide[..32].copy_from_slice(&reversed(*be));
    Scalar::from_uniform_bytes(&wide)
}

/// Affine coordinates of a non-identity point, big-endian.
pub fn affine(p: &pallas::Point) -> Result<([u8; 32], [u8; 32]), String> {
    let c = Option::<Coordinates<pallas::Affine>>::from(p.to_affine().coordinates())
        .ok_or("identity point")?;
    Ok((reversed(c.x().to_repr()), reversed(c.y().to_repr())))
}

pub fn point_from_affine(x: &[u8; 32], y: &[u8; 32]) -> Option<pallas::Point> {
    let x = Option::<pallas::Base>::from(pallas::Base::from_repr(reversed(*x)))?;
    let y = Option::<pallas::Base>::from(pallas::Base::from_repr(reversed(*y)))?;
    Option::<pallas::Affine>::from(pallas::Affine::from_xy(x, y)).map(Into::into)
}
