//! Entei Freenet timeline contract — convergent P2P post + like grow-set (v3).
//!
//! One contract instance is the whole public timeline. Every peer publishes the
//! same contract key (derived from this code hash + empty parameters), so any
//! node can read, update, and gossip the timeline without a central server.
//!
//! ## v3 scope (docs/FREENET_SOCIAL_TIMELINE.md §10.15)
//!
//! v3 makes **replies** and **likes** shareable across devices:
//!
//! - a reply is a normal [`EnteiPost`] carrying `parent: Option<String>` (the
//!   parent post's canonical id); `None` / empty string = top-level post.
//!   The parent participates in the canonical id AND the signed payload, so a
//!   peer cannot re-parent a signed reply.
//! - a like is **not** a grow-set entry (an unlike has to be expressible), so
//!   each identity maintains ONE [`LikeSet`] (`{ author, liked_post_ids,
//!   updated_at, version, pubkey, sig }`) and replicas keep the newest record
//!   per author by last-write-wins. The PRIMARY LWW key is the monotonic
//!   `version` (not the client clock); `updated_at` is display metadata and
//!   only a secondary tie-break, so a skewed clock can neither freeze an
//!   identity nor let a far-future timestamp evict someone else.
//!
//! There is no backward compatibility with v2: the wire shape and the signing
//! domain changed, which rotates the contract key (BLAKE3 of the code hash).
//!
//! ## State
//!
//! State is one JSON object holding both sets:
//!
//! ```json
//! {
//!   "posts": [{
//!     "id":"<hex: blake3(author ‖ created_at_be ‖ len(parent) ‖ parent ‖ message)>",
//!     "author":"<base58(key_set_id(\"entei identity v1\", keys))>",
//!     "handle":"@yosia",
//!     "message":"...",
//!     "created_at":1730000000000,
//!     "parent":null,
//!     "pubkey":"<hex: VerifyingKeySet::to_bytes()>",
//!     "sig":"<hex: SignatureSet::to_bytes()>"
//!   }],
//!   "likes": [{
//!     "author":"<base58(key_set_id(\"entei identity v1\", keys))>",
//!     "liked_post_ids":["<64 lowercase hex canonical post id>", "..."],
//!     "updated_at":1730000000000,
//!     "version":1,
//!     "pubkey":"<hex: VerifyingKeySet::to_bytes()>",
//!     "sig":"<hex: SignatureSet::to_bytes()>"
//!   }]
//! }
//! ```
//!
//! `created_at` / `updated_at` are epoch **milliseconds** (what the client
//! sends). They are only compared with other timestamps for ordering, never
//! trusted as wall-clock truth.
//!
//! ## Delta
//!
//! A delta uses the SAME envelope as state, with either array omitted when
//! empty: `{"posts":[post]}` for one post/reply, `{"likes":[like_set]}` for one
//! like set. `validate_delta` applies the same validation and caps as
//! `validate_state` and fails closed on any invalid entry. One `update_state`
//! message may carry at most [`MAX_DELTAS_PER_UPDATE`] (128) absorbs
//! (`State`/`Delta` = 1, `StateAndDelta` = 2); over that the message is
//! rejected with [`ContractError::InvalidDelta`], which keeps the per-delta
//! size re-check from becoming quadratic.
//!
//! ## Convergence
//!
//! `update_state` is an idempotent commutative monoid over the post set and the
//! like-set map:
//!
//! 1. **posts**: dedup by `id` (deterministic winner `(created_at, author,
//!    message, parent, handle, sig, pubkey, comments_enabled)` when two bodies
//!    share an id — including a differing `handle`/`sig`/`comments_enabled`),
//!    sort by `(created_at, id)`
//!    descending. Nothing is ever pruned: a merge whose result exceeds
//!    [`MAX_POSTS`] entries fails closed ([`ContractError::InvalidState`]) and
//!    the previous state is kept.
//! 2. **likes**: dedup by `author` (LWW winner `(version, updated_at,
//!    liked_post_ids, sig)` — `version` is the primary key, a pure function of
//!    the two records), sort by `(version, updated_at, author)` descending.
//!    Same rule: nothing is pruned, over [`MAX_LIKE_SETS`] fails closed.
//! 3. **state size**: the canonical JSON state is capped at [`MAX_STATE_BYTES`]
//!    (512 KiB). A merge whose encoded result exceeds it fails closed with
//!    [`ContractError::InvalidState`] instead of dropping records.
//!
//! ## Sharding (parameters)
//!
//! One contract instance holds at most [`MAX_POSTS`] posts and [`MAX_LIKE_SETS`]
//! like sets (200 each) — that is the per-contract capacity. Horizontal scale
//! comes from **shard contracts**: the same code with different `parameters`
//! (an opaque UTF-8 shard label such as `"0"`, `"1"`, …, empty = default
//! shard) yields a different contract instance id, so a client can read/write
//! N shards and hold 200 × N posts while every shard stays a simple append-only
//! grow-set. The contract does not interpret `parameters` — each shard runs the
//! exact same validation — and the empty parameters value keeps working.
//!
//! `summarize_state` carries a content digest for each post AND each like set,
//! so `get_state_delta` also re-sends a record whose id matches but whose body
//! (e.g. a differing signed `handle`) does not.
//!
//! Order-independence and idempotence hold because both normalizations are
//! functions of the merged sets, not of arrival order.

use freenet_crypto::{key_set_id, AlgId, SignatureSet, VerifyingKeySet};
use freenet_stdlib::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Upper bound on posts (top-level + replies) stored in one contract instance
/// (one shard): 200. Over-cap merges are rejected fail-closed (nothing is
/// pruned; the previous state is kept). Horizontal scale is via shard
/// contracts (different `parameters`), not a larger per-contract window.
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
/// composer and this contract measure the same thing in the same unit.
pub const MAX_MESSAGE_BYTES: usize = 360;

/// Upper bound on an `author` string (the base58 key-set id), in UTF-8 bytes.
/// `key_set_id` is 32 bytes → 43–44 base58 characters, so 64 is generous.
pub const MAX_AUTHOR_BYTES: usize = 64;

/// Upper bound on a `handle` (the signed display name), in UTF-8 bytes.
pub const MAX_HANDLE_BYTES: usize = 64;

/// Upper bound on the hex-encoded verifying-key set (`pubkey`), in bytes.
pub const MAX_PUBKEY_HEX_BYTES: usize = 128;

/// Upper bound on the hex-encoded signature set (`sig`), in bytes.
pub const MAX_SIG_HEX_BYTES: usize = 512;

/// Length of a canonical post id in hex (`blake3` 32 bytes → 64 chars). A
/// reply's `parent` and every entry of a [`LikeSet::liked_post_ids`] must
/// match exactly this shape.
pub const MAX_PARENT_BYTES: usize = 64;

/// Upper bound on `liked_post_ids` entries in one [`LikeSet`]: 200.
/// Over-cap like sets are rejected fail-closed (`like_set_is_valid`).
pub const MAX_LIKES_PER_SET: usize = 200;

/// Upper bound on [`LikeSet`] entries stored in one contract instance (one
/// shard, one per identity): 200. Over-cap merges are rejected fail-closed
/// (nothing is pruned; the previous state is kept).
pub const MAX_LIKE_SETS: usize = 200;

/// Hard cap on the serialized state (and any single incoming delta/state
/// payload), in bytes: 512 KiB. Enforced fail-closed — `validate_state`
/// returns `Invalid`, `update_state` returns [`ContractError::InvalidState`]
/// (and keeps the previous state), `validate_delta` returns
/// [`ContractError::InvalidDelta`].
///
/// Size estimate: a typical signed post ≈ 560 B (`id` 64 hex, `author` 44
/// base58, short `handle`, ~100 B `message`, `pubkey` hex of a 38-byte Ed25519
/// `VerifyingKeySet` = 76, `sig` hex of a 70-byte `SignatureSet` = 140, JSON
/// field names/punctuation ≈ 110), so 200 posts ≈ 112 KiB; a like set with
/// 200 liked ids ≈ 14 KiB (`"<64 hex>",` = 68 B per id + ~380 B frame). A
/// pathological all-control-byte `message` (JSON escape up to 6×) can push
/// 200 posts toward ~560 KiB, so this byte cap can still bind before the entry
/// cap — and it too fails closed rather than dropping records.
pub const MAX_STATE_BYTES: usize = 512 * 1024;

/// Length of one canonical post id referenced by a [`LikeSet`], in bytes.
pub const MAX_LIKED_POST_ID_BYTES: usize = 64;

/// The signature algorithms this contract requires for every post and like set
/// (Ed25519 only). Raising this to a hybrid set is a deliberate wire change
/// that rotates the contract key (docs §10.2, §10.8).
pub const REQUIRED_ALGS: &[AlgId] = &[AlgId::ED25519];

/// Domain for the author id (`author = base58(key_set_id(this, keys))`).
pub const AUTHOR_DOMAIN: &[u8] = b"entei identity v1";

/// Domain for the post signature (see [`post_signing_payload`]). v3 adds the
/// reply `parent` field and the like-set collection, so the key rotates.
pub const POST_DOMAIN: &[u8] = b"entei timeline post v3";

/// Domain for the like-set signature (see [`like_set_signing_payload`]).
pub const LIKE_SET_DOMAIN: &[u8] = b"entei timeline likes v3";

/// One timeline post (or reply), exactly as it travels over the wire.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct EnteiPost {
    /// Canonical identity: hex of
    /// `blake3(author ‖ created_at_be ‖ u32be len(parent) ‖ parent ‖ message)`.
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
    /// Parent post's canonical id for a reply; `None` / empty string = top-level.
    #[serde(default)]
    pub parent: Option<String>,
    /// Per-post comment opt-in (docs/FREENET_ACTIVITY_AND_DECAY.md §3).
    ///
    /// DELIBERATELY NOT IN [`post_signing_payload`] / [`POST_DOMAIN`]: it is an
    /// optional, unsigned boolean (`#[serde(default)]`, missing = `false`), so a
    /// pre-existing v3 signature still verifies unchanged and other people's
    /// posts need no migration. The cost is that a peer could flip the flag —
    /// it only gates comment *display/submission*, so the blast radius is
    /// cosmetic. A reply (`parent` non-empty) must have `comments_enabled ==
    /// false`; [`post_is_valid`] rejects a reply with it set.
    #[serde(default)]
    pub comments_enabled: bool,
    /// Hex of `VerifyingKeySet::to_bytes()` (canonical encoding), at most
    /// [`MAX_PUBKEY_HEX_BYTES`] bytes.
    pub pubkey: String,
    /// Hex of `SignatureSet::to_bytes()` (canonical encoding) over
    /// [`post_signing_payload`], at most [`MAX_SIG_HEX_BYTES`] bytes.
    pub sig: String,
}

/// One identity's like state. Exactly one record per `author` is retained
/// (last-write-wins), because an unlike has to be expressible — a grow-set of
/// liked ids could never remove a like.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct LikeSet {
    /// Base58 identity id of the liker; the contract recomputes it from
    /// `pubkey` and rejects a mismatch, so nobody can overwrite another
    /// identity's like set.
    pub author: String,
    /// Canonical post ids this identity currently likes. Stored in strictly
    /// ascending order with no duplicates (canonical form); each id is 64
    /// lowercase hex chars. At most [`MAX_LIKES_PER_SET`] entries.
    pub liked_post_ids: Vec<String>,
    /// Unix epoch **milliseconds** of the last change. DISPLAY METADATA ONLY:
    /// the contract never uses it as the primary conflict key (a skewed clock
    /// must not freeze an identity or let a far-future timestamp win).
    pub updated_at: u64,
    /// Monotonic per-identity counter. PRIMARY LWW key, then `updated_at`,
    /// then `liked_post_ids` / `sig` as deterministic tie-breaks.
    pub version: u64,
    /// Hex of `VerifyingKeySet::to_bytes()`, at most [`MAX_PUBKEY_HEX_BYTES`].
    pub pubkey: String,
    /// Hex of `SignatureSet::to_bytes()` over [`like_set_signing_payload`].
    pub sig: String,
}

/// The contract state (and delta) envelope: both collections, either may be
/// empty. Missing arrays default to empty so a delta can carry only one side.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct TimelineState {
    #[serde(default)]
    pub posts: Vec<EnteiPost>,
    #[serde(default)]
    pub likes: Vec<LikeSet>,
}

/// The timeline contract. Stateless struct; all data lives in `State`.
pub struct EnteiTimelineContract;

/// Newest-first ordering: `created_at` descending, `id` descending as a total
/// tie-break (there is no monotonic clock inside a contract, so ties must be
/// broken by data). Replies and top-level posts share this order; the tree is
/// derived from `parent` links and each sibling list is ordered by this same
/// total order, so the tree layout is uniquely determined by the state.
fn newest_first(a: &EnteiPost, b: &EnteiPost) -> std::cmp::Ordering {
    b.created_at
        .cmp(&a.created_at)
        .then_with(|| b.id.cmp(&a.id))
}

/// The `parent` string used in canonicalization/signing: `None` and `Some("")`
/// are both the top level.
pub fn parent_id_of(parent: &Option<String>) -> &str {
    parent.as_deref().unwrap_or("")
}

/// True when `value` is a canonical post id shape: exactly 64 lowercase hex
/// characters.
pub fn is_canonical_post_id_hex(value: &str) -> bool {
    value.len() == MAX_LIKED_POST_ID_BYTES
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Deterministic winner when two post records share one `id` but differ in
/// body. Compares a total order over ALL record fields (`created_at`, `author`,
/// `message`, `parent`, `handle`, `sig`, `pubkey`, `comments_enabled`), so
/// every replica picks the same one regardless of which arrived first —
/// including the case where only the signed `handle` (or `sig`) differs, or
/// where only the unsigned `comments_enabled` flag differs (`false < true`).
///
/// `comments_enabled` is compared as a value (`false < true`), never verified —
/// it is outside the signature. The JS mirror (`postWins` / `wirePostWins` in
/// `apps/web/src/features/timeline/freenet-timeline.ts`) must compare it in the
/// SAME position, last, or replicas diverge on an id whose copies differ only
/// in the flag.
fn post_wins(candidate: &EnteiPost, current: &EnteiPost) -> bool {
    (
        candidate.created_at,
        &candidate.author,
        &candidate.message,
        parent_id_of(&candidate.parent),
        &candidate.handle,
        &candidate.sig,
        &candidate.pubkey,
        candidate.comments_enabled,
    ) > (
        current.created_at,
        &current.author,
        &current.message,
        parent_id_of(&current.parent),
        &current.handle,
        &current.sig,
        &current.pubkey,
        current.comments_enabled,
    )
}

/// LWW winner for two [`LikeSet`] records claiming the same `author`.
/// `version` is the PRIMARY key (monotonic per identity); `updated_at` is
/// display metadata and only the next tie-break, followed by `liked_post_ids`
/// and `sig`. A pure function of the two records, so replicas cannot diverge,
/// and a skewed/future client clock can neither block an update nor evict
/// another identity.
fn like_set_wins(candidate: &LikeSet, current: &LikeSet) -> bool {
    (
        candidate.version,
        candidate.updated_at,
        &candidate.liked_post_ids,
        &candidate.sig,
    ) > (
        current.version,
        current.updated_at,
        &current.liked_post_ids,
        &current.sig,
    )
}

/// Descending order for like sets: newest `(version, updated_at)` first, with
/// `author` as a total tie-break. Gives state a canonical, order-independent
/// serialization (no pruning).
fn like_newest_first(a: &LikeSet, b: &LikeSet) -> std::cmp::Ordering {
    b.version
        .cmp(&a.version)
        .then_with(|| b.updated_at.cmp(&a.updated_at))
        .then_with(|| b.author.cmp(&a.author))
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

fn push_len_prefixed(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    out.extend_from_slice(bytes);
}

/// The canonical post id:
/// `hex(blake3(author ‖ created_at_be ‖ u32be len(parent) ‖ parent ‖ message))`.
///
/// `parent` is `""` for a top-level post (both `None` and `Some("")` map to
/// it). The contract recomputes this for every post and rejects a mismatch, so
/// a peer cannot pick an id that does not commit to the author, timestamp,
/// parent and body — a reply cannot be re-parented under the same id.
pub fn canonical_post_id(author: &str, created_at: u64, parent: &str, message: &str) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(author.as_bytes());
    hasher.update(&created_at.to_be_bytes());
    hasher.update(&(parent.len() as u32).to_be_bytes());
    hasher.update(parent.as_bytes());
    hasher.update(message.as_bytes());
    hex_encode(hasher.finalize().as_bytes())
}

/// The canonical signing payload for a post (docs §10.3 / §10.15):
///
/// ```text
/// payload = u32be len(id)      || id
///         || u64be created_at
///         || u32be len(author)  || author
///         || u32be len(handle)  || handle
///         || u32be len(parent)  || parent      (empty for top-level)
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
    parent: &str,
    message: &str,
) -> Vec<u8> {
    let mut out = Vec::with_capacity(
        4 + id.len()
            + 8
            + 4
            + author.len()
            + 4
            + handle.len()
            + 4
            + parent.len()
            + 4
            + message.len(),
    );
    push_len_prefixed(&mut out, id.as_bytes());
    out.extend_from_slice(&created_at.to_be_bytes());
    push_len_prefixed(&mut out, author.as_bytes());
    push_len_prefixed(&mut out, handle.as_bytes());
    push_len_prefixed(&mut out, parent.as_bytes());
    push_len_prefixed(&mut out, message.as_bytes());
    out
}

/// The canonical signing payload for a [`LikeSet`]:
///
/// ```text
/// payload = u32be len(author)  || author
///         || u64be updated_at
///         || u64be version
///         || u32be len(liked_post_ids)
///         || for each id: u32be len(id) || id
/// ```
///
/// Same single source of truth as [`post_signing_payload`]: `src-tauri` signs
/// with it and the contract verifies with it.
pub fn like_set_signing_payload(
    author: &str,
    updated_at: u64,
    version: u64,
    liked_post_ids: &[String],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(
        4 + author.len() + 8 + 8 + 4 + liked_post_ids.iter().map(|id| 4 + id.len()).sum::<usize>(),
    );
    push_len_prefixed(&mut out, author.as_bytes());
    out.extend_from_slice(&updated_at.to_be_bytes());
    out.extend_from_slice(&version.to_be_bytes());
    out.extend_from_slice(&(liked_post_ids.len() as u32).to_be_bytes());
    for id in liked_post_ids {
        push_len_prefixed(&mut out, id.as_bytes());
    }
    out
}

/// The canonical id (content digest) of a [`LikeSet`]:
/// `hex(blake3("entei like-set digest v3" ‖ author ‖ updated_at_be ‖
/// version_be ‖ u32be count ‖ each len-prefixed liked id))`.
///
/// Used as the `summarize_state` fingerprint for like sets and as a unique
/// identity of one record; two records with different author/timestamp/version/
/// liked ids cannot share it.
pub fn canonical_like_set_id(
    author: &str,
    updated_at: u64,
    version: u64,
    liked_post_ids: &[String],
) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(b"entei like-set digest v3");
    hasher.update(author.as_bytes());
    hasher.update(&updated_at.to_be_bytes());
    hasher.update(&version.to_be_bytes());
    hasher.update(&(liked_post_ids.len() as u32).to_be_bytes());
    for id in liked_post_ids {
        hasher.update(&(id.len() as u32).to_be_bytes());
        hasher.update(id.as_bytes());
    }
    hex_encode(hasher.finalize().as_bytes())
}

/// Fingerprint of a concrete [`LikeSet`] (canonical id over its signed body).
pub fn like_set_digest(like_set: &LikeSet) -> String {
    canonical_like_set_id(
        &like_set.author,
        like_set.updated_at,
        like_set.version,
        &like_set.liked_post_ids,
    )
}

/// Content digest of a post record. The canonical `id` commits to
/// `author/created_at/parent/message` only, so two valid records can share an
/// id while differing in `handle`, `sig` or `comments_enabled`. This digest
/// covers every field that determines the winner, letting `summarize_state` /
/// `get_state_delta` detect such divergence.
///
/// The domain tag is `entei post digest v4`: it was bumped from v3 for
/// `comments_enabled` (an extra trailing byte) purely so the two digest
/// layouts are never confused on paper. (Digests are only ever compared
/// between replicas of the same WASM code, so the bump costs nothing; it is a
/// clarity/versioning bump, not a compatibility break.)
pub fn post_digest(post: &EnteiPost) -> String {
    let mut buf: Vec<u8> = Vec::new();
    buf.extend_from_slice(b"entei post digest v4");
    push_len_prefixed(&mut buf, post.id.as_bytes());
    buf.extend_from_slice(&post.created_at.to_be_bytes());
    push_len_prefixed(&mut buf, post.author.as_bytes());
    push_len_prefixed(&mut buf, post.handle.as_bytes());
    push_len_prefixed(&mut buf, post.message.as_bytes());
    push_len_prefixed(&mut buf, parent_id_of(&post.parent).as_bytes());
    push_len_prefixed(&mut buf, post.sig.as_bytes());
    push_len_prefixed(&mut buf, post.pubkey.as_bytes());
    buf.push(post.comments_enabled as u8);
    hex_encode(blake3::hash(&buf).as_bytes())
}

/// Sort and deduplicate liked post ids into canonical form. The ONLY
/// canonicalization of `liked_post_ids`: `src-tauri` signs with this and the
/// contract verifies that the list is already in this exact form.
pub fn canonicalize_liked_post_ids(
    ids: impl IntoIterator<Item = String>,
) -> Vec<String> {
    let mut out: Vec<String> = ids.into_iter().collect();
    out.sort();
    out.dedup();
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

fn parent_field_is_valid(post: &EnteiPost) -> bool {
    match post.parent.as_deref() {
        // `None` and `Some("")` are both a top-level post.
        None | Some("") => true,
        Some(parent) => {
            is_canonical_post_id_hex(parent) && parent.len() <= MAX_PARENT_BYTES && parent != post.id
        }
    }
}

/// A post is well-formed and authentic iff ALL of these hold (fail-closed):
///
/// 1. `pubkey` decodes as a canonical `VerifyingKeySet`;
/// 2. `author == base58(key_set_id("entei identity v1", keys))`;
/// 3. `sig` decodes as a canonical `SignatureSet` and
///    `verify_exact(REQUIRED_ALGS, POST_DOMAIN, payload, sigs)` passes;
/// 4. `id == canonical_post_id(author, created_at, parent, message)`;
/// 5. byte caps: `message <= 360`, `handle <= 64`, `author <= 64`,
///    `pubkey <= 128` hex chars, `sig <= 512` hex chars, all non-empty;
/// 6. `parent` is absent/empty OR a 64-lowercase-hex canonical post id that is
///    not the post's own id (a post cannot be its own parent);
/// 7. a reply (`parent` non-empty) must have `comments_enabled == false`
///    (docs/FREENET_ACTIVITY_AND_DECAY.md §3: replies do not carry the flag).
///
/// `comments_enabled` is NOT part of the signed payload, so it is checked as a
/// value only and cannot invalidate a pre-existing v3 signature.
///
/// The cheap checks run before any signature verification so a hostile peer
/// cannot make a replica spend Ed25519 time on a malformed post.
pub fn post_is_valid(post: &EnteiPost) -> bool {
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
    if !parent_field_is_valid(post) {
        return false;
    }
    let parent = parent_id_of(&post.parent);
    // Replies never carry the comment opt-in (docs §3). Checking it here keeps
    // both `validate_state` and `validate_delta` fail-closed on a reply that
    // claims `comments_enabled: true`.
    if !parent.is_empty() && post.comments_enabled {
        return false;
    }
    if post.id != canonical_post_id(&post.author, post.created_at, parent, &post.message) {
        return false;
    }
    let Some(keys) = decode_canonical_pubkey(&post.pubkey) else {
        return false;
    };
    if author_id_for_keys(&keys).as_deref() != Some(post.author.as_str()) {
        return false;
    }
    let Some(sigs) = decode_canonical_sig(&post.sig) else {
        return false;
    };
    let payload = post_signing_payload(
        &post.id,
        post.created_at,
        &post.author,
        &post.handle,
        parent,
        &post.message,
    );
    keys.verify_exact(REQUIRED_ALGS, POST_DOMAIN, &payload, &sigs)
        .is_ok()
}

/// A [`LikeSet`] is well-formed and authentic iff ALL of these hold
/// (fail-closed):
///
/// 1. `pubkey` decodes as a canonical `VerifyingKeySet`;
/// 2. `author == base58(key_set_id("entei identity v1", keys))` — a peer can
///    only ever write its OWN like set;
/// 3. `sig` decodes as a canonical `SignatureSet` and
///    `verify_exact(REQUIRED_ALGS, LIKE_SET_DOMAIN, payload, sigs)` passes;
/// 4. `liked_post_ids` has at most [`MAX_LIKES_PER_SET`] entries, every id is
///    a 64-lowercase-hex canonical post id, and the list is in strictly
///    ascending order (canonical form, no duplicates);
/// 5. byte caps: `author <= 64`, `pubkey <= 128` hex, `sig <= 512` hex, all
///    non-empty.
pub fn like_set_is_valid(like_set: &LikeSet) -> bool {
    if like_set.author.trim().is_empty() || like_set.author.len() > MAX_AUTHOR_BYTES {
        return false;
    }
    if like_set.pubkey.is_empty() || like_set.pubkey.len() > MAX_PUBKEY_HEX_BYTES {
        return false;
    }
    if like_set.sig.is_empty() || like_set.sig.len() > MAX_SIG_HEX_BYTES {
        return false;
    }
    if like_set.liked_post_ids.len() > MAX_LIKES_PER_SET {
        return false;
    }
    let mut previous: Option<&str> = None;
    for id in &like_set.liked_post_ids {
        if !is_canonical_post_id_hex(id) {
            return false;
        }
        if let Some(prev) = previous {
            // Strictly ascending == sorted + unique (canonical form).
            if prev >= id.as_str() {
                return false;
            }
        }
        previous = Some(id.as_str());
    }
    let Some(keys) = decode_canonical_pubkey(&like_set.pubkey) else {
        return false;
    };
    if author_id_for_keys(&keys).as_deref() != Some(like_set.author.as_str()) {
        return false;
    }
    let Some(sigs) = decode_canonical_sig(&like_set.sig) else {
        return false;
    };
    let payload = like_set_signing_payload(
        &like_set.author,
        like_set.updated_at,
        like_set.version,
        &like_set.liked_post_ids,
    );
    keys.verify_exact(REQUIRED_ALGS, LIKE_SET_DOMAIN, &payload, &sigs)
        .is_ok()
}

fn posts_are_valid(posts: &[EnteiPost]) -> bool {
    posts.len() <= MAX_POSTS && posts.iter().all(post_is_valid)
}

fn likes_are_valid(likes: &[LikeSet]) -> bool {
    likes.len() <= MAX_LIKE_SETS && likes.iter().all(like_set_is_valid)
}

/// Decode a state or delta envelope. Empty bytes decode to an empty state so
/// an uninitialized contract can be updated in place.
///
/// The v2 bare JSON array no longer decodes (the wire shape changed with the
/// v3 rotation; there is deliberately no grace period).
pub fn parse_state(bytes: &[u8]) -> Result<TimelineState, ContractError> {
    if bytes.is_empty() {
        return Ok(TimelineState::default());
    }
    serde_json::from_slice::<TimelineState>(bytes)
        .map_err(|e| ContractError::Deser(e.to_string()))
}

/// Validate delta bytes and return the entries. Same rules as
/// `validate_state`, applied to the incoming side. A single invalid or forged
/// entry fails the whole delta closed ([`ContractError::InvalidDelta`]) rather
/// than being silently dropped: a peer sending it is misbehaving, and dropping
/// would make two replicas disagree on what the delta meant. A delta larger
/// than [`MAX_STATE_BYTES`] is rejected before parsing (it could never merge
/// into a valid state anyway).
pub fn validate_delta(bytes: &[u8]) -> Result<TimelineState, ContractError> {
    if bytes.len() > MAX_STATE_BYTES {
        return Err(ContractError::InvalidDelta);
    }
    let state = parse_state(bytes)?;
    if !posts_are_valid(&state.posts) || !likes_are_valid(&state.likes) {
        return Err(ContractError::InvalidDelta);
    }
    Ok(state)
}

/// Canonical post merge: dedup by `id` (deterministic body winner), normalize
/// empty parents to `None`, sort newest-first. Pure and idempotent, so fold
/// order is irrelevant. **Never prunes**: if the merged set exceeds
/// [`MAX_POSTS`] entries the merge fails closed with
/// [`ContractError::InvalidState`] (the previous state is kept) instead of
/// silently dropping the oldest posts.
pub fn normalize_posts(
    posts: impl IntoIterator<Item = EnteiPost>,
) -> Result<Vec<EnteiPost>, ContractError> {
    let mut by_id: BTreeMap<String, EnteiPost> = BTreeMap::new();
    for mut post in posts {
        if matches!(post.parent.as_deref(), Some("")) {
            post.parent = None;
        }
        match by_id.get(&post.id) {
            Some(current) if !post_wins(&post, current) => {}
            _ => {
                by_id.insert(post.id.clone(), post);
            }
        }
    }
    let mut out: Vec<EnteiPost> = by_id.into_values().collect();
    out.sort_by(newest_first);
    if out.len() > MAX_POSTS {
        return Err(ContractError::InvalidState);
    }
    Ok(out)
}

/// Canonical like-set merge: LWW per `author` (one record per identity), sort
/// newest-first. Pure and idempotent. **Never prunes**: if the merged map
/// exceeds [`MAX_LIKE_SETS`] entries the merge fails closed with
/// [`ContractError::InvalidState`] (the previous state is kept).
pub fn normalize_likes(
    likes: impl IntoIterator<Item = LikeSet>,
) -> Result<Vec<LikeSet>, ContractError> {
    let mut by_author: BTreeMap<String, LikeSet> = BTreeMap::new();
    for like_set in likes {
        match by_author.get(&like_set.author) {
            Some(current) if !like_set_wins(&like_set, current) => {}
            _ => {
                by_author.insert(like_set.author.clone(), like_set);
            }
        }
    }
    let mut out: Vec<LikeSet> = by_author.into_values().collect();
    out.sort_by(like_newest_first);
    if out.len() > MAX_LIKE_SETS {
        return Err(ContractError::InvalidState);
    }
    Ok(out)
}

/// Canonical whole-state merge (posts and like sets independently). Fails
/// closed if either collection exceeds its entry cap.
pub fn normalize_state(state: TimelineState) -> Result<TimelineState, ContractError> {
    Ok(TimelineState {
        posts: normalize_posts(state.posts)?,
        likes: normalize_likes(state.likes)?,
    })
}

fn encode_state(state: &TimelineState) -> Result<Vec<u8>, ContractError> {
    serde_json::to_vec(state).map_err(|e| ContractError::Deser(e.to_string()))
}

/// Entry cap on the number of `UpdateData` absorbs handled in ONE
/// `update_state` message: 128. Each message is validated per delta, and each
/// absorbed delta re-checks the encoded state size, so an unbounded number of
/// tiny deltas in one message would make the merge quadratic (N normalizations
/// over a growing state). Over this cap the message is rejected fail-closed
/// with [`ContractError::InvalidDelta`] (a peer sending hundreds of update
/// entries in one message is misbehaving). A `StateAndDelta` counts as two
/// (state + delta).
pub const MAX_DELTAS_PER_UPDATE: usize = 128;

/// Absorb one validated delta into `merged` and re-check the byte budget
/// IMMEDIATELY: normalize (dedup/sort, fail-closed over the entry caps) and
/// reject as soon as the encoded state exceeds [`MAX_STATE_BYTES`].
///
/// Without this guard a single `update_state` call could chain an unbounded
/// number of ≤ 512 KiB deltas and only be rejected after the whole working set
/// had already been materialized. The check is per-delta but applied to the
/// *normalized* state, so its verdict is identical to the final check ("a
/// merge whose result exceeds the cap fails closed") — it just fails early.
fn absorb_delta(
    merged: &mut TimelineState,
    delta: TimelineState,
) -> Result<(), ContractError> {
    let next = TimelineState {
        posts: std::mem::take(&mut merged.posts)
            .into_iter()
            .chain(delta.posts)
            .collect(),
        likes: std::mem::take(&mut merged.likes)
            .into_iter()
            .chain(delta.likes)
            .collect(),
    };
    let normalized = normalize_state(next)?;
    if encode_state(&normalized)?.len() > MAX_STATE_BYTES {
        return Err(ContractError::InvalidState);
    }
    *merged = normalized;
    Ok(())
}

/// Summary of the state: `(id, digest)` for every post + `(author, digest)` for
/// every like set. A state-sized summary would defeat delta computation, which
/// the stdlib explicitly forbids.
#[derive(Serialize, Deserialize, Default)]
struct RecordSummary {
    id: String,
    digest: String,
}

#[derive(Serialize, Deserialize, Default)]
struct TimelineSummary {
    posts: Vec<RecordSummary>,
    likes: Vec<RecordSummary>,
}

fn parse_summary(bytes: &[u8]) -> Result<TimelineSummary, ContractError> {
    if bytes.is_empty() {
        return Ok(TimelineSummary::default());
    }
    serde_json::from_slice::<TimelineSummary>(bytes)
        .map_err(|e| ContractError::Deser(e.to_string()))
}

#[contract]
impl ContractInterface for EnteiTimelineContract {
    fn validate_state(
        _parameters: Parameters<'static>,
        state: State<'static>,
        _related: RelatedContracts<'static>,
    ) -> Result<ValidateResult, ContractError> {
        // `_parameters` is the optional shard label (see module docs): every
        // shard instance validates identically, so it is not read here.
        let bytes = state.as_ref();
        // An unwritten contract has no state yet; that is valid, not an error.
        if bytes.is_empty() {
            return Ok(ValidateResult::Valid);
        }
        // Size cap first (cheap, before parsing): a state over 512 KiB is invalid.
        if bytes.len() > MAX_STATE_BYTES {
            return Ok(ValidateResult::Invalid);
        }
        let decoded = parse_state(bytes)?;
        if !posts_are_valid(&decoded.posts) || !likes_are_valid(&decoded.likes) {
            return Ok(ValidateResult::Invalid);
        }
        // Uniqueness is what `update_state` guarantees by dedup; enforcing it
        // here keeps the two halves of the contract agreeing on "valid state".
        let mut seen_posts = std::collections::HashSet::with_capacity(decoded.posts.len());
        for post in &decoded.posts {
            if !seen_posts.insert(post.id.as_str()) {
                return Ok(ValidateResult::Invalid);
            }
        }
        let mut seen_authors = std::collections::HashSet::with_capacity(decoded.likes.len());
        for like_set in &decoded.likes {
            if !seen_authors.insert(like_set.author.as_str()) {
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
        if state.as_ref().len() > MAX_STATE_BYTES {
            return Err(ContractError::InvalidState);
        }
        let mut merged = parse_state(state.as_ref())?;
        if !posts_are_valid(&merged.posts) || !likes_are_valid(&merged.likes) {
            return Err(ContractError::InvalidState);
        }

        // Cheap pre-loop guard: an unbounded chain of tiny deltas would make the
        // per-delta size re-check quadratic. Reject the whole message up front.
        let absorbs: usize = data
            .iter()
            .map(|update| match update {
                UpdateData::State(_) | UpdateData::Delta(_) => 1,
                UpdateData::StateAndDelta { .. } => 2,
                _ => 0,
            })
            .sum();
        if absorbs > MAX_DELTAS_PER_UPDATE {
            return Err(ContractError::InvalidDelta);
        }

        for update in data {
            // Related-contract variants carry no timeline data; this contract
            // has no dependencies, so ignoring them is correct rather than lossy.
            match update {
                UpdateData::State(s) => {
                    let delta = validate_delta(s.as_ref())?;
                    absorb_delta(&mut merged, delta)?;
                }
                UpdateData::Delta(d) => {
                    let delta = validate_delta(d.as_ref())?;
                    absorb_delta(&mut merged, delta)?;
                }
                UpdateData::StateAndDelta { state, delta } => {
                    let from_state = validate_delta(state.as_ref())?;
                    let from_delta = validate_delta(delta.as_ref())?;
                    absorb_delta(&mut merged, from_state)?;
                    absorb_delta(&mut merged, from_delta)?;
                }
                _ => {}
            }
        }

        // Entry caps are checked inside `normalize_state` (fail-closed, nothing
        // pruned); the encoded byte budget is checked here the same way. On
        // either rejection the caller keeps the previous state untouched.
        let normalized = normalize_state(merged)?;
        let encoded = encode_state(&normalized)?;
        if encoded.len() > MAX_STATE_BYTES {
            return Err(ContractError::InvalidState);
        }
        let new_state = State::from(encoded);
        Ok(UpdateModification::valid(new_state))
    }

    /// Summary = `(id, digest)` for every post and `(author, digest)` for every
    /// like set (a few thousand bytes at most) instead of the state itself.
    fn summarize_state(
        _parameters: Parameters<'static>,
        state: State<'static>,
    ) -> Result<StateSummary<'static>, ContractError> {
        let decoded = parse_state(state.as_ref())?;
        let mut posts: Vec<RecordSummary> = decoded
            .posts
            .iter()
            .map(|post| RecordSummary {
                id: post.id.clone(),
                digest: post_digest(post),
            })
            .collect();
        posts.sort_by(|a, b| a.id.cmp(&b.id));
        posts.dedup_by(|a, b| a.id == b.id && a.digest == b.digest);
        let mut likes: Vec<RecordSummary> = decoded
            .likes
            .iter()
            .map(|like_set| RecordSummary {
                id: like_set.author.clone(),
                digest: like_set_digest(like_set),
            })
            .collect();
        likes.sort_by(|a, b| a.id.cmp(&b.id));
        let summary = TimelineSummary { posts, likes };
        let bytes =
            serde_json::to_vec(&summary).map_err(|e| ContractError::Deser(e.to_string()))?;
        Ok(StateSummary::from(bytes))
    }

    /// `state_delta_from_request`: return only the posts and like sets the
    /// requester's summary does not name (or holds a different content digest
    /// of). An up-to-date peer gets a literally empty delta (zero bytes), which
    /// the network reads as "converged".
    fn get_state_delta(
        _parameters: Parameters<'static>,
        state: State<'static>,
        summary: StateSummary<'static>,
    ) -> Result<StateDelta<'static>, ContractError> {
        let decoded = parse_state(state.as_ref())?;
        let known = parse_summary(summary.as_ref())?;
        let known_posts: std::collections::HashMap<String, String> = known
            .posts
            .into_iter()
            .map(|item| (item.id, item.digest))
            .collect();
        let known_likes: std::collections::HashMap<String, String> = known
            .likes
            .into_iter()
            .map(|item| (item.id, item.digest))
            .collect();
        let missing_posts: Vec<EnteiPost> = decoded
            .posts
            .into_iter()
            .filter(|post| {
                known_posts.get(&post.id).map(String::as_str)
                    != Some(post_digest(post).as_str())
            })
            .collect();
        let missing_likes: Vec<LikeSet> = decoded
            .likes
            .into_iter()
            .filter(|like_set| {
                known_likes.get(&like_set.author).map(String::as_str)
                    != Some(like_set_digest(like_set).as_str())
            })
            .collect();
        if missing_posts.is_empty() && missing_likes.is_empty() {
            return Ok(StateDelta::from(vec![]));
        }
        let delta = TimelineState {
            posts: missing_posts,
            likes: missing_likes,
        };
        Ok(StateDelta::from(encode_state(&delta)?))
    }
}
