//! Entei Freenet handle contract — one signed claim per handle.
//!
//! Design: `docs/FREENET_SOCIAL_TIMELINE.md` §10.13.
//!
//! ## Why a separate contract from the profile
//!
//! A profile is "one record per identity" (`parameters` = the identity id).
//! A handle is the opposite: **one owner per handle** — `parameters` is the
//! normalized handle slug itself (`yosiakefas`, no `@`, lowercase ASCII), so
//! the instance id is `base58(BLAKE3(code_hash ‖ parameters))` and the
//! parameter set IS the uniqueness key. Nobody can mint a second instance for
//! the same handle: the instance id is a pure function of the code and the
//! parameters.
//!
//! ## State
//!
//! One JSON object (or `null` / empty bytes before the first claim):
//!
//! ```json
//! {
//!   "handle": "yosiakefas",
//!   "owner": "<base58 identity id>",
//!   "pubkey": "<hex: VerifyingKeySet::to_bytes()>",
//!   "sig": "<hex: SignatureSet::to_bytes()>",
//!   "claimed_at": 1730000000000,
//!   "released": false
//! }
//! ```
//!
//! `owner` is `base58(key_set_id(b"entei identity v1", keys))` — the same
//! identity id the timeline puts in `EnteiPost::author` and the profile
//! contract uses as its parameters.
//!
//! ## Signing
//!
//! [`handle_signing_payload`] is the ONE canonicalization: this contract
//! verifies with it and `src-tauri` signs with it, so the two can never
//! disagree. The JS layer never builds a payload — it hands the handle to
//! `freenet_handle_claim` / `freenet_handle_release`, which return the finished
//! signed state.
//!
//! ```text
//! payload = u32be len(handle) || handle
//!         || u32be len(owner)  || owner
//!         || u64be claimed_at
//!         || u8 released (0 / 1)
//! ```
//!
//! One domain (`b"entei handle v1"`) is used for both a claim and a release;
//! the `released` byte is part of the signed payload, so a release signature
//! can never be replayed as a claim (or the reverse).
//!
//! ## Updates (first-come-first-served, release returns the handle to the pool)
//!
//! - **first claim** (no stored state): accepted if `released == false`
//! - **active claim exists** (`released == false`):
//!   - a different owner's claim is rejected — the handle is taken
//!   - the SAME owner may re-send the identical claim (no-op / idempotent); a
//!     re-claim with a new `claimed_at` is refused, so the timestamp never moves
//!     while the claim stands
//!   - a release (`released == true`) is accepted ONLY from the current owner
//! - **released state** (`released == true`):
//!   - a new claim (`released == false`) by ANY owner is accepted (first come)
//!   - any further release is rejected (there is no current owner to release)
//!
//! Every candidate — claim or release — must pass [`handle_is_valid`]: the
//! structural rules, `owner == base58(key_set_id(keys))`, and the signature
//! over the canonical payload. Because `owner` is bound to the key set, a
//! release can only be produced by the key that owns the handle.

use freenet_crypto::{key_set_id, AlgId, SignatureSet, VerifyingKeySet};
use freenet_stdlib::prelude::*;
use serde::{Deserialize, Serialize};

/// The signature algorithms this contract requires (v1: Ed25519 only).
pub const REQUIRED_ALGS: &[AlgId] = &[AlgId::ED25519];

/// Domain for the identity id (`key_set_id(this, keys)`), shared with the
/// timeline and profile contracts so one identity has one id everywhere.
pub const AUTHOR_DOMAIN: &[u8] = b"entei identity v1";

/// Domain for the handle signature (see [`handle_signing_payload`]).
pub const HANDLE_DOMAIN: &[u8] = b"entei handle v1";

/// Upper bound on a normalized handle (also the parameters length cap), in
/// UTF-8 bytes.
///
/// **24 bytes** — deliberately much tighter than the profile/timeline
/// contracts' 64-byte display-handle cap. This constant is not a display cap:
/// it is the instance key, so every byte here becomes a distinct handle that
/// can never be merged back, and a short slug keeps the uniqueness namespace
/// readable (`@yosia_kefasu`). Changing it changes the contract's code hash, so
/// every existing claim is reset (see `wasm/README.md`).
pub const MAX_HANDLE_BYTES: usize = 24;

/// Upper bound on the base58 owner id, in bytes (a 32-byte id is 43–44 chars).
pub const MAX_OWNER_BYTES: usize = 64;

/// Upper bound on the hex-encoded verifying-key set (`pubkey`), in bytes.
pub const MAX_PUBKEY_HEX_BYTES: usize = 128;

/// Upper bound on the hex-encoded signature set (`sig`), in bytes.
pub const MAX_SIG_HEX_BYTES: usize = 512;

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

/// One handle claim (or release), exactly as it travels over the wire.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct HandleState {
    /// Normalized handle slug (`yosiakefas`): `[a-z0-9_.]`, no leading or
    /// trailing `_`/`.`, at most [`MAX_HANDLE_BYTES`] bytes.
    pub handle: String,
    /// Base58 identity id of the owner (or of the releasing owner).
    pub owner: String,
    /// Hex of `VerifyingKeySet::to_bytes()` (canonical encoding).
    pub pubkey: String,
    /// Hex of `SignatureSet::to_bytes()` over [`handle_signing_payload`].
    pub sig: String,
    /// Unix epoch **milliseconds** (client clock, for display only).
    pub claimed_at: u64,
    /// `true` when the owner released the handle (nobody owns it any more).
    pub released: bool,
}

/// The handle contract. Stateless struct; all data lives in `State`.
pub struct EnteiHandleContract;

const BASE58_ALPHABET: &[u8; 58] =
    b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/// Base58 (Bitcoin alphabet) encode — the same alphabet the Freenet node uses.
/// Self-contained for the same reason as the profile contract: no new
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

/// Whether `handle` is a canonical slug: 1..=[`MAX_HANDLE_BYTES`] ASCII bytes
/// from `[a-z0-9_.]`, not starting or ending with `_` or `.`.
///
/// This is the SAME rule the web layer normalizes to
/// (`normalizeProfileUsername`), enforced here so two visually-equivalent
/// handles (`Yosiakefas`, `@yosiakefas`, `yosiakefas_`) can never become
/// separate instances that look like the same name.
pub fn handle_is_canonical(handle: &str) -> bool {
    if handle.is_empty() || handle.len() > MAX_HANDLE_BYTES {
        return false;
    }
    let bytes = handle.as_bytes();
    if bytes
        .iter()
        .any(|b| !matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'.'))
    {
        return false;
    }
    let first = bytes[0];
    let last = bytes[bytes.len() - 1];
    !matches!(first, b'_' | b'.') && !matches!(last, b'_' | b'.')
}

/// The canonical signing payload for a handle claim/release:
///
/// ```text
/// payload = u32be len(handle) || handle
///         || u32be len(owner)  || owner
///         || u64be claimed_at
///         || u8 released (0 / 1)
/// ```
///
/// `pubkey` is deliberately not in the payload: the contract recomputes the
/// owner id from the key set and compares it with `owner`, so swapping the key
/// set makes the state belong to a different identity.
pub fn handle_signing_payload(
    handle: &str,
    owner: &str,
    claimed_at: u64,
    released: bool,
) -> Vec<u8> {
    fn push(out: &mut Vec<u8>, bytes: &[u8]) {
        out.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
        out.extend_from_slice(bytes);
    }
    let mut out = Vec::with_capacity(4 * 2 + handle.len() + owner.len() + 8 + 1);
    push(&mut out, handle.as_bytes());
    push(&mut out, owner.as_bytes());
    out.extend_from_slice(&claimed_at.to_be_bytes());
    out.push(u8::from(released));
    out
}

/// The signing payload for a whole [`HandleState`].
pub fn handle_state_payload(state: &HandleState) -> Vec<u8> {
    handle_signing_payload(
        &state.handle,
        &state.owner,
        state.claimed_at,
        state.released,
    )
}

/// The identity id of a verifying-key set: `key_set_id(b"entei identity v1")`.
/// `None` only if the domain were invalid (it never is — it is a constant).
pub fn identity_id_for_keys(keys: &VerifyingKeySet) -> Option<[u8; 32]> {
    key_set_id(AUTHOR_DOMAIN, keys).ok()
}

/// The structural checks and the pubkey→owner binding, WITHOUT the signature:
/// the handle is canonical, `parameters == state.handle`, `pubkey` decodes
/// canonically, and its identity id (base58) equals `state.owner`.
///
/// Separate from [`handle_is_valid`] so a signer can refuse an out-of-bounds
/// or foreign record BEFORE spending a signature on it — the same caps, one
/// implementation, no second copy in `src-tauri`.
pub fn handle_fields_are_valid(state: &HandleState, parameters: &[u8]) -> bool {
    if !handle_is_canonical(&state.handle) {
        return false;
    }
    if state.handle.as_bytes() != parameters {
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

/// A state is well-formed and authentic iff [`handle_fields_are_valid`] holds
/// and the signature verifies: `sig` decodes as a canonical `SignatureSet` and
/// `verify_exact(REQUIRED_ALGS, HANDLE_DOMAIN, payload, sigs)` passes.
pub fn handle_is_valid(state: &HandleState, parameters: &[u8]) -> bool {
    if state.sig.is_empty() || !handle_fields_are_valid(state, parameters) {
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
        HANDLE_DOMAIN,
        &handle_state_payload(state),
        &sigs,
    )
    .is_ok()
}

/// Whether `candidate` may replace `current` (both already individually valid
/// by [`handle_is_valid`]).
///
/// The whole uniqueness rule in one pure function:
/// - no state yet → only a live claim (`released == false`) may start it
/// - an active claim → only the same owner may change it, and only to RELEASE
///   it; a re-claim by that owner is accepted only as the byte-identical
///   state (a no-op), so `claimed_at` never moves while the claim stands (a
///   claim is one event, and a moving timestamp would churn the state summary
///   on every re-submit)
/// - a released state → any live claim is accepted (first come); another
///   release is rejected because there is no current owner
pub fn handle_update_is_acceptable(
    current: Option<&HandleState>,
    candidate: &HandleState,
) -> bool {
    let Some(current) = current else {
        return !candidate.released;
    };
    if current.released {
        return !candidate.released;
    }
    if candidate.owner != current.owner {
        return false;
    }
    candidate.released || candidate == current
}

/// The contract instance id for a set of parameters (the handle bytes):
/// `base58(BLAKE3(code_hash ‖ parameters))`.
///
/// This is the exact derivation the Freenet node performs
/// (`ContractInstanceId::from_params_and_code`), reproduced here so a caller
/// that only holds the code hash (the app embeds the WASM and asks for its hash)
/// can compute the id without a node.
pub fn handle_instance_id(code_hash: &[u8], parameters: &[u8]) -> String {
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

/// Encode a handle as the stored wire form: `b"EB1"` + brotli(JSON).
///
/// Deterministic: same state ⇒ same bytes (fixed quality/window, single
/// thread, no timestamps). Fails closed if the JSON exceeds
/// [`MAX_DECOMPRESSED_BYTES`] or the compressed output exceeds
/// [`MAX_STATE_BYTES`].
pub fn encode_state(state: &HandleState) -> Result<Vec<u8>, ContractError> {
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

/// Decode handle state bytes (`b"EB1"` + brotli JSON, or legacy raw JSON).
/// Empty bytes and `null` both mean "this handle has not been claimed yet",
/// which is a valid (empty) state.
pub fn parse_handle(bytes: &[u8]) -> Result<Option<HandleState>, ContractError> {
    if bytes.is_empty() {
        return Ok(None);
    }
    let json = state_json(bytes)?;
    let parsed: Option<HandleState> =
        serde_json::from_slice(&json).map_err(|e| ContractError::Deser(e.to_string()))?;
    Ok(parsed)
}

/// Decode an incoming update payload: a single state object (the normal delta)
/// or an array of them, plain JSON or `EB1` brotli JSON. `None` for an empty
/// payload.
#[cfg(feature = "freenet-main-contract")]
fn parse_candidates(bytes: &[u8]) -> Result<Vec<HandleState>, ContractError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let json = state_json(bytes)?;
    if let Ok(list) = serde_json::from_slice::<Vec<HandleState>>(&json) {
        return Ok(list);
    }
    let single: Option<HandleState> =
        serde_json::from_slice(&json).map_err(|e| ContractError::Deser(e.to_string()))?;
    Ok(single.into_iter().collect())
}

/// The payload bytes carried by one `UpdateData`, ignoring the variants that
/// cannot carry a handle state (this contract has no related contracts).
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
impl ContractInterface for EnteiHandleContract {
    fn validate_state(
        parameters: Parameters<'static>,
        state: State<'static>,
        _related: RelatedContracts<'static>,
    ) -> Result<ValidateResult, ContractError> {
        let parameters = parameters.as_ref();
        let Ok(handle) = std::str::from_utf8(parameters) else {
            return Ok(ValidateResult::Invalid);
        };
        if !handle_is_canonical(handle) {
            return Ok(ValidateResult::Invalid);
        }
        if state.as_ref().len() > MAX_STATE_BYTES {
            return Ok(ValidateResult::Invalid);
        }
        let handle_state = parse_handle(state.as_ref())?;
        Ok(match handle_state {
            None => ValidateResult::Valid,
            Some(state) if handle_is_valid(&state, parameters) => ValidateResult::Valid,
            Some(_) => ValidateResult::Invalid,
        })
    }

    fn update_state(
        parameters: Parameters<'static>,
        state: State<'static>,
        data: Vec<UpdateData<'static>>,
    ) -> Result<UpdateModification<'static>, ContractError> {
        let parameters = parameters.as_ref();
        let Ok(handle) = std::str::from_utf8(parameters) else {
            return Err(ContractError::InvalidState);
        };
        if !handle_is_canonical(handle) {
            return Err(ContractError::InvalidState);
        }
        if state.as_ref().len() > MAX_STATE_BYTES {
            return Err(ContractError::InvalidState);
        }
        let current = parse_handle(state.as_ref())?;
        if let Some(current) = current.as_ref() {
            if !handle_is_valid(current, parameters) {
                return Err(ContractError::InvalidState);
            }
        }

        let mut next = current.clone();
        for update in data {
            for bytes in update_payloads(update) {
                for candidate in parse_candidates(&bytes)? {
                    if !handle_is_valid(&candidate, parameters) {
                        return Err(ContractError::InvalidDelta);
                    }
                    if !handle_update_is_acceptable(next.as_ref(), &candidate) {
                        return Err(ContractError::InvalidDelta);
                    }
                    next = Some(candidate);
                }
            }
        }

        // An update that changed nothing (no data, only empty payloads, or a
        // re-claim identical to the stored state) is a NO-OP: an already-
        // canonical EB1 state keeps its stored bytes, while a legacy raw JSON
        // state is canonicalised to EB1 so every replica converges on the same
        // bytes.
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

    /// Summary = BLAKE3 of the stored state bytes (empty when unclaimed). The
    /// node compares summaries for delta negotiation; a 32-byte digest is
    /// small enough for that and changes on every claim/release.
    fn summarize_state(
        _parameters: Parameters<'static>,
        state: State<'static>,
    ) -> Result<StateSummary<'static>, ContractError> {
        if parse_handle(state.as_ref())?.is_none() {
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
        let Some(handle_state) = parse_handle(state.as_ref())? else {
            return Ok(StateDelta::from(vec![]));
        };
        // An empty summary is "this peer knows nothing", which never equals the
        // digest, so a fresh peer always receives the whole state.
        let known = blake3::hash(state.as_ref()).as_bytes().to_vec();
        if known.as_slice() != summary.as_ref() {
            return Ok(StateDelta::from(encode_state(&handle_state)?));
        }
        Ok(StateDelta::from(vec![]))
    }
}
