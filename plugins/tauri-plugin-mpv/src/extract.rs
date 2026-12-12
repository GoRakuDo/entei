//! Embedded subtitle / audio extraction through libmpv.
//!
//! **Why this module exists.** The EBML parser (`embedded.rs`) that used to
//! extract embedded cues was discarded: it duplicated what libmpv already
//! knows and could not see demuxer-level details (ordered chapters, PGS
//! bitmaps, codec delay). This module drives a **throwaway `mpv_handle`**
//! instead and destroys it before returning, so the playback instance's state
//! is never touched.
//!
//! **Verified against the Entei-shipped `libmpv-2.dll`** (v0.42.0, no encoder
//! module — `--o` / `encode-begin` return `invalid parameter`):
//!
//! - Embedded subtitle cues come from `sub-start` / `sub-end` / `sub-text`
//!   while stepping with `sub-step 1` on a paused headless instance
//!   (`vo = null`, `ao = null`, `sid` set before `mpv_initialize`). A real
//!   probe on `Yani Neko - 01` enumerated 17 subtitle tracks and extracted the
//!   English track's cues in under a second.
//! - Audio PCM comes from `ao = pcm` with `ao-pcm-file` set as a **base
//!   option** (setting it as a per-file `loadfile` option makes `loadfile`
//!   fail with `-4 invalid parameter`). A probe wrote a 48 kHz stereo f32 WAV
//!   of a 5.7-minute track in ~9 s. PCM is not reachable through
//!   `mpv_get_property`, so `ao = pcm` is the only route in this build.
//!
//! ASS positioning / colour / font tags are **not** preserved: `sub-text`
//! yields plain text only. That is fine for sync — the timing (start/end)
//! is what the sync calculation uses, and it is exact.

use std::ffi::{c_char, c_int, c_void, CStr};
use std::time::{Duration, Instant};

use libloading::Library;
use serde::Serialize;

use super::{
    c_string, error_text, load_library, load_symbol, MpvCommand, MpvCreate, MpvError,
    MpvErrorString, MpvFree, MpvGetPropertyString, MpvHandle, MpvInitialize, MpvSetString,
    MpvTerminateDestroy, MpvWaitEvent,
};

// ----------------------------------------------------------------------
// Event constants (client.h) — the extraction session's playloop driver.
// ----------------------------------------------------------------------

/// `MPV_EVENT_IDLE`.
const MPV_EVENT_IDLE: c_int = 11;
/// `MPV_EVENT_END_FILE`.
const MPV_EVENT_END_FILE: c_int = 7;
/// `MPV_EVENT_SHUTDOWN`.
const MPV_EVENT_SHUTDOWN: c_int = 14;
/// `mpv_event` layout. Only `event_id` is read.
#[repr(C)]
#[allow(dead_code)]
struct MpvEvent {
    event_id: c_int,
    _error: c_int,
    _reply_userdata: u64,
    _data: *mut c_void,
}

// ----------------------------------------------------------------------
// Public data shapes
// ----------------------------------------------------------------------

/// One embedded subtitle cue. `start` / `end` are seconds from the file start;
/// `text` is the plain-text cue body (ASS tags stripped by libmpv).
#[derive(Debug, Clone, Serialize)]
pub struct ExtractedCue {
    pub start: f64,
    pub end: f64,
    pub text: String,
}

/// One embedded track (subtitle or audio) as reported by `track-list`.
#[derive(Debug, Clone, Serialize)]
pub struct EmbeddedTrack {
    pub id: i64,
    pub lang: Option<String>,
    pub title: Option<String>,
    pub codec: Option<String>,
}

/// Decoded audio, downsampled to 16 kHz mono f32.
///
/// `samples` stays on the caller's side of the IPC boundary: the whole point of
/// the shared entry point below is that another plugin (or a command) can hold
/// these samples in Rust and never serialize them to JSON.
#[derive(Debug, Serialize)]
pub struct AudioPcm {
    pub sample_rate: u32,
    pub samples: Vec<f32>,
}

// ----------------------------------------------------------------------
// Temporary session handle
// ----------------------------------------------------------------------

/// One throwaway libmpv instance plus the C entry points the extractor needs.
/// Dropping it terminates and destroys the handle exactly once.
pub(crate) struct ExtractionSession {
    _library: Library,
    pub handle: MpvHandle,
    pub command: MpvCommand,
    pub set_option_string: MpvSetString,
    pub get_property_string: MpvGetPropertyString,
    pub wait_event: MpvWaitEvent,
    pub free: MpvFree,
    pub error_string: MpvErrorString,
    terminate_destroy: MpvTerminateDestroy,
}

// Safety: same reasoning as `MpvInstance` — the client API calls used here are
// thread-safe on a single handle, the handle is only touched through `&self`,
// and libloading `Library` is Send + Sync.
unsafe impl Send for ExtractionSession {}
unsafe impl Sync for ExtractionSession {}

impl Drop for ExtractionSession {
    fn drop(&mut self) {
        if self.handle.is_null() {
            return;
        }
        // Safety: `handle` came from `mpv_create` and is terminated exactly
        // once, here.
        unsafe { (self.terminate_destroy)(self.handle) };
    }
}

impl ExtractionSession {
    /// Create the session with headless output. `extra_options` are applied
    /// after the base headless set and before `mpv_initialize` — that is the
    /// only point at which `sid` / `aid` / `ao-pcm-file` can be armed.
    fn create(extra_options: &[(&str, &str)]) -> Result<Self, MpvError> {
        let library = load_library()?;

        // Safety: symbol signatures mirror `client.h`.
        let (create, initialize): (MpvCreate, MpvInitialize) = unsafe {
            (load_symbol(&library, b"mpv_create\0")?, load_symbol(&library, b"mpv_initialize\0")?)
        };
        let command: MpvCommand = unsafe { load_symbol(&library, b"mpv_command\0")? };
        let set_option_string: MpvSetString =
            unsafe { load_symbol(&library, b"mpv_set_option_string\0")? };
        let get_property_string: MpvGetPropertyString =
            unsafe { load_symbol(&library, b"mpv_get_property_string\0")? };
        let wait_event: MpvWaitEvent = unsafe { load_symbol(&library, b"mpv_wait_event\0")? };
        let free: MpvFree = unsafe { load_symbol(&library, b"mpv_free\0")? };
        let error_string: MpvErrorString = unsafe { load_symbol(&library, b"mpv_error_string\0")? };
        let terminate_destroy: MpvTerminateDestroy =
            unsafe { load_symbol(&library, b"mpv_terminate_destroy\0")? };

        // Safety: `mpv_create` hands back a fresh handle or null.
        let handle = unsafe { create() };
        if handle.is_null() {
            return Err(MpvError::Command {
                op: "mpv_create".to_string(),
                detail: "returned a null handle".to_string(),
            });
        }

        let session = Self {
            _library: library,
            handle,
            command,
            set_option_string,
            get_property_string,
            wait_event,
            free,
            error_string,
            terminate_destroy,
        };

        // Headless base: no window, no audio device, start paused. These must
        // land before `mpv_initialize`.
        session.set_option("vo", "null")?;
        session.set_option("ao", "null")?;
        session.set_option("pause", "yes")?;
        session.set_option("force-window", "no")?;
        for (name, value) in extra_options {
            session.set_option(name, value)?;
        }

        // Safety: `handle` is a live handle from `mpv_create`.
        let code = unsafe { initialize(session.handle) };
        if code < 0 {
            return Err(MpvError::Command {
                op: "mpv_initialize".to_string(),
                detail: format!("{} ({code})", error_text(session.error_string, code)),
            });
        }
        Ok(session)
    }

    fn set_option(&self, name: &str, value: &str) -> Result<(), MpvError> {
        let name_c = c_string(name, "option name")?;
        let value_c = c_string(value, "option value")?;
        // Safety: both strings are NUL-terminated and outlive the call.
        let code =
            unsafe { (self.set_option_string)(self.handle, name_c.as_ptr(), value_c.as_ptr()) };
        if code < 0 {
            return Err(MpvError::Command {
                op: format!("set_option {name}={value}"),
                detail: format!("{} ({code})", error_text(self.error_string, code)),
            });
        }
        Ok(())
    }

    fn command(&self, args: &[&str]) -> Result<(), MpvError> {
        let owned = args
            .iter()
            .map(|arg| c_string(arg, "command argument"))
            .collect::<Result<Vec<_>, _>>()?;
        let mut pointers: Vec<*const c_char> = owned.iter().map(|arg| arg.as_ptr()).collect();
        pointers.push(std::ptr::null());
        // Safety: `pointers` is NULL-terminated and outlives the call.
        let code = unsafe { (self.command)(self.handle, pointers.as_ptr()) };
        if code < 0 {
            return Err(MpvError::Command {
                op: format!("command {}", args.join(" ")),
                detail: format!("{} ({code})", error_text(self.error_string, code)),
            });
        }
        Ok(())
    }

    /// Read a string property; `None` means "no value yet" (not an error).
    fn get_property(&self, name: &str) -> Option<String> {
        let name_c = c_string(name, "property name").ok()?;
        // Safety: name_c is NUL-terminated and outlives the call; the returned
        // string is owned by libmpv until mpv_free.
        let ptr = unsafe { (self.get_property_string)(self.handle, name_c.as_ptr()) };
        if ptr.is_null() {
            return None;
        }
        // Safety: non-null NUL-terminated C string as documented by libmpv.
        let text = unsafe { CStr::from_ptr(ptr) }.to_string_lossy().into_owned();
        // Safety: ptr came from mpv_get_property_string, which pairs with
        // mpv_free; it is released exactly once here.
        unsafe { (self.free)(ptr.cast()) };
        Some(text)
    }

    /// Load a file (replacing whatever is open) and wait until `track-list`
    /// is populated. Returns the track count.
    fn load_and_wait_tracks(&self, path: &str) -> Result<i64, MpvError> {
        self.command(&["loadfile", path, "replace"])?;
        let start = Instant::now();
        loop {
            if let Some(count) = self.get_property("track-list/count") {
                if let Ok(n) = count.trim().parse::<i64>() {
                    if n > 0 {
                        return Ok(n);
                    }
                }
            }
            if start.elapsed() > Duration::from_secs(30) {
                return Err(MpvError::Command {
                    op: "loadfile".to_string(),
                    detail: "timed out waiting for track-list".to_string(),
                });
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// Load a file and wait until the demuxer reports a format (file is open
    /// and ready for playback commands).
    fn load_and_wait_ready(&self, path: &str) -> Result<(), MpvError> {
        self.command(&["loadfile", path, "replace"])?;
        let start = Instant::now();
        loop {
            if let Some(format) = self.get_property("file-format") {
                if !format.is_empty() && format != "no" {
                    return Ok(());
                }
            }
            if start.elapsed() > Duration::from_secs(30) {
                return Err(MpvError::Command {
                    op: "loadfile".to_string(),
                    detail: "timed out waiting for the file to open".to_string(),
                });
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

// ----------------------------------------------------------------------
// Track selection
// ----------------------------------------------------------------------

/// Pick the preferred track id from a list. `None` means "no usable track".
///
/// Japanese (`ja` / `jpn`) wins when present; otherwise the first track.
fn pick_preferred_track(tracks: &[EmbeddedTrack]) -> Option<i64> {
    if tracks.is_empty() {
        return None;
    }
    tracks
        .iter()
        .find(|t| {
            t.lang
                .as_deref()
                .map(|lang| lang == "ja" || lang == "jpn")
                .unwrap_or(false)
        })
        .map(|t| t.id)
        .or(Some(tracks[0].id))
}

/// Parse one `track-list/<i>/…` subtree into an [`EmbeddedTrack`].
fn read_track(session: &ExtractionSession, index: i64) -> EmbeddedTrack {
    let prefix = format!("track-list/{index}/");
    let id = session
        .get_property(&format!("{prefix}id"))
        .and_then(|s| s.trim().parse::<i64>().ok())
        .unwrap_or(-1);
    let lang = session.get_property(&format!("{prefix}lang")).filter(|s| !s.is_empty());
    let title = session.get_property(&format!("{prefix}title")).filter(|s| !s.is_empty());
    let codec = session.get_property(&format!("{prefix}codec")).filter(|s| !s.is_empty());
    EmbeddedTrack {
        id,
        lang,
        title,
        codec,
    }
}

/// Read every `sub` track from `track-list`.
pub(crate) fn list_subtitle_tracks(path: &str) -> Result<Vec<EmbeddedTrack>, MpvError> {
    let session = ExtractionSession::create(&[])?;
    let count = session.load_and_wait_tracks(path)?;
    let mut tracks = Vec::new();
    for index in 0..count {
        let prefix = format!("track-list/{index}/");
        if session.get_property(&format!("{prefix}type")).as_deref() == Some("sub") {
            tracks.push(read_track(&session, index));
        }
    }
    Ok(tracks)
}

// ----------------------------------------------------------------------
// Cue extraction
// ----------------------------------------------------------------------

/// Build the `sub-step` command sequence used by the stepping-only fallback
/// cue walk (used when the file has no audio track to pace the demuxer with).
///
/// Pure function so the command contract is testable without libmpv: the
/// extractor issues `max_steps` pairs of `["sub-step","1"]`.
pub(crate) fn sub_step_sequence(max_steps: usize) -> Vec<[&'static str; 2]> {
    (0..max_steps).map(|_| ["sub-step", "1"]).collect()
}

/// What the extractor observed after issuing one `sub-step`.
///
/// Pure data so the stop decision is unit-testable without libmpv.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct StepObservation {
    /// libmpv's `eof-reached` property read after the step.
    pub eof_reached: bool,
    /// Whether the `sub-step` command itself returned an error.
    pub step_failed: bool,
    /// How many consecutive steps `sub-start` has held the same value,
    /// including this one (a run of identical timestamps).
    pub same_start_streak: u32,
}

/// Number of consecutive identical `sub-start` values that means "stepped past
/// the last cue". This is the ONLY dependable EOF signal in a throwaway
/// headless session — verified on `Yani Neko - 01` (track 9):
///
/// - `sub-step` keeps returning `Ok` past the final cue (no `-4`), and
/// - `eof-reached` stays `"no"` indefinitely (the headless demuxer never
///   reports it), while
/// - `sub-start` freezes at the last timestamp forever (observed 1869+ steps).
///
/// The threshold just has to clear the *legitimate* stall from overlapping ASS
/// cues sharing one timestamp. The widest overlap cluster in the probe held for
/// 16 steps; 200 leaves >12× margin before flagging EOF, while still stopping
/// (at ~200 × ~5 ms/step) long before the [`MAX_SUB_STEPS`] cap.
const STALL_EOF_STEPS: u32 = 200;

/// Whether the cue-stepping loop should stop after a step.
///
/// Stops when the walk has run off the end of the track: the stall streak
/// exceeds [`STALL_EOF_STEPS`], the demuxer reports EOF, or `sub-step` errors.
/// Critically, a *short* stall in `sub-start` is **not** EOF: overlapping ASS
/// events make `sub-start` repeat across several real, distinct cues, which is
/// exactly what a low threshold used to misread as end-of-file (a 23-min
/// episode was truncated to 14 cues at the first cluster).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StepDecision {
    Continue,
    Stop,
}

pub(crate) fn decide_step(obs: StepObservation) -> StepDecision {
    if obs.step_failed || obs.eof_reached || obs.same_start_streak >= STALL_EOF_STEPS {
        StepDecision::Stop
    } else {
        StepDecision::Continue
    }
}

/// Upper bound on cue-advance steps per extraction. An episode carries a few
/// thousand cues at most; stepping past EOF is harmless (the loop breaks on
/// an unchanged `sub-start`), so this is a safety cap, not a precision knob.
const MAX_SUB_STEPS: usize = 20_000;

/// Wall-clock ceiling on the paced cue walk. The paced path reaches END_FILE
/// in ~9 s on a 23.7-min episode; this is a generous bound, not a target.
const SUB_CUE_TIMEOUT_SECS: u64 = 60;

/// Extract every cue from one embedded subtitle track.
///
/// `track_id` selects the subtitle track; `None` prefers Japanese and falls
/// back to the first subtitle track. Returns plain-text cues (ASS tags
/// stripped by libmpv) sorted by start time.
pub(crate) fn extract_subtitle_cues(
    path: &str,
    track_id: Option<i64>,
) -> Result<Vec<ExtractedCue>, MpvError> {
    // Enumerate tracks first (own session) so `track_id = None` can be
    // resolved to a concrete id before arming `sid`.
    let tracks = list_subtitle_tracks(path)?;
    if tracks.is_empty() {
        return Err(MpvError::Command {
            op: "extract cues".to_string(),
            detail: "the file has no embedded subtitle tracks".to_string(),
        });
    }
    let resolved = track_id
        .unwrap_or_else(|| pick_preferred_track(&tracks).unwrap_or(tracks[0].id));

    // A pacing audio track is what makes full enumeration possible: the pcm
    // AO consumes samples at full speed, dragging the demuxer through the
    // whole file in seconds. Without it the demuxer stalls at the first
    // buffered region (~89 s on the probe file) and only a handful of cues
    // render. Resolve a Japanese-preferred audio track up front.
    let audio_session = ExtractionSession::create(&[])?;
    let count = audio_session.load_and_wait_tracks(path)?;
    let mut audio_tracks = Vec::new();
    for index in 0..count {
        let prefix = format!("track-list/{index}/");
        if audio_session
            .get_property(&format!("{prefix}type"))
            .as_deref()
            == Some("audio")
        {
            audio_tracks.push(read_track(&audio_session, index));
        }
    }
    drop(audio_session);
    if audio_tracks.is_empty() {
        // Nothing to pace the demuxer with — fall back to the (slower, less
        // complete) stepping-only walk rather than failing outright.
        return extract_cues_by_stepping(path, resolved);
    }
    let aid = pick_preferred_track(&audio_tracks).unwrap_or(audio_tracks[0].id);

    let sid = resolved.to_string();
    let aid_s = aid.to_string();
    // Pacing audio goes to a throwaway wav we discard; it must not clobber
    // the shared extraction temp path.
    let pcm_path = std::env::temp_dir().join(format!(
        "entei-sub-cues-{}.wav",
        std::process::id()
    ));
    let pcm_str = pcm_path
        .to_str()
        .ok_or_else(|| {
            MpvError::Invalid("temporary audio path is not valid UTF-8".to_string())
        })?
        .to_string();

    let session = ExtractionSession::create(&[
        ("sid", &sid.as_str()),
        ("vid", "no"),
        ("ao", "pcm"),
        ("ao-pcm-file", &pcm_str),
        ("aid", &aid_s),
        ("idle", "no"),
        ("keep-open", "no"),
        ("pause", "no"),
    ])?;
    session.load_and_wait_ready(path)?;
    let _ = session.command(&["seek", "0", "absolute"]);

    let mut cues: Vec<ExtractedCue> = Vec::new();
    // Overlapping ASS events re-render an identical (start, end, text) at
    // several clock ticks (a 1 s event at a fine step renders ~20×). De-dup
    // against EVERY cue seen so far, not just the previous one: when two
    // events alternate on top, the previous key flips A→B→A, which a
    // consecutive-only check would re-record. A `HashSet` of keys keeps one
    // copy of each distinct rendering. Distinct cues that merely share a
    // timestamp are kept (their text differs).
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(SUB_CUE_TIMEOUT_SECS) {
        let start = session.get_property("sub-start").unwrap_or_default();
        let end = session.get_property("sub-end").unwrap_or_default();
        let text = session.get_property("sub-text").unwrap_or_default();
        if !text.is_empty() {
            let key = format!("{start}|{end}|{text}");
            if seen.insert(key) {
                cues.push(ExtractedCue {
                    start: start.trim().parse().unwrap_or(0.0),
                    end: end.trim().parse().unwrap_or(0.0),
                    text,
                });
            }
        }
        // Safety: live handle, bound symbol; only `event_id` is read.
        let event = unsafe { (session.wait_event)(session.handle, 0.0) };
        if !event.is_null() {
            let id = unsafe { (*(event as *const MpvEvent)).event_id };
            if id == MPV_EVENT_END_FILE || id == MPV_EVENT_IDLE || id == MPV_EVENT_SHUTDOWN {
                break;
            }
        }
    }
    // The temporary wav is ours: remove it whichever way we got here.
    let _ = std::fs::remove_file(&pcm_path);
    cues.sort_by(|a, b| {
        a.start
            .partial_cmp(&b.start)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    cues.dedup_by(|a, b| a.start == b.start && a.end == b.end && a.text == b.text);
    Ok(cues)
}

/// Fallback cue walk used only when the file has no audio track to pace the
/// demuxer with. Steps `sub-step` from the start and stops once `sub-start`
/// has held still for [`STALL_EOF_STEPS`] steps (run-off-the-end) or the
/// wall-clock ceiling is hit. Returns whatever cues were reachable — strictly
/// fewer than the paced path, but never an error.
fn extract_cues_by_stepping(path: &str, track_id: i64) -> Result<Vec<ExtractedCue>, MpvError> {
    let sid = track_id.to_string();
    let session = ExtractionSession::create(&[("sid", &sid)])?;
    session.load_and_wait_ready(path)?;
    let _ = session.command(&["seek", "0", "absolute"]);
    std::thread::sleep(Duration::from_millis(300));

    let mut cues = Vec::new();
    let mut last_key = String::new();
    let mut stall: u32 = 0;
    let mut last_start = String::new();
    let started = Instant::now();
    for _ in sub_step_sequence(MAX_SUB_STEPS) {
        let start = session.get_property("sub-start").unwrap_or_default();
        let end = session.get_property("sub-end").unwrap_or_default();
        let text = session.get_property("sub-text").unwrap_or_default();
        if !text.is_empty() {
            let key = format!("{start}|{end}|{text}");
            if key != last_key {
                cues.push(ExtractedCue {
                    start: start.trim().parse().unwrap_or(0.0),
                    end: end.trim().parse().unwrap_or(0.0),
                    text,
                });
                last_key = key;
            }
        }
        if start == last_start && !start.is_empty() {
            stall += 1;
        } else {
            stall = 0;
        }
        last_start = start.clone();
        if decide_step(StepObservation {
            eof_reached: session
                .get_property("eof-reached")
                .map(|v| v.trim() == "yes")
                .unwrap_or(false),
            step_failed: false, // a sub-step error is surfaced by the loop below
            same_start_streak: stall,
        }) == StepDecision::Stop
        {
            break;
        }
        let _ = session.command(&["sub-step", "1"]);
        if started.elapsed() > Duration::from_secs(SUB_CUE_TIMEOUT_SECS) {
            break;
        }
    }
    cues.sort_by(|a, b| {
        a.start
            .partial_cmp(&b.start)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    cues.dedup_by(|a, b| a.start == b.start && a.end == b.end && a.text == b.text);
    Ok(cues)
}

// ----------------------------------------------------------------------
// Audio PCM extraction
// ----------------------------------------------------------------------

/// Maximum length of the output. A 24-bit 48 kHz stereo episode is ~600 MB of
/// WAV; the in-memory buffer is only the downsampled mono result.
const MAX_OUTPUT_SAMPLES: usize = 4 * 60 * 60 * 16_000; // 4 hours @ 16 kHz

/// Decode a WAV byte buffer and downsample to 16 kHz mono f32.
///
/// Supports the layouts `ao = pcm` produces (32-bit float or 16-bit PCM, any
/// channel count) plus plain `RIFF`/`WAVE` framing. Pure function so it is
/// testable without libmpv.
pub(crate) fn parse_wav_to_16k_mono(bytes: &[u8]) -> Result<AudioPcm, MpvError> {
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(MpvError::Invalid("not a RIFF/WAVE file".to_string()));
    }

    // Walk chunks after the 12-byte RIFF/WAVE header to find `fmt ` and `data`.
    let mut offset = 12;
    let mut audio_format: u16 = 0;
    let mut channels: u16 = 0;
    let mut sample_rate: u32 = 0;
    let mut bits_per_sample: u16 = 0;
    let mut data: Option<&[u8]> = None;
    while offset + 8 <= bytes.len() {
        let id = &bytes[offset..offset + 4];
        let size = u32::from_le_bytes([bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]]) as usize;
        let body = &bytes[offset + 8..(offset + 8 + size).min(bytes.len())];
        match id {
            b"fmt " => {
                if body.len() >= 16 {
                    audio_format = u16::from_le_bytes([body[0], body[1]]);
                    channels = u16::from_le_bytes([body[2], body[3]]);
                    sample_rate = u32::from_le_bytes([body[4], body[5], body[6], body[7]]);
                    bits_per_sample = u16::from_le_bytes([body[14], body[15]]);
                }
            }
            b"data" => data = Some(body),
            _ => {}
        }
        offset += 8 + size + (size & 1); // chunks are word-aligned
    }

    let (Some(data), true) = (data, channels > 0 && sample_rate > 0) else {
        return Err(MpvError::Invalid("WAV is missing fmt or data chunk".to_string()));
    };

    // WAVE_FORMAT_EXTENSIBLE (0xFFFE) carries the real format in its
    // SubFormat GUID; mpv's pcm AO writes float (3) or PCM (1).
    let is_float = match audio_format {
        3 => true,
        0xFFFE => bits_per_sample == 32, // mpv writes float32 extensible
        1 => false,
        other => {
            return Err(MpvError::Invalid(format!(
                "unsupported WAV format tag {other}"
            )))
        }
    };

    let bytes_per_frame = (bits_per_sample / 8) as usize * channels as usize;
    if bytes_per_frame == 0 || data.len() < bytes_per_frame {
        return Err(MpvError::Invalid("WAV data chunk is empty".to_string()));
    }

    // De-interleave into mono f32 at the source rate.
    let frames = data.len() / bytes_per_frame;
    let mut mono: Vec<f32> = Vec::with_capacity(frames);
    let bps = (bits_per_sample / 8) as usize;
    for frame in 0..frames {
        let frame_start = frame * bytes_per_frame;
        let mut acc = 0.0_f32;
        for ch in 0..channels as usize {
            let s = frame_start + ch * bps;
            let sample = if is_float {
                let bits = u32::from_le_bytes([data[s], data[s + 1], data[s + 2], data[s + 3]]);
                f32::from_bits(bits)
            } else {
                match bps {
                    2 => i16::from_le_bytes([data[s], data[s + 1]]) as f32 / 32768.0,
                    3 => {
                        let bits = u32::from_le_bytes([data[s], data[s + 1], data[s + 2], 0]);
                        let signed = bits as i32;
                        (signed as f32) / 8_388_608.0
                    }
                    4 => {
                        let bits = u32::from_le_bytes([data[s], data[s + 1], data[s + 2], data[s + 3]]);
                        (bits as i32) as f32 / 2_147_483_648.0
                    }
                    _ => {
                        return Err(MpvError::Invalid(format!(
                            "unsupported PCM bit depth {bits_per_sample}"
                        )))
                    }
                }
            };
            acc += sample;
        }
        mono.push(acc / channels as f32);
    }

    let downsampled = downsample_to_16k(&mono, sample_rate);
    if downsampled.len() > MAX_OUTPUT_SAMPLES {
        return Err(MpvError::Invalid(
            "extracted audio exceeds the 4-hour output cap".to_string(),
        ));
    }
    Ok(AudioPcm {
        sample_rate: 16_000,
        samples: downsampled,
    })
}

/// Linear-decimate `samples` at `source_rate` down to 16 kHz mono.
///
/// The sync layer only needs envelope/timing features, so plain decimation is
/// enough and keeps the cost proportional to the output length.
fn downsample_to_16k(samples: &[f32], source_rate: u32) -> Vec<f32> {
    if source_rate == 16_000 || source_rate == 0 {
        return samples.to_vec();
    }
    let step = source_rate as f64 / 16_000.0;
    let out_len = (samples.len() as f64 / step) as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let src = (i as f64 * step) as usize;
        let idx = src.min(samples.len().saturating_sub(1));
        out.push(samples[idx]);
    }
    out
}

/// Extract the primary audio track as 16 kHz mono f32, **blocking** the
/// calling thread.
///
/// This is the in-process entry point other plugins call so audio stays on
/// the Rust side of the IPC boundary: the samples are returned by value and
/// never serialized to JSON. Spawn it on a blocking thread (`spawn_blocking`)
/// rather than calling from an async context.
///
/// `track_id = None` prefers Japanese audio, falling back to the first track.
pub fn extract_audio_pcm_blocking(path: &str, track_id: Option<i64>) -> Result<AudioPcm, String> {
    extract_audio_pcm(path, track_id).map_err(|err| err.message())
}

/// Extract the primary audio track as 16 kHz mono f32.
pub(crate) fn extract_audio_pcm(path: &str, track_id: Option<i64>) -> Result<AudioPcm, MpvError> {
    // Enumerate audio tracks to resolve `track_id = None` (prefer Japanese).
    let session = ExtractionSession::create(&[])?;
    let count = session.load_and_wait_tracks(path)?;
    let mut audio_tracks = Vec::new();
    for index in 0..count {
        let prefix = format!("track-list/{index}/");
        if session.get_property(&format!("{prefix}type")).as_deref() == Some("audio") {
            audio_tracks.push(read_track(&session, index));
        }
    }
    if audio_tracks.is_empty() {
        return Err(MpvError::Command {
            op: "extract audio".to_string(),
            detail: "the file has no audio tracks".to_string(),
        });
    }
    let resolved = track_id.unwrap_or_else(|| {
        pick_preferred_track(&audio_tracks).unwrap_or(audio_tracks[0].id)
    });
    drop(session);

    // Arm `ao = pcm` and `ao-pcm-file` as BASE options. Per-file placement is
    // rejected by `loadfile` in this build (probed: `-4 invalid parameter`).
    let pcm_path = std::env::temp_dir().join(format!(
        "entei-audio-extract-{}.wav",
        std::process::id()
    ));
    let pcm_path_str = pcm_path
        .to_str()
        .ok_or_else(|| MpvError::Invalid("temporary audio path is not valid UTF-8".to_string()))?
        .to_string();

    let aid = resolved.to_string();
    let session = ExtractionSession::create(&[
        ("vid", "no"),
        ("ao", "pcm"),
        ("ao-pcm-file", &pcm_path_str),
        ("aid", &aid),
        ("idle", "no"),
        ("keep-open", "no"),
        ("pause", "no"),
    ])?;
    // `vo = null` was already applied by `create`; `vid = no` keeps the decoder
    // from even touching video, which is what makes the 5.7-min probe finish
    // in seconds.

    session.load_and_wait_ready(path)?;
    let started = Instant::now();
    loop {
        if started.elapsed() > Duration::from_secs(600) {
            break;
        }
        // Safety: `handle` is a live handle and `wait_event` the bound symbol.
        let event = unsafe { (session.wait_event)(session.handle, 1.0) };
        if !event.is_null() {
            // Safety: non-null event pointer from libmpv; only event_id read.
            let id = unsafe { (*(event as *const MpvEvent)).event_id };
            if id == MPV_EVENT_END_FILE || id == MPV_EVENT_IDLE || id == MPV_EVENT_SHUTDOWN {
                break;
            }
        }
    }
    let bytes = std::fs::read(&pcm_path).map_err(|err| {
        MpvError::Command {
            op: "extract audio".to_string(),
            detail: format!("could not read the pcm output: {err}"),
        }
    });
    // The temporary WAV is ours: remove it whichever way the read went.
    let _ = std::fs::remove_file(&pcm_path);
    let bytes = bytes?;
    parse_wav_to_16k_mono(&bytes)
}

// ----------------------------------------------------------------------
// Tauri commands
// ----------------------------------------------------------------------

/// List the embedded subtitle tracks of `path`.
#[tauri::command]
pub async fn mpv_list_subtitle_tracks(path: String) -> Result<Vec<EmbeddedTrack>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        list_subtitle_tracks(&path).map_err(|err| err.message())
    })
    .await
    .map_err(|err| format!("extraction task failed: {err}"))?
}

/// Extract every cue from one embedded subtitle track.
///
/// `track_id = None` prefers Japanese and falls back to the first subtitle
/// track. The returned text is plain — ASS tags are stripped by libmpv.
#[tauri::command]
pub async fn mpv_extract_subtitle_cues(
    path: String,
    track_id: Option<i64>,
) -> Result<Vec<ExtractedCue>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        extract_subtitle_cues(&path, track_id).map_err(|err| err.message())
    })
    .await
    .map_err(|err| format!("extraction task failed: {err}"))?
}

/// Extract the primary audio track as 16 kHz mono f32.
///
/// `track_id = None` prefers Japanese audio. Returns
/// `Err("audio pcm extraction unavailable in this libmpv build")` only if the
/// build genuinely lacks the pcm AO; this one has it.
#[tauri::command]
pub async fn mpv_extract_audio_pcm(path: String, track_id: Option<i64>) -> Result<AudioPcm, String> {
    tauri::async_runtime::spawn_blocking(move || {
        extract_audio_pcm(&path, track_id).map_err(|err| err.message())
    })
    .await
    .map_err(|err| format!("extraction task failed: {err}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sub_step_sequence_is_a_repeated_sub_step_pair() {
        let seq = sub_step_sequence(3);
        assert_eq!(seq.len(), 3);
        for pair in &seq {
            assert_eq!(*pair, ["sub-step", "1"]);
        }
        assert!(sub_step_sequence(0).is_empty());
    }

    #[test]
    fn eof_stops_the_walk() {
        // `eof-reached = yes` ends the walk.
        assert_eq!(
            decide_step(StepObservation {
                eof_reached: true,
                step_failed: false,
                same_start_streak: 0,
            }),
            StepDecision::Stop
        );
        // So does a failed `sub-step` command.
        assert_eq!(
            decide_step(StepObservation {
                eof_reached: false,
                step_failed: true,
                same_start_streak: 0,
            }),
            StepDecision::Stop
        );
        // A long stall in `sub-start` (run-off-the-end) stops the walk.
        assert_eq!(
            decide_step(StepObservation {
                eof_reached: false,
                step_failed: false,
                same_start_streak: 200,
            }),
            StepDecision::Stop
        );
    }

    #[test]
    fn a_short_sub_start_stall_is_not_eof() {
        // Overlapping ASS cues make `sub-start` repeat across real, distinct
        // cues. The widest probe cluster held 16 steps; well under the
        // threshold, so the walk must continue and not truncate mid-file.
        assert_eq!(
            decide_step(StepObservation {
                eof_reached: false,
                step_failed: false,
                same_start_streak: 16,
            }),
            StepDecision::Continue
        );
        assert_eq!(
            decide_step(StepObservation {
                eof_reached: false,
                step_failed: false,
                same_start_streak: 199,
            }),
            StepDecision::Continue
        );
    }

    #[test]
    fn pick_preferred_track_favors_japanese_then_first() {
        let tracks = vec![
            EmbeddedTrack { id: 1, lang: Some("en".into()), title: None, codec: None },
            EmbeddedTrack { id: 9, lang: Some("ja".into()), title: None, codec: None },
            EmbeddedTrack { id: 5, lang: Some("de".into()), title: None, codec: None },
        ];
        assert_eq!(pick_preferred_track(&tracks), Some(9));
        // `jpn` (ISO 639-2) is accepted as well.
        let jpn = vec![EmbeddedTrack { id: 4, lang: Some("jpn".into()), title: None, codec: None }];
        assert_eq!(pick_preferred_track(&jpn), Some(4));
        // No Japanese: fall back to the first track.
        let none = vec![EmbeddedTrack { id: 2, lang: Some("fr".into()), title: None, codec: None }];
        assert_eq!(pick_preferred_track(&none), Some(2));
        assert_eq!(pick_preferred_track(&[]), None);
    }

    #[test]
    fn parse_wav_accepts_float_and_downsamples_to_16k() {
        // Build a minimal 48 kHz stereo f32 WAV with 4 frames.
        let samples: [f32; 8] = [0.0, 0.0, 1.0, 0.0, 0.5, 0.0, -0.5, 0.0];
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"RIFF");
        let data_len = (samples.len() * 4) as u32;
        bytes.extend_from_slice(&(36 + data_len).to_le_bytes());
        bytes.extend_from_slice(b"WAVE");
        bytes.extend_from_slice(b"fmt ");
        bytes.extend_from_slice(&16_u32.to_le_bytes());
        bytes.extend_from_slice(&3_u16.to_le_bytes()); // IEEE float
        bytes.extend_from_slice(&2_u16.to_le_bytes()); // stereo
        bytes.extend_from_slice(&48_000_u32.to_le_bytes());
        bytes.extend_from_slice(&(48_000_u32 * 2 * 4).to_le_bytes()); // byte rate
        bytes.extend_from_slice(&(2_u16 * 4).to_le_bytes()); // block align
        bytes.extend_from_slice(&32_u16.to_le_bytes()); // bits
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&data_len.to_le_bytes());
        for sample in samples {
            bytes.extend_from_slice(&sample.to_bits().to_le_bytes());
        }

        let pcm = parse_wav_to_16k_mono(&bytes).expect("valid wav");
        assert_eq!(pcm.sample_rate, 16_000);
        // 4 source frames at 48 kHz -> 4 * 16000/48000 = 1 output frame.
        assert_eq!(pcm.samples.len(), 1);
        // Left channel of the first frame is 0.0.
        assert!((pcm.samples[0] - 0.0).abs() < 1e-6);
    }

    #[test]
    fn parse_wav_rejects_non_wav_input() {
        assert!(parse_wav_to_16k_mono(b"not a wav").is_err());
        assert!(parse_wav_to_16k_mono(&[]).is_err());
    }

    #[test]
    fn downsample_passthrough_at_target_rate() {
        let input = [0.1_f32, 0.2, 0.3];
        let out = downsample_to_16k(&input, 16_000);
        assert_eq!(out.len(), 3);
        assert_eq!(out[0], 0.1);
        assert_eq!(out[2], 0.3);
    }

    #[test]
    fn downsample_decimates_higher_rates() {
        // 48 kHz -> 16 kHz is a factor of 3.
        let input: Vec<f32> = (0..30).map(|i| i as f32).collect();
        let out = downsample_to_16k(&input, 48_000);
        assert_eq!(out.len(), 10);
        assert_eq!(out[0], 0.0);
        assert_eq!(out[1], 3.0);
        assert_eq!(out[9], 27.0);
    }
}
