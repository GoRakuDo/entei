//! Entei Freenet timeline contract — convergent P2P post grow-set.
//!
//! One contract instance is the whole public timeline. Every peer publishes the
//! same contract key (derived from this code hash + empty parameters), so any
//! node can read, update, and gossip the timeline without a central server.
//!
//! ## State
//!
//! State is a bare JSON array of [`EnteiPost`] — newest-first, at most
//! [`MAX_POSTS`] entries:
//!
//! ```json
//! [{
//!   "id":"<hex: blake3(author || created_at_be || message)>",
//!   "author":"<base58(key_set_id(\"entei identity v1\", keys))>",
//!   "handle":"@yosia",
//!   "message":"...",
//!   "created_at":1730000000000,
//!   "pubkey":"<hex: VerifyingKeySet::to_bytes()>",
//!   "sig":"<hex: SignatureSet::to_bytes()>"
//! }]
//! ```
//!
//! `created_at` is epoch **milliseconds** (what the client sends and what
//! `TimelinePost.createdAt` holds). The number is only ever compared with other
//! `created_at` values, so the unit matters for ordering humans expect, not for
//! trust: any consistent unit would converge, but milliseconds is the one on the
//! wire. (An earlier revision of this doc said "seconds" while the client sent
//! milliseconds; the code was always milliseconds and the doc was wrong.)
//!
//! ## Identity (docs/FREENET_SOCIAL_TIMELINE.md §10.3)
//!
//! Every post carries its author's verifying-key set (`pubkey`, hex) and a
//! signature over the canonical payload built by [`post_signing_payload`]
//! (`sig`, hex). `author` is no longer a free-form name: it is the base58 of
//! [`freenet_crypto::key_set_id`] over the `b"entei identity v1"` domain, so the
//! contract can recompute it from `pubkey` and reject a mismatch. The display
//! name lives in the signed `handle` field.
//!
//! [`post_signing_payload`] is the ONE canonicalization: the contract verifies
//! with it and `src-tauri` signs with it, so the two can never disagree (the
//! JS layer never builds a payload itself).
//!
//! ## Delta
//!
//! A delta is either a single post object or an array of posts (`parse_posts`
//! accepts both, so a full-state sync and a one-post delta share one code path).
//! A delta that carries a post without the signature fields (the old v1 wire
//! format) fails to deserialize and is rejected — there is no grace period,
//! because adding the signature rotates the contract key anyway.
//!
//! ## Convergence
//!
//! `update_state` is an idempotent commutative monoid over the post set:
//!
//! 1. **dedup by `id`** (grow-set, like Raven's `user-shard`);
//! 2. when two *different* bodies claim the same `id`, the winner is chosen by
//!    the total order `(created_at, author, message)` — a pure function of the
//!    two records, never of arrival order, so replicas cannot diverge;
//! 3. sort by `(created_at, id)` descending and truncate to [`MAX_POSTS`].
//!
//! Order-independence and idempotence hold because steps 1–3 are all functions
//! of the merged *set*, not of the sequence it was folded in.

// MSVC prints "Creating library … .dll.lib / .dll.exp" for the cdylib
// artifact; Rust surfaces that stdout as a warning. Informational only.
#![allow(linker_messages)]

use freenet_crypto::{key_set_id, AlgId, SignatureSet, VerifyingKeySet};
use freenet_stdlib::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Retention window: the newest N posts survive. Raven's user-shard policy
/// (~200) applied to a single shared timeline.
pub const MAX_POSTS: usize = 200;

/// Upper bound on a post body, in UTF-8 **bytes**.
///
/// Why bytes and not characters: this is a size limit on what every replica has
/// to store and gossip, and bytes are what cost memory and bandwidth. A
/// character limit would let one peer's 360 CJK characters (1 080 bytes) occupy
/// three times the space of another's 360 ASCII ones.
///
/// `360` is the client's per-post budget too
/// (`TIMELINE_POST_MAX_BYTES` in `apps/web/src/features/timeline/`), so the
/// composer and this contract measure the same thing in the same unit: a post
/// the author can finish writing is exactly a post the network stores. The
/// client still truncates to this byte budget before publishing (see
/// `normalizePost`), so a normal post never reaches the rejection path; the
/// limit exists to bound a hostile or buggy peer, not to police the composer.
pub const MAX_MESSAGE_BYTES: usize = 360;

/// Upper bound on an `author` string (the base58 key-set id), in UTF-8 bytes.
/// `key_set_id` is 32 bytes → 43–44 base58 characters, so 64 is generous.
pub const MAX_AUTHOR_BYTES: usize = 64;

/// Upper bound on a `handle` (the signed display name), in UTF-8 bytes.
pub const MAX_HANDLE_BYTES: usize = 64;

/// Upper bound on the hex-encoded verifying-key set (`pubkey`), in bytes.
/// Ed25519 alone is 38 bytes → 76 hex chars; 128 leaves room for the tagged
/// encoding's header without letting a peer stuff arbitrary bytes into state.
pub const MAX_PUBKEY_HEX_BYTES: usize = 128;

/// Upper bound on the hex-encoded signature set (`sig`), in bytes.
/// Ed25519 alone is 70 bytes → 140 hex chars; 512 leaves headroom for a future
/// hybrid (Ed25519 + ML-DSA-65 is 3,385 bytes, which a rotation would raise
/// this cap for along with [`REQUIRED_ALGS`]).
pub const MAX_SIG_HEX_BYTES: usize = 512;

/// The signature algorithms this contract requires for every post (v1: Ed25519
/// only). Raising this to a hybrid set is a deliberate wire change that rotates
/// the contract key (docs §10.2, §10.8).
pub const REQUIRED_ALGS: &[AlgId] = &[AlgId::ED25519];

/// Domain for the author id (`author = base58(key_set_id(this, keys))`).
pub const AUTHOR_DOMAIN: &[u8] = b"entei identity v1";

/// Domain for the post signature (see [`post_signing_payload`]).
///
/// v2 rotates the contract key (BLAKE3(code_hash) is baked into the instance
/// id): the v1 timeline accumulated a debug probe post, and a grow-set contract
/// has no delete operation, so v2 is a fresh, empty timeline that accepts only
/// re-signed posts.
pub const POST_DOMAIN: &[u8] = b"entei timeline post v2";

/// One timeline post, exactly as it travels over the wire.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct EnteiPost {
    /// Canonical identity: hex of `blake3(author ‖ created_at_be ‖ message)`.
    /// Derived by [`canonical_post_id`] — the contract recomputes it and
    /// rejects anything else, so two peers can never disagree on a post's id.
    pub id: String,
    /// Base58 of `key_set_id(b"entei identity v1", keys)`, at most
    /// [`MAX_AUTHOR_BYTES`] UTF-8 bytes. Authenticated: the contract recomputes
    /// it from `pubkey` and rejects a mismatch.
    pub author: String,
    /// Display handle (signed, but self-declared), at most [`MAX_HANDLE_BYTES`]
    /// UTF-8 bytes.
    pub handle: String,
    /// Post body, at most [`MAX_MESSAGE_BYTES`] UTF-8 bytes.
    pub message: String,
    /// Unix epoch **milliseconds** (client clock). Used only for ordering, never
    /// for trust.
    pub created_at: u64,
    /// Hex of `VerifyingKeySet::to_bytes()` (canonical encoding), at most
    /// [`MAX_PUBKEY_HEX_BYTES`] bytes.
    pub pubkey: String,
    /// Hex of `SignatureSet::to_bytes()` (canonical encoding) over
    /// [`post_signing_payload`], at most [`MAX_SIG_HEX_BYTES`] bytes.
    pub sig: String,
}

/// The timeline contract. Stateless struct; all data lives in `State`.
pub struct EnteiTimelineContract;

/// Newest-first ordering: `created_at` descending, `id` descending as a total
/// tie-break (there is no monotonic clock inside a contract, so ties must be
/// broken by data).
fn newest_first(a: &EnteiPost, b: &EnteiPost) -> std::cmp::Ordering {
    b.created_at
        .cmp(&a.created_at)
        .then_with(|| b.id.cmp(&a.id))
}

/// Deterministic winner when two records share one `id` but differ in body.
/// Compares a total order over the records themselves, so every replica picks
/// the same one regardless of which arrived first.
fn post_wins(candidate: &EnteiPost, current: &EnteiPost) -> bool {
    (candidate.created_at, &candidate.author, &candidate.message)
        > (current.created_at, &current.author, &current.message)
}

const BASE58_ALPHABET: &[u8; 58] =
    b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/// Base58 (Bitcoin alphabet) encode — the same alphabet the Freenet node uses
/// for contract ids. Self-contained (20 lines) rather than a new dependency:
/// the contract graph stays exactly what `Cargo.lock` pins.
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

/// Lowercase (or uppercase) hex decode; `None` on odd length or non-hex bytes.
fn hex_decode(text: &str) -> Option<Vec<u8>> {
    if text.len() % 2 != 0 {
        return None;
    }
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks_exact(2) {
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

/// The canonical post id: hex of `blake3(author ‖ created_at_be ‖ message)`.
///
/// `created_at` is 8 big-endian bytes. The contract recomputes this for every
/// post and rejects a mismatch, so a peer cannot pick an id that does not
/// commit to the author, timestamp, and body.
pub fn canonical_post_id(author: &str, created_at: u64, message: &str) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(author.as_bytes());
    hasher.update(&created_at.to_be_bytes());
    hasher.update(message.as_bytes());
    hex_encode(hasher.finalize().as_bytes())
}

/// The canonical signing payload for a post (docs §10.3):
///
/// ```text
/// payload = u32be len(id)      || id
///         || u64be created_at
///         || u32be len(author)  || author
///         || u32be len(handle)  || handle
///         || u32be len(message) || message
/// ```
///
/// The single source of truth for both sides: `src-tauri` signs exactly these
/// bytes and the contract verifies exactly these bytes. The JS layer never
/// builds a payload.
///
/// `pubkey` is deliberately not in the payload: the contract recomputes
/// `author` from the key set, so swapping the key set changes `author` (which
/// is in the payload) and breaks the signature.
pub fn post_signing_payload(
    id: &str,
    created_at: u64,
    author: &str,
    handle: &str,
    message: &str,
) -> Vec<u8> {
    let mut out = Vec::with_capacity(
        4 + id.len() + 8 + 4 + author.len() + 4 + handle.len() + 4 + message.len(),
    );
    fn push(out: &mut Vec<u8>, bytes: &[u8]) {
        out.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
        out.extend_from_slice(bytes);
    }
    push(&mut out, id.as_bytes());
    out.extend_from_slice(&created_at.to_be_bytes());
    push(&mut out, author.as_bytes());
    push(&mut out, handle.as_bytes());
    push(&mut out, message.as_bytes());
    out
}

/// The `author` id for a verifying-key set: base58 of
/// `key_set_id(b"entei identity v1", keys)`. `None` only if the domain were
/// invalid (it never is — this is a constant).
pub fn author_id_for_keys(keys: &VerifyingKeySet) -> Option<String> {
    key_set_id(AUTHOR_DOMAIN, keys)
        .ok()
        .map(|id| base58_encode(&id))
}

/// A post is well-formed and authentic iff ALL of these hold (fail-closed):
///
/// 1. `pubkey` decodes as a canonical `VerifyingKeySet`;
/// 2. `author == base58(key_set_id("entei identity v1", keys))`;
/// 3. `sig` decodes as a canonical `SignatureSet` and
///    `verify_exact(REQUIRED_ALGS, POST_DOMAIN, payload, sigs)` passes;
/// 4. `id == canonical_post_id(author, created_at, message)`;
/// 5. byte caps: `message <= 360`, `handle <= 64`, `author <= 64`,
///    `pubkey <= 128` hex chars, `sig <= 512` hex chars, all non-empty;
/// 6. the id is non-empty (implied by 4) and the body/handle are non-empty.
///
/// The cheap checks run before any signature verification so a hostile peer
/// cannot make a replica spend Ed25519 time on a malformed post.
pub fn post_is_valid(post: &EnteiPost) -> bool {
    // 5/6 — cheap structural checks first.
    if post.id.trim().is_empty() {
        return false;
    }
    let author = post.author.trim();
    let handle = post.handle.trim();
    let message = post.message.trim();
    if author.is_empty() || post.author.len() > MAX_AUTHOR_BYTES {
        return false;
    }
    if handle.is_empty() || post.handle.len() > MAX_HANDLE_BYTES {
        return false;
    }
    if message.is_empty() || post.message.len() > MAX_MESSAGE_BYTES {
        return false;
    }
    if post.pubkey.is_empty() || post.pubkey.len() > MAX_PUBKEY_HEX_BYTES {
        return false;
    }
    if post.sig.is_empty() || post.sig.len() > MAX_SIG_HEX_BYTES {
        return false;
    }
    // 4 — canonical id.
    if post.id != canonical_post_id(&post.author, post.created_at, &post.message) {
        return false;
    }
    // 1 — pubkey decodes and re-encodes to the same canonical hex.
    let Some(pubkey_bytes) = hex_decode(&post.pubkey) else {
        return false;
    };
    let Ok(keys) = VerifyingKeySet::from_bytes(&pubkey_bytes) else {
        return false;
    };
    if hex_encode(&keys.to_bytes()) != post.pubkey {
        return false;
    }
    // 2 — author is the key-set id.
    if author_id_for_keys(&keys).as_deref() != Some(post.author.as_str()) {
        return false;
    }
    // 3 — signature decodes canonically and verifies exactly.
    let Some(sig_bytes) = hex_decode(&post.sig) else {
        return false;
    };
    let Ok(sigs) = SignatureSet::from_bytes(&sig_bytes) else {
        return false;
    };
    if hex_encode(&sigs.to_bytes()) != post.sig {
        return false;
    }
    let payload = post_signing_payload(
        &post.id,
        post.created_at,
        &post.author,
        &post.handle,
        &post.message,
    );
    keys.verify_exact(REQUIRED_ALGS, POST_DOMAIN, &payload, &sigs)
        .is_ok()
}

fn posts_are_valid(posts: &[EnteiPost]) -> bool {
    posts.len() <= MAX_POSTS && posts.iter().all(post_is_valid)
}

/// Decode post bytes. Accepts a JSON array (state / batched delta) or a single
/// JSON object (the one-post delta the client sends). Empty bytes decode to an
/// empty set so an uninitialized contract can be updated in place.
///
/// A post missing any signature field (the old v1 wire format) fails to
/// deserialize and therefore rejects the whole delta (`ContractError::Deser`) —
/// deliberately no grace period: the signature change rotates the contract key.
pub fn parse_posts(bytes: &[u8]) -> Result<Vec<EnteiPost>, ContractError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    if let Ok(posts) = serde_json::from_slice::<Vec<EnteiPost>>(bytes) {
        return Ok(posts);
    }
    let single: EnteiPost =
        serde_json::from_slice(bytes).map_err(|e| ContractError::Deser(e.to_string()))?;
    Ok(vec![single])
}

/// Validate delta bytes (a post object or a post array) and return the posts.
/// Same rules as `validate_state`, applied to the incoming side. A single
/// invalid or forged post fails the whole delta closed
/// ([`ContractError::InvalidDelta`]) rather than being silently dropped: a peer
/// sending it is misbehaving, and dropping would make two replicas disagree on
/// what the delta meant.
pub fn validate_delta(bytes: &[u8]) -> Result<Vec<EnteiPost>, ContractError> {
    let posts = parse_posts(bytes)?;
    if !posts_are_valid(&posts) {
        return Err(ContractError::InvalidDelta);
    }
    Ok(posts)
}

/// Canonical merge: dedup by `id` (deterministic body winner), sort newest-first,
/// truncate to [`MAX_POSTS`]. Pure and idempotent, so fold order is irrelevant.
pub fn normalize_posts(posts: impl IntoIterator<Item = EnteiPost>) -> Vec<EnteiPost> {
    let mut by_id: BTreeMap<String, EnteiPost> = BTreeMap::new();
    for post in posts {
        match by_id.get(&post.id) {
            Some(current) if !post_wins(&post, current) => {}
            _ => {
                by_id.insert(post.id.clone(), post);
            }
        }
    }
    let mut out: Vec<EnteiPost> = by_id.into_values().collect();
    out.sort_by(newest_first);
    out.truncate(MAX_POSTS);
    out
}

fn encode(posts: &[EnteiPost]) -> Result<Vec<u8>, ContractError> {
    serde_json::to_vec(posts).map_err(|e| ContractError::Deser(e.to_string()))
}

#[contract]
impl ContractInterface for EnteiTimelineContract {
    fn validate_state(
        _parameters: Parameters<'static>,
        state: State<'static>,
        _related: RelatedContracts<'static>,
    ) -> Result<ValidateResult, ContractError> {
        let bytes = state.as_ref();
        // An unwritten contract has no state yet; that is valid, not an error.
        if bytes.is_empty() {
            return Ok(ValidateResult::Valid);
        }
        let posts = parse_posts(bytes)?;
        if !posts_are_valid(&posts) {
            return Ok(ValidateResult::Invalid);
        }
        // Uniqueness is what `update_state` guarantees by dedup; enforcing it
        // here keeps the two halves of the contract agreeing on "valid state".
        let mut seen = std::collections::HashSet::with_capacity(posts.len());
        for post in &posts {
            if !seen.insert(post.id.as_str()) {
                return Ok(ValidateResult::Invalid);
            }
        }
        Ok(ValidateResult::Valid)
    }

    fn update_state(
        _parameters: Parameters<'static>,
        state: State<'static>,
        data: Vec<UpdateData<'static>>,
    ) -> Result<UpdateModification<'static>, ContractError> {
        let mut posts = parse_posts(state.as_ref())?;
        if !posts_are_valid(&posts) {
            return Err(ContractError::InvalidState);
        }

        for update in data {
            // Related-contract variants carry no timeline data; this contract
            // has no dependencies, so ignoring them is correct rather than lossy.
            match update {
                UpdateData::State(s) => posts.extend(validate_delta(s.as_ref())?),
                UpdateData::Delta(d) => posts.extend(validate_delta(d.as_ref())?),
                UpdateData::StateAndDelta { state, delta } => {
                    posts.extend(validate_delta(state.as_ref())?);
                    posts.extend(validate_delta(delta.as_ref())?);
                }
                _ => {}
            }
        }

        let merged = normalize_posts(posts);
        let new_state = State::from(encode(&merged)?);
        Ok(UpdateModification::valid(new_state))
    }

    /// Summary = the sorted list of post ids (a few thousand bytes at most)
    /// instead of the state itself. A state-sized summary would defeat delta
    /// computation, which the stdlib explicitly forbids.
    fn summarize_state(
        _parameters: Parameters<'static>,
        state: State<'static>,
    ) -> Result<StateSummary<'static>, ContractError> {
        let posts = parse_posts(state.as_ref())?;
        let mut ids: Vec<&str> = posts.iter().map(|p| p.id.as_str()).collect();
        ids.sort_unstable();
        ids.dedup();
        let bytes = serde_json::to_vec(&ids).map_err(|e| ContractError::Deser(e.to_string()))?;
        Ok(StateSummary::from(bytes))
    }

    /// `state_delta_from_request`: return only the posts the requester's summary
    /// does not name. An up-to-date peer gets a literally empty delta (zero
    /// bytes), which the network reads as "converged".
    fn get_state_delta(
        _parameters: Parameters<'static>,
        state: State<'static>,
        summary: StateSummary<'static>,
    ) -> Result<StateDelta<'static>, ContractError> {
        let posts = parse_posts(state.as_ref())?;
        let known: Vec<String> = if summary.as_ref().is_empty() {
            Vec::new()
        } else {
            serde_json::from_slice(summary.as_ref())
                .map_err(|e| ContractError::Deser(e.to_string()))?
        };
        let known: std::collections::HashSet<String> = known.into_iter().collect();
        let missing: Vec<EnteiPost> = posts
            .into_iter()
            .filter(|post| !known.contains(&post.id))
            .collect();
        if missing.is_empty() {
            return Ok(StateDelta::from(vec![]));
        }
        Ok(StateDelta::from(encode(&missing)?))
    }
}
