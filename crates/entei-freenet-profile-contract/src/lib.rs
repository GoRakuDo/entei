//! Entei Freenet profile contract — one last-write-wins identity record per key.
//!
//! Design: `docs/FREENET_SOCIAL_TIMELINE.md` §10.5.
//!
//! ## Why a separate contract from the timeline
//!
//! The timeline is a multi-writer grow-set (everyone appends, the newest 200
//! survive). A profile is the opposite: exactly ONE writer (the identity that
//! owns the instance) and one record that is replaced, not accumulated. Those
//! are different merge algebras, so they are different contracts.
//!
//! ## One instance per identity
//!
//! The contract instance is addressed by `base58(BLAKE3(code_hash ‖ parameters))`
//! and `parameters` is the owner's 32-byte identity id
//! (`key_set_id(b"entei identity v1", keys)`, the same id the timeline puts in
//! `EnteiPost::author`). Two consequences the rest of this file depends on:
//!
//! - every identity gets its own instance, so "who may write here" is answered
//!   by the parameters rather than by any stored field;
//! - the state can never be accepted for a different identity: `validate_state`
//!   recomputes the key-set id from `pubkey` and compares it with `parameters`.
//!
//! ## State
//!
//! One JSON object (or `null` / empty bytes before the first publish):
//!
//! ```json
//! {
//!   "version": 3,
//!   "handle": "@yosia",
//!   "display_name": "Yosia",
//!   "bio": "...",
//!   "avatar": "<base64 | null>",
//!   "avatar_mime": "image/webp",
//!   "updated_at": 1730000000000,
//!   "history": ["<64 hex record id>", "..."],
//!   "pubkey": "<hex: VerifyingKeySet::to_bytes()>",
//!   "sig": "<hex: SignatureSet::to_bytes()>"
//! }
//! ```
//!
//! ## Presence and History
//!
//! `updated_at` doubles as the identity's last-activity time (presence): there
//! is no separate presence contract for this flow. `history` is the list of
//! record ids (posts, likes, comments) owned by this identity — each state's
//! own `history` must contain no empty entries and no duplicates, and the ONLY
//! size bound is the whole-state byte cap [`MAX_STATE_BYTES`] (no entry-count
//! cap); an over-cap update fails closed instead of pruning. `history` is
//! NOT required to extend the previous state's history: a newer signed state
//! may shrink it or clear it, so a failed GET or an empty history can never
//! lock a profile out of future updates. Both fields are `#[serde(default)]`
//! so a record written before they existed still decodes.
//!
//! ## Signing
//!
//! [`profile_signing_payload`] is the ONE canonicalization: this contract
//! verifies with it and `src-tauri` signs with it, so the two can never
//! disagree. The JS layer never builds a payload — it hands the public fields to
//! `freenet_profile_sign`, which returns the finished signed state.
//!
//! ## Updates
//!
//! Single-writer last-write-wins by `version`:
//! - a lower version is a replay and rejected;
//! - an equal version with identical content is an idempotent no-op (accepted
//!   and canonicalised to EB1);
//! - an equal version with different content is a fork and rejected;
//! - a strictly higher version is accepted.
//!
//! So a network observer cannot roll a profile back to a name its owner has
//! already changed, while retries converge without churn.

use freenet_crypto::{key_set_id, AlgId, SignatureSet, VerifyingKeySet};
use freenet_stdlib::prelude::*;
use serde::{Deserialize, Serialize};

/// The signature algorithms this contract requires (v1: Ed25519 only).
/// Raising this to a hybrid set is a deliberate wire change that rotates every
/// instance id (docs §10.2, §10.8).
pub const REQUIRED_ALGS: &[AlgId] = &[AlgId::ED25519];

/// Domain for the author id (`key_set_id(this, keys)`), shared with the timeline
/// so one identity has one id on both contracts.
pub const AUTHOR_DOMAIN: &[u8] = b"entei identity v1";

/// Domain for the profile signature (see [`profile_signing_payload`]).
pub const PROFILE_DOMAIN: &[u8] = b"entei profile v1";

/// Length of the contract parameters: the raw 32-byte identity id.
pub const PARAMETERS_LEN: usize = 32;

/// Upper bound on `handle`, in UTF-8 bytes. `handle` is the display fallback for
/// a reader that could not fetch this profile, so it is always present.
pub const MAX_HANDLE_BYTES: usize = 64;

/// Upper bound on `display_name`, in UTF-8 bytes.
pub const MAX_DISPLAY_NAME_BYTES: usize = 64;

/// Upper bound on `bio`, in UTF-8 bytes (the same budget as one timeline post).
pub const MAX_BIO_BYTES: usize = 360;

/// Upper bound on the avatar AFTER base64 decoding, in bytes (64 KiB).
///
/// The local profile allows 200 KiB for a private avatar; the public one is
/// re-encoded to fit here (§10.7 ③). 64 KiB is what keeps 200 profiles of a
/// full feed inside a sane gossip budget.
pub const MAX_AVATAR_BYTES: usize = 64 * 1024;

/// Upper bound on the base64 TEXT of an avatar: `4 * ceil(65536 / 3)`. Checked
/// before decoding so a hostile peer cannot make a replica allocate for a
/// megabyte string that would be rejected anyway.
pub const MAX_AVATAR_B64_BYTES: usize = MAX_AVATAR_BYTES.div_ceil(3) * 4;

/// Upper bound on `avatar_mime` (e.g. `image/webp`), in UTF-8 bytes.
pub const MAX_AVATAR_MIME_BYTES: usize = 64;

/// The ONLY MIME types an avatar may carry. Anything else (including an empty
/// string or different casing) is rejected fail-closed.
pub const ALLOWED_AVATAR_MIMES: &[&str] = &["image/webp", "image/png", "image/jpeg"];

/// Upper bound on the hex-encoded verifying-key set (`pubkey`), in bytes.
pub const MAX_PUBKEY_HEX_BYTES: usize = 128;

/// Upper bound on the hex-encoded signature set (`sig`), in bytes.
pub const MAX_SIG_HEX_BYTES: usize = 512;

/// Magic prefix of the compressed stored state: `b"EB1"` + brotli(JSON).
/// Shared format with the timeline chunk/board contracts.
pub const COMPRESSED_MAGIC: &[u8; 3] = b"EB1";

/// Brotli quality used by [`encode_state`] (fixed for deterministic bytes).
pub const COMPRESSION_QUALITY: u32 = 5;

/// Brotli lgwin used by [`encode_state`] (fixed for deterministic bytes).
pub const COMPRESSION_LGWIN: u32 = 22;

/// Upper bound on the STORED (compressed) state, in bytes: 50 MiB, matching
/// Freenet's own node-level limit `MAX_STATE_SIZE = 50 * 1024 * 1024`
/// (`crates/freenet-core/crates/core/src/wasm_runtime/state_store.rs:40`).
/// Checked on the raw state bytes before parsing and on the encoded update
/// output. History has no entry-count or per-entry cap; it is bounded solely
/// by this whole-state byte limit, fail-closed.
pub const MAX_STATE_BYTES: usize = 50 * 1024 * 1024;

/// Upper bound on the DECOMPRESSED JSON, in bytes: 128 MiB (bomb guard only).
/// Enforced while decompressing so a brotli bomb is rejected before it can
/// allocate more, and keeps the worst case under the wasmtime 256 MiB ceiling.
pub const MAX_DECOMPRESSED_BYTES: usize = 128 * 1024 * 1024;

/// Allocation-free size probe for the canonical JSON encoding: counts bytes
/// through `serde_json::to_writer` and aborts as soon as the limit is crossed.
/// Never buffers the (up to 50 MiB) state, so validating does not collide with
/// the WASM 256 MiB memory ceiling.
struct SizeLimiter {
    len: usize,
}

impl std::io::Write for SizeLimiter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.len = self.len.saturating_add(buf.len());
        if self.len > MAX_DECOMPRESSED_BYTES {
            return Err(std::io::Error::other(
                "state exceeds MAX_DECOMPRESSED_BYTES",
            ));
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// True when the canonical JSON encoding of `state` fits in
/// [`MAX_DECOMPRESSED_BYTES`]. Uses a counting writer, so no full-size buffer
/// is allocated.
pub fn state_size_is_valid(state: &ProfileState) -> bool {
    let mut limiter = SizeLimiter { len: 0 };
    serde_json::to_writer(&mut limiter, state).is_ok()
}

/// Exact byte length [`profile_signing_payload_with_history`] will produce,
/// computed arithmetically before any Vec is allocated.
pub fn profile_signing_payload_len(
    handle: &str,
    display_name: &str,
    bio: &str,
    avatar_b64: Option<&str>,
    avatar_mime: &str,
    history: &[String],
) -> usize {
    let avatar = avatar_b64.unwrap_or("");
    let base = 4 * 5
        + handle.len()
        + display_name.len()
        + bio.len()
        + avatar.len()
        + avatar_mime.len()
        + 16;
    if history.is_empty() {
        base
    } else {
        base + 4 + history.iter().map(|id| 4 + id.len()).sum::<usize>()
    }
}

/// One identity's profile, exactly as it travels over the wire.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct ProfileState {
    /// Monotonic revision: lower is rejected, equal requires identical content
    /// (idempotent no-op), fatal forks are rejected, higher is accepted.
    pub version: u64,
    /// Signed display handle (`@yosia`), at most [`MAX_HANDLE_BYTES`] bytes.
    pub handle: String,
    /// Human name shown in the feed, at most [`MAX_DISPLAY_NAME_BYTES`] bytes.
    pub display_name: String,
    /// Free-form bio, at most [`MAX_BIO_BYTES`] bytes (may be empty).
    pub bio: String,
    /// Base64 of the avatar bytes, or `null` when this profile shares none.
    pub avatar: Option<String>,
    /// MIME type of the decoded avatar (`image/webp`), empty when there is none.
    pub avatar_mime: String,
    /// Unix epoch **milliseconds** (client clock, for display only).
    /// Also the identity's last-activity time (presence).
    #[serde(default)]
    pub updated_at: u64,
    /// History of record ids (posts, likes, comments). No empty entries and
    /// no duplicates WITHIN this state; a newer version may shrink or clear it
    /// freely (there is no cross-version extension requirement). Bounded only
    /// by the whole-state byte cap [`MAX_STATE_BYTES`] (no entry-count cap).
    #[serde(default)]
    pub history: Vec<String>,
    /// Hex of `VerifyingKeySet::to_bytes()` (canonical encoding).
    pub pubkey: String,
    /// Hex of `SignatureSet::to_bytes()` over [`profile_signing_payload`].
    pub sig: String,
}

/// The profile contract. Stateless struct; all data lives in `State`.
pub struct EnteiProfileContract;

const BASE58_ALPHABET: &[u8; 58] =
    b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/// Base58 (Bitcoin alphabet) encode — the same alphabet the Freenet node uses
/// for contract ids. Self-contained (20 lines) rather than a new dependency: the
/// contract graph stays exactly what `Cargo.lock` pins.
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
    // 733 bits per 1000 base58 digits; +1 keeps the accumulator roomy.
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

/// Base64 (standard alphabet) encode. Self-contained for the same reason as
/// [`base58_encode`]: no new dependency in the contract graph.
pub fn base64_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(BASE64_ALPHABET[((triple >> 18) & 0x3f) as usize] as char);
        out.push(BASE64_ALPHABET[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            BASE64_ALPHABET[((triple >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            BASE64_ALPHABET[(triple & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

/// Strict base64 (standard alphabet) decode; `None` on any invalid input.
///
/// Deliberately strict: padding must be correct, no whitespace or URL-safe
/// alphabet, and the trailing bits of a padded group must be zero. Leniency here
/// would let two different strings decode to the same avatar, which the signed
/// payload treats as two different profiles.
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
    // A padded group leaves 2 or 4 spare bits; they must be zero (a non-zero
    // tail means the string is not the canonical encoding of its bytes).
    let expected_remainder = (body.len() * 6) % 8;
    if bits != expected_remainder as u32 || acc != 0 {
        return None;
    }
    Some(out)
}

/// The original 7-field signing payload (no History). Equivalent to
/// [`profile_signing_payload_with_history`] with an empty `history` slice —
/// byte-identical for legacy states. Signers that carry History must call
/// [`profile_signing_payload_with_history`] or [`profile_state_payload`]
/// instead of this function.
///
/// The canonical signing payload for a profile (docs §10.5):
///
/// ```text
/// payload = u32be len(handle)       || handle
///         || u32be len(display_name) || display_name
///         || u32be len(bio)          || bio
///         || u32be len(avatar_b64)   || avatar_b64      (len 0 when null)
///         || u32be len(avatar_mime)  || avatar_mime
///         || u64be version
///         || u64be updated_at
/// ```
///
/// A `null` avatar is encoded as a zero length, which cannot collide with a real
/// avatar: an empty base64 string is not a decodable avatar and is rejected by
/// [`profile_is_valid`], so the two cases never share an encoding.
///
/// `pubkey` is deliberately not in the payload: the contract recomputes the
/// identity id from the key set and compares it with `parameters`, so swapping
/// the key set makes the state belong to a different instance.
pub fn profile_signing_payload(
    handle: &str,
    display_name: &str,
    bio: &str,
    avatar_b64: Option<&str>,
    avatar_mime: &str,
    version: u64,
    updated_at: u64,
) -> Vec<u8> {
    profile_signing_payload_with_history(
        handle,
        display_name,
        bio,
        avatar_b64,
        avatar_mime,
        version,
        updated_at,
        &[],
    )
}

/// The canonical signing payload including History. When `history` is empty
/// the bytes are IDENTICAL to the original 7-field payload, so a state written
/// before History existed still verifies; a non-empty history appends
/// `u32be count || each len-prefixed id`, which cannot collide with the empty
/// suffix because the old payload has a fixed length.
#[allow(clippy::too_many_arguments)]
pub fn profile_signing_payload_with_history(
    handle: &str,
    display_name: &str,
    bio: &str,
    avatar_b64: Option<&str>,
    avatar_mime: &str,
    version: u64,
    updated_at: u64,
    history: &[String],
) -> Vec<u8> {
    fn push(out: &mut Vec<u8>, bytes: &[u8]) {
        out.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
        out.extend_from_slice(bytes);
    }
    let avatar = avatar_b64.unwrap_or("");
    let mut out = Vec::with_capacity(profile_signing_payload_len(
        handle,
        display_name,
        bio,
        avatar_b64,
        avatar_mime,
        history,
    ));
    push(&mut out, handle.as_bytes());
    push(&mut out, display_name.as_bytes());
    push(&mut out, bio.as_bytes());
    push(&mut out, avatar.as_bytes());
    push(&mut out, avatar_mime.as_bytes());
    out.extend_from_slice(&version.to_be_bytes());
    out.extend_from_slice(&updated_at.to_be_bytes());
    if !history.is_empty() {
        out.extend_from_slice(&(history.len() as u32).to_be_bytes());
        for id in history {
            push(&mut out, id.as_bytes());
        }
    }
    out
}

/// The signing payload for a whole [`ProfileState`].
pub fn profile_state_payload(state: &ProfileState) -> Vec<u8> {
    profile_signing_payload_with_history(
        &state.handle,
        &state.display_name,
        &state.bio,
        state.avatar.as_deref(),
        &state.avatar_mime,
        state.version,
        state.updated_at,
        &state.history,
    )
}

/// Structural check for History: no empty entry and no duplicate record ids.
/// There is NO entry-count or per-entry byte cap — size is bounded only by the
/// whole-state byte cap [`MAX_STATE_BYTES`], checked in [`profile_fields_are_valid`].
pub fn history_is_valid(history: &[String]) -> bool {
    let mut seen = std::collections::HashSet::with_capacity(history.len());
    for id in history {
        if id.is_empty() {
            return false;
        }
        if !seen.insert(id.as_str()) {
            return false;
        }
    }
    true
}

/// True when `candidate` only appends to `current` (same prefix, no removals
/// or reordering).
///
/// Legacy helper kept for callers that still want the prefix predicate; the
/// contract's `update_state` NO LONGER uses it. Enforcing it permanently
/// locked a profile whenever a GET failed or a history came back empty, so
/// updates are now gated only on version + a valid signature.
///
/// Precondition: `candidate` has already passed [`history_is_valid`] (which
/// rejects duplicates), so the appended tail cannot repeat an old id either.
/// The prefix comparison alone is not a full History validation.
pub fn history_extends(current: &[String], candidate: &[String]) -> bool {
    candidate.len() >= current.len() && candidate[..current.len()] == *current
}

/// The identity id of a verifying-key set: `key_set_id(b"entei identity v1")`.
/// `None` only if the domain were invalid (it never is — it is a constant).
pub fn identity_id_for_keys(keys: &VerifyingKeySet) -> Option<[u8; 32]> {
    key_set_id(AUTHOR_DOMAIN, keys).ok()
}

/// Validate and decode a profile's avatar pair with the exact rules the
/// contract enforces:
///
/// - `None` (no avatar) requires `avatar_mime` to be empty (`""`); any MIME
///   with no avatar is a contradiction and fails closed.
/// - `Some("")` is NOT "no avatar" — an empty string is invalid.
/// - `Some(b64)` requires an `avatar_mime` in [`ALLOWED_AVATAR_MIMES`],
///   base64 text within [`MAX_AVATAR_B64_BYTES`], strict canonical base64
///   decoding, and decoded bytes of 1..=[`MAX_AVATAR_BYTES`] (64 KiB cap).
///
/// Returns the decoded avatar bytes (`None` when there is no avatar), so a
/// caller (e.g. `src-tauri`) never has to re-implement these rules.
pub fn decode_and_validate_avatar(
    avatar: Option<&str>,
    avatar_mime: &str,
) -> Result<Option<Vec<u8>>, ContractError> {
    if avatar_mime.len() > MAX_AVATAR_MIME_BYTES {
        return Err(ContractError::InvalidState);
    }
    match avatar {
        None => {
            if !avatar_mime.is_empty() {
                return Err(ContractError::InvalidState);
            }
            Ok(None)
        }
        Some("") => Err(ContractError::InvalidState),
        Some(text) => {
            if !ALLOWED_AVATAR_MIMES.contains(&avatar_mime) {
                return Err(ContractError::InvalidState);
            }
            if text.len() > MAX_AVATAR_B64_BYTES {
                return Err(ContractError::InvalidState);
            }
            let bytes = base64_decode(text).ok_or(ContractError::InvalidState)?;
            if bytes.is_empty() || bytes.len() > MAX_AVATAR_BYTES {
                return Err(ContractError::InvalidState);
            }
            Ok(Some(bytes))
        }
    }
}

/// The structural checks and the pubkey→parameters binding, WITHOUT the
/// signature: caps (1, 2), `pubkey` decodes canonically, and its identity id
/// equals `parameters` (3).
///
/// Separate from [`profile_is_valid`] so a signer can refuse an over-cap or
/// foreign record BEFORE it spends a signature on it — the same caps, one
/// implementation, no second copy of the limits in `src-tauri`.
pub fn profile_fields_are_valid(state: &ProfileState, parameters: &[u8]) -> bool {
    profile_fields_and_avatar(state, parameters).is_ok()
}

/// One-pass implementation of [`profile_fields_are_valid`]: runs checks 1-3
/// and returns the DECODED avatar bytes (so callers that need both the validity
/// verdict and the avatar never decode it twice). Every failure maps to
/// `ContractError::InvalidState` — the boolean wrapper only checks `.is_ok()`.
fn profile_fields_and_avatar(
    state: &ProfileState,
    parameters: &[u8],
) -> Result<Option<Vec<u8>>, ContractError> {
    // 1/2 — cheap structural checks first.
    if state.version == 0 {
        return Err(ContractError::InvalidState);
    }
    if state.handle.trim().is_empty() || state.handle.len() > MAX_HANDLE_BYTES {
        return Err(ContractError::InvalidState);
    }
    if state.display_name.len() > MAX_DISPLAY_NAME_BYTES || state.bio.len() > MAX_BIO_BYTES {
        return Err(ContractError::InvalidState);
    }
    // Avatar + MIME contract: None requires empty mime, Some("") is invalid,
    // Some(b64) requires an allowed MIME and <= 64 KiB decoded bytes.
    let avatar_bytes = decode_and_validate_avatar(state.avatar.as_deref(), &state.avatar_mime)?;
    if state.pubkey.is_empty() || state.pubkey.len() > MAX_PUBKEY_HEX_BYTES {
        return Err(ContractError::InvalidState);
    }
    if state.sig.len() > MAX_SIG_HEX_BYTES {
        return Err(ContractError::InvalidState);
    }
    if !history_is_valid(&state.history) {
        return Err(ContractError::InvalidState);
    }
    // Whole-state byte budget (fail-closed, allocation-free probe): History
    // grows only up to this.
    if !state_size_is_valid(state) {
        return Err(ContractError::InvalidState);
    }
    // 3 — pubkey decodes canonically and belongs to these parameters.
    let pubkey_bytes = hex_decode(&state.pubkey).ok_or(ContractError::InvalidState)?;
    let keys = VerifyingKeySet::from_bytes(&pubkey_bytes).map_err(|_| ContractError::InvalidState)?;
    if hex_encode(&keys.to_bytes()) != state.pubkey {
        return Err(ContractError::InvalidState);
    }
    if !matches!(identity_id_for_keys(&keys), Some(id) if &id[..] == parameters) {
        return Err(ContractError::InvalidState);
    }
    Ok(avatar_bytes)
}

/// Signature check (4) for a state that already passed the structural checks:
/// `sig` decodes as a canonical `SignatureSet` and `verify_exact` passes.
fn profile_signature_is_valid(state: &ProfileState) -> bool {
    if state.sig.is_empty() {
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
        PROFILE_DOMAIN,
        &profile_state_payload(state),
        &sigs,
    )
    .is_ok()
}

/// A state is well-formed and authentic iff [`profile_fields_are_valid`] holds
/// and the signature verifies (4): `sig` decodes as a canonical `SignatureSet`
/// and `verify_exact(REQUIRED_ALGS, PROFILE_DOMAIN, payload, sigs)` passes.
///
/// The cheap checks run first so a hostile peer cannot make a replica spend
/// Ed25519 time on a malformed record.
pub fn profile_is_valid(state: &ProfileState, parameters: &[u8]) -> bool {
    // 1-3 — structural caps, History, size budget, pubkey→parameters binding.
    if profile_fields_and_avatar(state, parameters).is_err() {
        return false;
    }
    // 4 — signature decodes canonically and verifies exactly. All cheap checks
    // ran first so no Ed25519 time is spent on a malformed record.
    profile_signature_is_valid(state)
}

/// The contract instance id for a set of parameters:
/// `base58(BLAKE3(code_hash ‖ parameters))`.
///
/// This is the exact derivation the Freenet node performs
/// (`ContractInstanceId::from_params_and_code`), reproduced here so a caller
/// that only holds the code hash (the app embeds the WASM and asks for its hash)
/// can compute the id without a node. `fdev get-contract-id` cannot answer it:
/// that command has no parameters and therefore prints the id of a DIFFERENT
/// instance.
pub fn profile_instance_id(code_hash: &[u8], parameters: &[u8]) -> String {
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

/// Encode a profile as the stored wire form: `b"EB1"` + brotli(JSON).
///
/// Deterministic: same profile ⇒ same bytes (fixed quality/window, single
/// thread, no timestamps). Fails closed if the JSON exceeds
/// [`MAX_DECOMPRESSED_BYTES`] or the compressed output exceeds
/// [`MAX_STATE_BYTES`].
pub fn encode_state(state: &ProfileState) -> Result<Vec<u8>, ContractError> {
    let json = serde_json::to_vec(state).map_err(|e| ContractError::Deser(e.to_string()))?;
    if json.len() > MAX_DECOMPRESSED_BYTES {
        return Err(ContractError::InvalidState);
    }
    let params = brotli::enc::BrotliEncoderParams {
        quality: COMPRESSION_QUALITY as i32,
        lgwin: COMPRESSION_LGWIN as i32,
        size_hint: json.len(),
        ..Default::default()
    };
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

/// Decode profile state bytes (`b"EB1"` + brotli JSON, or legacy raw JSON).
/// Empty bytes and `null` both mean "this instance has not been published to
/// yet", which is a valid (empty) state.
pub fn parse_profile(bytes: &[u8]) -> Result<Option<ProfileState>, ContractError> {
    if bytes.is_empty() {
        return Ok(None);
    }
    let json = state_json(bytes)?;
    let parsed: Option<ProfileState> =
        serde_json::from_slice(&json).map_err(|e| ContractError::Deser(e.to_string()))?;
    Ok(parsed)
}

/// A profile decoded from stored state bytes and validated with the contract's
/// own rules (including the signature and pubkey→parameters binding), with the
/// avatar already base64-decoded.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ValidatedProfile {
    /// The validated profile state.
    pub state: ProfileState,
    /// The decoded avatar bytes (`None` when the profile has no avatar).
    pub avatar_bytes: Option<Vec<u8>>,
}

/// Decode stored profile state bytes (`b"EB1"` + brotli JSON, legacy JSON, or
/// empty/`null` for "not published yet") and validate them with EXACTLY the
/// rules the contract enforces ([`profile_is_valid`]), returning the state
/// plus the decoded avatar bytes.
///
/// `Ok(None)` means the instance has never been published to (`[]` or `null`);
/// `Err` means the bytes are malformed or the record is invalid/forged/foreign.
/// This is the one entry point `src-tauri` and tests should use so no second
/// copy of the caps or avatar rules can drift from the contract.
pub fn decode_and_validate_profile_state(
    bytes: &[u8],
    parameters: &[u8],
) -> Result<Option<ValidatedProfile>, ContractError> {
    if parameters.len() != PARAMETERS_LEN {
        return Err(ContractError::InvalidState);
    }
    let Some(state) = parse_profile(bytes)? else {
        return Ok(None);
    };
    // Single pass: checks 1-3 validate AND decode the avatar once, then the
    // signature check runs. Same conditions and order as `profile_is_valid`.
    let avatar_bytes = profile_fields_and_avatar(&state, parameters)?;
    if !profile_signature_is_valid(&state) {
        return Err(ContractError::InvalidState);
    }
    Ok(Some(ValidatedProfile {
        state,
        avatar_bytes,
    }))
}

/// Decode an incoming update payload: a single profile object (the normal
/// delta) or an array of them, plain JSON or `EB1` brotli JSON. `None` for an
/// empty payload.
#[cfg(feature = "freenet-main-contract")]
fn parse_candidates(bytes: &[u8]) -> Result<Vec<ProfileState>, ContractError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let json = state_json(bytes)?;
    if let Ok(list) = serde_json::from_slice::<Vec<ProfileState>>(&json) {
        return Ok(list);
    }
    let single: Option<ProfileState> =
        serde_json::from_slice(&json).map_err(|e| ContractError::Deser(e.to_string()))?;
    Ok(single.into_iter().collect())
}

/// The payload bytes carried by one `UpdateData`, ignoring the variants that
/// cannot carry a profile (this contract has no related contracts).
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
// depends on this crate with `default-features = false` — it wants the signing
// payload and the caps, not the WASM ABI. Only the WASM build (`--release`, the
// default features) carries the ABI, and only the artifact's bytes ever run in
// the node.
#[cfg(feature = "freenet-main-contract")]
#[contract]
impl ContractInterface for EnteiProfileContract {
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
        let profile = parse_profile(state.as_ref())?;
        Ok(match profile {
            None => ValidateResult::Valid,
            Some(profile) if profile_is_valid(&profile, parameters) => ValidateResult::Valid,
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
        let current = parse_profile(state.as_ref())?;
        if let Some(current) = current.as_ref() {
            if !profile_is_valid(current, parameters) {
                return Err(ContractError::InvalidState);
            }
        }

        let mut next = current.clone();
        for update in data {
            for bytes in update_payloads(update) {
                for candidate in parse_candidates(&bytes)? {
                    if !profile_is_valid(&candidate, parameters) {
                        return Err(ContractError::InvalidDelta);
                    }
                    // Single-writer last-write-wins:
                    // - lower version: replay, rejected;
                    // - equal version + identical content: idempotent no-op,
                    //   accepted (so retries converge without churn);
                    // - equal version + different content: fork, rejected;
                    // - strictly higher version: accepted.
                    // History is NEVER compared across versions: requiring an
                    // extension permanently locked profiles after a single
                    // failed GET or empty history.
                    match next.as_ref() {
                        Some(best) if candidate.version < best.version => {
                            return Err(ContractError::InvalidDelta)
                        }
                        Some(best) if candidate.version == best.version => {
                            if candidate != *best {
                                // Same version, different body: a fork.
                                return Err(ContractError::InvalidDelta);
                            }
                            // Same version, same content: idempotent no-op.
                        }
                        Some(_) => next = Some(candidate),
                        None => next = Some(candidate),
                    }
                }
            }
        }

        // An update that changed nothing (no data, or only empty payloads) is a
        // NO-OP: an already-canonical EB1 state keeps its stored bytes (so an
        // empty delta can never rewrite the state), while a legacy raw JSON
        // state is canonicalised to EB1 so every replica converges.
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
        // Candidate validation already enforced the decompressed cap; re-check
        // the final merged state allocation-free before paying for the encode.
        if !state_size_is_valid(&next) {
            return Err(ContractError::InvalidDelta);
        }
        let encoded = encode_state(&next)?;
        if encoded.len() > MAX_STATE_BYTES {
            return Err(ContractError::InvalidDelta);
        }
        Ok(UpdateModification::valid(State::from(encoded)))
    }

    /// Summary = the current `version` only, as 8 big-endian bytes (all zero
    /// when the instance has never been published to, which is the same value
    /// `get_state_delta` treats as "nothing known"). A state-sized summary would
    /// defeat delta computation, which the stdlib explicitly forbids.
    fn summarize_state(
        _parameters: Parameters<'static>,
        state: State<'static>,
    ) -> Result<StateSummary<'static>, ContractError> {
        let version = parse_profile(state.as_ref())?.map_or(0, |p| p.version);
        Ok(StateSummary::from(version.to_be_bytes().to_vec()))
    }

    /// Return the whole profile only when it is newer than the requester's
    /// summary; otherwise an empty delta, which the network reads as "converged".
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
        let Some(profile) = parse_profile(state.as_ref())? else {
            return Ok(StateDelta::from(vec![]));
        };
        if profile.version > known {
            return Ok(StateDelta::from(encode_state(&profile)?));
        }
        Ok(StateDelta::from(vec![]))
    }
}
