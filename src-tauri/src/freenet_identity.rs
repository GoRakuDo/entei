//! Freenet identity: the local key material used to sign timeline posts.
//! ---------------------------------------------------------------------------
//! Design: `docs/FREENET_SOCIAL_TIMELINE.md` §10.4.
//!
//! The secret is ONE 32-byte master seed (`freenet-crypto`'s "persist the seed,
//! not the keys"). Per-algorithm signing keys are derived from it on demand by
//! `SigningKeySet::from_seed(seed, REQUIRED_ALGS)`, so the seed is the only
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
//!   "author_id": "<base58 key_set_id>",
//!   "pubkey_hex": "<hex VerifyingKeySet>",
//!   "ciphertext": "<hex XChaCha20-Poly1305(seed)>"
//! }
//! ```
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
//!   (`authorId` / `pubkeyHex`) and signed posts.
//!
//! IPC rules:
//! - Commands taking a password (`create` / `unlock`) are called by the web
//!   layer through the RAW `invoke` (not `tracedInvoke`), and this module never
//!   writes the password into the trace journal either.
//! - `freenet_timeline_sign_post` / `freenet_timeline_sign_like` /
//!   `freenet_timeline_sign_delete` (and `kind = "purge"` on sign_post,
//!   owner-only) build the
//!   record id and the canonical payload with `entei_freenet_contract`'s own
//!   functions and re-verify the signed record with `record_is_valid`, so the
//!   signer and the verifier can never disagree on what was signed.
//! - `freenet_profile_publish` builds the profile payload (including
//!   the optional `history` list) with
//!   `entei_freenet_profile_contract::profile_state_payload` for the same
//!   reason. It SIGNS ONLY: the update travels over the web layer's profile
//!   WebSocket client (docs §10.5), so the app keeps exactly one WS client.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use freenet_crypto::{AlgId, Signature, SignatureSet, SigningKeySet, VerifyingKey, VerifyingKeySet};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use zeroize::Zeroizing;

use entei_freenet_contract::{
    author_id_for_keys, canonical_record_id, hex_encode, is_canonical_id_hex, record_is_valid,
    record_signing_payload, reply_copy_is_valid, RecordKind, ReplyToCopy, TimelineRecord,
    MAX_HANDLE_BYTES, MAX_MESSAGE_BYTES, MAX_NAME_BYTES, OWNER_AUTHOR_ID, RECORD_DOMAIN,
    REQUIRED_ALGS,
};
use entei_freenet_profile_contract::{
    profile_fields_are_valid, profile_state_payload, ProfileState,
    PROFILE_DOMAIN as PROFILE_SIGN_DOMAIN,
};
use entei_freenet_handle_contract::{
    handle_fields_are_valid, handle_is_canonical, handle_state_payload, HandleState,
    HANDLE_DOMAIN as HANDLE_SIGN_DOMAIN,
};
use entei_freenet_identity_backup_contract::{
    discord_id_is_canonical, identity_backup_fields_are_valid,
    identity_backup_state_payload, IdentityBackupState,
    IDENTITY_BACKUP_DOMAIN as IDENTITY_BACKUP_SIGN_DOMAIN,
};
use entei_freenet_person_contract::{
    base58_decode, bundle_fields_are_valid, bundle_is_valid, bundle_signing_payload,
    identity_id_for_keys, BundlePost, PersonBundleState, PersonLikes, PersonProfile,
    BUNDLE_DOMAIN as PERSON_BUNDLE_DOMAIN,
};

/// App-data subdirectory holding the identity file.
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
/// Master seed length (the `freenet-crypto` seed size).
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
    /// Base58 of `key_set_id(b"entei identity v1", keys)`; `None` when no
    /// readable identity exists.
    pub author_id: Option<String>,
    /// Hex of `VerifyingKeySet::to_bytes()`; `None` when no readable identity
    /// exists.
    pub pubkey_hex: Option<String>,
    /// Profile contract instance id for this identity's 32-byte id, derived in
    /// `freenet_node::profile_contract_id` (docs §10.5). `None` when there is no
    /// identity, or when the profile WASM was not bundled at build time.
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

/// Process-wide slot for the app data directory, so pure helpers can be tested
/// against a temp directory through the same code path the commands use.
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

/// Derive the signing key set from a master seed (pure, no I/O).
fn keyset_from_seed(seed: &[u8; SEED_LEN]) -> Result<SigningKeySet, String> {
    SigningKeySet::from_seed(seed, REQUIRED_ALGS).map_err(|e| format!("key derivation failed: {e}"))
}

/// Public identity derived from a seed: `(author_id, pubkey_hex)`.
fn public_identity(seed: &[u8; SEED_LEN]) -> Result<(String, String), String> {
    let keys = keyset_from_seed(seed)?;
    let verifying = keys.verifying_keys();
    let author_id =
        author_id_for_keys(&verifying).ok_or_else(|| "author id derivation failed".to_string())?;
    Ok((author_id, hex_encode(&verifying.to_bytes())))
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

/// The identity id stored in the identity file's plaintext header, without
/// unlocking anything.
///
/// This is what lets the node host the profile contract at startup: `parameters`
/// is that same 32-byte id, and it needs no password to be read (the header is
/// the AEAD's AAD, so it cannot be tampered with without breaking decryption).
pub(crate) fn author_id_from_disk(app: &AppHandle) -> Option<String> {
    let path = identity_path(app).ok()?;
    if !path.is_file() {
        return None;
    }
    read_header(&path).map(|header| header.author_id)
}

/// Raw Ed25519 public key hex (64 chars) from the identity header, without
/// unlocking. The header's `pubkey_hex` is the tagged `VerifyingKeySet`
/// (`u16be alg | u32be len | bytes`); this returns the ED25519 body.
pub(crate) fn ed25519_pubkey_hex_from_disk(app: &AppHandle) -> Option<String> {
    let path = identity_path(app).ok()?;
    if !path.is_file() {
        return None;
    }
    let header = read_header(&path)?;
    let bytes = hex_decode(&header.pubkey_hex).ok()?;
    if bytes.len() != 6 + 32 {
        return None;
    }
    if u16::from_be_bytes([bytes[0], bytes[1]]) != AlgId::ED25519.0 {
        return None;
    }
    if u32::from_be_bytes([bytes[2], bytes[3], bytes[4], bytes[5]]) != 32 {
        return None;
    }
    Some(hex_encode(&bytes[6..]))
}

/// Domain string the gateway directory Worker pins (`ANNOUNCE_DOMAIN` in
/// `workers/entei-gateway-directory/src/index.js`).
pub(crate) const GATEWAY_ANNOUNCE_DOMAIN: &str = "entei-gateway-directory:v1";

/// Sign a gateway-directory announcement `payload` with the identity's
/// Ed25519 key (pure, no I/O). Returns `(raw Ed25519 pubkey hex, Ed25519
/// signature hex)` — the untagged 32-byte key and 64-byte signature the Worker
/// verifies with WebCrypto. freenet-crypto frames the message as
/// `u32be(domain.len) || domain || u16be(0x0001) || payload`; the Worker's
/// `announceMessageBytes` rebuilds exactly those bytes.
pub(crate) fn sign_gateway_announcement_with_seed(
    seed: &[u8; SEED_LEN],
    payload: &[u8],
) -> Option<(String, String)> {
    let keys = keyset_from_seed(seed).ok()?;
    let sigs = keys
        .sign(GATEWAY_ANNOUNCE_DOMAIN.as_bytes(), payload)
        .ok()?;
    let sig = sigs.get(AlgId::ED25519)?;
    let verifying = keys.verifying_keys();
    let vk = verifying.get(AlgId::ED25519)?;
    Some((hex_encode(vk.body()), hex_encode(sig.body())))
}

/// Sign a gateway-directory announcement with the currently unlocked seed.
/// `None` when the identity is locked (nothing to sign with).
pub(crate) fn sign_gateway_announcement(payload: &[u8]) -> Option<(String, String)> {
    let guard = lock_slot();
    let seed = guard.as_ref()?;
    sign_gateway_announcement_with_seed(seed, payload)
}

/// Verify a gateway-directory announcement signature: `pubkey_hex` is the raw
/// 32-byte Ed25519 public key (64 hex chars), `sig_hex` the 64-byte signature
/// (128 hex chars), and `payload` the canonical `nodeId|addr|ts` string.
///
/// The Supabase directory stores rows written with the public anon key and no
/// server-side signature check, so the client verifies every entry itself
/// before it can become a `--gateway` candidate. Pure, no I/O.
pub(crate) fn verify_gateway_announcement(
    pubkey_hex: &str,
    payload: &[u8],
    sig_hex: &str,
) -> bool {
    let Ok(pubkey_bytes) = hex_decode(pubkey_hex) else {
        return false;
    };
    let Ok(sig_bytes) = hex_decode(sig_hex) else {
        return false;
    };
    if pubkey_bytes.len() != 32 || sig_bytes.len() != 64 {
        return false;
    }
    let Ok(verifying_key) = VerifyingKey::new(AlgId::ED25519, pubkey_bytes) else {
        return false;
    };
    let Ok(signature) = Signature::new(AlgId::ED25519, sig_bytes) else {
        return false;
    };
    let Ok(keys) = VerifyingKeySet::new(vec![verifying_key]) else {
        return false;
    };
    let Ok(sigs) = SignatureSet::new(vec![signature]) else {
        return false;
    };
    keys.verify(
        &[AlgId::ED25519],
        GATEWAY_ANNOUNCE_DOMAIN.as_bytes(),
        payload,
        &sigs,
    )
    .is_ok()
}

/// The profile contract instance id for a base58 identity id, or `None` when the
/// id is not 32 base58-decoded bytes or the profile WASM was not bundled.
fn profile_contract_id_for_author(author_id: &str) -> Option<String> {
    let parameters = base58_decode(author_id)?;
    if parameters.len() != entei_freenet_profile_contract::PARAMETERS_LEN {
        return None;
    }
    crate::freenet_node::profile_contract_id(&parameters)
}

/// The person bundle contract instance id for a base58 identity id, or `None`
/// when the id is not 32 base58-decoded bytes or the person WASM was not bundled.
///
/// Same per-identity derivation as [`profile_contract_id_for_author`]: the
/// parameters are the owner's 32-byte identity id.
fn person_contract_id_for_author(author_id: &str) -> Option<String> {
    let parameters = base58_decode(author_id)?;
    if parameters.len() != entei_freenet_person_contract::PARAMETERS_LEN {
        return None;
    }
    crate::freenet_node::person_contract_id(&parameters)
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

/// Base64-encode the raw on-disk `identity.json` bytes for the identity backup
/// contract's `blob` field.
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
    let seed = open_identity(&file, password)?;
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
fn store_identity_password(app: &AppHandle, password: &str) {
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        let _ = app;
        if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT) {
            let _ = entry.set_password(password);
        }
    }
    #[cfg(target_os = "android")]
    {
        let _ = tauri::async_runtime::block_on(
            tauri_plugin_modules::ankidroid::secure_store_set(
                app,
                ANDROID_SECURE_STORE_KEY.to_string(),
                password.to_string(),
            ),
        );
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
fn clear_identity_password(app: &AppHandle) {
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        let _ = app;
        if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT) {
            let _ = entry.delete_credential();
        }
    }
    #[cfg(target_os = "android")]
    {
        let _ = tauri::async_runtime::block_on(
            tauri_plugin_modules::ankidroid::secure_store_delete(
                app,
                ANDROID_SECURE_STORE_KEY.to_string(),
            ),
        );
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
                clear_identity_password(app);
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
        profile_contract_id: header
            .as_ref()
            .and_then(|h| profile_contract_id_for_author(&h.author_id)),
        author_id: header.as_ref().map(|h| h.author_id.clone()),
        pubkey_hex: header.as_ref().map(|h| h.pubkey_hex.clone()),
    }
}

/// Sign one timeline record (`post` / `reply` / `like` / `delete`) with the
/// currently unlocked seed.
///
/// The record id and the canonical signing payload come from
/// `entei_freenet_contract` (`canonical_record_id` / `record_signing_payload`),
/// and the signed record is re-verified with the contract's own
/// `record_is_valid` — the signer cannot return a record the network refuses.
/// Refuses over-cap inputs rather than truncating: the caller already clamps to
/// the same byte caps, so an over-cap call is a bug worth surfacing.
///
/// Shape rules mirrored here (the contract enforces them too):
/// - `post`: `parent` empty/None and no `reply_to_copy`;
/// - `reply`: `parent` is a 64-lowercase-hex record id and `reply_to_copy` is
///   a shape-valid parent snapshot;
/// - `like`: `parent` is a 64-lowercase-hex record id, `message == "like"` and
///   no `reply_to_copy`;
/// - `delete`: `parent` is a 64-lowercase-hex record id, `message == "delete"`
///   and no `reply_to_copy`.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn sign_record_with_seed(
    seed: &[u8; SEED_LEN],
    kind: RecordKind,
    created_at: u64,
    name: &str,
    handle: &str,
    message: &str,
    parent: Option<&str>,
    reply_to_copy: Option<ReplyToCopy>,
) -> Result<TimelineRecord, String> {
    sign_record_with_options(
        seed,
        kind,
        created_at,
        name,
        handle,
        message,
        parent,
        reply_to_copy,
        None,
        None,
    )
}

/// v4 signer accepting the optional contract fields `comments_enabled` and
/// `extra`. `comments_enabled = Some(true)` is only valid on a `post`; the
/// contract rejects it for reply/like/delete/purge, and this signer refuses it
/// before spending a signature.
#[allow(clippy::too_many_arguments)]
pub(crate) fn sign_record_with_options(
    seed: &[u8; SEED_LEN],
    kind: RecordKind,
    created_at: u64,
    name: &str,
    handle: &str,
    message: &str,
    parent: Option<&str>,
    reply_to_copy: Option<ReplyToCopy>,
    comments_enabled: Option<bool>,
    extra: Option<serde_json::Map<String, serde_json::Value>>,
) -> Result<TimelineRecord, String> {
    if name.trim().is_empty() || name.len() > MAX_NAME_BYTES {
        return Err(format!("name must be 1..={MAX_NAME_BYTES} UTF-8 bytes"));
    }
    if handle.trim().is_empty() || handle.len() > MAX_HANDLE_BYTES {
        return Err(format!(
            "handle must be 1..={MAX_HANDLE_BYTES} UTF-8 bytes"
        ));
    }
    if kind != RecordKind::Post && comments_enabled == Some(true) {
        return Err("comments_enabled=true is only allowed on a post".to_string());
    }
    let message = match kind {
        RecordKind::Like => "like",
        RecordKind::Delete => "delete",
        RecordKind::Purge => "purge",
        _ => message,
    };
    if message.trim().is_empty() || message.len() > MAX_MESSAGE_BYTES {
        return Err(format!(
            "message must be 1..={MAX_MESSAGE_BYTES} UTF-8 bytes"
        ));
    }
    let parent_text = parent.unwrap_or("");
    match kind {
        RecordKind::Post => {
            if !parent_text.is_empty() {
                return Err("a post must not have a parent".to_string());
            }
            if reply_to_copy.is_some() {
                return Err("a post must not carry reply_to_copy".to_string());
            }
        }
        RecordKind::Reply => {
            if !is_canonical_id_hex(parent_text) {
                return Err("parent must be a 64-char lowercase hex record id".to_string());
            }
            match &reply_to_copy {
                Some(copy) if !reply_copy_is_valid(copy) => {
                    return Err("reply_to_copy is out of bounds".to_string())
                }
                Some(copy) if copy.id != parent_text => {
                    return Err("reply_to_copy.id must equal parent".to_string())
                }
                Some(_) => {}
                None => return Err("a reply requires reply_to_copy".to_string()),
            }
        }
        RecordKind::Like => {
            if !is_canonical_id_hex(parent_text) {
                return Err("parent must be a 64-char lowercase hex record id".to_string());
            }
            if reply_to_copy.is_some() {
                return Err("a like must not carry reply_to_copy".to_string());
            }
        }
        RecordKind::Delete => {
            if !is_canonical_id_hex(parent_text) {
                return Err("parent must be a 64-char lowercase hex record id".to_string());
            }
            if reply_to_copy.is_some() {
                return Err("a delete must not carry reply_to_copy".to_string());
            }
        }
        RecordKind::Purge => {
            if !is_canonical_id_hex(parent_text) {
                return Err("parent must be a 64-char lowercase hex record id".to_string());
            }
            if reply_to_copy.is_some() {
                return Err("a purge must not carry reply_to_copy".to_string());
            }
        }
    }
    let keys = keyset_from_seed(seed)?;
    let verifying = keys.verifying_keys();
    let author = author_id_for_keys(&verifying)
        .ok_or_else(|| "author id derivation failed".to_string())?;
    let pubkey_hex = hex_encode(&verifying.to_bytes());
    // v4 canonical id: immutable logical id, excludes mutable/display fields.
    let id = canonical_record_id(kind, &author, message, created_at, parent_text);
    let mut record = TimelineRecord {
        id,
        kind,
        author,
        name: name.to_string(),
        handle: handle.to_string(),
        message: message.to_string(),
        created_at,
        parent: if parent_text.is_empty() {
            None
        } else {
            Some(parent_text.to_string())
        },
        reply_to_copy,
        comments_enabled,
        extra,
        pubkey: pubkey_hex,
        sig: String::new(),
    };
    let payload = record_signing_payload(&record);
    let sig = keys
        .sign(RECORD_DOMAIN, &payload)
        .map_err(|e| format!("signing failed: {e}"))?;
    record.sig = hex_encode(&sig.to_bytes());
    if !record_is_valid(&record) {
        return Err("signed timeline record failed contract validation".to_string());
    }
    Ok(record)
}

/// Sign a top-level post or a reply (shape-validated by
/// [`sign_record_with_seed`]).
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn sign_post_with_seed(
    seed: &[u8; SEED_LEN],
    created_at: u64,
    name: &str,
    handle: &str,
    message: &str,
    parent: Option<&str>,
    reply_to_copy: Option<ReplyToCopy>,
) -> Result<TimelineRecord, String> {
    let parent_text = parent.unwrap_or("");
    let kind = if parent_text.is_empty() {
        RecordKind::Post
    } else {
        RecordKind::Reply
    };
    sign_record_with_seed(
        seed,
        kind,
        created_at,
        name,
        handle,
        message,
        parent,
        reply_to_copy,
    )
}

/// Sign a `like` record (append-only, `parent` = target record id, message is
/// the fixed `"like"`).
#[cfg(test)]
pub(crate) fn sign_like_with_seed(
    seed: &[u8; SEED_LEN],
    created_at: u64,
    name: &str,
    handle: &str,
    parent: &str,
) -> Result<TimelineRecord, String> {
    sign_record_with_seed(
        seed,
        RecordKind::Like,
        created_at,
        name,
        handle,
        "like",
        Some(parent),
        None,
    )
}

/// Sign a `delete` tombstone record (`parent` = target record id, message is
/// the fixed `"delete"`). The contract accepts it only when the signer is the
/// target's author or the embedded owner identity.
#[cfg(test)]
pub(crate) fn sign_delete_with_seed(
    seed: &[u8; SEED_LEN],
    created_at: u64,
    name: &str,
    handle: &str,
    parent: &str,
) -> Result<TimelineRecord, String> {
    sign_record_with_seed(
        seed,
        RecordKind::Delete,
        created_at,
        name,
        handle,
        "delete",
        Some(parent),
        None,
    )
}

/// Sign a `purge` record (`parent` = the `delete` record id, message is the
/// fixed `"purge"`). The contract accepts it only when the signer is the
/// delete marker's author or the embedded owner identity; the app's signing
/// command additionally requires the unlocked identity to be the owner.
#[cfg(test)]
pub(crate) fn sign_purge_with_seed(
    seed: &[u8; SEED_LEN],
    created_at: u64,
    name: &str,
    handle: &str,
    parent: &str,
) -> Result<TimelineRecord, String> {
    sign_record_with_seed(
        seed,
        RecordKind::Purge,
        created_at,
        name,
        handle,
        "purge",
        Some(parent),
        None,
    )
}

/// Sign one profile state with the currently unlocked seed (docs §10.5).
///
/// The payload comes from
/// `entei_freenet_profile_contract::profile_state_payload` (which includes
/// `history` when non-empty) and the caps are checked with
/// `profile_fields_are_valid` — the same two functions the contract verifies
/// with, so this signer cannot produce a record the network will refuse. An
/// over-cap input is an error, never a truncation: the caller decides what to
/// drop (e.g. skip the avatar), because silently shrinking a signed field would
/// publish something the user did not write.
#[allow(clippy::too_many_arguments)]
pub(crate) fn sign_profile_with_seed(
    seed: &[u8; SEED_LEN],
    version: u64,
    handle: &str,
    display_name: &str,
    bio: &str,
    avatar: Option<&str>,
    avatar_mime: &str,
    updated_at: u64,
    history: &[String],
) -> Result<ProfileState, String> {
    let keys = keyset_from_seed(seed)?;
    let verifying = keys.verifying_keys();
    let identity_id =
        identity_id_for_keys(&verifying).ok_or_else(|| "identity id derivation failed".to_string())?;
    let mut state = ProfileState {
        version,
        handle: handle.to_string(),
        display_name: display_name.to_string(),
        bio: bio.to_string(),
        avatar: avatar.map(|value| value.to_string()),
        avatar_mime: avatar_mime.to_string(),
        updated_at,
        history: history.to_vec(),
        pubkey: hex_encode(&verifying.to_bytes()),
        sig: String::new(),
    };
    if !profile_fields_are_valid(&state, &identity_id) {
        return Err(
            "profile is out of bounds (see the MAX_* caps in the profile contract)".to_string(),
        );
    }
    let payload = profile_state_payload(&state);
    let sig = keys
        .sign(PROFILE_SIGN_DOMAIN, &payload)
        .map_err(|e| format!("signing failed: {e}"))?;
    state.sig = hex_encode(&sig.to_bytes());
    Ok(state)
}

/* ------------------------------------------------------------------------ */
/* Handle contract signing (docs §10.13)                                    */
/* ------------------------------------------------------------------------ */

/// Sign one handle state (claim when `released == false`, release when `true`)
/// with this device's unlocked seed.
///
/// The payload comes from `entei_freenet_handle_contract::handle_state_payload`
/// and the caps/binding are checked with `handle_fields_are_valid` — the same
/// two functions the contract verifies with, so this signer cannot produce a
/// record the network refuses. A non-canonical handle (uppercase, leading `@`,
/// trailing `_`…) is an error, never silently normalized: the caller normalizes
/// with `normalizeProfileUsername` first.
pub(crate) fn sign_handle_with_seed(
    seed: &[u8; SEED_LEN],
    handle: &str,
    claimed_at: u64,
    released: bool,
) -> Result<HandleState, String> {
    if !handle_is_canonical(handle) {
        return Err(
            "handle is not canonical ([a-z0-9_.], no leading/trailing _ or .)".to_string(),
        );
    }
    let keys = keyset_from_seed(seed)?;
    let verifying = keys.verifying_keys();
    let identity_id =
        identity_id_for_keys(&verifying).ok_or_else(|| "identity id derivation failed".to_string())?;
    let mut state = HandleState {
        handle: handle.to_string(),
        owner: entei_freenet_handle_contract::base58_encode(&identity_id),
        pubkey: hex_encode(&verifying.to_bytes()),
        sig: String::new(),
        claimed_at,
        released,
    };
    if !handle_fields_are_valid(&state, handle.as_bytes()) {
        return Err("handle state is out of bounds".to_string());
    }
    let payload = handle_state_payload(&state);
    let sig = keys
        .sign(HANDLE_SIGN_DOMAIN, &payload)
        .map_err(|e| format!("signing failed: {e}"))?;
    state.sig = hex_encode(&sig.to_bytes());
    Ok(state)
}

/// A signed claim for `handle` by `seed`'s identity. Thin wrapper so tests and
/// the command share one definition.
pub(crate) fn sign_handle_claim_with_seed(
    seed: &[u8; SEED_LEN],
    handle: &str,
    claimed_at: u64,
) -> Result<HandleState, String> {
    sign_handle_with_seed(seed, handle, claimed_at, false)
}

/// A signed release for `handle` by `seed`'s identity.
pub(crate) fn sign_handle_release_with_seed(
    seed: &[u8; SEED_LEN],
    handle: &str,
    claimed_at: u64,
) -> Result<HandleState, String> {
    sign_handle_with_seed(seed, handle, claimed_at, true)
}

/* ------------------------------------------------------------------------ */
/* Identity backup contract signing                                         */
/* ------------------------------------------------------------------------ */

/// Sign one identity backup state with the unlocked seed.
///
/// `blob` is the base64 of the encrypted `identity.json` (see
/// [`export_identity_blob`]). The payload comes from
/// `entei_freenet_identity_backup_contract::identity_backup_state_payload` and
/// the caps/binding are checked with `identity_backup_fields_are_valid` — the
/// same two functions the contract verifies with, so this signer cannot produce
/// a record the network refuses. `parameters` is the normalized Discord user
/// id (the contract's instance key); a non-canonical one is an error.
pub(crate) fn sign_identity_backup_with_seed(
    seed: &[u8; SEED_LEN],
    discord_id: &str,
    blob: &str,
    version: u64,
    updated_at: u64,
) -> Result<IdentityBackupState, String> {
    if !discord_id_is_canonical(discord_id) {
        return Err(
            "discord id is not canonical (ASCII digits, no leading zero, at most 32 bytes)"
                .to_string(),
        );
    }
    let keys = keyset_from_seed(seed)?;
    let verifying = keys.verifying_keys();
    let identity_id =
        identity_id_for_keys(&verifying).ok_or_else(|| "identity id derivation failed".to_string())?;
    let mut state = IdentityBackupState {
        owner: entei_freenet_identity_backup_contract::base58_encode(&identity_id),
        pubkey: hex_encode(&verifying.to_bytes()),
        sig: String::new(),
        blob: blob.to_string(),
        version,
        updated_at,
    };
    if !identity_backup_fields_are_valid(&state, discord_id.as_bytes()) {
        return Err("identity backup state is out of bounds".to_string());
    }
    let payload = identity_backup_state_payload(&state);
    let sig = keys
        .sign(IDENTITY_BACKUP_SIGN_DOMAIN, &payload)
        .map_err(|e| format!("signing failed: {e}"))?;
    state.sig = hex_encode(&sig.to_bytes());
    Ok(state)
}

/* ------------------------------------------------------------------------ */
/* Person bundle contract signing (docs §10.16)                             */
/* ------------------------------------------------------------------------ */

/// Sign one whole person box with the currently unlocked seed.
///
/// The payload comes from
/// `entei_freenet_person_contract::bundle_signing_payload` and the caps/binding
/// are checked with `bundle_fields_are_valid` — the same two functions the
/// contract verifies with, so this signer cannot produce a record the network
/// refuses. The signature covers the WHOLE box (all sections plus
/// `bundle_version` and `updated_at`); `pubkey` is set from the signer's own
/// verifying key set and is deliberately not part of the payload.
///
/// Over-cap or malformed input is an error, never a truncation: the caller
/// decides what to drop, because silently shrinking a signed field would publish
/// something the user did not write.
pub(crate) fn sign_person_bundle_with_seed(
    seed: &[u8; SEED_LEN],
    handle: &str,
    discord_id: &str,
    identity_backup: Option<&str>,
    profile: PersonProfile,
    likes: PersonLikes,
    posts: Vec<BundlePost>,
    bundle_version: u64,
    updated_at: u64,
) -> Result<PersonBundleState, String> {
    let keys = keyset_from_seed(seed)?;
    let verifying = keys.verifying_keys();
    let identity_id =
        identity_id_for_keys(&verifying).ok_or_else(|| "identity id derivation failed".to_string())?;
    let mut state = PersonBundleState {
        bundle_version,
        updated_at,
        handle: handle.to_string(),
        discord_id: discord_id.to_string(),
        identity_backup: identity_backup.map(|value| value.to_string()),
        profile,
        likes,
        posts,
        pubkey: hex_encode(&verifying.to_bytes()),
        sig: String::new(),
    };
    if !bundle_fields_are_valid(&state, &identity_id) {
        return Err(
            "person bundle is out of bounds (see the MAX_* caps in the person contract)"
                .to_string(),
        );
    }
    let payload = bundle_signing_payload(&state);
    let sig = keys
        .sign(PERSON_BUNDLE_DOMAIN, &payload)
        .map_err(|e| format!("signing failed: {e}"))?;
    state.sig = hex_encode(&sig.to_bytes());
    if !bundle_is_valid(&state, &identity_id) {
        return Err("signed person bundle failed contract validation".to_string());
    }
    Ok(state)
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
pub fn freenet_identity_create(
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
    store_identity_password(&app, &password);
    Ok(status_for(&app))
}

/// Unlock the identity with its password. A wrong password is an AEAD tag
/// failure (`Err("wrong password")`) and leaves the slot untouched.
///
/// **Password-bearing command**: call through the raw `invoke`, not
/// `tracedInvoke`, and never log the argument here.
#[tauri::command]
pub fn freenet_identity_unlock(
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
    store_identity_password(&app, &password);
    Ok(status_for(&app))
}

/// Lock: wipe the unlocked seed from memory (`Zeroizing` zeroizes on drop) and
/// remove the stored password so the next launch asks for it again.
#[tauri::command]
pub fn freenet_identity_lock(app: AppHandle) -> IdentityStatus {
    clear_identity_password(&app);
    *lock_slot() = None;
    status_for(&app)
}

/// Owner-only guard: the unlocked seed's author id MUST be the embedded
/// [`OWNER_AUTHOR_ID`]. Used for `purge` (removing a `delete` marker from every
/// device's state).
pub(crate) fn ensure_owner_author(seed: &[u8; SEED_LEN]) -> Result<(), String> {
    let keys = keyset_from_seed(seed)?;
    let author = author_id_for_keys(&keys.verifying_keys())
        .ok_or_else(|| "author id derivation failed".to_string())?;
    if author != OWNER_AUTHOR_ID {
        return Err(format!(
            "owner identity required to purge: unlocked author is {author}"
        ));
    }
    Ok(())
}

/// Guard against a GET→sign TOCTOU on the identity: when the caller passes the
/// author id it expects to be signing as, the currently unlocked seed's author
/// id MUST match it. `None` skips the check (older callers). The comparison
/// closes the race inside the same IPC call that signs.
pub(crate) fn ensure_expected_author(
    seed: &[u8; SEED_LEN],
    expected_author_id: Option<&str>,
) -> Result<(), String> {
    let Some(expected) = expected_author_id else {
        return Ok(());
    };
    let keys = keyset_from_seed(seed)?;
    let author = author_id_for_keys(&keys.verifying_keys())
        .ok_or_else(|| "author id derivation failed".to_string())?;
    if author != expected {
        return Err(format!(
            "identity mismatch: unlocked author is {author}, expected {expected}"
        ));
    }
    Ok(())
}

/// Sign a timeline record (`kind` = `"post"` | `"reply"` | `"like"` |
/// `"delete"` | `"purge"`) with the unlocked identity and return the complete
/// wire record (`TimelineRecord`) the timeline contract will verify. A `purge`
/// record is owner-only: the unlocked author must equal [`OWNER_AUTHOR_ID`].
///
/// `parent` is the parent record's canonical id for a reply/like; `null` or
/// omitted means a top-level post. `reply_to_copy` is the parent snapshot a
/// reply must carry (required for `reply`, refused for `post`/`like`). Rust
/// derives the canonical id and re-verifies the signed record with the
/// contract's own `record_is_valid`. `expected_author_id` (when given) must
/// equal the unlocked identity's author id, otherwise this returns `Err`
/// before signing.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn freenet_timeline_sign_post(
    kind: String,
    created_at: u64,
    name: String,
    handle: String,
    message: String,
    parent: Option<String>,
    reply_to_copy: Option<ReplyToCopy>,
    expected_author_id: Option<String>,
    comments_enabled: Option<bool>,
    extra: Option<serde_json::Map<String, serde_json::Value>>,
) -> Result<TimelineRecord, String> {
    let kind = match kind.as_str() {
        "post" => RecordKind::Post,
        "reply" => RecordKind::Reply,
        "like" => RecordKind::Like,
        "delete" => RecordKind::Delete,
        "purge" => RecordKind::Purge,
        other => return Err(format!("unknown record kind: {other}")),
    };
    let guard = lock_slot();
    let seed = guard.as_ref().ok_or_else(|| "identity locked".to_string())?;
    ensure_expected_author(seed, expected_author_id.as_deref())?;
    if kind == RecordKind::Purge {
        ensure_owner_author(seed)?;
        let parent = parent
            .as_deref()
            .ok_or_else(|| "parent must be a 64-char lowercase hex record id".to_string())?;
        if reply_to_copy.is_some() {
            return Err("a purge must not carry reply_to_copy".to_string());
        }
        return sign_record_with_options(
            seed,
            RecordKind::Purge,
            created_at,
            &name,
            &handle,
            "purge",
            Some(parent),
            None,
            comments_enabled,
            extra,
        );
    }
    sign_record_with_options(
        seed,
        kind,
        created_at,
        &name,
        &handle,
        &message,
        parent.as_deref(),
        reply_to_copy,
        comments_enabled,
        extra,
    )
}

/// Sign a `like` record (append-only, `parent` = target record id) with the
/// unlocked identity. `message` is the fixed string `"like"` the contract
/// requires. **Signs only** — the web layer sends it over the same WebSocket
/// client as posts. `expected_author_id` (when given) must equal the unlocked
/// identity's author id, otherwise this returns `Err` before signing.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn freenet_timeline_sign_like(
    created_at: u64,
    parent: String,
    name: String,
    handle: String,
    expected_author_id: Option<String>,
    comments_enabled: Option<bool>,
    extra: Option<serde_json::Map<String, serde_json::Value>>,
) -> Result<TimelineRecord, String> {
    let guard = lock_slot();
    let seed = guard.as_ref().ok_or_else(|| "identity locked".to_string())?;
    ensure_expected_author(seed, expected_author_id.as_deref())?;
    sign_record_with_options(
        seed,
        RecordKind::Like,
        created_at,
        &name,
        &handle,
        "like",
        Some(&parent),
        None,
        comments_enabled,
        extra,
    )
}

/// Sign a `delete` tombstone record (`parent` = target record id) with the
/// unlocked identity. `message` is the fixed string `"delete"` the contract
/// requires. **Signs only** — the web layer publishes it like a like/reply.
/// The contract allows the delete only when the signer is the target's author
/// or the embedded owner identity. `expected_author_id` (when given) must
/// equal the unlocked identity's author id, otherwise this returns `Err`
/// before signing.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn freenet_timeline_sign_delete(
    created_at: u64,
    parent: String,
    name: String,
    handle: String,
    expected_author_id: Option<String>,
    comments_enabled: Option<bool>,
    extra: Option<serde_json::Map<String, serde_json::Value>>,
) -> Result<TimelineRecord, String> {
    let guard = lock_slot();
    let seed = guard.as_ref().ok_or_else(|| "identity locked".to_string())?;
    ensure_expected_author(seed, expected_author_id.as_deref())?;
    sign_record_with_options(
        seed,
        RecordKind::Delete,
        created_at,
        &name,
        &handle,
        "delete",
        Some(&parent),
        None,
        comments_enabled,
        extra,
    )
}

/// The profile contract instance id for an arbitrary base58 identity id.
///
/// Exists so the web layer can address SOMEONE ELSE's profile without carrying a
/// blake3 dependency: the derivation is `base58(BLAKE3(code_hash ‖ parameters))`
/// and `code_hash` belongs to the WASM this binary embeds.
#[tauri::command]
pub fn freenet_profile_contract_id(author_id: String) -> Result<String, String> {
    profile_contract_id_for_author(&author_id)
        .ok_or_else(|| "profile contract id unavailable".to_string())
}

/// Sign the profile this device wants to publish (docs §10.5).
///
/// **Signs only.** The signed state is returned to the web layer, which sends it
/// to the profile contract over its own WebSocket client — the same transport it
/// uses to READ other profiles. Keeping the write in the web layer means the app
/// has one WS client implementation instead of two, and it matches how a
/// timeline post is published (`freenet_timeline_sign_post` → `publishPost`).
///
/// Shared body of `freenet_profile_publish`: runs the `expected_author_id`
/// TOCTOU guard BEFORE signing, so a locked/switch identity mismatch never
/// produces a signed profile.
///
/// `updated_at` doubles as the identity's last-activity time (presence, the
/// profile contract absorbed the old presence contract), so it must never move
/// backwards when the client clock rolls back: the signed value is
/// `max(updated_at, previous_updated_at)` — the same monotonic rule LikeSet
/// used. `previous_updated_at` is the `updated_at` of the currently published
/// state (`None` when there is none yet).
#[allow(clippy::too_many_arguments)]
pub(crate) fn publish_profile_with_seed(
    seed: &[u8; SEED_LEN],
    expected_author_id: Option<&str>,
    handle: &str,
    display_name: &str,
    bio: &str,
    avatar: Option<&str>,
    avatar_mime: &str,
    version: u64,
    updated_at: u64,
    previous_updated_at: Option<u64>,
    history: &[String],
) -> Result<ProfileState, String> {
    ensure_expected_author(seed, expected_author_id)?;
    let updated_at = updated_at.max(previous_updated_at.unwrap_or(0));
    sign_profile_with_seed(
        seed,
        version,
        handle,
        display_name,
        bio,
        avatar,
        avatar_mime,
        updated_at,
        history,
    )
}

/// A locked identity is an error here: the caller checks
/// `freenet_identity_status` first and skips publishing when it is not unlocked.
/// `expected_author_id` (when given) must equal the unlocked identity's author
/// id, otherwise this returns `Err` before signing.
///
/// `history` is the record-id list carried by the profile state
/// (`ProfileState.history`); omitted/null means "no history" (empty `[]`).
/// Within one state the contract refuses duplicates and empty entries, but it
/// no longer requires cross-version append-only growth: a shorter or empty
/// history is valid, so callers may omit `history` freely.
///
/// `previous_updated_at` is the `updated_at` of the currently published profile
/// state (from a GET). The signed `updated_at` is `max(updated_at,
/// previous_updated_at)` so presence (the profile's last-activity time) can
/// never move back to the past on a clock rollback.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn freenet_profile_publish(
    handle: String,
    display_name: String,
    bio: String,
    avatar: Option<String>,
    avatar_mime: String,
    version: u64,
    updated_at: u64,
    previous_updated_at: Option<u64>,
    history: Option<Vec<String>>,
    expected_author_id: Option<String>,
) -> Result<ProfileState, String> {
    let guard = lock_slot();
    let seed = guard.as_ref().ok_or_else(|| "identity locked".to_string())?;
    publish_profile_with_seed(
        seed,
        expected_author_id.as_deref(),
        &handle,
        &display_name,
        &bio,
        avatar.as_deref(),
        &avatar_mime,
        version,
        updated_at,
        previous_updated_at,
        history.as_deref().unwrap_or(&[]),
    )
}

/* ------------------------------------------------------------------------ */
/* Handle contract IPC (docs §10.13)                                         */
/* ------------------------------------------------------------------------ */

/// The handle contract instance id for a canonical handle slug.
///
/// Exists for the same reason as `freenet_profile_contract_id`: the derivation
/// is `base58(BLAKE3(code_hash ‖ parameters))` and the code hash belongs to the
/// WASM this binary embeds, which JavaScript cannot compute.
#[tauri::command]
pub fn freenet_handle_instance_id(handle: String) -> Result<String, String> {
    crate::freenet_node::handle_contract_id(&handle)
        .ok_or_else(|| "handle contract id unavailable".to_string())
}

/// The bundled handle contract WASM as base64 (standard alphabet).
///
/// A PUT carries the contract CODE, not just its hash, so the web layer needs
/// these bytes to host a fresh handle instance before claiming it. Base64 keeps
/// it one JSON string over IPC.
#[tauri::command]
pub fn freenet_handle_contract_wasm() -> Result<String, String> {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine as _;
    crate::freenet_node::handle_contract_wasm()
        .map(|wasm| STANDARD.encode(wasm))
        .ok_or_else(|| {
            "handle contract WASM was not bundled (see crates/entei-freenet-handle-contract/wasm/README.md)"
                .to_string()
        })
}

/// Sign a handle CLAIM with the unlocked identity.
///
/// **Signs only.** The web layer sends the signed state to the handle contract
/// over its own WebSocket client — the same split the profile uses
/// (`freenet_profile_publish`), so the app keeps one WS client implementation.
/// A locked identity is an error.
#[tauri::command]
pub fn freenet_handle_sign_claim(
    handle: String,
    claimed_at: u64,
    expected_author_id: Option<String>,
) -> Result<HandleState, String> {
    let guard = lock_slot();
    let seed = guard.as_ref().ok_or_else(|| "identity locked".to_string())?;
    ensure_expected_author(seed, expected_author_id.as_deref())?;
    sign_handle_claim_with_seed(seed, &handle, claimed_at)
}

/// Sign a handle RELEASE with the unlocked identity.
///
/// The signature carries `released = true`; the contract accepts it only from
/// the current owner, so calling this for someone else's handle produces a state
/// the node refuses (the web layer checks the owner first, too).
#[tauri::command]
pub fn freenet_handle_sign_release(
    handle: String,
    claimed_at: u64,
    expected_author_id: Option<String>,
) -> Result<HandleState, String> {
    let guard = lock_slot();
    let seed = guard.as_ref().ok_or_else(|| "identity locked".to_string())?;
    ensure_expected_author(seed, expected_author_id.as_deref())?;
    sign_handle_release_with_seed(seed, &handle, claimed_at)
}

/* ------------------------------------------------------------------------ */
/* Identity backup contract IPC                                              */
/* ------------------------------------------------------------------------ */

/// The identity backup contract instance id for a normalized Discord user id.
///
/// Same reason as `freenet_handle_instance_id`: the derivation is
/// `base58(BLAKE3(code_hash ‖ parameters))` and the code hash belongs to the
/// WASM this binary embeds, which JavaScript cannot compute.
#[tauri::command]
pub fn freenet_identity_backup_instance_id(discord_id: String) -> Result<String, String> {
    crate::freenet_node::identity_backup_contract_id(&discord_id)
        .ok_or_else(|| "identity backup contract id unavailable".to_string())
}

/// The bundled identity backup contract WASM as base64 (standard alphabet).
/// A PUT carries the contract CODE, so the web layer needs these bytes to host
/// a fresh backup instance.
#[tauri::command]
pub fn freenet_identity_backup_contract_wasm() -> Result<String, String> {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine as _;
    crate::freenet_node::identity_backup_contract_wasm()
        .map(|wasm| STANDARD.encode(wasm))
        .ok_or_else(|| {
            "identity backup contract WASM was not bundled (see crates/entei-freenet-identity-backup-contract/wasm/README.md)"
                .to_string()
        })
}

/// Export the encrypted identity file as a base64 blob for the backup contract.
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

/// Restore a local identity from a backup blob fetched from Freenet.
///
/// Decodes the blob, opens it with `password` (a wrong password is an AEAD tag
/// failure and writes nothing), then saves it as this device's identity and
/// unlocks it. Refuses to overwrite an existing identity file.
///
/// **Password-bearing command**: call through the raw `invoke`, not
/// `tracedInvoke`, and never log the argument here.
#[tauri::command]
pub fn freenet_identity_import_backup(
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
    store_identity_password(&app, &password);
    Ok(status_for(&app))
}

/// Sign an identity backup state with the unlocked identity.
///
/// **Signs only.** The web layer sends the signed state to the backup contract
/// over its own WebSocket client — the same split as profile/handle.
#[tauri::command]
pub fn freenet_identity_backup_sign(
    discord_id: String,
    blob: String,
    version: u64,
    updated_at: u64,
    expected_author_id: Option<String>,
) -> Result<IdentityBackupState, String> {
    let guard = lock_slot();
    let seed = guard.as_ref().ok_or_else(|| "identity locked".to_string())?;
    ensure_expected_author(seed, expected_author_id.as_deref())?;
    sign_identity_backup_with_seed(seed, &discord_id, &blob, version, updated_at)
}

/* ------------------------------------------------------------------------ */
/* Person bundle contract IPC (docs §10.16)                                  */
/* ------------------------------------------------------------------------ */

/// The person bundle contract instance id for a base58 identity id.
///
/// Exists for the same reason as `freenet_profile_contract_id`: the derivation
/// is `base58(BLAKE3(code_hash ‖ identity_id))` and the code hash belongs to
/// the WASM this binary embeds, which JavaScript cannot compute.
#[tauri::command]
pub fn freenet_person_instance_id(author_id: String) -> Result<String, String> {
    person_contract_id_for_author(&author_id)
        .ok_or_else(|| "person contract id unavailable".to_string())
}

/// Sign the whole person box this device wants to publish (docs §10.16).
///
/// **Signs only.** The signed state is returned to the web layer, which sends it
/// to the person contract over its own WebSocket client — the same split as the
/// profile/handle/backup contracts. A locked identity is an error here.
///
/// `profile` (`display_name`, `bio`, `avatar`, `avatar_mime`), `likes`
/// (`liked_post_ids`) and `posts` (`BundlePost[]`) are deserialized into the
/// contract crate's own wire structs, so the JS shape and the signed state can
/// never drift apart.
///
/// **Nested field names stay snake_case**: only the top-level command arguments
/// are camelCased by Tauri's IPC layer. Inside `profile` use `display_name` and
/// `avatar_mime`; inside `likes` use `liked_post_ids`; each post keeps `id`,
/// `author`, `handle`, `message`, `created_at`, `parent`, `pubkey`, `sig`.
/// `identity_backup` is `null` (not `""`) when there is no backup blob.
#[tauri::command]
pub fn freenet_person_sign_bundle(
    handle: String,
    discord_id: String,
    identity_backup: Option<String>,
    profile: PersonProfile,
    likes: PersonLikes,
    posts: Vec<BundlePost>,
    bundle_version: u64,
    updated_at: u64,
    expected_author_id: Option<String>,
) -> Result<PersonBundleState, String> {
    let guard = lock_slot();
    let seed = guard.as_ref().ok_or_else(|| "identity locked".to_string())?;
    ensure_expected_author(seed, expected_author_id.as_deref())?;
    sign_person_bundle_with_seed(
        seed,
        &handle,
        &discord_id,
        identity_backup.as_deref(),
        profile,
        likes,
        posts,
        bundle_version,
        updated_at,
    )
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

    fn make_post(
        seed: &[u8; SEED_LEN],
        created_at: u64,
        name: &str,
        handle: &str,
        message: &str,
    ) -> TimelineRecord {
        sign_post_with_seed(seed, created_at, name, handle, message, None, None)
            .expect("top-level post must sign")
    }

    fn copy_of(record: &TimelineRecord) -> ReplyToCopy {
        ReplyToCopy {
            id: record.id.clone(),
            author: record.author.clone(),
            name: record.name.clone(),
            handle: record.handle.clone(),
            message: record.message.clone(),
            created_at: record.created_at,
        }
    }

    #[test]
    fn a_signed_post_satisfies_every_contract_rule() {
        let post = sign_post_with_seed(
            &SEED,
            1_730_000_000_000,
            "Yosia",
            "@yosia",
            "こんにちは",
            None,
            None,
        )
        .unwrap();
        assert!(record_is_valid(&post), "signed post must pass record_is_valid");
        assert_eq!(post.kind, RecordKind::Post);
        assert_eq!(post.name, "Yosia");
        assert_eq!(post.handle, "@yosia");
        assert_eq!(post.message, "こんにちは");
        assert_eq!(post.parent, None);
        assert!(post.reply_to_copy.is_none());
        // The id is the contract's own canonical derivation.
        assert_eq!(
            post.id,
            canonical_record_id(
                RecordKind::Post,
                &post.author,
                &post.message,
                post.created_at,
                ""
            )
        );
        // Deterministic: the same input signs to the same id and author.
        let again = sign_post_with_seed(
            &SEED,
            1_730_000_000_000,
            "Yosia",
            "@yosia",
            "こんにちは",
            None,
            None,
        )
        .unwrap();
        assert_eq!(post.id, again.id);
        assert_eq!(post.author, again.author);
        assert_eq!(post.pubkey, again.pubkey);
        // Ed25519 is deterministic, so the signature is identical too.
        assert_eq!(post.sig, again.sig);
        // Tampering breaks the contract's own verifier.
        let mut tampered = post.clone();
        tampered.message = "tampered".to_string();
        assert!(!record_is_valid(&tampered));
    }

    #[test]
    fn signing_a_reply_commits_to_its_parent_and_requires_the_snapshot() {
        let parent = make_post(&SEED, 1_730_000_000_000, "Yosia", "@yosia", "parent");
        let reply = sign_post_with_seed(
            &SEED,
            1_730_000_000_001,
            "Yosia",
            "@yosia",
            "こんにちは",
            Some(&parent.id),
            Some(copy_of(&parent)),
        )
        .unwrap();
        assert!(record_is_valid(&reply), "signed reply must pass record_is_valid");
        assert_eq!(reply.kind, RecordKind::Reply);
        assert_eq!(reply.parent.as_deref(), Some(parent.id.as_str()));
        assert!(reply.reply_to_copy.is_some());
        // The same body without the parent is a different record id.
        let top = make_post(&SEED, 1_730_000_000_001, "Yosia", "@yosia", "こんにちは");
        assert_ne!(reply.id, top.id);
        // A reply without the parent snapshot is refused before signing.
        assert!(sign_post_with_seed(
            &SEED,
            1,
            "Yosia",
            "@yosia",
            "m",
            Some(&parent.id),
            None
        )
        .is_err());
        // A reply with a malformed parent id is refused.
        assert!(sign_record_with_seed(
            &SEED,
            RecordKind::Reply,
            1,
            "Yosia",
            "@yosia",
            "m",
            Some("nope"),
            Some(copy_of(&parent)),
        )
        .is_err());
        // Uppercase hex is not a canonical id.
        assert!(sign_record_with_seed(
            &SEED,
            RecordKind::Reply,
            1,
            "Yosia",
            "@yosia",
            "m",
            Some(&"A".repeat(64)),
            Some(copy_of(&parent)),
        )
        .is_err());
        // A top-level post must not carry a parent or a snapshot.
        assert!(sign_record_with_seed(
            &SEED,
            RecordKind::Post,
            1,
            "Yosia",
            "@yosia",
            "m",
            Some(&parent.id),
            None,
        )
        .is_err());
        assert!(sign_record_with_seed(
            &SEED,
            RecordKind::Post,
            1,
            "Yosia",
            "@yosia",
            "m",
            None,
            Some(copy_of(&parent)),
        )
        .is_err());
    }

    #[test]
    fn a_signed_like_record_satisfies_the_contract() {
        let post = make_post(&SEED, 1_730_000_000_000, "Yosia", "@yosia", "p");
        let like =
            sign_like_with_seed(&SEED, 1_730_000_000_100, "Yosia", "@yosia", &post.id).unwrap();
        assert!(record_is_valid(&like), "signed like must pass record_is_valid");
        assert_eq!(like.kind, RecordKind::Like);
        assert_eq!(like.message, "like");
        assert_eq!(like.parent.as_deref(), Some(post.id.as_str()));
        assert!(like.reply_to_copy.is_none());
        // Same input → identical signature (Ed25519 is deterministic).
        let again =
            sign_like_with_seed(&SEED, 1_730_000_000_100, "Yosia", "@yosia", &post.id).unwrap();
        assert_eq!(again.sig, like.sig);
        // A like must point at a canonical record id.
        assert!(sign_like_with_seed(&SEED, 1, "Yosia", "@yosia", "nope").is_err());
        // A like record carries the fixed message "like"; anything else is
        // rejected by the contract.
        let mut bad = like.clone();
        bad.message = "like!".to_string();
        assert!(!record_is_valid(&bad));
        // The `kind` is in the canonical id: the same author/time/parent with
        // `like` forced as the message is still distinct from a reply.
        let reply_like = sign_post_with_seed(
            &SEED,
            1_730_000_000_100,
            "Yosia",
            "@yosia",
            "like",
            Some(&post.id),
            Some(copy_of(&post)),
        )
        .unwrap();
        assert_ne!(like.id, reply_like.id);
    }

    #[test]
    fn a_signed_delete_record_satisfies_the_contract() {
        let post = make_post(&SEED, 1_730_000_000_000, "Yosia", "@yosia", "p");
        let delete =
            sign_delete_with_seed(&SEED, 1_730_000_000_100, "Yosia", "@yosia", &post.id).unwrap();
        assert!(record_is_valid(&delete), "signed delete must pass record_is_valid");
        assert_eq!(delete.kind, RecordKind::Delete);
        assert_eq!(delete.message, "delete");
        assert_eq!(delete.parent.as_deref(), Some(post.id.as_str()));
        assert!(delete.reply_to_copy.is_none());
        // Determinstic signature.
        let again =
            sign_delete_with_seed(&SEED, 1_730_000_000_100, "Yosia", "@yosia", &post.id).unwrap();
        assert_eq!(again.sig, delete.sig);
        // A delete must point at a canonical record id.
        assert!(sign_delete_with_seed(&SEED, 1, "Yosia", "@yosia", "nope").is_err());
        // Wrong message is rejected by the contract.
        let mut bad = delete.clone();
        bad.message = "delete!".to_string();
        assert!(!record_is_valid(&bad));
    }

    #[test]
    fn a_signed_purge_record_satisfies_the_contract() {
        let delete = TimelineRecord {
            id: format!("{:064x}", 7),
            kind: RecordKind::Delete,
            author: "someone".to_string(),
            name: "Yosia".to_string(),
            handle: "@yosia".to_string(),
            message: "delete".to_string(),
            created_at: 1_730_000_000_100,
            parent: Some(format!("{:064x}", 6)),
            reply_to_copy: None,
            comments_enabled: None,
            extra: None,
            pubkey: "00".to_string(),
            sig: "00".to_string(),
        };
        let purge =
            sign_purge_with_seed(&SEED, 1_730_000_000_200, "Yosia", "@yosia", &delete.id).unwrap();
        assert!(record_is_valid(&purge), "signed purge must pass record_is_valid");
        assert_eq!(purge.kind, RecordKind::Purge);
        assert_eq!(purge.message, "purge");
        assert_eq!(purge.parent.as_deref(), Some(delete.id.as_str()));
        assert!(purge.reply_to_copy.is_none());
        // Deterministic signature.
        let again =
            sign_purge_with_seed(&SEED, 1_730_000_000_200, "Yosia", "@yosia", &delete.id).unwrap();
        assert_eq!(again.sig, purge.sig);
        // A purge must point at a canonical record id.
        assert!(sign_purge_with_seed(&SEED, 1, "Yosia", "@yosia", "nope").is_err());
        // A purge must not carry reply_to_copy.
        assert!(sign_record_with_seed(
            &SEED,
            RecordKind::Purge,
            1,
            "Yosia",
            "@yosia",
            "purge",
            Some(&delete.id),
            Some(copy_of(&make_post(&SEED, 1, "Yosia", "@yosia", "p"))),
        )
        .is_err());
        // Wrong message is rejected by the contract.
        let mut bad = purge.clone();
        bad.message = "purge!".to_string();
        assert!(!record_is_valid(&bad));
    }

    #[test]
    fn purge_signing_is_owner_only() {
        // The fixed test seed is not the embedded owner identity.
        let keys = keyset_from_seed(&SEED).unwrap();
        let author = author_id_for_keys(&keys.verifying_keys()).unwrap();
        assert_ne!(author, OWNER_AUTHOR_ID);
        let err = ensure_owner_author(&SEED).unwrap_err();
        assert!(err.contains("owner identity required"), "{err}");
        // The pure signer itself builds a valid record; the owner check is the
        // command guard.
        let purge = sign_purge_with_seed(&SEED, 1, "Yosia", "@yosia", &format!("{:064x}", 1));
        assert!(purge.is_ok());
        // A locked slot refuses a purge before any owner check.
        *lock_slot() = None;
        let err = freenet_timeline_sign_post(
            "purge".to_string(),
            1,
            "Yosia".to_string(),
            "@x".to_string(),
            "purge".to_string(),
            Some(format!("{:064x}", 1)),
            None,
            None,
            None,
            None,
        )
        .unwrap_err();
        assert_eq!(err, "identity locked");
    }

    #[test]
    fn signing_refuses_over_cap_or_blank_inputs() {
        assert!(sign_post_with_seed(&SEED, 1, "", "@x", "ok", None, None).is_err());
        assert!(sign_post_with_seed(&SEED, 1, "Yosia", "", "ok", None, None).is_err());
        assert!(sign_post_with_seed(&SEED, 1, "Yosia", "@x", "   ", None, None).is_err());
        assert!(sign_post_with_seed(
            &SEED,
            1,
            "Yosia",
            &"a".repeat(MAX_HANDLE_BYTES + 1),
            "ok",
            None,
            None
        )
        .is_err());
        assert!(sign_post_with_seed(
            &SEED,
            1,
            &"a".repeat(MAX_NAME_BYTES + 1),
            "@x",
            "ok",
            None,
            None
        )
        .is_err());
        assert!(sign_post_with_seed(
            &SEED,
            1,
            "Yosia",
            "@x",
            &"a".repeat(MAX_MESSAGE_BYTES + 1),
            None,
            None
        )
        .is_err());
    }

    #[test]
    fn signing_rejects_a_locked_slot() {
        // The pure signer never reads the slot; the command does. Clear the
        // slot here and confirm the guard logic (no Tauri runtime needed since
        // the command only touches the static).
        *lock_slot() = None;
        let err = freenet_timeline_sign_post(
            "post".to_string(),
            1,
            "Yosia".to_string(),
            "@x".to_string(),
            "hi".to_string(),
            None,
            None,
            None,
            None,
            None,
        )
        .unwrap_err();
        assert_eq!(err, "identity locked");
        let err = freenet_timeline_sign_like(
            1,
            format!("{:064x}", 1),
            "Yosia".to_string(),
            "@x".to_string(),
            None,
            None,
            None,
        )
        .unwrap_err();
        assert_eq!(err, "identity locked");
        let err = freenet_timeline_sign_delete(
            1,
            format!("{:064x}", 1),
            "Yosia".to_string(),
            "@x".to_string(),
            None,
            None,
            None,
        )
        .unwrap_err();
        assert_eq!(err, "identity locked");
    }

    #[test]
    fn an_unknown_record_kind_is_refused() {
        // Checked before the lock slot is read, so no unlocked seed is needed.
        let err = freenet_timeline_sign_post(
            "boost".to_string(),
            1,
            "Yosia".to_string(),
            "@x".to_string(),
            "hi".to_string(),
            None,
            None,
            None,
            None,
            None,
        )
        .unwrap_err();
        assert!(err.contains("unknown record kind"), "{err}");
    }

    #[test]
    fn a_different_seed_produces_a_different_author_and_pubkey() {
        let a = make_post(&[0x11; SEED_LEN], 1, "Yosia", "@a", "x");
        let b = make_post(&[0x22; SEED_LEN], 1, "Yosia", "@a", "x");
        assert_ne!(a.author, b.author);
        assert_ne!(a.pubkey, b.pubkey);
        // The same body from two identities also yields two different ids.
        assert_ne!(a.id, b.id);
    }

    #[test]
    fn expected_author_id_must_match_the_unlocked_identity() {
        let post = make_post(&SEED, 1_730_000_000_000, "Yosia", "@yosia", "hi");
        let author = post.author.clone();
        // Omitted → no check (older callers keep working).
        assert!(ensure_expected_author(&SEED, None).is_ok());
        // Matching author id → accepted.
        assert!(ensure_expected_author(&SEED, Some(&author)).is_ok());
        // A different identity (the TOCTOU case) → refused before signing.
        let other = "54xxZoR6F27WvmkYbrUfBnMLFstptYYfwkieB3eQCtN4";
        assert_ne!(author, other);
        let err = ensure_expected_author(&SEED, Some(other)).unwrap_err();
        assert!(err.contains("identity mismatch"), "{err}");
        // Empty expected id is never the unlocked author.
        assert!(ensure_expected_author(&SEED, Some("")).is_err());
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

    /* -------------------------------------------------------------------- */
    /* Profile signing (docs §10.5)                                          */
    /* -------------------------------------------------------------------- */

    /// The identity id this seed owns — the profile contract's `parameters`.
    fn identity_id() -> [u8; 32] {
        let keys = keyset_from_seed(&SEED).unwrap();
        identity_id_for_keys(&keys.verifying_keys()).expect("identity id must derive")
    }

    #[test]
    fn a_signed_profile_passes_the_contracts_own_checks() {
        let state = sign_profile_with_seed(
            &SEED,
            3,
            "@yosia",
            "Yosia",
            "learning Japanese",
            None,
            "",
            1_730_000_000_000,
            &["a".repeat(64), "b".repeat(64)],
        )
        .expect("signing must succeed");
        assert_eq!(state.version, 3);
        assert_eq!(state.display_name, "Yosia");
        assert!(state.avatar.is_none());
        assert_eq!(state.updated_at, 1_730_000_000_000);
        assert_eq!(state.history.len(), 2);
        // The contract's own verifier accepts it — that is the whole point of
        // sharing `profile_state_payload` (history included) between signer
        // and verifier.
        assert!(entei_freenet_profile_contract::profile_is_valid(
            &state,
            &identity_id()
        ));
        // Tampering with history breaks the signature too.
        let mut tampered = state.clone();
        tampered.history.pop();
        assert!(!entei_freenet_profile_contract::profile_is_valid(
            &tampered,
            &identity_id()
        ));
        // …and it is bound to THIS identity, not to any other.
        assert!(!entei_freenet_profile_contract::profile_is_valid(
            &state,
            &[0x11u8; 32]
        ));
    }

    #[test]
    fn history_is_append_only_and_refuses_duplicates() {
        // Signer refuses a history with a duplicate or an empty entry (the
        // contract refuses them too).
        assert!(sign_profile_with_seed(
            &SEED,
            1,
            "@yosia",
            "Yosia",
            "",
            None,
            "",
            1,
            &["a".repeat(64), "a".repeat(64)],
        )
        .is_err());
        assert!(sign_profile_with_seed(
            &SEED,
            1,
            "@yosia",
            "Yosia",
            "",
            None,
            "",
            1,
            &["".to_string()],
        )
        .is_err());
        // Appending keeps the earlier signature valid and is accepted.
        let v1 = sign_profile_with_seed(
            &SEED,
            1,
            "@yosia",
            "Yosia",
            "",
            None,
            "",
            1,
            &["a".repeat(64)],
        )
        .unwrap();
        let v2 = sign_profile_with_seed(
            &SEED,
            2,
            "@yosia",
            "Yosia",
            "",
            None,
            "",
            2,
            &["a".repeat(64), "b".repeat(64)],
        )
        .unwrap();
        assert!(entei_freenet_profile_contract::profile_is_valid(
            &v2,
            &identity_id()
        ));
        assert!(entei_freenet_profile_contract::history_extends(
            &v1.history,
            &v2.history
        ));
    }

    /// Wave 1 profile contract: history is no longer required to be appended
    /// across versions. Publishing with an empty history (the default when the
    /// web omits it) is valid and signed normally.
    #[test]
    fn profile_publish_with_empty_history_is_valid_and_signable() {
        let state = publish_profile_with_seed(
            &SEED,
            None,
            "@yosia",
            "Yosia",
            "",
            None,
            "",
            5,
            1_730_000_000_000,
            Some(1_730_000_000_000),
            &[],
        )
        .expect("empty history must sign");
        assert!(state.history.is_empty());
        assert!(entei_freenet_profile_contract::profile_is_valid(
            &state,
            &identity_id()
        ));
        // Shrinking from a non-empty history to empty is also valid.
        let v6 = publish_profile_with_seed(
            &SEED,
            None,
            "@yosia",
            "Yosia",
            "",
            None,
            "",
            6,
            1_730_000_000_001,
            Some(1_730_000_000_000),
            &[],
        )
        .expect("shrinking history must sign");
        assert!(v6.history.is_empty());
        assert!(entei_freenet_profile_contract::profile_is_valid(
            &v6,
            &identity_id()
        ));
    }

    /// v4 timeline records accept optional `comments_enabled` (post only allows
    /// `Some(true)`) and `extra`, and the returned record passes the contract's
    /// own validator.
    #[test]
    fn v4_signer_accepts_comments_enabled_and_extra_with_kind_rules() {
        let mut extra = serde_json::Map::new();
        extra.insert("source".to_string(), serde_json::json!("entei"));
        let post = sign_record_with_options(
            &SEED,
            RecordKind::Post,
            100,
            "Yosia",
            "@yosia",
            "hi",
            None,
            None,
            Some(true),
            Some(extra.clone()),
        )
        .expect("post with comments_enabled and extra must sign");
        assert_eq!(post.comments_enabled, Some(true));
        assert_eq!(post.extra.as_ref(), Some(&extra));
        assert!(record_is_valid(&post));
        assert_eq!(
            post.id,
            canonical_record_id(RecordKind::Post, &post.author, "hi", 100, "")
        );
        // A like/delete/reply cannot carry comments_enabled=true.
        let parent = format!("{:064x}", 1);
        assert!(sign_record_with_options(
            &SEED,
            RecordKind::Like,
            100,
            "Yosia",
            "@yosia",
            "like",
            Some(&parent),
            None,
            Some(true),
            None,
        )
        .is_err());
        assert!(sign_record_with_options(
            &SEED,
            RecordKind::Delete,
            100,
            "Yosia",
            "@yosia",
            "delete",
            Some(&parent),
            None,
            Some(true),
            None,
        )
        .is_err());
        // None comments_enabled with extra is fine on a like.
        let like = sign_record_with_options(
            &SEED,
            RecordKind::Like,
            100,
            "Yosia",
            "@yosia",
            "like",
            Some(&parent),
            None,
            None,
            Some(extra),
        )
        .expect("like with extra must sign");
        assert!(record_is_valid(&like));
    }

    #[test]
    fn profile_publish_checks_expected_author_before_signing() {
        let author = public_identity(&SEED).unwrap().0;
        let other = public_identity(&[0x11; SEED_LEN]).unwrap().0;
        assert_ne!(author, other);
        // Omitted expected id → unchanged behaviour for older callers.
        let state =
            publish_profile_with_seed(&SEED, None, "@yosia", "Yosia", "", None, "", 1, 1, None, &[])
                .unwrap();
        assert_eq!(state.handle, "@yosia");
        // Matching expected author → signs normally.
        assert!(publish_profile_with_seed(
            &SEED,
            Some(&author),
            "@yosia",
            "Yosia",
            "",
            None,
            "",
            1,
            1,
            None,
            &["a".repeat(64)],
        )
        .is_ok());
        // Mismatched identity (GET→sign TOCTOU) → refused before signing.
        let err = publish_profile_with_seed(
            &SEED,
            Some(&other),
            "@yosia",
            "Yosia",
            "",
            None,
            "",
            1,
            1,
            None,
            &[],
        )
        .unwrap_err();
        assert!(err.contains("identity mismatch"), "{err}");
    }

    #[test]
    fn profile_publish_never_moves_updated_at_backwards() {
        // The client clock rolled back (1 now, 500 previously published):
        // the signed state keeps 500 so presence never goes to the past.
        let state = publish_profile_with_seed(
            &SEED,
            None,
            "@yosia",
            "Yosia",
            "",
            None,
            "",
            2,
            1,
            Some(500),
            &[],
        )
        .unwrap();
        assert_eq!(state.updated_at, 500);
        assert!(entei_freenet_profile_contract::profile_is_valid(
            &state,
            &identity_id()
        ));
        // A clock ahead of the previous value: the newer value wins.
        let state = publish_profile_with_seed(
            &SEED,
            None,
            "@yosia",
            "Yosia",
            "",
            None,
            "",
            3,
            900,
            Some(500),
            &[],
        )
        .unwrap();
        assert_eq!(state.updated_at, 900);
        // No previously published state → the passed time is used as-is.
        let state = publish_profile_with_seed(
            &SEED,
            None,
            "@yosia",
            "Yosia",
            "",
            None,
            "",
            1,
            42,
            None,
            &[],
        )
        .unwrap();
        assert_eq!(state.updated_at, 42);
    }

    #[test]
    fn editing_a_signed_profile_breaks_the_signature() {
        let state =
            sign_profile_with_seed(&SEED, 1, "@yosia", "Yosia", "bio", None, "", 1, &[]).unwrap();
        let mut tampered = state.clone();
        tampered.display_name = "Impostor".to_string();
        assert!(!entei_freenet_profile_contract::profile_is_valid(
            &tampered,
            &identity_id()
        ));
        // Bumping the version is also a signed field: a replay with a new
        // number cannot be forged from an old signature.
        let mut bumped = state;
        bumped.version = 2;
        assert!(!entei_freenet_profile_contract::profile_is_valid(
            &bumped,
            &identity_id()
        ));
    }

    #[test]
    fn an_avatar_at_the_cap_signs_and_one_byte_more_is_refused() {
        let at_cap = entei_freenet_profile_contract::base64_encode(&vec![
            0x42u8;
            entei_freenet_profile_contract::MAX_AVATAR_BYTES
        ]);
        let state = sign_profile_with_seed(
            &SEED,
            1,
            "@yosia",
            "Yosia",
            "",
            Some(&at_cap),
            "image/webp",
            1,
            &[],
        )
        .expect("exactly 64 KiB must be accepted");
        assert!(entei_freenet_profile_contract::profile_is_valid(
            &state,
            &identity_id()
        ));

        let over = entei_freenet_profile_contract::base64_encode(&vec![
            0x42u8;
            entei_freenet_profile_contract::MAX_AVATAR_BYTES + 1
        ]);
        assert!(
            sign_profile_with_seed(
                &SEED,
                1,
                "@yosia",
                "Yosia",
                "",
                Some(&over),
                "image/webp",
                1,
                &[]
            )
            .is_err(),
            "64 KiB + 1 must be refused, never truncated"
        );
    }

    #[test]
    fn an_over_cap_field_is_refused_rather_than_truncated() {
        // A 361-byte bio is one past `MAX_BIO_BYTES`.
        assert!(sign_profile_with_seed(
            &SEED,
            1,
            "@yosia",
            "Yosia",
            &"b".repeat(entei_freenet_profile_contract::MAX_BIO_BYTES + 1),
            None,
            "",
            1,
            &[]
        )
        .is_err());
        // An empty handle is not a profile.
        assert!(sign_profile_with_seed(&SEED, 1, "  ", "Yosia", "", None, "", 1, &[]).is_err());
        // version 0 is not a revision.
        assert!(sign_profile_with_seed(&SEED, 0, "@yosia", "Yosia", "", None, "", 1, &[]).is_err());
    }

    #[test]
    fn the_profile_contract_id_is_derived_from_the_identity_id() {
        let author_id = public_identity(&SEED).unwrap().0;
        // A real identity id is 32 bytes, so the derivation must work for it.
        // Deliberately NOT `#[cfg(entei_profile_contract_wasm)]`: gating the
        // positive half would make this test pass vacuously on a build that did
        // not embed the WASM, which is exactly the failure it exists to catch.
        // (A build without the artifact fails here LOUDLY instead.)
        assert!(
            profile_contract_id_for_author(&author_id).is_some(),
            "the profile contract WASM must be embedded — see \
             crates/entei-freenet-profile-contract/wasm/README.md"
        );
        // …while a malformed one (not base58, or not 32 bytes) has no instance.
        assert!(profile_contract_id_for_author("not base58!!").is_none());
        assert!(profile_contract_id_for_author("1").is_none());
        assert!(profile_contract_id_for_author("").is_none());
    }

    /* -------------------------------------------------------------------- */
    /* Handle signing (docs §10.13)                                          */
    /* -------------------------------------------------------------------- */

    fn handle_owner() -> String {
        let keys = keyset_from_seed(&SEED).unwrap();
        let id = identity_id_for_keys(&keys.verifying_keys()).expect("identity id must derive");
        entei_freenet_handle_contract::base58_encode(&id)
    }

    #[test]
    fn a_signed_handle_claim_passes_the_contracts_own_checks() {
        let state = sign_handle_claim_with_seed(&SEED, "yosiakefas", 1_730_000_000_000)
            .expect("claim must sign");
        assert_eq!(state.handle, "yosiakefas");
        assert_eq!(state.owner, handle_owner());
        assert!(!state.released);
        assert!(state.sig.len() > 0);
        // The contract's own verifier accepts it — the whole point of sharing
        // `handle_state_payload` between signer and verifier.
        assert!(entei_freenet_handle_contract::handle_is_valid(
            &state,
            b"yosiakefas"
        ));
        // …and it is bound to THIS identity and THIS handle.
        let mut foreign = state.clone();
        foreign.owner = "1".repeat(43);
        assert!(!entei_freenet_handle_contract::handle_is_valid(
            &foreign,
            b"yosiakefas"
        ));
        assert!(!entei_freenet_handle_contract::handle_is_valid(
            &state,
            b"someoneelse"
        ));
    }

    #[test]
    fn a_signed_handle_release_differs_from_its_claim_only_in_released() {
        let claim = sign_handle_claim_with_seed(&SEED, "yosiakefas", 1).unwrap();
        let release = sign_handle_release_with_seed(&SEED, "yosiakefas", 2).unwrap();
        assert!(release.released);
        assert_eq!(release.owner, claim.owner);
        assert!(entei_freenet_handle_contract::handle_is_valid(
            &release,
            b"yosiakefas"
        ));
        // Flipping `released` on a claim signature is refused by the contract.
        let mut flipped = claim;
        flipped.released = true;
        assert!(!entei_freenet_handle_contract::handle_is_valid(
            &flipped,
            b"yosiakefas"
        ));
    }

    #[test]
    fn signing_a_non_canonical_handle_is_refused() {
        for bad in ["", "@yosia", "Yosia", "yosia_", "_yosia", "yo sia", "a-b"] {
            assert!(
                sign_handle_claim_with_seed(&SEED, bad, 1).is_err(),
                "{bad:?} must be refused"
            );
            assert!(sign_handle_release_with_seed(&SEED, bad, 1).is_err());
        }
        // Exactly at the cap is fine; one more byte is not.
        let at_cap = "a".repeat(entei_freenet_handle_contract::MAX_HANDLE_BYTES);
        assert!(sign_handle_claim_with_seed(&SEED, &at_cap, 1).is_ok());
        let over = "a".repeat(entei_freenet_handle_contract::MAX_HANDLE_BYTES + 1);
        assert!(sign_handle_claim_with_seed(&SEED, &over, 1).is_err());
    }

    #[test]
    fn handle_commands_refuse_a_locked_identity() {
        *lock_slot() = None;
        assert_eq!(
            freenet_handle_sign_claim("yosiakefas".to_string(), 1, None).unwrap_err(),
            "identity locked"
        );
        assert_eq!(
            freenet_handle_sign_release("yosiakefas".to_string(), 1, None).unwrap_err(),
            "identity locked"
        );
    }

    #[test]
    fn the_handle_instance_id_is_derived_from_the_handle_bytes() {
        let id = freenet_handle_instance_id("yosiakefas".to_string())
            .expect("the handle contract WASM must be embedded");
        // 32 bytes → 43–44 base58 characters, the same shape as an identity id.
        assert!((43..=44).contains(&id.len()));
        // One handle = one instance: a different handle is a different id.
        assert_ne!(
            id,
            freenet_handle_instance_id("someoneelse".to_string()).unwrap()
        );
        // Non-canonical handles have no instance at all.
        for bad in ["", "@yosia", "Yosia", "yosia_"] {
            assert!(freenet_handle_instance_id(bad.to_string()).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn the_bundled_handle_wasm_is_served_as_base64() {
        let encoded = freenet_handle_contract_wasm().expect("the handle WASM is bundled");
        use base64::engine::general_purpose::STANDARD;
        use base64::Engine as _;
        let bytes = STANDARD.decode(&encoded).expect("valid base64");
        assert!(bytes.starts_with(b"\0asm"), "must be a raw WASM module");
    }

    /* -------------------------------------------------------------------- */
    /* Identity backup (Discord-keyed encrypted identity blob)              */
    /* -------------------------------------------------------------------- */

    const DISCORD_ID: &str = "80351110224678912";
    /// Valid standard base64 of a non-empty blob ("hello").
    const BACKUP_BLOB: &str = "aGVsbG8=";

    #[test]
    fn a_signed_identity_backup_passes_the_contracts_own_checks() {
        let state =
            sign_identity_backup_with_seed(&SEED, DISCORD_ID, BACKUP_BLOB, 1, 1_730_000_000_000)
                .expect("backup must sign");
        assert_eq!(state.owner, handle_owner());
        assert_eq!(state.blob, BACKUP_BLOB);
        assert_eq!(state.version, 1);
        assert_eq!(state.updated_at, 1_730_000_000_000);
        assert!(!state.sig.is_empty());
        // The contract's own verifier accepts it — the whole point of sharing
        // `identity_backup_state_payload` between signer and verifier.
        assert!(entei_freenet_identity_backup_contract::identity_backup_is_valid(
            &state,
            DISCORD_ID.as_bytes()
        ));
        // Tampering breaks the signature.
        let mut tampered = state.clone();
        tampered.blob = "c2Vjb25k".to_string();
        assert!(!entei_freenet_identity_backup_contract::identity_backup_is_valid(
            &tampered,
            DISCORD_ID.as_bytes()
        ));
        let mut bumped = state;
        bumped.version = 2;
        assert!(!entei_freenet_identity_backup_contract::identity_backup_is_valid(
            &bumped,
            DISCORD_ID.as_bytes()
        ));
    }

    #[test]
    fn signing_an_identity_backup_refuses_a_non_canonical_discord_id() {
        for bad in ["", "080351110224678912", "abc", " 8035", "8035-1110"] {
            assert!(
                sign_identity_backup_with_seed(&SEED, bad, BACKUP_BLOB, 1, 1).is_err(),
                "{bad:?} must be refused"
            );
        }
        // version 0 is not a revision; an empty/invalid blob is refused too.
        assert!(sign_identity_backup_with_seed(&SEED, DISCORD_ID, BACKUP_BLOB, 0, 1).is_err());
        assert!(sign_identity_backup_with_seed(&SEED, DISCORD_ID, "", 1, 1).is_err());
        assert!(sign_identity_backup_with_seed(&SEED, DISCORD_ID, "not base64!!", 1, 1).is_err());
    }

    #[test]
    fn identity_backup_commands_refuse_a_locked_identity() {
        *lock_slot() = None;
        assert_eq!(
            freenet_identity_backup_sign(
                DISCORD_ID.to_string(),
                BACKUP_BLOB.to_string(),
                1,
                1,
                None
            )
            .unwrap_err(),
            "identity locked"
        );
    }

    #[test]
    fn the_identity_backup_instance_id_is_derived_from_the_discord_id() {
        let id = freenet_identity_backup_instance_id(DISCORD_ID.to_string())
            .expect("the identity backup contract WASM must be embedded");
        assert!((43..=44).contains(&id.len()));
        assert_ne!(
            id,
            freenet_identity_backup_instance_id("80351110224678913".to_string()).unwrap()
        );
        for bad in ["", "080351110224678912", "abc"] {
            assert!(
                freenet_identity_backup_instance_id(bad.to_string()).is_err(),
                "{bad:?}"
            );
        }
    }

    #[test]
    fn the_bundled_identity_backup_wasm_is_served_as_base64() {
        let encoded =
            freenet_identity_backup_contract_wasm().expect("the backup WASM is bundled");
        use base64::engine::general_purpose::STANDARD;
        use base64::Engine as _;
        let bytes = STANDARD.decode(&encoded).expect("valid base64");
        assert!(bytes.starts_with(b"\0asm"), "must be a raw WASM module");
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

    /* -------------------------------------------------------------------- */
    /* Person bundle signing (docs §10.16)                                   */
    /* -------------------------------------------------------------------- */

    fn person_profile() -> PersonProfile {
        PersonProfile {
            display_name: "Yosia".to_string(),
            bio: "learning Japanese".to_string(),
            avatar: None,
            avatar_mime: String::new(),
        }
    }

    fn bundle_post_from(post: &TimelineRecord) -> BundlePost {
        BundlePost {
            id: post.id.clone(),
            author: post.author.clone(),
            handle: post.handle.clone(),
            message: post.message.clone(),
            created_at: post.created_at,
            parent: post.parent.clone(),
            pubkey: post.pubkey.clone(),
            sig: post.sig.clone(),
        }
    }

    fn person_posts() -> Vec<BundlePost> {
        let post = sign_post_with_seed(
            &SEED,
            1_730_000_000_000,
            "Yosia",
            "@yosia",
            "hello box",
            None,
            None,
        )
        .expect("post must sign");
        let reply = sign_post_with_seed(
            &SEED,
            1_730_000_000_001,
            "Yosia",
            "@yosia",
            "reply",
            Some(&post.id),
            Some(copy_of(&post)),
        )
        .expect("reply must sign");
        vec![bundle_post_from(&post), bundle_post_from(&reply)]
    }

    fn person_likes() -> PersonLikes {
        PersonLikes {
            liked_post_ids: vec![format!("{:064x}", 1), format!("{:064x}", 2)],
        }
    }

    #[test]
    fn a_signed_person_bundle_passes_the_contracts_own_checks() {
        let state = sign_person_bundle_with_seed(
            &SEED,
            "@yosia",
            DISCORD_ID,
            Some(BACKUP_BLOB),
            person_profile(),
            person_likes(),
            person_posts(),
            3,
            1_730_000_000_000,
        )
        .expect("bundle must sign");
        assert_eq!(state.bundle_version, 3);
        assert_eq!(state.updated_at, 1_730_000_000_000);
        assert_eq!(state.handle, "@yosia");
        assert_eq!(state.discord_id, DISCORD_ID);
        assert!(!state.sig.is_empty());
        assert_eq!(
            state.pubkey,
            hex_encode(&keyset_from_seed(&SEED).unwrap().verifying_keys().to_bytes())
        );
        // The contract's own verifier accepts it — the whole point of sharing
        // `bundle_signing_payload` between signer and verifier.
        assert!(bundle_is_valid(&state, &identity_id()));
        // …and it is bound to THIS identity, not to any other.
        assert!(!bundle_is_valid(&state, &[0x11u8; 32]));
        // Ed25519 is deterministic, so re-signing the same input is identical.
        let again = sign_person_bundle_with_seed(
            &SEED,
            "@yosia",
            DISCORD_ID,
            Some(BACKUP_BLOB),
            person_profile(),
            person_likes(),
            person_posts(),
            3,
            1_730_000_000_000,
        )
        .unwrap();
        assert_eq!(again.sig, state.sig);
    }

    #[test]
    fn editing_a_signed_person_bundle_breaks_the_signature() {
        let state = sign_person_bundle_with_seed(
            &SEED,
            "@yosia",
            DISCORD_ID,
            Some(BACKUP_BLOB),
            person_profile(),
            person_likes(),
            person_posts(),
            1,
            1,
        )
        .unwrap();
        // Every section is under the one whole-box signature.
        let mut tampered = state.clone();
        tampered.profile.display_name = "Impostor".to_string();
        assert!(!bundle_is_valid(&tampered, &identity_id()));
        let mut likes = state.clone();
        likes.likes.liked_post_ids.pop();
        assert!(!bundle_is_valid(&likes, &identity_id()));
        let mut posts = state.clone();
        posts.posts.pop();
        assert!(!bundle_is_valid(&posts, &identity_id()));
        let mut version = state.clone();
        version.bundle_version += 1;
        assert!(!bundle_is_valid(&version, &identity_id()));
        let mut backup = state;
        backup.identity_backup = Some("c2Vjb25kIGJsb2I=".to_string());
        assert!(!bundle_is_valid(&backup, &identity_id()));
    }

    #[test]
    fn signing_a_person_bundle_refuses_over_cap_or_malformed_fields() {
        let sign = |handle: &str,
                    discord_id: &str,
                    backup: Option<&str>,
                    profile: PersonProfile,
                    likes: PersonLikes,
                    bundle_version: u64| {
            sign_person_bundle_with_seed(
                &SEED,
                handle,
                discord_id,
                backup,
                profile,
                likes,
                Vec::new(),
                bundle_version,
                1,
            )
        };
        // bundle_version 0 is not a revision.
        assert!(sign("@yosia", "", None, person_profile(), person_likes(), 0).is_err());
        // An empty handle is not a person box.
        assert!(sign("  ", "", None, person_profile(), person_likes(), 1).is_err());
        // A 361-byte bio is one past the contract's cap.
        let over_bio = PersonProfile {
            bio: "b".repeat(entei_freenet_person_contract::MAX_BIO_BYTES + 1),
            ..person_profile()
        };
        assert!(sign("@yosia", "", None, over_bio, person_likes(), 1).is_err());
        // Likes must be strictly ascending (sorted + unique).
        let unsorted = PersonLikes {
            liked_post_ids: vec![format!("{:064x}", 2), format!("{:064x}", 1)],
        };
        assert!(sign("@yosia", "", None, person_profile(), unsorted, 1).is_err());
        let duplicate = PersonLikes {
            liked_post_ids: vec![format!("{:064x}", 1), format!("{:064x}", 1)],
        };
        assert!(sign("@yosia", "", None, person_profile(), duplicate, 1).is_err());
        // An empty backup string is not "no backup" (that is None).
        assert!(sign("@yosia", "", Some(""), person_profile(), person_likes(), 1).is_err());
        // A stale avatar mime with no avatar is refused.
        let stale_mime = PersonProfile {
            avatar_mime: "image/webp".to_string(),
            ..person_profile()
        };
        assert!(sign("@yosia", "", None, stale_mime, person_likes(), 1).is_err());
        // An over-cap Discord id.
        assert!(
            sign(
                "@yosia",
                &"9".repeat(entei_freenet_person_contract::MAX_DISCORD_ID_BYTES + 1),
                None,
                person_profile(),
                person_likes(),
                1
            )
            .is_err()
        );
    }

    #[test]
    fn person_sign_command_refuses_a_locked_identity() {
        *lock_slot() = None;
        assert_eq!(
            freenet_person_sign_bundle(
                "@yosia".to_string(),
                DISCORD_ID.to_string(),
                Some(BACKUP_BLOB.to_string()),
                person_profile(),
                person_likes(),
                Vec::new(),
                1,
                1,
                None,
            )
            .unwrap_err(),
            "identity locked"
        );
    }

    #[test]
    fn the_person_instance_id_is_derived_from_the_identity_id() {
        let author_id = public_identity(&SEED).unwrap().0;
        // Deliberately NOT `#[cfg(entei_person_contract_wasm)]`: a build without
        // the embedded WASM must fail here loudly rather than pass vacuously.
        let id = freenet_person_instance_id(author_id)
            .expect("the person contract WASM must be embedded — see crates/entei-freenet-person-contract/wasm/README.md");
        assert!((43..=44).contains(&id.len()));
        // A different identity is a different instance (one box per identity).
        let other = public_identity(&[0x11; SEED_LEN]).unwrap().0;
        assert_ne!(id, freenet_person_instance_id(other).unwrap());
        // A malformed identity id (not base58, or not 32 bytes) has no instance.
        for bad in ["", "1", "not base58!!", &"1".repeat(44)] {
            assert!(
                freenet_person_instance_id(bad.to_string()).is_err(),
                "{bad:?} must not derive an instance id"
            );
        }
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
