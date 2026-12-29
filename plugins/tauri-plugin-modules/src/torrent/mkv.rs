//! Minimal Matroska (EBML) track-header inspection.
//!
//! Chromium never exposes MKV audio/subtitle tracks to JavaScript
//! (`HTMLMediaElement.audioTracks` is flag-gated, `video.textTracks` stays empty
//! for Matroska), so the player cannot pick the Japanese audio track on its own
//! — it is forced onto the first track, which is usually the English dub. The
//! native side therefore reads the container header itself, lists the tracks
//! and applies the `--alang=ja,jpn` / `--slang=ja,jpn` preference rules
//! (`docs/MODULE_ARCHITECTURE.md` §9.2).
//!
//! The parser is deliberately small and hermetic:
//!
//! - pure Rust, no dependencies, no allocation beyond the result;
//! - works on a caller-supplied byte slice, so the caller bounds the read
//!   (a few hundred KiB of header, never the whole file);
//! - only `EBML` → `Segment` → `Tracks` → `TrackEntry` is descended, every
//!   other element (notably the huge `Cluster`s) is skipped by size;
//! - truncation is reported as [`MkvError::Truncated`] so the caller can read
//!   more bytes and retry instead of guessing.

use serde::{Deserialize, Serialize};

/// `EBML` (top-level header).
const ID_EBML: u32 = 0x1A45_DFA3;
/// `Segment` (master element wrapping the whole document).
const ID_SEGMENT: u32 = 0x1853_8067;
/// `Tracks` (master element holding every `TrackEntry`).
const ID_TRACKS: u32 = 0x1654_AE6B;
/// `TrackEntry`.
const ID_TRACK_ENTRY: u32 = 0xAE;
const ID_TRACK_NUMBER: u32 = 0xD7;
const ID_TRACK_TYPE: u32 = 0x83;
const ID_LANGUAGE: u32 = 0x0022_B59C;
const ID_LANGUAGE_BCP47: u32 = 0x0022_B59D;
const ID_NAME: u32 = 0x536E;
const ID_CODEC_ID: u32 = 0x86;

/// Matroska `TrackType` values we care about.
const TRACK_TYPE_VIDEO: u64 = 1;
const TRACK_TYPE_AUDIO: u64 = 2;
const TRACK_TYPE_SUBTITLE: u64 = 0x11;

/// Maximum master-element nesting followed while looking for `Tracks`.
///
/// `Segment` → `Tracks` is the only path we ever need, so a small bound keeps
/// a maliciously nested file from turning the walk into unbounded recursion.
const MAX_DEPTH: usize = 4;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum MkvError {
    #[error("not a matroska document")]
    NotMatroska,
    #[error("matroska header truncated")]
    Truncated,
    #[error("matroska header malformed")]
    Malformed,
}

/// One track found in the container header.
///
/// `track_type` is one of `video`, `audio`, `subtitle`, `other`; `number` is the
/// Matroska `TrackNumber` the player/engine uses as `aid`/`sid`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MkvTrackInfo {
    pub number: u32,
    pub track_type: String,
    /// Matroska `Language` (legacy ISO-639-2 form, e.g. `jpn`).
    pub language: Option<String>,
    /// Matroska `LanguageBCP47` (e.g. `ja-JP`).
    pub language_bcp47: Option<String>,
    /// Matroska `Name` (often carries "Japanese", "Signs & Songs", …).
    pub name: Option<String>,
    pub codec: Option<String>,
    /// `true` when any of the language/name fields reads as Japanese.
    pub is_japanese: bool,
}

/// Track listing plus the auto-selected Japanese audio/subtitle track numbers.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MkvTrackReport {
    pub tracks: Vec<MkvTrackInfo>,
    /// Track number to use as `aid`; `None` → engine default (first audio).
    pub selected_audio: Option<u32>,
    /// Track number to use as `sid`; `None` → engine default (first subtitle).
    pub selected_subtitle: Option<u32>,
}

impl MkvTrackReport {
    /// Build a report and apply the Japanese preference rules.
    pub fn from_tracks(tracks: Vec<MkvTrackInfo>) -> Self {
        let selected_audio = preferred_track(&tracks, "audio");
        let selected_subtitle = preferred_track(&tracks, "subtitle");
        Self {
            tracks,
            selected_audio,
            selected_subtitle,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.tracks.is_empty()
    }
}

/// Matroska `Attachments` element (embedded fonts, cover art, …).
const ID_ATTACHMENTS: u32 = 0x1941_A469;
/// Matroska `Cluster` element: the first media-data block.
const ID_CLUSTER: u32 = 0x1F43_B675;
/// Matroska `Void` element: a padding placeholder parsers must skip.
const ID_VOID: u32 = 0xEC;

/// Minimum payload size for an `Attachments` element to be worth voiding out.
///
/// A typical anime MKV carries 60–90 ASS subtitle fonts here, totalling tens of
/// MiB. Below 1 MiB the element is either absent or a couple of small cover
/// images that cost less to stream than to special-case, so we leave it alone.
const LARGE_ATTACHMENTS_MIN: u64 = 1024 * 1024;

/// Upper bound on a voidable element's length: an 8-byte VINT addresses 56
/// payload bits, and the all-ones value is reserved for "unknown", so the
/// largest declared size is `2^56 - 2`.
const MAX_VOIDABLE_LEN: u64 = (1u64 << 56) - 2;

/// Length of the replacement `Void` header written over a voided element:
/// the 1-byte `Void` ID (`0xEC`) plus an 8-byte VINT size.
pub(crate) const VOID_HEADER_LEN: usize = 9;

/// A file byte range `[start, end)` that must be served as a virtual Matroska
/// `Void` instead of real torrent bytes.
///
/// `start` is the first byte of the voided element's EBML ID (not its payload);
/// `end` is the element's end, which is also the start of whatever follows it
/// (for a head-attached element, the first playback cluster). A range is only
/// usable as a virtual `Void` when it is at least [`VOID_HEADER_LEN`] bytes
/// long, so the 9-byte replacement header fits without moving any later byte.
///
/// `pub(crate)` because it is shared with the relay only; it never crosses the
/// FFI/JS boundary, so it carries no serde impls.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct VirtualVoidRange {
    pub start: u64,
    pub end: u64,
}

impl VirtualVoidRange {
    /// Number of payload bytes the `Void` declares (total length minus header).
    pub fn void_payload_len(&self) -> u64 {
        // `saturating_sub` keeps this total even for a degenerate range; the
        // constructor already guarantees `start + 9 <= end`.
        (self.end - self.start).saturating_sub(VOID_HEADER_LEN as u64)
    }

    /// The 9-byte replacement header: the `Void` ID (`0xEC`) plus an 8-byte
    /// EBML VINT size.
    ///
    /// The VINT is written the way EBML requires — a leading `0x01` marker byte
    /// followed by the 7 payload-length bytes — so a conforming parser such as
    /// FFmpeg's `ebml_read_num` reads it as a known length rather than failing
    /// on a leading `0x00`. The declared size is `end - start - 9`, so the
    /// header plus the zero fill emitted for the rest of the range reproduces
    /// the original byte count exactly: every later element, and therefore
    /// every absolute file offset (the first cluster, SeekHead, Cues), stays
    /// where it was.
    pub fn void_header(&self) -> [u8; VOID_HEADER_LEN] {
        let be = self.void_payload_len().to_be_bytes();
        let mut header = [0u8; VOID_HEADER_LEN];
        header[0] = ID_VOID as u8;
        header[1] = 0x01;
        header[2..VOID_HEADER_LEN].copy_from_slice(&be[1..8]);
        header
    }
}

/// First Japanese track of `track_type`, if the header declares one.
///
/// Mirrors mpv's `--alang`/`--slang` behaviour: the first entry of the
/// preference list that exists wins. When nothing matches we return `None` so
/// the caller falls back to the engine default instead of failing playback.
fn preferred_track(tracks: &[MkvTrackInfo], track_type: &str) -> Option<u32> {
    tracks
        .iter()
        .find(|track| track.track_type == track_type && track.is_japanese)
        .map(|track| track.number)
}

/// Does this free-form tag (language code or track title) read as Japanese?
///
/// Accepts the ISO-639-1 (`ja`), ISO-639-2 (`jpn`) and spelled-out forms plus
/// BCP-47 variants (`ja-JP`, `ja_JP`), and the native-script title used by many
/// Japanese releases. Bare `jp` is not a language code (it is a country TLD), so
/// it is deliberately not accepted.
pub fn is_japanese_tag(value: &str) -> bool {
    let trimmed = value.trim().trim_matches('\0').trim();
    if trimmed.is_empty() {
        return false;
    }
    let lowered = trimmed.to_ascii_lowercase();
    const PRIMARY_TAGS: &[&str] = &["ja", "jpn", "japanese", "nihongo"];
    let primary = lowered
        .split(['-', '_', ' ', '/', '('])
        .next()
        .unwrap_or(lowered.as_str());
    if PRIMARY_TAGS.contains(&primary) {
        return true;
    }
    // Titles such as "Japanese Dub" / "日本語音声" only match on the full string.
    lowered.contains("japanese") || trimmed.contains("日本語") || trimmed.contains("にほんご")
}

/// Parse the `Tracks` element out of a Matroska header prefix.
///
/// `data` may be any prefix of the file: when the `Tracks` payload is not fully
/// present yet, [`MkvError::Truncated`] is returned and the caller should read
/// more bytes. A document with no `Tracks` element at all yields an empty list.
// Hot parsing/bitmap loop: keep speed optimization under release opt-level = "s".
#[optimize(speed)]
pub fn parse_tracks(data: &[u8]) -> Result<Vec<MkvTrackInfo>, MkvError> {
    let (id, _size, _payload_start) = element_at(data, 0).ok_or(MkvError::Truncated)?;
    if id != ID_EBML {
        return Err(MkvError::NotMatroska);
    }

    let mut tracks = Vec::new();
    walk(data, 0, data.len(), 0, &mut tracks)?;
    Ok(tracks)
}

/// Outcome of scanning a header prefix for a huge `Attachments` element.
///
/// This is deliberately three-valued. A two-valued `Option<VirtualVoidRange>`
/// conflated two very different "no" answers:
///
/// - "I have read far enough to be CERTAIN no huge font block exists" — the
///   header chain reached the first [`ID_CLUSTER`] (every font must live in the
///   `Attachments` that precedes it) or ended the chain cleanly; and
/// - "I have not seen enough bytes to judge yet" — the chain is cut off inside
///   an element header with nothing decided.
///
/// The caller (the head bootstrap's leading-header probe) must treat these
/// oppositely: [`AttachmentsVerdict::DefinitelyNone`] resolves the relay's void
/// probe immediately (skipping is pointless), while
/// [`AttachmentsVerdict::NeedMore`] means "keep reading / keep waiting". Falling
/// back to `None` on the second is what made a slow swarm look like a font-less
/// file and sent `mpv` streaming the whole 71 MiB block.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AttachmentsVerdict {
    /// A voidable `Attachments` block was located: skip it in one hop.
    Found(VirtualVoidRange),
    /// The header is complete enough to be certain no huge `Attachments` block
    /// exists before the first playback cluster. Nothing needs skipping.
    DefinitelyNone,
    /// The prefix is not yet long enough to decide — the element chain is cut
    /// off before a verdict is possible. The caller must read more (or wait)
    /// rather than assume there is nothing to skip.
    NeedMore,
}

/// Scan a header prefix for a huge `Attachments` element worth voiding out.
///
/// Entei renders subtitles in the web layer and never hands an MKV's embedded
/// fonts to the player (`sid=no`), so an `Attachments` block of ASS fonts is
/// pure dead weight on a torrent: `mpv` cannot start decoding until it has
/// streamed *past* the element to reach the first playback cluster, which on a
/// 71 MiB font
/// block stalls playback for up to a minute while those bytes download.
///
/// This walks `EBML` → `Segment` → top-level children purely by declared size
/// (it never descends into payloads), so it needs only the leading header —
/// a few tens of KiB. When it finds an `Attachments` element that is
/// [`LARGE_ATTACHMENTS_MIN`] or larger and declares a known size, it returns
/// the element's absolute file range. The caller then serves that range as a
/// virtual `Void` (see [`VirtualVoidRange::void_header`]) so `mpv` skips it in
/// a single hop without a single font byte ever being fetched.
///
/// `data` may be any prefix of the file: element positions are absolute file
/// offsets because the walk starts at file byte 0. An `Attachments` payload
/// that is not yet fully present is *not* an error — only its header (ID +
/// size VINT) must be within `data`, since the whole point is to avoid reading
/// the payload at all.
// Hot parsing/bitmap loop: keep speed optimization under release opt-level = "s".
#[optimize(speed)]
pub(crate) fn detect_large_attachments(prefix: &[u8], file_len: u64) -> AttachmentsVerdict {
    let Some((id, ebml_size, ebml_payload)) = element_at(prefix, 0) else {
        return AttachmentsVerdict::NeedMore;
    };
    if id != ID_EBML {
        return AttachmentsVerdict::DefinitelyNone;
    }
    // The `Segment` sits immediately after the whole `EBML` element, so skip
    // past the header's own payload (which is where `ebml_payload` points).
    let Some(ebml_size) = ebml_size else {
        // An unknown-size `EBML` header cannot be walked past; the chain ends
        // here. This is not a font verdict, so keep the old "ask for more"
        // behaviour.
        return AttachmentsVerdict::NeedMore;
    };
    let ebml_end = match usize::try_from(ebml_size) {
        Ok(extra) => ebml_payload.checked_add(extra),
        Err(_) => None,
    };
    let Some(ebml_end) = ebml_end else {
        return AttachmentsVerdict::NeedMore;
    };
    if ebml_end > prefix.len() {
        return AttachmentsVerdict::NeedMore;
    }

    // `Segment` is the root container; its size may be unknown (live streams)
    // or cover the whole movie, so like [`walk`] we clamp it to the buffer.
    let Some((seg_id, _seg_size, seg_payload)) = element_at(prefix, ebml_end) else {
        return AttachmentsVerdict::NeedMore;
    };
    if seg_id != ID_SEGMENT {
        return AttachmentsVerdict::DefinitelyNone;
    }
    let mut pos = seg_payload;
    while pos < prefix.len() {
        // A cut-off element header (fewer bytes than the next element's ID +
        // size VINT need) is the common "not enough header yet" case.
        let Some((id, size, payload_start)) = element_at(prefix, pos) else {
            return AttachmentsVerdict::NeedMore;
        };
        // FIRST, before any size comparison: reaching the first `Cluster` is
        // itself a decisive "no fonts" verdict. Every embedded font must live
        // in an `Attachments` that precedes the first media cluster, so the
        // header chain ending at `Cluster` proves none exists — regardless of
        // the cluster's declared size. A real cluster is megabytes large and
        // always runs past the prefix, so checking the size first (below) would
        // collapse this verdict into `NeedMore` and a font-less release would
        // never resolve.
        if id == ID_CLUSTER {
            return AttachmentsVerdict::DefinitelyNone;
        }
        let stop = match size {
            // An unknown-size element cannot be a bounded `Attachments` block
            // we could safely void. If it is fully inside the prefix we can
            // still scan past it for bounded siblings and the first cluster
            // (the root `Segment` itself is unknown-size, as is any leading
            // `Void`/`Info`); if it runs past the prefix we cannot know where
            // it ends, so keep reading.
            None => {
                if payload_start > prefix.len() {
                    return AttachmentsVerdict::NeedMore;
                }
                prefix.len()
            }
            Some(len) => {
                let Some(len) = usize::try_from(len).ok() else {
                    return AttachmentsVerdict::NeedMore;
                };
                match payload_start.checked_add(len) {
                    Some(stop) => stop,
                    // A declared size that overflows `usize` cannot be walked;
                    // the file is not a real font-less release, so ask for more
                    // rather than conclude.
                    None => return AttachmentsVerdict::NeedMore,
                }
            }
        };
        if stop > prefix.len() {
            // This element's declared extent runs past the prefix. If its
            // *header* (ID + size VINT) is fully present, an `Attachments` can
            // still be judged on its declared size — that is the whole point of
            // detecting it from a small prefix without reading the fonts.
            if id == ID_ATTACHMENTS {
                return attachments_range(pos, stop, file_len)
                    .map(AttachmentsVerdict::Found)
                    // Header fully present but declares a too-small / not-voidable
                    // payload, and the chain is cut off here: a later sibling could
                    // still be the huge block, so keep reading rather than conclude.
                    .unwrap_or(AttachmentsVerdict::NeedMore);
            }
            // Any other element cut off past the prefix: nothing decided.
            return AttachmentsVerdict::NeedMore;
        }
        if id == ID_ATTACHMENTS {
            if let Some(range) = attachments_range(pos, stop, file_len) {
                return AttachmentsVerdict::Found(range);
            }
            // A present-but-small (or not voidable) `Attachments` is still a
            // decisive "no huge font block here" — keep scanning so a later
            // sibling or the first cluster can be reached.
        }
        // A zero-length element still advances past its header.
        let next = stop.max(payload_start);
        if next <= pos {
            // A malformed header here would loop forever; stop rather than
            // spin. This is NOT a proven absence of fonts, so ask for more.
            return AttachmentsVerdict::NeedMore;
        }
        pos = next;
    }
    // The prefix ran out before the chain reached a decisive point (no huge
    // `Attachments` seen, but also no first `Cluster` to prove the header is
    // complete). This is exactly the "not enough header yet" case: a font
    // block could still follow, so keep reading rather than conclude.
    AttachmentsVerdict::NeedMore
}

/// Build a [`VirtualVoidRange`] from an `Attachments` element's byte span, but
/// only when it clears the size threshold, fits a replacement header, and lies
/// within the file.
fn attachments_range(start: usize, end: usize, file_len: u64) -> Option<VirtualVoidRange> {
    let start = u64::try_from(start).ok()?;
    let end = u64::try_from(end).ok()?;
    if end > file_len {
        return None;
    }
    // The replacement header's VINT is 8 bytes, which can only address a
    // 56-bit payload length. Real files are nowhere near that bound, but the
    // check keeps `void_header()` honest instead of silently overflowing.
    if end.saturating_sub(start) >= MAX_VOIDABLE_LEN {
        return None;
    }
    if end.saturating_sub(start) >= LARGE_ATTACHMENTS_MIN && start + VOID_HEADER_LEN as u64 <= end {
        return Some(VirtualVoidRange { start, end });
    }
    None
}

/// Read an element ID (marker bits kept, as Matroska IDs are written that way).
// Hot parsing/bitmap loop: keep speed optimization under release opt-level = "s".
#[optimize(speed)]
fn read_id(data: &[u8], pos: usize) -> Option<(u32, usize)> {
    let first = *data.get(pos)?;
    if first == 0 {
        return None;
    }
    let len = first.leading_zeros() as usize + 1;
    if len > 4 || pos + len > data.len() {
        return None;
    }
    let mut value: u32 = 0;
    for index in 0..len {
        value = (value << 8) | data[pos + index] as u32;
    }
    Some((value, pos + len))
}

/// Read an element size VINT. `None` size means "unknown length" (all data bits
/// set), which is legal for `Segment` and live-streamed `Cluster`s.
// Hot parsing/bitmap loop: keep speed optimization under release opt-level = "s".
#[optimize(speed)]
fn read_size(data: &[u8], pos: usize) -> Option<(Option<u64>, usize)> {
    let first = *data.get(pos)?;
    if first == 0 {
        return None;
    }
    let len = first.leading_zeros() as usize + 1;
    if len > 8 || pos + len > data.len() {
        return None;
    }
    // Read the size VINT the way EBML writes it: one marker bit per byte, so
    // the first byte contributes only its low `(8 - len)` data bits and each
    // following byte contributes a full 8. For an 8-byte VINT the marker is the
    // single leading `0x01`, so the first byte contributes nothing and all eight
    // data bytes follow — written with an explicit shift rather than the usual
    // `0xFF >> len` idiom, which underflows at `len == 8`. This is a readability
    // refactor of the same arithmetic, not a behaviour change.
    let mask = (1u64 << (8 - len)) - 1;
    let mut value = (first as u64) & mask;
    for index in 1..len {
        value = (value << 8) | data[pos + index] as u64;
    }
    // "Unknown" is every data bit set. A VINT of `len` bytes has `7 * len`
    // data bits (one marker bit per byte), so e.g. an 8-byte `Segment` size of
    // `0x01_FF_FF_FF_FF_FF_FF_FF` reads `2^56 - 1` and means "unknown".
    if value == (1u64 << (7 * len)) - 1 {
        Some((None, pos + len))
    } else {
        Some((Some(value), pos + len))
    }
}

/// Resolve the element starting at `pos` into `(id, size, payload_start)`.
// Hot parsing/bitmap loop: keep speed optimization under release opt-level = "s".
#[optimize(speed)]
fn element_at(data: &[u8], pos: usize) -> Option<(u32, Option<u64>, usize)> {
    let (id, after_id) = read_id(data, pos)?;
    let (size, payload_start) = read_size(data, after_id)?;
    Some((id, size, payload_start))
}

/// Resolve the traversal window of a root container such as `Segment`.
///
/// A real `Segment` declares the size of the entire movie (gigabytes), while
/// the caller only ever hands us a few hundred KiB of header. Demanding the
/// full payload would report [`MkvError::Truncated`] for every real file, so a
/// root container is walked only as far as the bytes we currently hold. Leaf
/// elements (`Tracks`, `TrackEntry`) still use the strict [`payload_end`].
fn container_end(data: &[u8], size: Option<u64>, payload_start: usize, limit: usize) -> usize {
    let end = match size {
        // An unknown size runs to the end of what we currently hold.
        None => limit,
        Some(len) => u64::try_from(payload_start)
            .ok()
            .and_then(|start| start.checked_add(len))
            .and_then(|end| usize::try_from(end).ok())
            .unwrap_or(usize::MAX),
    };
    end.min(limit).min(data.len())
}

/// Resolve an element's payload window, erroring when the slice ends inside it.
fn payload_end(
    data: &[u8],
    size: Option<u64>,
    payload_start: usize,
    limit: usize,
) -> Result<usize, MkvError> {
    let end = match size {
        // An unknown size runs to the end of what we currently hold.
        None => limit,
        Some(len) => {
            let len = usize::try_from(len).map_err(|_| MkvError::Malformed)?;
            match payload_start.checked_add(len) {
                Some(end) if end <= limit => end,
                _ => return Err(MkvError::Truncated),
            }
        }
    };
    Ok(end.min(data.len()))
}

/// Walk master elements, descending into `Segment` and stopping at `Tracks`.
// Hot parsing/bitmap loop: keep speed optimization under release opt-level = "s".
#[optimize(speed)]
fn walk(
    data: &[u8],
    start: usize,
    end: usize,
    depth: usize,
    out: &mut Vec<MkvTrackInfo>,
) -> Result<(), MkvError> {
    if depth > MAX_DEPTH {
        return Err(MkvError::Malformed);
    }
    let mut pos = start;
    while pos < end {
        let (id, size, payload_start) = element_at(data, pos).ok_or(MkvError::Truncated)?;

        // `Segment` is the root container: its declared size covers the whole
        // file, so clamp the traversal to the buffer instead of asking for the
        // multi-gigabyte payload.
        if id == ID_SEGMENT {
            let stop = container_end(data, size, payload_start, end);
            if stop <= pos {
                return Err(MkvError::Malformed);
            }
            walk(data, payload_start, stop, depth + 1, out)?;
            pos = stop;
            continue;
        }

        let stop = payload_end(data, size, payload_start, end)?;
        if id == ID_TRACKS {
            parse_tracks_payload(data, payload_start, stop, out)?;
            return Ok(());
        }

        // A zero-length element still advances past its header, so progress is
        // guaranteed; the check only catches a malformed header that would not.
        let next = stop.max(payload_start);
        if next <= pos {
            return Err(MkvError::Malformed);
        }
        pos = next;
    }
    Ok(())
}

/// Parse every `TrackEntry` inside the `Tracks` payload.
// Hot parsing/bitmap loop: keep speed optimization under release opt-level = "s".
#[optimize(speed)]
fn parse_tracks_payload(
    data: &[u8],
    start: usize,
    end: usize,
    out: &mut Vec<MkvTrackInfo>,
) -> Result<(), MkvError> {
    let mut pos = start;
    while pos < end {
        let (id, size, payload_start) = element_at(data, pos).ok_or(MkvError::Truncated)?;
        let stop = payload_end(data, size, payload_start, end)?;
        if id == ID_TRACK_ENTRY {
            if let Some(track) = parse_track_entry(data, payload_start, stop)? {
                out.push(track);
            }
        }
        if stop <= pos {
            return Err(MkvError::Malformed);
        }
        pos = stop;
    }
    Ok(())
}

/// Parse one `TrackEntry`. Returns `None` for entries without a usable
/// `TrackNumber` (e.g. a partially downloaded header).
// Hot parsing/bitmap loop: keep speed optimization under release opt-level = "s".
#[optimize(speed)]
fn parse_track_entry(
    data: &[u8],
    start: usize,
    end: usize,
) -> Result<Option<MkvTrackInfo>, MkvError> {
    let mut number: Option<u32> = None;
    let mut track_type: Option<u64> = None;
    let mut language: Option<String> = None;
    let mut language_bcp47: Option<String> = None;
    let mut name: Option<String> = None;
    let mut codec: Option<String> = None;

    let mut pos = start;
    while pos < end {
        let (id, size, payload_start) = element_at(data, pos).ok_or(MkvError::Truncated)?;
        let stop = payload_end(data, size, payload_start, end)?;
        let payload = data.get(payload_start..stop).unwrap_or(&[]);

        match id {
            ID_TRACK_NUMBER => number = read_uint(payload).map(|value| value as u32),
            ID_TRACK_TYPE => track_type = read_uint(payload),
            ID_LANGUAGE => language = read_string(payload),
            ID_LANGUAGE_BCP47 => language_bcp47 = read_string(payload),
            ID_NAME => name = read_string(payload),
            ID_CODEC_ID => codec = read_string(payload),
            _ => {}
        }

        if stop <= pos {
            return Err(MkvError::Malformed);
        }
        pos = stop;
    }

    let Some(number) = number.filter(|value| *value > 0) else {
        return Ok(None);
    };

    let track_type = match track_type {
        Some(TRACK_TYPE_AUDIO) => "audio",
        Some(TRACK_TYPE_SUBTITLE) => "subtitle",
        Some(TRACK_TYPE_VIDEO) => "video",
        _ => "other",
    }
    .to_string();

    let is_japanese = [
        language.as_deref(),
        language_bcp47.as_deref(),
        name.as_deref(),
    ]
    .into_iter()
    .flatten()
    .any(is_japanese_tag);

    Ok(Some(MkvTrackInfo {
        number,
        track_type,
        language,
        language_bcp47,
        name,
        codec,
        is_japanese,
    }))
}

/// Big-endian unsigned integer payload (Matroska `uint`, 1–8 bytes).
fn read_uint(payload: &[u8]) -> Option<u64> {
    if payload.is_empty() || payload.len() > 8 {
        return None;
    }
    let mut value: u64 = 0;
    for byte in payload {
        value = (value << 8) | *byte as u64;
    }
    Some(value)
}

/// UTF-8 string payload; Matroska pads with NUL bytes.
fn read_string(payload: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(payload);
    let trimmed = text.trim_matches('\0').trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 8-byte VINT size encoding (always valid, keeps the fixtures simple).
    fn size_vint(value: usize) -> Vec<u8> {
        let mut bytes = vec![0x01u8];
        bytes.extend_from_slice(&(value as u64).to_be_bytes()[1..]);
        bytes
    }

    fn elem(id: &[u8], payload: &[u8]) -> Vec<u8> {
        let mut bytes = id.to_vec();
        bytes.extend_from_slice(&size_vint(payload.len()));
        bytes.extend_from_slice(payload);
        bytes
    }

    fn elem_unknown_size(id: &[u8], payload: &[u8]) -> Vec<u8> {
        let mut bytes = id.to_vec();
        bytes.extend_from_slice(&[0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
        bytes.extend_from_slice(payload);
        bytes
    }

    /// 8-byte VINT size encoding for an arbitrary `u64` (e.g. a movie's size).
    fn size_vint_u64(value: u64) -> Vec<u8> {
        let mut bytes = vec![0x01u8];
        bytes.extend_from_slice(&value.to_be_bytes()[1..]);
        bytes
    }

    fn uint_elem(id: &[u8], value: u8) -> Vec<u8> {
        elem(id, &[value])
    }

    fn str_elem(id: &[u8], value: &str) -> Vec<u8> {
        elem(id, value.as_bytes())
    }

    fn track_entry(number: u8, track_type: u8, language: &str, name: &str) -> Vec<u8> {
        let mut payload = Vec::new();
        payload.extend_from_slice(&uint_elem(&[0xD7], number));
        payload.extend_from_slice(&uint_elem(&[0x83], track_type));
        payload.extend_from_slice(&str_elem(&[0x22, 0xB5, 0x9C], language));
        payload.extend_from_slice(&str_elem(&[0x53, 0x6E], name));
        payload.extend_from_slice(&str_elem(&[0x86], "A_AAC"));
        elem(&[0xAE], &payload)
    }

    /// `EBML` header + `Segment` → `Tracks` with the given entries.
    fn matroska(entries: &[Vec<u8>]) -> Vec<u8> {
        let ebml = elem(
            &[0x1A, 0x45, 0xDF, 0xA3],
            &str_elem(&[0x42, 0x82], "matroska"),
        );
        let mut tracks_payload = Vec::new();
        for entry in entries {
            tracks_payload.extend_from_slice(entry);
        }
        let tracks = elem(&[0x16, 0x54, 0xAE, 0x6B], &tracks_payload);
        let segment = elem(&[0x18, 0x53, 0x80, 0x67], &tracks);
        let mut file = ebml;
        file.extend_from_slice(&segment);
        file
    }

    fn multi_track_file() -> Vec<u8> {
        matroska(&[
            track_entry(1, 1, "und", "Video"),
            track_entry(2, 2, "eng", "English Dub"),
            track_entry(3, 2, "jpn", "Japanese"),
            track_entry(4, 0x11, "eng", "Signs & Songs"),
            track_entry(5, 0x11, "jpn", "日本語字幕"),
        ])
    }

    #[test]
    fn parses_all_track_types_and_languages() {
        let tracks = parse_tracks(&multi_track_file()).expect("valid header");
        assert_eq!(tracks.len(), 5);
        assert_eq!(tracks[0].track_type, "video");
        assert_eq!(tracks[1].track_type, "audio");
        assert_eq!(tracks[1].language.as_deref(), Some("eng"));
        assert!(!tracks[1].is_japanese);
        assert_eq!(tracks[2].number, 3);
        assert!(tracks[2].is_japanese);
        assert_eq!(tracks[3].track_type, "subtitle");
        assert!(!tracks[3].is_japanese);
        assert_eq!(tracks[4].name.as_deref(), Some("日本語字幕"));
        assert!(tracks[4].is_japanese);
        assert_eq!(tracks[2].codec.as_deref(), Some("A_AAC"));
    }

    #[test]
    fn selects_japanese_audio_and_subtitle() {
        let report = MkvTrackReport::from_tracks(parse_tracks(&multi_track_file()).unwrap());
        assert_eq!(report.selected_audio, Some(3));
        assert_eq!(report.selected_subtitle, Some(5));
    }

    #[test]
    fn falls_back_to_none_without_japanese_tracks() {
        let file = matroska(&[
            track_entry(1, 1, "und", "Video"),
            track_entry(2, 2, "eng", "English"),
            track_entry(3, 0x11, "eng", "English SDH"),
        ]);
        let report = MkvTrackReport::from_tracks(parse_tracks(&file).unwrap());
        assert_eq!(report.selected_audio, None);
        assert_eq!(report.selected_subtitle, None);
        assert_eq!(report.tracks.len(), 3);
    }

    #[test]
    fn accepts_bcp47_and_spelled_out_japanese_tags() {
        let mut payload = Vec::new();
        payload.extend_from_slice(&uint_elem(&[0xD7], 1));
        payload.extend_from_slice(&uint_elem(&[0x83], 2));
        payload.extend_from_slice(&str_elem(&[0x22, 0xB5, 0x9D], "ja-JP"));
        let entry = elem(&[0xAE], &payload);
        let tracks = parse_tracks(&matroska(&[entry])).unwrap();
        assert_eq!(tracks.len(), 1);
        assert_eq!(tracks[0].language_bcp47.as_deref(), Some("ja-JP"));
        assert!(tracks[0].is_japanese);

        assert!(is_japanese_tag("ja"));
        assert!(is_japanese_tag("JPN"));
        assert!(is_japanese_tag("Japanese"));
        assert!(is_japanese_tag("ja_JP"));
        assert!(is_japanese_tag("Japanese Dub"));
        assert!(!is_japanese_tag(""));
        assert!(!is_japanese_tag("eng"));
        assert!(!is_japanese_tag("English Dub"));
        assert!(!is_japanese_tag("javanese"));
        // `jp` is a country TLD, not a language code; only ISO-639 / BCP-47
        // codes and spelled-out names are accepted.
        assert!(!is_japanese_tag("jp"));
        assert!(!is_japanese_tag("JP"));
    }

    #[test]
    fn parses_tracks_inside_multi_gigabyte_segment() {
        // A real `Segment` declares the size of the whole movie (here 10 GB),
        // while the caller only holds the first few KiB of header. The walker
        // must clamp the root container to the buffer instead of demanding the
        // full payload, otherwise every real file reports `Truncated`.
        let mut tracks_payload = Vec::new();
        tracks_payload.extend_from_slice(&track_entry(1, 1, "und", "Video"));
        tracks_payload.extend_from_slice(&track_entry(2, 2, "eng", "English Dub"));
        tracks_payload.extend_from_slice(&track_entry(3, 2, "jpn", "Japanese"));
        tracks_payload.extend_from_slice(&track_entry(4, 0x11, "jpn", "日本語字幕"));
        let tracks = elem(&[0x16, 0x54, 0xAE, 0x6B], &tracks_payload);

        let ebml = elem(
            &[0x1A, 0x45, 0xDF, 0xA3],
            &str_elem(&[0x42, 0x82], "matroska"),
        );
        let mut file = ebml;
        file.extend_from_slice(&[0x18, 0x53, 0x80, 0x67]);
        file.extend_from_slice(&size_vint_u64(10_000_000_000));
        file.extend_from_slice(&tracks);

        assert!(file.len() < 4096, "fixture must fit one small header read");

        let parsed = parse_tracks(&file).expect("huge segment size must not truncate");
        assert_eq!(parsed.len(), 4);
        assert_eq!(parsed[2].number, 3);
        assert!(parsed[2].is_japanese);
        assert!(parsed[3].is_japanese);

        let report = MkvTrackReport::from_tracks(parsed);
        assert_eq!(report.selected_audio, Some(3));
        assert_eq!(report.selected_subtitle, Some(4));
    }

    #[test]
    fn handles_unknown_size_segment() {
        let mut tracks_payload = Vec::new();
        tracks_payload.extend_from_slice(&track_entry(1, 2, "jpn", "Japanese"));
        let tracks = elem(&[0x16, 0x54, 0xAE, 0x6B], &tracks_payload);
        let segment = elem_unknown_size(&[0x18, 0x53, 0x80, 0x67], &tracks);
        let ebml = elem(&[0x1A, 0x45, 0xDF, 0xA3], &[]);
        let mut file = ebml;
        file.extend_from_slice(&segment);

        let parsed = parse_tracks(&file).unwrap();
        assert_eq!(parsed.len(), 1);
        assert!(parsed[0].is_japanese);
    }

    #[test]
    fn skips_clusters_before_tracks() {
        // Some muxers emit a Cluster before Tracks; the walker must skip it by
        // declared size instead of scanning its bytes for element IDs.
        let cluster = elem(&[0x1F, 0x43, 0xB6, 0x75], &[0xD7, 0x83, 0xAE, 0x00]);
        let mut tracks_payload = Vec::new();
        tracks_payload.extend_from_slice(&track_entry(7, 2, "jpn", "Japanese"));
        let tracks = elem(&[0x16, 0x54, 0xAE, 0x6B], &tracks_payload);
        let mut segment_payload = cluster;
        segment_payload.extend_from_slice(&tracks);
        let segment = elem(&[0x18, 0x53, 0x80, 0x67], &segment_payload);
        let ebml = elem(&[0x1A, 0x45, 0xDF, 0xA3], &[]);
        let mut file = ebml;
        file.extend_from_slice(&segment);

        let parsed = parse_tracks(&file).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].number, 7);
    }

    #[test]
    fn rejects_non_matroska_and_truncated_input() {
        assert_eq!(parse_tracks(b""), Err(MkvError::Truncated));
        assert_eq!(parse_tracks(b"\x00\x00\x00\x00"), Err(MkvError::Truncated));
        assert_eq!(
            parse_tracks(b"RIFFxxxxWAVEfmt "),
            Err(MkvError::NotMatroska)
        );

        // Cutting inside the Tracks payload must ask for more bytes rather than
        // reporting a bogus (partial) track list.
        let file = multi_track_file();
        let cut = file.len() - 4;
        assert_eq!(parse_tracks(&file[..cut]), Err(MkvError::Truncated));
    }

    #[test]
    fn reports_empty_when_tracks_missing() {
        let ebml = elem(&[0x1A, 0x45, 0xDF, 0xA3], &[]);
        let info = elem(&[0x15, 0x49, 0xA9, 0x66], &str_elem(&[0x4D, 0x80], "title"));
        let segment = elem(&[0x18, 0x53, 0x80, 0x67], &info);
        let mut file = ebml;
        file.extend_from_slice(&segment);

        assert_eq!(parse_tracks(&file), Ok(Vec::new()));
    }

    /// `EBML` header + `Segment` whose top-level child is an `Attachments`.
    fn file_with_attachments(attachments_payload_len: usize) -> Vec<u8> {
        let ebml = elem(
            &[0x1A, 0x45, 0xDF, 0xA3],
            &str_elem(&[0x42, 0x82], "matroska"),
        );
        let attachments = elem(&[0x19, 0x41, 0xA4, 0x69], &vec![0u8; attachments_payload_len]);
        // Segment declares exactly enough to contain the attachments element.
        let segment = elem(&[0x18, 0x53, 0x80, 0x67], &attachments);
        let mut file = ebml;
        file.extend_from_slice(&segment);
        file
    }

    #[test]
    fn ignores_small_attachments() {
        // A small `Attachments` with no `Cluster` after it in the prefix is not
        // yet decisive: a later sibling could still be the huge block, so this
        // is NeedMore rather than a definite "no fonts".
        let file = file_with_attachments(64 * 1024);
        assert_eq!(
            detect_large_attachments(&file, file.len() as u64),
            AttachmentsVerdict::NeedMore
        );
    }

    #[test]
    fn detects_large_attachments_absolute_range() {
        // Payload 2 MiB; the element header is the 4-byte ID + 8-byte size VINT.
        let payload = 2 * 1024 * 1024;
        let file = file_with_attachments(payload);
        let range = match detect_large_attachments(&file, file.len() as u64) {
            AttachmentsVerdict::Found(range) => range,
            other => panic!("expected Found, got {other:?}"),
        };

        // start = EBML(8 hdr + 12 payload = 20) + Segment header 12 + attachment
        // ID 4 + size VINT 8 = 44.
        let ebml_len = 8 + (2 + "matroska".len());
        let expected_start = ebml_len + 12 + 12;
        assert_eq!(range.start as usize, expected_start);
        assert_eq!(range.end as usize, expected_start + 12 + payload);
        assert!(range.end - range.start >= 1024 * 1024);
    }

    #[test]
    fn void_header_preserves_total_byte_count() {
        let payload = 71 * 1024 * 1024 + 616;
        let file = file_with_attachments(payload);
        let range = match detect_large_attachments(&file, file.len() as u64) {
            AttachmentsVerdict::Found(range) => range,
            other => panic!("expected Found, got {other:?}"),
        };

        assert!(range.start + 9 <= range.end, "header must fit inside range");
        let header = range.void_header();
        assert_eq!(header[0], 0xEC, "Void ID");
        assert_eq!(header[1], 0x01, "8-byte VINT marker byte");
        // The size VINT must round-trip through the parser's own reader: an
        // 8-byte VINT at `header[1]` declaring exactly the payload length. A
        // malformed header here would make FFmpeg/mpv fail the whole demux.
        assert_eq!(
            read_size(&header[1..], 0),
            Some((Some(range.void_payload_len()), 8))
        );
        // 9 header bytes + declared payload == the original element length.
        assert_eq!(
            9 + range.void_payload_len() as usize,
            range.end as usize - range.start as usize
        );
    }

    #[test]
    fn returns_definitely_none_for_non_matroska() {
        // A non-Matroska document is not "unknown yet" — it can never carry
        // Matroska fonts, so this is decisive.
        assert_eq!(
            detect_large_attachments(b"RIFFxxxx", 0),
            AttachmentsVerdict::DefinitelyNone
        );
    }

    #[test]
    fn empty_or_cut_prefix_is_need_more() {
        // Nothing read yet / a header cut mid-ID: not a verdict, ask for more.
        assert_eq!(detect_large_attachments(&[], 0), AttachmentsVerdict::NeedMore);
        assert_eq!(detect_large_attachments(&[0x1A], 1), AttachmentsVerdict::NeedMore);
    }

    #[test]
    fn first_cluster_is_definitely_none() {
        // THE STRUCTURAL REGRESSION TEST. A font-less file whose header runs
        // straight into the first Cluster must resolve to `DefinitelyNone`,
        // never to a vague "keep reading" that a slow-swarm timeout would
        // misread as "fonts present" (the old 2-value `None` collapse that sent
        // mpv streaming 75 MiB of fonts).
        let cluster = elem(&[0x1F, 0x43, 0xB6, 0x75], &[0x00; 64]);
        let segment = elem(&[0x18, 0x53, 0x80, 0x67], &cluster);
        let mut file = elem(&[0x1A, 0x45, 0xDF, 0xA3], &[]);
        file.extend_from_slice(&segment);

        assert_eq!(
            detect_large_attachments(&file, file.len() as u64),
            AttachmentsVerdict::DefinitelyNone
        );
    }

    #[test]
    fn oversized_cluster_header_is_definitely_none() {
        // A real cluster declares megabytes (a movie's video data), so it ALWAYS
        // runs past the 128 KiB probe prefix. The `Cluster` verdict must fire on
        // its HEADER alone — before any `stop > prefix.len()` size comparison —
        // otherwise a font-less release would collapse into `NeedMore` and never
        // resolve to "no fonts".
        let cluster_payload = 3 * 1024 * 1024; // 3 MiB, far past the prefix
        let mut segment_payload = vec![0x18, 0x53, 0x80, 0x67];
        segment_payload.extend_from_slice(&size_vint_u64(10_000_000));
        segment_payload.extend_from_slice(&[0x1F, 0x43, 0xB6, 0x75]);
        segment_payload.extend_from_slice(&size_vint_u64(cluster_payload as u64));
        segment_payload.extend_from_slice(&[0x00; 32]); // a few cluster bytes
        let mut file = elem(&[0x1A, 0x45, 0xDF, 0xA3], &[]);
        file.extend_from_slice(&segment_payload);
        assert!(file.len() < cluster_payload, "prefix is far smaller than the declared cluster");

        assert_eq!(
            detect_large_attachments(&file, cluster_payload as u64 + 100),
            AttachmentsVerdict::DefinitelyNone
        );
    }

    #[test]
    fn tracks_then_cluster_is_definitely_none() {
        // Header chain: Info + Tracks then Cluster. Tracks is bounded and fully
        // present, so we skip it and hit the Cluster — no fonts ahead.
        let info = elem(&[0x15, 0x49, 0xA9, 0x66], &str_elem(&[0x4D, 0x80], "t"));
        let tracks = elem(
            &[0x16, 0x54, 0xAE, 0x6B],
            &track_entry(1, 1, "und", "Video"),
        );
        let cluster = elem(&[0x1F, 0x43, 0xB6, 0x75], &[0x00; 32]);
        let mut segment_payload = info;
        segment_payload.extend_from_slice(&tracks);
        segment_payload.extend_from_slice(&cluster);
        let segment = elem(&[0x18, 0x53, 0x80, 0x67], &segment_payload);
        let mut file = elem(&[0x1A, 0x45, 0xDF, 0xA3], &[]);
        file.extend_from_slice(&segment);

        assert_eq!(
            detect_large_attachments(&file, file.len() as u64),
            AttachmentsVerdict::DefinitelyNone
        );
    }

    #[test]
    fn cut_off_before_any_verdict_is_need_more() {
        // Header cut inside a top-level element BEFORE reaching Attachments or
        // a Cluster: nothing is decided, the chain could still carry a huge
        // `Attachments` after the cut. This is the verdict a timeout must
        // surface — NOT a false "no fonts". The fixture stops the prefix in
        // the middle of a huge (not yet fully known) element.
        let ebml = elem(&[0x1A, 0x45, 0xDF, 0xA3], &[]);
        let ebml_len = ebml.len();
        let mut info_payload = vec![0u8; 4096];
        info_payload[0] = 0x15;
        let info_start = elem(&[0x15, 0x49, 0xA9, 0x66], &info_payload);
        let mut file = ebml;
        file.extend_from_slice(&[0x18, 0x53, 0x80, 0x67]);
        file.extend_from_slice(&size_vint_u64(10_000_000));
        file.extend_from_slice(&info_start);
        // Cut inside the Info payload: header (ID + size) is present, but the
        // element runs past the prefix, and we never reach a Cluster.
        let cut = file.len() - 16;
        assert!(cut > ebml_len + 12);
        assert_eq!(
            detect_large_attachments(&file[..cut], 10_000_000),
            AttachmentsVerdict::NeedMore
        );
    }

    #[test]
    fn cut_off_mid_element_header_is_need_more() {
        // Prefix stops in the middle of the FIRST element's size VINT: there is
        // not even a header to judge, let alone a font verdict.
        let ebml = elem(&[0x1A, 0x45, 0xDF, 0xA3], &[]);
        let file = ebml;
        let cut = file.len() - 2; // inside the EBML size VINT
        assert_eq!(
            detect_large_attachments(&file[..cut], cut as u64),
            AttachmentsVerdict::NeedMore
        );
    }

    #[test]
    fn tolerates_unknown_size_segment() {
        // A live-streamed `Segment` has unknown size; detection walks what we
        // hold and still finds a bounded `Attachments` sibling.
        let ebml_len = elem(&[0x1A, 0x45, 0xDF, 0xA3], &[]).len();
        let attachments = elem(&[0x19, 0x41, 0xA4, 0x69], &vec![0u8; 2 * 1024 * 1024]);
        let mut segment = vec![0x18, 0x53, 0x80, 0x67];
        segment.extend_from_slice(&[0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
        segment.extend_from_slice(&attachments);
        let mut file = elem(&[0x1A, 0x45, 0xDF, 0xA3], &[]);
        file.extend_from_slice(&segment);

        let range = match detect_large_attachments(&file, file.len() as u64) {
            AttachmentsVerdict::Found(range) => range,
            other => panic!("expected Found, got {other:?}"),
        };
        assert_eq!(range.start as usize, ebml_len + 12);
    }

    #[test]
    fn tolerates_truncated_attachments_payload() {
        // Only the element header (ID + size) needs to be in the prefix; the
        // multi-MiB payload may not be downloaded yet.
        let file = file_with_attachments(2 * 1024 * 1024);
        let header_len = 8 + (2 + "matroska".len()) + 12 + 12;
        let cut = header_len + 64;
        let range = match detect_large_attachments(&file[..cut], file.len() as u64) {
            AttachmentsVerdict::Found(range) => range,
            other => panic!("expected Found, got {other:?}"),
        };
        assert!(range.end - range.start >= 1024 * 1024);
    }

    #[test]
    fn detects_the_real_k_on_attachments_layout() {
        // Rebuild the byte layout measured off `[Anime Time] K-On! - 01.mkv`'s
        // leading 64 KiB: EBML header (0..30), Segment header (30..42), then
        // Void/Info/Tracks/Chapters padding the `Attachments` header out to
        // exactly byte 15400, where a 74,998,452-byte element begins. Detection
        // only ever sees the first 64 KiB (never the 71 MiB of fonts).
        let ebml = elem(
            &[0x1A, 0x45, 0xDF, 0xA3],
            &str_elem(&[0x42, 0x82], "matroska"),
        );
        assert_eq!(ebml.len(), 30);

        // Everything between the Segment header and the Attachments is padding
        // that lands the `Attachments` header on exactly byte 15400. One `Void`
        // fills the gap, written with an 8-byte size VINT (9-byte header).
        let attach_start: u64 = 15400;
        let void_span = attach_start as usize - 42; // bytes 42..15400
        let void = elem(&[0xEC], &vec![0u8; void_span - 9]);
        assert_eq!(42 + void.len() as u64, attach_start);

        let mut segment_payload = void;
        let mut attachments = vec![0x19, 0x41, 0xA4, 0x69];
        attachments.extend_from_slice(&size_vint_u64(74_998_452));
        segment_payload.extend_from_slice(&attachments);
        let segment = elem_unknown_size(&[0x18, 0x53, 0x80, 0x67], &segment_payload);

        let mut prefix = ebml;
        prefix.extend_from_slice(&segment);
        assert!(prefix.len() < 64 * 1024);

        // The whole movie must be at least as long as the voided element. This
        // fixture's element uses an 8-byte size VINT, so it spans
        // `15400 .. 15400 + 12 + 74_998_452` (the real file uses a 4-byte VINT
        // and lands on 75013860; detection is VINT-length-agnostic either way).
        let file_len = (15400 + 12 + 74_998_452) as u64;
        let range = match detect_large_attachments(&prefix, file_len) {
            AttachmentsVerdict::Found(range) => range,
            other => panic!("expected Found, got {other:?}"),
        };
        assert_eq!(range.start, 15400);
        assert_eq!(range.end, file_len);
        assert_eq!(range.end - range.start, 74_998_464);

        let header = range.void_header();
        assert_eq!(header[0], 0xEC);
        assert_eq!(header[1], 0x01);
        assert_eq!(
            read_size(&header[1..], 0),
            Some((Some(range.void_payload_len()), 8))
        );
    }

    #[test]
    fn reads_eight_byte_known_sizes() {
        // A huge `Segment` (the whole movie) and a huge `Attachments` block are
        // both written as 8-byte VINTs; neither is "unknown size".
        let mut bytes = vec![0x01u8];
        bytes.extend_from_slice(&341_354_498_u64.to_be_bytes()[1..]);
        assert_eq!(read_size(&bytes, 0), Some((Some(341_354_498), 8)));

        let mut bytes = vec![0x01u8];
        bytes.extend_from_slice(&74_998_452_u64.to_be_bytes()[1..]);
        assert_eq!(read_size(&bytes, 0), Some((Some(74_998_452), 8)));

        // All data bits set (0x01 FF..F) really is "unknown".
        let unknown = [0x01u8, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF];
        assert_eq!(read_size(&unknown, 0), Some((None, 8)));
    }
}

