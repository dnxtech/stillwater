//! The four chain calls the helper needs, over Zebra's JSON-RPC (local) or lightwalletd (testnet).

use crate::{net::Net, note};
use orchard::keys::FullViewingKey;
use serde_json::{Value, json};
use std::collections::HashSet;
use zcash_client_backend::proto::service::{
    BlockId, BlockRange, ChainSpec, PoolType, RawTransaction, TxFilter,
    compact_tx_streamer_client::CompactTxStreamerClient,
};
use zcash_primitives::transaction::Transaction;
use zcash_protocol::consensus::{BlockHeight, BranchId};

/// What a pass over a range of blocks tells a viewing key.
#[derive(Default)]
pub struct Scan {
    /// Every Ironwood nullifier revealed in the range: the notes that have been spent.
    pub spent: HashSet<[u8; 32]>,
    /// Heights with an output addressed to the key.
    pub hits: Vec<u32>,
    /// The highest block in the range with any Ironwood action.
    pub last_active: Option<u32>,
}

pub trait Chain {
    fn tip_height(&self) -> Result<u32, String>;
    /// The Ironwood commitment tree at the end of block `height`, as hex.
    fn ironwood_tree(&self, height: u32) -> Result<String, String>;
    fn scan_ironwood(&self, from: u32, to: u32, fvk: &FullViewingKey) -> Result<Scan, String>;
    /// The transactions of one block that carry Ironwood actions, in block order.
    fn ironwood_block(&self, height: u32) -> Result<Vec<Transaction>, String>;
    fn send_raw(&self, bytes: &[u8]) -> Result<(), String>;
}

pub fn serialize(tx: &Transaction) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    tx.write(&mut bytes)
        .map_err(|e| format!("serialize: {e}"))?;
    Ok(bytes)
}

pub struct ZebraRpc {
    url: String,
}

impl ZebraRpc {
    pub fn new(url: impl Into<String>) -> Self {
        Self { url: url.into() }
    }

    pub fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let body = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
        let response = match ureq::post(&self.url).send_json(body) {
            Ok(r) => r,
            Err(ureq::Error::Status(_, r)) => r,
            Err(e) => return Err(format!("{method}: {e}")),
        };
        let mut reply: Value = response.into_json().map_err(|e| format!("{method}: {e}"))?;
        match reply.get("error") {
            Some(e) if !e.is_null() => Err(format!("{method}: {e}")),
            _ => Ok(reply["result"].take()),
        }
    }

    pub fn mine(&self, blocks: u32) -> Result<(), String> {
        self.call("generate", json!([blocks])).map(drop)
    }

    pub fn block_txids(&self, height: u32) -> Result<Vec<String>, String> {
        let block = self.call("getblock", json!([height.to_string(), 1]))?;
        block["tx"]
            .as_array()
            .ok_or("getblock: no transactions")?
            .iter()
            .map(|t| {
                t.as_str()
                    .map(str::to_string)
                    .ok_or_else(|| "getblock: bad txid".into())
            })
            .collect()
    }

    pub fn block_transactions(&self, height: u32) -> Result<Vec<Transaction>, String> {
        self.block_txids(height)?
            .iter()
            .map(|txid| {
                let raw = self.call("getrawtransaction", json!([txid, 0]))?;
                let bytes = hex::decode(raw.as_str().ok_or("getrawtransaction: not hex")?)
                    .map_err(|e| e.to_string())?;
                // v5+ transactions carry their own branch ID; this is only the fallback.
                Transaction::read(&bytes[..], BranchId::Nu8)
                    .map_err(|e| format!("parse {txid}: {e}"))
            })
            .collect()
    }
}

impl Chain for ZebraRpc {
    fn tip_height(&self) -> Result<u32, String> {
        self.call("getblockcount", json!([]))?
            .as_u64()
            .map(|h| h as u32)
            .ok_or_else(|| "getblockcount: not a number".into())
    }

    fn ironwood_tree(&self, height: u32) -> Result<String, String> {
        let state = self.call("z_gettreestate", json!([height.to_string()]))?;
        Ok(state["ironwood"]["commitments"]["finalState"]
            .as_str()
            .unwrap_or_default()
            .to_string())
    }

    fn scan_ironwood(&self, from: u32, to: u32, fvk: &FullViewingKey) -> Result<Scan, String> {
        let mut scan = Scan::default();
        for height in from.max(1)..=to {
            let txs = self.ironwood_block(height)?;
            if txs.is_empty() {
                continue;
            }
            scan.last_active = Some(height);
            for bundle in txs.iter().filter_map(|tx| tx.ironwood_bundle()) {
                scan.spent
                    .extend(bundle.actions().iter().map(|a| a.nullifier().to_bytes()));
            }
            if note::pays(fvk, &txs) {
                scan.hits.push(height);
            }
        }
        Ok(scan)
    }

    fn ironwood_block(&self, height: u32) -> Result<Vec<Transaction>, String> {
        let mut txs = self.block_transactions(height)?;
        txs.retain(|tx| tx.ironwood_bundle().is_some());
        Ok(txs)
    }

    fn send_raw(&self, bytes: &[u8]) -> Result<(), String> {
        self.call("sendrawtransaction", json!([hex::encode(bytes)]))
            .map(drop)
    }
}

type Client = CompactTxStreamerClient<tonic::transport::Channel>;

pub struct Lightwalletd {
    runtime: tokio::runtime::Runtime,
    client: Client,
    net: Net,
}

impl Lightwalletd {
    /// Connects over TLS, for example to `https://testnet.zec.rocks:443`.
    pub fn connect(url: &str, net: Net) -> Result<Self, String> {
        let runtime = tokio::runtime::Runtime::new().map_err(|e| e.to_string())?;
        let channel = runtime.block_on(async {
            tonic::transport::Channel::from_shared(url.to_string())
                .map_err(|e| e.to_string())?
                .tls_config(tonic::transport::ClientTlsConfig::new().with_webpki_roots())
                .map_err(|e| e.to_string())?
                .connect()
                .await
                .map_err(|e| format!("connect {url}: {e:?}"))
        })?;
        Ok(Self {
            runtime,
            client: CompactTxStreamerClient::new(channel),
            net,
        })
    }

    fn block_id(height: u32) -> BlockId {
        BlockId {
            height: height.into(),
            hash: Vec::new(),
        }
    }
}

impl Chain for Lightwalletd {
    fn tip_height(&self) -> Result<u32, String> {
        let mut client = self.client.clone();
        let tip = self
            .runtime
            .block_on(client.get_latest_block(ChainSpec {}))
            .map_err(|e| format!("latest block: {e}"))?;
        Ok(tip.into_inner().height as u32)
    }

    fn ironwood_tree(&self, height: u32) -> Result<String, String> {
        let mut client = self.client.clone();
        let state = self
            .runtime
            .block_on(client.get_tree_state(Self::block_id(height)))
            .map_err(|e| format!("tree state: {e}"))?;
        Ok(state.into_inner().ironwood_tree)
    }

    fn scan_ironwood(&self, from: u32, to: u32, fvk: &FullViewingKey) -> Result<Scan, String> {
        let mut client = self.client.clone();
        self.runtime.block_on(async {
            let range = BlockRange {
                start: Some(Self::block_id(from.max(1))),
                end: Some(Self::block_id(to)),
                pool_types: vec![PoolType::Ironwood as i32],
            };
            let mut stream = client
                .get_block_range(range)
                .await
                .map_err(|e| format!("block range: {e}"))?
                .into_inner();
            let ivk = fvk.to_ivk(orchard::keys::Scope::External).prepare();
            let mut scan = Scan::default();
            while let Some(block) = stream.message().await.map_err(|e| format!("block: {e}"))? {
                let height = block.height as u32;
                let mut hit = false;
                for action in block.vtx.iter().flat_map(|tx| &tx.ironwood_actions) {
                    scan.last_active = Some(height);
                    if let Ok(nullifier) = <[u8; 32]>::try_from(&action.nullifier[..]) {
                        scan.spent.insert(nullifier);
                    }
                    hit |= note::pays_compact(
                        &ivk,
                        &action.nullifier,
                        &action.cmx,
                        &action.ephemeral_key,
                        &action.ciphertext,
                    );
                }
                if hit {
                    scan.hits.push(height);
                }
            }
            Ok(scan)
        })
    }

    fn ironwood_block(&self, height: u32) -> Result<Vec<Transaction>, String> {
        let mut client = self.client.clone();
        let branch = BranchId::for_height(&self.net, BlockHeight::from_u32(height));
        self.runtime.block_on(async {
            let block = client
                .get_block(Self::block_id(height))
                .await
                .map_err(|e| format!("block: {e}"))?
                .into_inner();
            let mut txs = Vec::new();
            for compact in block.vtx {
                // `GetBlock` may leave the Ironwood actions out, so the full transaction decides.
                let raw = client
                    .get_transaction(TxFilter {
                        block: None,
                        index: 0,
                        hash: compact.txid,
                    })
                    .await
                    .map_err(|e| format!("transaction: {e}"))?
                    .into_inner();
                let tx = Transaction::read(&raw.data[..], branch)
                    .map_err(|e| format!("parse transaction: {e}"))?;
                if tx.ironwood_bundle().is_some() {
                    txs.push(tx);
                }
            }
            Ok(txs)
        })
    }

    fn send_raw(&self, bytes: &[u8]) -> Result<(), String> {
        let mut client = self.client.clone();
        let reply = self
            .runtime
            .block_on(client.send_transaction(RawTransaction {
                data: bytes.to_vec(),
                height: 0,
            }))
            .map_err(|e| format!("send: {e}"))?
            .into_inner();
        match reply.error_code {
            0 => Ok(()),
            code => Err(format!("send refused ({code}): {}", reply.error_message)),
        }
    }
}
