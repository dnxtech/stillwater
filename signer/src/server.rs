//! The helper's HTTP interface, bound to localhost.
//!
//! Every request needs the bearer token printed at startup, and a browser request must come from
//! the configured origin. The seed never leaves this process.

use crate::{
    chain::{Chain, Lightwalletd, ZebraRpc},
    keys,
    net::Net,
    note,
    party::{self, Context, Identity, Point, Word},
};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sha3::{Digest, Keccak256};
use std::io::Read;
use tiny_http::{Header, Method, Request, Response};
use zcash_address::unified::{self, Container, Encoding, Receiver, Revision, Uitem};
use zcash_protocol::consensus::Parameters;

pub enum Backend {
    Zebra(ZebraRpc),
    Lightwalletd(Lightwalletd),
}

impl Backend {
    fn chain(&self) -> &dyn Chain {
        match self {
            Backend::Zebra(c) => c,
            Backend::Lightwalletd(c) => c,
        }
    }
}

pub struct Helper {
    pub net: Net,
    pub backend: Backend,
    pub seed: Word,
}

fn word(s: &str) -> Result<Word, String> {
    let s = s.strip_prefix("0x").unwrap_or(s);
    let mut out = [0u8; 32];
    hex::decode_to_slice(format!("{s:0>64}"), &mut out).map_err(|e| format!("bad word: {e}"))?;
    Ok(out)
}

fn fixed<const N: usize>(s: &str) -> Result<[u8; N], String> {
    hex::decode(s.strip_prefix("0x").unwrap_or(s))
        .map_err(|e| format!("bad hex: {e}"))?
        .try_into()
        .map_err(|_| format!("expected {N} bytes"))
}

fn bytes(s: &str) -> Result<Vec<u8>, String> {
    hex::decode(s.strip_prefix("0x").unwrap_or(s)).map_err(|e| format!("bad hex: {e}"))
}

fn show(b: &[u8]) -> String {
    format!("0x{}", hex::encode(b))
}

fn point(p: &[String]) -> Result<Point, String> {
    match p {
        [x, y] => Ok([word(x)?, word(y)?]),
        _ => Err("a point is [x, y]".into()),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ctx {
    chain_id: u64,
    contract: String,
    offer_id: u64,
}

/// What every per-offer request carries.
#[derive(Deserialize)]
struct Offer {
    /// Each side's card as the contract stores it: 33-byte public key, then the 32-byte offer nonce.
    me: String,
    peer: String,
    ctx: Ctx,
}

impl Offer {
    fn parts<'a>(&self, seed: &'a Word) -> Result<(Identity<'a>, [u8; 33], Context), String> {
        let me: [u8; 65] = fixed(&self.me)?;
        let peer: [u8; 65] = fixed(&self.peer)?;
        let id = Identity {
            seed,
            nonce: me[33..].try_into().expect("32 bytes"),
        };
        if id.public_key()? != me[..33] {
            return Err("this offer was made with another helper seed".into());
        }
        Ok((
            id,
            peer[..33].try_into().expect("33 bytes"),
            Context {
                chain_id: self.ctx.chain_id,
                contract: fixed(&self.ctx.contract)?,
                offer_id: self.ctx.offer_id,
            },
        ))
    }
}

#[derive(Deserialize)]
struct CandidatesReq {
    #[serde(flatten)]
    offer: Offer,
    role: u8,
    poster: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckCandidatesReq {
    #[serde(flatten)]
    offer: Offer,
    peer_role: u8,
    poster: String,
    points: Vec<String>,
    commitments: Vec<String>,
    proofs: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckHalfReq {
    #[serde(flatten)]
    offer: Offer,
    peer_role: u8,
    index: u8,
    value: String,
    point: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JointReq {
    #[serde(flatten)]
    offer: Offer,
    saver_point: Vec<String>,
    buyer_point: Vec<String>,
    #[serde(default)]
    from_height: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SweepReq {
    #[serde(flatten)]
    joint: JointReq,
    role: u8,
    my_index: u8,
    peer_index: u8,
    peer_value: String,
    to: String,
}

fn parse<T: DeserializeOwned>(body: &Value) -> Result<T, String> {
    serde_json::from_value(body.clone()).map_err(|e| format!("bad request: {e}"))
}

impl Helper {
    fn address(&self, raw: &orchard::Address) -> String {
        unified::Address::try_from_items(
            Revision::R0,
            vec![Uitem::Data(Receiver::Orchard(raw.to_raw_address_bytes()))],
        )
        .expect("one shielded receiver is a valid unified address")
        .encode(&self.net.network_type())
    }

    /// The Orchard receiver of a unified address on this helper's network.
    fn receiver(&self, address: &str) -> Result<orchard::Address, String> {
        let (network, _, ua) =
            unified::Address::decode(address).map_err(|e| format!("bad address: {e}"))?;
        if network != self.net.network_type() {
            return Err("address is for another Zcash network".into());
        }
        ua.items()
            .into_iter()
            .find_map(|r| match r {
                Receiver::Orchard(raw) => {
                    Option::from(orchard::Address::from_raw_address_bytes(&raw))
                }
                _ => None,
            })
            .ok_or_else(|| "address has no shielded (Orchard/Ironwood) receiver".into())
    }

    /// A wallet the helper holds outright, standing in for the demo users' own wallets. Test chains only.
    fn dev_wallet(
        &self,
        label: &str,
    ) -> Result<(keys::Scalar, keys::Scalar, orchard::keys::FullViewingKey), String> {
        let id = Identity {
            seed: &self.seed,
            nonce: Keccak256::digest(format!("dev:{label}")).into(),
        };
        let (a, b) = (id.share(0), id.share(1));
        let fvk = keys::joint_fvk(
            &keys::public_point(&a)?,
            &keys::public_point(&b)?,
            &id.nonce,
        )
        .ok_or("no valid dev wallet")?;
        Ok((a, b, fvk))
    }

    pub fn miner_address(&self) -> Result<String, String> {
        Ok(self.address(&keys::joint_address(&self.dev_wallet("miner")?.2)))
    }

    fn zebra(&self) -> Result<&ZebraRpc, String> {
        match (&self.backend, self.net) {
            (Backend::Zebra(z), Net::Regtest) => Ok(z),
            _ => Err("this only works on a local regtest chain".into()),
        }
    }

    /// Sends `amount` zatoshis from the miner's newest coinbase note, then mines it.
    fn dev_fund(&self, to: orchard::Address, amount: u64) -> Result<String, String> {
        let zebra = self.zebra()?;
        zebra.mine(1)?;
        let tip = zebra.tip_height()?;
        let (a, b, fvk) = self.dev_wallet("miner")?;
        let coinbase = note::find_notes(
            &fvk,
            &zebra.ironwood_tree(tip - 1)?,
            &zebra.block_transactions(tip)?,
        )?
        .into_iter()
        .next()
        .ok_or("no coinbase note: is zebrad mining to the helper's address?")?;
        let txid = party::spend(
            zebra,
            self.net,
            tip,
            &fvk,
            &a,
            &b,
            coinbase,
            to,
            Some(amount),
        )?;
        zebra.mine(1)?;
        Ok(txid)
    }

    /// Where to start scanning a demo wallet. Regtest is short; testnet needs the caller to say.
    fn wallet_birthday(&self, body: &Value) -> Result<u32, String> {
        match (self.net, body["fromHeight"].as_u64()) {
            (_, Some(height)) => Ok(height as u32),
            (Net::Regtest, None) => Ok(1),
            (Net::Test, None) => Err("fromHeight missing".into()),
        }
    }

    /// Testnet: sends `amount` zatoshis from a demo wallet, change back to it. It waits in the mempool.
    fn wallet_send(
        &self,
        label: &str,
        from: u32,
        to: orchard::Address,
        amount: u64,
    ) -> Result<String, String> {
        let chain = self.backend.chain();
        let (a, b, fvk) = self.dev_wallet(label)?;
        let (tip, notes) = party::scan(chain, &fvk, from)?;
        // Spend the largest note: one spend is all this builds, and it must also cover the fee.
        let note = notes
            .into_iter()
            .max_by_key(|n| n.joint.note.value().inner())
            .filter(|n| n.joint.note.value().inner() > amount)
            .ok_or("no single note in the demo wallet covers that amount")?;
        party::spend(
            chain,
            self.net,
            tip,
            &fvk,
            &a,
            &b,
            note.joint,
            to,
            Some(amount),
        )
    }

    pub fn handle(&self, path: &str, body: &Value) -> Result<Value, String> {
        let chain = self.backend.chain();
        match path {
            "/info" => Ok(json!({
                "network": if self.net == Net::Test { "testnet" } else { "regtest" },
                "tip": chain.tip_height()?,
            })),
            "/new" => {
                let mut nonce = [0u8; 32];
                rand::Rng::fill_bytes(&mut rand::rng(), &mut nonce);
                let id = Identity {
                    seed: &self.seed,
                    nonce,
                };
                Ok(json!({"card": show(&[&id.public_key()?[..], &nonce].concat())}))
            }
            "/candidates" => {
                let r: CandidatesReq = parse(body)?;
                let (id, peer, ctx) = r.offer.parts(&self.seed)?;
                let posted = party::candidates(&id, &peer, &ctx, r.role, &fixed(&r.poster)?)?;
                Ok(json!({
                    "points": posted.points.iter().flatten().map(|w| show(w)).collect::<Vec<_>>(),
                    "commitments": posted.commitments.iter().map(|w| show(w)).collect::<Vec<_>>(),
                    "proofs": show(&posted.proofs),
                    "values": posted.values.iter().map(|w| show(w)).collect::<Vec<_>>(),
                }))
            }
            "/check-candidates" => {
                let r: CheckCandidatesReq = parse(body)?;
                let (id, peer, ctx) = r.offer.parts(&self.seed)?;
                let points = r
                    .points
                    .chunks(2)
                    .map(point)
                    .collect::<Result<Vec<_>, _>>()?;
                let commitments = r
                    .commitments
                    .iter()
                    .map(|c| word(c))
                    .collect::<Result<Vec<_>, _>>()?;
                party::check_candidates(
                    &id,
                    &peer,
                    &ctx,
                    r.peer_role,
                    &fixed(&r.poster)?,
                    &points,
                    &commitments,
                    &bytes(&r.proofs)?,
                )?;
                Ok(json!({"ok": true}))
            }
            "/check-half" => {
                let r: CheckHalfReq = parse(body)?;
                let (id, peer, ctx) = r.offer.parts(&self.seed)?;
                let (honest, mask) = party::check_half(
                    &id,
                    &peer,
                    &ctx,
                    r.peer_role,
                    r.index,
                    &word(&r.value)?,
                    &point(&r.point)?,
                )?;
                Ok(json!({"honest": honest, "mask": show(&mask)}))
            }
            "/address" => {
                let r: JointReq = parse(body)?;
                let (id, peer, ctx) = r.offer.parts(&self.seed)?;
                let fvk = party::joint_fvk(
                    &id,
                    &peer,
                    &ctx,
                    &point(&r.saver_point)?,
                    &point(&r.buyer_point)?,
                )?;
                Ok(json!({"address": self.address(&keys::joint_address(&fvk))}))
            }
            "/deposit" => {
                let r: JointReq = parse(body)?;
                let (id, peer, ctx) = r.offer.parts(&self.seed)?;
                let fvk = party::joint_fvk(
                    &id,
                    &peer,
                    &ctx,
                    &point(&r.saver_point)?,
                    &point(&r.buyer_point)?,
                )?;
                let (tip, notes) = party::scan(chain, &fvk, r.from_height)?;
                // The largest single payment, not the sum: a deposit split into dust is not worth its fees.
                let largest = notes
                    .iter()
                    .max_by_key(|n| (n.joint.note.value().inner(), std::cmp::Reverse(n.height)));
                Ok(json!({
                    "zatoshis": largest.map_or(0, |n| n.joint.note.value().inner()),
                    "confirmations": largest.map_or(0, |n| tip + 1 - n.height),
                }))
            }
            "/sweep" => {
                let r: SweepReq = parse(body)?;
                let (id, peer, ctx) = r.joint.offer.parts(&self.seed)?;
                let sweep = party::sweep(
                    chain,
                    self.net,
                    &id,
                    &peer,
                    &ctx,
                    r.role,
                    r.my_index,
                    r.peer_index,
                    &word(&r.peer_value)?,
                    &point(&r.joint.saver_point)?,
                    &point(&r.joint.buyer_point)?,
                    self.receiver(&r.to)?,
                    r.joint.from_height,
                )?;
                if let Ok(zebra) = self.zebra() {
                    zebra.mine(1)?;
                }
                Ok(json!({"txids": sweep.txids, "zatoshis": sweep.zatoshis}))
            }
            "/dev/address" => {
                let label = body["label"].as_str().ok_or("label missing")?;
                Ok(
                    json!({"address": self.address(&keys::joint_address(&self.dev_wallet(label)?.2))}),
                )
            }
            "/dev/balance" => {
                let label = body["label"].as_str().ok_or("label missing")?;
                let (_, _, fvk) = self.dev_wallet(label)?;
                let (_, notes) = party::scan(chain, &fvk, self.wallet_birthday(body)?)?;
                let total: u64 = notes.iter().map(|n| n.joint.note.value().inner()).sum();
                Ok(json!({"zatoshis": total}))
            }
            "/dev/fund" => {
                let to = self.receiver(body["address"].as_str().ok_or("address missing")?)?;
                let amount = body["amount"].as_u64().ok_or("amount missing")?;
                let txid = if self.net == Net::Regtest {
                    self.dev_fund(to, amount)?
                } else {
                    let label = body["label"].as_str().ok_or("label missing")?;
                    self.wallet_send(label, self.wallet_birthday(body)?, to, amount)?
                };
                Ok(json!({"txid": txid}))
            }
            _ => Err("unknown request".into()),
        }
    }
}

pub struct Access {
    pub port: u16,
    pub origin: String,
    pub token: String,
}

fn header<'a>(request: &'a Request, name: &'static str) -> Option<&'a str> {
    request
        .headers()
        .iter()
        .find(|h| h.field.equiv(name))
        .map(|h| h.value.as_str())
}

impl Access {
    /// Refuses other web pages and DNS-rebound hosts, then requires the token.
    fn check(
        &self,
        host: Option<&str>,
        origin: Option<&str>,
        auth: Option<&str>,
    ) -> Result<(), (u16, &'static str)> {
        let hosts = [
            format!("127.0.0.1:{}", self.port),
            format!("localhost:{}", self.port),
        ];
        if !host.is_some_and(|h| hosts.iter().any(|a| a == h)) {
            return Err((403, "wrong host"));
        }
        if origin.is_some_and(|o| o != self.origin) {
            return Err((403, "origin not allowed"));
        }
        if auth.and_then(|a| a.strip_prefix("Bearer ")) != Some(self.token.as_str()) {
            return Err((401, "missing or wrong token"));
        }
        Ok(())
    }

    fn respond(&self, request: Request, status: u16, body: Value) {
        let cors = [
            ("Content-Type", "application/json"),
            ("Access-Control-Allow-Origin", self.origin.as_str()),
            (
                "Access-Control-Allow-Headers",
                "authorization, content-type",
            ),
            ("Access-Control-Allow-Methods", "POST"),
            ("Access-Control-Allow-Private-Network", "true"),
        ];
        let mut response = Response::from_string(body.to_string()).with_status_code(status);
        for (name, value) in cors {
            if let Ok(h) = Header::from_bytes(name, value) {
                response.add_header(h);
            }
        }
        let _ = request.respond(response);
    }
}

/// Serves until the process is stopped. One request at a time: proving is the only slow one.
pub fn serve(helper: &Helper, access: &Access, ready: impl FnOnce()) -> Result<(), String> {
    let server = tiny_http::Server::http(("127.0.0.1", access.port)).map_err(|e| e.to_string())?;
    // Only now: a token printed for a port someone else holds would be handed to them.
    ready();
    for mut request in server.incoming_requests() {
        if *request.method() == Method::Options {
            access.respond(request, 204, Value::Null);
            continue;
        }
        let allowed = access.check(
            header(&request, "Host"),
            header(&request, "Origin"),
            header(&request, "Authorization"),
        );
        if let Err((status, why)) = allowed {
            access.respond(request, status, json!({"error": why}));
            continue;
        }
        let mut text = String::new();
        let body: Result<Value, String> = request
            .as_reader()
            .take(64 * 1024)
            .read_to_string(&mut text)
            .map_err(|e| e.to_string())
            .and_then(|_| {
                serde_json::from_str(if text.is_empty() { "{}" } else { &text })
                    .map_err(|e| e.to_string())
            });
        let path = request.url().to_string();
        match body.and_then(|body| helper.handle(&path, &body)) {
            Ok(value) => access.respond(request, 200, value),
            Err(error) => access.respond(request, 400, json!({"error": error})),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::Access;

    #[test]
    fn only_the_configured_page_with_the_token_gets_in() {
        let access = Access {
            port: 8787,
            origin: "http://localhost:5173".into(),
            token: "t0ken".into(),
        };
        let host = Some("127.0.0.1:8787");
        let ok = Some("Bearer t0ken");
        assert!(
            access
                .check(host, Some("http://localhost:5173"), ok)
                .is_ok()
        );
        assert!(access.check(host, None, ok).is_ok());
        assert_eq!(
            access
                .check(host, Some("https://evil.example"), ok)
                .unwrap_err()
                .0,
            403
        );
        assert_eq!(
            access
                .check(Some("evil.example:8787"), None, ok)
                .unwrap_err()
                .0,
            403
        );
        assert_eq!(
            access
                .check(host, None, Some("Bearer guess"))
                .unwrap_err()
                .0,
            401
        );
        assert_eq!(access.check(host, None, None).unwrap_err().0, 401);
    }
}
