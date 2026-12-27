//! Entei Freenet daily timeline board contract — one append-only list of
//! chunk labels per UTC date.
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
//! is still accepted when read; every update writes the compressed form.
//!
//! ```json
//! {
//!   "chunks": [
//!     "2026-12-26 00:00:00.000",
//!     "2026-12-26 13:45:01.123"
//!   ]
//! }
//! ```
//!
//! `chunks` is the list of chunk-contract `parameters` labels for that day.
//! Each label is `YYYY-MM-DD HH:MM:SS.MS` (23 ASCII bytes), its leading date
//! MUST equal `parameters`, and the list must not contain duplicate labels.
//! Ordering is otherwise FREE — the board is only a hint (the chunks carry the
//! signed records). There is deliberately NO monotonic-order rule: with append
//! only, a future label appended first would freeze every later legitimate
//! chunk, so order is left to clients.
//!
//! ## No signature / no version on the board
//!
//! The board is a pure index: it only names which chunk contracts to read, and
//! every record inside those chunks is signed and verified on its own. A forged
//! label can therefore only point at a chunk that will not validate, so the
//! board carries no `pubkey`/`sig`/`version` and anyone may extend it.
//!
//! ## Updates
//!
//! Append-only: a candidate is accepted only when its `chunks` array extends the
//! current one by a matching prefix (`candidate[..current.len()] == current`).
//! Deletion, rewriting, removing existing labels and duplicates are rejected
//! (`InvalidDelta`). Appending anywhere after the existing prefix is allowed in
//! any order (no monotonic-time rule — see above).
//! An identical replay is a no-op; a legacy uncompressed stored state is
//! canonicalized to the `EB1` form on that no-op so state bytes converge
//! (`get_state_delta` / `summarize_state` also read legacy states).
//!
//! ## Size caps
//!
//! - The stored (compressed) state is capped at [`MAX_STATE_BYTES`] = 10 MiB
//!   (the same operating value as the chunk contract's cap), checked BEFORE
//!   parsing on the raw bytes and after encoding an update.
//! - The decompressed JSON is capped at [`MAX_DECOMPRESSED_BYTES`] = 128 MiB. A
//!   payload that expands beyond it is rejected while reading, so a hostile
//!   brotli bomb cannot make a replica allocate without bound.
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

/// The only `schema_version` this contract accepts.
pub const SCHEMA_VERSION: u32 = 1;

/// Length of the contract parameters: `"YYYY-MM-DD"` in ASCII bytes.
pub const PARAMETERS_LEN: usize = 10;

/// Length of one chunk label: `"YYYY-MM-DD HH:MM:SS.MS"` in ASCII bytes.
pub const LABEL_LEN: usize = 23;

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

/// One day's board: the list of chunk-contract parameters labels.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct BoardState {
    /// Chunk labels (`YYYY-MM-DD HH:MM:SS.MS`) in any order, no duplicates.
    pub chunks: Vec<String>,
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

/// True iff `label` is `YYYY-MM-DD HH:MM:SS.MS` (23 ASCII bytes), its leading
/// date equals `parameters`, and the time components are in range.
pub fn label_is_valid(label: &str, parameters: &[u8]) -> bool {
    let bytes = label.as_bytes();
    if bytes.len() != LABEL_LEN {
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
    hour <= 23 && minute <= 59 && second <= 59
}

/// True when `candidate` only appends to `current`: same prefix, no deletions,
/// reordering or rewrites.
pub fn chunks_extend(current: &[String], candidate: &[String]) -> bool {
    candidate.len() >= current.len() && candidate[..current.len()] == *current
}

/// Structural validity of a whole board against `parameters`: every label is a
/// valid `YYYY-MM-DD HH:MM:SS.MS` with the parameters' date, and no label is
/// repeated. Ordering is FREE (no monotonic-time rule — the board is a hint and
/// the chunks carry the signed records, so enforcing time order would let one
/// future label freeze the day).
///
/// No entry-count cap. The size bound is checked WITHOUT re-serializing: labels
/// are fixed-width ASCII with no JSON escapes, so the canonical JSON is exactly
/// `12 + 26 * chunks.len()` bytes (13 for the empty array); that must stay within
/// [`MAX_DECOMPRESSED_BYTES`] (and `parse_board` already bounded the raw JSON).
pub fn board_is_valid(board: &BoardState, parameters: &[u8]) -> bool {
    if !parameters_are_valid(parameters) {
        return false;
    }
    // Exact JSON length: `{"chunks":[` (11) + `25n + (n-1)` + `]}` (2).
    match board.chunks.len().checked_mul(26) {
        Some(n) if 12 + n <= MAX_DECOMPRESSED_BYTES => {}
        _ => return false,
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
/// no timestamps). Callers must still check the output against
/// [`MAX_STATE_BYTES`].
pub fn encode_state(board: &BoardState) -> Result<Vec<u8>, ContractError> {
    let json = serde_json::to_vec(board).map_err(|e| ContractError::Deser(e.to_string()))?;
    if json.len() > MAX_DECOMPRESSED_BYTES {
        return Err(ContractError::InvalidDelta);
    }
    let mut out = Vec::with_capacity(COMPRESSED_MAGIC.len() + json.len() / 4 + 64);
    out.extend_from_slice(COMPRESSED_MAGIC);
    let mut params = brotli::enc::BrotliEncoderParams::default();
    params.quality = COMPRESSION_QUALITY as i32;
    params.lgwin = COMPRESSION_LGWIN as i32;
    let mut reader: &[u8] = &json;
    brotli::enc::BrotliCompress(&mut reader, &mut out, &params)
        .map_err(|e| ContractError::Deser(e.to_string()))?;
    Ok(out)
}

/// Decode board state bytes. Empty bytes and `null` both mean "this instance
/// has not been published to yet", which is a valid (empty) state.
///
/// Accepts the current compressed form (`b"EB1"` + brotli(JSON)) and the legacy
/// uncompressed JSON form.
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

/// The payload bytes carried by one `UpdateData`, ignoring the variants that
/// cannot carry a board (this contract has no related contracts).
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

        let mut next = current.clone();
        for update in data {
            for bytes in update_payloads(update) {
                let candidates = match parse_candidates(&bytes) {
                    Ok(c) => c,
                    Err(_) => return Err(ContractError::InvalidDelta),
                };
                for candidate in candidates {
                    if !board_is_valid(&candidate, parameters) {
                        return Err(ContractError::InvalidDelta);
                    }
                    if let Some(best) = next.as_ref() {
                        // Deletion / rewrite of the existing prefix / any
                        // non-prefix change is refused. Duplicates inside the
                        // candidate were already refused by `board_is_valid`.
                        // Appending anywhere after the prefix is allowed in any
                        // order (no monotonic-time rule, so no frozen day).
                        if !chunks_extend(&best.chunks, &candidate.chunks) {
                            return Err(ContractError::InvalidDelta);
                        }
                    }
                    next = Some(candidate);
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
        // no-op; a legacy uncompressed stored state is canonicalized to EB1 on
        // the no-op so every replica converges on the same bytes.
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

    /// Summary = the chunk count plus one, as 8 big-endian bytes (0 when the
    /// instance has never been published to, which `get_state_delta` treats as
    /// "nothing known"). `chunks` is append-only, so this number never shrinks
    /// and strictly grows on every real change. A state-sized summary would
    /// defeat delta computation, which the stdlib explicitly forbids.
    fn summarize_state(
        parameters: Parameters<'static>,
        state: State<'static>,
    ) -> Result<StateSummary<'static>, ContractError> {
        let board = read_state(parameters.as_ref(), state.as_ref())?;
        let summary = board.map_or(0, |b| b.chunks.len() as u64 + 1);
        Ok(StateSummary::from(summary.to_be_bytes().to_vec()))
    }

    /// Return the whole board only when it is newer than the requester's
    /// summary; otherwise an empty delta, which the network reads as
    /// "converged".
    fn get_state_delta(
        parameters: Parameters<'static>,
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
        let Some(board) = read_state(parameters.as_ref(), state.as_ref())? else {
            return Ok(StateDelta::from(vec![]));
        };
        if board.chunks.len() as u64 + 1 > known {
            return Ok(StateDelta::from(encode(&board)?));
        }
        Ok(StateDelta::from(vec![]))
    }
}
