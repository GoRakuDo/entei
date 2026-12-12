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
///
/// `rename_all = "camelCase"` makes the serialized field `sampleRate`, which is
/// what `mpv-extract-client.ts` reads (`raw.sample_rate` was `undefined` before
/// — the IPC reply's `sampleRate` never matched the snake_case the client
/// expected, so the webview saw a null rate).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioPcm {
    pub sample_rate: u32,
    pub samples: Vec<f32>,
}

/// One bounded slice of decoded PCM, downsampled to 16 kHz mono f32.
///
/// `start_sec` is the chunk's first sample's offset on the media timeline, so a
/// consumer can place spans detected inside the chunk back onto the whole-file
/// timeline. `is_last` marks the final chunk of the stream.
#[derive(Debug, Clone)]
pub struct AudioChunk {
    pub samples: Vec<f32>,
    pub sample_rate: u32,
    pub start_sec: f64,
    pub is_last: bool,
}

/// Small metadata probe result for one audio track.
///
/// Returned by [`mpv_probe_audio_meta`] so the webview can read the decoded
/// shape (`sampleRate`, `channels`, `duration_sec`, resolved `track_id`)
/// without shipping the samples themselves. `rename_all = "camelCase"` keeps
/// the field names consistent with [`AudioPcm`] on the JS side.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioMeta {
    pub sample_rate: u32,
    pub channels: u16,
    pub duration_sec: f64,
    pub track_id: i64,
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
    // **Deterministic advancement.** The pcm AO drains the file in seconds, so
    // the demuxer head races ahead of any wall-clock sampler; relying on the
    // head to park on each cue (the previous approach, which only polled
    // `sub-start` / `sub-text` and waited on a *non-blocking* `wait_event(0.0)`)
    // let most cues render for zero iterations before the head moved on. That
    // both truncated the result (an episode with hundreds of cues yielded ~10)
    // and made the count depend on scheduler timing (measured 9 / 8 / 11 across
    // three runs of the same file).
    //
    // Fix: advance one subtitle event per iteration with `sub-step 1`, exactly
    // like the fallback walk, while keeping the pcm AO so the demuxer still
    // reads ahead fast. `sub-step` visits every event in order regardless of
    // how fast the head moves, so the count stops depending on wall-clock luck.
    //
    // De-dup against EVERY cue seen so far via a `HashSet` of keys: overlapping
    // ASS events re-render an identical (start, end, text) across several
    // steps, and two events that alternate on top make a consecutive-only
    // check re-record A→B→A. Distinct events that merely share a timestamp are
    // kept (their text differs).
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    // Guards a missed END_FILE: if `sub-step 1` errors past the final event and
    // the END_FILE event is slow to arrive, the property values freeze and the
    // walk would otherwise spin until the timeout. After this many consecutive
    // identical `sub-start` readings the cursor is stuck at the end — stop.
    // Same threshold the fallback walk uses, with ample margin over the widest
    // legitimate same-timestamp overlap cluster (~16 steps).
    let mut stall: u32 = 0;
    let mut last_start = String::new();
    let started = Instant::now();
    loop {
        if started.elapsed() >= Duration::from_secs(SUB_CUE_TIMEOUT_SECS) {
            break;
        }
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
        let mut ended = false;
        if !event.is_null() {
            let id = unsafe { (*(event as *const MpvEvent)).event_id };
            if id == MPV_EVENT_END_FILE || id == MPV_EVENT_IDLE || id == MPV_EVENT_SHUTDOWN {
                ended = true;
            }
        }
        // Track a frozen cursor (missed END_FILE). Reset the streak whenever the
        // cursor advances so legitimate same-timestamp clusters don't trip it.
        if start == last_start && !start.is_empty() {
            stall += 1;
        } else {
            stall = 0;
        }
        last_start = start.clone();
        if ended || stall >= STALL_EOF_STEPS {
            break;
        }
        // Advance to the next subtitle event. `sub-step` is the deterministic
        // cursor; combined with the pcm AO the walk still finishes in seconds.
        let _ = session.command(&["sub-step", "1"]);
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

/// The decoded WAV frame layout plus the location of the `data` chunk.
/// Produced by [`parse_wav_header`] so both the whole-buffer reader
/// ([`parse_wav_to_16k_mono`]) and the streaming reader
/// ([`stream_wav_frames`]) share one header parser.
struct WavInfo {
    channels: u16,
    sample_rate: u32,
    bits_per_sample: u16,
    is_float: bool,
    /// Byte offset of the first sample inside `bytes`.
    data_start: usize,
    /// Length of the `data` chunk in bytes (clamped to the buffer).
    data_len: usize,
}

/// Parse a RIFF/WAVE header. Returns the frame layout and the `data` chunk
/// bounds. Pure function so it is testable without libmpv.
fn parse_wav_header(bytes: &[u8]) -> Result<WavInfo, MpvError> {
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(MpvError::Invalid("not a RIFF/WAVE file".to_string()));
    }

    // Walk chunks after the 12-byte RIFF/WAVE header to find `fmt ` and `data`.
    let mut offset = 12;
    let mut audio_format: u16 = 0;
    let mut channels: u16 = 0;
    let mut sample_rate: u32 = 0;
    let mut bits_per_sample: u16 = 0;
    let mut data_start: Option<usize> = None;
    let mut data_len: usize = 0;
    while offset + 8 <= bytes.len() {
        let id = &bytes[offset..offset + 4];
        let size = u32::from_le_bytes([bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]]) as usize;
        match id {
            b"fmt " => {
                let body = &bytes[offset + 8..(offset + 8 + size).min(bytes.len())];
                if body.len() >= 16 {
                    audio_format = u16::from_le_bytes([body[0], body[1]]);
                    channels = u16::from_le_bytes([body[2], body[3]]);
                    sample_rate = u32::from_le_bytes([body[4], body[5], body[6], body[7]]);
                    bits_per_sample = u16::from_le_bytes([body[14], body[15]]);
                }
            }
            b"data" => {
                data_start = Some(offset + 8);
                data_len = size.min(bytes.len().saturating_sub(offset + 8));
                break; // we only need the header + data location
            }
            _ => {}
        }
        offset += 8 + size + (size & 1); // chunks are word-aligned
    }

    let data_start = data_start.ok_or_else(|| {
        MpvError::Invalid("WAV is missing fmt or data chunk".to_string())
    })?;
    if channels == 0 || sample_rate == 0 {
        return Err(MpvError::Invalid("WAV is missing fmt or data chunk".to_string()));
    }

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

    Ok(WavInfo {
        channels,
        sample_rate,
        bits_per_sample,
        is_float,
        data_start,
        data_len,
    })
}

/// Decode a WAV byte buffer and downsample to 16 kHz mono f32.
///
/// Supports the layouts `ao = pcm` produces (32-bit float or 16-bit PCM, any
/// channel count) plus plain `RIFF`/`WAVE` framing. Pure function so it is
/// testable without libmpv.
pub(crate) fn parse_wav_to_16k_mono(bytes: &[u8]) -> Result<AudioPcm, MpvError> {
    let wav = parse_wav_header(bytes)?;
    let bytes_per_frame = (wav.bits_per_sample / 8) as usize * wav.channels as usize;
    if bytes_per_frame == 0 {
        return Err(MpvError::Invalid("WAV data chunk is empty".to_string()));
    }
    let data = &bytes[wav.data_start..wav.data_start + wav.data_len];
    if data.len() < bytes_per_frame {
        return Err(MpvError::Invalid("WAV data chunk is empty".to_string()));
    }

    // De-interleave into mono f32 at the source rate.
    let frames = data.len() / bytes_per_frame;
    let mut mono: Vec<f32> = Vec::with_capacity(frames);
    let bps = (wav.bits_per_sample / 8) as usize;
    for frame in 0..frames {
        let frame_start = frame * bytes_per_frame;
        let mut acc = 0.0_f32;
        for ch in 0..wav.channels as usize {
            let s = frame_start + ch * bps;
            let sample = decode_pcm_sample(data, s, wav.is_float, bps, wav.bits_per_sample)?;
            acc += sample;
        }
        mono.push(acc / wav.channels as f32);
    }

    let downsampled = downsample_to_16k(&mono, wav.sample_rate);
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

/// Decode one PCM sample at byte offset `s` into f32 in roughly `[-1, 1]`.
fn decode_pcm_sample(
    data: &[u8],
    s: usize,
    is_float: bool,
    bps: usize,
    bits_per_sample: u16,
) -> Result<f32, MpvError> {
    if is_float {
        if s + 4 > data.len() {
            return Err(MpvError::Invalid("truncated float sample".to_string()));
        }
        let bits = u32::from_le_bytes([data[s], data[s + 1], data[s + 2], data[s + 3]]);
        return Ok(f32::from_bits(bits));
    }
    match bps {
        2 => {
            if s + 2 > data.len() {
                return Err(MpvError::Invalid("truncated 16-bit sample".to_string()));
            }
            Ok(i16::from_le_bytes([data[s], data[s + 1]]) as f32 / 32768.0)
        }
        3 => {
            if s + 3 > data.len() {
                return Err(MpvError::Invalid("truncated 24-bit sample".to_string()));
            }
            let bits = u32::from_le_bytes([data[s], data[s + 1], data[s + 2], 0]);
            let signed = bits as i32;
            Ok((signed as f32) / 8_388_608.0)
        }
        4 => {
            if s + 4 > data.len() {
                return Err(MpvError::Invalid("truncated 32-bit sample".to_string()));
            }
            let bits = u32::from_le_bytes([data[s], data[s + 1], data[s + 2], data[s + 3]]);
            Ok((bits as i32) as f32 / 2_147_483_648.0)
        }
        _ => Err(MpvError::Invalid(format!(
            "unsupported PCM bit depth {bits_per_sample}"
        ))),
    }
}

/// Decode the whole `data` chunk of a `WavInfo` into mono f32 at the source
/// rate. Used by the streaming reader (which already knows the frame layout).
fn decode_wav_data_mono(wav: &WavInfo, data: &[u8]) -> Result<Vec<f32>, MpvError> {
    let bytes_per_frame = (wav.bits_per_sample / 8) as usize * wav.channels as usize;
    if bytes_per_frame == 0 || data.len() < bytes_per_frame {
        return Err(MpvError::Invalid("WAV data chunk is empty".to_string()));
    }
    let frames = data.len() / bytes_per_frame;
    let mut mono: Vec<f32> = Vec::with_capacity(frames);
    let bps = (wav.bits_per_sample / 8) as usize;
    for frame in 0..frames {
        let frame_start = frame * bytes_per_frame;
        let mut acc = 0.0_f32;
        for ch in 0..wav.channels as usize {
            let s = frame_start + ch * bps;
            let sample = decode_pcm_sample(data, s, wav.is_float, bps, wav.bits_per_sample)?;
            acc += sample;
        }
        mono.push(acc / wav.channels as f32);
    }
    Ok(mono)
}

/// Read the `data` chunk of a WAV file in bounded frames, handing each chunk to
/// `on_chunk` without ever holding the whole signal in memory.
///
/// Each `on_chunk` receives raw mono f32 at the file's own sample rate, the
/// chunk's start time on the media timeline (seconds), and whether it is the
/// last chunk. Peak memory is O(`max_frames`), not O(duration). Pure I/O + the
/// shared decoder, so it is testable without libmpv.
fn stream_wav_frames(
    path: &std::path::Path,
    max_frames: usize,
    on_chunk: &mut dyn FnMut(AudioChunk) -> Result<(), String>,
) -> Result<(), MpvError> {
    use std::io::{Read, Seek, SeekFrom};

    // Read just the header first (the RIFF chunks before `data`). 4 KiB is
    // plenty for the `fmt ` chunk plus any LIST/INFO metadata mpv writes.
    let mut file = std::fs::File::open(path).map_err(|err| MpvError::Command {
        op: "extract audio".to_string(),
        detail: format!("could not open the pcm output: {err}"),
    })?;
    let mut head = [0u8; 4096];
    let header_len = {
        let mut filled = 0usize;
        while filled < head.len() {
            match file.read(&mut head[filled..]) {
                Ok(0) => break,
                Ok(n) => filled += n,
                Err(err) => {
                    return Err(MpvError::Command {
                        op: "extract audio".to_string(),
                        detail: format!("could not read the pcm header: {err}"),
                    })
                }
            }
        }
        filled
    };
    let wav = parse_wav_header(&head[..header_len])?;
    let bytes_per_frame = (wav.bits_per_sample / 8) as usize * wav.channels as usize;
    if bytes_per_frame == 0 {
        return Err(MpvError::Invalid("WAV data chunk is empty".to_string()));
    }

    // Seek straight to the first sample and stream the rest in frame-aligned
    // slices. A chunk is trimmed to frame boundaries so the decoder never sees
    // a partial frame.
    file.seek(SeekFrom::Start(wav.data_start as u64))
        .map_err(|err| MpvError::Command {
            op: "extract audio".to_string(),
            detail: format!("could not seek the pcm output: {err}"),
        })?;
    let bytes_per_chunk = max_frames * bytes_per_frame;
    let mut buf = vec![0u8; bytes_per_chunk];
    let mut consumed_frames: u64 = 0;
    let mut eof = false;
    while !eof {
        let mut filled = 0usize;
        while filled < bytes_per_chunk {
            match file.read(&mut buf[filled..]) {
                Ok(0) => {
                    eof = true;
                    break;
                }
                Ok(n) => filled += n,
                Err(err) => {
                    return Err(MpvError::Command {
                        op: "extract audio".to_string(),
                        detail: format!("could not read pcm data: {err}"),
                    })
                }
            }
        }
        let whole_frames = filled / bytes_per_frame;
        if whole_frames == 0 {
            break;
        }
        let slice = &buf[..whole_frames * bytes_per_frame];
        let mut samples = decode_wav_data_mono(&wav, slice)?;
        downsample_to_16k_in_place(&mut samples, wav.sample_rate);
        let start_sec = consumed_frames as f64 / wav.sample_rate as f64;
        // `eof` is only set by a short read (Ok(0)) inside this iteration, so
        // this chunk holds the final samples. A chunk that filled exactly (loop
        // condition ended, not a short read) leaves `eof = false`; the next
        // iteration reads 0 bytes, sends nothing, and breaks — so the last real
        // chunk is still correctly flagged.
        let is_last = eof;
        on_chunk(AudioChunk {
            samples,
            sample_rate: 16_000,
            start_sec,
            is_last,
        })
        .map_err(|err| MpvError::Command {
            op: "extract audio".to_string(),
            detail: format!("chunk consumer failed: {err}"),
        })?;
        consumed_frames += whole_frames as u64;
        // If the file ended mid-chunk we already sent the trailing whole frames;
        // the loop exits on `eof`.
    }
    Ok(())
}

/// Linear-decimate `samples` at `source_rate` down to 16 kHz mono, in place.
///
/// Streaming variant of [`downsample_to_16k`] that reuses the allocation. When
/// the source is already 16 kHz (the shape `extract_audio_pcm` now asks mpv
/// for) this is a no-op, so the common path does no resampling at all.
fn downsample_to_16k_in_place(samples: &mut Vec<f32>, source_rate: u32) {
    if source_rate == 16_000 || source_rate == 0 || samples.is_empty() {
        return;
    }
    let step = source_rate as f64 / 16_000.0;
    let out_len = (samples.len() as f64 / step) as usize;
    for i in 0..out_len {
        let src = (i as f64 * step) as usize;
        let idx = src.min(samples.len().saturating_sub(1));
        samples[i] = samples[idx];
    }
    samples.truncate(out_len);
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

/// Resolve which audio track to decode. `track_id = None` prefers Japanese.
fn resolve_audio_track(path: &str, track_id: Option<i64>) -> Result<i64, MpvError> {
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
    Ok(track_id.unwrap_or_else(|| {
        pick_preferred_track(&audio_tracks).unwrap_or(audio_tracks[0].id)
    }))
}

/// A uniquely-named temporary WAV path for the pcm AO to write into.
fn pcm_temp_path() -> Result<std::path::PathBuf, MpvError> {
    let path = std::env::temp_dir().join(format!(
        "entei-audio-extract-{}.wav",
        std::process::id()
    ));
    Ok(path)
}

/// Extract the primary audio track as 16 kHz mono f32.
pub(crate) fn extract_audio_pcm(path: &str, track_id: Option<i64>) -> Result<AudioPcm, MpvError> {
    let resolved = resolve_audio_track(path, track_id)?;

    // Arm `ao = pcm` and `ao-pcm-file` as BASE options. Per-file placement is
    // rejected by `loadfile` in this build (probed: `-4 invalid parameter`).
    let pcm_path = pcm_temp_path()?;
    let pcm_path_str = pcm_path
        .to_str()
        .ok_or_else(|| MpvError::Invalid("temporary audio path is not valid UTF-8".to_string()))?
        .to_string();

    let aid = resolved.to_string();
    // Ask mpv for the **final** shape directly: 16 kHz mono f32. With these
    // base options `ao = pcm` writes the already-downsampled mono signal, so the
    // WAV on disk is ~96 KB/s (91 MB for 1422 s) instead of the 48 kHz stereo
    // 384 KB/s (546 MB) the old configuration produced, and the Rust side no
    // longer resamples at all (see `parse_wav_to_16k_mono`).
    let session = ExtractionSession::create(&[
        ("vid", "no"),
        ("ao", "pcm"),
        ("ao-pcm-file", &pcm_path_str),
        ("aid", &aid),
        ("audio-samplerate", "16000"),
        ("audio-channels", "mono"),
        ("audio-format", "float"),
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

/// Default streamed-chunk length, in seconds. Each chunk is
/// `DEFAULT_CHUNK_SECS × 16000` samples ≈ 7.7 MB of f32 — small enough to keep
/// peak memory bounded, long enough for the VAD's frame/merge thresholds to
/// behave as they would on a whole-file pass.
pub const DEFAULT_CHUNK_SECS: f64 = 120.0;

/// Extract the primary audio track as 16 kHz mono f32 by **reading the WAV as
/// mpv writes it** (the "growing file" strategy).
///
/// `loadfile` runs **exactly once**: mpv is armed with `ao = pcm` and decodes
/// the whole track straight to a temp WAV, while a reader thread tails that
/// same WAV concurrently and pushes each frame-aligned slice to `on_chunk`.
/// Peak memory is one chunk. This is the fast path for large files: unlike
/// [`extract_audio_pcm_streaming`] (which waits for the decode to finish and
/// only then reads the WAV back — two full passes over the signal) the read
/// overlaps the decode, so the total wall clock approaches the single decode
/// cost.
///
/// Two correctness notes that the streaming reader can ignore but this one
/// cannot, because it reads a file that is still being written:
///
/// - **The RIFF header's `data` size is not trusted.** mpv may still be writing
///   when the reader starts, so the declared `data` chunk length can be zero or
///   stale. The reader bounds itself by the *actual file length* (`metadata()`),
///   minus the `data` start offset, instead.
/// - **A short read is not EOF.** The writer may simply be behind. A read that
///   returns fewer bytes than requested but more than zero is retried until the
///   writer catches up or mpv signals end-of-file; only a true `Ok(0)` at the
///   current known length ends the stream.
///
/// `chunk_frames` is the chunk length in 16 kHz samples (e.g. `2 * 16000`).
/// `track_id = None` prefers Japanese audio.
pub fn extract_audio_pcm_growing(
    path: &str,
    track_id: Option<i64>,
    chunk_frames: usize,
    on_chunk: &mut dyn FnMut(AudioChunk) -> Result<(), String>,
) -> Result<(), String> {
    use std::io::{Read, Seek, SeekFrom};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc::sync_channel;
    use std::sync::Arc;

    let resolved = resolve_audio_track(path, track_id).map_err(|err| err.message())?;
    let pcm_path = pcm_temp_path().map_err(|err| err.message())?;
    let pcm_path_str = pcm_path
        .to_str()
        .ok_or_else(|| "temporary audio path is not valid UTF-8".to_string())?
        .to_string();

    let aid = resolved.to_string();
    // One decode pass, straight to a 16 kHz mono f32 WAV (same final-shape
    // options as [`extract_audio_pcm`]). `loadfile` happens inside
    // `load_and_wait_ready` — exactly once, here.
    let session = ExtractionSession::create(&[
        ("vid", "no"),
        ("ao", "pcm"),
        ("ao-pcm-file", &pcm_path_str),
        ("aid", &aid),
        ("audio-samplerate", "16000"),
        ("audio-channels", "mono"),
        ("audio-format", "float"),
        ("idle", "no"),
        ("keep-open", "no"),
        ("pause", "no"),
    ])
    .map_err(|err| err.message())?;
    session.load_and_wait_ready(path).map_err(|err| err.message())?;

    // Reader: tail the growing WAV on a separate thread so reading overlaps the
    // decode. Chunks go through a bounded `data_tx`/`data_rx` to a forwarder
    // (below) that calls `on_chunk`, so a slow consumer applies back-pressure
    // without stalling the decode.
    let (data_tx, data_rx) = sync_channel::<Result<AudioChunk, String>>(4);
    let reader_path = pcm_path.clone();
    // Set by the decode driver once mpv has stopped writing (handle dropped, pcm
    // file flushed + closed). The reader polls it to tell "writer behind" from
    // "writer finished".
    let writer_done = Arc::new(AtomicBool::new(false));
    let reader_done = writer_done.clone();
    let reader = std::thread::spawn(move || {
        let push = |chunk: AudioChunk| data_tx.send(Ok(chunk)).is_ok();
        let fail = |msg: String| {
            let _ = data_tx.send(Err(msg));
        };

        // Wait for mpv to create the file.
        let mut file = loop {
            match std::fs::File::open(&reader_path) {
                Ok(f) => break f,
                Err(_) => {
                    if reader_done.load(Ordering::Relaxed) {
                        fail("pcm output was never created".to_string());
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
        };
        // Read the RIFF/fmt/data headers. The pcm AO writes them before any
        // samples, so once the file reaches `data_start` bytes they are stable.
        let head = loop {
            let len = file.metadata().map(|m| m.len()).unwrap_or(0) as usize;
            if len >= 44 {
                let mut head = vec![0u8; len.min(4096)];
                if file.read_exact(&mut head).is_ok() {
                    break head;
                }
            }
            if reader_done.load(Ordering::Relaxed) {
                fail("pcm output ended before a readable header".to_string());
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        let wav = match parse_wav_header(&head) {
            Ok(w) => w,
            Err(e) => {
                fail(e.message());
                return;
            }
        };
        let bytes_per_frame = (wav.bits_per_sample / 8) as usize * wav.channels as usize;
        if bytes_per_frame == 0 {
            fail("WAV data chunk is empty".to_string());
            return;
        }
        if file.seek(SeekFrom::Start(wav.data_start as u64)).is_err() {
            fail("could not seek the pcm output".to_string());
            return;
        }

        let bytes_per_chunk = chunk_frames * bytes_per_frame;
        let mut buf = vec![0u8; bytes_per_chunk];
        let mut consumed_frames: u64 = 0;
        loop {
            // Bound what we may read by the ACTUAL file length minus the data
            // start — never by the header's declared `data` size, which lags or
            // stays 0 while mpv is still writing.
            let file_len = file.metadata().map(|m| m.len() as usize).unwrap_or(0);
            let data_end = file_len.max(wav.data_start);
            let available = data_end - wav.data_start;
            let already = consumed_frames * bytes_per_frame as u64;
            let readable = if (available as u64) > already {
                (available as u64 - already) as usize
            } else {
                0
            };
            let want = readable.min(bytes_per_chunk);
            let mut filled = 0;
            while filled < want {
                match file.read(&mut buf[filled..want]) {
                    Ok(0) => break,
                    Ok(n) => filled += n,
                    Err(_) => break,
                }
            }
            let whole_frames = filled / bytes_per_frame;
            if whole_frames > 0 {
                let slice = &buf[..whole_frames * bytes_per_frame];
                let mut samples = match decode_wav_data_mono(&wav, slice) {
                    Ok(s) => s,
                    Err(e) => {
                        fail(e.message());
                        return;
                    }
                };
                downsample_to_16k_in_place(&mut samples, wav.sample_rate);
                let start_sec = consumed_frames as f64 / wav.sample_rate as f64;
                consumed_frames += whole_frames as u64;
                if !push(AudioChunk {
                    samples,
                    sample_rate: 16_000,
                    start_sec,
                    is_last: false,
                }) {
                    return; // consumer gone; stop reading
                }
                // Carry any trailing partial frame into the next round.
                let leftover = filled - whole_frames * bytes_per_frame;
                if leftover > 0 {
                    buf.copy_within(filled - leftover..filled, 0);
                    let _ = file.seek(SeekFrom::Current(-(leftover as i64)));
                }
                continue;
            }
            // No full frame this round: either the writer is behind (yield and
            // re-poll) or it has finished and we have consumed everything.
            if reader_done.load(Ordering::Relaxed) && readable == 0 {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    });

    // Decode driver (this thread): wait for mpv to finish writing the whole
    // track. NO `quit` here — mpv decodes to EOF on its own; we only observe the
    // terminal event.
    let started = Instant::now();
    loop {
        if started.elapsed() > Duration::from_secs(600) {
            break;
        }
        // Safety: live handle + bound symbol; only `event_id` is read.
        let event = unsafe { (session.wait_event)(session.handle, 1.0) };
        if !event.is_null() {
            let id = unsafe { (*(event as *const MpvEvent)).event_id };
            if id == MPV_EVENT_END_FILE || id == MPV_EVENT_IDLE || id == MPV_EVENT_SHUTDOWN {
                break;
            }
        }
    }
    // Dropping the handle runs `mpv_terminate_destroy`, which flushes and closes
    // the pcm file. Only after this is the writer truly done.
    drop(session);
    writer_done.store(true, Ordering::Relaxed);
    let _ = reader.join();

    // Forward everything the reader produced; surface a reader error.
    let mut result = Ok(());
    for msg in data_rx {
        match msg {
            Ok(chunk) => {
                if let Err(e) = on_chunk(chunk) {
                    result = Err(e);
                    break;
                }
            }
            Err(e) => {
                result = Err(e);
                break;
            }
        }
    }
    let _ = std::fs::remove_file(&pcm_path);
    result
}

/// Stream the primary audio track in bounded 16 kHz mono chunks using the
/// crate's default chunk length ([`DEFAULT_CHUNK_SECS`]).
///
/// Convenience wrapper over [`extract_audio_pcm_streaming`] for callers that
/// don't need to tune the chunk size — this is what the file-based subtitle
/// sync command uses. `track_id = None` prefers Japanese audio.
pub fn extract_audio_pcm_streaming_chunked(
    path: &str,
    track_id: Option<i64>,
    on_chunk: &mut dyn FnMut(AudioChunk) -> Result<(), String>,
) -> Result<(), String> {
    let max_frames = (DEFAULT_CHUNK_SECS * 16_000.0) as usize;
    extract_audio_pcm_streaming(path, track_id, max_frames, on_chunk)
}

/// Stream the primary audio track to `on_chunk` in bounded 16 kHz mono slices.
///
/// This is the memory-bounded counterpart to [`extract_audio_pcm`]: instead of
/// reading a whole WAV into a `Vec`, it runs **one** mpv decode pass to a temp
/// WAV on disk (mpv flushes it incrementally, so this process never holds the
/// full signal), then streams the WAV's `data` chunk back in ~[`max_frames`]
/// frame slices, calling `on_chunk` per slice. Peak memory is O(`max_frames`),
/// not O(duration).
///
/// Design note: of the two options considered — reloading the file per chunk
/// (`loadfile` + `start`/`length`, "Plan A") versus one decode pass streamed
/// back from disk ("Plan C") — Plan C was chosen. Plan A re-opens and re-seeks
/// the demuxer once per chunk (~12× for a 1422 s file at 120 s chunks), paying
/// repeated open/seek/probe cost; Plan C pays exactly one decode pass and then
/// sequential disk reads, which are cheap and perfectly cached. Both are
/// O(chunk) in memory; Plan C is strictly faster at equal memory.
///
/// `max_frames` is the chunk length in 16 kHz samples (e.g. `120 * 16000`).
/// `track_id = None` prefers Japanese audio.
pub fn extract_audio_pcm_streaming(
    path: &str,
    track_id: Option<i64>,
    max_frames: usize,
    on_chunk: &mut dyn FnMut(AudioChunk) -> Result<(), String>,
) -> Result<(), String> {
    let resolved = resolve_audio_track(path, track_id).map_err(|err| err.message())?;

    let pcm_path = pcm_temp_path().map_err(|err| err.message())?;
    let pcm_path_str = pcm_path
        .to_str()
        .ok_or_else(|| {
            "temporary audio path is not valid UTF-8".to_string()
        })?
        .to_string();

    let aid = resolved.to_string();
    // Same final-shape options as [`extract_audio_pcm`]: 16 kHz mono f32, so the
    // streamed chunks need no resampling and the WAV on disk is small.
    let session = ExtractionSession::create(&[
        ("vid", "no"),
        ("ao", "pcm"),
        ("ao-pcm-file", &pcm_path_str),
        ("aid", &aid),
        ("audio-samplerate", "16000"),
        ("audio-channels", "mono"),
        ("audio-format", "float"),
        ("idle", "no"),
        ("keep-open", "no"),
        ("pause", "no"),
    ])
    .map_err(|err| err.message())?;
    session.load_and_wait_ready(path).map_err(|err| err.message())?;

    let started = Instant::now();
    loop {
        if started.elapsed() > Duration::from_secs(600) {
            break;
        }
        // Safety: live handle + bound symbol; only `event_id` is read.
        let event = unsafe { (session.wait_event)(session.handle, 1.0) };
        if !event.is_null() {
            let id = unsafe { (*(event as *const MpvEvent)).event_id };
            if id == MPV_EVENT_END_FILE || id == MPV_EVENT_IDLE || id == MPV_EVENT_SHUTDOWN {
                break;
            }
        }
    }
    // Tear mpv down **before** reading the WAV back: `Drop` (here via an
    // explicit `drop`) runs `mpv_terminate_destroy`, which closes and flushes
    // the pcm AO's output file. Reading while the handle is still alive would
    // race mpv's buffered writes and see a truncated `data` chunk.
    drop(session);
    // mpv has finished writing; now stream the WAV back from disk.
    let result = stream_wav_frames(&pcm_path, max_frames, on_chunk).map_err(|err| err.message());
    let _ = std::fs::remove_file(&pcm_path);
    result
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

/// Probe the decoded audio shape of one track **without decoding it**.
///
/// Reads `audio-params/*` and `duration` off a paused, `ao = null` session.
/// Cheap (no pcm pass) and small (no samples cross the IPC boundary), so a
/// webview caller can confirm the sample rate before launching a full sync.
#[tauri::command]
pub async fn mpv_probe_audio_meta(
    path: String,
    track_id: Option<i64>,
) -> Result<AudioMeta, String> {
    tauri::async_runtime::spawn_blocking(move || {
        probe_audio_meta(&path, track_id).map_err(|err| err.message())
    })
    .await
    .map_err(|err| format!("probe task failed: {err}"))?
}

/// Blocking implementation of [`mpv_probe_audio_meta`].
fn probe_audio_meta(path: &str, track_id: Option<i64>) -> Result<AudioMeta, MpvError> {
    let resolved = resolve_audio_track(path, track_id)?;
    let aid = resolved.to_string();
    // No pcm output needed — `ao` stays `null`, so this opens + probes the file
    // and returns without ever writing a WAV.
    let session = ExtractionSession::create(&[("aid", &aid)])?;
    session.load_and_wait_ready(path)?;
    let sample_rate = session
        .get_property("audio-params/samplerate")
        .and_then(|s| s.trim().parse::<u32>().ok())
        .unwrap_or(0);
    let channels = session
        .get_property("audio-params/channel-count")
        .and_then(|s| s.trim().parse::<u16>().ok())
        .unwrap_or(0);
    let duration_sec = session
        .get_property("duration")
        .and_then(|s| s.trim().parse::<f64>().ok())
        .unwrap_or(0.0);
    if sample_rate == 0 {
        return Err(MpvError::Command {
            op: "probe audio".to_string(),
            detail: "could not read audio-params/samplerate".to_string(),
        });
    }
    Ok(AudioMeta {
        sample_rate,
        channels,
        duration_sec,
        track_id: resolved,
    })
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
