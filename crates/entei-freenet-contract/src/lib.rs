//! Entei Freenet timeline chunk contract — one contract per UTC time chunk.
//!
//! See `docs/FREENET_DAILY_TIMELINE.md`. One contract instance = one timeline
//! chunk identified by a UTC start timestamp label in `parameters`
//! (`"YYYY-MM-DD HH:MM:SS.MS"`, 23 ASCII bytes, space separator, e.g.
//! `"2026-12-26 00:00:00.000"`). A separate Board contract (one per day) will
//! list the chunk labels that belong to that day; this contract does not know
//! about the Board. There are no shard contracts: a chunk is a single
//! instance, sized by state bytes rather than an arbitrary record count.
//!
//! ## Parameters (chunk label)
//!
//! `parameters` MUST match the label shape
//! `^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$` (23 ASCII bytes;
//! separator is a single space only). Only this **shape** is validated — not
//! "every label is accepted" and not calendar-range checking either.
//! Malformed parameters are rejected (`validate_state` → `Invalid`,
//! `update_state` → `InvalidUpdate`). Different labels yield different
//! instance ids from the same WASM code.
//!
//! **Client responsibility (not enforceable here):** a deterministic WASM
//! contract has no clock, so it cannot tell whether a chunk is in the past or
//! "now". The contract therefore validates only shape, signature and size.
//! Clients MUST write new top-level posts (`kind = "post"`) only to the
//! current chunk's contract; replies and likes may target any chunk.
//!
//! ## State
//!
//! ```json
//! {
//!   "schema_version": 1,
//!   "records": [
//!     {
//!       "id": "<64 lowercase hex>",
//!       "kind": "post",
//!       "author": "<base58 identity id>",
//!       "name": "<display name>",
//!       "handle": "@handle",
//!       "message": "...",
//!       "created_at": 1730000000000,
//!       "parent": null,
//!       "reply_to_copy": null,
//!       "pubkey": "<hex VerifyingKeySet>",
//!       "sig": "<hex SignatureSet>"
//!     }
//!   ]
//! }
//! ```
//!
//! Records are append-only:
//!
//! - `post`: top-level post, `parent` empty/null, `reply_to_copy` null.
//! - `reply`: `parent` is the parent record id (64 lowercase hex) and
//!   `reply_to_copy` is a snapshot of the parent
//!   `{ id, author, name, handle, message, created_at }`. The snapshot is
//!   **shape-validated only** (no lookup of the real parent: it may be on
//!   another day or absent).
//! - `like`: `parent` is the target post/reply id and `message` is the fixed
//!   string `"like"` (part of the signed payload); `reply_to_copy` null.
//! - `delete`: `parent` is the id of the record being deleted, `message` is
//!   the fixed string `"delete"` (part of the signed payload), `reply_to_copy`
//!   null. Delete semantics are a pure, order-independent function of the
//!   record set ([`effective_records`] / the internal `apply_deletes`): a
//!   delete marker is *authorized* when its `author` is the target's `author`
//!   or [`OWNER_AUTHOR_ID`]. An **unauthorized** marker is DROPPED (never
//!   rejected: rejecting would make the outcome depend on arrival order and
//!   let a third party pre-emptively block any record id); a marker whose
//!   target is still absent stays as a marker and is re-evaluated when the
//!   target arrives; a record is tombstoned when ANY authorized marker names
//!   it. Delete markers themselves are ALWAYS live (a delete whose target is a
//!   `delete` marker never removes that marker — otherwise deleting a marker
//!   would resurrect its target on replay). Read paths (and `normalize_state`)
//!   never surface tombstoned records.
//!   Deleting an unknown or already-deleted id is an idempotent no-op.
//! - `purge`: `parent` is the id of a `delete` record and `message` is the
//!   fixed string `"purge"` (part of the signed payload), `reply_to_copy`
//!   null. A purge removes the target `delete` marker from the live view, so
//!   every device that sees the state learns to drop the marker too. It is
//!   authorized only when its `author` is the delete marker's `author` or
//!   [`OWNER_AUTHOR_ID`]; an unauthorized purge (or one naming an existing
//!   non-`delete` record) is DROPPED like an unauthorized delete marker. A
//!   purge whose delete marker is still absent stays pending and removes the
//!   marker whenever it arrives (order independent). The purge record itself
//!   stays live. The purged marker's target stays tombstoned (the marker is
//!   still evaluated; it is only hidden from every read view), and the
//!   marker's block is retained so a mixed block holding the target's raw
//!   bytes cannot resurrect it. Known limit: an old peer that still holds the
//!   delete marker can re-add it in a later merge; the live purge drops it
//!   again.
//!
//! `id` derivation: `canonical_record_id(...)` is the blake3 hash of the full
//! signed payload (kind, author, name, handle, message, created_at, parent,
//! reply_to_copy) — 64 lowercase hex. Every signed field is committed to the
//! id, so records cannot be altered or forked under one id.
//!
//! ## Identity / signature
//!
//! Every record is signed by its author's key set (`RECORD_DOMAIN`). `author`
//! is `base58(key_set_id(AUTHOR_DOMAIN, keys))`; the contract recomputes it
//! from `pubkey` and rejects a mismatch, so the signing key authenticates the
//! identity id. `name` and `handle` are signed display fields, but matching
//! them against a profile is not required here (profile lookup is the
//! client's job). `message`, `kind`, `parent` and `reply_to_copy` are all in
//! the signed payload.
//!
//! ## State encoding (`EB2` / brotli blocks)
//!
//! The stored state bytes are [`STATE_MAGIC`] (`b"EB2"`) + `u32be block_count`
//! + `block_count` blocks; each block is
//! `u8 tag ‖ u32be payload_len ‖ payload` where `tag = 1` means the payload is
//! a brotli stream ([`BROTLI_QUALITY`], [`BROTLI_LGWIN`]) of a
//! [`TimelineState`] JSON envelope ("compressed block") and `tag = 0` means the
//! payload is that JSON envelope uncompressed (legacy-migration only, never
//! produced by the plugin).
//!
//! **The contract never compresses.** Compression happens outside (native
//! plugin, all cores); the contract decompresses blocks only to validate
//! signatures / dedupe / delete rules, then appends incoming delta blocks
//! **verbatim**. Deltas use the exact same `EB2` encoding (`UpdateData::Delta`
//! bytes = an `EB2` block list), so `update_state` never re-compresses existing
//! blocks. Update cost is one decompress-all plus validation, independent of
//! the state size as far as compression is concerned.
//!
//! Legacy `EB1` (single brotli stream of the whole state) is still readable: its
//! body *is* one `tag = 1` block, so on the next write it is carried over
//! verbatim. Legacy uncompressed JSON (`{`/`null`, migration only) is readable
//! too and upgrades on the next write as one `tag = 0` block. Output is always
//! `EB2`. Decompression is bounded: invalid brotli, a corrupt stream, or total
//! decompressed JSON above [`MAX_DECOMPRESSED_BYTES`] fails closed (`Invalid` /
//! `InvalidState` / `InvalidDelta`).
//!
//! ### Convergence invariant (canonical block set)
//!
//! A stored `EB2` state is the canonical serialization of a *set* of blocks:
//! blocks are deduplicated by their encoded bytes, sorted ascending by
//! `blake3(encoded block bytes)`, empty blocks and blocks whose records are all
//! tombstoned targets are dropped. A delta block is appended verbatim iff at
//! least one of its records is not already present identically; a no-op update
//! (nothing appended, nothing dropped) returns the existing state bytes
//! unchanged. Therefore two peers that absorb the same set of deltas in any
//! order (or with duplicates) end with byte-identical state. Known limit: the
//! block *partitioning* is a function of the incoming deltas (each delta is
//! encoded into blocks by the sender), so peers absorbing the same records
//! batched into different deltas can end with different block boundaries —
//! logically equal state, not byte-equal. Delete and purge markers are records
//! themselves (appended as blocks). **Deletion is a logical tombstone**:
//! tombstoned records are filtered from every read, and a block whose records
//! are all tombstoned/unauthorized is dropped from stored state, but a *mixed*
//! block keeps its compressed bytes (the contract cannot rewrite a block
//! without compressing) — bytes are erased only when the whole block dies. A
//! purged `delete` marker is hidden from every read yet its block is retained
//! (a retained record for the block-set invariant): it still suppresses its
//! target, and a mixed block holding the target's raw bytes would otherwise
//! resurrect it.
//!
//! ## Limits (fail-closed, never pruned)
//!
//! There is **no record-count cap**. Two byte bounds apply:
//!
//! - **stored (compressed) state** [`MAX_STATE_BYTES`] = 10 MiB: an
//!   operational cap for this contract, deliberately below Freenet's 50 MiB
//!   ceiling. Because the payload is brotli-compressed, more than 10 MiB of
//!   JSON content fits. An `EB2`/`EB1` payload over 10 MiB (or a merge whose
//!   encoded state exceeds 10 MiB) is rejected fail-closed.
//! - **decompressed JSON** [`MAX_DECOMPRESSED_BYTES`] = 128 MiB: keeps the
//!   worst case under the wasmtime 256 MiB memory ceiling. The bounded
//!   decompressor stops at this limit, so a compression bomb cannot exhaust
//!   contract memory. In `update_state` ONE 128 MiB budget is shared by the
//!   base state and ALL deltas of that update (the cap bounds the total, not
//!   each payload separately); each standalone read/delta decode uses one
//!   fresh 128 MiB budget.
//! - **legacy raw JSON** is bounded by [`MAX_STATE_BYTES`] (10 MiB).
//!
//! Over-limit merges fail closed with [`ContractError::InvalidState`] — the
//! previous state is kept untouched and nothing is dropped.
//!
//! ## Convergence
//!
//! `update_state` is an idempotent commutative merge:
//!
//! 1. Records are deduplicated by `id` and sorted `(created_at, id)`
//!    descending. An **identical** replay of an existing id is a no-op
//!    (idempotent); a **conflicting** record reusing an existing id is
//!    rejected ([`ContractError::InvalidDelta`]).
//! 2. Duplicate ids inside one state or delta are rejected.
//! 3. `schema_version` must equal [`SCHEMA_VERSION`] (`1`).
//! 4. A merge exceeding [`MAX_STATE_BYTES`] fails closed.
//!
//! `summarize_state` returns `(id, digest)` per retained record (the live view
//! plus purged `delete` markers, so a lagging peer that still holds a purged
//! marker's target learns it) so `get_state_delta` resends records the
//! requester lacks or holds with a different digest.

use freenet_crypto::{key_set_id, AlgId, SignatureSet, VerifyingKeySet};
use freenet_stdlib::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::Read;

/// Schema version carried in state/delta envelopes. Only `1` is valid.
pub const SCHEMA_VERSION: u32 = 1;

/// Magic prefix for the current stored state encoding: `b"EB2"` followed by a
/// block list (see the module docs).
pub const STATE_MAGIC: &[u8; 3] = b"EB2";

/// Magic prefix of the legacy whole-state encoding (`b"EB1"` + one brotli
/// stream of the full `TimelineState` JSON). Still readable; upgraded to `EB2`
/// verbatim on the next write.
pub const LEGACY_EB1_MAGIC: &[u8; 3] = b"EB1";

/// Block tag: payload is raw (uncompressed) `TimelineState` JSON. Only used
/// when migrating a legacy uncompressed-JSON state/delta or when a client
/// sends a plain-JSON delta; the plugin never produces it.
pub const BLOCK_TAG_RAW: u8 = 0;

/// Block tag: payload is a brotli stream of the `TimelineState` JSON envelope.
pub const BLOCK_TAG_BROTLI: u8 = 1;

/// Maximum uncompressed JSON size of one block ([`BLOCK_MAX_JSON_BYTES`] ≈
/// 200 KB keeps one brotli q5 call at ~10-15 ms). Encoders split a record list
/// into blocks of at most this size; a single larger record gets its own block.
pub const BLOCK_MAX_JSON_BYTES: usize = 200 * 1024;

/// Brotli quality used when encoding blocks (fixed for deterministic output).
/// Only native encoders (plugin) compress; the contract never does.
pub const BROTLI_QUALITY: i32 = 5;

/// Brotli window size (log2) used when encoding blocks (fixed for determinism).
pub const BROTLI_LGWIN: i32 = 22;

/// Hard cap on the **stored (compressed) state** bytes and any incoming `EB1`
/// delta payload: 10 MiB. This is an operational limit for this contract, not
/// Freenet's ceiling (Freenet's transport cap is 50 MiB `MAX_STATE_SIZE` in
/// `crates/freenet-core/crates/core/src/wasm_runtime/state_store.rs:40`).
/// Because the state is brotli-compressed, more JSON content fits inside this
/// byte budget. Enforced fail-closed everywhere — over the cap is rejected and
/// the previous state is kept; nothing is silently dropped. There is
/// deliberately NO record-count cap.
pub const MAX_STATE_BYTES: usize = 10 * 1024 * 1024;

/// Hard cap on the **decompressed JSON** state, in bytes: 128 MiB. Freenet's
/// own `MAX_STATE_SIZE` is 50 MiB on the wire, but a 50 MiB stored budget can
/// expand far beyond the wasmtime 256 MiB memory ceiling if the cap were
/// higher; 128 MiB keeps the worst case bounded across every Entei contract
/// (directory is much smaller). The bounded brotli decompressor never produces
/// more than this, so a decompression bomb is rejected fail-closed. Legacy
/// uncompressed JSON input is also bounded by this limit.
///
/// In `update_state` this is a **per-update** budget: the base state and every
/// delta share ONE mutable remaining-bytes counter, so their decompressed JSON
/// sum cannot exceed 128 MiB even with 128 deltas.
pub const MAX_DECOMPRESSED_BYTES: usize = 128 * 1024 * 1024;

/// Upper bound on a record body (`message`), in UTF-8 **bytes** (360, same
/// budget as the composer). Counts bytes, not characters.
pub const MAX_MESSAGE_BYTES: usize = 360;

/// Upper bound on a display `name` in UTF-8 bytes.
pub const MAX_NAME_BYTES: usize = 64;

/// Upper bound on a `handle` in UTF-8 bytes.
pub const MAX_HANDLE_BYTES: usize = 64;

/// Upper bound on an `author` string (base58 key-set id) in UTF-8 bytes.
pub const MAX_AUTHOR_BYTES: usize = 64;

/// Upper bound on the hex-encoded verifying-key set (`pubkey`), in bytes.
pub const MAX_PUBKEY_HEX_BYTES: usize = 128;

/// Upper bound on the hex-encoded signature set (`sig`), in bytes.
pub const MAX_SIG_HEX_BYTES: usize = 512;

/// Length of a canonical record id in hex (`blake3` 32 bytes → 64 chars).
pub const MAX_ID_BYTES: usize = 64;

/// Entry cap on the number of `UpdateData` absorbs handled in ONE
/// `update_state` message: 128 (`State`/`Delta` = 1, `StateAndDelta` = 2).
/// Over this the message is rejected fail-closed with
/// [`ContractError::InvalidDelta`], preventing a quadratic merge from tiny
/// deltas.
pub const MAX_DELTAS_PER_UPDATE: usize = 128;

/// Signature algorithms required for every record (Ed25519 only).
pub const REQUIRED_ALGS: &[AlgId] = &[AlgId::ED25519];

/// Domain for the author id (`author = base58(key_set_id(this, keys))`).
pub const AUTHOR_DOMAIN: &[u8] = b"entei identity v1";

/// Domain for the record signature (see [`record_signing_payload`]).
pub const RECORD_DOMAIN: &[u8] = b"entei timeline record v3";

/// The app owner (moderator) identity id, embedded so a `delete` record is
/// authorized when signed by the target's author OR by this owner. Same value
/// as `entei_freenet_directory_contract::ROOT_ADMIN_ID` (the directory
/// contract's root admin).
pub const OWNER_AUTHOR_ID: &str = "63iTh6HKfjp9i2XFbmKauPLzU2wyFEQuEGYb4EDvygyr";

/// Record kind. Serialized lowercase: `"post"`, `"reply"`, `"like"`,
/// `"delete"`, `"purge"`.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum RecordKind {
    Post,
    Reply,
    Like,
    Delete,
    Purge,
}

impl RecordKind {
    pub fn as_str(self) -> &'static str {
        match self {
            RecordKind::Post => "post",
            RecordKind::Reply => "reply",
            RecordKind::Like => "like",
            RecordKind::Delete => "delete",
            RecordKind::Purge => "purge",
        }
    }
}

/// Snapshot of a reply's parent message. Stored inline so a thread stays
/// self-contained across days/absent parents. The contract validates only the
/// **shape** (field types and byte caps); it never looks up the real parent.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct ReplyToCopy {
    pub id: String,
    pub author: String,
    pub name: String,
    pub handle: String,
    pub message: String,
    pub created_at: u64,
}

/// One timeline record (post, reply, like, delete or purge), exactly as it
/// travels.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct TimelineRecord {
    /// Canonical id: hex blake3 of `canonical_record_id` over the full signed
    /// payload (kind, author, name, handle, message, created_at, parent,
    /// reply_to_copy) — 64 lowercase hex chars.
    pub id: String,
    pub kind: RecordKind,
    /// Base58 `key_set_id(AUTHOR_DOMAIN, keys)`. Recomputed from `pubkey`.
    pub author: String,
    /// Display name (signed).
    pub name: String,
    /// Display handle (signed), e.g. `@yosia`.
    pub handle: String,
    /// Record body; `"like"` for likes.
    pub message: String,
    /// Unix epoch **milliseconds** (client clock). Ordering metadata only;
    /// never trusted as wall-clock truth and never range-checked.
    pub created_at: u64,
    /// Parent record id for replies/likes; `null`/empty for top-level posts.
    #[serde(default)]
    pub parent: Option<String>,
    /// Parent snapshot for replies (required). `null` for posts and likes.
    #[serde(default)]
    pub reply_to_copy: Option<ReplyToCopy>,
    /// Hex of `VerifyingKeySet::to_bytes()`.
    pub pubkey: String,
    /// Hex of `SignatureSet::to_bytes()` over [`record_signing_payload`].
    pub sig: String,
}

fn default_schema_version() -> u32 {
    SCHEMA_VERSION
}

/// The contract state (and delta) envelope.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct TimelineState {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub records: Vec<TimelineRecord>,
}

impl Default for TimelineState {
    fn default() -> Self {
        TimelineState {
            schema_version: SCHEMA_VERSION,
            records: Vec::new(),
        }
    }
}

/// The timeline contract. Stateless struct; all data lives in `State`.
pub struct EnteiTimelineContract;

/// True when `parameters` has the chunk-label shape
/// `^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$` (23 ASCII bytes,
/// separator is a **single space only**, e.g. `"2026-12-26 00:00:00.000"`).
/// This is the ONLY thing the contract reads from `parameters`: a pure shape
/// check (no calendar range check, no shards). Malformed labels are rejected
/// fail-closed.
pub fn is_valid_chunk_label(parameters: &[u8]) -> bool {
    if parameters.len() != 23 {
        return false;
    }
    let digit = |i: usize| parameters[i].is_ascii_digit();
    (0..4).all(digit)
        && parameters[4] == b'-'
        && digit(5)
        && digit(6)
        && parameters[7] == b'-'
        && digit(8)
        && digit(9)
        && parameters[10] == b' '
        && digit(11)
        && digit(12)
        && parameters[13] == b':'
        && digit(14)
        && digit(15)
        && parameters[16] == b':'
        && digit(17)
        && digit(18)
        && parameters[19] == b'.'
        && digit(20)
        && digit(21)
        && digit(22)
}

/// Newest-first ordering: `created_at` descending, `id` descending tie-break.
/// Canonical and order-independent.
fn newest_first(a: &TimelineRecord, b: &TimelineRecord) -> std::cmp::Ordering {
    b.created_at
        .cmp(&a.created_at)
        .then_with(|| b.id.cmp(&a.id))
}

/// The `parent` string used in canonicalization/signing: `None` and `Some("")`
/// are both "no parent".
pub fn parent_id_of(parent: &Option<String>) -> &str {
    parent.as_deref().unwrap_or("")
}

/// True when `value` has the canonical id shape: exactly 64 lowercase hex
/// characters.
pub fn is_canonical_id_hex(value: &str) -> bool {
    value.len() == MAX_ID_BYTES
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

const BASE58_ALPHABET: &[u8; 58] =
    b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/// Base58 (Bitcoin alphabet) encode — same alphabet as Freenet contract ids.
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

/// Hex decode; `None` on odd length or non-hex bytes.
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

/// The canonical signed field payload shared by the record id and the
/// signature:
///
/// ```text
/// payload = lp(kind) ‖ lp(author) ‖ lp(name) ‖ lp(handle) ‖ lp(message)
///         ‖ u64be created_at ‖ lp(parent)
///         ‖ u8 has_reply_to_copy [ ‖ lp(id) ‖ lp(author) ‖ lp(name)
///                                  ‖ lp(handle) ‖ lp(message)
///                                  ‖ u64be created_at ]
/// ```
///
/// (`lp` = u32be length prefix + bytes; `parent` is `""` for no parent.)
fn record_payload_fields(
    kind: RecordKind,
    author: &str,
    name: &str,
    handle: &str,
    message: &str,
    created_at: u64,
    parent: &str,
    reply_to_copy: Option<&ReplyToCopy>,
) -> Vec<u8> {
    let mut out = Vec::new();
    push_len_prefixed(&mut out, kind.as_str().as_bytes());
    push_len_prefixed(&mut out, author.as_bytes());
    push_len_prefixed(&mut out, name.as_bytes());
    push_len_prefixed(&mut out, handle.as_bytes());
    push_len_prefixed(&mut out, message.as_bytes());
    out.extend_from_slice(&created_at.to_be_bytes());
    push_len_prefixed(&mut out, parent.as_bytes());
    match reply_to_copy {
        None => out.push(0),
        Some(copy) => {
            out.push(1);
            push_len_prefixed(&mut out, copy.id.as_bytes());
            push_len_prefixed(&mut out, copy.author.as_bytes());
            push_len_prefixed(&mut out, copy.name.as_bytes());
            push_len_prefixed(&mut out, copy.handle.as_bytes());
            push_len_prefixed(&mut out, copy.message.as_bytes());
            out.extend_from_slice(&copy.created_at.to_be_bytes());
        }
    }
    out
}

/// The canonical record id:
/// `hex(blake3("entei timeline record id v3" ‖ payload))`, where `payload` is
/// [`record_signing_payload`]'s full signed-field payload (kind, author, name,
/// handle, message, created_at, parent, reply_to_copy).
///
/// Every signed field is committed to the id, so a peer cannot alter a field or
/// fork two records under one id. The contract recomputes this and rejects a
/// mismatch.
pub fn canonical_record_id(
    kind: RecordKind,
    author: &str,
    name: &str,
    handle: &str,
    message: &str,
    created_at: u64,
    parent: &str,
    reply_to_copy: Option<&ReplyToCopy>,
) -> String {
    let payload = record_payload_fields(
        kind,
        author,
        name,
        handle,
        message,
        created_at,
        parent,
        reply_to_copy,
    );
    let mut hasher = blake3::Hasher::new();
    hasher.update(b"entei timeline record id v3");
    hasher.update(&payload);
    hex_encode(hasher.finalize().as_bytes())
}

/// The canonical signing payload for a record (all signed fields; the `id` is
/// derived from this same payload, so it is not included):
///
/// ```text
/// payload = lp(kind) ‖ lp(author) ‖ lp(name) ‖ lp(handle) ‖ lp(message)
///         ‖ u64be created_at ‖ lp(parent)
///         ‖ u8 has_reply_to_copy [ ‖ lp(id) ‖ lp(author) ‖ lp(name)
///                                  ‖ lp(handle) ‖ lp(message)
///                                  ‖ u64be created_at ]
/// ```
///
/// Single source of truth: clients sign exactly these bytes and the contract
/// verifies exactly these bytes. `pubkey` is not in the payload: swapping the
/// key set changes `author`, which is in the payload.
pub fn record_signing_payload(record: &TimelineRecord) -> Vec<u8> {
    record_payload_fields(
        record.kind,
        &record.author,
        &record.name,
        &record.handle,
        &record.message,
        record.created_at,
        parent_id_of(&record.parent),
        record.reply_to_copy.as_ref(),
    )
}

/// Content digest of a record: `hex(blake3("entei timeline record digest v3"
/// ‖ signing_payload ‖ lp(pubkey) ‖ lp(sig)))`. Used by `summarize_state` /
/// `get_state_delta` to detect any divergence for the same id.
pub fn record_digest(record: &TimelineRecord) -> String {
    let mut buf = Vec::new();
    buf.extend_from_slice(b"entei timeline record digest v3");
    buf.extend_from_slice(&record_signing_payload(record));
    push_len_prefixed(&mut buf, record.pubkey.as_bytes());
    push_len_prefixed(&mut buf, record.sig.as_bytes());
    hex_encode(blake3::hash(&buf).as_bytes())
}

/// The `author` id for a verifying-key set: base58 of
/// `key_set_id(b"entei identity v1", keys)`.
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

/// Shape validation of a `reply_to_copy` snapshot (fields and byte caps only;
/// no cross-check against a real parent).
pub fn reply_copy_is_valid(copy: &ReplyToCopy) -> bool {
    if !is_canonical_id_hex(&copy.id) {
        return false;
    }
    if copy.author.trim().is_empty() || copy.author.len() > MAX_AUTHOR_BYTES {
        return false;
    }
    if copy.name.trim().is_empty() || copy.name.len() > MAX_NAME_BYTES {
        return false;
    }
    if copy.handle.trim().is_empty() || copy.handle.len() > MAX_HANDLE_BYTES {
        return false;
    }
    if copy.message.trim().is_empty() || copy.message.len() > MAX_MESSAGE_BYTES {
        return false;
    }
    true
}

fn parent_is_valid_for(record: &TimelineRecord, parent: &str) -> bool {
    is_canonical_id_hex(parent) && parent != record.id
}

/// A record is well-formed and authentic iff ALL hold (fail-closed):
///
/// 1. byte caps & non-empty: `author <= 64`, `name <= 64`, `handle <= 64`,
///    `message <= 360`, `pubkey <= 128` hex, `sig <= 512` hex, `id` 64 lower
///    hex;
/// 2. kind shape:
///    - `post`: parent empty/null, no `reply_to_copy`;
///    - `reply`: parent = 64-lower-hex id != own id, `reply_to_copy` present
///      with valid shape;
///    - `like`: parent = 64-lower-hex id != own id, `message == "like"`, no
///      `reply_to_copy`;
///    - `delete`: parent = 64-lower-hex id != own id, `message == "delete"`,
///      no `reply_to_copy`;
///    - `purge`: parent = 64-lower-hex id != own id, `message == "purge"`,
///      no `reply_to_copy`;
/// 3. `id == canonical_record_id(kind, author, name, handle, message,
///    created_at, parent, reply_to_copy)`;
/// 4. `pubkey` decodes canonically and `author == base58(key_set_id(...))`;
/// 5. `sig` decodes canonically and `verify_exact(REQUIRED_ALGS,
///    RECORD_DOMAIN, record_signing_payload(record), sigs)` passes.
///
/// Cheap checks run before Ed25519 verification.
pub fn record_is_valid(record: &TimelineRecord) -> bool {
    if !is_canonical_id_hex(&record.id) {
        return false;
    }
    if record.author.trim().is_empty() || record.author.len() > MAX_AUTHOR_BYTES {
        return false;
    }
    if record.name.trim().is_empty() || record.name.len() > MAX_NAME_BYTES {
        return false;
    }
    if record.handle.trim().is_empty() || record.handle.len() > MAX_HANDLE_BYTES {
        return false;
    }
    if record.message.trim().is_empty() || record.message.len() > MAX_MESSAGE_BYTES {
        return false;
    }
    if record.pubkey.is_empty() || record.pubkey.len() > MAX_PUBKEY_HEX_BYTES {
        return false;
    }
    if record.sig.is_empty() || record.sig.len() > MAX_SIG_HEX_BYTES {
        return false;
    }
    let parent = parent_id_of(&record.parent);
    match record.kind {
        RecordKind::Post => {
            if !parent.is_empty() {
                return false;
            }
            if record.reply_to_copy.is_some() {
                return false;
            }
        }
        RecordKind::Reply => {
            if !parent_is_valid_for(record, parent) {
                return false;
            }
            match &record.reply_to_copy {
                Some(copy) if reply_copy_is_valid(copy) && copy.id == parent => {}
                _ => return false,
            }
        }
        RecordKind::Like => {
            if !parent_is_valid_for(record, parent) {
                return false;
            }
            if record.message != "like" {
                return false;
            }
            if record.reply_to_copy.is_some() {
                return false;
            }
        }
        RecordKind::Delete => {
            if !parent_is_valid_for(record, parent) {
                return false;
            }
            if record.message != "delete" {
                return false;
            }
            if record.reply_to_copy.is_some() {
                return false;
            }
        }
        RecordKind::Purge => {
            if !parent_is_valid_for(record, parent) {
                return false;
            }
            if record.message != "purge" {
                return false;
            }
            if record.reply_to_copy.is_some() {
                return false;
            }
        }
    }
    if record.id
        != canonical_record_id(
            record.kind,
            &record.author,
            &record.name,
            &record.handle,
            &record.message,
            record.created_at,
            parent,
            record.reply_to_copy.as_ref(),
        )
    {
        return false;
    }
    let Some(keys) = decode_canonical_pubkey(&record.pubkey) else {
        return false;
    };
    if author_id_for_keys(&keys).as_deref() != Some(record.author.as_str()) {
        return false;
    }
    let Some(sigs) = decode_canonical_sig(&record.sig) else {
        return false;
    };
    let payload = record_signing_payload(record);
    keys.verify_exact(REQUIRED_ALGS, RECORD_DOMAIN, &payload, &sigs)
        .is_ok()
}

fn records_are_valid(records: &[TimelineRecord]) -> bool {
    records.iter().all(record_is_valid)
}

/// True when `delete_author` may delete a record authored by `target_author`:
/// either the record's own author, or the embedded app owner (moderator).
/// The same rule authorizes a `purge` of a `delete` marker: the marker's own
/// signer or the embedded owner.
pub fn delete_is_authorized(target_author: &str, delete_author: &str) -> bool {
    delete_author == target_author || delete_author == OWNER_AUTHOR_ID
}

/// Result of the delete/purge pass: the live view plus the set of record ids
/// whose stored block must be retained.
///
/// `retained` is the live view ids PLUS purged `delete` markers. A purged
/// marker is hidden from every read path, but it is still what keeps its
/// target tombstoned, so its block is retained while it exists in the merged
/// record set (dropping it would resurrect a target whose raw bytes stay in a
/// mixed block).
struct DeletePass {
    live: Vec<TimelineRecord>,
    retained: std::collections::HashSet<String>,
}

/// Canonical delete + purge semantics: a pure, order-independent function of
/// the record *set* (never of arrival order, and it never rejects a whole
/// update).
///
/// - A `delete` marker is **malicious** when its `parent` names a record that
///   is present in the set and whose `author` differs from the marker's
///   `author` and is not [`OWNER_AUTHOR_ID`]. A malicious marker is DROPPED
///   (rejecting the update instead would make the outcome depend on arrival
///   order and let a third party pre-emptively block any record id).
/// - A `delete` marker whose target is absent stays as a marker (the target may
///   arrive later). When the target later arrives it is re-evaluated: an
///   authorized marker drops the target, an unauthorized marker is dropped and
///   the record is kept. Both arrival orders converge to the same state.
/// - A record is tombstoned when ANY authorized `delete` marker names its
///   `id` as `parent` (not last-write-wins): an authorized delete always wins
///   over other markers for the same target.
/// - **Delete markers are never tombstoned by a delete**: a delete whose
///   target is itself a `delete` marker never removes that marker (otherwise
///   deleting a marker would resurrect its target on replay, which is not
///   order-independent). A delete marker IS removed from the live view by a
///   `purge` (see below).
/// - A `purge` marker is **malicious** (dropped) when its `parent` names an
///   existing record that is not a `delete` marker, or when its `author` is
///   neither the target marker's `author` nor [`OWNER_AUTHOR_ID`]. A purge
///   whose delete marker is still absent stays pending and removes the marker
///   when it arrives. An authorized purge removes the target `delete` marker
///   from the live view but keeps the purge record itself live; the tombstoned
///   target stays deleted (the marker is still evaluated, only hidden) and the
///   marker's block is retained (see [`DeletePass`]).
///
/// Deletion is a **logical tombstone**: the deleted record is filtered from
/// every read view; its bytes are only erased from stored state when the whole
/// block holding it becomes dead (the compression-free contract cannot rewrite
/// a mixed block).
///
/// Output: the live view (malicious markers, tombstoned records and purged
/// delete markers removed) plus the retained-id set.
fn apply_deletes_detailed(records: impl IntoIterator<Item = TimelineRecord>) -> DeletePass {
    let records: Vec<TimelineRecord> = records.into_iter().collect();
    let by_id: std::collections::HashMap<&str, (&str, RecordKind)> = records
        .iter()
        .map(|record| (record.id.as_str(), (record.author.as_str(), record.kind)))
        .collect();
    let mut dropped: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut tombstoned: std::collections::HashSet<String> = std::collections::HashSet::new();
    for record in &records {
        if record.kind != RecordKind::Delete {
            continue;
        }
        let Some(parent) = record.parent.as_deref() else {
            continue;
        };
        if let Some((target_author, target_kind)) = by_id.get(parent) {
            if !delete_is_authorized(target_author, record.author.as_str()) {
                dropped.insert(record.id.clone());
            } else if *target_kind != RecordKind::Delete {
                // Delete markers are never tombstoned by a delete: purging a
                // marker is the only way to remove it, so its target can never
                // be resurrected on replay.
                tombstoned.insert(parent.to_string());
            }
        }
    }
    let mut purged: std::collections::HashSet<String> = std::collections::HashSet::new();
    for record in &records {
        if record.kind != RecordKind::Purge {
            continue;
        }
        if dropped.contains(&record.id) || tombstoned.contains(&record.id) {
            continue;
        }
        let Some(parent) = record.parent.as_deref() else {
            continue;
        };
        match by_id.get(parent) {
            // Marker still absent: keep the purge pending; it applies when the
            // marker arrives (order independent).
            None => {}
            Some((_, target_kind)) if *target_kind != RecordKind::Delete => {
                dropped.insert(record.id.clone());
            }
            Some((marker_author, _)) => {
                if delete_is_authorized(marker_author, record.author.as_str()) {
                    purged.insert(parent.to_string());
                } else {
                    dropped.insert(record.id.clone());
                }
            }
        }
    }
    drop(by_id);
    let mut live: Vec<TimelineRecord> = Vec::with_capacity(records.len());
    let mut retained: std::collections::HashSet<String> =
        std::collections::HashSet::with_capacity(records.len());
    for record in records {
        if dropped.contains(&record.id) || tombstoned.contains(&record.id) {
            continue;
        }
        if purged.contains(&record.id) {
            // Hidden from every read view, but the block is retained: the
            // marker still suppresses its target.
            retained.insert(record.id);
            continue;
        }
        retained.insert(record.id.clone());
        live.push(record);
    }
    DeletePass { live, retained }
}

/// The live view only (see [`apply_deletes_detailed`]).
fn apply_deletes(records: impl IntoIterator<Item = TimelineRecord>) -> Vec<TimelineRecord> {
    apply_deletes_detailed(records).live
}

/// The live view of a record list: [`apply_deletes`] applied after ignoring
/// structurally invalid `delete`/`purge` markers (defensive for legacy/tampered
/// states; validated states carry only valid records). Non-deleted records and
/// surviving delete/purge markers stay.
pub fn effective_records(records: &[TimelineRecord]) -> Vec<TimelineRecord> {
    let valid: Vec<TimelineRecord> = records
        .iter()
        .filter(|record| {
            !matches!(record.kind, RecordKind::Delete | RecordKind::Purge)
                || record_is_valid(record)
        })
        .cloned()
        .collect();
    apply_deletes(valid)
}

/// True when `bytes` should be interpreted as legacy uncompressed JSON: the
/// first non-whitespace byte is `{`, or the trimmed prefix is `null`.
fn is_legacy_json(bytes: &[u8]) -> bool {
    let trimmed: &[u8] = bytes
        .iter()
        .position(|b| !b.is_ascii_whitespace())
        .map(|i| &bytes[i..])
        .unwrap_or(&[]);
    trimmed.first() == Some(&b'{') || trimmed.starts_with(b"null")
}

fn decode_legacy_json(bytes: &[u8]) -> Result<TimelineState, ContractError> {
    // Legacy uncompressed JSON is bounded by the same 10 MiB budget as the
    // stored state (it is only accepted for migration; output is always EB2).
    if bytes.len() > MAX_STATE_BYTES {
        return Err(ContractError::Deser(
            "legacy JSON state exceeds MAX_STATE_BYTES (10 MiB)".to_string(),
        ));
    }
    let start = bytes
        .iter()
        .position(|b| !b.is_ascii_whitespace())
        .unwrap_or(bytes.len());
    let end = bytes
        .iter()
        .rposition(|b| !b.is_ascii_whitespace())
        .map(|i| i + 1)
        .unwrap_or(start);
    if &bytes[start..end] == b"null" {
        return Ok(TimelineState::default());
    }
    serde_json::from_slice::<TimelineState>(bytes)
        .map_err(|e| ContractError::Deser(e.to_string()))
}

/// Bounded brotli decompression: read at most `max` + 1 bytes; exceeding the
/// limit or a corrupt stream is an error (fail-closed).
fn brotli_decompress_bounded(payload: &[u8], max: usize) -> Result<Vec<u8>, ContractError> {
    let mut decoder = brotli::Decompressor::new(payload, 4096);
    let mut out = Vec::new();
    let limit = max as u64 + 1;
    decoder
        .by_ref()
        .take(limit)
        .read_to_end(&mut out)
        .map_err(|e| ContractError::Deser(format!("brotli decompression failed: {e}")))?;
    if out.len() > max {
        return Err(ContractError::Deser(
            "decompressed state exceeds MAX_DECOMPRESSED_BYTES (128 MiB)".to_string(),
        ));
    }
    Ok(out)
}

/// One decoded state block: the canonical encoded bytes
/// (`tag ‖ u32be payload_len ‖ payload`) plus its decoded envelope.
struct Block {
    bytes: Vec<u8>,
    records: Vec<TimelineRecord>,
    schema_version: u32,
}

fn encode_block(tag: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(5 + payload.len());
    out.push(tag);
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(payload);
    out
}

fn decode_single_block(
    tag: u8,
    payload: &[u8],
    budget: &mut usize,
) -> Result<Block, ContractError> {
    let json: Vec<u8> = match tag {
        BLOCK_TAG_RAW => payload.to_vec(),
        BLOCK_TAG_BROTLI => brotli_decompress_bounded(payload, *budget)?,
        _ => {
            return Err(ContractError::Deser(format!(
                "unknown state block tag {tag}"
            )))
        }
    };
    if json.len() > *budget {
        return Err(ContractError::Deser(
            "decompressed state exceeds MAX_DECOMPRESSED_BYTES (128 MiB)".to_string(),
        ));
    }
    *budget -= json.len();
    let state: TimelineState =
        serde_json::from_slice(&json).map_err(|e| ContractError::Deser(e.to_string()))?;
    Ok(Block {
        bytes: encode_block(tag, payload),
        records: state.records,
        schema_version: state.schema_version,
    })
}

/// Decode `EB2` blocks. Fail-closed on any truncation, unknown tag, out-of-bounds
/// length, trailing bytes or decompression-budget overflow.
fn decode_blocks_eb2(bytes: &[u8], budget: &mut usize) -> Result<Vec<Block>, ContractError> {
    let bad = |msg: &str| ContractError::Deser(msg.to_string());
    if bytes.len() < 3 + 4 {
        return Err(bad("EB2 state header is truncated"));
    }
    let count = u32::from_be_bytes([bytes[3], bytes[4], bytes[5], bytes[6]]) as usize;
    // Each block's own header is 5 bytes, so a count larger than the remaining
    // payload can hold is impossible: reject before allocating.
    if count > (bytes.len() - 7) / 5 {
        return Err(bad("EB2 block count exceeds payload"));
    }
    let mut offset = 7;
    let mut blocks = Vec::with_capacity(count);
    for _ in 0..count {
        if offset + 5 > bytes.len() {
            return Err(bad("truncated EB2 block header"));
        }
        let tag = bytes[offset];
        let len = u32::from_be_bytes([
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
            bytes[offset + 4],
        ]) as usize;
        offset += 5;
        if len > bytes.len() - offset {
            return Err(bad("truncated EB2 block payload"));
        }
        let block = decode_single_block(tag, &bytes[offset..offset + len], budget)?;
        offset += len;
        blocks.push(block);
    }
    if offset != bytes.len() {
        return Err(bad("trailing bytes after EB2 blocks"));
    }
    Ok(blocks)
}

/// Decode any accepted stored-state / delta encoding into blocks:
/// - empty bytes → no blocks (uninitialized contract);
/// - `EB2` → its block list;
/// - legacy `EB1` → one `tag = 1` block carrying the EB1 brotli body verbatim;
/// - legacy plain JSON (`{`/`null`) → one `tag = 0` block (canonical JSON).
///
/// Fail-closed bounds: input ≤ [`MAX_STATE_BYTES`] (10 MiB); decompressed JSON
/// is charged against `budget` (in/out remaining bytes; ONE budget is shared by
/// the base state and every delta of an update, so their *sum* cannot exceed
/// [`MAX_DECOMPRESSED_BYTES`] = 128 MiB).
fn decode_blocks_with_budget(
    bytes: &[u8],
    budget: &mut usize,
) -> Result<Vec<Block>, ContractError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    if bytes.len() > MAX_STATE_BYTES {
        return Err(ContractError::Deser(
            "stored state exceeds MAX_STATE_BYTES (10 MiB)".to_string(),
        ));
    }
    if bytes.starts_with(STATE_MAGIC) {
        return decode_blocks_eb2(bytes, budget);
    }
    if bytes.starts_with(LEGACY_EB1_MAGIC) {
        let payload = &bytes[LEGACY_EB1_MAGIC.len()..];
        let block = decode_single_block(BLOCK_TAG_BROTLI, payload, budget)?;
        return Ok(vec![block]);
    }
    if is_legacy_json(bytes) {
        let state = decode_legacy_json(bytes)?;
        let json = serde_json::to_vec(&state).map_err(|e| ContractError::Deser(e.to_string()))?;
        if json.len() > *budget {
            return Err(ContractError::Deser(
                "decompressed state exceeds MAX_DECOMPRESSED_BYTES (128 MiB)".to_string(),
            ));
        }
        *budget -= json.len();
        let block = Block {
            bytes: encode_block(BLOCK_TAG_RAW, &json),
            schema_version: state.schema_version,
            records: state.records,
        };
        return Ok(vec![block]);
    }
    Err(ContractError::Deser(
        "unrecognized state encoding (expected EB2, EB1 or JSON object)".to_string(),
    ))
}

/// Decode one self-contained payload (a state or a standalone delta) with its
/// own fresh [`MAX_DECOMPRESSED_BYTES`] budget. `update_state` uses
/// [`decode_blocks_with_budget`] instead so base + all deltas share ONE budget.
fn decode_blocks(bytes: &[u8]) -> Result<Vec<Block>, ContractError> {
    let mut budget = MAX_DECOMPRESSED_BYTES;
    decode_blocks_with_budget(bytes, &mut budget)
}

/// Deduplicated, normalized records from all decoded blocks (all blocks must
/// carry [`SCHEMA_VERSION`]; conflicting id reuse is an error).
fn blocks_records(blocks: &[Block]) -> Result<Vec<TimelineRecord>, ContractError> {
    if blocks.iter().any(|b| b.schema_version != SCHEMA_VERSION) {
        return Err(ContractError::Deser(
            "unsupported schema_version in state block".to_string(),
        ));
    }
    let mut by_id: BTreeMap<String, TimelineRecord> = BTreeMap::new();
    for block in blocks {
        for record in &block.records {
            let mut record = record.clone();
            normalize_record_parent(&mut record);
            match by_id.get(&record.id) {
                Some(existing) if *existing == record => {}
                Some(_) => {
                    return Err(ContractError::Deser(
                        "conflicting duplicate record id in state".to_string(),
                    ))
                }
                None => {
                    by_id.insert(record.id.clone(), record);
                }
            }
        }
    }
    Ok(by_id.into_values().collect())
}

/// Live logical view of decoded blocks: dedupe identical ids across blocks
/// (conflicting reuse is an error), drop tombstoned targets and purged delete
/// markers, sort newest-first. All blocks must carry [`SCHEMA_VERSION`].
fn blocks_live_state(blocks: &[Block]) -> Result<TimelineState, ContractError> {
    let records = blocks_records(blocks)?;
    let mut records = apply_deletes(records);
    records.sort_by(newest_first);
    Ok(TimelineState {
        schema_version: SCHEMA_VERSION,
        records,
    })
}

/// Records that still matter to anti-entropy: the live view plus purged
/// `delete` markers. Purged markers are hidden from reads but a lagging peer
/// that still holds the marker's target (or the marker itself) needs the
/// marker's block so its own delete/purge pass converges.
fn blocks_retained_records(blocks: &[Block]) -> Result<Vec<TimelineRecord>, ContractError> {
    let records = blocks_records(blocks)?;
    let pass = apply_deletes_detailed(records.iter().cloned());
    Ok(records
        .into_iter()
        .filter(|record| pass.retained.contains(record.id.as_str()))
        .collect())
}

/// Decode saved-state bytes (`EB2` blocks, legacy `EB1` or legacy plain JSON)
/// into the live logical state. Empty bytes decode to an empty state so an
/// uninitialized contract can be updated in place.
///
/// Fail-closed bounds: stored bytes ≤ [`MAX_STATE_BYTES`] (10 MiB); total
/// decompressed JSON ≤ [`MAX_DECOMPRESSED_BYTES`] (128 MiB). Unknown magic,
/// corrupt brotli/JSON, conflicting duplicate ids and non-`1` schema versions
/// are errors.
pub fn parse_state(bytes: &[u8]) -> Result<TimelineState, ContractError> {
    if bytes.is_empty() {
        return Ok(TimelineState::default());
    }
    let blocks = decode_blocks(bytes)?;
    blocks_live_state(&blocks)
}

/// Validate saved-state bytes with the contract's full `validate_state` rules
/// and return the canonical live state (`normalize_state` view). Identical
/// duplicate ids across different blocks are tolerated (block appends can
/// overlap); conflicting reuse, duplicates inside one block, invalid records,
/// non-`1` schema and decode failures are rejected.
///
/// Used by the app's `freenet_timeline_state_decode` command (browsers have no
/// brotli decoder).
pub fn decode_state_canonical(bytes: &[u8]) -> Result<TimelineState, ContractError> {
    if !bytes.is_empty() {
        stored_state_is_valid(bytes)?;
    }
    let blocks = decode_blocks(bytes)?;
    normalize_state(blocks_live_state(&blocks)?)
}

/// Lenient decode for RETIRED timeline contract state (migration source ONLY).
///
/// Decompresses the stored `EB2` / legacy `EB1` / plain JSON state and returns
/// every stored record WITHOUT the current generation's validation rules
/// (`record_is_valid`: the signing domain and the canonical id derivation
/// changed across generations, so a retired generation's records are rejected
/// by `decode_state_canonical`) and WITHOUT applying delete/purge semantics —
/// `delete` and `purge` markers are kept so the migration can carry them (a
/// post deleted in the retired state must stay deleted in the current
/// contract). Records are deduplicated by id (first occurrence wins) and sorted
/// newest-first. Decode bounds are the same as [`parse_state`] (stored ≤ 10
/// MiB, decompressed ≤ 128 MiB, fail-closed on corruption).
///
/// Used by the app's retired-contract migration command so ANY retired chunk
/// generation can be read without a one-off parser per generation.
pub fn decode_retired_state_records(
    bytes: &[u8],
) -> Result<Vec<TimelineRecord>, ContractError> {
    let blocks = decode_blocks(bytes)?;
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut records: Vec<TimelineRecord> = Vec::new();
    for block in &blocks {
        for record in &block.records {
            let mut record = record.clone();
            normalize_record_parent(&mut record);
            if seen.insert(record.id.clone()) {
                records.push(record);
            }
        }
    }
    records.sort_by(newest_first);
    Ok(records)
}

/// Full fail-closed validation of stored state bytes (shared by
/// `validate_state` and [`decode_state_canonical`]).
fn stored_state_is_valid(bytes: &[u8]) -> Result<(), ContractError> {
    let blocks = decode_blocks(bytes)?;
    let bad = |msg: &str| ContractError::Deser(msg.to_string());
    let mut unique: Vec<TimelineRecord> = Vec::new();
    let mut by_id: BTreeMap<String, TimelineRecord> = BTreeMap::new();
    for block in &blocks {
        if block.schema_version != SCHEMA_VERSION {
            return Err(bad("unsupported schema_version in state block"));
        }
        let mut seen_in_block: std::collections::HashSet<&str> = std::collections::HashSet::new();
        for record in &block.records {
            if !seen_in_block.insert(record.id.as_str()) {
                return Err(bad("duplicate record id inside one block"));
            }
            let mut normalized = record.clone();
            normalize_record_parent(&mut normalized);
            match by_id.get(&normalized.id) {
                Some(existing) if *existing == normalized => {}
                Some(_) => return Err(bad("conflicting duplicate record id in state")),
                None => {
                    by_id.insert(normalized.id.clone(), normalized.clone());
                    unique.push(normalized);
                }
            }
        }
    }
    if !records_are_valid(&unique) {
        return Err(bad("invalid record in state"));
    }
    // Canonical block-set invariant (enforced for `EB2`; legacy `EB1`/plain JSON
    // are single-block encodings accepted as-is and upgraded on next write):
    // 1. blocks are in strictly ascending canonical order (blake3 of encoded
    //    bytes, encoded bytes as tie-break) — so no duplicates and no unsorted
    //    state can pass validation;
    // 2. every block still holds at least one RETAINED record (a live record, or
    //    a delete marker that a purge removed from the live view but which must
    //    stay in state): a block whose records are all tombstoned targets or
    //    dropped (malicious) delete markers must have been dropped by the merge.
    // Note: a *mixed* block (live records + a tombstoned/dead record) keeps its
    // compressed bytes because the compression-free contract cannot rewrite a
    // block; no read path ever surfaces those records (parse_state / summarize /
    // delta / state_decode all apply [`apply_deletes`]).
    if bytes.starts_with(STATE_MAGIC) {
        for pair in blocks.windows(2) {
            let order = blake3::hash(&pair[0].bytes)
                .as_bytes()
                .cmp(blake3::hash(&pair[1].bytes).as_bytes())
                .then_with(|| pair[0].bytes.cmp(&pair[1].bytes));
            if order != std::cmp::Ordering::Less {
                return Err(bad("EB2 blocks are not in canonical order"));
            }
        }
        let live: std::collections::HashSet<String> =
            apply_deletes_detailed(unique.iter().cloned()).retained;
        for block in &blocks {
            if !block
                .records
                .iter()
                .any(|record| live.contains(record.id.as_str()))
            {
                return Err(bad("EB2 block has no live record left (must be dropped)"));
            }
        }
    }
    Ok(())
}

/// Validate delta bytes and return the live records. A delta is an `EB2` block
/// list (or legacy `EB1` / plain JSON); the same bounded decode limits as
/// [`parse_state`] apply. Fail-closed: any decode failure, invalid or forged
/// record, wrong `schema_version`, duplicate id inside one block, *conflicting*
/// reuse of an id, or over-cap payload is rejected as
/// [`ContractError::InvalidDelta`].
///
/// Identical duplicate ids ACROSS different blocks are tolerated (same rule as
/// stored states): `get_state_delta` carries whole blocks verbatim, so two
/// selected blocks can legitimately share a record. They collapse to one.
pub fn validate_delta(bytes: &[u8]) -> Result<TimelineState, ContractError> {
    let blocks = decode_blocks(bytes).map_err(|_| ContractError::InvalidDelta)?;
    if blocks.iter().any(|b| b.schema_version != SCHEMA_VERSION) {
        return Err(ContractError::InvalidDelta);
    }
    let mut by_id: BTreeMap<String, TimelineRecord> = BTreeMap::new();
    for block in &blocks {
        let mut seen_in_block: std::collections::HashSet<&str> =
            std::collections::HashSet::new();
        for record in &block.records {
            if !seen_in_block.insert(record.id.as_str()) {
                return Err(ContractError::InvalidDelta);
            }
            let mut normalized = record.clone();
            normalize_record_parent(&mut normalized);
            match by_id.get(&normalized.id) {
                Some(existing) if *existing == normalized => {}
                Some(_) => return Err(ContractError::InvalidDelta),
                None => {
                    by_id.insert(normalized.id.clone(), normalized);
                }
            }
        }
    }
    let records: Vec<TimelineRecord> = by_id.into_values().collect();
    if !records_are_valid(&records) {
        return Err(ContractError::InvalidDelta);
    }
    let mut records = apply_deletes(records);
    records.sort_by(newest_first);
    Ok(TimelineState {
        schema_version: SCHEMA_VERSION,
        records,
    })
}

// ---------------------------------------------------------------------------
// EB2 encoding (native only: the contract WASM never compresses)
// ---------------------------------------------------------------------------

/// Compress one block: `TimelineState` JSON envelope → brotli q5/lgwin22 →
/// canonical `tag ‖ len ‖ payload` block bytes. Deterministic for a given JSON.
#[cfg(not(target_arch = "wasm32"))]
fn compress_block(tag: u8, json: &[u8]) -> Result<Vec<u8>, String> {
    let mut params = brotli::enc::BrotliEncoderParams::default();
    params.quality = BROTLI_QUALITY;
    params.lgwin = BROTLI_LGWIN;
    params.size_hint = json.len();
    let mut compressed = Vec::with_capacity(json.len() / 2 + 64);
    let mut reader: &[u8] = json;
    brotli::BrotliCompress(&mut reader, &mut compressed, &params)
        .map_err(|e| format!("brotli compression failed: {e}"))?;
    Ok(encode_block(tag, &compressed))
}

/// Canonical order of blocks: ascending `blake3(encoded block bytes)` with the
/// encoded bytes as a tie-break; identical blocks collapse.
fn canonicalize_blocks(blocks: &mut Vec<Block>) {
    blocks.sort_by(|a, b| {
        blake3::hash(&a.bytes)
            .as_bytes()
            .cmp(blake3::hash(&b.bytes).as_bytes())
            .then_with(|| a.bytes.cmp(&b.bytes))
    });
    blocks.dedup_by(|a, b| a.bytes == b.bytes);
}

/// Serialize decoded blocks as canonical `EB2` bytes: magic + `u32be count` +
/// each block's encoded bytes (caller has already ordered/deduped). Fails
/// closed with [`ContractError::InvalidState`] over [`MAX_STATE_BYTES`].
fn serialize_blocks(blocks: &[Block]) -> Result<Vec<u8>, ContractError> {
    let total: usize = blocks.iter().map(|b| b.bytes.len()).sum();
    let len = STATE_MAGIC.len() + 4 + total;
    if len > MAX_STATE_BYTES || blocks.len() > u32::MAX as usize {
        return Err(ContractError::InvalidState);
    }
    let mut out = Vec::with_capacity(len);
    out.extend_from_slice(STATE_MAGIC);
    out.extend_from_slice(&(blocks.len() as u32).to_be_bytes());
    for block in blocks {
        out.extend_from_slice(&block.bytes);
    }
    Ok(out)
}

/// Compress already-split block envelopes in parallel across `threads` worker
/// threads (order of results is preserved; each block is independent and
/// deterministic).
#[cfg(not(target_arch = "wasm32"))]
fn compress_blocks_parallel(
    envelopes: Vec<Vec<u8>>,
    threads: usize,
) -> Result<Vec<Vec<u8>>, ContractError> {
    let threads = threads.max(1).min(envelopes.len().max(1));
    if threads <= 1 || envelopes.len() <= 1 {
        return envelopes
            .iter()
            .map(|json| compress_block(BLOCK_TAG_BROTLI, json))
            .collect::<Result<Vec<_>, _>>()
            .map_err(ContractError::Deser);
    }
    let per = envelopes.len().div_ceil(threads);
    let mut results: Vec<Result<Vec<Vec<u8>>, String>> = Vec::new();
    std::thread::scope(|scope| {
        let handles: Vec<_> = envelopes
            .chunks(per)
            .map(|slice| {
                scope.spawn(move || {
                    slice
                        .iter()
                        .map(|json| compress_block(BLOCK_TAG_BROTLI, json))
                        .collect::<Result<Vec<_>, String>>()
                })
            })
            .collect();
        for handle in handles {
            results.push(
                handle
                    .join()
                    .unwrap_or_else(|_| Err("compression thread panicked".to_string())),
            );
        }
    });
    let mut blocks = Vec::with_capacity(envelopes.len());
    for result in results {
        blocks.extend(result.map_err(ContractError::Deser)?);
    }
    Ok(blocks)
}

/// Encode a state to canonical `EB2` bytes, compressing blocks in parallel on
/// up to `threads` threads. Records are sorted newest-first and split into
/// blocks of at most [`BLOCK_MAX_JSON_BYTES`] JSON (a single larger record gets
/// its own block), then blocks are ordered canonically.
///
/// Native only (`#[cfg(not(target_arch = "wasm32"))]`): the contract WASM never
/// compresses. Fails closed with [`ContractError::InvalidState`] if the JSON
/// exceeds [`MAX_DECOMPRESSED_BYTES`] or the encoded state exceeds
/// [`MAX_STATE_BYTES`].
#[cfg(not(target_arch = "wasm32"))]
pub fn encode_state_with_threads(
    state: &TimelineState,
    threads: usize,
) -> Result<Vec<u8>, ContractError> {
    let mut records = state.records.clone();
    records.sort_by(newest_first);
    let empty_len = serde_json::to_vec(&TimelineState {
        schema_version: state.schema_version,
        records: Vec::new(),
    })
    .map_err(|e| ContractError::Deser(e.to_string()))?
    .len();
    let mut envelopes: Vec<Vec<u8>> = Vec::new();
    let mut current: Vec<TimelineRecord> = Vec::new();
    let mut current_len = empty_len;
    for record in records {
        let record_len = serde_json::to_vec(&record)
            .map_err(|e| ContractError::Deser(e.to_string()))?
            .len();
        if !current.is_empty() {
            let add = record_len + 1; // comma separator
            if current_len + add > BLOCK_MAX_JSON_BYTES {
                let json = serde_json::to_vec(&TimelineState {
                    schema_version: state.schema_version,
                    records: std::mem::take(&mut current),
                })
                .map_err(|e| ContractError::Deser(e.to_string()))?;
                envelopes.push(json);
                current_len = empty_len;
            } else {
                current_len += add;
                current.push(record);
                continue;
            }
        }
        current_len += record_len;
        current.push(record);
    }
    if !current.is_empty() {
        let json = serde_json::to_vec(&TimelineState {
            schema_version: state.schema_version,
            records: current,
        })
        .map_err(|e| ContractError::Deser(e.to_string()))?;
        envelopes.push(json);
    }
    let total_json: usize = envelopes.iter().map(Vec::len).sum();
    if total_json > MAX_DECOMPRESSED_BYTES {
        return Err(ContractError::InvalidState);
    }
    let block_bytes = compress_blocks_parallel(envelopes, threads)?;
    let mut blocks: Vec<Block> = block_bytes
        .into_iter()
        .map(|bytes| Block {
            bytes,
            records: Vec::new(),
            schema_version: state.schema_version,
        })
        .collect();
    canonicalize_blocks(&mut blocks);
    serialize_blocks(&blocks)
}

/// Encode a state to canonical `EB2` bytes using all available cores.
#[cfg(not(target_arch = "wasm32"))]
pub fn encode_state(state: &TimelineState) -> Result<Vec<u8>, ContractError> {
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);
    encode_state_with_threads(state, threads)
}

/// Encode records as `EB2` delta bytes (an `EB2` block list) using all
/// available cores. This is what the app's plugin sends as `UpdateData::Delta`
/// for the timeline chunk contract.
#[cfg(not(target_arch = "wasm32"))]
pub fn build_delta_bytes(records: &[TimelineRecord]) -> Result<Vec<u8>, ContractError> {
    encode_state(&TimelineState {
        schema_version: SCHEMA_VERSION,
        records: records.to_vec(),
    })
}

/// Canonical record merge: dedup by `id`, normalize empty parent to `None`,
/// sort newest-first. Identical duplicates collapse; a **conflicting** record
/// that reuses an existing id fails closed with
/// [`ContractError::InvalidState`]. Pure and idempotent. No record-count cap
/// and never prunes.
fn normalize_record_parent(record: &mut TimelineRecord) {
    if matches!(record.parent.as_deref(), Some("")) {
        record.parent = None;
    }
}

pub fn normalize_records(
    records: impl IntoIterator<Item = TimelineRecord>,
) -> Result<Vec<TimelineRecord>, ContractError> {
    let mut by_id: BTreeMap<String, TimelineRecord> = BTreeMap::new();
    for mut record in records {
        normalize_record_parent(&mut record);
        match by_id.get(&record.id) {
            Some(current) if *current == record => {}
            Some(_) => return Err(ContractError::InvalidState),
            None => {
                by_id.insert(record.id.clone(), record);
            }
        }
    }
    let out: Vec<TimelineRecord> = by_id.into_values().collect();
    let mut out = apply_deletes(out);
    out.sort_by(newest_first);
    Ok(out)
}

/// Canonical whole-state merge. Fails closed on schema mismatch or duplicate
/// id conflict.
pub fn normalize_state(state: TimelineState) -> Result<TimelineState, ContractError> {
    if state.schema_version != SCHEMA_VERSION {
        return Err(ContractError::InvalidState);
    }
    Ok(TimelineState {
        schema_version: SCHEMA_VERSION,
        records: normalize_records(state.records)?,
    })
}

/// Summary entry: one `(id, digest)` per record.
#[derive(Serialize, Deserialize, Default)]
struct RecordSummary {
    id: String,
    digest: String,
}

#[derive(Serialize, Deserialize, Default)]
struct TimelineSummary {
    records: Vec<RecordSummary>,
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
        parameters: Parameters<'static>,
        state: State<'static>,
        _related: RelatedContracts<'static>,
    ) -> Result<ValidateResult, ContractError> {
        if !is_valid_chunk_label(parameters.as_ref()) {
            return Ok(ValidateResult::Invalid);
        }
        let bytes = state.as_ref();
        // An unwritten contract has no state yet; that is valid, not an error.
        if bytes.is_empty() {
            return Ok(ValidateResult::Valid);
        }
        // Decode (EB2 blocks, legacy EB1, legacy JSON) with bounded sizes, then
        // check schema, duplicate/conflicting ids and every record's signature.
        // Any decode failure — corrupt brotli, decompression bomb, unknown
        // magic — is Invalid fail-closed.
        match stored_state_is_valid(bytes) {
            Ok(()) => Ok(ValidateResult::Valid),
            Err(_) => Ok(ValidateResult::Invalid),
        }
    }

    /// Compression-free merge: decode the existing state blocks and each delta's
    /// blocks (decompress only — validation), then append the delta's blocks
    /// VERBATIM. Existing blocks are never re-compressed. Blocks are ordered by
    /// `blake3(encoded block bytes)`, identical blocks collapse, empty blocks
    /// and blocks whose records are all tombstoned/unauthorized are dropped. A
    /// no-op update returns the existing state bytes unchanged. See the module
    /// docs for the convergence invariant.
    ///
    /// ONE decompressed-JSON budget ([`MAX_DECOMPRESSED_BYTES`], 128 MiB) is
    /// shared by the base state and EVERY delta in this update — the cap bounds
    /// the total, not each payload separately. Records are moved (never cloned)
    /// from the decoded blocks into the merge map; blocks keep only their ids.
    fn update_state(
        parameters: Parameters<'static>,
        state: State<'static>,
        data: Vec<UpdateData<'static>>,
    ) -> Result<UpdateModification<'static>, ContractError> {
        if !is_valid_chunk_label(parameters.as_ref()) {
            return Err(ContractError::InvalidUpdate);
        }
        let base_bytes = state.as_ref();
        let base_is_v2 = base_bytes.starts_with(STATE_MAGIC);
        let mut decompressed_budget = MAX_DECOMPRESSED_BYTES;
        // Decode the base into blocks (`EB2`, legacy `EB1` body as one brotli
        // block, legacy JSON as one raw block).
        let mut blocks = decode_blocks_with_budget(base_bytes, &mut decompressed_budget)
            .map_err(|_| ContractError::InvalidState)?;
        if blocks.iter().any(|b| b.schema_version != SCHEMA_VERSION) {
            return Err(ContractError::InvalidState);
        }
        // Existing state is the node's already-validated stored state: do NOT
        // re-verify all Ed25519 signatures here. Records are MOVED out of the
        // blocks into `by_id` (no double-storing); each block keeps only its
        // record ids in `block_ids` (parallel to `blocks`) for the drop pass.
        // Reject duplicates inside one block and conflicting reuse across
        // blocks; identical overlap across blocks collapses. `parent: ""`
        // normalizes to `None` so replays compare equal.
        let mut by_id: BTreeMap<String, TimelineRecord> = BTreeMap::new();
        let mut block_ids: Vec<Vec<String>> = Vec::with_capacity(blocks.len());
        for block in &mut blocks {
            let records = std::mem::take(&mut block.records);
            let mut seen_in_block: std::collections::HashSet<String> =
                std::collections::HashSet::new();
            let mut ids: Vec<String> = Vec::with_capacity(records.len());
            for mut record in records {
                normalize_record_parent(&mut record);
                if !seen_in_block.insert(record.id.clone()) {
                    return Err(ContractError::InvalidState);
                }
                ids.push(record.id.clone());
                match by_id.get(&record.id) {
                    Some(existing) if *existing == record => {}
                    Some(_) => return Err(ContractError::InvalidState),
                    None => {
                        by_id.insert(record.id.clone(), record);
                    }
                }
            }
            block_ids.push(ids);
        }

        // Cheap pre-loop guard against quadratic merges from tiny deltas.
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
            let payloads: Vec<Vec<u8>> = match update {
                UpdateData::State(s) => vec![s.as_ref().to_vec()],
                UpdateData::Delta(d) => vec![d.as_ref().to_vec()],
                UpdateData::StateAndDelta { state, delta } => {
                    vec![state.as_ref().to_vec(), delta.as_ref().to_vec()]
                }
                _ => Vec::new(),
            };
            for payload in payloads {
                // Shares the ONE budget with the base and every other delta.
                let mut delta_blocks = decode_blocks_with_budget(&payload, &mut decompressed_budget)
                    .map_err(|_| ContractError::InvalidDelta)?;
                if delta_blocks
                    .iter()
                    .any(|b| b.schema_version != SCHEMA_VERSION)
                {
                    return Err(ContractError::InvalidDelta);
                }
                // Take the records out (owned, no clone) and validate: duplicate
                // id INSIDE one block is rejected; identical duplicates ACROSS
                // blocks collapse; conflicting reuse of an id is rejected (both
                // inside this delta and against the existing state). Delete
                // authorization is not checked here — unauthorized markers are
                // dropped by [`apply_deletes`], keeping the result
                // order-independent.
                let mut delta_records: Vec<Vec<TimelineRecord>> =
                    Vec::with_capacity(delta_blocks.len());
                for block in &mut delta_blocks {
                    for record in &mut block.records {
                        normalize_record_parent(record);
                    }
                    delta_records.push(std::mem::take(&mut block.records));
                }
                {
                    let mut seen: std::collections::HashMap<&str, (usize, usize)> =
                        std::collections::HashMap::new();
                    for (bi, records) in delta_records.iter().enumerate() {
                        let mut in_block: std::collections::HashSet<&str> =
                            std::collections::HashSet::new();
                        for (ri, record) in records.iter().enumerate() {
                            if !in_block.insert(record.id.as_str()) {
                                return Err(ContractError::InvalidDelta);
                            }
                            match seen.get(record.id.as_str()) {
                                Some(&(bi2, ri2)) => {
                                    if delta_records[bi2][ri2] != *record {
                                        return Err(ContractError::InvalidDelta);
                                    }
                                }
                                None => {
                                    seen.insert(record.id.as_str(), (bi, ri));
                                }
                            }
                            if let Some(existing) = by_id.get(&record.id) {
                                if existing != record {
                                    return Err(ContractError::InvalidDelta);
                                }
                            }
                            if !record_is_valid(record) {
                                return Err(ContractError::InvalidDelta);
                            }
                        }
                    }
                }
                // Append each delta block VERBATIM unless every one of its
                // records is already present identically (idempotent replay).
                for (block, records) in delta_blocks.into_iter().zip(delta_records) {
                    if records.is_empty() {
                        continue;
                    }
                    let all_known = records
                        .iter()
                        .all(|record| by_id.get(&record.id) == Some(record));
                    if !all_known {
                        block_ids
                            .push(records.iter().map(|record| record.id.clone()).collect());
                        blocks.push(block);
                    }
                    for record in records {
                        by_id.entry(record.id.clone()).or_insert(record);
                    }
                }
            }
        }

        // Final logical pass: canonical delete + purge semantics over the
        // merged record set ([`apply_deletes_detailed`] is a pure function of
        // the set, so the result never depends on arrival order and is never
        // rejected). Malicious (unauthorized) delete markers and purges are
        // simply dropped; targets of any authorized delete are tombstoned; a
        // marker whose target is still absent stays; delete markers themselves
        // are never tombstoned — a `purge` hides one from the live view while
        // its block is retained (it is what keeps the target tombstoned).
        let merged_records: Vec<TimelineRecord> = by_id.into_values().collect();
        let live_ids: std::collections::HashSet<String> =
            apply_deletes_detailed(merged_records).retained;
        // Drop blocks with no live record left (all records tombstoned or
        // dropped malicious markers). A mixed block keeps its compressed bytes:
        // the compression-free contract cannot rewrite a block, and reads hide
        // its dead records via [`apply_deletes`] (deletion is a logical
        // tombstone; bytes are erased only when the whole block dies).
        let mut kept: Vec<Block> = Vec::with_capacity(blocks.len());
        for (block, ids) in blocks.into_iter().zip(block_ids.into_iter()) {
            if ids.iter().any(|id| live_ids.contains(id)) {
                kept.push(block);
            }
        }
        let mut blocks = kept;
        canonicalize_blocks(&mut blocks);
        let encoded = serialize_blocks(&blocks)?;
        // No-op update: nothing appended or dropped and the base was already
        // canonical `EB2` — return the existing state bytes unchanged.
        if base_is_v2 && encoded.as_slice() == base_bytes {
            return Ok(UpdateModification::valid(State::from(base_bytes.to_vec())));
        }
        Ok(UpdateModification::valid(State::from(encoded)))
    }

    /// Summary = `(id, digest)` for the effective records (the live view plus
    /// purged delete markers, which are hidden from reads but still needed by
    /// lagging peers), sorted by id. Tombstoned records are omitted so a
    /// deleted post is not advertised.
    fn summarize_state(
        _parameters: Parameters<'static>,
        state: State<'static>,
    ) -> Result<StateSummary<'static>, ContractError> {
        let blocks = decode_blocks(state.as_ref())?;
        let retained = blocks_retained_records(&blocks)?;
        let mut records: Vec<RecordSummary> = retained
            .iter()
            .map(|record| RecordSummary {
                id: record.id.clone(),
                digest: record_digest(record),
            })
            .collect();
        records.sort_by(|a, b| a.id.cmp(&b.id));
        records.dedup_by(|a, b| a.id == b.id && a.digest == b.digest);
        let summary = TimelineSummary { records };
        let bytes =
            serde_json::to_vec(&summary).map_err(|e| ContractError::Deser(e.to_string()))?;
        Ok(StateSummary::from(bytes))
    }

    /// Return only records the requester's summary does not name (or holds a
    /// different digest of). Up-to-date peer gets a literally empty delta.
    ///
    /// Compression-free: the delta is the subset of the stored blocks that
    /// contain a missing record, carried over VERBATIM as canonical `EB2` bytes
    /// (a block may also contain records the peer already has; replay is an
    /// idempotent no-op).
    fn get_state_delta(
        _parameters: Parameters<'static>,
        state: State<'static>,
        summary: StateSummary<'static>,
    ) -> Result<StateDelta<'static>, ContractError> {
        let blocks = decode_blocks(state.as_ref())?;
        let retained = blocks_retained_records(&blocks)?;
        let known = parse_summary(summary.as_ref())?;
        let known_records: std::collections::HashMap<String, String> = known
            .records
            .into_iter()
            .map(|item| (item.id, item.digest))
            .collect();
        let missing: std::collections::HashSet<String> = retained
            .into_iter()
            .filter(|record| {
                known_records.get(&record.id).map(String::as_str)
                    != Some(record_digest(record).as_str())
            })
            .map(|record| record.id)
            .collect();
        if missing.is_empty() {
            return Ok(StateDelta::from(vec![]));
        }
        let mut selected: Vec<Block> = blocks
            .into_iter()
            .filter(|block| block.records.iter().any(|record| missing.contains(&record.id)))
            .map(|block| Block {
                bytes: block.bytes,
                records: Vec::new(),
                schema_version: block.schema_version,
            })
            .collect();
        canonicalize_blocks(&mut selected);
        Ok(StateDelta::from(serialize_blocks(&selected)?))
    }
}
