//! Entei Freenet directory contract — the fixed-key bulletin board.
//!
//! Design: `docs/FREENET_ACTIVITY_AND_DECAY.md` §0 and §2.
//!
//! ## What this contract is
//!
//! One SINGLE instance on the network, with **empty parameters**, whose state
//! points at everything else the activity/decay design uses:
//!
//! - `timeline.default` / `timeline.shards` / `timeline.retired`: which timeline
//!   contract instances a client should read/write (and which old ones stay
//!   readable until migration finishes);
//! - `presence.code`: the base58 code hash of the presence contract WASM.
//!   Presence instances are per-author (`parameters` = the author's identity id),
//!   so the directory can only carry the code hash; a client derives each
//!   author's instance id from it.
//!
//! Future design changes (new contracts, new shard layouts, new caps) are rolled
//! out by updating this state — no app rebuild. That is why the instance key is
//! frozen and the WASM never rotates in normal operation.
//!
//! ## Admins (root admin + flexible co-admins)
//!
//! The directory keeps a small set of trusted writer identities in the signed
//! state itself (`admins`, 1..=8 base58 identity ids, where an identity id is
//! `base58(key_set_id(b"entei identity v1", keys))` — the same id every other
//! Entei contract uses, so an ordinary Entei identity key can write).
//!
//! The root admin is pinned in the WASM as [`ROOT_ADMIN_ID`] (Yosia's normal
//! Entei identity id — NOT a dedicated key; the secret stays on his device).
//! `admins` MUST contain [`ROOT_ADMIN_ID`] in every state, so the root can
//! never be removed and a first-writer squatter cannot take the instance over.
//! Other admins can be added/removed freely by any current admin.
//!
//! Update rule (`update_state`):
//!
//! - **first publish** (stored state is `null` / empty): the candidate is
//!   accepted if its signer (`identity_id(pubkey)`) lists itself in `admins`
//!   AND `admins` contains [`ROOT_ADMIN_ID`] (the fields check also requires
//!   root). A squatter can never drop the root, the root can always overwrite
//!   later, and a fresh node starting from `null` accepts a co-admin's later
//!   version.
//! - **afterwards**: a candidate is accepted only if its signer
//!   (`identity_id(pubkey)`) is in the `admins` of the state being replaced.
//!   `admins` must still contain [`ROOT_ADMIN_ID`] (fields check), so the root
//!   can never be dropped; any admin may rotate the non-root admins or remove
//!   itself.
//! - every accept also requires a **strictly increasing** `version` (same LWW
//!   rule as the profile contract). An update carrying nothing is a no-op that
//!   returns the stored bytes untouched.
//!
//! No secret key is ever stored here — only public `pubkey` / `admins` ids.
//!
//! ## State
//!
//! One JSON object (or `null` / empty bytes before the first publish):
//!
//! ```json
//! {
//!   "schema_version": 1,
//!   "version": 1,
//!   "admins": ["<base58 identity id>"],
//!   "timeline": {"default": "<id>", "shards": ["<id>"], "retired": ["<id>"]},
//!   "presence": {"code": "<base58 code hash>"},
//!   "updated_at": 0,
//!   "pubkey": "<hex: VerifyingKeySet::to_bytes()>",
//!   "sig": "<hex: SignatureSet::to_bytes()>"
//! }
//! ```
//!
//! ## Signing
//!
//! [`directory_signing_payload`] is the ONE canonicalization: this contract
//! verifies with it and a Rust signing tool / verifier signs with it, so the
//! two can never disagree. Domain: `b"entei directory v1"`.

use freenet_crypto::{key_set_id, AlgId, SignatureSet, VerifyingKeySet};
use freenet_stdlib::prelude::*;
use serde::{Deserialize, Serialize};

/// The signature algorithms this contract requires (v1: Ed25519 only).
pub const REQUIRED_ALGS: &[AlgId] = &[AlgId::ED25519];

/// Domain for the author id (`key_set_id(this, keys)`), shared with every other
/// Entei contract so one identity has one id everywhere.
pub const AUTHOR_DOMAIN: &[u8] = b"entei identity v1";

/// Domain for the directory signature (see [`directory_signing_payload`]).
pub const DIRECTORY_DOMAIN: &[u8] = b"entei directory v1";

/// The only `schema_version` this contract accepts.
pub const SCHEMA_VERSION: u32 = 1;

/// Minimum number of admins a state must list (the state is never admin-less,
/// otherwise it could never be updated again).
pub const MIN_ADMINS: usize = 1;

/// Maximum number of admins a state may list.
pub const MAX_ADMINS: usize = 8;

/// The root admin identity id (Yosia's normal Entei identity id, base58):
/// `base58(key_set_id(b"entei identity v1", keys))`. It is a PUBLIC id only —
/// no secret key lives in this repo; signing uses the ordinary Entei account
/// key on the owner's device.
///
/// Every valid `admins` list MUST contain this id, and the first publish must
/// list a signer that is itself an admin of the state it publishes. It can
/// never be removed from `admins`.
pub const ROOT_ADMIN_ID: &str = "63iTh6HKfjp9i2XFbmKauPLzU2wyFEQuEGYb4EDvygyr";

/// Magic prefix of the compressed stored state: `b"EB1"` + brotli(JSON).
/// Shared format with the timeline/profile contracts.
pub const COMPRESSED_MAGIC: &[u8; 3] = b"EB1";

/// Brotli quality used by [`encode_state`] (fixed for deterministic bytes).
pub const COMPRESSION_QUALITY: u32 = 5;

/// Brotli lgwin used by [`encode_state`] (fixed for deterministic bytes).
pub const COMPRESSION_LGWIN: u32 = 22;

/// Upper bound on the STORED (compressed) state, in bytes (fail-closed).
/// The directory is tiny, so it keeps its small 16 KiB cap.
pub const MAX_STATE_BYTES: usize = 16 * 1024;

/// Upper bound on the DECOMPRESSED JSON, in bytes: 256 KiB (bomb guard only;
/// the directory is tiny and stays far under the 256 MiB wasmtime ceiling).
pub const MAX_DECOMPRESSED_BYTES: usize = 256 * 1024;

/// Upper bound on the number of entries in `timeline.shards` and
/// `timeline.retired`, each.
pub const MAX_TIMELINE_IDS: usize = 64;

/// Upper bound on any single id string (`timeline.default`, shard/retired ids,
/// `presence.code`), in UTF-8 bytes.
pub const MAX_ID_BYTES: usize = 128;

/// Upper bound on the hex-encoded verifying-key set (`pubkey`), in bytes.
pub const MAX_PUBKEY_HEX_BYTES: usize = 128;

/// Upper bound on the hex-encoded signature set (`sig`), in bytes.
pub const MAX_SIG_HEX_BYTES: usize = 512;

/// Timeline pointers: the default contract, the shard list, and retired
/// contracts that must stay readable until migration completes.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct DirectoryTimeline {
    /// Contract instance id clients read/write by default.
    pub default: String,
    /// Additional timeline shard contract ids.
    pub shards: Vec<String>,
    /// Old timeline contract ids that stay readable during migration.
    pub retired: Vec<String>,
}

/// Pointer to the presence contract (its WASM code hash, base58).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct DirectoryPresence {
    /// Base58 code hash of the presence contract WASM.
    pub code: String,
}

/// The directory record, exactly as it travels over the wire.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct DirectoryState {
    /// Always [`SCHEMA_VERSION`].
    pub schema_version: u32,
    /// Monotonic revision: an update is accepted only if this STRICTLY increases.
    pub version: u64,
    /// Trusted writer identities (base58 identity ids), [`MIN_ADMINS`]..=[`MAX_ADMINS`].
    /// Only a signer listed in the stored state's `admins` may replace it.
    pub admins: Vec<String>,
    /// Timeline pointers.
    pub timeline: DirectoryTimeline,
    /// Presence contract pointer.
    pub presence: DirectoryPresence,
    /// Unix epoch **milliseconds** (owner clock, for display only).
    pub updated_at: u64,
    /// Hex of `VerifyingKeySet::to_bytes()` (canonical encoding).
    pub pubkey: String,
    /// Hex of `SignatureSet::to_bytes()` over [`directory_signing_payload`].
    pub sig: String,
}

/// The directory contract. Stateless struct; all data lives in `State`.
pub struct EnteiDirectoryContract;

const BASE58_ALPHABET: &[u8; 58] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/// Base58 (Bitcoin alphabet) encode — self-contained so the contract graph
/// stays exactly what `Cargo.lock` pins.
pub fn base58_encode(bytes: &[u8]) -> String {
    let zeros = bytes.iter().take_while(|&&b| b == 0).count();
    let mut digits: Vec<u8> = Vec::with_capacity(bytes.len() * 138 / 100 + 1);
    for &byte in bytes {
        let mut carry = byte as u32;
        for digit in digits.iter_mut() {
            carry += (*digit as u32) << 8;
            *digit = (carry % 58) as u8;
            carry /= 58;
        }
        while carry > 0 {
            digits.push((carry % 58) as u8);
            carry /= 58;
        }
    }
    let mut out = String::with_capacity(zeros + digits.len());
    for _ in 0..zeros {
        out.push('1');
    }
    for &digit in digits.iter().rev() {
        out.push(BASE58_ALPHABET[digit as usize] as char);
    }
    out
}

/// Base58 (Bitcoin alphabet) decode; `None` on any non-alphabet byte.
pub fn base58_decode(text: &str) -> Option<Vec<u8>> {
    let mut zeros = 0usize;
    let bytes = text.as_bytes();
    while zeros < bytes.len() && bytes[zeros] == b'1' {
        zeros += 1;
    }
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len() * 733 / 1000 + 1);
    for &byte in bytes {
        let mut carry = BASE58_ALPHABET.iter().position(|&c| c == byte)? as u32;
        for digit in out.iter_mut() {
            carry += (*digit as u32) * 58;
            *digit = (carry & 0xff) as u8;
            carry >>= 8;
        }
        while carry > 0 {
            out.push((carry & 0xff) as u8);
            carry >>= 8;
        }
    }
    out.extend(std::iter::repeat(0).take(zeros));
    out.reverse();
    Some(out)
}

/// Lowercase hex encode.
pub fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

/// Hex decode (either case); `None` on odd length or a non-hex byte.
fn hex_decode(text: &str) -> Option<Vec<u8>> {
    if text.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(text.len() / 2);
    for pair in text.as_bytes().chunks_exact(2) {
        let hi = hex_val(pair[0])?;
        let lo = hex_val(pair[1])?;
        out.push((hi << 4) | lo);
    }
    Some(out)
}

fn hex_val(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// A contract id / code hash / identity id string: at most [`MAX_ID_BYTES`]
/// bytes, strictly base58 (no whitespace, no padding), and it must decode to
/// exactly 32 raw bytes (every id this contract points at is a base58 BLAKE3
/// hash / key-set id).
fn id_is_valid(id: &str) -> bool {
    if id.is_empty() || id.len() > MAX_ID_BYTES {
        return false;
    }
    if !id.bytes().all(|b| BASE58_ALPHABET.contains(&b)) {
        return false;
    }
    matches!(base58_decode(id), Some(bytes) if bytes.len() == 32)
}

/// The canonical signing payload for the directory state:
///
/// ```text
/// payload = u32be len(admins)         || (u32be len(id) || id)*
///         || u32be len(default)       || default
///         || u32be len(shards)        || (u32be len(id) || id)*
///         || u32be len(retired)       || (u32be len(id) || id)*
///         || u32be len(presence_code) || presence_code
///         || u64be version
///         || u64be updated_at
/// ```
///
/// `schema_version` is pinned to [`SCHEMA_VERSION`] by validation, so it needs
/// no bytes here. `pubkey` is deliberately not in the payload: the contract
/// recomputes the identity id from the key set to check the admin rule.
pub fn directory_signing_payload(
    admins: &[String],
    timeline_default: &str,
    timeline_shards: &[String],
    timeline_retired: &[String],
    presence_code: &str,
    version: u64,
    updated_at: u64,
) -> Vec<u8> {
    fn push_str(out: &mut Vec<u8>, bytes: &[u8]) {
        out.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
        out.extend_from_slice(bytes);
    }
    fn push_list(out: &mut Vec<u8>, list: &[String]) {
        out.extend_from_slice(&(list.len() as u32).to_be_bytes());
        for id in list {
            push_str(out, id.as_bytes());
        }
    }
    let mut out = Vec::with_capacity(4 * 5 + timeline_default.len() + presence_code.len() + 16);
    push_list(&mut out, admins);
    push_str(&mut out, timeline_default.as_bytes());
    push_list(&mut out, timeline_shards);
    push_list(&mut out, timeline_retired);
    push_str(&mut out, presence_code.as_bytes());
    out.extend_from_slice(&version.to_be_bytes());
    out.extend_from_slice(&updated_at.to_be_bytes());
    out
}

/// The signing payload for a whole [`DirectoryState`].
pub fn directory_state_payload(state: &DirectoryState) -> Vec<u8> {
    directory_signing_payload(
        &state.admins,
        &state.timeline.default,
        &state.timeline.shards,
        &state.timeline.retired,
        &state.presence.code,
        state.version,
        state.updated_at,
    )
}

/// The identity id of a verifying-key set: `key_set_id(b"entei identity v1")`.
pub fn identity_id_for_keys(keys: &VerifyingKeySet) -> Option<[u8; 32]> {
    key_set_id(AUTHOR_DOMAIN, keys).ok()
}

/// The structural checks, WITHOUT the signature: schema version, caps,
/// `admins` ([`MIN_ADMINS`]..=[`MAX_ADMINS`] valid base58 32-byte identity
/// ids), and `pubkey` decodes canonically. The admin authorization is a
/// relation to the *stored* state, so it is enforced in `update_state`, not
/// here.
///
/// Separate from [`directory_is_valid`] so a signing tool can refuse an
/// over-cap record BEFORE spending a signature on it.
pub fn directory_fields_are_valid(state: &DirectoryState) -> bool {
    if state.schema_version != SCHEMA_VERSION {
        return false;
    }
    if state.version == 0 {
        return false;
    }
    if state.admins.len() < MIN_ADMINS || state.admins.len() > MAX_ADMINS {
        return false;
    }
    if state.admins.iter().any(|id| !id_is_valid(id)) {
        return false;
    }
    // No duplicates: a duplicate would let a list of 8 entries hold fewer
    // distinct admins than it appears to.
    for (i, a) in state.admins.iter().enumerate() {
        if state.admins[i + 1..].contains(a) {
            return false;
        }
    }
    // The root admin is pinned in the WASM and can never leave `admins`.
    if !state.admins.iter().any(|id| id == ROOT_ADMIN_ID) {
        return false;
    }
    if !id_is_valid(&state.timeline.default) {
        return false;
    }
    if state.timeline.shards.len() > MAX_TIMELINE_IDS
        || state.timeline.retired.len() > MAX_TIMELINE_IDS
    {
        return false;
    }
    if state
        .timeline
        .shards
        .iter()
        .chain(state.timeline.retired.iter())
        .any(|id| !id_is_valid(id))
    {
        return false;
    }
    if !id_is_valid(&state.presence.code) {
        return false;
    }
    if state.pubkey.is_empty() || state.pubkey.len() > MAX_PUBKEY_HEX_BYTES {
        return false;
    }
    if state.sig.len() > MAX_SIG_HEX_BYTES {
        return false;
    }
    let Some(pubkey_bytes) = hex_decode(&state.pubkey) else {
        return false;
    };
    let Ok(keys) = VerifyingKeySet::from_bytes(&pubkey_bytes) else {
        return false;
    };
    if hex_encode(&keys.to_bytes()) != state.pubkey {
        return false;
    }
    identity_id_for_keys(&keys).is_some()
}

/// The base58 identity id of the signing key in a (valid) state: the
/// `identity_id(pubkey)` the admin rule compares against `admins`.
pub fn directory_signer_id(state: &DirectoryState) -> Option<String> {
    let pubkey_bytes = hex_decode(&state.pubkey)?;
    let keys = VerifyingKeySet::from_bytes(&pubkey_bytes).ok()?;
    identity_id_for_keys(&keys).map(|id| base58_encode(&id))
}

/// The admin authorization rule for `update_state`:
///
/// - `current == None` (first publish): the signer must list itself in
///   `candidate_admins`, and `candidate_admins` must contain
///   [`ROOT_ADMIN_ID`] (so a squatter can never drop the root; the root can
///   always overwrite later, and a fresh node starting from `null` accepts a
///   co-admin's later version);
/// - `current == Some(state)`: the signer must be listed in that state's
///   `admins` (which always contains [`ROOT_ADMIN_ID`]).
pub fn directory_update_is_authorized(
    current: Option<&DirectoryState>,
    signer: &str,
    candidate_admins: &[String],
) -> bool {
    match current {
        None => {
            candidate_admins.iter().any(|id| id == ROOT_ADMIN_ID)
                && candidate_admins.iter().any(|id| id == signer)
        }
        Some(current) => current.admins.iter().any(|id| id == signer),
    }
}

/// A state is well-formed and authentic iff [`directory_fields_are_valid`]
/// holds and the signature verifies: `sig` decodes as a canonical
/// `SignatureSet` and `verify_exact(REQUIRED_ALGS, DIRECTORY_DOMAIN, payload,
/// sigs)` passes.
pub fn directory_is_valid(state: &DirectoryState) -> bool {
    if state.sig.is_empty() || !directory_fields_are_valid(state) {
        return false;
    }
    // Byte cap on the canonical encoding — the same single rule as
    // `MAX_STATE_BYTES` checked on raw state bytes in `validate_state` and on
    // re-encoded candidates in `update_state`.
    match serde_json::to_vec(state) {
        Ok(bytes) if bytes.len() <= MAX_STATE_BYTES => {}
        _ => return false,
    }
    let (Some(pubkey_bytes), Some(sig_bytes)) = (hex_decode(&state.pubkey), hex_decode(&state.sig))
    else {
        return false;
    };
    let (Ok(keys), Ok(sigs)) = (
        VerifyingKeySet::from_bytes(&pubkey_bytes),
        SignatureSet::from_bytes(&sig_bytes),
    ) else {
        return false;
    };
    if hex_encode(&sigs.to_bytes()) != state.sig {
        return false;
    }
    keys.verify_exact(
        REQUIRED_ALGS,
        DIRECTORY_DOMAIN,
        &directory_state_payload(state),
        &sigs,
    )
    .is_ok()
}

/// The contract instance id for a set of parameters:
/// `base58(BLAKE3(code_hash ‖ parameters))` — the exact derivation the Freenet
/// node performs (`ContractKey::from_params_and_code`). The directory has no
/// parameters, so callers pass `&[]`.
pub fn directory_instance_id(code_hash: &[u8], parameters: &[u8]) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(code_hash);
    hasher.update(parameters);
    base58_encode(hasher.finalize().as_bytes())
}

/// Decode directory state bytes. Empty bytes and `null` both mean "this
/// instance has not been published to yet", which is a valid (empty) state.
/// Bounded brotli decompression: read at most `limit` bytes; exceeding the
/// cap or a corrupt stream is an error (fail-closed).
pub fn brotli_decompress_bounded(input: &[u8], limit: usize) -> Result<Vec<u8>, ContractError> {
    use std::io::Read;
    let mut decoder = brotli::Decompressor::new(input, 4096);
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        let n = decoder
            .read(&mut buf)
            .map_err(|e| ContractError::Deser(format!("brotli decompression failed: {e}")))?;
        if n == 0 {
            break;
        }
        if out.len() + n > limit {
            return Err(ContractError::Deser(
                "decompressed state exceeds MAX_DECOMPRESSED_BYTES".into(),
            ));
        }
        out.extend_from_slice(&buf[..n]);
    }
    Ok(out)
}

/// Return the JSON bytes inside a stored state: `b"EB1"` + brotli(JSON), or
/// legacy uncompressed JSON. Caps: stored bytes <= [`MAX_STATE_BYTES`],
/// decompressed JSON <= [`MAX_DECOMPRESSED_BYTES`].
fn state_json(bytes: &[u8]) -> Result<std::borrow::Cow<'_, [u8]>, ContractError> {
    if bytes.starts_with(COMPRESSED_MAGIC) {
        if bytes.len() > MAX_STATE_BYTES {
            return Err(ContractError::Deser(
                "stored state exceeds MAX_STATE_BYTES".into(),
            ));
        }
        let json = brotli_decompress_bounded(
            &bytes[COMPRESSED_MAGIC.len()..],
            MAX_DECOMPRESSED_BYTES,
        )?;
        if json.len() > MAX_DECOMPRESSED_BYTES {
            return Err(ContractError::Deser(
                "decompressed state exceeds MAX_DECOMPRESSED_BYTES".into(),
            ));
        }
        Ok(std::borrow::Cow::Owned(json))
    } else {
        if bytes.len() > MAX_STATE_BYTES {
            return Err(ContractError::Deser(
                "legacy JSON state exceeds MAX_STATE_BYTES".into(),
            ));
        }
        Ok(std::borrow::Cow::Borrowed(bytes))
    }
}

/// Encode a directory as the stored wire form: `b"EB1"` + brotli(JSON).
///
/// Deterministic: same state ⇒ same bytes (fixed quality/window, single
/// thread, no timestamps). Fails closed if the JSON exceeds
/// [`MAX_DECOMPRESSED_BYTES`] or the compressed output exceeds
/// [`MAX_STATE_BYTES`].
pub fn encode_state(state: &DirectoryState) -> Result<Vec<u8>, ContractError> {
    let json = serde_json::to_vec(state).map_err(|e| ContractError::Deser(e.to_string()))?;
    if json.len() > MAX_DECOMPRESSED_BYTES {
        return Err(ContractError::InvalidState);
    }
    let mut params = brotli::enc::BrotliEncoderParams::default();
    params.quality = COMPRESSION_QUALITY as i32;
    params.lgwin = COMPRESSION_LGWIN as i32;
    params.size_hint = json.len();
    let mut out = Vec::with_capacity(COMPRESSED_MAGIC.len() + json.len() / 2 + 64);
    out.extend_from_slice(COMPRESSED_MAGIC);
    let mut reader: &[u8] = &json;
    brotli::BrotliCompress(&mut reader, &mut out, &params)
        .map_err(|e| ContractError::Deser(format!("brotli compression failed: {e}")))?;
    if out.len() > MAX_STATE_BYTES {
        return Err(ContractError::InvalidState);
    }
    Ok(out)
}

/// Decode directory state bytes (`b"EB1"` + brotli JSON, or legacy raw JSON).
/// Empty bytes and `null` both mean "this directory has not been published to
/// yet", which is a valid (empty) state.
pub fn parse_directory(bytes: &[u8]) -> Result<Option<DirectoryState>, ContractError> {
    if bytes.is_empty() {
        return Ok(None);
    }
    let json = state_json(bytes)?;
    let parsed: Option<DirectoryState> =
        serde_json::from_slice(&json).map_err(|e| ContractError::Deser(e.to_string()))?;
    Ok(parsed)
}

/// Decode an incoming update payload: a single directory object (the normal
/// delta) or an array of them, plain JSON or `EB1` brotli JSON. `None` for an
/// empty payload.
#[cfg(feature = "freenet-main-contract")]
fn parse_candidates(bytes: &[u8]) -> Result<Vec<DirectoryState>, ContractError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let json = state_json(bytes)?;
    if let Ok(list) = serde_json::from_slice::<Vec<DirectoryState>>(&json) {
        return Ok(list);
    }
    let single: Option<DirectoryState> =
        serde_json::from_slice(&json).map_err(|e| ContractError::Deser(e.to_string()))?;
    Ok(single.into_iter().collect())
}

/// The payload bytes carried by one `UpdateData`, ignoring the variants that
/// cannot carry a directory state (this contract has no related contracts).
#[cfg(feature = "freenet-main-contract")]
fn update_payloads(update: UpdateData<'static>) -> Vec<Vec<u8>> {
    match update {
        UpdateData::State(s) => vec![s.as_ref().to_vec()],
        UpdateData::Delta(d) => vec![d.as_ref().to_vec()],
        UpdateData::StateAndDelta { state, delta } => {
            vec![state.as_ref().to_vec(), delta.as_ref().to_vec()]
        }
        _ => Vec::new(),
    }
}

// The `#[contract]` macro exports four `#[no_mangle]` symbols with FIXED names
// (`validate_state`, `update_state`, `summarize_state`, `get_state_delta`).
// Every contract crate exports the same four, so an application that links TWO
// contract crates as libraries fails to link with `LNK2005`. The app therefore
// depends on contract crates with `default-features = false` — it wants the
// signing payload and the caps, not the WASM ABI. Only the WASM build
// (`--release`, the default features) carries the ABI, and only the artifact's
// bytes ever run in the node.
#[cfg(feature = "freenet-main-contract")]
#[contract]
impl ContractInterface for EnteiDirectoryContract {
    fn validate_state(
        parameters: Parameters<'static>,
        state: State<'static>,
        _related: RelatedContracts<'static>,
    ) -> Result<ValidateResult, ContractError> {
        // The directory is a single instance: parameters MUST be empty.
        if !parameters.as_ref().is_empty() {
            return Ok(ValidateResult::Invalid);
        }
        if state.as_ref().len() > MAX_STATE_BYTES {
            return Ok(ValidateResult::Invalid);
        }
        let directory = parse_directory(state.as_ref())?;
        Ok(match directory {
            None => ValidateResult::Valid,
            Some(directory) if directory_is_valid(&directory) => ValidateResult::Valid,
            Some(_) => ValidateResult::Invalid,
        })
    }

    fn update_state(
        parameters: Parameters<'static>,
        state: State<'static>,
        data: Vec<UpdateData<'static>>,
    ) -> Result<UpdateModification<'static>, ContractError> {
        if !parameters.as_ref().is_empty() {
            return Err(ContractError::InvalidState);
        }
        if state.as_ref().len() > MAX_STATE_BYTES {
            return Err(ContractError::InvalidState);
        }
        let current = parse_directory(state.as_ref())?;
        if let Some(current) = current.as_ref() {
            if !directory_is_valid(current) {
                return Err(ContractError::InvalidState);
            }
        }

        let mut next = current.clone();
        for update in data {
            for bytes in update_payloads(update) {
                // Fail-closed BEFORE serde: never parse an oversized payload
                // (a hostile peer could otherwise make the replica allocate
                // for a megabyte JSON blob that would be rejected anyway).
                if bytes.len() > MAX_DECOMPRESSED_BYTES {
                    return Err(ContractError::InvalidDelta);
                }
                for candidate in parse_candidates(&bytes)? {
                    if !directory_is_valid(&candidate) {
                        return Err(ContractError::InvalidDelta);
                    }
                    let Some(signer) = directory_signer_id(&candidate) else {
                        return Err(ContractError::InvalidDelta);
                    };
                    // First publish: signer lists itself and root stays in
                    // admins (so a fresh node accepts a co-admin's later
                    // version, a squatter cannot drop root, and root can always
                    // overwrite). Afterwards: only a signer in the admins of
                    // the state being replaced may rewrite it. Root removal is
                    // impossible because `directory_is_valid` requires
                    // ROOT_ADMIN_ID in `admins`.
                    if !directory_update_is_authorized(next.as_ref(), &signer, &candidate.admins) {
                        return Err(ContractError::InvalidDelta);
                    }
                    // Last-write-wins with a STRICT increase (same rule as the
                    // profile contract): equal and lower versions are refused so
                    // a replay cannot roll the directory back.
                    if let Some(best) = next.as_ref() {
                        if candidate.version <= best.version {
                            return Err(ContractError::InvalidDelta);
                        }
                    }
                    next = Some(candidate);
                }
            }
        }

        // An update that changed nothing (no data, or only empty payloads) is
        // a NO-OP: an already-canonical EB1 state keeps its stored bytes, while
        // a legacy raw JSON state is canonicalised to EB1 so every replica
        // converges on the same bytes.
        let unchanged = |state: &State<'static>| {
            Ok(UpdateModification::valid(State::from(
                state.as_ref().to_vec(),
            )))
        };
        let Some(next) = next else {
            return unchanged(&state);
        };
        if current.as_ref() == Some(&next) && state.as_ref().starts_with(COMPRESSED_MAGIC) {
            return unchanged(&state);
        }
        let encoded = encode_state(&next)?;
        if encoded.len() > MAX_STATE_BYTES {
            return Err(ContractError::InvalidDelta);
        }
        Ok(UpdateModification::valid(State::from(encoded)))
    }

    /// Summary = the current `version` only, as 8 big-endian bytes (all zero
    /// when the instance has never been published to).
    fn summarize_state(
        parameters: Parameters<'static>,
        state: State<'static>,
    ) -> Result<StateSummary<'static>, ContractError> {
        if !parameters.as_ref().is_empty() {
            return Err(ContractError::InvalidState);
        }
        let version = parse_directory(state.as_ref())?.map_or(0, |d| d.version);
        Ok(StateSummary::from(version.to_be_bytes().to_vec()))
    }

    /// Return the whole directory only when it is newer than the requester's
    /// summary; otherwise an empty delta ("converged").
    fn get_state_delta(
        parameters: Parameters<'static>,
        state: State<'static>,
        summary: StateSummary<'static>,
    ) -> Result<StateDelta<'static>, ContractError> {
        if !parameters.as_ref().is_empty() {
            return Err(ContractError::InvalidState);
        }
        let known = match summary.as_ref() {
            [] => 0u64,
            bytes if bytes.len() == 8 => {
                let mut buf = [0u8; 8];
                buf.copy_from_slice(bytes);
                u64::from_be_bytes(buf)
            }
            _ => return Err(ContractError::Deser("summary must be 8 bytes".into())),
        };
        let Some(directory) = parse_directory(state.as_ref())? else {
            return Ok(StateDelta::from(vec![]));
        };
        if directory.version > known {
            return Ok(StateDelta::from(encode_state(&directory)?));
        }
        Ok(StateDelta::from(vec![]))
    }
}
