//! Prints the Pallas vectors the contract tests use, so both sides check the same curve.

use ff::PrimeField;
use stillwater_signer::keys::{self, Scalar};

fn main() {
    let mut scalars = vec![
        Scalar::from(1u64),
        Scalar::from(2u64),
        Scalar::from(3u64),
        -Scalar::from(1u64),
    ];
    let mut s = Scalar::from_u128(0x9e3779b97f4a7c15_f39cc0605cedc835);
    for _ in 0..6 {
        s = s * s + Scalar::from(7u64);
        scalars.push(s);
    }
    let rows: Vec<String> = scalars
        .iter()
        .map(|s| {
            let (x, y) = keys::affine(&keys::public_point(s).unwrap()).unwrap();
            assert!(bool::from(Scalar::from_repr(s.to_repr()).is_some()));
            format!(
                "  {{ \"k\": \"0x{}\", \"x\": \"0x{}\", \"y\": \"0x{}\" }}",
                hex::encode(keys::scalar_be(s)),
                hex::encode(x),
                hex::encode(y)
            )
        })
        .collect();
    println!("[\n{}\n]", rows.join(",\n"));
}
