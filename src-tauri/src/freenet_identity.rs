//! Local identity: the encrypted key material stored on this device.
//! ---------------------------------------------------------------------------
//! The secret is ONE 32-byte master seed. The Ed25519 signing key is derived
//! from it deterministically (BLAKE3 `derive_key`), so the seed is the only
//! thing on disk:
//!
//! `<app_data_dir>/freenet-identity/identity.json`
//! ```json
//! {
//!   "version": 1,
//!   "kdf": "argon2id:m=19456,t=2,p=1",
//!   "salt": "<hex 16B>",
//!   "nonce": "<hex 24B>",
//!   "created_at": 1730000000000,
//!   "author_id": "<base58 key set id>",
//!   "pubkey_hex": "<hex tagged Ed25519 verifying key>",
//!   "ciphertext": "<hex XChaCha20-Poly1305(seed)>"
//! }
//! ```
//!
//! Backward-compatibility contract (frozen on-disk format and id derivation):
//! - The `freenet-identity` directory name, the file layout, the Argon2id KDF
//!   label and the XChaCha20-Poly1305 AAD (the serialized header) are unchanged
//!   from the shipped format, so existing `identity.json` files open as-is.
//! - `pubkey_hex` is the canonical tagged verifying-key-set encoding of the
//!   Ed25519 key written by the legacy `freenet-crypto` crate:
//!   `u16be(0x0001) || u32be(32) || ed25519_pubkey[32]`.
//! - `author_id` is `base58(BLAKE3-derive_key("freenet-crypto v1 2026-12
//!   key-set-id", u32be(len("entei identity v1")) || "entei identity v1" ||
//!   pubkey_hex bytes))`, reproducing the legacy `key_set_id` byte for byte.
//! - The Ed25519 secret key is the first 32 bytes of the 48-byte BLAKE3 XOF
//!   `derive_key("freenet-crypto v1 2026-12 signing-key seed",
//!   u16be(0x0001) || seed)` — the same per-algorithm derivation the legacy
//!   `SigningKeySet::from_seed` used.
//! The crate itself no longer depends on `freenet-crypto` or any Freenet crate;
//! only `ed25519-dalek`, `blake3` and `bs58` remain for this derivation.
//!
//! - The header fields are plaintext (so the identity can be shown before it is
//!   unlocked) and are the AEAD's **AAD**: tampering with any of them breaks
//!   decryption.
//! - The password is stretched with **Argon2id** (19 MiB, t=2, p=1 — the crate's
//!   default and OWASP's minimum) into a 32-byte key, and the seed is sealed
//!   with **XChaCha20-Poly1305** (24-byte random nonce). A wrong password is an
//!   AEAD tag failure.
//! - The unlocked seed lives in `Zeroizing<[u8;32]>` inside a Rust `Mutex` and
//!   is **never** handed to JS. JS only ever sees the public status
//!   (`authorId` / `pubkeyHex`).
//!
//! IPC rules:
//! - Commands taking a password (`create` / `unlock` / `import_backup`) are
//!   called by the web layer through the RAW `invoke` (not `tracedInvoke`), and
//!   this module never writes the password into the trace journal either.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use ed25519_dalek::SigningKey;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use zeroize::Zeroizing;

/// App-data subdirectory holding the identity file. **Do not rename**: existing
/// installs already have their key material at this path.
const IDENTITY_DIR: &str = "freenet-identity";
/// Identity file name inside [`IDENTITY_DIR`].
const IDENTITY_FILE: &str = "identity.json";
/// File format version (bump = a new on-disk layout).
const IDENTITY_VERSION: u32 = 1;
/// The KDF parameters used when SEALING a new identity.
///
/// The header records whatever these were at seal time, and `open_identity`
/// reads that record back — so raising these numbers later keeps every existing
/// file readable instead of locking the user out of their own key material.
const KDF_M_COST: u32 = argon2::Params::DEFAULT_M_COST;
const KDF_T_COST: u32 = argon2::Params::DEFAULT_T_COST;
const KDF_P_COST: u32 = argon2::Params::DEFAULT_P_COST;

/// Format of the header's `kdf` string: `argon2id:m=<MiB blocks>,t=<passes>,p=<threads>`.
/// Parsed (not just compared) on unlock, so the file itself carries the cost.
const KDF_ALGORITHM: &str = "argon2id";

/// BLAKE3 `derive_key` context for the per-algorithm signing seed (frozen with
/// the shipped identity format — see the module docs).
const SIGNING_SEED_CONTEXT: &str = "freenet-crypto v1 2026-12 signing-key seed";
/// BLAKE3 `derive_key` context for the key-set id (frozen — see module docs).
const KEY_SET_ID_CONTEXT: &str = "freenet-crypto v1 2026-12 key-set-id";
/// Domain string bound into the author id.
const AUTHOR_DOMAIN: &[u8] = b"entei identity v1";
/// Tagged algorithm id for Ed25519 in the canonical key-set encoding.
const ED25519_ALG_ID: u16 = 0x0001;
/// Ed25519 raw public key length.
const ED25519_PUBKEY_LEN: usize = 32;
/// Tagged verifying-key-set encoding length for one Ed25519 key:
/// `u16be alg | u32be len | 32-byte pubkey`.
const TAGGED_PUBKEY_LEN: usize = 6 + ED25519_PUBKEY_LEN;

/// Build the `kdf` header string for the given cost parameters.
fn kdf_label(m_cost: u32, t_cost: u32, p_cost: u32) -> String {
    format!("{KDF_ALGORITHM}:m={m_cost},t={t_cost},p={p_cost}")
}

/// The Argon2 cost parameters recorded in a header's `kdf` string.
///
/// Strict on purpose: an unparseable or out-of-range value is an error, never a
/// silent fallback to the defaults (a fallback would derive the wrong key and
/// report "wrong password" for a file that is merely newer than this build).
fn parse_kdf(label: &str) -> Result<argon2::Params, String> {
    let unsupported = || format!("unsupported kdf {label}");
    let (algorithm, rest) = label.split_once(':').ok_or_else(unsupported)?;
    if algorithm != KDF_ALGORITHM {
        return Err(unsupported());
    }
    let mut m_cost: Option<u32> = None;
    let mut t_cost: Option<u32> = None;
    let mut p_cost: Option<u32> = None;
    for field in rest.split(',') {
        let (key, value) = field.split_once('=').ok_or_else(unsupported)?;
        let parsed: u32 = value.parse().map_err(|_| unsupported())?;
        match key {
            "m" => m_cost = Some(parsed),
            "t" => t_cost = Some(parsed),
            "p" => p_cost = Some(parsed),
            // An unknown key means the string came from a different format, not
            // from this one with extra numbers — refuse rather than guess.
            _ => return Err(unsupported()),
        }
    }
    let (Some(m_cost), Some(t_cost), Some(p_cost)) = (m_cost, t_cost, p_cost) else {
        return Err(unsupported());
    };
    // Sanity caps. The label is plaintext in a file an attacker (or a corrupted
    // disk) can rewrite, and `Params::new` accepts absurd costs — so without
    // these a doctored `identity.json` would make unlock try a multi-gigabyte
    // allocation for an unbounded time. The caps are generous against any real
    // Argon2id setting (OWASP's strongest listed profile is 19 MiB; 1 GiB with
    // 16 passes / 16 lanes is far beyond any interactive KDF) while keeping the
    // worst case bounded.
    if m_cost > MAX_KDF_M_COST {
        return Err(format!("kdf m_cost {m_cost} exceeds {MAX_KDF_M_COST}: {label}"));
    }
    if t_cost > MAX_KDF_T_COST {
        return Err(format!("kdf t_cost {t_cost} exceeds {MAX_KDF_T_COST}: {label}"));
    }
    if p_cost > MAX_KDF_P_COST {
        return Err(format!("kdf p_cost {p_cost} exceeds {MAX_KDF_P_COST}: {label}"));
    }
    argon2::Params::new(m_cost, t_cost, p_cost, None)
        .map_err(|e| format!("invalid kdf {label}: {e}"))
}

/// Upper bound on the Argon2id memory cost the parser will accept, in KiB
/// (1 048 576 KiB = 1 GiB). See the comment in [`parse_kdf`].
const MAX_KDF_M_COST: u32 = 1_048_576;
/// Upper bound on the Argon2id pass count the parser will accept.
const MAX_KDF_T_COST: u32 = 16;
/// Upper bound on the Argon2id lane count the parser will accept.
const MAX_KDF_P_COST: u32 = 16;
/// Argon2 salt length.
const SALT_LEN: usize = 16;
/// XChaCha20-Poly1305 nonce length.
const NONCE_LEN: usize = 24;
/// Master seed length.
const SEED_LEN: usize = 32;
/// Derived symmetric key length.
const KEY_LEN: usize = 32;
/// Upper bound on a password (Argon2's own input cap is far larger; this only
/// stops a caller from making one key-derivation take forever).
const MAX_PASSWORD_LEN: usize = 1024;

/// Service / account pair for the OS credential store (Windows Credential
/// Manager, macOS Keychain). Kept constant so the account name cannot drift
/// between `create`, `unlock`, `lock` and startup auto-unlock.
#[cfg(any(target_os = "windows", target_os = "macos"))]
const KEYRING_SERVICE: &str = "org.gorakudo.entei";
#[cfg(any(target_os = "windows", target_os = "macos"))]
const KEYRING_ACCOUNT: &str = "freenet-identity-password";
/// Key inside the Android Keystore-backed store (`tauri-plugin-modules` /
/// `SecureStore.kt`).
#[cfg(target_os = "android")]
const ANDROID_SECURE_STORE_KEY: &str = "freenet-identity-password";

/// The plaintext part of the identity file. These exact fields are the AEAD's
/// associated data, serialized by `serde_json` in declaration order — so the
/// decrypt side re-serializes the parsed header and must produce the same bytes.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
struct IdentityHeader {
    version: u32,
    kdf: String,
    salt: String,
    nonce: String,
    created_at: u64,
    author_id: String,
    pubkey_hex: String,
}

/// The on-disk file: plaintext header + hex ciphertext of the seed.
#[derive(Serialize, Deserialize)]
struct IdentityFile {
    #[serde(flatten)]
    header: IdentityHeader,
    ciphertext: String,
}

/// Public identity status handed to the web layer (never contains the seed).
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IdentityStatus {
    /// Whether an identity file exists on disk.
    pub exists: bool,
    /// Whether the seed is currently unlocked in memory.
    pub unlocked: bool,
    /// Base58 of the 32-byte key-set id; `None` when no readable identity
    /// exists.
    pub author_id: Option<String>,
    /// Hex of the canonical tagged verifying-key-set encoding; `None` when no
    /// readable identity exists.
    pub pubkey_hex: Option<String>,
    /// Retained for wire-shape compatibility with the web layer. The Freenet
    /// profile contract is no longer bundled, so this is always `None`.
    pub profile_contract_id: Option<String>,
}

/// The unlocked master seed. `Zeroizing` wipes it when the slot is cleared
/// (`lock`) or replaced (another `unlock`).
fn unlocked_slot() -> &'static Mutex<Option<Zeroizing<[u8; SEED_LEN]>>> {
    static SLOT: OnceLock<Mutex<Option<Zeroizing<[u8; SEED_LEN]>>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

fn lock_slot() -> MutexGuard<'static, Option<Zeroizing<[u8; SEED_LEN]>>> {
    // A poisoned mutex here would only mean another command panicked while
    // holding it; the slot itself is still a valid Option, so recover.
    unlocked_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Copy of the unlocked 32-byte master seed, if the identity is unlocked.
///
/// Used only by `nakama_runtime` to derive the Nakama signing key when the
/// identity is unlocked at startup. Never handed to JS. The returned value is
/// `Zeroizing`, so the caller's copy is wiped when it drops.
pub(crate) fn unlocked_seed_copy() -> Option<Zeroizing<[u8; SEED_LEN]>> {
    lock_slot().as_ref().map(|seed| Zeroizing::new(**seed))
}

fn identity_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let root = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("app_data_dir unavailable: {e}"))?;
    Ok(root.join(IDENTITY_DIR))
}

fn identity_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(identity_dir(app)?.join(IDENTITY_FILE))
}

/// OS CSPRNG fill.
fn random_bytes(buf: &mut [u8]) -> Result<(), String> {
    getrandom::fill(buf).map_err(|e| format!("os random unavailable: {e}"))
}

/// Derive the Ed25519 signing key from the 32-byte master seed (pure, no I/O).
///
/// Matches the legacy `freenet-crypto` derivation exactly: the first 32 bytes
/// of the 48-byte BLAKE3 XOF output for
/// `derive_key("freenet-crypto v1 2026-12 signing-key seed", u16be(0x0001) || seed)`.
pub(crate) fn signing_key_from_seed(seed: &[u8; SEED_LEN]) -> SigningKey {
    let mut hasher = blake3::Hasher::new_derive_key(SIGNING_SEED_CONTEXT);
    hasher.update(&ED25519_ALG_ID.to_be_bytes());
    hasher.update(seed);
    let mut okm = Zeroizing::new([0u8; 48]);
    hasher.finalize_xof().fill(&mut okm[..]);
    let mut key_bytes = Zeroizing::new([0u8; 32]);
    key_bytes.copy_from_slice(&okm[..32]);
    SigningKey::from_bytes(&key_bytes)
}

/// Canonical tagged verifying-key-set encoding of the Ed25519 key:
/// `u16be(0x0001) || u32be(32) || pubkey[32]` (38 bytes).
fn tagged_pubkey_bytes(seed: &[u8; SEED_LEN]) -> [u8; TAGGED_PUBKEY_LEN] {
    let pubkey = signing_key_from_seed(seed).verifying_key().to_bytes();
    let mut tagged = [0u8; TAGGED_PUBKEY_LEN];
    tagged[0..2].copy_from_slice(&ED25519_ALG_ID.to_be_bytes());
    tagged[2..6].copy_from_slice(&(ED25519_PUBKEY_LEN as u32).to_be_bytes());
    tagged[6..].copy_from_slice(&pubkey);
    tagged
}

/// `base58(BLAKE3-derive_key(KEY_SET_ID_CONTEXT, u32be(len(domain)) || domain ||
/// tagged_pubkey_bytes))` — byte-identical to the legacy `key_set_id`.
fn author_id_from_tagged_pubkey(tagged: &[u8]) -> String {
    let mut hasher = blake3::Hasher::new_derive_key(KEY_SET_ID_CONTEXT);
    hasher.update(&(AUTHOR_DOMAIN.len() as u32).to_be_bytes());
    hasher.update(AUTHOR_DOMAIN);
    hasher.update(tagged);
    bs58::encode(hasher.finalize().as_bytes()).into_string()
}

/// Public identity derived from a seed: `(author_id, pubkey_hex)`.
fn public_identity(seed: &[u8; SEED_LEN]) -> Result<(String, String), String> {
    let tagged = tagged_pubkey_bytes(seed);
    let author_id = author_id_from_tagged_pubkey(&tagged);
    Ok((author_id, hex_encode(&tagged)))
}

/// Argon2id stretch of `password` with `salt` into a 32-byte key, using the
/// cost parameters recorded in the identity file.
fn derive_key(
    password: &str,
    salt: &[u8; SALT_LEN],
    params: argon2::Params,
) -> Result<Zeroizing<[u8; KEY_LEN]>, String> {
    if password.len() > MAX_PASSWORD_LEN {
        return Err("password too long".to_string());
    }
    let argon = argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params);
    let mut key = Zeroizing::new([0u8; KEY_LEN]);
    argon
        .hash_password_into(password.as_bytes(), salt, &mut key[..])
        .map_err(|e| format!("key derivation failed: {e}"))?;
    Ok(key)
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn hex_decode(text: &str) -> Result<Vec<u8>, String> {
    if text.len() % 2 != 0 {
        return Err("invalid hex length".to_string());
    }
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks_exact(2) {
        let hi = hex_nibble(pair[0]).ok_or_else(|| "invalid hex digit".to_string())?;
        let lo = hex_nibble(pair[1]).ok_or_else(|| "invalid hex digit".to_string())?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Seal `seed` under `password` into a complete [`IdentityFile`].
///
/// The header (including salt/nonce/author/public key) is built first, then
/// serialized as the AEAD's AAD, then the seed is encrypted with a fresh
/// 24-byte nonce.
fn seal_identity(
    seed: &[u8; SEED_LEN],
    password: &str,
    created_at: u64,
) -> Result<IdentityFile, String> {
    let (author_id, pubkey_hex) = public_identity(seed)?;
    let mut salt = [0u8; SALT_LEN];
    random_bytes(&mut salt)?;
    let mut nonce_bytes = [0u8; NONCE_LEN];
    random_bytes(&mut nonce_bytes)?;

    let header = IdentityHeader {
        version: IDENTITY_VERSION,
        kdf: kdf_label(KDF_M_COST, KDF_T_COST, KDF_P_COST),
        salt: hex_encode(&salt),
        nonce: hex_encode(&nonce_bytes),
        created_at,
        author_id,
        pubkey_hex,
    };
    let aad = serde_json::to_vec(&header).map_err(|e| format!("header encode failed: {e}"))?;
    let params = parse_kdf(&header.kdf)?;
    let key = derive_key(password, &salt, params)?;
    let cipher = XChaCha20Poly1305::new_from_slice(&key[..])
        .map_err(|_| "cipher init failed".to_string())?;
    let ciphertext = cipher
        .encrypt(
            XNonce::from_slice(&nonce_bytes),
            Payload {
                msg: &seed[..],
                aad: &aad,
            },
        )
        .map_err(|_| "encryption failed".to_string())?;
    Ok(IdentityFile {
        header,
        ciphertext: hex_encode(&ciphertext),
    })
}

/// Open an [`IdentityFile`] with `password`. A wrong password (or any tampered
/// header field) is an AEAD tag failure.
fn open_identity(file: &IdentityFile, password: &str) -> Result<Zeroizing<[u8; SEED_LEN]>, String> {
    if file.header.version != IDENTITY_VERSION {
        return Err(format!(
            "unsupported identity version {}",
            file.header.version
        ));
    }
    // The cost parameters come from the FILE, not from this build's constants:
    // a future build that raises them must still open today's files.
    let params = parse_kdf(&file.header.kdf)?;
    let salt_bytes = hex_decode(&file.header.salt)?;
    let salt: [u8; SALT_LEN] = salt_bytes
        .as_slice()
        .try_into()
        .map_err(|_| "invalid salt length".to_string())?;
    let nonce_vec = hex_decode(&file.header.nonce)?;
    let nonce: [u8; NONCE_LEN] = nonce_vec
        .as_slice()
        .try_into()
        .map_err(|_| "invalid nonce length".to_string())?;
    let ciphertext = hex_decode(&file.ciphertext)?;
    let aad = serde_json::to_vec(&file.header).map_err(|e| format!("header encode failed: {e}"))?;
    let key = derive_key(password, &salt, params)?;
    let cipher = XChaCha20Poly1305::new_from_slice(&key[..])
        .map_err(|_| "cipher init failed".to_string())?;
    let plaintext = cipher
        .decrypt(
            XNonce::from_slice(&nonce),
            Payload {
                msg: &ciphertext,
                aad: &aad,
            },
        )
        .map_err(|_| "wrong password".to_string())?;
    let seed: [u8; SEED_LEN] = plaintext
        .as_slice()
        .try_into()
        .map_err(|_| "corrupt identity payload".to_string())?;
    // Defense in depth: the header claims an author id; the seed must produce
    // exactly that identity (a swapped header or swapped ciphertext is caught
    // here even if both were re-sealed somehow).
    let (author_id, pubkey_hex) = public_identity(&seed)?;
    if author_id != file.header.author_id || pubkey_hex != file.header.pubkey_hex {
        return Err("identity header does not match the decrypted seed".to_string());
    }
    Ok(Zeroizing::new(seed))
}

fn read_identity_file(path: &Path) -> Result<IdentityFile, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("identity file unreadable: {e}"))?;
    serde_json::from_slice(&bytes).map_err(|e| format!("identity file corrupt: {e}"))
}

/// Read the plaintext header without unlocking (for `status`).
fn read_header(path: &Path) -> Option<IdentityHeader> {
    read_identity_file(path).ok().map(|file| file.header)
}

/// Write the identity file atomically: temp file in the same directory, then
/// rename over the target.
fn write_identity_file(dir: &Path, path: &Path, file: &IdentityFile) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(file).map_err(|e| format!("encode failed: {e}"))?;
    write_identity_bytes(dir, path, &bytes)
}

/// Write raw identity-file bytes atomically (temp file in the same directory,
/// then rename over the target). Used both by `seal_identity` writes and by
/// backup restore, which must preserve the imported blob byte for byte.
fn write_identity_bytes(dir: &Path, path: &Path, bytes: &[u8]) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("identity dir not creatable: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, bytes).map_err(|e| format!("identity write failed: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, path).map_err(|e| format!("identity rename failed: {e}"))?;
    Ok(())
}

/// Base64-encode the raw on-disk `identity.json` bytes for a portable backup.
///
/// The file is ALREADY encrypted (Argon2id + XChaCha20-Poly1305); this helper
/// never unlocks it and never exposes the seed. Reading the exact bytes keeps
/// the backup byte-identical to what the device would have written itself.
pub(crate) fn export_identity_blob(path: &Path) -> Result<String, String> {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine as _;
    let bytes = std::fs::read(path).map_err(|e| format!("identity file unreadable: {e}"))?;
    // Refuse to export something that is not a readable identity file: a corrupt
    // file must not become a backup nobody can ever restore.
    let _: IdentityFile =
        serde_json::from_slice(&bytes).map_err(|e| format!("identity file corrupt: {e}"))?;
    Ok(STANDARD.encode(&bytes))
}

/// Decode a backup `blob` (base64 of `identity.json`), verify it opens with
/// `password`, and return the seed plus the raw bytes to write.
///
/// Pure so the round-trip is testable without an `AppHandle`: the command
/// writes the returned bytes to the local identity path and stores the seed.
pub(crate) fn decode_identity_backup(
    blob: &str,
    password: &str,
) -> Result<(Zeroizing<[u8; SEED_LEN]>, Vec<u8>), String> {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine as _;
    if password.is_empty() {
        return Err("password required".to_string());
    }
    let bytes = STANDARD
        .decode(blob)
        .map_err(|_| "backup blob is not valid base64".to_string())?;
    let file: IdentityFile = serde_json::from_slice(&bytes)
        .map_err(|e| format!("backup blob is not an identity file: {e}"))?;
    let seed = open_identity(&file, &password)?;
    Ok((seed, bytes))
}

/// Restore a local identity from a backup blob: decode + open with `password`,
/// write the raw bytes to `path` (atomically), and return the unlocked seed.
///
/// Refuses to overwrite an existing identity file — restoring over key material
/// that is already on disk would silently destroy it.
pub(crate) fn import_identity_blob(
    dir: &Path,
    path: &Path,
    blob: &str,
    password: &str,
) -> Result<Zeroizing<[u8; SEED_LEN]>, String> {
    if path.exists() {
        return Err("identity already exists".to_string());
    }
    let (seed, bytes) = decode_identity_backup(blob, password)?;
    write_identity_bytes(dir, path, &bytes)?;
    Ok(seed)
}

/// Persist the identity password in the OS secure store, best-effort.
///
/// Windows/macOS go through the `keyring` crate (Credential Manager / Keychain);
/// Android goes through `tauri-plugin-modules`' Kotlin `SecureStore` (Android
/// Keystore AES/GCM + private SharedPreferences). Other targets keep no
/// persistent store, so the identity stays locked after a restart and the
/// reader is asked for the password (fallback, never a hard failure).
///
/// Never logs the password and never writes it to a file on disk.
///
/// Async on purpose: the Android branch awaits the Kotlin secure-store bridge
/// directly, so it can be called from inside an async command (on the tokio
/// runtime) without `block_on` panicking with "Cannot start a runtime from
/// within a runtime".
async fn store_identity_password(app: &AppHandle, password: &str) {
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        let _ = app;
        if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT) {
            let _ = entry.set_password(password);
        }
    }
    #[cfg(target_os = "android")]
    {
        let _ = tauri_plugin_modules::ankidroid::secure_store_set(
            app,
            ANDROID_SECURE_STORE_KEY.to_string(),
            password.to_string(),
        )
        .await;
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "android")))]
    {
        let _ = (app, password);
    }
}

/// Read the stored identity password from the OS secure store, or `None` when
/// the store is unavailable or has no entry (the caller stays locked).
fn load_identity_password(app: &AppHandle) -> Option<String> {
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        let _ = app;
        let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT).ok()?;
        match entry.get_password() {
            Ok(password) if !password.is_empty() => Some(password),
            _ => None,
        }
    }
    #[cfg(target_os = "android")]
    {
        tauri::async_runtime::block_on(
            tauri_plugin_modules::ankidroid::secure_store_get(
                app,
                ANDROID_SECURE_STORE_KEY.to_string(),
            ),
        )
        .ok()
        .flatten()
        .filter(|password| !password.is_empty())
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "android")))]
    {
        let _ = app;
        None
    }
}

/// Remove the stored identity password from the OS secure store (explicit lock).
///
/// Async for the same reason as [`store_identity_password`]: the Android
/// branch awaits the Kotlin bridge instead of calling `block_on` inside the
/// tokio runtime.
async fn clear_identity_password(app: &AppHandle) {
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        let _ = app;
        if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT) {
            let _ = entry.delete_credential();
        }
    }
    #[cfg(target_os = "android")]
    {
        let _ = tauri_plugin_modules::ankidroid::secure_store_delete(
            app,
            ANDROID_SECURE_STORE_KEY.to_string(),
        )
        .await;
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "android")))]
    {
        let _ = app;
    }
}

/// Open the identity at `path` with a password read from the OS secure store.
///
/// Pure so the auto-unlock decision is testable without a real credential
/// store: `Some(correct)` unlocks, `None` or a stale/wrong value fails closed
/// (the identity stays locked and the reader falls back to entering the
/// password).
fn unlock_with_stored_password(
    path: &Path,
    stored: Option<&str>,
) -> Result<Zeroizing<[u8; SEED_LEN]>, String> {
    let password = stored
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "no stored password".to_string())?;
    if !path.is_file() {
        return Err("no identity".to_string());
    }
    let file = read_identity_file(path)?;
    open_identity(&file, password)
}

/// Silent startup auto-unlock from the OS secure store.
///
/// Returns `true` when the seed is unlocked in memory afterwards (already
/// unlocked counts). Any failure (no stored password, inaccessible store,
/// corrupt file, stale password) is fail-soft: the slot stays locked and the
/// reader falls back to the password screen. A stored value that no longer
/// opens the file is cleared so it cannot keep failing on every start.
pub fn auto_unlock(app: &AppHandle) -> bool {
    if lock_slot().is_some() {
        return true;
    }
    let path = match identity_path(app) {
        Ok(path) => path,
        Err(_) => return false,
    };
    let stored = load_identity_password(app).map(Zeroizing::new);
    match unlock_with_stored_password(&path, stored.as_ref().map(|value| value.as_str())) {
        Ok(seed) => {
            *lock_slot() = Some(seed);
            true
        }
        Err(_) => {
            if stored.is_some() {
                // `auto_unlock` runs synchronously from `.setup`, outside the
                // tokio runtime context, so `block_on` is safe here.
                let _ = tauri::async_runtime::block_on(clear_identity_password(app));
            }
            false
        }
    }
}

/// Build the status reply from disk + the in-memory slot. Never throws: a
/// missing or corrupt file simply reads as "no readable author id".
fn status_for(app: &AppHandle) -> IdentityStatus {
    let path = match identity_path(app) {
        Ok(path) => path,
        Err(_) => {
            return IdentityStatus {
                exists: false,
                unlocked: false,
                author_id: None,
                pubkey_hex: None,
                profile_contract_id: None,
            }
        }
    };
    let exists = path.is_file();
    let header = if exists { read_header(&path) } else { None };
    let unlocked = lock_slot().is_some();
    IdentityStatus {
        exists,
        unlocked,
        profile_contract_id: None,
        author_id: header.as_ref().map(|h| h.author_id.clone()),
        pubkey_hex: header.as_ref().map(|h| h.pubkey_hex.clone()),
    }
}

/* ------------------------------------------------------------------------ */
/* IPC commands                                                              */
/* ------------------------------------------------------------------------ */

/// Public identity status. Contains no secret, so the web layer may journal it.
#[tauri::command]
pub fn freenet_identity_status(app: AppHandle) -> IdentityStatus {
    status_for(&app)
}

/// Create a new identity: OS-random seed → encrypted file → unlocked in memory.
/// Fails if an identity file already exists (never overwrites key material).
///
/// **Password-bearing command**: call through the raw `invoke`, not
/// `tracedInvoke`, and never log the argument here.
#[tauri::command]
pub async fn freenet_identity_create(
    app: AppHandle,
    password: String,
) -> Result<IdentityStatus, String> {
    if password.is_empty() {
        return Err("password required".to_string());
    }
    let dir = identity_dir(&app)?;
    let path = dir.join(IDENTITY_FILE);
    if path.exists() {
        return Err("identity already exists".to_string());
    }
    let mut seed = Zeroizing::new([0u8; SEED_LEN]);
    random_bytes(&mut seed[..])?;
    let created_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let file = seal_identity(&seed, &password, created_at)?;
    write_identity_file(&dir, &path, &file)?;
    *lock_slot() = Some(seed);
    store_identity_password(&app, &password).await;
    if let Some(seed) = unlocked_seed_copy() {
        crate::nakama_runtime::sync_identity_unlocked(&app, &seed).await;
    }
    Ok(status_for(&app))
}

/// Unlock the identity with its password. A wrong password is an AEAD tag
/// failure (`Err("wrong password")`) and leaves the slot untouched.
///
/// **Password-bearing command**: call through the raw `invoke`, not
/// `tracedInvoke`, and never log the argument here.
#[tauri::command]
pub async fn freenet_identity_unlock(
    app: AppHandle,
    password: String,
) -> Result<IdentityStatus, String> {
    if password.is_empty() {
        return Err("password required".to_string());
    }
    let path = identity_path(&app)?;
    if !path.is_file() {
        return Err("no identity".to_string());
    }
    let file = read_identity_file(&path)?;
    let seed = open_identity(&file, &password)?;
    *lock_slot() = Some(seed);
    store_identity_password(&app, &password).await;
    if let Some(seed) = unlocked_seed_copy() {
        crate::nakama_runtime::sync_identity_unlocked(&app, &seed).await;
    }
    Ok(status_for(&app))
}

/// Lock: wipe the unlocked seed from memory (`Zeroizing` zeroizes on drop) and
/// remove the stored password so the next launch asks for it again.
#[tauri::command]
pub async fn freenet_identity_lock(app: AppHandle) -> IdentityStatus {
    clear_identity_password(&app).await;
    *lock_slot() = None;
    // The unlocked seed is gone from memory: replace the identity-backed
    // Nakama service with an ephemeral read-only one as well, and wait for
    // the switch so no write can slip through after the lock resolves.
    crate::nakama_runtime::sync_identity_locked(&app).await;
    status_for(&app)
}

/// Export the encrypted identity file as a base64 blob for a portable backup.
///
/// Requires the identity to be UNLOCKED: backing up key material is an action
/// the reader has just authenticated for (create/unlock). The bytes are already
/// encrypted on disk, so this never exposes the seed.
#[tauri::command]
pub fn freenet_identity_export_backup(app: AppHandle) -> Result<String, String> {
    if lock_slot().is_none() {
        return Err("identity locked".to_string());
    }
    let path = identity_path(&app)?;
    if !path.is_file() {
        return Err("no identity".to_string());
    }
    export_identity_blob(&path)
}

/// Restore a local identity from a backup blob.
///
/// Decodes the blob, opens it with `password` (a wrong password is an AEAD tag
/// failure and writes nothing), then saves it as this device's identity and
/// unlocks it. Refuses to overwrite an existing identity file.
///
/// **Password-bearing command**: call through the raw `invoke`, not
/// `tracedInvoke`, and never log the argument here.
#[tauri::command]
pub async fn freenet_identity_import_backup(
    app: AppHandle,
    blob: String,
    password: String,
) -> Result<IdentityStatus, String> {
    if password.is_empty() {
        return Err("password required".to_string());
    }
    let dir = identity_dir(&app)?;
    let path = dir.join(IDENTITY_FILE);
    let seed = import_identity_blob(&dir, &path, &blob, &password)?;
    *lock_slot() = Some(seed);
    store_identity_password(&app, &password).await;
    if let Some(seed) = unlocked_seed_copy() {
        crate::nakama_runtime::sync_identity_unlocked(&app, &seed).await;
    }
    Ok(status_for(&app))
}

/* ------------------------------------------------------------------------ */
/* Tests                                                                     */
/* ------------------------------------------------------------------------ */

#[cfg(test)]
mod tests {
    use super::*;

    const SEED: [u8; SEED_LEN] = [0x5a; SEED_LEN];

    #[test]
    fn sealed_identity_round_trips_with_the_right_password() {
        let file = seal_identity(&SEED, "correct horse battery staple", 1_730_000_000_000).unwrap();
        assert_eq!(file.header.version, 1);
        assert_eq!(file.header.kdf, kdf_label(KDF_M_COST, KDF_T_COST, KDF_P_COST));
        assert_eq!(file.header.created_at, 1_730_000_000_000);
        // The ciphertext is not the seed in disguise.
        assert_ne!(hex_decode(&file.ciphertext).unwrap(), SEED.to_vec());

        let opened = open_identity(&file, "correct horse battery staple").unwrap();
        assert_eq!(&opened[..], &SEED[..]);
    }

    #[test]
    fn a_wrong_password_is_rejected() {
        let file = seal_identity(&SEED, "right-password", 1).unwrap();
        assert!(open_identity(&file, "wrong-password").is_err());
    }

    #[test]
    fn a_tampered_header_is_rejected_by_the_aad() {
        let mut file = seal_identity(&SEED, "pw", 1).unwrap();
        // Flip the timestamp: plaintext header changed → AAD mismatch → tag fail.
        file.header.created_at += 1;
        assert!(open_identity(&file, "pw").is_err());
    }

    #[test]
    fn a_swapped_author_id_is_rejected() {
        let mut file = seal_identity(&SEED, "pw", 1).unwrap();
        file.header.author_id = "1".repeat(44);
        assert!(open_identity(&file, "pw").is_err());
    }

    #[test]
    fn the_header_fields_are_plaintext_and_match_the_seed() {
        let file = seal_identity(&SEED, "pw", 42).unwrap();
        let (author_id, pubkey_hex) = public_identity(&SEED).unwrap();
        assert_eq!(file.header.author_id, author_id);
        assert_eq!(file.header.pubkey_hex, pubkey_hex);
        // On disk the header is readable without the password.
        let json = serde_json::to_string(&file).unwrap();
        assert!(json.contains("\"author_id\""));
        assert!(json.contains("\"version\":1"));
        assert!(!json.contains("correct"));
        // The JSON round-trips through the struct (the flatten attribute).
        let parsed: IdentityFile = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.header, file.header);
        assert_eq!(parsed.ciphertext, file.ciphertext);
    }

    #[test]
    fn two_seals_use_fresh_salt_and_nonce() {
        let a = seal_identity(&SEED, "pw", 1).unwrap();
        let b = seal_identity(&SEED, "pw", 1).unwrap();
        assert_ne!(a.header.salt, b.header.salt);
        assert_ne!(a.header.nonce, b.header.nonce);
        assert_ne!(a.ciphertext, b.ciphertext);
    }

    #[test]
    fn a_different_seed_produces_a_different_author_and_pubkey() {
        let (author_a, pubkey_a) = public_identity(&[0x11; SEED_LEN]).unwrap();
        let (author_b, pubkey_b) = public_identity(&[0x22; SEED_LEN]).unwrap();
        assert_ne!(author_a, author_b);
        assert_ne!(pubkey_a, pubkey_b);
    }

    /// COMPATIBILITY FREEZE: the public identity derivation for seed = 32 ×
    /// `0x5a` must match the legacy `freenet-crypto` (`SigningKeySet::from_seed`
    /// + `key_set_id`) values byte for byte — captured in the frozen identity
    /// fixture and asserted here as literals so a regression breaks the build
    /// without depending on the removed crates.
    #[test]
    fn public_identity_matches_the_legacy_freenet_crypto_derivation() {
        const LEGACY_AUTHOR_ID: &str =
            "FvqMkhBQKFbBg26F25sAwC7LkXVyDwz8XNu9hy4Knq1P";
        const LEGACY_PUBKEY_HEX: &str =
            "000100000020d125c85ab1171d53e0da031c729d75acee07334f3b0efe4258ce71e9551cfddc";
        let (author_id, pubkey_hex) = public_identity(&SEED).unwrap();
        assert_eq!(author_id, LEGACY_AUTHOR_ID);
        assert_eq!(pubkey_hex, LEGACY_PUBKEY_HEX);
        // The tagged encoding shape: u16be alg (0x0001) | u32be len (32) | key.
        let tagged = hex_decode(&pubkey_hex).unwrap();
        assert_eq!(tagged.len(), TAGGED_PUBKEY_LEN);
        assert_eq!(&tagged[0..2], &[0x00, 0x01]);
        assert_eq!(&tagged[2..6], &[0x00, 0x00, 0x00, 0x20]);
        // The author id is a canonical base58 32-byte value (43–44 chars).
        assert!((43..=44).contains(&author_id.len()));
        assert_eq!(bs58::decode(&author_id).into_vec().unwrap().len(), 32);
        // Ed25519 derivation is deterministic.
        assert_eq!(public_identity(&SEED).unwrap(), (author_id, pubkey_hex));
    }

    #[test]
    fn kdf_label_round_trips_through_the_parser() {
        let label = kdf_label(KDF_M_COST, KDF_T_COST, KDF_P_COST);
        assert_eq!(label, "argon2id:m=19456,t=2,p=1");
        let params = parse_kdf(&label).unwrap();
        assert_eq!(params.m_cost(), argon2::Params::DEFAULT.m_cost());
        assert_eq!(params.t_cost(), argon2::Params::DEFAULT.t_cost());
        assert_eq!(params.p_cost(), argon2::Params::DEFAULT.p_cost());
    }

    #[test]
    fn the_parser_reads_other_costs_and_refuses_garbage() {
        // A file sealed by a FUTURE build with a heavier cost still parses — this
        // is the whole point of reading the header instead of comparing it.
        let heavier = parse_kdf("argon2id:m=65536,t=3,p=2").unwrap();
        assert_eq!((heavier.m_cost(), heavier.t_cost(), heavier.p_cost()), (65536, 3, 2));
        // Unknown algorithm, unknown key, missing key, non-numeric, out of range.
        assert!(parse_kdf("scrypt:m=1,t=1,p=1").is_err());
        assert!(parse_kdf("argon2id:m=1,t=1,p=1,x=9").is_err());
        assert!(parse_kdf("argon2id:m=1,t=1").is_err());
        assert!(parse_kdf("argon2id:m=lots,t=1,p=1").is_err());
        assert!(parse_kdf("argon2id").is_err());
        assert!(parse_kdf("argon2id:m=1,t=0,p=1").is_err(), "t_cost 0 is out of range");
    }

    /// A doctored or corrupted header must not be able to make unlock allocate
    /// unbounded memory or spin for unbounded time. The caps are enforced before
    /// `Params::new`, so the failure is a cheap `Err`.
    #[test]
    fn the_parser_refuses_absurd_costs_from_a_tampered_header() {
        // Exactly at the cap: still accepted (the caps are inclusive).
        let at_cap = parse_kdf(&format!(
            "argon2id:m={MAX_KDF_M_COST},t={MAX_KDF_T_COST},p={MAX_KDF_P_COST}"
        ))
        .unwrap();
        assert_eq!(at_cap.m_cost(), MAX_KDF_M_COST);

        // One past each cap: refused.
        for label in [
            format!("argon2id:m={},t=1,p=1", MAX_KDF_M_COST + 1),
            format!("argon2id:m=19456,t={},p=1", MAX_KDF_T_COST + 1),
            format!("argon2id:m=19456,t=2,p={}", MAX_KDF_P_COST + 1),
            // The shape a tampered file would take: a huge cost in a label that
            // otherwise parses perfectly.
            "argon2id:m=4294967295,t=4294967295,p=4294967295".to_string(),
        ] {
            assert!(parse_kdf(&label).is_err(), "must refuse {label}");
        }
    }

    /// FORMAT FREEZE: a file sealed by the first shipped build, byte for byte.
    ///
    /// This is the regression that proves the on-disk format (field order, hex
    /// encodings, Argon2id label, AEAD AAD) did not move: if any of them changes,
    /// this exact bytes stop opening with the same password and every user's
    /// existing key material is lost. Seed = 32 × `0x5a`, password `correct
    /// horse battery staple`.
    const FROZEN_IDENTITY_JSON: &str = include_str!("../tests/fixtures/freenet-identity-v1.json");
    const FROZEN_PASSWORD: &str = "correct horse battery staple";

    #[test]
    fn a_previously_sealed_identity_file_still_opens() {
        let file: IdentityFile = serde_json::from_str(FROZEN_IDENTITY_JSON).unwrap();
        assert_eq!(file.header.version, IDENTITY_VERSION);
        assert_eq!(file.header.kdf, kdf_label(KDF_M_COST, KDF_T_COST, KDF_P_COST));
        let seed = open_identity(&file, FROZEN_PASSWORD).unwrap();
        assert_eq!(*seed, [0x5a; SEED_LEN]);
        // The frozen file's header must still describe the seed it holds.
        let (author_id, pubkey_hex) = public_identity(&seed).unwrap();
        assert_eq!(file.header.author_id, author_id);
        assert_eq!(file.header.pubkey_hex, pubkey_hex);
        // And the wrong password still fails closed.
        assert!(open_identity(&file, "wrong password").is_err());
    }

    #[test]
    fn the_identity_file_protects_against_a_corrupt_payload() {
        let mut file = seal_identity(&SEED, "pw", 1).unwrap();
        file.ciphertext = "00".repeat(16);
        assert!(open_identity(&file, "pw").is_err());
    }

    #[test]
    fn an_exported_identity_blob_round_trips_through_import() {
        let root = std::env::temp_dir().join(format!(
            "entei-backup-roundtrip-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let source_dir = root.join("source");
        let source_path = source_dir.join(IDENTITY_FILE);
        std::fs::create_dir_all(&source_dir).unwrap();
        let file = seal_identity(&SEED, "correct horse battery staple", 42).unwrap();
        let original = serde_json::to_vec_pretty(&file).unwrap();
        std::fs::write(&source_path, &original).unwrap();

        // Export: base64 of the exact encrypted bytes.
        let blob = export_identity_blob(&source_path).expect("export must work");
        let decoded = {
            use base64::engine::general_purpose::STANDARD;
            use base64::Engine as _;
            STANDARD.decode(&blob).unwrap()
        };
        assert_eq!(decoded, original);

        // Import into a fresh device: writes the raw bytes and unlocks the seed.
        let target_dir = root.join("target");
        let target_path = target_dir.join(IDENTITY_FILE);
        let seed = import_identity_blob(
            &target_dir,
            &target_path,
            &blob,
            "correct horse battery staple",
        )
        .expect("import must work");
        assert_eq!(&seed[..], &SEED[..]);
        assert_eq!(std::fs::read(&target_path).unwrap(), original);
        // The imported file opens through the normal unlock path too.
        let reopened = read_identity_file(&target_path).unwrap();
        assert_eq!(*open_identity(&reopened, "correct horse battery staple").unwrap(), SEED);

        // A wrong password is refused and writes nothing.
        let other_dir = root.join("other");
        let other_path = other_dir.join(IDENTITY_FILE);
        assert!(import_identity_blob(&other_dir, &other_path, &blob, "wrong password").is_err());
        assert!(!other_path.exists());

        // Import refuses to overwrite an existing identity file.
        assert!(import_identity_blob(
            &target_dir,
            &target_path,
            &blob,
            "correct horse battery staple"
        )
        .is_err());

        // Garbage base64 is refused.
        assert!(decode_identity_backup("not base64!!", "pw").is_err());

        let _ = std::fs::remove_dir_all(&root);
    }

    /// Silent startup auto-unlock, pinned through the pure helper: a stored
    /// password that opens the file unlocks the seed; no stored value (or a
    /// stale/wrong one) fails closed so the reader is asked for the password.
    #[test]
    fn stored_password_unlocks_and_missing_or_wrong_fails_closed() {
        let root = std::env::temp_dir().join(format!(
            "entei-auto-unlock-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join(IDENTITY_FILE);
        let file = seal_identity(&SEED, "correct horse battery staple", 42).unwrap();
        write_identity_file(&root, &path, &file).unwrap();

        // Stored password present and correct → unlocked seed.
        let seed = unlock_with_stored_password(&path, Some("correct horse battery staple"))
            .expect("the stored password must unlock the identity");
        assert_eq!(&seed[..], &SEED[..]);

        // No stored password (keyring unavailable / no entry) → stays locked.
        assert!(unlock_with_stored_password(&path, None).is_err());
        assert!(unlock_with_stored_password(&path, Some("")).is_err());

        // Stale or wrong stored password → stays locked (fallback prompt).
        assert!(unlock_with_stored_password(&path, Some("wrong password")).is_err());

        // No identity file → stays locked.
        let missing = root.join("absent").join(IDENTITY_FILE);
        assert!(unlock_with_stored_password(&missing, Some("correct horse battery staple")).is_err());

        let _ = std::fs::remove_dir_all(&root);
    }
}
