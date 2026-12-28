//! Entei Freenet daily timeline board contract — one grow-only set of chunk
//! labels per UTC date.
//!
//! Design: `docs/FREENET_DAILY_TIMELINE.md` §1.
//!
//! ## One instance per UTC day
//!
//! `parameters` is the UTC date `"YYYY-MM-DD"` (exactly 10 ASCII bytes, a real
//! calendar date). The instance id is
//! `base58(BLAKE3(code_hash ‖ parameters))`, so every day gets its own board.
//!
//! ## State
//!
//! Stored as `b"EB1"` followed by the brotli-compressed JSON of one object
//! (or `null` / empty bytes before the first publish). Legacy uncompressed JSON
//! (without `schema_version`) is still accepted when read; every update writes
//! the compressed, canonical form.
//!
//! ```json
//! {
//!   "schema_version": 1,
//!   "chunks": [
//!     "2026-12-26 00:00:00.000",
//!     "2026-12-26 13:45:01.123"
//!   ]
//! }
//! ```
//!
//! `chunks` is the set of chunk-contract `parameters` labels for that day.
//! Each label is either `YYYY-MM-DD HH:MM:SS.MS` (23 ASCII bytes) or the
//! same-millisecond branch form `YYYY-MM-DD HH:MM:SS.MS-<N>` (`N` in
//! `1..=9999`, ASCII decimal, no leading zeros — `-0`, `-01`, `-10000` are
//! rejected). Its leading date MUST equal `parameters`. Labels are unique and
//! the stored canonical form is sorted ascending by `(time prefix, branch
//! number)`, so every replica that has seen the same set of labels stores the
//! exact same bytes.
//!
//! ## No signature on the board
//!
//! The board is a pure index: it only names which chunk contracts to read, and
//! every record inside those chunks is signed and verified on its own. A forged
//! label can therefore only point at a chunk that will not validate, so the
//! board carries no `pubkey`/`sig` and anyone may extend it.
//!
//! ## Updates: commutative, associative, idempotent set union (CRDT)
//!
//! `update_state` merges candidates by **set union** and stores the
//! deterministically sorted, de-duplicated result. Merge order and repetition
//! do not matter, so two peers appending `[x, a]` and `[x, b]` concurrently
//! both converge to `[x, a, b]` (byte-identical) — split-brain is structurally
//! impossible.
//!
//! **The commutativity / associativity / idempotence guarantee applies to
//! `Delta` payloads** (each `Delta` is an additive label set, unioned into the
//! current state): `merge(merge(s, d1), d2) == merge(merge(s, d2), d1)` and
//! replaying a `Delta` never changes the result. Clients MUST send concurrent
//! appends as `UpdateData::Delta`.
//!
//! A `State` payload is a whole-state candidate, and accepting it is
//! **order-dependent**: it is accepted only if it is a superset of the current
//! labels (if it omits any label the current state already holds, the update
//! is refused with `InvalidDelta` as a deletion attempt). Applying
//! `[State([x]), State([x, a])]` succeeds, while the reverse order
//! `[State([x, a]), State([x])]` is refused at the second update because `a`
//! would be deleted. A `State` payload is never a way to delete a label.
//!
//! A legacy uncompressed stored state (or an unsorted one) is canonicalized to
//! the `EB1` sorted form on every update, including a replay no-op, so stored
//! bytes converge.
//!
//! Canonical order is `(time prefix YYYY-MM-DD HH:MM:SS.MS, branch number)`, the
//! branch being `0` for a base label and `1..=9999` for `-<N>`. Sorting by the
//! numeric branch (not raw bytes) means `...123 < ...123-2 < ...123-10` and the
//! array's last element is always the latest chronological/branch label (no
//! `-10 < -2` trap).
//!
//! ## Summary / delta
//!
//! `summarize_state` returns empty bytes for an unpublished board, otherwise a
//! 40-byte summary: `u64` big-endian label count ‖ `BLAKE3-256` over the
//! canonical sorted label set (length-prefixed). A count alone would collide
//! for same-count different-content sets, so the digest is required for exact
//! delta detection.
//!
//! `get_state_delta` returns an empty delta when the requester's summary equals
//! the current one, otherwise the full canonical board as plain JSON (a safe
//! set-union delta: applying it as a `Delta` always moves the requester to
//! `requester ∪ sender`). An empty summary means "nothing known".
//!
//! ## Size caps
//!
//! - The stored (compressed) state is capped at [`MAX_STATE_BYTES`] = 10 MiB
//!   (the same operating value as the chunk contract's cap), checked BEFORE
//!   parsing on the raw bytes and after encoding an update.
//! - The decompressed JSON is capped at [`MAX_DECOMPRESSED_BYTES`] = 128 MiB. A
//!   payload that expands beyond it is rejected while reading, so a hostile
//!   brotli bomb cannot make a replica allocate without bound; the same cap
//!   bounds an incoming delta before parsing.
//! - There is NO entry-count cap. Over-cap states and updates fail closed
//!   (Invalid / InvalidDelta) — the state is never pruned.
//!
//! ## Compression
//!
//! [`encode_state`] is the ONE compressor: `b"EB1"` + brotli(JSON) with a fixed
//! quality/window ([`COMPRESSION_QUALITY`], [`COMPRESSION_LGWIN`]), single
//! threaded, so the same board always produces the same bytes (a deterministic
//! wire form; no timestamps or RNG in the brotli stream).

use freenet_stdlib::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

/// The only `schema_version` this contract accepts.
pub const SCHEMA_VERSION: u32 = 1;

/// Length of the contract parameters: `"YYYY-MM-DD"` in ASCII bytes.
pub const PARAMETERS_LEN: usize = 10;

/// Length of one base chunk label: `"YYYY-MM-DD HH:MM:SS.MS"` in ASCII bytes.
/// A same-millisecond branch label appends `-<N>` (1..=9999) to this.
pub const LABEL_LEN: usize = 23;

/// Maximum number of ASCII decimal digits in a branch suffix (`-9999`).
pub const MAX_BRANCH_DIGITS: usize = 4;

/// Maximum length of one label including an optional branch suffix:
/// `23 + 1 + 4 = 28` bytes.
pub const MAX_LABEL_LEN: usize = LABEL_LEN + 1 + MAX_BRANCH_DIGITS;

/// Length of a non-empty state summary: 8-byte big-endian count ‖ 32-byte BLAKE3.
pub const SUMMARY_LEN: usize = 8 + 32;

/// Magic prefix of the compressed state format: `b"EB1"` + brotli(JSON).
/// One shared format with the timeline (chunk) contract.
pub const COMPRESSED_MAGIC: &[u8; 3] = b"EB1";

/// Brotli quality used by [`encode_state`] (fixed for deterministic bytes).
pub const COMPRESSION_QUALITY: u32 = 5;

/// Brotli lgwin used by [`encode_state`] (fixed for deterministic bytes).
pub const COMPRESSION_LGWIN: u32 = 22;

/// Upper bound on the STORED (compressed) state, in bytes: 10 MiB — the same
/// operating cap as the chunk contract. Checked on raw state bytes before
/// parsing and on encoded update output. Fail-closed.
pub const MAX_STATE_BYTES: usize = 10 * 1024 * 1024;

/// Upper bound on the DECOMPRESSED JSON, in bytes: 128 MiB (fail-closed while
/// decompressing, so a brotli bomb is rejected before it can allocate more;
/// stays under the wasmtime 256 MiB memory ceiling).
pub const MAX_DECOMPRESSED_BYTES: usize = 128 * 1024 * 1024;

/// The canonical JSON form of an empty board: `{"schema_version":1,"chunks":[]}`.
/// Every label adds `len + 2` quoted bytes plus one comma when not first.
const JSON_EMPTY: &str = r#"{"schema_version":1,"chunks":[]}"#;

/// Domain separation tag for the canonical label-set digest.
const SUMMARY_DOMAIN: &[u8] = b"entei-timeline-board-chunks-v1";

fn default_schema_version() -> u32 {
    SCHEMA_VERSION
}

/// One day's board: the grow-only set of chunk-contract parameters labels.
///
/// `chunks` is stored in canonical `(time prefix, branch u16)` order, no
/// duplicates. On read, any order is accepted (legacy states are canonicalized
/// by the next update); duplicates and malformed labels are rejected.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct BoardState {
    /// Wire schema version. Legacy JSON without this field reads as `1`;
    /// any value other than [`SCHEMA_VERSION`] is rejected fail-closed.
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    /// Chunk labels for the day: canonical sorted, unique.
    pub chunks: Vec<String>,
}

impl BoardState {
    /// Build a version-1 board from labels (order preserved; use
    /// [`canonical_chunks`] / the merge path for canonical storage).
    pub fn new(chunks: Vec<String>) -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            chunks,
        }
    }
}

/// The timeline board contract. Stateless struct; all data lives in `State`.
pub struct EnteiTimelineBoardContract;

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

fn two_digits(bytes: &[u8]) -> Option<u32> {
    if bytes.len() != 2 || !bytes.iter().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some((bytes[0] - b'0') as u32 * 10 + (bytes[1] - b'0') as u32)
}

fn is_leap_year(year: u32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn days_in_month(year: u32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year(year) => 29,
        2 => 28,
        _ => 0,
    }
}

/// True iff `bytes` is exactly `YYYY-MM-DD` (10 ASCII bytes) naming a real
/// calendar date (month 1–12, day within that month, leap years honored).
pub fn date_is_valid(bytes: &[u8]) -> bool {
    if bytes.len() != PARAMETERS_LEN {
        return false;
    }
    if bytes[4] != b'-' || bytes[7] != b'-' {
        return false;
    }
    if !bytes.iter().enumerate().all(|(i, b)| {
        i == 4 || i == 7 || b.is_ascii_digit()
    }) {
        return false;
    }
    let year = (bytes[0] - b'0') as u32 * 1000
        + (bytes[1] - b'0') as u32 * 100
        + (bytes[2] - b'0') as u32 * 10
        + (bytes[3] - b'0') as u32;
    let (Some(month), Some(day)) = (two_digits(&bytes[5..7]), two_digits(&bytes[8..10]))
    else {
        return false;
    };
    if year == 0 || !(1..=12).contains(&month) {
        return false;
    }
    day >= 1 && day <= days_in_month(year, month)
}

/// True iff `parameters` is a valid UTC date label (`YYYY-MM-DD`).
pub fn parameters_are_valid(parameters: &[u8]) -> bool {
    date_is_valid(parameters)
}

/// True iff `label` is a valid chunk label for `parameters`:
///
/// - `YYYY-MM-DD HH:MM:SS.mmm` (23 ASCII bytes), or
/// - `YYYY-MM-DD HH:MM:SS.mmm-<N>` where `<N>` is 1..=9999 in ASCII decimal
///   with no leading zeros (`-1`, `-42`, `-9999` accepted; `-0`, `-01`,
///   `-10000`, `-` rejected).
///
/// The leading date MUST equal `parameters`, and time components must be in
/// range (`00..=23`, `00..=59`, `00..=59`, milliseconds `000..=999`).
pub fn label_is_valid(label: &str, parameters: &[u8]) -> bool {
    let bytes = label.as_bytes();
    if bytes.len() < LABEL_LEN || bytes.len() > MAX_LABEL_LEN {
        return false;
    }
    if !date_is_valid(parameters) || &bytes[..PARAMETERS_LEN] != parameters {
        return false;
    }
    if bytes[10] != b' '
        || bytes[13] != b':'
        || bytes[16] != b':'
        || bytes[19] != b'.'
    {
        return false;
    }
    let (Some(hour), Some(minute), Some(second)) = (
        two_digits(&bytes[11..13]),
        two_digits(&bytes[14..16]),
        two_digits(&bytes[17..19]),
    ) else {
        return false;
    };
    if !bytes[20..23].iter().all(|b| b.is_ascii_digit()) {
        return false;
    }
    if hour > 23 || minute > 59 || second > 59 {
        return false;
    }
    if bytes.len() == LABEL_LEN {
        return true;
    }
    // Same-millisecond branch suffix: `-<N>`, N in 1..=9999, no leading zero.
    if bytes[LABEL_LEN] != b'-' {
        return false;
    }
    let digits = &bytes[LABEL_LEN + 1..];
    if digits.is_empty() || digits.len() > MAX_BRANCH_DIGITS {
        return false;
    }
    if !digits.iter().all(|b| b.is_ascii_digit()) {
        return false;
    }
    if digits[0] == b'0' {
        return false; // rejects `-0` and leading-zero forms like `-01`
    }
    let mut value: u32 = 0;
    for &digit in digits {
        value = value * 10 + (digit - b'0') as u32;
    }
    (1..=9999).contains(&value)
}

/// The branch number of a label: `0` for a base `YYYY-MM-DD HH:MM:SS.MS`
/// label, `1..=9999` for the `-<N>` suffix. Unparseable / short inputs return
/// `0` (they never reach canonical storage: `board_is_valid` rejects them).
pub fn label_branch(label: &str) -> u16 {
    let bytes = label.as_bytes();
    if bytes.len() <= LABEL_LEN || bytes[LABEL_LEN] != b'-' {
        return 0;
    }
    let mut value: u16 = 0;
    for &digit in &bytes[LABEL_LEN + 1..] {
        if !digit.is_ascii_digit() {
            return 0;
        }
        value = match value.checked_mul(10).and_then(|v| v.checked_add((digit - b'0') as u16)) {
            Some(v) => v,
            None => return 0,
        };
    }
    value
}

/// The 23-byte time prefix of a label (`YYYY-MM-DD HH:MM:SS.MS`), or the whole
/// label if it is shorter (only malformed input; never stored).
fn label_time_prefix(label: &str) -> &str {
    if label.len() >= LABEL_LEN && label.is_char_boundary(LABEL_LEN) {
        &label[..LABEL_LEN]
    } else {
        label
    }
}

/// Canonical sort key: `(time prefix, numeric branch, raw label)`. Numeric
/// branch comparison gives `...123 < ...123-2 < ...123-10` (no byte-order
/// `-10 < -2` trap); the raw label is a deterministic tie-break for malformed
/// inputs.
fn label_sort_key(label: &str) -> (&str, u16, &str) {
    (label_time_prefix(label), label_branch(label), label)
}

/// Canonicalize a label set: ascending `(time prefix, branch number)` sort with
/// duplicates removed. This is the single canonical form stored in `chunks`,
/// so any two replicas that have merged the same labels store the exact same
/// bytes, and `.last()` is always the latest chronological/branch label.
pub fn canonical_chunks(chunks: &[String]) -> Vec<String> {
    let mut labels: Vec<&String> = chunks.iter().collect();
    labels.sort_by(|a, b| label_sort_key(a).cmp(&label_sort_key(b)));
    labels.dedup();
    labels.into_iter().cloned().collect()
}

/// Set union of `current` and `candidate`, in canonical sorted form.
pub fn merge_chunks(current: &[String], candidate: &[String]) -> Vec<String> {
    let mut all: Vec<String> = Vec::with_capacity(current.len() + candidate.len());
    all.extend_from_slice(current);
    all.extend_from_slice(candidate);
    canonical_chunks(&all)
}

/// True iff `candidate` (a whole-state payload) omits any label `current`
/// already holds — i.e. it attempts to delete an existing label.
pub fn deletes_existing_labels(current: &[String], candidate: &[String]) -> bool {
    let present: BTreeSet<&str> = candidate.iter().map(String::as_str).collect();
    current.iter().any(|label| !present.contains(label.as_str()))
}

/// Structural validity of a whole board against `parameters`: schema version
/// is exactly [`SCHEMA_VERSION`], every label is a valid label of the
/// parameters' date (base or branch form), no label is repeated, and the
/// canonical JSON fits [`MAX_DECOMPRESSED_BYTES`]. Ordering is FREE on read
/// (the next update writes the canonical sorted form).
///
/// No entry-count cap. The size bound is checked WITHOUT re-serializing: labels
/// are fixed-format ASCII with no JSON escapes, so the exact serialized JSON
/// length is computed directly and bounded by [`MAX_DECOMPRESSED_BYTES`].
pub fn board_is_valid(board: &BoardState, parameters: &[u8]) -> bool {
    if board.schema_version != SCHEMA_VERSION {
        return false;
    }
    if !parameters_are_valid(parameters) {
        return false;
    }
    // Exact JSON length of `{"schema_version":1,"chunks":[...]}`: the empty
    // form plus, per label, `"label"` (len+2) and one `,` separator when not
    // first. Labels are fixed-format ASCII with no JSON escapes, so this
    // equals `serde_json::to_vec(board).len()` exactly (asserted in tests).
    let mut total = JSON_EMPTY.len();
    for (i, label) in board.chunks.iter().enumerate() {
        let item = match label.len().checked_add(2) {
            Some(v) => v,
            None => return false,
        };
        let entry = if i == 0 { item } else { item + 1 };
        total = match total.checked_add(entry) {
            Some(v) => v,
            None => return false,
        };
        if total > MAX_DECOMPRESSED_BYTES {
            return false;
        }
    }
    let mut seen = std::collections::HashSet::with_capacity(board.chunks.len());
    for label in &board.chunks {
        if !label_is_valid(label, parameters) {
            return false;
        }
        if !seen.insert(label.as_str()) {
            return false;
        }
    }
    true
}

/// The contract instance id for a set of parameters:
/// `base58(BLAKE3(code_hash ‖ parameters))` — the same derivation the Freenet
/// node performs, reproduced so a caller holding only the code hash can compute
/// the id without a node.
pub fn board_instance_id(code_hash: &[u8], parameters: &[u8]) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(code_hash);
    hasher.update(parameters);
    base58_encode(hasher.finalize().as_bytes())
}

/// Decompress `EB1` payload bytes (without the magic) with a hard cap of
/// `limit` bytes on the output. Exceeding the cap is an error, never a truncation.
pub fn brotli_decompress_bounded(input: &[u8], limit: usize) -> Result<Vec<u8>, ContractError> {
    use std::io::Read;
    let mut reader = brotli::Decompressor::new(input, 4096);
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|e| ContractError::Deser(e.to_string()))?;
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

/// Encode a board as the stored wire form: `b"EB1"` + brotli(canonical JSON).
///
/// Deterministic: same board ⇒ same bytes (fixed quality/window, single thread,
/// no timestamps). An unsupported `schema_version` and an oversized board are
/// refused fail-closed. Callers must still check the output against
/// [`MAX_STATE_BYTES`].
pub fn encode_state(board: &BoardState) -> Result<Vec<u8>, ContractError> {
    if board.schema_version != SCHEMA_VERSION {
        return Err(ContractError::Deser("unsupported schema_version".into()));
    }
    let json = serde_json::to_vec(board).map_err(|e| ContractError::Deser(e.to_string()))?;
    if json.len() > MAX_DECOMPRESSED_BYTES {
        return Err(ContractError::InvalidDelta);
    }
    let mut out = Vec::with_capacity(COMPRESSED_MAGIC.len() + json.len() / 4 + 64);
    out.extend_from_slice(COMPRESSED_MAGIC);
    let params = brotli::enc::BrotliEncoderParams {
        quality: COMPRESSION_QUALITY as i32,
        lgwin: COMPRESSION_LGWIN as i32,
        ..Default::default()
    };
    let mut reader: &[u8] = &json;
    brotli::enc::BrotliCompress(&mut reader, &mut out, &params)
        .map_err(|e| ContractError::Deser(e.to_string()))?;
    Ok(out)
}

/// Decode board state bytes. Empty bytes and `null` both mean "this instance
/// has not been published to yet", which is a valid (empty) state.
///
/// Accepts the current compressed form (`b"EB1"` + brotli(JSON)) and the legacy
/// uncompressed JSON form (a missing `schema_version` reads as `1`). Any
/// `schema_version != 1` is rejected fail-closed.
pub fn parse_board(bytes: &[u8]) -> Result<Option<BoardState>, ContractError> {
    if bytes.is_empty() {
        return Ok(None);
    }
    let json: std::borrow::Cow<'_, [u8]> = if bytes.starts_with(COMPRESSED_MAGIC) {
        std::borrow::Cow::Owned(brotli_decompress_bounded(
            &bytes[COMPRESSED_MAGIC.len()..],
            MAX_DECOMPRESSED_BYTES,
        )?)
    } else {
        std::borrow::Cow::Borrowed(bytes)
    };
    if json.len() > MAX_DECOMPRESSED_BYTES {
        return Err(ContractError::Deser(
            "state exceeds MAX_DECOMPRESSED_BYTES".into(),
        ));
    }
    let parsed: Option<BoardState> =
        serde_json::from_slice(&json).map_err(|e| ContractError::Deser(e.to_string()))?;
    if let Some(board) = parsed.as_ref() {
        if board.schema_version != SCHEMA_VERSION {
            return Err(ContractError::Deser("unsupported schema_version".into()));
        }
    }
    Ok(parsed)
}

/// The ONE read path shared by `validate_state`, `update_state`,
/// `summarize_state` and `get_state_delta`: parameters valid → raw bytes within
/// [`MAX_STATE_BYTES`] (checked BEFORE parsing) → parse (compressed or legacy)
/// → [`board_is_valid`]. Any failure is `InvalidState` (or `Deser` from parsing).
pub fn read_state(parameters: &[u8], bytes: &[u8]) -> Result<Option<BoardState>, ContractError> {
    if !parameters_are_valid(parameters) {
        return Err(ContractError::InvalidState);
    }
    if bytes.len() > MAX_STATE_BYTES {
        return Err(ContractError::InvalidState);
    }
    let board = parse_board(bytes)?;
    if let Some(board) = board.as_ref() {
        if !board_is_valid(board, parameters) {
            return Err(ContractError::InvalidState);
        }
    }
    Ok(board)
}

/// Decode an incoming update payload: a single board object (the normal delta)
/// or an array of them. `None` for an empty payload.
#[cfg(feature = "freenet-main-contract")]
fn parse_candidates(bytes: &[u8]) -> Result<Vec<BoardState>, ContractError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    // Reject an oversized incoming delta BEFORE allocating/parsing it. A delta
    // carries the candidate board as plain JSON (same shape as the decompressed
    // state), so the 128 MiB decompressed cap applies here too.
    if bytes.len() > MAX_DECOMPRESSED_BYTES {
        return Err(ContractError::InvalidDelta);
    }
    if let Ok(list) = serde_json::from_slice::<Vec<BoardState>>(bytes) {
        return Ok(list);
    }
    let single: Option<BoardState> =
        serde_json::from_slice(bytes).map_err(|e| ContractError::Deser(e.to_string()))?;
    Ok(single.into_iter().collect())
}

#[cfg(feature = "freenet-main-contract")]
fn encode(state: &BoardState) -> Result<Vec<u8>, ContractError> {
    encode_state(state)
}

/// How an update payload is merged: a `State` payload is a whole-state
/// candidate (may not drop existing labels), a `Delta` payload is additive.
#[cfg(feature = "freenet-main-contract")]
#[derive(Clone, Copy, PartialEq, Eq)]
enum PayloadKind {
    State,
    Delta,
}

/// The payload bytes carried by one `UpdateData`, ignoring the variants that
/// cannot carry a board (this contract has no related contracts).
#[cfg(feature = "freenet-main-contract")]
fn update_payloads(update: UpdateData<'static>) -> Vec<(Vec<u8>, PayloadKind)> {
    match update {
        UpdateData::State(s) => vec![(s.as_ref().to_vec(), PayloadKind::State)],
        UpdateData::Delta(d) => vec![(d.as_ref().to_vec(), PayloadKind::Delta)],
        UpdateData::StateAndDelta { state, delta } => vec![
            (state.as_ref().to_vec(), PayloadKind::State),
            (delta.as_ref().to_vec(), PayloadKind::Delta),
        ],
        _ => Vec::new(),
    }
}

/// The state summary of a board: empty for unpublished, otherwise 40 bytes
/// (`u64` big-endian canonical label count ‖ 32-byte BLAKE3 over the canonical
/// sorted, length-prefixed label set). Order-insensitive: the same set always
/// produces the same summary regardless of stored order. Sorts borrowed
/// `&str` references in place — no `Vec<String>` copy is made.
pub fn summary_of_board(board: &Option<BoardState>) -> Vec<u8> {
    let Some(board) = board.as_ref() else {
        return Vec::new();
    };
    let mut labels: Vec<&str> = board.chunks.iter().map(String::as_str).collect();
    labels.sort_by(|a, b| label_sort_key(a).cmp(&label_sort_key(b)));
    labels.dedup();
    let mut hasher = blake3::Hasher::new();
    hasher.update(SUMMARY_DOMAIN);
    for label in &labels {
        hasher.update(&(label.len() as u64).to_be_bytes());
        hasher.update(label.as_bytes());
    }
    let mut out = Vec::with_capacity(SUMMARY_LEN);
    out.extend_from_slice(&(labels.len() as u64).to_be_bytes());
    out.extend_from_slice(hasher.finalize().as_bytes());
    out
}

// The `#[contract]` macro exports four `#[no_mangle]` symbols with FIXED names
// (`validate_state`, `update_state`, `summarize_state`, `get_state_delta`).
// Every contract crate exports the same four, so an application that links TWO
// contract crates as libraries fails to link with `LNK2005`. The app therefore
// depends on contract crates with `default-features = false`; only the WASM
// build carries the ABI, and only the artifact's bytes ever run in the node.
#[cfg(feature = "freenet-main-contract")]
#[contract]
impl ContractInterface for EnteiTimelineBoardContract {
    fn validate_state(
        parameters: Parameters<'static>,
        state: State<'static>,
        _related: RelatedContracts<'static>,
    ) -> Result<ValidateResult, ContractError> {
        Ok(match read_state(parameters.as_ref(), state.as_ref()) {
            Ok(_) => ValidateResult::Valid,
            Err(_) => ValidateResult::Invalid,
        })
    }

    fn update_state(
        parameters: Parameters<'static>,
        state: State<'static>,
        data: Vec<UpdateData<'static>>,
    ) -> Result<UpdateModification<'static>, ContractError> {
        let parameters = parameters.as_ref();
        // Shared read path: parameters → raw size cap → parse → board_is_valid.
        let current = match read_state(parameters, state.as_ref()) {
            Ok(current) => current,
            Err(_) => return Err(ContractError::InvalidState),
        };

        // Commutative, associative, idempotent set union (CRDT): the result is
        // the union of every candidate's labels, in canonical sorted order.
        let mut next = current.clone();
        for update in data {
            for (bytes, kind) in update_payloads(update) {
                let candidates = match parse_candidates(&bytes) {
                    Ok(c) => c,
                    Err(_) => return Err(ContractError::InvalidDelta),
                };
                for candidate in candidates {
                    if !board_is_valid(&candidate, parameters) {
                        return Err(ContractError::InvalidDelta);
                    }
                    if let Some(best) = next.as_ref() {
                        // A whole-state candidate that omits an existing label
                        // is a deletion attempt; refuse it. A Delta payload is
                        // additive only — it can never delete anything.
                        if kind == PayloadKind::State
                            && deletes_existing_labels(&best.chunks, &candidate.chunks)
                        {
                            return Err(ContractError::InvalidDelta);
                        }
                    }
                    let base = next
                        .as_ref()
                        .map(|b| b.chunks.as_slice())
                        .unwrap_or(&[]);
                    let merged = merge_chunks(base, &candidate.chunks);
                    next = Some(BoardState {
                        schema_version: SCHEMA_VERSION,
                        chunks: merged,
                    });
                }
            }
        }

        // Nothing published and nothing to publish: the stored bytes (empty or
        // `null`) are handed back untouched.
        let Some(next) = next else {
            return Ok(UpdateModification::valid(State::from(
                state.as_ref().to_vec(),
            )));
        };
        // An identical replay over an already-canonical EB1 state is a byte
        // no-op; a legacy uncompressed (or unsorted) stored state is
        // canonicalized to EB1 on the no-op so every replica converges on the
        // same bytes.
        if current.as_ref() == Some(&next) && state.as_ref().starts_with(COMPRESSED_MAGIC) {
            return Ok(UpdateModification::valid(State::from(
                state.as_ref().to_vec(),
            )));
        }
        let encoded = encode(&next)?;
        if encoded.len() > MAX_STATE_BYTES {
            return Err(ContractError::InvalidDelta);
        }
        Ok(UpdateModification::valid(State::from(encoded)))
    }

    /// Summary = empty for an unpublished board, otherwise the 40-byte
    /// count + BLAKE3 digest of the canonical sorted label set. Same count with
    /// different content yields a different summary, so divergence is always
    /// detected. Still tiny (40 bytes), not a state-sized summary.
    fn summarize_state(
        parameters: Parameters<'static>,
        state: State<'static>,
    ) -> Result<StateSummary<'static>, ContractError> {
        let board = read_state(parameters.as_ref(), state.as_ref())?;
        Ok(StateSummary::from(summary_of_board(&board)))
    }

    /// Return the whole canonical board (plain JSON, a safe additive delta) only
    /// when the requester's summary differs from ours; an empty delta when the
    /// summaries match ("converged").
    fn get_state_delta(
        parameters: Parameters<'static>,
        state: State<'static>,
        summary: StateSummary<'static>,
    ) -> Result<StateDelta<'static>, ContractError> {
        // Validate the requester's summary shape FIRST (fail-closed), before
        // the unpublished-state early return, so a malformed summary is always
        // an error regardless of the sender's state.
        let known = summary.as_ref();
        if !known.is_empty() && known.len() != SUMMARY_LEN {
            return Err(ContractError::Deser(format!(
                "summary must be empty or {SUMMARY_LEN} bytes"
            )));
        }
        let Some(board) = read_state(parameters.as_ref(), state.as_ref())? else {
            return Ok(StateDelta::from(vec![]));
        };
        let current = summary_of_board(&Some(board.clone()));
        if !known.is_empty() && known == current.as_slice() {
            // Converged: empty delta.
            return Ok(StateDelta::from(vec![]));
        }
        let canonical = BoardState {
            schema_version: SCHEMA_VERSION,
            chunks: canonical_chunks(&board.chunks),
        };
        let delta =
            serde_json::to_vec(&canonical).map_err(|e| ContractError::Deser(e.to_string()))?;
        Ok(StateDelta::from(delta))
    }
}
