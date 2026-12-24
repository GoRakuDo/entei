//! Announces a publicly reachable Entei entry node to the gateway directory
//! Worker (`POST https://entei-fnaddress.gorakudo.org/announce`).
//!
//! The node signs `"<nodeId>|<addr>|<ts>"` with its Ed25519 key under the
//! domain `entei-gateway-directory:v1`, framed exactly like freenet-crypto's
//! `SigningKeySet::sign` (the Worker rebuilds the same bytes in
//! `announceMessageBytes`). `nodeId` is the node's raw 32-byte Ed25519 public
//! key (64 lowercase hex) and equals `pubkeyHex`.
//!
//! The key here is the directory identity only — it is NOT the join-gate
//! credential (docs/FREENET_SOCIAL_TIMELINE.md §11) and is never logged.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use freenet_crypto::{AlgId, SigningKeySet};

/// Default dialable entry address (DNS name; router forwards 33702).
pub const DEFAULT_ADDR: &str = "entei-fnaddress.gorakudo.org:33702";
/// Default Worker base URL.
pub const DEFAULT_URL: &str = "https://entei-fnaddress.gorakudo.org";
/// Domain string the Worker pins (`ANNOUNCE_DOMAIN` in
/// `workers/entei-gateway-directory/src/index.js`).
pub const ANNOUNCE_DOMAIN: &str = "entei-gateway-directory:v1";
const SEED_LEN: usize = 32;
const KEY_DIR: &str = "entei-gateway-announcer";
const KEY_FILE: &str = "key.hex";
const HTTP_TIMEOUT: Duration = Duration::from_secs(20);

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn hex_decode(text: &str) -> Result<Vec<u8>, String> {
    let bytes = text.as_bytes();
    if bytes.len() % 2 != 0 {
        return Err("invalid hex length".to_string());
    }
    let nibble = |b: u8| -> Option<u8> {
        match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            b'A'..=b'F' => Some(b - b'A' + 10),
            _ => None,
        }
    };
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks_exact(2) {
        let hi = nibble(pair[0]).ok_or_else(|| "invalid hex digit".to_string())?;
        let lo = nibble(pair[1]).ok_or_else(|| "invalid hex digit".to_string())?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

/// Canonical payload covered by the announce signature:
/// `"<nodeId>|<addr or empty>|<ts>"`.
pub fn announce_payload(node_id: &str, addr: Option<&str>, ts_ms: u64) -> String {
    format!("{node_id}|{}|{ts_ms}", addr.unwrap_or(""))
}

fn keyset_from_seed(seed: &[u8; SEED_LEN]) -> Option<SigningKeySet> {
    SigningKeySet::from_seed(seed, &[AlgId::ED25519]).ok()
}

/// `nodeId`: the raw 32-byte Ed25519 public key as lowercase hex.
pub fn pubkey_for_seed(seed: &[u8; SEED_LEN]) -> Option<String> {
    let keys = keyset_from_seed(seed)?;
    let vk = keys.verifying_keys().get(AlgId::ED25519)?.body().to_vec();
    Some(hex_encode(&vk))
}

/// Sign an announce payload with the raw 32-byte Ed25519 seed.
/// Returns `(pubkey hex, sig hex)` — untagged 32-byte key and 64-byte
/// signature, both lowercase hex, as the Worker expects.
pub fn sign_announcement(seed: &[u8; SEED_LEN], payload: &[u8]) -> Option<(String, String)> {
    let keys = keyset_from_seed(seed)?;
    let sigs = keys.sign(ANNOUNCE_DOMAIN.as_bytes(), payload).ok()?;
    let sig = sigs.get(AlgId::ED25519)?;
    let vk = keys.verifying_keys();
    let pubkey = vk.get(AlgId::ED25519)?;
    Some((hex_encode(pubkey.body()), hex_encode(sig.body())))
}

/// Default key path: `$XDG_CONFIG_HOME/entei-gateway-announcer/key.hex` or
/// `$HOME/.config/entei-gateway-announcer/key.hex` (`%USERPROFILE%` on
/// Windows).
pub fn default_key_path() -> Result<PathBuf, String> {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .map(|home| PathBuf::from(home).join(".config"))
        })
        .ok_or_else(|| "cannot determine config directory (set HOME)".to_string())?;
    Ok(base.join(KEY_DIR).join(KEY_FILE))
}

/// Read the 32-byte seed from `path` (64 hex chars), or generate a fresh one
/// and save it with mode 0600 when the file does not exist. The seed value is
/// never included in errors.
pub fn load_or_create_seed(path: &Path) -> Result<[u8; SEED_LEN], String> {
    if path.is_file() {
        let text = std::fs::read_to_string(path)
            .map_err(|e| format!("cannot read key file {}: {e}", path.display()))?;
        let bytes = hex_decode(text.trim())
            .map_err(|_| format!("key file {} is not valid hex", path.display()))?;
        let seed: [u8; SEED_LEN] = bytes.as_slice().try_into().map_err(|_| {
            format!("key file {} must hold 32 bytes (64 hex chars)", path.display())
        })?;
        return Ok(seed);
    }

    if let Some(dir) = path.parent() {
        create_private_dir(dir)?;
    }
    let mut seed = [0u8; SEED_LEN];
    getrandom::fill(&mut seed).map_err(|e| format!("os random unavailable: {e}"))?;
    write_private_new_file(path, &hex_encode(&seed))?;
    Ok(seed)
}

fn create_private_dir(dir: &Path) -> Result<(), String> {
    if dir.is_dir() {
        return Ok(());
    }
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(dir)
        .map_err(|e| format!("cannot create config dir {}: {e}", dir.display()))
}

fn write_private_new_file(path: &Path, content: &str) -> Result<(), String> {
    use std::io::Write as _;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .map_err(|e| format!("cannot create key file {}: {e}", path.display()))?;
    file.write_all(format!("{content}\n").as_bytes())
        .map_err(|e| format!("cannot write key file {}: {e}", path.display()))
}

struct Args {
    addr: String,
    url: String,
    key_path: Option<PathBuf>,
}

fn usage() -> String {
    format!(
        "usage: entei-gateway-announcer [--key PATH] [--addr HOST:PORT] [--url URL]\n\
         defaults: addr={DEFAULT_ADDR} url={DEFAULT_URL} key=<config-dir>/{KEY_DIR}/{KEY_FILE}"
    )
}

fn parse_args() -> Result<Args, String> {
    let mut addr = DEFAULT_ADDR.to_string();
    let mut url = DEFAULT_URL.to_string();
    let mut key_path = None;
    let mut iter = std::env::args().skip(1);
    while let Some(arg) = iter.next() {
        let mut value = |flag: &str| -> Result<String, String> {
            iter.next()
                .ok_or_else(|| format!("{flag} requires a value\n{}", usage()))
        };
        match arg.as_str() {
            "--addr" => addr = value("--addr")?,
            "--url" => url = value("--url")?,
            "--key" => key_path = Some(PathBuf::from(value("--key")?)),
            "--help" | "-h" => return Err(usage()),
            other => return Err(format!("unknown argument: {other}\n{}", usage())),
        }
    }
    if addr.is_empty() || addr.len() > 300 || addr.contains(char::is_whitespace) {
        return Err(format!("invalid addr: {addr}"));
    }
    let url = url.trim_end_matches('/').to_string();
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err(format!("invalid url: {url}"));
    }
    Ok(Args {
        addr,
        url,
        key_path,
    })
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn main() {
    let exit_code = match run() {
        Ok(line) => {
            eprintln!("{line}");
            0
        }
        Err(error) => {
            eprintln!("announce failed: {error}");
            1
        }
    };
    std::process::exit(exit_code);
}

fn run() -> Result<String, String> {
    let args = parse_args()?;
    let key_path = match args.key_path {
        Some(path) => path,
        None => default_key_path()?,
    };
    let seed = load_or_create_seed(&key_path)?;
    let ts = now_ms();
    // Public key first (needed to build the payload); `None` only if the seed
    // is unusable, in which case the error names no key material.
    let node_id = pubkey_for_seed(&seed).ok_or_else(|| "key derivation failed".to_string())?;
    let payload = announce_payload(&node_id, Some(&args.addr), ts);
    let (pubkey_hex, sig) =
        sign_announcement(&seed, payload.as_bytes()).ok_or_else(|| "signing failed".to_string())?;
    if pubkey_hex != node_id {
        return Err("derived public key mismatch".to_string());
    }
    let body = serde_json::json!({
        "nodeId": node_id,
        "addr": args.addr,
        "pubkeyHex": node_id,
        "reachable": true,
        "ts": ts,
        "sig": sig,
    });
    let client = reqwest::blocking::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .build()
        .map_err(|e| format!("http client: {e}"))?;
    let url = format!("{}/announce", args.url);
    let response = client
        .post(&url)
        .json(&body)
        .send()
        .map_err(|e| format!("POST {url}: {e}"))?;
    let status = response.status();
    let text = response.text().unwrap_or_default();
    if !status.is_success() {
        return Err(format!("POST {url} returned {status}: {}", text.trim()));
    }
    let parsed: serde_json::Value =
        serde_json::from_str(&text).map_err(|_| format!("unexpected response: {}", text.trim()))?;
    if parsed.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return Err(format!("directory refused: {}", text.trim()));
    }
    Ok(format!(
        "announce ok: nodeId={node_id} addr={} ts={ts} stored={}",
        args.addr,
        parsed.get("stored").and_then(|v| v.as_bool()).unwrap_or(false)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "entei-gateway-announcer-test-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn signature_framing_matches_worker_fixed_vector() {
        // Same vector pinned by `workers/entei-gateway-directory/test/worker.test.js`
        // and `src-tauri/src/freenet_node.rs`: seed [7u8; 32], payload
        // "x|10.0.0.2:33702|1730000000000".
        let seed = [7u8; SEED_LEN];
        let payload = announce_payload("x", Some("10.0.0.2:33702"), 1_730_000_000_000);
        assert_eq!(payload, "x|10.0.0.2:33702|1730000000000");
        let (pubkey_hex, sig_hex) = sign_announcement(&seed, payload.as_bytes()).unwrap();
        assert_eq!(
            pubkey_hex,
            "50682ea921df075e8d392a6d5a7197ca8cfcde639da2ac4d20969e8bd45fa1e4"
        );
        assert_eq!(
            sig_hex,
            "e1b574142af5d933af90071783b2709546414ee60e25282927e9a4b2f036e7822e483c69ea0dc44ecdcdca1fd9e0bd2c59f1bf41fde45f537404223664312400"
        );
    }

    #[test]
    fn payload_format() {
        assert_eq!(announce_payload("abc", None, 7), "abc||7");
        assert_eq!(announce_payload("abc", Some("h:1"), 7), "abc|h:1|7");
    }

    #[test]
    fn creates_private_key_once_and_reuses_same_identity() {
        let dir = temp_dir("key");
        let path = dir.join("sub").join("key.hex");
        let first = load_or_create_seed(&path).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert_eq!(text.trim().len(), 64);
        assert_eq!(text.trim(), hex_encode(&first));
        // Two loads (≈ two runs) yield the same seed and nodeId.
        let second = load_or_create_seed(&path).unwrap();
        assert_eq!(first, second);
        let (id1, _) = sign_announcement(&first, b"p").unwrap();
        let (id2, _) = sign_announcement(&second, b"p").unwrap();
        assert_eq!(id1, id2);
        assert_eq!(id1.len(), 64);
        assert!(id1.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
            let dir_mode = std::fs::metadata(path.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_malformed_key_file() {
        let dir = temp_dir("bad");
        let path = dir.join("key.hex");
        std::fs::write(&path, "zz\n").unwrap();
        assert!(load_or_create_seed(&path).is_err());
        std::fs::write(&path, "0011\n").unwrap();
        assert!(load_or_create_seed(&path).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hex_roundtrip() {
        let bytes: Vec<u8> = (0u8..32).collect();
        assert_eq!(hex_decode(&hex_encode(&bytes)).unwrap(), bytes);
        assert!(hex_decode("abc").is_err());
        assert!(hex_decode("zz").is_err());
    }
}
