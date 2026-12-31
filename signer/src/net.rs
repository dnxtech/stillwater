//! The two Zcash networks the helper runs against.

use zcash_protocol::consensus::{self, BlockHeight, NetworkType, NetworkUpgrade};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Net {
    /// Public testnet.
    Test,
    /// A local Zebra chain with every upgrade active from block 1.
    Regtest,
}

impl consensus::Parameters for Net {
    fn network_type(&self) -> NetworkType {
        match self {
            Net::Test => NetworkType::Test,
            Net::Regtest => NetworkType::Regtest,
        }
    }

    fn activation_height(&self, nu: NetworkUpgrade) -> Option<BlockHeight> {
        match self {
            Net::Test => consensus::TestNetwork.activation_height(nu),
            Net::Regtest => Some(BlockHeight::from_u32(1)),
        }
    }
}
