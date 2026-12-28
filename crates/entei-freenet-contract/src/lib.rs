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
//! `parameters` MUST be either the standard label
//! `YYYY-MM-DD HH:MM:SS.mmm` (23 ASCII bytes; separator is a single space only)
//! or the same-millisecond branch form `YYYY-MM-DD HH:MM:SS.mmm-<N>` where `N`
//! is a leading-zero-free positive integer in `1..=9999` (so `-0`, `-01` and
//! `-10000` are rejected). The date is a **real calendar date** (leap years
//! honored, year 0 rejected) and the time components are strictly in range
//! (`00..=23`, `00..=59`, `00..=59`, `000..=999`). This is the exact same
//! strictness as the Board contract's label validation.
//! Malformed parameters are rejected (`validate_state` → `Invalid`,
//! `update_state` → `InvalidUpdate`). Different labels yield different
//! instance ids from the same WASM code.
//!
//! **Client responsibility (not enforceable here):** a deterministic WASM
//! contract has no clock, so it cannot tell whether a chunk is in the past or
//! "now". The contract therefore validates only label, signature and size.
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
//!       "comments_enabled": null,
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
//! `id` derivation (v4, mathematically immutable): **mutable / display /
//! snapshot attributes are completely excluded from the id**. Only the
//! logical identity of the action contributes:
//!
//! - `post` / `reply`: `blake3("entei timeline id v4" ‖ lp(kind) ‖ lp(author)
//!   ‖ lp(parent) ‖ u64be(created_at) ‖ lp(message))`
//! - `like`: `blake3("entei timeline id v4" ‖ lp("like") ‖ lp(author) ‖
//!   lp(parent))` (`created_at` excluded: liking the same target from any
//!   device at any time collapses to ONE id)
//! - `delete`: `blake3("entei timeline id v4" ‖ lp("delete") ‖ lp(author) ‖
//!   lp(parent))` (idempotent)
//! - `purge`: `blake3("entei timeline id v4" ‖ lp("purge") ‖ lp(author) ‖
//!   lp(parent))` (idempotent)
//!
//! So renaming an author, changing their handle, re-snapshotting
//! `reply_to_copy`, or carrying the same post through two migration paths
//! yields the **exact same id** — duplicates are structurally impossible.
//!
//! ## Identity / signature
//!
//! Every record is signed by its author's key set (`RECORD_DOMAIN` =
//! `b"entei timeline record v4"`). `author` is
//! `base58(key_set_id(AUTHOR_DOMAIN, keys))`; the contract recomputes it from
//! `pubkey` and rejects a mismatch, so the signing key authenticates the
//! identity id. The signed payload (`record_signing_payload`) commits to the
//! `id` PLUS every display/snapshot field (`kind`, `author`, `name`, `handle`,
//! `message`, `created_at`, `parent`, `reply_to_copy`, `comments_enabled` and,
//! only when present, the canonical JSON of `extra`), so tampering stays
//! impossible and the author/name/handle at signing time stay traceable.
//!
//! ### Mutable metadata convergence (`record_wins`)
//!
//! Because the id excludes mutable metadata, two records may share one id
//! with different `name`/`handle`/`reply_to_copy`/`comments_enabled`/`extra`
//! (e.g. a re-signed version after a rename, or a second snapshot of the same
//! reply). Both must be authentically signed by the same author. Instead of
//! rejecting with `InvalidDelta` (which would let a legitimate update stall the
//! chunk), the contract folds them with a deterministic total order
//! ([`record_wins`] over signing payload ‖ pubkey — content only, the same
//! basis as `record_digest`, never `sig`) so every peer keeps the same single
//! winner: no duplicate, no deadlock. Blocks whose records all lost the fold
//! are dropped from stored state, so the two arrival orders converge to the
//! exact same block set and bytes.
//!
//! ### Forward-compatible envelope
//!
//! - `comments_enabled: Option<bool>` (`#[serde(default)]`): `post` accepts
//!   `None` (default open) / `Some(true)` / `Some(false)`; `reply`, `like`,
//!   `delete`, `purge` reject `Some(true)` (only `None` or `Some(false)`).
//! - `extra: Option<Map<String, Value>>` (`#[serde(default)]`,
//!   `skip_serializing_if = "Option::is_none"`): an optional, size-bounded
//!   (≤ [`MAX_EXTRA_BYTES`] canonical JSON) extension bag for future fields.
//!   Every object key (nested included) must be printable non-space ASCII
//!   (`0x21..=0x7E`) so Rust UTF-8 and JS UTF-16 key ordering can never differ.
//!   When `None` it is NOT mixed into the signing payload (so a record without
//!   `extra` has a stable signature regardless of future additions); when
//!   present its canonical JSON (sorted keys) IS signed, so it is tamper-proof.
//!
//! ## State encoding (`EB2` / brotli blocks)
//!
//! The stored state bytes are [`STATE_MAGIC`] (`b"EB2"`) followed by
//! `u32be block_count` and `block_count` blocks. Each block is
//! `u8 tag ‖ u32be payload_len ‖ payload` where `tag = 1` means the payload is
//! a brotli stream ([`BROTLI_QUALITY`], [`BROTLI_LGWIN`]) of a
//! [`TimelineState`] JSON envelope ("compressed block").
//!
//! **This generation accepts ONLY `EB2` blocks with `BLOCK_TAG_BROTLI`
//! (`tag = 1`)** (plus empty bytes / trimmed `null` as the initial empty
//! state). Legacy plain JSON objects, legacy `EB1`, and `BLOCK_TAG_RAW`
//! (`tag = 0`) blocks are REJECTED by `validate_state` / `update_state` /
//! `validate_delta` / every read path (`parse_state`, `summarize_state`,
//! `get_state_delta`, `decode_state_canonical`). Because a new WASM is a new
//! code hash / instance, no migration formats need to be readable here, and
//! refusing them structurally eliminates states that `get_state_delta` could
//! not serve. Retired generations remain readable only through the
//! migration-only [`decode_retired_state_records`] (plain JSON / `EB1` / `EB2`
//! including RAW).
//!
//! **The contract never compresses.** Compression happens outside (native
//! plugin, all cores); the contract decompresses blocks only to validate
//! signatures / dedupe / delete rules, then appends incoming delta blocks
//! **verbatim**. Deltas use the exact same `EB2` encoding (`UpdateData::Delta`
//! bytes = an `EB2` block list), so `update_state` never re-compresses existing
//! blocks. Update cost is one decompress-all plus validation, independent of
//! the state size as far as compression is concerned.
//!
//! Decompression is bounded: invalid brotli, a corrupt stream, or total
//! decompressed JSON above [`MAX_DECOMPRESSED_BYTES`] fails closed (`Invalid` /
//! `InvalidState` / `InvalidDelta`).
//!
//! ### Convergence invariant (canonical block set)
//!
//! A stored `EB2` state is the canonical serialization of a *set* of blocks:
//! blocks are deduplicated by their encoded bytes, sorted ascending by
//! `blake3(encoded block bytes)`, empty blocks and blocks whose records are all
//! tombstoned targets OR all lost the [`record_wins`] fold are dropped. A delta
//! block is appended verbatim iff it contributes at least one record that is
//! new or wins the v4 [`record_wins`] total order; blocks whose records are all
//! already present (or all lose) are skipped. A no-op update (nothing appended,
//! nothing dropped) returns the existing state bytes unchanged. Therefore two
//! peers that absorb the same set of deltas in any order (or with duplicates)
//! end with byte-identical state. Known limit: the block *partitioning* is a
//! function of the incoming deltas (each delta is encoded into blocks by the
//! sender), so peers absorbing the same records batched into different deltas
//! can end with different block boundaries — logically equal state, not
//! byte-equal. Delete and purge markers are records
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
//! ### Bloat / DoS guards on the block set
//!
//! - **Contribution rule**: a delta block with zero new-or-winning records is
//!   never appended (a pure-duplicate replay is a no-op).
//! - **Redundancy budget** ([`MAX_DUPLICATE_RECORD_SLOTS`]): a stored block set
//!   may hold at most `unique_ids + max(unique_ids, MAX_DUPLICATE_RECORD_SLOTS)`
//!   record slots. Anti-entropy sends whole blocks verbatim, so a legitimate
//!   block may contain records the receiver already has (e.g. 99 known + 1
//!   new) — that bounded overlap is allowed; unbounded partial-duplicate block
//!   inflation is rejected fail-closed.
//! - **Pending marker cap** ([`MAX_PENDING_MARKERS`]): the number of `delete`
//!   or `purge` markers whose `parent` is absent from the record set is capped
//!   (order-reversal handling still works below the cap; flooding fake parent
//!   ids cannot fill the chunk).
//!
//! ## Limits (fail-closed, never pruned)
//!
//! There is **no record-count cap**. Two byte bounds apply:
//!
//! - **stored (compressed) state** [`MAX_STATE_BYTES`] = 10 MiB: an
//!   operational cap for this contract, deliberately below Freenet's 50 MiB
//!   ceiling. Because the payload is brotli-compressed, more than 10 MiB of
//!   JSON content fits. An `EB2` payload over 10 MiB (or a merge whose
//!   encoded state exceeds 10 MiB) is rejected fail-closed.
//! - **decompressed JSON** [`MAX_DECOMPRESSED_BYTES`] = 128 MiB: keeps the
//!   worst case under the wasmtime 256 MiB memory ceiling. The bounded
//!   decompressor stops at this limit, so a compression bomb cannot exhaust
//!   contract memory. In `update_state` the base state is decoded with its own
//!   fresh 128 MiB budget and all deltas of that update share a separate
//!   128 MiB budget; the resulting stored state's total decompressed size is
//!   also bounded by 128 MiB (so a base near 100 MiB still accepts a small
//!   delta, while the output stays valid for `validate_state`).
//! - **legacy raw JSON** is bounded by [`MAX_STATE_BYTES`] (10 MiB) in the
//!   retired-generation migration decoder only (not accepted here).
//!
//! Over-limit merges fail closed. A capacity overflow (stored bytes over
//! [`MAX_STATE_BYTES`], decompressed bytes over [`MAX_DECOMPRESSED_BYTES`]) is
//! reported as a structured [`ContractError::Other`] whose text contains
//! [`CAPACITY_EXCEEDED_CODE`] (predicate [`is_capacity_exceeded_error`],
//! substring match so node-side prefix wrapping still matches),
//! distinguishable from a malformed delta. The previous state is kept untouched
//! and nothing is dropped.
//!
//! ## Convergence
//!
//! `update_state` is an idempotent commutative merge:
//!
//! 1. Records are deduplicated by `id` and sorted `(created_at, id)`
//!    descending. An **identical** replay of an existing id is a no-op
//!    (idempotent); a record with the same id but different mutable metadata
//!    that is **validly signed by the same author** is folded deterministically
//!    by [`record_wins`] (no rejection, no deadlock, no duplicate).
//! 2. Duplicate ids inside one block are rejected; identical or validly signed
//!    duplicates across blocks fold to one winner.
//! 3. `schema_version` must equal [`SCHEMA_VERSION`] (`1`).
//! 4. A merge exceeding [`MAX_STATE_BYTES`] (or the decompressed budget, or the
//!    redundancy/pending-marker guards) fails closed.
//!
//! `summarize_state` returns `(id, digest)` per retained record (the live view
//! plus purged `delete` markers, so a lagging peer that still holds a purged
//! marker's target learns it) so `get_state_delta` resends records the
//! requester lacks or holds with a different digest. `record_digest` hashes the
//! normalized record content (signing payload + pubkey) and NOT the `sig`
//! bytes, so randomized future signature algorithms still converge.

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
/// stream of the full `TimelineState` JSON). NOT accepted by this generation;
/// readable only through the retired-generation migration decoder
/// ([`decode_retired_state_records`]).
pub const LEGACY_EB1_MAGIC: &[u8; 3] = b"EB1";

/// Block tag 0: payload is raw (uncompressed) `TimelineState` JSON. This
/// generation REJECTS it (current states/deltas must be brotli blocks); it is
/// only readable by retired-generation migration decoding.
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

/// Hard cap on the **stored (compressed) state** bytes: 10 MiB. This is an
/// operational limit for this contract, not Freenet's ceiling (Freenet's
/// transport cap is 50 MiB `MAX_STATE_SIZE` in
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
/// In `update_state` the base state is decoded with its own fresh
/// [`MAX_DECOMPRESSED_BYTES`] budget while all deltas of that update share a
/// separate [`MAX_DECOMPRESSED_BYTES`] budget, and the merged stored state's
/// total decompressed size must stay within [`MAX_DECOMPRESSED_BYTES`].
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

/// Upper bound on the canonical JSON size of a record's forward-compatible
/// `extra` map, in bytes. Keeps future extension fields bounded.
pub const MAX_EXTRA_BYTES: usize = 4096;

/// Maximum number of pending `delete`/`purge` markers whose `parent` is not
/// present in the record set. Bounds DoS by flooding fake parent ids while
/// still covering legitimate out-of-order arrival.
pub const MAX_PENDING_MARKERS: usize = 4096;

/// Maximum redundant record slots in the stored block set beyond
/// `unique_ids`: stored slots may not exceed
/// `unique_ids + max(unique_ids, MAX_DUPLICATE_RECORD_SLOTS)`. Allows bounded
/// anti-entropy block overlap (whole blocks may contain known records) while
/// blocking partial-duplicate block inflation.
pub const MAX_DUPLICATE_RECORD_SLOTS: usize = 1024;

/// Prefix of a structured capacity-overflow error returned as
/// [`ContractError::Other`] (stored bytes > [`MAX_STATE_BYTES`] or decompressed
/// bytes > [`MAX_DECOMPRESSED_BYTES`]). Use [`is_capacity_exceeded_error`] to
/// discriminate it from malformed-delta errors.
pub const CAPACITY_EXCEEDED_CODE: &str = "CHUNK_CAPACITY_EXCEEDED";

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
pub const RECORD_DOMAIN: &[u8] = b"entei timeline record v4";

/// Domain for the canonical logical record id (see [`canonical_record_id`]).
pub const ID_DOMAIN: &[u8] = b"entei timeline id v4";

/// Domain for the content digest (see [`record_digest`]).
pub const DIGEST_DOMAIN: &[u8] = b"entei timeline record digest v4";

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
    /// Canonical logical id (v4): 64 lowercase hex chars derived ONLY from
    /// immutable fields (see [`canonical_record_id`]); mutable display fields
    /// (`name`, `handle`, `reply_to_copy`, `comments_enabled`, `extra`) are
    /// excluded, so the same logical action always has the same id.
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
    /// Whether comments are enabled for this record (signed). `post` accepts
    /// `None` (default open), `Some(true)` or `Some(false)`; `reply`, `like`,
    /// `delete` and `purge` accept only `None` or `Some(false)`.
    #[serde(default)]
    pub comments_enabled: Option<bool>,
    /// Forward-compatible extension bag (signed when present, size-bounded by
    /// [`MAX_EXTRA_BYTES`]). Absent from JSON and from the signing payload when
    /// `None`, so future field additions never rotate this contract's keys.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra: Option<serde_json::Map<String, serde_json::Value>>,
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

/// True when `parameters` is a strict chunk label:
///
/// - standard: `YYYY-MM-DD HH:MM:SS.mmm` (23 ASCII bytes, space separator);
/// - same-millisecond branch: `YYYY-MM-DD HH:MM:SS.mmm-<N>` where `N` is a
///   leading-zero-free positive integer in `1..=9999` (`-0`, `-01`, `-10000`
///   are rejected).
///
/// The date must be a real calendar date (leap years honored, year 0 rejected)
/// and the time must be in `00..=23` / `00..=59` / `00..=59` / `000..=999`.
/// This mirrors the Board contract's strict label validation.
pub fn is_valid_chunk_label(parameters: &[u8]) -> bool {
    if parameters.len() < 23 {
        return false;
    }
    let digits = |range: std::ops::Range<usize>| -> Option<u32> {
        let slice = &parameters[range];
        if !slice.iter().all(|b| b.is_ascii_digit()) {
            return None;
        }
        Some(slice.iter().fold(0u32, |acc, b| acc * 10 + (b - b'0') as u32))
    };
    if parameters[4] != b'-'
        || parameters[7] != b'-'
        || parameters[10] != b' '
        || parameters[13] != b':'
        || parameters[16] != b':'
        || parameters[19] != b'.'
    {
        return false;
    }
    let (Some(year), Some(month), Some(day), Some(hour), Some(minute), Some(second), Some(ms)) = (
        digits(0..4),
        digits(5..7),
        digits(8..10),
        digits(11..13),
        digits(14..16),
        digits(17..19),
        digits(20..23),
    ) else {
        return false;
    };
    if year == 0 || !(1..=12).contains(&month) {
        return false;
    }
    let is_leap_year = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year => 29,
        2 => 28,
        _ => 0,
    };
    if day < 1 || day > max_day {
        return false;
    }
    if hour > 23 || minute > 59 || second > 59 || ms > 999 {
        return false;
    }
    if parameters.len() == 23 {
        return true;
    }
    // Optional same-millisecond branch suffix: `-<N>`, N in 1..=9999,
    // no leading zeros.
    if parameters[23] != b'-' {
        return false;
    }
    let suffix = &parameters[24..];
    if suffix.is_empty() || suffix.len() > 4 {
        return false;
    }
    if suffix[0] == b'0' || !suffix.iter().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let branch = suffix
        .iter()
        .fold(0u32, |acc, b| acc * 10 + (b - b'0') as u32);
    (1..=9999).contains(&branch)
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

/// Writes a JSON value in canonical form: object keys sorted, no whitespace.
/// Deterministic independent of `serde_json` map implementation details.
fn write_canonical_json(value: &serde_json::Value, out: &mut String) {
    use serde_json::Value;
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Number(number) => out.push_str(&number.to_string()),
        Value::String(text) => {
            out.push_str(&serde_json::to_string(text).unwrap_or_else(|_| "\"\"".to_string()))
        }
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_canonical_json(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push('{');
            for (index, key) in keys.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(
                    &serde_json::to_string(key).unwrap_or_else(|_| "\"\"".to_string()),
                );
                out.push(':');
                write_canonical_json(&map[*key], out);
            }
            out.push('}');
        }
    }
}

/// Canonical JSON of a record's `extra` map (sorted keys, no whitespace).
fn canonical_extra_json(extra: &serde_json::Map<String, serde_json::Value>) -> String {
    let mut out = String::new();
    write_canonical_json(&serde_json::Value::Object(extra.clone()), &mut out);
    out
}

/// True when every object key in `value` (recursively through nested objects
/// and arrays) is printable non-space ASCII (`0x21..=0x7E`). This removes any
/// Rust UTF-8 vs JS UTF-16 key-ordering divergence from `extra`.
fn extra_keys_are_ascii(value: &serde_json::Value) -> bool {
    use serde_json::Value;
    match value {
        Value::Object(map) => map.iter().all(|(key, child)| {
            key.bytes().all(|b| (0x21..=0x7E).contains(&b)) && extra_keys_are_ascii(child)
        }),
        Value::Array(items) => items.iter().all(extra_keys_are_ascii),
        _ => true,
    }
}

fn extra_is_valid(extra: &serde_json::Map<String, serde_json::Value>) -> bool {
    extra_keys_are_ascii(&serde_json::Value::Object(extra.clone()))
        && canonical_extra_json(extra).len() <= MAX_EXTRA_BYTES
}

/// The v4 mutable-metadata signing payload (domain-separated by
/// [`RECORD_DOMAIN`] at signing/verification time):
///
/// ```text
/// payload = lp(id) ‖ lp(kind) ‖ lp(author) ‖ lp(name) ‖ lp(handle)
///         ‖ lp(message) ‖ u64be created_at ‖ lp(parent)
///         ‖ u8 has_reply_to_copy [ ‖ lp(id) ‖ lp(author) ‖ lp(name)
///                                  ‖ lp(handle) ‖ lp(message)
///                                  ‖ u64be created_at ]
///         ‖ u8 comments_enabled (0 none, 1 false, 2 true)
///         ‖ u8 has_extra [ lp(canonical_extra_json) ]
/// ```
///
/// (`lp` = u32be length prefix + bytes; `parent` is `""` for no parent;
/// `extra` is omitted when `None`.)
fn record_payload_fields(record: &TimelineRecord) -> Vec<u8> {
    let parent = parent_id_of(&record.parent);
    let mut out = Vec::new();
    push_len_prefixed(&mut out, record.id.as_bytes());
    push_len_prefixed(&mut out, record.kind.as_str().as_bytes());
    push_len_prefixed(&mut out, record.author.as_bytes());
    push_len_prefixed(&mut out, record.name.as_bytes());
    push_len_prefixed(&mut out, record.handle.as_bytes());
    push_len_prefixed(&mut out, record.message.as_bytes());
    out.extend_from_slice(&record.created_at.to_be_bytes());
    push_len_prefixed(&mut out, parent.as_bytes());
    match &record.reply_to_copy {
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
    out.push(match record.comments_enabled {
        None => 0,
        Some(false) => 1,
        Some(true) => 2,
    });
    match &record.extra {
        None => out.push(0),
        Some(extra) => {
            out.push(1);
            push_len_prefixed(&mut out, canonical_extra_json(extra).as_bytes());
        }
    }
    out
}

/// The canonical logical id (v4): 64 lowercase hex chars derived ONLY from
/// immutable fields, **excluding** mutable/display/snapshot attributes
/// (`name`, `handle`, `reply_to_copy`, `comments_enabled`, `extra`):
///
/// - `post` / `reply`:
///   `hex(blake3("entei timeline id v4" ‖ lp(kind) ‖ lp(author) ‖ lp(parent)
///   ‖ u64be(created_at) ‖ lp(message)))`
/// - `like` / `delete` / `purge`:
///   `hex(blake3("entei timeline id v4" ‖ lp(kind) ‖ lp(author) ‖ lp(parent)))`
///   (`created_at`, `name`, `handle` and snapshots are excluded: repeating the
///   action from any device at any time collapses to ONE id).
///
/// `parent` is `""` for no parent; `lp` = u32be length prefix + bytes.
pub fn canonical_record_id(
    kind: RecordKind,
    author: &str,
    message: &str,
    created_at: u64,
    parent: &str,
) -> String {
    let mut payload = Vec::new();
    push_len_prefixed(&mut payload, kind.as_str().as_bytes());
    push_len_prefixed(&mut payload, author.as_bytes());
    match kind {
        RecordKind::Post | RecordKind::Reply => {
            push_len_prefixed(&mut payload, parent.as_bytes());
            payload.extend_from_slice(&created_at.to_be_bytes());
            push_len_prefixed(&mut payload, message.as_bytes());
        }
        RecordKind::Like | RecordKind::Delete | RecordKind::Purge => {
            push_len_prefixed(&mut payload, parent.as_bytes());
        }
    }
    let mut hasher = blake3::Hasher::new();
    hasher.update(ID_DOMAIN);
    hasher.update(&payload);
    hex_encode(hasher.finalize().as_bytes())
}

/// The canonical v4 signing payload for a record (see [`RECORD_DOMAIN`]):
/// commits to `id` plus every display/snapshot/extension field so tampering is
/// impossible while the id stays logically immutable. `pubkey` is not in the
/// payload: swapping the key set changes `author`, which is in the payload.
///
/// Single source of truth: clients sign exactly these bytes and the contract
/// verifies exactly these bytes.
pub fn record_signing_payload(record: &TimelineRecord) -> Vec<u8> {
    record_payload_fields(record)
}

/// Content digest of a record: `hex(blake3("entei timeline record digest v4"
/// ‖ signing_payload ‖ lp(pubkey)))` — derived from the normalized record
/// content and **not** from the signature bytes, so a future randomized
/// signature algorithm still converges. Used by `summarize_state` /
/// `get_state_delta` to detect divergence for the same id.
pub fn record_digest(record: &TimelineRecord) -> String {
    let mut buf = Vec::new();
    buf.extend_from_slice(DIGEST_DOMAIN);
    buf.extend_from_slice(&record_signing_payload(record));
    push_len_prefixed(&mut buf, record.pubkey.as_bytes());
    hex_encode(blake3::hash(&buf).as_bytes())
}

/// Total order key for records sharing one id: `signing_payload ‖ lp(pubkey)`
/// — content only, **not** the `sig` bytes, exactly the same content basis as
/// [`record_digest`] (so a future randomized signature algorithm still
/// converges).
fn record_order_key(record: &TimelineRecord) -> Vec<u8> {
    let mut buf = record_signing_payload(record);
    push_len_prefixed(&mut buf, record.pubkey.as_bytes());
    buf
}

/// Deterministic total-order fold for two records with the **same id**
/// (both must already be authentic: same id implies same author). Returns
/// `true` when `candidate` wins and replaces `current`. Larger order key wins;
/// the order is antisymmetric and transitive on all content fields, so peers
/// converge to exactly one record regardless of arrival order.
pub fn record_wins(candidate: &TimelineRecord, current: &TimelineRecord) -> bool {
    record_order_key(candidate) > record_order_key(current)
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
///    - `post`: parent empty/null, no `reply_to_copy`; `comments_enabled` may
///      be `None`, `Some(true)` or `Some(false)`;
///    - `reply`: parent = 64-lower-hex id != own id, `reply_to_copy` present
///      with valid shape; `comments_enabled` must be `None` or `Some(false)`;
///    - `like`: parent = 64-lower-hex id != own id, `message == "like"`, no
///      `reply_to_copy`; `comments_enabled` must be `None` or `Some(false)`;
///    - `delete`: parent = 64-lower-hex id != own id, `message == "delete"`,
///      no `reply_to_copy`; `comments_enabled` must be `None` or `Some(false)`;
///    - `purge`: parent = 64-lower-hex id != own id, `message == "purge"`,
///      no `reply_to_copy`; `comments_enabled` must be `None` or `Some(false)`;
///    - `extra`, when present, must be at most [`MAX_EXTRA_BYTES`] canonical
///      JSON;
/// 3. `id == canonical_record_id(kind, author, message, created_at, parent)`
///    (v4: mutable metadata is NOT part of the id);
/// 4. `pubkey` decodes canonically and `author == base58(key_set_id(...))`;
/// 5. `sig` decodes canonically and `verify_exact(REQUIRED_ALGS,
///    RECORD_DOMAIN, record_signing_payload(record), sigs)` passes (the v4
///    payload commits to `id` plus every display/snapshot/extension field).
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
    if let Some(extra) = &record.extra {
        if !extra_is_valid(extra) {
            return false;
        }
    }
    // Only `post` may carry `comments_enabled = Some(true)`.
    if record.kind != RecordKind::Post && record.comments_enabled == Some(true) {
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
            &record.message,
            record.created_at,
            parent,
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

/// True when `bytes` trimmed of ASCII whitespace is exactly `null` (the
/// initial empty state accepted by every generation of the contract).
fn is_legacy_null(bytes: &[u8]) -> bool {
    let start = bytes
        .iter()
        .position(|b| !b.is_ascii_whitespace())
        .unwrap_or(bytes.len());
    let end = bytes
        .iter()
        .rposition(|b| !b.is_ascii_whitespace())
        .map(|i| i + 1)
        .unwrap_or(start);
    &bytes[start..end] == b"null"
}

/// True when `bytes` should be interpreted as legacy uncompressed JSON: the
/// first non-whitespace byte is `{`, or the trimmed prefix is `null`.
/// (Only used by [`decode_retired_state_records`].)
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

/// Structured capacity-overflow error (`ContractError::Other` whose text
/// starts with [`CAPACITY_EXCEEDED_CODE`]). Use
/// [`is_capacity_exceeded_error`] to discriminate it from malformed payloads.
fn capacity_exceeded(detail: &str) -> ContractError {
    ContractError::Other(format!("{CAPACITY_EXCEEDED_CODE}: {detail}"))
}

/// True when `err` is the structured capacity-overflow error produced by this
/// contract (stored bytes over [`MAX_STATE_BYTES`] or decompressed bytes over
/// [`MAX_DECOMPRESSED_BYTES`]). Uses a **substring** match on
/// [`CAPACITY_EXCEEDED_CODE`] so node-side prefix wrapping still matches.
pub fn is_capacity_exceeded_error(err: &ContractError) -> bool {
    matches!(err, ContractError::Other(message) if message.contains(CAPACITY_EXCEEDED_CODE))
}

/// Keep a structured capacity-overflow error when mapping decode failures to a
/// contract-specific error; map everything else to `fallback`.
fn preserve_capacity(err: ContractError, fallback: ContractError) -> ContractError {
    if is_capacity_exceeded_error(&err) {
        err
    } else {
        fallback
    }
}

/// Bounded brotli decompression: read at most `max` + 1 bytes; exceeding the
/// limit is a structured capacity error, a corrupt stream is a deser error.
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
        return Err(capacity_exceeded(
            "decompressed state exceeds MAX_DECOMPRESSED_BYTES (128 MiB)",
        ));
    }
    Ok(out)
}

/// One decoded state block: the canonical encoded bytes
/// (`tag ‖ u32be payload_len ‖ payload`) plus its decoded envelope.
struct Block {
    bytes: Vec<u8>,
    tag: u8,
    /// Byte length of the decompressed JSON envelope (charged against
    /// [`MAX_DECOMPRESSED_BYTES`] when the block is stored).
    json_len: usize,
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
    allow_raw: bool,
) -> Result<Block, ContractError> {
    let json: Vec<u8> = match tag {
        BLOCK_TAG_RAW if allow_raw => payload.to_vec(),
        BLOCK_TAG_RAW => {
            return Err(ContractError::Deser(
                "RAW block tag 0 is not accepted by this contract".to_string(),
            ))
        }
        BLOCK_TAG_BROTLI => brotli_decompress_bounded(payload, *budget)?,
        _ => {
            return Err(ContractError::Deser(format!(
                "unknown state block tag {tag}"
            )))
        }
    };
    if json.len() > *budget {
        return Err(capacity_exceeded(
            "decompressed state exceeds MAX_DECOMPRESSED_BYTES (128 MiB)",
        ));
    }
    *budget -= json.len();
    let json_len = json.len();
    let state: TimelineState =
        serde_json::from_slice(&json).map_err(|e| ContractError::Deser(e.to_string()))?;
    Ok(Block {
        bytes: encode_block(tag, payload),
        tag,
        json_len,
        records: state.records,
        schema_version: state.schema_version,
    })
}

/// Decode `EB2` blocks. Fail-closed on any truncation, unknown tag, out-of-bounds
/// length, trailing bytes or decompression-budget overflow. `allow_raw` is
/// `true` only for retired-generation migration decoding.
fn decode_blocks_eb2(
    bytes: &[u8],
    budget: &mut usize,
    allow_raw: bool,
) -> Result<Vec<Block>, ContractError> {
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
        let block = decode_single_block(tag, &bytes[offset..offset + len], budget, allow_raw)?;
        offset += len;
        blocks.push(block);
    }
    if offset != bytes.len() {
        return Err(bad("trailing bytes after EB2 blocks"));
    }
    Ok(blocks)
}

/// Decode THIS generation's stored-state / delta encoding into blocks.
///
/// Accepted encodings:
/// - empty bytes → no blocks (uninitialized contract);
/// - trimmed `null` → no blocks (legacy initial-empty state);
/// - `EB2` whose blocks are ALL `BLOCK_TAG_BROTLI` (`tag = 1`).
///
/// Legacy plain JSON objects, legacy `EB1` and `BLOCK_TAG_RAW` (`tag = 0`) are
/// REJECTED: this generation's code hash is a brand-new contract instance, so
/// keeping migration formats readable here would only create states that
/// `get_state_delta` cannot serve. Retired generations stay readable through
/// [`decode_retired_state_records`] only.
///
/// Fail-closed bounds: input ≤ [`MAX_STATE_BYTES`] (10 MiB); decompressed JSON
/// is charged against `budget`. `update_state` passes one fresh budget for the
/// base state and another fresh budget shared by all deltas of that update.
fn decode_blocks_with_budget(
    bytes: &[u8],
    budget: &mut usize,
) -> Result<Vec<Block>, ContractError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    if is_legacy_null(bytes) {
        return Ok(Vec::new());
    }
    if bytes.len() > MAX_STATE_BYTES {
        return Err(capacity_exceeded(
            "stored state exceeds MAX_STATE_BYTES (10 MiB)",
        ));
    }
    if !bytes.starts_with(STATE_MAGIC) {
        return Err(ContractError::Deser(
            "unrecognized state encoding (this contract accepts EB2 brotli blocks only)"
                .to_string(),
        ));
    }
    decode_blocks_eb2(bytes, budget, false)
}

/// Lenient decoder for RETIRED generations' stored states (migration source
/// only): accepts `EB2` (including `BLOCK_TAG_RAW`), legacy `EB1` (one brotli
/// body) and legacy plain JSON (`{`/`null`).
fn decode_retired_blocks_with_budget(
    bytes: &[u8],
    budget: &mut usize,
) -> Result<Vec<Block>, ContractError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    if bytes.len() > MAX_STATE_BYTES {
        return Err(capacity_exceeded(
            "stored state exceeds MAX_STATE_BYTES (10 MiB)",
        ));
    }
    if bytes.starts_with(STATE_MAGIC) {
        return decode_blocks_eb2(bytes, budget, true);
    }
    if bytes.starts_with(LEGACY_EB1_MAGIC) {
        let payload = &bytes[LEGACY_EB1_MAGIC.len()..];
        let block = decode_single_block(BLOCK_TAG_BROTLI, payload, budget, true)?;
        return Ok(vec![block]);
    }
    if is_legacy_json(bytes) {
        let state = decode_legacy_json(bytes)?;
        let json = serde_json::to_vec(&state).map_err(|e| ContractError::Deser(e.to_string()))?;
        if json.len() > *budget {
            return Err(capacity_exceeded(
                "decompressed state exceeds MAX_DECOMPRESSED_BYTES (128 MiB)",
            ));
        }
        *budget -= json.len();
        let json_len = json.len();
        let block = Block {
            bytes: encode_block(BLOCK_TAG_RAW, &json),
            tag: BLOCK_TAG_RAW,
            json_len,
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
/// own fresh [`MAX_DECOMPRESSED_BYTES`] budget.
fn decode_blocks(bytes: &[u8]) -> Result<Vec<Block>, ContractError> {
    let mut budget = MAX_DECOMPRESSED_BYTES;
    decode_blocks_with_budget(bytes, &mut budget)
}

/// Fold `record` into `by_id` using the deterministic [`record_wins`] total
/// order for records sharing one id.
fn fold_record(by_id: &mut BTreeMap<String, TimelineRecord>, record: TimelineRecord) {
    match by_id.get(&record.id) {
        Some(existing) if !record_wins(&record, existing) => {}
        _ => {
            by_id.insert(record.id.clone(), record);
        }
    }
}

/// Deduplicated, normalized records from all decoded blocks (all blocks must
/// carry [`SCHEMA_VERSION`]; records sharing an id are folded deterministically
/// by [`record_wins`]).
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
            fold_record(&mut by_id, record);
        }
    }
    Ok(by_id.into_values().collect())
}

/// Live logical view of decoded blocks: fold duplicate ids across blocks via
/// [`record_wins`], drop tombstoned targets and purged delete markers, sort
/// newest-first. All blocks must carry [`SCHEMA_VERSION`].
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

/// Decode saved-state bytes (this generation: `EB2` brotli blocks only; empty
/// / `null` initial state) into the live logical state. Empty bytes decode to
/// an empty state so an uninitialized contract can be updated in place.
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
/// contract). Records sharing one id are folded deterministically by
/// [`record_wins`] (never a silent first-occurrence drop) and sorted
/// newest-first. Decode bounds are the same as [`parse_state`] (stored ≤ 10
/// MiB, decompressed ≤ 128 MiB, fail-closed on corruption).
///
/// Used by the app's retired-contract migration command so ANY retired chunk
/// generation can be read without a one-off parser per generation.
pub fn decode_retired_state_records(
    bytes: &[u8],
) -> Result<Vec<TimelineRecord>, ContractError> {
    let mut budget = MAX_DECOMPRESSED_BYTES;
    let blocks = decode_retired_blocks_with_budget(bytes, &mut budget)?;
    let mut by_id: BTreeMap<String, TimelineRecord> = BTreeMap::new();
    for block in &blocks {
        for record in &block.records {
            let mut record = record.clone();
            normalize_record_parent(&mut record);
            fold_record(&mut by_id, record);
        }
    }
    let mut records: Vec<TimelineRecord> = by_id.into_values().collect();
    records.sort_by(newest_first);
    Ok(records)
}

/// Full fail-closed validation of stored state bytes (shared by
/// `validate_state` and [`decode_state_canonical`]).
fn stored_state_is_valid(bytes: &[u8]) -> Result<(), ContractError> {
    let blocks = decode_blocks(bytes)?;
    let bad = |msg: &str| ContractError::Deser(msg.to_string());
    let mut by_id: BTreeMap<String, TimelineRecord> = BTreeMap::new();
    let mut verified: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut total_slots: usize = 0;
    for block in &blocks {
        if block.schema_version != SCHEMA_VERSION {
            return Err(bad("unsupported schema_version in state block"));
        }
        let mut seen_in_block: std::collections::HashSet<&str> = std::collections::HashSet::new();
        for record in &block.records {
            if !seen_in_block.insert(record.id.as_str()) {
                return Err(bad("duplicate record id inside one block"));
            }
            total_slots += 1;
            let mut normalized = record.clone();
            normalize_record_parent(&mut normalized);
            // Every distinct record content (not just one per id) must be a
            // valid, authentic record: a forged duplicate can never hitchhike
            // on a valid winner's id.
            let key = hex_encode(&record_order_key(&normalized));
            if verified.insert(key) && !record_is_valid(&normalized) {
                return Err(bad("invalid record in state"));
            }
            fold_record(&mut by_id, normalized);
        }
    }
    if check_pending_marker_cap(&by_id).is_err() {
        return Err(bad("too many pending delete/purge markers"));
    }
    // Canonical block-set invariant (every stored state is EB2):
    // 1. blocks are in strictly ascending canonical order (blake3 of encoded
    //    bytes, encoded bytes as tie-break) — so no duplicates and no unsorted
    //    state can pass validation;
    // 2. every block still holds at least one RETAINED record (a live record, or
    //    a delete marker that a purge removed from the live view but which must
    //    stay in state): a block whose records are all tombstoned targets or
    //    dropped (malicious) delete markers must have been dropped by the merge.
    // 3. the redundancy budget holds: total record slots across blocks may not
    //    exceed `unique + max(unique, MAX_DUPLICATE_RECORD_SLOTS)`.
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
        let duplicates = total_slots.saturating_sub(by_id.len());
        if duplicates > by_id.len().max(MAX_DUPLICATE_RECORD_SLOTS) {
            return Err(bad("excessive duplicate record slots in state"));
        }
        let winner_keys: std::collections::HashMap<&str, Vec<u8>> = by_id
            .iter()
            .map(|(id, record)| (id.as_str(), record_order_key(record)))
            .collect();
        let live: std::collections::HashSet<String> =
            apply_deletes_detailed(by_id.values().cloned()).retained;
        for block in &blocks {
            let has_winner = block.records.iter().any(|record| {
                live.contains(record.id.as_str())
                    && winner_keys
                        .get(record.id.as_str())
                        .map(|winner| {
                            let key = record_order_key(record);
                            winner == &key
                        })
                        .unwrap_or(false)
            });
            if !has_winner {
                return Err(bad(
                    "EB2 block has no retained winning record left (must be dropped)",
                ));
            }
        }
    }
    Ok(())
}

/// Validate delta bytes and return the live records. A delta is an `EB2` block
/// list of BROTLI blocks only (empty / `null` initial payload yields no
/// records); legacy `EB1`, plain-JSON and RAW (`tag = 0`) / RAW blocks are
/// rejected. Fail-closed:
/// any decode failure, invalid or forged record, wrong `schema_version`,
/// duplicate id inside one block, or over-cap payload is rejected as
/// [`ContractError::InvalidDelta`] (a capacity overflow keeps its structured
/// [`CAPACITY_EXCEEDED_CODE`] error).
///
/// Records sharing an id across different blocks that are both authentic are
/// folded deterministically by [`record_wins`] (never rejected as a conflict).
pub fn validate_delta(bytes: &[u8]) -> Result<TimelineState, ContractError> {
    let blocks = decode_blocks(bytes)
        .map_err(|err| preserve_capacity(err, ContractError::InvalidDelta))?;
    if blocks.iter().any(|b| b.tag == BLOCK_TAG_RAW) {
        return Err(ContractError::InvalidDelta);
    }
    if blocks.iter().any(|b| b.schema_version != SCHEMA_VERSION) {
        return Err(ContractError::InvalidDelta);
    }
    let mut by_id: BTreeMap<String, TimelineRecord> = BTreeMap::new();
    let mut verified: std::collections::HashSet<String> = std::collections::HashSet::new();
    for block in &blocks {
        let mut seen_in_block: std::collections::HashSet<&str> =
            std::collections::HashSet::new();
        for record in &block.records {
            if !seen_in_block.insert(record.id.as_str()) {
                return Err(ContractError::InvalidDelta);
            }
            let mut normalized = record.clone();
            normalize_record_parent(&mut normalized);
            let key = hex_encode(&record_order_key(&normalized));
            if verified.insert(key) && !record_is_valid(&normalized) {
                return Err(ContractError::InvalidDelta);
            }
            fold_record(&mut by_id, normalized);
        }
    }
    check_pending_marker_cap(&by_id)?;
    let records: Vec<TimelineRecord> = by_id.into_values().collect();
    let mut records = apply_deletes(records);
    records.sort_by(newest_first);
    Ok(TimelineState {
        schema_version: SCHEMA_VERSION,
        records,
    })
}

/// Reject a record set with more than [`MAX_PENDING_MARKERS`] `delete`/`purge`
/// markers whose target is absent (fake-parent flooding DoS guard).
fn check_pending_marker_cap(
    by_id: &BTreeMap<String, TimelineRecord>,
) -> Result<(), ContractError> {
    let pending = by_id
        .values()
        .filter(|record| {
            matches!(record.kind, RecordKind::Delete | RecordKind::Purge)
                && record
                    .parent
                    .as_deref()
                    .map_or(true, |parent| !by_id.contains_key(parent))
        })
        .count();
    if pending > MAX_PENDING_MARKERS {
        return Err(ContractError::InvalidDelta);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// EB2 encoding (native only: the contract WASM never compresses)
// ---------------------------------------------------------------------------

/// Compress one block: `TimelineState` JSON envelope → brotli q5/lgwin22 →
/// canonical `tag ‖ len ‖ payload` block bytes. Deterministic for a given JSON.
#[cfg(not(target_arch = "wasm32"))]
fn compress_block(tag: u8, json: &[u8]) -> Result<Vec<u8>, String> {
    let params = brotli::enc::BrotliEncoderParams {
        quality: BROTLI_QUALITY,
        lgwin: BROTLI_LGWIN,
        size_hint: json.len(),
        ..Default::default()
    };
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
/// closed with the structured capacity error
/// ([`CAPACITY_EXCEEDED_CODE`]) over [`MAX_STATE_BYTES`].
fn serialize_blocks(blocks: &[Block]) -> Result<Vec<u8>, ContractError> {
    let total: usize = blocks.iter().map(|b| b.bytes.len()).sum();
    let len = STATE_MAGIC.len() + 4 + total;
    if len > MAX_STATE_BYTES || blocks.len() > u32::MAX as usize {
        return Err(capacity_exceeded(
            "stored state exceeds MAX_STATE_BYTES (10 MiB)",
        ));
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
        return Err(capacity_exceeded(
            "decompressed state exceeds MAX_DECOMPRESSED_BYTES (128 MiB)",
        ));
    }
    let block_bytes = compress_blocks_parallel(envelopes, threads)?;
    let mut blocks: Vec<Block> = block_bytes
        .into_iter()
        .map(|bytes| Block {
            tag: BLOCK_TAG_BROTLI,
            json_len: 0,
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

/// Canonical record merge: dedup by `id` (folding same-id records with the
/// deterministic [`record_wins`] total order), normalize empty parent to
/// `None`, sort newest-first. Pure and idempotent. No record-count cap and
/// never prunes.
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
        fold_record(&mut by_id, record);
    }
    let out: Vec<TimelineRecord> = by_id.into_values().collect();
    let mut out = apply_deletes(out);
    out.sort_by(newest_first);
    Ok(out)
}

/// Canonical whole-state merge. Fails closed on schema mismatch; same-id records
/// fold by [`record_wins`].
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
        // Decode (EB2 brotli blocks only) with bounded sizes, then check
        // schema, duplicate/losing ids and every record's signature. Any decode
        // failure — corrupt brotli, decompression bomb, unknown magic, RAW or
        // legacy encodings — is Invalid fail-closed.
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
    /// Budgets: the base state is decoded with its own fresh
    /// [`MAX_DECOMPRESSED_BYTES`] budget and all deltas of this update share a
    /// separate fresh [`MAX_DECOMPRESSED_BYTES`] budget; the retained stored
    /// blocks' total decompressed size is checked against the same limit, so a
    /// base near 100 MiB still accepts a small delta while the output stays
    /// valid for `validate_state`. Records are moved (never cloned) from the
    /// decoded blocks into the merge map; blocks keep only their ids.
    ///
    /// Same-id records with different mutable metadata that are both validly
    /// signed fold deterministically via [`record_wins`] (never rejected).
    /// RAW (`tag = 0`) delta blocks are rejected.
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
        // Base state gets its own full budget; deltas share a separate one.
        let mut base_budget = MAX_DECOMPRESSED_BYTES;
        let mut delta_budget = MAX_DECOMPRESSED_BYTES;
        // Decode the base into blocks (`EB2` brotli blocks only; empty/`null`
        // initial state yields no blocks).
        let mut blocks = decode_blocks_with_budget(base_bytes, &mut base_budget)
            .map_err(|err| preserve_capacity(err, ContractError::InvalidState))?;
        if blocks.iter().any(|b| b.schema_version != SCHEMA_VERSION) {
            return Err(ContractError::InvalidState);
        }
        // Existing state is the node's already-validated stored state: do NOT
        // re-verify all Ed25519 signatures here. Records are MOVED out of the
        // blocks into `by_id` (no double-storing); each block keeps only its
        // record ids in `block_ids` (parallel to `blocks`) for the drop pass.
        // Duplicate ids inside one block are rejected; records sharing an id
        // across blocks fold by [`record_wins`]. `parent: ""` normalizes to
        // `None` so replays compare equal.
        let mut by_id: BTreeMap<String, TimelineRecord> = BTreeMap::new();
        // Parallel to `blocks`: each block keeps its `(id, content_key)` slots
        // so the final pass can drop blocks whose records all lost the
        // [`record_wins`] fold (content-key = signing payload ‖ pubkey,
        // identical to the `record_digest` content basis).
        let mut block_slots: Vec<Vec<(String, Vec<u8>)>> = Vec::with_capacity(blocks.len());
        for block in &mut blocks {
            let records = std::mem::take(&mut block.records);
            let mut seen_in_block: std::collections::HashSet<String> =
                std::collections::HashSet::new();
            let mut slots: Vec<(String, Vec<u8>)> = Vec::with_capacity(records.len());
            for mut record in records {
                normalize_record_parent(&mut record);
                if !seen_in_block.insert(record.id.clone()) {
                    return Err(ContractError::InvalidState);
                }
                slots.push((record.id.clone(), record_order_key(&record)));
                fold_record(&mut by_id, record);
            }
            block_slots.push(slots);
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
                // Deltas share ONE fresh budget among themselves (independent
                // of the base state's own budget).
                let mut delta_blocks = decode_blocks_with_budget(&payload, &mut delta_budget)
                    .map_err(|err| preserve_capacity(err, ContractError::InvalidDelta))?;
                // Belt-and-suspenders: the strict decoder already rejects RAW
                // blocks, so this is defensive only.
                if delta_blocks.iter().any(|b| b.tag == BLOCK_TAG_RAW) {
                    return Err(ContractError::InvalidDelta);
                }
                if delta_blocks
                    .iter()
                    .any(|b| b.schema_version != SCHEMA_VERSION)
                {
                    return Err(ContractError::InvalidDelta);
                }
                // Take the records out (owned, no clone) and validate: duplicate
                // id INSIDE one block is rejected; records sharing an id ACROSS
                // blocks (and against the existing state) must both be authentic
                // and fold deterministically by [`record_wins`]. Delete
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
                let mut delta_best: BTreeMap<String, TimelineRecord> = BTreeMap::new();
                let mut verified: std::collections::HashSet<String> =
                    std::collections::HashSet::new();
                for records in &delta_records {
                    let mut in_block: std::collections::HashSet<&str> =
                        std::collections::HashSet::new();
                    for record in records {
                        if !in_block.insert(record.id.as_str()) {
                            return Err(ContractError::InvalidDelta);
                        }
                        let key = hex_encode(&record_order_key(record));
                        if verified.insert(key) && !record_is_valid(record) {
                            return Err(ContractError::InvalidDelta);
                        }
                        fold_record(&mut delta_best, record.clone());
                    }
                }
                // Which ids this delta genuinely inserts or upgrades in `by_id`?
                let mut changed: std::collections::HashMap<String, TimelineRecord> =
                    std::collections::HashMap::new();
                for (id, record) in delta_best {
                    let is_change = match by_id.get(&id) {
                        Some(existing) => {
                            record_wins(&record, existing) && *existing != record
                        }
                        None => true,
                    };
                    if is_change {
                        changed.insert(id.clone(), record.clone());
                    }
                    fold_record(&mut by_id, record);
                }
                // Append each delta block VERBATIM iff it holds at least one
                // record that is new or wins over `by_id`. Pure-duplicate or
                // losing blocks are skipped (idempotent replay is a no-op).
                for (block, records) in delta_blocks.into_iter().zip(delta_records) {
                    if records.is_empty() {
                        continue;
                    }
                    let contributes = records
                        .iter()
                        .any(|record| changed.get(&record.id) == Some(record));
                    if contributes {
                        block_slots.push(
                            records
                                .iter()
                                .map(|record| (record.id.clone(), record_order_key(record)))
                                .collect(),
                        );
                        blocks.push(block);
                    }
                }
            }
        }

        // Pending delete/purge marker cap (fake-parent flooding DoS guard).
        check_pending_marker_cap(&by_id)?;

        // Final logical pass: canonical delete + purge semantics over the
        // merged record set ([`apply_deletes_detailed`] is a pure function of
        // the set, so the result never depends on arrival order and is never
        // rejected). Malicious (unauthorized) delete markers and purges are
        // simply dropped; targets of any authorized delete are tombstoned; a
        // marker whose target is still absent stays; delete markers themselves
        // are never tombstoned — a `purge` hides one from the live view while
        // its block is retained (it is what keeps the target tombstoned).
        // Winner content keys from the final folded record set.
        let winner_keys: std::collections::HashMap<String, Vec<u8>> = by_id
            .iter()
            .map(|(id, record)| (id.clone(), record_order_key(record)))
            .collect();
        let merged_records: Vec<TimelineRecord> = by_id.into_values().collect();
        let live_ids: std::collections::HashSet<String> =
            apply_deletes_detailed(merged_records).retained;
        // Keep a block only when it holds at least one RETAINED record that
        // matches the final `by_id` winner (content key equality). Blocks whose
        // records are all tombstoned/dropped markers OR all lost the v4
        // `record_wins` fold are dropped, so A→B and B→A updates converge to
        // the exact same block set and bytes (and losing blocks cannot eat the
        // duplicate-slot budget). A mixed block with a live winner keeps its
        // compressed bytes (the compression-free contract cannot rewrite it;
        // reads hide dead/losing records via [`apply_deletes`] + fold).
        let mut kept: Vec<Block> = Vec::with_capacity(blocks.len());
        let mut kept_ids: Vec<Vec<String>> = Vec::with_capacity(blocks.len());
        for (block, slots) in blocks.into_iter().zip(block_slots) {
            let has_winner = slots.iter().any(|(id, key)| {
                live_ids.contains(id)
                    && winner_keys
                        .get(id.as_str())
                        .map(|winner| winner == key)
                        .unwrap_or(false)
            });
            if has_winner {
                kept.push(block);
                kept_ids.push(slots.into_iter().map(|(id, _)| id).collect());
            }
        }
        let mut blocks = kept;
        // Decompressed total of the stored block set must stay within
        // [`MAX_DECOMPRESSED_BYTES`] so the produced state always passes
        // `validate_state`.
        let decompressed_total: usize = blocks.iter().map(|b| b.json_len).sum();
        if decompressed_total > MAX_DECOMPRESSED_BYTES {
            return Err(capacity_exceeded(
                "merged state decompressed size exceeds MAX_DECOMPRESSED_BYTES (128 MiB)",
            ));
        }
        // Redundancy guard: bounded anti-entropy block overlap is allowed, but
        // partial-duplicate block inflation beyond the budget is rejected.
        let total_slots: usize = kept_ids.iter().map(Vec::len).sum();
        let unique_kept: std::collections::HashSet<&str> = kept_ids
            .iter()
            .flat_map(|ids| ids.iter().map(String::as_str))
            .collect();
        let duplicates = total_slots.saturating_sub(unique_kept.len());
        if duplicates > unique_kept.len().max(MAX_DUPLICATE_RECORD_SLOTS) {
            return Err(ContractError::InvalidDelta);
        }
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
            .map(|mut block| {
                block.records = Vec::new();
                block
            })
            .collect();
        canonicalize_blocks(&mut selected);
        Ok(StateDelta::from(serialize_blocks(&selected)?))
    }
}
