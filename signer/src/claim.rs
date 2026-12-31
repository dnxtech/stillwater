//! Spending the joint note once both shares are known.

use crate::keys::{self, Scalar};
use orchard::{
    Anchor, Note,
    circuit::{OrchardCircuitVersion, ProvingKey, VerifyingKey},
    keys::{FullViewingKey, Scope},
    primitives::redpallas,
    tree::MerklePath,
};
use pczt::{
    Pczt,
    roles::{
        creator::Creator, io_finalizer::IoFinalizer, low_level_signer::Signer as LowLevelSigner,
        prover::Prover, signer::Signer, tx_extractor::TransactionExtractor,
    },
};
use rand::rngs::ThreadRng;
use std::sync::OnceLock;
use zcash_primitives::transaction::{
    Transaction,
    builder::{BuildConfig, Builder, BundlePadding},
    fees::zip317::FeeRule,
};
use zcash_protocol::{
    consensus,
    consensus::{BlockHeight, NetworkType},
    memo::MemoBytes,
    value::Zatoshis,
};

fn proving_key() -> &'static ProvingKey {
    static KEY: OnceLock<ProvingKey> = OnceLock::new();
    KEY.get_or_init(|| ProvingKey::build(OrchardCircuitVersion::PostNu6_3))
}

fn verifying_key() -> &'static VerifyingKey {
    static KEY: OnceLock<VerifyingKey> = OnceLock::new();
    KEY.get_or_init(|| VerifyingKey::build(OrchardCircuitVersion::PostNu6_3))
}

/// The joint note and where it sits in the Ironwood commitment tree.
pub struct JointNote {
    pub note: Note,
    pub path: MerklePath,
    pub anchor: Anchor,
}

/// Builds, proves and signs the transaction that spends the joint note. With `amount` unset the
/// whole note, less the fee, goes to `to`; otherwise `amount` goes to `to` and the rest back to the
/// joint address.
#[allow(clippy::too_many_arguments)]
pub fn build_claim<P: consensus::Parameters + Clone>(
    params: P,
    target_height: BlockHeight,
    fvk: &FullViewingKey,
    a: &Scalar,
    b: &Scalar,
    joint: JointNote,
    to: orchard::Address,
    amount: Option<u64>,
    memo: MemoBytes,
) -> Result<Transaction, String> {
    let mut rng: ThreadRng = rand::rng();
    let ask = keys::joint_ask(a, b)?;
    let value = joint.note.value().inner();

    let mut builder = Builder::new(
        params,
        target_height,
        BuildConfig::Standard {
            sapling_anchor: None,
            orchard_anchor: None,
            ironwood_anchor: Some(joint.anchor),
            orchard_padding: BundlePadding::DEFAULT,
            ironwood_padding: BundlePadding::DEFAULT,
        },
    );
    builder
        .add_ironwood_spend::<zcash_primitives::transaction::fees::zip317::FeeError>(
            fvk.clone(),
            joint.note,
            joint.path,
        )
        .map_err(|e| format!("add spend: {e}"))?;
    // One spend and one output pad to two actions either way, so the fee is already known.
    let fee = builder
        .get_fee(&FeeRule::standard())
        .map_err(|e| format!("fee: {e}"))?;
    let rest = value
        .checked_sub(fee.into())
        .filter(|v| *v > 0)
        .ok_or("note does not cover the fee")?;
    let send = amount.unwrap_or(rest);
    let change = rest
        .checked_sub(send)
        .ok_or("note does not cover the amount and fee")?;
    let zat = |v| Zatoshis::from_u64(v).map_err(|e| format!("value: {e:?}"));
    builder
        .add_ironwood_output::<zcash_primitives::transaction::fees::zip317::FeeError>(
            Some(fvk.to_ovk(Scope::External)),
            to,
            zat(send)?,
            memo,
        )
        .map_err(|e| format!("add output: {e}"))?;
    if change > 0 {
        builder
            .add_ironwood_output::<zcash_primitives::transaction::fees::zip317::FeeError>(
                Some(fvk.to_ovk(Scope::External)),
                fvk.address_at(0u32, Scope::External),
                zat(change)?,
                MemoBytes::empty(),
            )
            .map_err(|e| format!("add change: {e}"))?;
    }

    let built = builder
        .build_for_pczt(&mut rng, &FeeRule::standard())
        .map_err(|e| format!("build: {e}"))?;
    let network = built.pczt_parts.params.network_type();
    let spend_index = built
        .ironwood_meta
        .spend_action_index(0)
        .ok_or("spend index missing")?;
    let pczt = Creator::build_from_parts(built.pczt_parts).map_err(|e| format!("create: {e:?}"))?;
    let pczt = IoFinalizer::new(pczt)
        .finalize_io(&mut rng)
        .map_err(|e| format!("finalize io: {e:?}"))?;
    let pczt = Prover::new(pczt)
        .map_err(|e| format!("prover: {e:?}"))?
        .create_ironwood_proof(&mut rng, proving_key())
        .map_err(|e| format!("prove: {e:?}"))?
        .finish();
    let pczt = sign_with_shares(pczt, network, spend_index, &ask, &mut rng)?;

    TransactionExtractor::new(pczt)
        .with_orchard(verifying_key())
        .extract(&mut rng)
        .map_err(|e| format!("extract: {e:?}"))
}

/// Signs one Ironwood spend with a scalar that no wallet holds: read the randomizer and the
/// sighash, sign outside the library, then hand the signature back for verification.
fn sign_with_shares(
    pczt: Pczt,
    network: NetworkType,
    index: usize,
    ask: &Scalar,
    rng: &mut impl rand::CryptoRng,
) -> Result<Pczt, String> {
    let sighash = Signer::new(pczt.clone(), network)
        .map_err(|e| format!("signer: {e:?}"))?
        .ironwood_sighash(index)
        .map_err(|e| format!("sighash: {e:?}"))?;

    let mut alpha = None;
    let pczt = LowLevelSigner::new(pczt)
        .map_err(|e| format!("signer: {e:?}"))?
        .sign_ironwood_with::<pczt::roles::low_level_signer::OrchardParseError, _>(
            |_, bundle, _| {
                alpha = bundle.actions().get(index).and_then(|a| *a.spend().alpha());
                Ok(())
            },
        )
        .map_err(|e| format!("read randomizer: {e:?}"))?
        .finish();
    let alpha = alpha.ok_or("randomizer missing")?;
    let signature = keys::sign_spend(ask, &alpha, &sighash, rng)?;

    let mut signer = Signer::new(pczt, network).map_err(|e| format!("signer: {e:?}"))?;
    signer
        .apply_ironwood_signature(index, redpallas::Signature::from(signature))
        .map_err(|e| format!("signature rejected: {e:?}"))?;
    Ok(signer.finish())
}
