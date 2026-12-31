//! Finding the joint note in a block and building its witness from the previous tree state.

use crate::claim::JointNote;
use incrementalmerkletree::witness::IncrementalWitness;
use orchard::{
    keys::{FullViewingKey, PreparedIncomingViewingKey, Scope},
    note::{ExtractedNoteCommitment, Nullifier},
    note_encryption::{CompactAction, IronwoodDomain},
    tree::{MerkleHashOrchard, MerklePath},
};
use zcash_note_encryption::EphemeralKeyBytes;
use zcash_primitives::{merkle_tree::read_commitment_tree, transaction::Transaction};

type Tree = incrementalmerkletree::frontier::CommitmentTree<MerkleHashOrchard, 32>;

/// Walks `block` in order, starting from the Ironwood tree as it stood before the block, and
/// returns every note paid to `fvk`, witnessed against the tree at the end of the block.
///
/// `tree_before` is the hex `finalState` that `z_gettreestate` and lightwalletd report.
pub fn find_notes(
    fvk: &FullViewingKey,
    tree_before: &str,
    block: &[Transaction],
) -> Result<Vec<JointNote>, String> {
    let bytes = hex::decode(tree_before).map_err(|e| format!("tree state: {e}"))?;
    let mut tree: Tree = if bytes.is_empty() {
        Tree::empty()
    } else {
        read_commitment_tree(&bytes[..]).map_err(|e| format!("tree state: {e}"))?
    };
    let ivk = fvk.to_ivk(Scope::External).prepare();
    let mut found: Vec<(orchard::Note, IncrementalWitness<MerkleHashOrchard, 32>)> = Vec::new();

    for tx in block {
        let Some(bundle) = tx.ironwood_bundle() else {
            continue;
        };
        for action in bundle.actions() {
            let cmx = MerkleHashOrchard::from_cmx(action.cmx());
            tree.append(cmx).map_err(|()| "tree is full")?;
            for (_, witness) in found.iter_mut() {
                witness.append(cmx).map_err(|()| "tree is full")?;
            }
            let domain = IronwoodDomain::for_action(action);
            if let Some((note, _, _)) =
                zcash_note_encryption::try_note_decryption(&domain, &ivk, action)
            {
                let witness = IncrementalWitness::from_tree(tree.clone()).ok_or("empty tree")?;
                found.push((note, witness));
            }
        }
    }

    found
        .into_iter()
        .map(|(note, witness)| {
            let path: MerklePath = witness.path().ok_or("no path")?.into();
            let anchor = path.root(ExtractedNoteCommitment::from(note.commitment()));
            Ok(JointNote { note, path, anchor })
        })
        .collect()
}

/// True when any Ironwood output in `block` is addressed to `fvk`.
pub fn pays(fvk: &FullViewingKey, block: &[Transaction]) -> bool {
    let ivk = fvk.to_ivk(Scope::External).prepare();
    block
        .iter()
        .filter_map(|tx| tx.ironwood_bundle())
        .flat_map(|b| b.actions().iter())
        .any(|action| {
            let domain = IronwoodDomain::for_action(action);
            zcash_note_encryption::try_note_decryption(&domain, &ivk, action).is_some()
        })
}

/// [`pays`] for one compact action, as lightwalletd streams them.
pub fn pays_compact(
    ivk: &PreparedIncomingViewingKey,
    nullifier: &[u8],
    cmx: &[u8],
    ephemeral_key: &[u8],
    ciphertext: &[u8],
) -> bool {
    let (Ok(nullifier), Ok(cmx), Ok(epk), Ok(ciphertext)) = (
        <[u8; 32]>::try_from(nullifier),
        <[u8; 32]>::try_from(cmx),
        <[u8; 32]>::try_from(ephemeral_key),
        <[u8; 52]>::try_from(ciphertext),
    ) else {
        return false;
    };
    let (Some(nullifier), Some(cmx)) = (
        Option::from(Nullifier::from_bytes(&nullifier)),
        Option::from(ExtractedNoteCommitment::from_bytes(&cmx)),
    ) else {
        return false;
    };
    let action = CompactAction::from_parts(nullifier, cmx, EphemeralKeyBytes(epk), ciphertext);
    let domain = IronwoodDomain::for_compact_action(&action);
    zcash_note_encryption::try_compact_note_decryption(&domain, ivk, &action).is_some()
}
