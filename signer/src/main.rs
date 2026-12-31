//! `stillwater-signer`: the part of Stillwater that holds Zcash keys, on your own machine.

use std::{collections::HashMap, fs, io::Write, path::PathBuf};
use stillwater_signer::{
    chain::{Lightwalletd, ZebraRpc},
    net::Net,
    server::{self, Access, Backend, Helper},
};

const USAGE: &str = "usage:
  stillwater-signer serve --network testnet|regtest [--rpc URL] [--port 8787]
                          [--origin http://localhost:5173] [--token T] [--seed-file PATH]
  stillwater-signer devnet-config [--rpc-port 18232] [--seed-file PATH]";

/// Loads the seed every offer key derives from, creating it on first use (readable by you only).
fn seed(path: &PathBuf) -> Result<[u8; 32], String> {
    let mut seed = [0u8; 32];
    if let Ok(text) = fs::read_to_string(path) {
        hex::decode_to_slice(text.trim(), &mut seed).map_err(|e| format!("bad seed file: {e}"))?;
        return Ok(seed);
    }
    rand::Rng::fill_bytes(&mut rand::rng(), &mut seed);
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options
        .open(path)
        .and_then(|mut f| f.write_all(hex::encode(seed).as_bytes()))
        .map_err(|e| format!("write seed: {e}"))?;
    eprintln!(
        "New seed written to {}. Back it up: every offer key derives from it.",
        path.display()
    );
    Ok(seed)
}

fn devnet_config(miner: &str, rpc_port: &str) -> String {
    format!(
        r#"# A private Zcash chain with every upgrade, including NU8, active from block 1.
[network]
network = "Regtest"
listen_addr = "127.0.0.1:0"
cache_dir = false

[network.testnet_parameters.activation_heights]
NU5 = 1
NU6 = 1
"NU6.1" = 1
"NU6.2" = 1
"NU6.3" = 1
NU7 = 1
NU8 = 1

[rpc]
listen_addr = "127.0.0.1:{rpc_port}"
enable_cookie_auth = false

[state]
ephemeral = true

[mempool]
debug_enable_at_height = 0

[mining]
miner_address = "{miner}"

[tracing]
filter = "warn"
"#
    )
}

fn run() -> Result<(), String> {
    let mut args = std::env::args().skip(1);
    let command = args.next().ok_or(USAGE)?;
    let mut flags = HashMap::new();
    while let Some(flag) = args.next() {
        let name = flag.strip_prefix("--").ok_or(USAGE)?.to_string();
        flags.insert(name, args.next().ok_or(USAGE)?);
    }
    let get =
        |name: &str, default: &str| flags.get(name).cloned().unwrap_or_else(|| default.into());
    let seed_file = flags
        .get("seed-file")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()))
                .join(".stillwater/seed")
        });
    let seed = seed(&seed_file)?;

    match command.as_str() {
        "devnet-config" => {
            let rpc_port = get("rpc-port", "18232");
            let helper = Helper {
                net: Net::Regtest,
                backend: Backend::Zebra(ZebraRpc::new("")),
                seed,
            };
            print!("{}", devnet_config(&helper.miner_address()?, &rpc_port));
            Ok(())
        }
        "serve" => {
            let (net, backend) = match get("network", "").as_str() {
                "regtest" => (
                    Net::Regtest,
                    Backend::Zebra(ZebraRpc::new(get("rpc", "http://127.0.0.1:18232"))),
                ),
                "testnet" => (
                    Net::Test,
                    Backend::Lightwalletd(Lightwalletd::connect(
                        &get("rpc", "https://testnet.zec.rocks:443"),
                        Net::Test,
                    )?),
                ),
                _ => return Err(USAGE.into()),
            };
            let token = flags.get("token").cloned().unwrap_or_else(|| {
                let mut t = [0u8; 16];
                rand::Rng::fill_bytes(&mut rand::rng(), &mut t);
                hex::encode(t)
            });
            let access = Access {
                port: get("port", "8787").parse().map_err(|_| "bad --port")?,
                origin: get("origin", "http://localhost:5173"),
                token,
            };
            server::serve(&Helper { net, backend, seed }, &access, || {
                println!(
                    "helper on http://127.0.0.1:{} for {}",
                    access.port, access.origin
                );
                println!("token: {}", access.token);
            })
        }
        _ => Err(USAGE.into()),
    }
}

fn main() {
    if let Err(e) = run() {
        eprintln!("{e}");
        std::process::exit(1);
    }
}
