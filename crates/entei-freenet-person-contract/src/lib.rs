//! Entei Freenet person bundle contract — one signed "person box" per identity.
//!
//! Design: `docs/FREENET_SOCIAL_TIMELINE.md` §10.16.
//!
//! ## One person = one contract
//!
//! A person is everything that belongs to ONE identity: the encrypted identity
//! backup, the profile, the like list, and every post/reply. This contract keeps
//! all of it in ONE state at ONE instance, addressed by
//! `base58(BLAKE3(code_hash ‖ parameters))` where `parameters` is the owner's
//! 32-byte identity id (`key_set_id(b"entei identity v1", keys)`).
//!
//! The public timeline contract (v3) stays as the discovery mirror: it is where
//! posts and likes are aggregated and gossiped. The person box is the source of
//! truth for the owner's own data; the index is a mirror of it. Because every
//! post keeps its v3 `EnteiPost` shape (including its own `pubkey`/`sig`), a box
//! post can be mirrored into the index unchanged.
//!
//! ## State
//!
//! One JSON object (or `null` / empty bytes before the first publish):
//!
//! ```json
//! {
//!   "bundle_version": 3,
//!   "updated_at": 1730000000000,
//!   "handle": "@yosia",
//!   "discord_id": "80351110224678912",
//!   "identity_backup": "<base64 | null>",
//!   "profile": {
//!     "display_name": "Yosia",
//!     "bio": "...",
//!     "avatar": "<base64 | null>",
//!     "avatar_mime": "image/webp"
//!   },
//!   "likes": { "liked_post_ids": ["<64 lowercase hex>"] },
//!   "posts": [{
//!     "id": "<64 lowercase hex>",
//!     "author": "<base58 identity id>",
//!     "handle": "@yosia",
//!     "message": "...",
//!     "created_at": 1730000000000,
//!     "parent": null,
//!     "pubkey": "<hex>",
//!     "sig": "<hex>"
//!   }],
//!   "pubkey": "<hex: VerifyingKeySet::to_bytes()>",
//!   "sig": "<hex: SignatureSet::to_bytes()>"
//! }
//! ```
//!
//! ## Signing
//!
//! [`bundle_signing_payload`] is the ONE canonicalization: this contract verifies
//! with it and `src-tauri` signs with it, so the two can never disagree. The JS
//! layer never builds a payload — it hands the fields to
//! `freenet_person_sign_bundle`, which returns the finished signed state.
//!
//! The signature covers the WHOLE box (all sections plus `bundle_version` and
//! `updated_at`), so there are no per-section signatures or versions.
//!
//! ## Updates (single-writer last-write-wins, whole-state replace)
//!
//! The box is replaced as a whole, keyed by one monotonic `bundle_version`:
//! a candidate is accepted only if the instance is empty, the candidate is
//! byte-identical (a retry/no-op), or `bundle_version` STRICTLY increases. A
//! partial update is "read the current state, merge in memory, sign a new
//! `bundle_version`". A replayed older version is rejected, so nobody can roll a
//! person back. Because every valid state must have a `pubkey` whose identity id
//! equals `parameters`, no other identity can ever produce a valid update.

use freenet_crypto::{key_set_id, AlgId, SignatureSet, VerifyingKeySet};
use freenet_stdlib::prelude::*;
use serde::{Deserialize, Serialize};

/// The signature algorithms this contract requires (v1: Ed25519 only).
pub const REQUIRED_ALGS: &[AlgId] = &[AlgId::ED25519];

/// Domain for the author/identity id (`key_set_id(this, keys)`), shared with the
/// timeline, profile, handle and identity-backup contracts so one identity has
/// one id everywhere.
pub const AUTHOR_DOMAIN: &[u8] = b"entei identity v1";

/// Domain for the person-bundle signature (see [`bundle_signing_payload`]).
pub const BUNDLE_DOMAIN: &[u8] = b"entei person bundle v1";

/// Length of the contract parameters: the raw 32-byte identity id.
pub const PARAMETERS_LEN: usize = 32;

/// Upper bound on `handle`, in UTF-8 bytes (same as the timeline/profile cap).
pub const MAX_HANDLE_BYTES: usize = 64;

/// Upper bound on `display_name`, in UTF-8 bytes.
pub const MAX_DISPLAY_NAME_BYTES: usize = 64;

/// Upper bound on `bio`, in UTF-8 bytes (the same budget as one timeline post).
pub const MAX_BIO_BYTES: usize = 360;

/// Upper bound on the avatar AFTER base64 decoding, in bytes (64 KiB).
pub const MAX_AVATAR_BYTES: usize = 64 * 1024;

/// Upper bound on the base64 TEXT of an avatar: `4 * ceil(65536 / 3)`. Checked
/// before decoding so a hostile peer cannot make a replica allocate for a
/// megabyte string that would be rejected anyway.
pub const MAX_AVATAR_B64_BYTES: usize = (MAX_AVATAR_BYTES + 2) / 3 * 4;

/// Upper bound on `avatar_mime` (e.g. `image/webp`), in UTF-8 bytes.
pub const MAX_AVATAR_MIME_BYTES: usize = 64;

/// Upper bound on `discord_id`, in UTF-8 bytes. Discord snowflakes are 17–20
/// digits; 32 leaves room. Empty is allowed (no Discord link).
pub const MAX_DISCORD_ID_BYTES: usize = 32;

/// Upper bound on the base64 TEXT of the encrypted identity backup blob, in
/// bytes (same cap as the identity-backup contract).
pub const MAX_BACKUP_B64_BYTES: usize = 8 * 1024;

/// Retention cap for posts (top-level + replies) in one box.
pub const MAX_POSTS: usize = 200;

/// Upper bound on a post body, in UTF-8 bytes (same as the timeline cap).
pub const MAX_MESSAGE_BYTES: usize = 360;

/// Upper bound on an `author` string (base58 key-set id), in UTF-8 bytes.
pub const MAX_AUTHOR_BYTES: usize = 64;

/// Length of a canonical post id in hex (`blake3` 32 bytes → 64 chars).
pub const MAX_LIKED_POST_ID_BYTES: usize = 64;

/// Upper bound on `liked_post_ids` entries in the box.
pub const MAX_LIKES_PER_SET: usize = 200;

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

/// One profile record inside the box (display fields only; no version, the
/// whole-box `bundle_version` is the only revision).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct PersonProfile {
    /// Human name shown in the feed, at most [`MAX_DISPLAY_NAME_BYTES`] bytes.
    pub display_name: String,
    /// Free-form bio, at most [`MAX_BIO_BYTES`] bytes (may be empty).
    pub bio: String,
    /// Base64 of the avatar bytes, or `null` when none is shared.
    pub avatar: Option<String>,
    /// MIME type of the decoded avatar (`image/webp`), empty when there is none.
    pub avatar_mime: String,
}

/// One like list inside the box. Each entry is a 64-lowercase-hex canonical post
/// id, at most [`MAX_LIKES_PER_SET`] entries.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct PersonLikes {
    pub liked_post_ids: Vec<String>,
}

/// One post (or reply) inside the box. Field-for-field compatible with the
/// timeline v3 `EnteiPost`, so it can be mirrored into the index unchanged.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct BundlePost {
    /// Canonical post id: 64 lowercase hex chars.
    pub id: String,
    /// Base58 identity id of the author, at most [`MAX_AUTHOR_BYTES`] bytes.
    pub author: String,
    /// Signed display handle, at most [`MAX_HANDLE_BYTES`] bytes.
    pub handle: String,
    /// Post body, at most [`MAX_MESSAGE_BYTES`] UTF-8 bytes.
    pub message: String,
    /// Unix epoch **milliseconds** (client clock, display/ordering only).
    pub created_at: u64,
    /// Parent post's canonical id for a reply; `None` / empty = top-level.
    #[serde(default)]
    pub parent: Option<String>,
    /// Hex of `VerifyingKeySet::to_bytes()` (canonical encoding).
    pub pubkey: String,
    /// Hex of `SignatureSet::to_bytes()` (canonical encoding), over the v3 post
    /// payload (used when the post is mirrored into the index).
    pub sig: String,
}

/// One identity's whole person box, exactly as it travels over the wire.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct PersonBundleState {
    /// Single monotonic revision for the WHOLE box. An update is accepted only
    /// if this STRICTLY increases (or is byte-identical).
    pub bundle_version: u64,
    /// Unix epoch **milliseconds** (client clock, for display only).
    pub updated_at: u64,
    /// Current signed display handle (`@yosia`), at most [`MAX_HANDLE_BYTES`].
    pub handle: String,
    /// Optional Discord user id (empty when not linked).
    pub discord_id: String,
    /// Base64 of the encrypted identity backup blob, or `null`.
    pub identity_backup: Option<String>,
    /// Profile fields (display name, bio, avatar).
    pub profile: PersonProfile,
    /// Like list.
    pub likes: PersonLikes,
    /// All of the owner's posts and replies, at most [`MAX_POSTS`] entries.
    pub posts: Vec<BundlePost>,
    /// Hex of `VerifyingKeySet::to_bytes()` (canonical encoding).
    pub pubkey: String,
    /// Hex of `SignatureSet::to_bytes()` over [`bundle_signing_payload`].
    pub sig: String,
}

/// The person bundle contract. Stateless struct; all data lives in `State`.
pub struct EnteiPersonContract;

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
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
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
/// would let two different strings decode to the same bytes, which the signed
/// payload treats as two different states.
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

/// True when `value` is a canonical post id shape: exactly 64 lowercase hex
/// characters.
pub fn is_canonical_post_id_hex(value: &str) -> bool {
    value.len() == MAX_LIKED_POST_ID_BYTES
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// The `parent` string used in canonicalization/signing: `None` and `Some("")`
/// are both the top level.
pub fn parent_id_of(parent: &Option<String>) -> &str {
    parent.as_deref().unwrap_or("")
}

fn push_len_prefixed(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    out.extend_from_slice(bytes);
}

/// The canonical signing payload for a whole person box (docs §10.16):
///
/// ```text
/// payload = u32be len(handle)            || handle
///         || u32be len(discord_id)        || discord_id
///         || u32be len(identity_backup)   || identity_backup  (len 0 when null)
///         || u32be len(display_name)      || display_name
///         || u32be len(bio)               || bio
///         || u32be len(avatar_b64)        || avatar_b64       (len 0 when null)
///         || u32be len(avatar_mime)       || avatar_mime
///         || u32be n_likes || (u32be len || id) * n_likes
///         || u32be n_posts || post* (each: id, author, handle, message,
///                            u64be created_at, parent, pubkey, sig — all
///                            length-prefixed except created_at)
///         || u64be bundle_version
///         || u64be updated_at
/// ```
///
/// A `null` identity_backup / avatar is encoded as a zero length, which cannot
/// collide with a real value: an empty base64 string is rejected by
/// [`bundle_fields_are_valid`], so the two cases never share a valid encoding.
///
/// `pubkey` is deliberately not in the payload: the contract recomputes the
/// identity id from the key set and compares it with `parameters`, so swapping
/// the key set makes the state belong to a different instance.
pub fn bundle_signing_payload(state: &PersonBundleState) -> Vec<u8> {
    let mut out = Vec::new();
    push_len_prefixed(&mut out, state.handle.as_bytes());
    push_len_prefixed(&mut out, state.discord_id.as_bytes());
    push_len_prefixed(
        &mut out,
        state.identity_backup.as_deref().unwrap_or("").as_bytes(),
    );
    push_len_prefixed(&mut out, state.profile.display_name.as_bytes());
    push_len_prefixed(&mut out, state.profile.bio.as_bytes());
    push_len_prefixed(
        &mut out,
        state.profile.avatar.as_deref().unwrap_or("").as_bytes(),
    );
    push_len_prefixed(&mut out, state.profile.avatar_mime.as_bytes());

    out.extend_from_slice(&(state.likes.liked_post_ids.len() as u32).to_be_bytes());
    for id in &state.likes.liked_post_ids {
        push_len_prefixed(&mut out, id.as_bytes());
    }

    out.extend_from_slice(&(state.posts.len() as u32).to_be_bytes());
    for post in &state.posts {
        push_len_prefixed(&mut out, post.id.as_bytes());
        push_len_prefixed(&mut out, post.author.as_bytes());
        push_len_prefixed(&mut out, post.handle.as_bytes());
        push_len_prefixed(&mut out, post.message.as_bytes());
        out.extend_from_slice(&post.created_at.to_be_bytes());
        push_len_prefixed(&mut out, parent_id_of(&post.parent).as_bytes());
        push_len_prefixed(&mut out, post.pubkey.as_bytes());
        push_len_prefixed(&mut out, post.sig.as_bytes());
    }

    out.extend_from_slice(&state.bundle_version.to_be_bytes());
    out.extend_from_slice(&state.updated_at.to_be_bytes());
    out
}

/// The identity id of a verifying-key set: `key_set_id(b"entei identity v1")`.
/// `None` only if the domain were invalid (it never is — it is a constant).
pub fn identity_id_for_keys(keys: &VerifyingKeySet) -> Option<[u8; 32]> {
    key_set_id(AUTHOR_DOMAIN, keys).ok()
}

/// The `author` string for a verifying-key set: base58 of
/// `key_set_id(b"entei identity v1", keys)`.
pub fn author_id_for_keys(keys: &VerifyingKeySet) -> Option<String> {
    key_set_id(AUTHOR_DOMAIN, keys).ok().map(|id| base58_encode(&id))
}

fn decode_canonical_pubkey(pubkey: &str) -> Option<VerifyingKeySet> {
    let bytes = hex_decode(pubkey)?;
    let keys = VerifyingKeySet::from_bytes(&bytes).ok()?;
    if hex_encode(&keys.to_bytes()) != pubkey {
        return None;
    }
    Some(keys)
}

fn decode_canonical_sig(sig: &str) -> Option<SignatureSet> {
    let bytes = hex_decode(sig)?;
    let sigs = SignatureSet::from_bytes(&bytes).ok()?;
    if hex_encode(&sigs.to_bytes()) != sig {
        return None;
    }
    Some(sigs)
}

/// MIME types allowed for a shared avatar. `avatar` and `avatar_mime` must agree
/// (`None` ⇔ empty mime, `Some` ⇒ one of these), fail-closed.
pub const ALLOWED_AVATAR_MIMES: &[&str] = &["image/webp", "image/png", "image/jpeg"];

fn post_fields_are_valid(post: &BundlePost, owner: &str) -> bool {
    if !is_canonical_post_id_hex(&post.id) {
        return false;
    }
    if post.author != owner {
        return false;
    }
    if post.handle.trim().is_empty() || post.handle.len() > MAX_HANDLE_BYTES {
        return false;
    }
    if post.message.trim().is_empty() || post.message.len() > MAX_MESSAGE_BYTES {
        return false;
    }
    if post.pubkey.is_empty() || post.pubkey.len() > MAX_PUBKEY_HEX_BYTES {
        return false;
    }
    if post.sig.is_empty() || post.sig.len() > MAX_SIG_HEX_BYTES {
        return false;
    }
    // Same canonical decoding the timeline v3 contract applies to a post.
    let Some(keys) = decode_canonical_pubkey(&post.pubkey) else {
        return false;
    };
    if author_id_for_keys(&keys).as_deref() != Some(post.author.as_str()) {
        return false;
    }
    if decode_canonical_sig(&post.sig).is_none() {
        return false;
    }
    match post.parent.as_deref() {
        None | Some("") => true,
        Some(parent) => is_canonical_post_id_hex(parent) && parent != post.id,
    }
}

/// The structural checks and the pubkey→parameters binding, WITHOUT the
/// signature: caps, canonical encodings, and `identity_id(pubkey) == parameters`.
///
/// Separate from [`bundle_is_valid`] so a signer can refuse an over-cap or
/// foreign record BEFORE it spends a signature on it — the same caps, one
/// implementation, no second copy of the limits in `src-tauri`.
///
/// This is the whole set of rules: owner binding, version >= 1, and the caps.
/// The bundle-level signature is verified by [`bundle_is_valid`]; individual
/// posts keep their own v3 signature fields for the index mirror but are not
/// re-verified here (the box signature already authenticates the whole list).
pub fn bundle_fields_are_valid(state: &PersonBundleState, parameters: &[u8]) -> bool {
    if parameters.len() != PARAMETERS_LEN {
        return false;
    }
    if state.bundle_version == 0 {
        return false;
    }
    if state.handle.trim().is_empty() || state.handle.len() > MAX_HANDLE_BYTES {
        return false;
    }
    if state.discord_id.len() > MAX_DISCORD_ID_BYTES {
        return false;
    }
    if let Some(backup) = state.identity_backup.as_deref() {
        if backup.len() > MAX_BACKUP_B64_BYTES {
            return false;
        }
        let Some(bytes) = base64_decode(backup) else {
            return false;
        };
        if bytes.is_empty() {
            return false;
        }
    }
    if state.profile.display_name.len() > MAX_DISPLAY_NAME_BYTES {
        return false;
    }
    if state.profile.bio.len() > MAX_BIO_BYTES {
        return false;
    }
    if state.profile.avatar_mime.len() > MAX_AVATAR_MIME_BYTES {
        return false;
    }
    match state.profile.avatar.as_deref() {
        None => {
            // No avatar: the mime must be empty (fail-closed on a stale mime).
            if !state.profile.avatar_mime.is_empty() {
                return false;
            }
        }
        Some(avatar) => {
            if !ALLOWED_AVATAR_MIMES.contains(&state.profile.avatar_mime.as_str()) {
                return false;
            }
            if avatar.len() > MAX_AVATAR_B64_BYTES {
                return false;
            }
            let Some(bytes) = base64_decode(avatar) else {
                return false;
            };
            if bytes.is_empty() || bytes.len() > MAX_AVATAR_BYTES {
                return false;
            }
        }
    }
    if state.likes.liked_post_ids.len() > MAX_LIKES_PER_SET {
        return false;
    }
    // Strictly ascending == sorted + unique (same canonical form as the
    // timeline v3 LikeSet); each id is a 64-lowercase-hex canonical post id.
    let mut previous_like: Option<&str> = None;
    for id in &state.likes.liked_post_ids {
        if !is_canonical_post_id_hex(id) {
            return false;
        }
        if let Some(prev) = previous_like {
            if prev >= id.as_str() {
                return false;
            }
        }
        previous_like = Some(id.as_str());
    }
    if state.posts.len() > MAX_POSTS {
        return false;
    }
    // Every post must belong to this owner, have a unique id, and pass the
    // post-level caps/canonical checks.
    let owner = base58_encode(parameters);
    let mut seen_post_ids: std::collections::BTreeSet<&str> = std::collections::BTreeSet::new();
    for post in &state.posts {
        if !seen_post_ids.insert(post.id.as_str()) {
            return false;
        }
        if !post_fields_are_valid(post, &owner) {
            return false;
        }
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
        Some(id) if &id[..] == parameters => {}
        _ => return false,
    }
    // The signer uses this function BEFORE spending a signature, so the cap
    // here must be the SAME JSON-byte cap the contract enforces on the wire: a
    // JSON escape expansion (e.g. many `\uXXXX` or `\"`) can make an
    // otherwise field-valid state exceed the cap. Check the serialized form.
    match serde_json::to_vec(state) {
        Ok(bytes) => bytes.len() <= MAX_DECOMPRESSED_BYTES,
        Err(_) => false,
    }
}

/// A state is well-formed and authentic iff [`bundle_fields_are_valid`] holds
/// and the signature verifies: `sig` decodes as a canonical `SignatureSet` and
/// `verify_exact(REQUIRED_ALGS, BUNDLE_DOMAIN, payload, sigs)` passes.
///
/// The cheap checks run first so a hostile peer cannot make a replica spend
/// Ed25519 time on a malformed record.
///
/// Note: the raw stored size cap ([`MAX_STATE_BYTES`]) is enforced by the
/// contract entry points (`validate_state` / `update_state`) on the bytes before
/// parsing; this function checks the structural/field caps.
pub fn bundle_is_valid(state: &PersonBundleState, parameters: &[u8]) -> bool {
    if state.sig.is_empty() || !bundle_fields_are_valid(state, parameters) {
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
        BUNDLE_DOMAIN,
        &bundle_signing_payload(state),
        &sigs,
    )
    .is_ok()
}

/// Whether `candidate` may replace `current` (both already individually valid
/// by [`bundle_is_valid`]). The whole LWW rule in one pure function:
///
/// - no state yet → any valid state starts it (first publish)
/// - byte-identical state → accepted as a no-op (a retry does not fail)
/// - otherwise `bundle_version` must STRICTLY increase; an equal version with
///   different content, or a replayed older version, is refused.
pub fn bundle_update_is_acceptable(
    current: Option<&PersonBundleState>,
    candidate: &PersonBundleState,
) -> bool {
    let Some(current) = current else {
        return true;
    };
    candidate == current || candidate.bundle_version > current.bundle_version
}

/// The contract instance id for a set of parameters: `base58(BLAKE3(code_hash ‖
/// parameters))`. This is the exact derivation the Freenet node performs
/// (`ContractInstanceId::from_params_and_code`), reproduced here so a caller
/// that only holds the code hash can compute the id without a node.
pub fn person_instance_id(code_hash: &[u8], parameters: &[u8]) -> String {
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

/// Encode a person box as the stored wire form: `b"EB1"` + brotli(JSON).
///
/// Deterministic: same state ⇒ same bytes (fixed quality/window, single
/// thread, no timestamps). Fails closed if the JSON exceeds
/// [`MAX_DECOMPRESSED_BYTES`] or the compressed output exceeds
/// [`MAX_STATE_BYTES`].
pub fn encode_state(state: &PersonBundleState) -> Result<Vec<u8>, ContractError> {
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

/// Decode person-box state bytes (`b"EB1"` + brotli JSON, or legacy raw JSON).
/// Empty bytes and `null` both mean "this instance has not been published to
/// yet", which is a valid (empty) state.
pub fn parse_person_bundle(bytes: &[u8]) -> Result<Option<PersonBundleState>, ContractError> {
    if bytes.is_empty() {
        return Ok(None);
    }
    let json = state_json(bytes)?;
    let parsed: Option<PersonBundleState> =
        serde_json::from_slice(&json).map_err(|e| ContractError::Deser(e.to_string()))?;
    Ok(parsed)
}

/// Decode an incoming update payload: a single state object (the normal delta)
/// or an array of them, plain JSON or `EB1` brotli JSON. `None` for an empty
/// payload.
#[cfg(feature = "freenet-main-contract")]
fn parse_candidates(bytes: &[u8]) -> Result<Vec<PersonBundleState>, ContractError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let json = state_json(bytes)?;
    if let Ok(list) = serde_json::from_slice::<Vec<PersonBundleState>>(&json) {
        return Ok(list);
    }
    let single: Option<PersonBundleState> =
        serde_json::from_slice(&json).map_err(|e| ContractError::Deser(e.to_string()))?;
    Ok(single.into_iter().collect())
}

/// Apply one payload slice to `next`. The raw-size cap is checked on the
/// borrowed slice BEFORE any copy or parse.
#[cfg(feature = "freenet-main-contract")]
fn apply_payload(
    bytes: &[u8],
    parameters: &[u8],
    next: &mut Option<PersonBundleState>,
) -> Result<(), ContractError> {
    if bytes.len() > MAX_DECOMPRESSED_BYTES {
        return Err(ContractError::InvalidDelta);
    }
    for candidate in parse_candidates(bytes)? {
        if !bundle_is_valid(&candidate, parameters) {
            return Err(ContractError::InvalidDelta);
        }
        if !bundle_update_is_acceptable(next.as_ref(), &candidate) {
            return Err(ContractError::InvalidDelta);
        }
        *next = Some(candidate);
    }
    Ok(())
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
impl ContractInterface for EnteiPersonContract {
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
        let bundle = parse_person_bundle(state.as_ref())?;
        Ok(match bundle {
            None => ValidateResult::Valid,
            Some(bundle) if bundle_is_valid(&bundle, parameters) => ValidateResult::Valid,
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
        let current = parse_person_bundle(state.as_ref())?;
        if let Some(current) = current.as_ref() {
            if !bundle_is_valid(current, parameters) {
                return Err(ContractError::InvalidState);
            }
        }

        let mut next = current.clone();
        for update in data {
            match update {
                UpdateData::State(s) => {
                    apply_payload(s.as_ref(), parameters, &mut next)?;
                }
                UpdateData::Delta(d) => {
                    apply_payload(d.as_ref(), parameters, &mut next)?;
                }
                UpdateData::StateAndDelta { state, delta } => {
                    apply_payload(state.as_ref(), parameters, &mut next)?;
                    apply_payload(delta.as_ref(), parameters, &mut next)?;
                }
                _ => {}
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

    /// Summary = the current `bundle_version` only, as 8 big-endian bytes (all
    /// zero when the instance has never been published to). A state-sized
    /// summary would defeat delta computation, which the stdlib forbids.
    fn summarize_state(
        _parameters: Parameters<'static>,
        state: State<'static>,
    ) -> Result<StateSummary<'static>, ContractError> {
        let version = parse_person_bundle(state.as_ref())?.map_or(0, |b| b.bundle_version);
        Ok(StateSummary::from(version.to_be_bytes().to_vec()))
    }

    /// Return the whole box only when it is newer than the requester's summary;
    /// otherwise an empty delta, which the network reads as "converged".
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
        let Some(bundle) = parse_person_bundle(state.as_ref())? else {
            return Ok(StateDelta::from(vec![]));
        };
        if bundle.bundle_version > known {
            return Ok(StateDelta::from(encode_state(&bundle)?));
        }
        Ok(StateDelta::from(vec![]))
    }
}
