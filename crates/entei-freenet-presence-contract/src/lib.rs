//! Entei Freenet presence contract — one last-write-wins presence record per
//! identity.
//!
//! Design: `docs/FREENET_ACTIVITY_AND_DECAY.md` §2 and §6.
//!
//! ## One instance per identity
//!
//! The presence contract is a small dedicated contract (the directory points at
//! its code hash via `presence.code`). Each author gets their OWN instance:
//! `parameters` is the author's raw 32-byte identity id
//! (`key_set_id(b"entei identity v1", keys)`), so
//! `instance id = base58(BLAKE3(code_hash ‖ parameters))`. "Who may write here"
//! is answered by the parameters, never by a stored field on trust.
//!
//! Presence is deliberately NOT mixed into the timeline contract: timeline
//! records accumulate and share a 200-record window, while presence is one
//! record per author that is replaced as `version` grows.
//!
//! ## State
//!
//! One JSON object (or `null` / empty bytes before the first declaration):
//!
//! ```json
//! {
//!   "schema_version": 1,
//!   "author": "<base58 identity id>",
//!   "version": 1,
//!   "at": 0,
//!   "pubkey": "<hex: VerifyingKeySet::to_bytes()>",
//!   "sig": "<hex: SignatureSet::to_bytes()>"
//! }
//! ```
//!
//! - `author` MUST equal `base58(parameters)` — the same id is echoed in the
//!   state for readers.
//! - `at` is the client-clock Unix epoch the author was active at (validity —
//!   e.g. clamping future timestamps — is the READER's job; this contract only
//!   pins the type as `u64` and includes it in the signature).
//! - `pubkey` is public only; this contract never stores a secret key.
//!
//! ## Signing
//!
//! [`presence_signing_payload`] is the ONE canonicalization: this contract
//! verifies with it and `src-tauri` will sign with it, so the two can never
//! disagree. Domain: `b"entei presence v1"`.
//!
//! ## Updates
//!
//! Same identity, strictly increasing `version` (last-write-wins). Equal and
//! lower versions are refused so a replay cannot roll presence back to an older
//! `at`. An update carrying nothing is a no-op that returns the stored bytes
//! untouched.

use freenet_crypto::{key_set_id, AlgId, SignatureSet, VerifyingKeySet};
use freenet_stdlib::prelude::*;
use serde::{Deserialize, Serialize};

/// The signature algorithms this contract requires (v1: Ed25519 only).
pub const REQUIRED_ALGS: &[AlgId] = &[AlgId::ED25519];

/// Domain for the author id (`key_set_id(this, keys)`), shared with every other
/// Entei contract so one identity has one id everywhere.
pub const AUTHOR_DOMAIN: &[u8] = b"entei identity v1";

/// Domain for the presence signature (see [`presence_signing_payload`]).
pub const PRESENCE_DOMAIN: &[u8] = b"entei presence v1";

/// The only `schema_version` this contract accepts.
pub const SCHEMA_VERSION: u32 = 1;

/// Length of the contract parameters: the raw 32-byte identity id.
pub const PARAMETERS_LEN: usize = 32;

/// Upper bound on the serialized state, in bytes (fail-closed).
pub const MAX_STATE_BYTES: usize = 4 * 1024;

/// Upper bound on `author`, in UTF-8 bytes.
pub const MAX_AUTHOR_BYTES: usize = 128;

/// Upper bound on the hex-encoded verifying-key set (`pubkey`), in bytes.
pub const MAX_PUBKEY_HEX_BYTES: usize = 128;

/// Upper bound on the hex-encoded signature set (`sig`), in bytes.
pub const MAX_SIG_HEX_BYTES: usize = 512;

/// One identity's presence record, exactly as it travels over the wire.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct PresenceState {
    /// Always [`SCHEMA_VERSION`].
    pub schema_version: u32,
    /// Base58 identity id — MUST equal `base58(parameters)`.
    pub author: String,
    /// Monotonic revision: an update is accepted only if this STRICTLY increases.
    pub version: u64,
    /// Client-clock Unix epoch timestamp of the last activity (u64; readers
    /// clamp future values to `now + skew` and ignore stale ones).
    pub at: u64,
    /// Hex of `VerifyingKeySet::to_bytes()` (canonical encoding).
    pub pubkey: String,
    /// Hex of `SignatureSet::to_bytes()` over [`presence_signing_payload`].
    pub sig: String,
}

/// The presence contract. Stateless struct; all data lives in `State`.
pub struct EnteiPresenceContract;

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

/// The canonical signing payload for a presence record:
///
/// ```text
/// payload = u32be len(author) || author
///         || u64be version
///         || u64be at
/// ```
///
/// `pubkey` is deliberately not in the payload: the contract recomputes the
/// identity id from the key set and compares it with `parameters`, so swapping
/// the key set makes the state belong to a different instance.
pub fn presence_signing_payload(author: &str, version: u64, at: u64) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + author.len() + 16);
    out.extend_from_slice(&(author.len() as u32).to_be_bytes());
    out.extend_from_slice(author.as_bytes());
    out.extend_from_slice(&version.to_be_bytes());
    out.extend_from_slice(&at.to_be_bytes());
    out
}

/// The signing payload for a whole [`PresenceState`].
pub fn presence_state_payload(state: &PresenceState) -> Vec<u8> {
    presence_signing_payload(&state.author, state.version, state.at)
}

/// The identity id of a verifying-key set: `key_set_id(b"entei identity v1")`.
pub fn identity_id_for_keys(keys: &VerifyingKeySet) -> Option<[u8; 32]> {
    key_set_id(AUTHOR_DOMAIN, keys).ok()
}

/// The structural checks and the owner binding, WITHOUT the signature:
/// schema version, caps, `author == base58(parameters)`, `pubkey` decodes
/// canonically and its identity id equals `parameters`.
///
/// Separate from [`presence_is_valid`] so a signer can refuse an over-cap or
/// foreign record BEFORE spending a signature on it.
pub fn presence_fields_are_valid(state: &PresenceState, parameters: &[u8]) -> bool {
    if state.schema_version != SCHEMA_VERSION {
        return false;
    }
    if parameters.len() != PARAMETERS_LEN {
        return false;
    }
    if state.version == 0 {
        return false;
    }
    if state.author.len() > MAX_AUTHOR_BYTES || state.author != base58_encode(parameters) {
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
        Some(id) => id.as_slice() == parameters,
        None => false,
    }
}

/// A state is well-formed and authentic iff [`presence_fields_are_valid`] holds
/// and the signature verifies: `sig` decodes as a canonical `SignatureSet` and
/// `verify_exact(REQUIRED_ALGS, PRESENCE_DOMAIN, payload, sigs)` passes.
pub fn presence_is_valid(state: &PresenceState, parameters: &[u8]) -> bool {
    if state.sig.is_empty() || !presence_fields_are_valid(state, parameters) {
        return false;
    }
    // Byte cap on the canonical encoding — the same single rule as
    // `MAX_STATE_BYTES` checked on raw state bytes in `validate_state`.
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
        PRESENCE_DOMAIN,
        &presence_state_payload(state),
        &sigs,
    )
    .is_ok()
}

/// The contract instance id for a set of parameters:
/// `base58(BLAKE3(code_hash ‖ parameters))` — the exact derivation the Freenet
/// node performs (`ContractKey::from_params_and_code`). Presence parameters are
/// always the author's raw 32-byte identity id.
pub fn presence_instance_id(code_hash: &[u8], parameters: &[u8]) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(code_hash);
    hasher.update(parameters);
    base58_encode(hasher.finalize().as_bytes())
}

/// Decode presence state bytes. Empty bytes and `null` both mean "this
/// instance has not been published to yet", which is a valid (empty) state.
pub fn parse_presence(bytes: &[u8]) -> Result<Option<PresenceState>, ContractError> {
    if bytes.is_empty() {
        return Ok(None);
    }
    let parsed: Option<PresenceState> =
        serde_json::from_slice(bytes).map_err(|e| ContractError::Deser(e.to_string()))?;
    Ok(parsed)
}

/// Decode an incoming update payload: a single presence object (the normal
/// delta) or an array of them. `None` for an empty payload.
#[cfg(feature = "freenet-main-contract")]
fn parse_candidates(bytes: &[u8]) -> Result<Vec<PresenceState>, ContractError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    if let Ok(list) = serde_json::from_slice::<Vec<PresenceState>>(bytes) {
        return Ok(list);
    }
    let single: Option<PresenceState> =
        serde_json::from_slice(bytes).map_err(|e| ContractError::Deser(e.to_string()))?;
    Ok(single.into_iter().collect())
}

#[cfg(feature = "freenet-main-contract")]
fn encode(state: &PresenceState) -> Result<Vec<u8>, ContractError> {
    serde_json::to_vec(state).map_err(|e| ContractError::Deser(e.to_string()))
}

/// The payload bytes carried by one `UpdateData`, ignoring the variants that
/// cannot carry a presence state (this contract has no related contracts).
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
impl ContractInterface for EnteiPresenceContract {
    fn validate_state(
        parameters: Parameters<'static>,
        state: State<'static>,
        _related: RelatedContracts<'static>,
    ) -> Result<ValidateResult, ContractError> {
        let parameters = parameters.as_ref();
        if parameters.len() != PARAMETERS_LEN {
            return Ok(ValidateResult::Invalid);
        }
        if state.as_ref().len() > MAX_STATE_BYTES {
            return Ok(ValidateResult::Invalid);
        }
        let presence = parse_presence(state.as_ref())?;
        Ok(match presence {
            None => ValidateResult::Valid,
            Some(presence) if presence_is_valid(&presence, parameters) => ValidateResult::Valid,
            Some(_) => ValidateResult::Invalid,
        })
    }

    fn update_state(
        parameters: Parameters<'static>,
        state: State<'static>,
        data: Vec<UpdateData<'static>>,
    ) -> Result<UpdateModification<'static>, ContractError> {
        let parameters = parameters.as_ref();
        if parameters.len() != PARAMETERS_LEN {
            return Err(ContractError::InvalidState);
        }
        if state.as_ref().len() > MAX_STATE_BYTES {
            return Err(ContractError::InvalidState);
        }
        let current = parse_presence(state.as_ref())?;
        if let Some(current) = current.as_ref() {
            if !presence_is_valid(current, parameters) {
                return Err(ContractError::InvalidState);
            }
        }

        let mut next = current.clone();
        for update in data {
            for bytes in update_payloads(update) {
                // Fail-closed BEFORE serde: never parse an oversized payload.
                if bytes.len() > MAX_STATE_BYTES {
                    return Err(ContractError::InvalidDelta);
                }
                for candidate in parse_candidates(&bytes)? {
                    if !presence_is_valid(&candidate, parameters) {
                        return Err(ContractError::InvalidDelta);
                    }
                    // One author, last-write-wins with a STRICT increase. Equal
                    // and lower versions are refused so a replay cannot roll
                    // presence back to an older `at`.
                    match next.as_ref() {
                        Some(best) if candidate.version <= best.version => {
                            return Err(ContractError::InvalidDelta)
                        }
                        _ => next = Some(candidate),
                    }
                }
            }
        }

        // An update that changed nothing (no data, or only empty payloads) is
        // a NO-OP: the stored bytes are handed back rather than re-encoded.
        let unchanged = |state: &State<'static>| {
            Ok(UpdateModification::valid(State::from(
                state.as_ref().to_vec(),
            )))
        };
        let Some(next) = next else {
            return unchanged(&state);
        };
        if current.as_ref() == Some(&next) {
            return unchanged(&state);
        }
        Ok(UpdateModification::valid(State::from(encode(&next)?)))
    }

    /// Summary = the current `version` only, as 8 big-endian bytes (all zero
    /// when the instance has never been published to).
    fn summarize_state(
        _parameters: Parameters<'static>,
        state: State<'static>,
    ) -> Result<StateSummary<'static>, ContractError> {
        let version = parse_presence(state.as_ref())?.map_or(0, |p| p.version);
        Ok(StateSummary::from(version.to_be_bytes().to_vec()))
    }

    /// Return the whole presence record only when it is newer than the
    /// requester's summary; otherwise an empty delta ("converged").
    fn get_state_delta(
        _parameters: Parameters<'static>,
        state: State<'static>,
        summary: StateSummary<'static>,
    ) -> Result<StateDelta<'static>, ContractError> {
        let known = match summary.as_ref() {
            [] => 0u64,
            bytes if bytes.len() == 8 => {
                let mut buf = [0u8; 8];
                buf.copy_from_slice(bytes);
                u64::from_be_bytes(buf)
            }
            _ => return Err(ContractError::Deser("summary must be 8 bytes".into())),
        };
        let Some(presence) = parse_presence(state.as_ref())? else {
            return Ok(StateDelta::from(vec![]));
        };
        if presence.version > known {
            return Ok(StateDelta::from(encode(&presence)?));
        }
        Ok(StateDelta::from(vec![]))
    }
}
