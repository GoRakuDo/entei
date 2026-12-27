//! Entei Freenet identity backup contract — one encrypted identity blob per
//! Discord user id.
//!
//! ## Why a separate contract
//!
//! A profile is "one record per identity" (`parameters` = the identity id) and a
//! handle is "one owner per handle" (`parameters` = the handle slug). An identity
//! backup is keyed by the **Discord user id** instead: the reader signs in with
//! Discord on a new device and asks for the encrypted identity file that was
//! stored under that Discord id. So `parameters` is the normalized Discord user
//! id (ASCII digits only, no leading zero), the instance id is
//! `base58(BLAKE3(code_hash ‖ parameters))` and the parameter set IS the lookup
//! key: one Discord account has exactly one backup instance.
//!
//! ## State
//!
//! One JSON object (or `null` / empty bytes before the first publish):
//!
//! ```json
//! {
//!   "owner": "<base58 identity id>",
//!   "pubkey": "<hex: VerifyingKeySet::to_bytes()>",
//!   "sig": "<hex: SignatureSet::to_bytes()>",
//!   "blob": "<base64 of the encrypted identity.json bytes>",
//!   "version": 1,
//!   "updated_at": 1730000000000
//! }
//! ```
//!
//! `blob` is the existing on-disk `identity.json` (Argon2id + XChaCha20-Poly1305)
//! encoded as standard base64. The contract never sees the password or the seed:
//! the blob is opaque ciphertext that only the owner's password can open.
//!
//! `owner` is `base58(key_set_id(b"entei identity v1", keys))` — the same identity
//! id the timeline puts in `EnteiPost::author`, the profile contract uses as its
//! parameters, and the handle contract stores as `owner`.
//!
//! ## Signing
//!
//! [`identity_backup_signing_payload`] is the ONE canonicalization: this contract
//! verifies with it and `src-tauri` signs with it, so the two can never disagree.
//! The JS layer never builds a payload — it hands the blob to
//! `freenet_identity_backup_sign`, which returns the finished signed state.
//!
//! ```text
//! payload = u32be len(owner) || owner
//!         || u32be len(blob)  || blob
//!         || u64be version
//!         || u64be updated_at
//! ```
//!
//! One domain (`b"entei identity backup v1"`).
//!
//! ## Updates (first-come-first-served, owner-only overwrite)
//!
//! - **first publish** (no stored state): any valid signed state is accepted —
//!   the first identity to back up under a Discord id claims it.
//! - **existing backup**:
//!   - a candidate with a DIFFERENT `owner` is rejected (the Discord id is bound
//!     to the identity that backed up first);
//!   - the SAME owner may replace it only with a strictly higher `version` (an
//!     equal version is accepted only when the whole state is byte-identical, a
//!     no-op); this prevents a replay from rolling the backup back.
//!
//! Every candidate must pass [`identity_backup_is_valid`]: the structural rules,
//! `owner == base58(key_set_id(keys))`, and the signature over the canonical
//! payload.

use freenet_crypto::{key_set_id, AlgId, SignatureSet, VerifyingKeySet};
use freenet_stdlib::prelude::*;
use serde::{Deserialize, Serialize};

/// The signature algorithms this contract requires (v1: Ed25519 only).
pub const REQUIRED_ALGS: &[AlgId] = &[AlgId::ED25519];

/// Domain for the identity id (`key_set_id(this, keys)`), shared with the
/// timeline, profile and handle contracts so one identity has one id everywhere.
pub const AUTHOR_DOMAIN: &[u8] = b"entei identity v1";

/// Domain for the identity backup signature (see
/// [`identity_backup_signing_payload`]).
pub const IDENTITY_BACKUP_DOMAIN: &[u8] = b"entei identity backup v1";

/// Upper bound on a normalized Discord user id (also the parameters length cap),
/// in UTF-8 bytes. Discord snowflakes are 17–20 digits today; 32 leaves room.
pub const MAX_DISCORD_ID_BYTES: usize = 32;

/// Upper bound on the base58 owner id, in bytes (a 32-byte id is 43–44 chars).
pub const MAX_OWNER_BYTES: usize = 64;

/// Upper bound on the hex-encoded verifying-key set (`pubkey`), in bytes.
pub const MAX_PUBKEY_HEX_BYTES: usize = 128;

/// Upper bound on the hex-encoded signature set (`sig`), in bytes.
pub const MAX_SIG_HEX_BYTES: usize = 512;

/// Upper bound on the base64 TEXT of the encrypted identity blob, in bytes.
///
/// The real `identity.json` is a few hundred bytes (header + 96 hex ciphertext
/// chars), so 8 KiB is generous while bounding a hostile peer's allocation.
pub const MAX_BLOB_B64_BYTES: usize = 8 * 1024;

/// Magic prefix of the compressed stored state: `b"EB1"` + brotli(JSON).
/// Shared format with the timeline/profile contracts.
pub const COMPRESSED_MAGIC: &[u8; 3] = b"EB1";

/// Brotli quality used by [`encode_state`] (fixed for deterministic bytes).
pub const COMPRESSION_QUALITY: u32 = 5;

/// Brotli lgwin used by [`encode_state`] (fixed for deterministic bytes).
pub const COMPRESSION_LGWIN: u32 = 22;

/// Upper bound on the STORED (compressed) state, in bytes: 50 MiB. Fail-closed
/// guard on raw stored bytes before parse and on encoded update output.
pub const MAX_STATE_BYTES: usize = 50 * 1024 * 1024;

/// Upper bound on the DECOMPRESSED JSON, in bytes: 128 MiB (bomb guard only;
/// keeps the worst case under the wasmtime 256 MiB memory ceiling).
pub const MAX_DECOMPRESSED_BYTES: usize = 128 * 1024 * 1024;

/// One identity backup, exactly as it travels over the wire.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct IdentityBackupState {
    /// Base58 identity id of the owner.
    pub owner: String,
    /// Hex of `VerifyingKeySet::to_bytes()` (canonical encoding).
    pub pubkey: String,
    /// Hex of `SignatureSet::to_bytes()` over [`identity_backup_signing_payload`].
    pub sig: String,
    /// Base64 (standard alphabet) of the encrypted `identity.json` bytes.
    pub blob: String,
    /// Monotonic revision: a replacement must STRICTLY increase this.
    pub version: u64,
    /// Unix epoch **milliseconds** (client clock, for display only).
    pub updated_at: u64,
}

/// The identity backup contract. Stateless struct; all data lives in `State`.
pub struct EnteiIdentityBackupContract;

const BASE58_ALPHABET: &[u8; 58] =
    b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/// Base58 (Bitcoin alphabet) encode — the same alphabet the Freenet node uses.
/// Self-contained for the same reason as the other Entei contracts: no new
/// dependency in the contract graph.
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

const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Strict base64 (standard alphabet) decode; `None` on any invalid input.
///
/// Deliberately strict: padding must be correct, no whitespace or URL-safe
/// alphabet, and the trailing bits of a padded group must be zero. Leniency here
/// would let two different strings decode to the same blob, which the signed
/// payload treats as two different backups.
pub fn base64_decode(text: &str) -> Option<Vec<u8>> {
    let bytes = text.as_bytes();
    if bytes.len() % 4 != 0 {
        return None;
    }
    let padding = bytes.iter().rev().take_while(|&&b| b == b'=').count();
    if padding > 2 {
        return None;
    }
    let body = &bytes[..bytes.len() - padding];
    let mut out = Vec::with_capacity(body.len() / 4 * 3 + 3);
    let mut acc: u32 = 0;
    let mut bits = 0u32;
    for &byte in body {
        let value = BASE64_ALPHABET.iter().position(|&c| c == byte)? as u32;
        acc = (acc << 6) | value;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    let expected_remainder = (body.len() * 6) % 8;
    if bits != expected_remainder as u32 || acc != 0 {
        return None;
    }
    Some(out)
}

/// Whether `id` is a canonical Discord user id: 1..=[`MAX_DISCORD_ID_BYTES`]
/// ASCII digits with no leading zero.
///
/// The web layer normalizes (trim + strip non-digits) before calling; this rule
/// is enforced here so two visually-equivalent ids (` 8035…`, `08035…`) can
/// never become separate instances that look like the same account.
pub fn discord_id_is_canonical(id: &str) -> bool {
    if id.is_empty() || id.len() > MAX_DISCORD_ID_BYTES {
        return false;
    }
    let bytes = id.as_bytes();
    if bytes.iter().any(|b| !b.is_ascii_digit()) {
        return false;
    }
    bytes[0] != b'0'
}

/// The canonical signing payload for an identity backup:
///
/// ```text
/// payload = u32be len(owner) || owner
///         || u32be len(blob)  || blob
///         || u64be version
///         || u64be updated_at
/// ```
///
/// `pubkey` is deliberately not in the payload: the contract recomputes the
/// owner id from the key set and compares it with `owner`, so swapping the key
/// set makes the state belong to a different identity.
pub fn identity_backup_signing_payload(
    owner: &str,
    blob: &str,
    version: u64,
    updated_at: u64,
) -> Vec<u8> {
    fn push(out: &mut Vec<u8>, bytes: &[u8]) {
        out.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
        out.extend_from_slice(bytes);
    }
    let mut out = Vec::with_capacity(4 * 2 + owner.len() + blob.len() + 16);
    push(&mut out, owner.as_bytes());
    push(&mut out, blob.as_bytes());
    out.extend_from_slice(&version.to_be_bytes());
    out.extend_from_slice(&updated_at.to_be_bytes());
    out
}

/// The signing payload for a whole [`IdentityBackupState`].
pub fn identity_backup_state_payload(state: &IdentityBackupState) -> Vec<u8> {
    identity_backup_signing_payload(&state.owner, &state.blob, state.version, state.updated_at)
}

/// The identity id of a verifying-key set: `key_set_id(b"entei identity v1")`.
/// `None` only if the domain were invalid (it never is — it is a constant).
pub fn identity_id_for_keys(keys: &VerifyingKeySet) -> Option<[u8; 32]> {
    key_set_id(AUTHOR_DOMAIN, keys).ok()
}

/// The structural checks and the pubkey→owner binding, WITHOUT the signature:
/// the parameters are a canonical Discord id, the blob is bounded non-empty
/// base64, `version >= 1`, `pubkey` decodes canonically, and its identity id
/// (base58) equals `state.owner`.
///
/// Separate from [`identity_backup_is_valid`] so a signer can refuse an
/// out-of-bounds or foreign record BEFORE spending a signature on it — the same
/// caps, one implementation, no second copy in `src-tauri`.
pub fn identity_backup_fields_are_valid(state: &IdentityBackupState, parameters: &[u8]) -> bool {
    let Ok(discord_id) = std::str::from_utf8(parameters) else {
        return false;
    };
    if !discord_id_is_canonical(discord_id) {
        return false;
    }
    if state.version == 0 {
        return false;
    }
    if state.owner.is_empty() || state.owner.len() > MAX_OWNER_BYTES {
        return false;
    }
    if state.pubkey.is_empty() || state.pubkey.len() > MAX_PUBKEY_HEX_BYTES {
        return false;
    }
    if state.sig.len() > MAX_SIG_HEX_BYTES {
        return false;
    }
    if state.blob.is_empty() || state.blob.len() > MAX_BLOB_B64_BYTES {
        return false;
    }
    let Some(blob_bytes) = base64_decode(&state.blob) else {
        return false;
    };
    if blob_bytes.is_empty() {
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
    match identity_id_for_keys(&keys) {
        Some(id) => base58_encode(&id) == state.owner,
        None => false,
    }
}

/// A state is well-formed and authentic iff [`identity_backup_fields_are_valid`]
/// holds and the signature verifies: `sig` decodes as a canonical
/// `SignatureSet` and `verify_exact(REQUIRED_ALGS, IDENTITY_BACKUP_DOMAIN,
/// payload, sigs)` passes.
pub fn identity_backup_is_valid(state: &IdentityBackupState, parameters: &[u8]) -> bool {
    if state.sig.is_empty() || !identity_backup_fields_are_valid(state, parameters) {
        return false;
    }
    let (Some(pubkey_bytes), Some(sig_bytes)) =
        (hex_decode(&state.pubkey), hex_decode(&state.sig))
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
        IDENTITY_BACKUP_DOMAIN,
        &identity_backup_state_payload(state),
        &sigs,
    )
    .is_ok()
}

/// Whether `candidate` may replace `current` (both already individually valid
/// by [`identity_backup_is_valid`]).
///
/// The whole rule in one pure function:
/// - no state yet → any valid state starts it (first come)
/// - an existing backup → only the SAME owner may change it, and only to a
///   STRICTLY newer `version`; the byte-identical state is accepted as a no-op
///   so a retry does not fail, while an equal version with different content is
///   refused (a forked record with the same number must not race the real one)
/// - a different owner is rejected — the Discord id is bound to the identity
///   that backed up first
pub fn identity_backup_update_is_acceptable(
    current: Option<&IdentityBackupState>,
    candidate: &IdentityBackupState,
) -> bool {
    let Some(current) = current else {
        return true;
    };
    if candidate.owner != current.owner {
        return false;
    }
    candidate == current || candidate.version > current.version
}

/// The contract instance id for a set of parameters (the Discord user id bytes):
/// `base58(BLAKE3(code_hash ‖ parameters))`.
///
/// This is the exact derivation the Freenet node performs
/// (`ContractInstanceId::from_params_and_code`), reproduced here so a caller
/// that only holds the code hash (the app embeds the WASM and asks for its hash)
/// can compute the id without a node.
pub fn identity_backup_instance_id(code_hash: &[u8], parameters: &[u8]) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(code_hash);
    hasher.update(parameters);
    base58_encode(hasher.finalize().as_bytes())
}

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

/// Encode an identity backup as the stored wire form: `b"EB1"` + brotli(JSON).
///
/// Deterministic: same state ⇒ same bytes (fixed quality/window, single
/// thread, no timestamps). Fails closed if the JSON exceeds
/// [`MAX_DECOMPRESSED_BYTES`] or the compressed output exceeds
/// [`MAX_STATE_BYTES`].
pub fn encode_state(state: &IdentityBackupState) -> Result<Vec<u8>, ContractError> {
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

/// Decode identity backup state bytes (`b"EB1"` + brotli JSON, or legacy raw
/// JSON). Empty bytes and `null` both mean "no backup has been published yet",
/// which is a valid (empty) state.
pub fn parse_identity_backup(bytes: &[u8]) -> Result<Option<IdentityBackupState>, ContractError> {
    if bytes.is_empty() {
        return Ok(None);
    }
    let json = state_json(bytes)?;
    let parsed: Option<IdentityBackupState> =
        serde_json::from_slice(&json).map_err(|e| ContractError::Deser(e.to_string()))?;
    Ok(parsed)
}

/// Decode an incoming update payload: a single state object (the normal delta)
/// or an array of them, plain JSON or `EB1` brotli JSON. `None` for an empty
/// payload.
#[cfg(feature = "freenet-main-contract")]
fn parse_candidates(bytes: &[u8]) -> Result<Vec<IdentityBackupState>, ContractError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let json = state_json(bytes)?;
    if let Ok(list) = serde_json::from_slice::<Vec<IdentityBackupState>>(&json) {
        return Ok(list);
    }
    let single: Option<IdentityBackupState> =
        serde_json::from_slice(&json).map_err(|e| ContractError::Deser(e.to_string()))?;
    Ok(single.into_iter().collect())
}

/// The payload bytes carried by one `UpdateData`, ignoring the variants that
/// cannot carry a backup state (this contract has no related contracts).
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

// The `#[contract]` macro exports four `#[no_mangle]` symbols with FIXED names.
// Every contract crate exports the same four, so the app links this crate with
// `default-features = false` — it wants the types and helpers, not the WASM
// ABI. Only the WASM build (default features) carries the ABI.
#[cfg(feature = "freenet-main-contract")]
#[contract]
impl ContractInterface for EnteiIdentityBackupContract {
    fn validate_state(
        parameters: Parameters<'static>,
        state: State<'static>,
        _related: RelatedContracts<'static>,
    ) -> Result<ValidateResult, ContractError> {
        let parameters = parameters.as_ref();
        let Ok(discord_id) = std::str::from_utf8(parameters) else {
            return Ok(ValidateResult::Invalid);
        };
        if !discord_id_is_canonical(discord_id) {
            return Ok(ValidateResult::Invalid);
        }
        if state.as_ref().len() > MAX_STATE_BYTES {
            return Ok(ValidateResult::Invalid);
        }
        let backup = parse_identity_backup(state.as_ref())?;
        Ok(match backup {
            None => ValidateResult::Valid,
            Some(state) if identity_backup_is_valid(&state, parameters) => ValidateResult::Valid,
            Some(_) => ValidateResult::Invalid,
        })
    }

    fn update_state(
        parameters: Parameters<'static>,
        state: State<'static>,
        data: Vec<UpdateData<'static>>,
    ) -> Result<UpdateModification<'static>, ContractError> {
        let parameters = parameters.as_ref();
        let Ok(discord_id) = std::str::from_utf8(parameters) else {
            return Err(ContractError::InvalidState);
        };
        if !discord_id_is_canonical(discord_id) {
            return Err(ContractError::InvalidState);
        }
        if state.as_ref().len() > MAX_STATE_BYTES {
            return Err(ContractError::InvalidState);
        }
        let current = parse_identity_backup(state.as_ref())?;
        if let Some(current) = current.as_ref() {
            if !identity_backup_is_valid(current, parameters) {
                return Err(ContractError::InvalidState);
            }
        }

        let mut next = current.clone();
        for update in data {
            for bytes in update_payloads(update) {
                for candidate in parse_candidates(&bytes)? {
                    if !identity_backup_is_valid(&candidate, parameters) {
                        return Err(ContractError::InvalidDelta);
                    }
                    if !identity_backup_update_is_acceptable(next.as_ref(), &candidate) {
                        return Err(ContractError::InvalidDelta);
                    }
                    next = Some(candidate);
                }
            }
        }

        // An update that changed nothing (no data, only empty payloads, or an
        // identical resend) is a NO-OP: an already-canonical EB1 state keeps its
        // stored bytes, while a legacy raw JSON state is canonicalised to EB1
        // so every replica converges on the same bytes.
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

    /// Summary = BLAKE3 of the stored state bytes (empty when no backup exists).
    /// The node compares summaries for delta negotiation; a 32-byte digest is
    /// small enough for that and changes on every publish.
    fn summarize_state(
        _parameters: Parameters<'static>,
        state: State<'static>,
    ) -> Result<StateSummary<'static>, ContractError> {
        if parse_identity_backup(state.as_ref())?.is_none() {
            return Ok(StateSummary::from(Vec::new()));
        }
        Ok(StateSummary::from(
            blake3::hash(state.as_ref()).as_bytes().to_vec(),
        ))
    }

    /// Return the whole state only when the requester's summary does not match
    /// it; otherwise an empty delta, which the network reads as "converged".
    fn get_state_delta(
        _parameters: Parameters<'static>,
        state: State<'static>,
        summary: StateSummary<'static>,
    ) -> Result<StateDelta<'static>, ContractError> {
        let Some(backup) = parse_identity_backup(state.as_ref())? else {
            return Ok(StateDelta::from(vec![]));
        };
        let known = blake3::hash(state.as_ref()).as_bytes().to_vec();
        if known.as_slice() != summary.as_ref() {
            return Ok(StateDelta::from(encode_state(&backup)?));
        }
        Ok(StateDelta::from(vec![]))
    }
}
