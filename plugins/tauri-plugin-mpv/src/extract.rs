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
//!   while stepping with `sub-step 1` on a **paused** headless instance
//!   (`vo = null`, `ao = null`, `sid` set before `mpv_initialize`), after the
//!   demuxer has read the whole file into its cache. A real probe on
//!   `Yani Neko - 01` (17 subtitle tracks, 380-event Japanese track) returned
//!   371 cues — every distinct start timestamp — in ~1.5 s, three runs byte
//!   identical. Freezing the playhead and waiting for the read-ahead are both
//!   required; see [`walk_cues_paused`] and [`wait_for_demux_cache`].
//! - Audio PCM comes from `ao = pcm` with `ao-pcm-file` set as a **base
//!   option** (setting it as a per-file `loadfile` option makes `loadfile`
//!   fail with `-4 invalid parameter`). The **first** probe wrote a 48 kHz
//!   stereo f32 WAV of a 5.7-minute track in ~9 s; every caller now also arms
//!   `audio-samplerate = 16000`, `audio-channels = mono` and
//!   `audio-format = float`, and the decoders re-downsample defensively, so the
//!   **shipped** output is 16 kHz mono f32 (see [`AudioChunk`]). PCM is not
//!   reachable through `mpv_get_property`, so `ao = pcm` is the only route in
//!   this build.
//!
//! ASS positioning / colour / font tags are **not** preserved: `sub-text`
//! yields plain text only. That is fine for sync — the timing (start/end)
//! is what the sync calculation uses, and it is exact.
//!
//! Cue count can be lower than the track's event count: two ASS events that
//! share one start timestamp are rendered by libass as a **single** cue whose
//! text joins both lines (`\N`), so a 380-event track yields 371 cues — one
//! per distinct timestamp, which is every timing the track contains.

use std::ffi::{c_char, c_int, c_void, CStr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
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

// The values below are **fixed by `include/mpv/client.h`** and are asserted in
// `event_and_reason_ids_match_client_h`: a wrong value here silently changes
// what the loops consider "the file ended". `MPV_EVENT_SHUTDOWN` was 14 for a
// while, which is the deprecated `MPV_EVENT_TICK` — the decode loop then never
// saw the real shutdown (it spun to the 10-minute timeout instead) and the cue
// walk treated every tick as a shutdown.

/// `MPV_EVENT_NONE` = 0 (client.h): `mpv_wait_event` returned no event (its
/// timeout elapsed). The cue walk uses it as the "nothing this iteration" id so
/// the pure verdict helper has a single shape.
const MPV_EVENT_NONE: c_int = 0;
/// `MPV_EVENT_SHUTDOWN` = 1 (client.h). **Not** 14 — that is the deprecated
/// `MPV_EVENT_TICK`.
const MPV_EVENT_SHUTDOWN: c_int = 1;
/// `MPV_EVENT_END_FILE` = 7 (client.h).
const MPV_EVENT_END_FILE: c_int = 7;
/// `MPV_EVENT_IDLE` = 11 (client.h): "playback was idle", i.e. no file is
/// playing. client.h does not guarantee it is sent at start-up, and it also
/// fires whenever a file is unloaded — so it proves **nothing** about the end
/// of a file.
const MPV_EVENT_IDLE: c_int = 11;

/// `mpv_end_file_reason::MPV_END_FILE_REASON_EOF` = 0 — "end of file was
/// reached". The **only** reason that proves the decoder consumed the file.
const MPV_END_FILE_REASON_EOF: c_int = 0;
/// `MPV_END_FILE_REASON_STOP` = 2 — "playback was stopped by an external
/// action" (`stop` / new `loadfile`); the file did not reach its end.
const MPV_END_FILE_REASON_STOP: c_int = 2;
/// `MPV_END_FILE_REASON_QUIT` = 3 — "stopped by the quit command or player
/// shutdown"; a partial decode.
const MPV_END_FILE_REASON_QUIT: c_int = 3;
/// `mpv_end_file_reason::MPV_END_FILE_REASON_ERROR` (client.h) = 4.
const MPV_END_FILE_REASON_ERROR: c_int = 4;
/// `MPV_END_FILE_REASON_REDIRECT` = 5 — playlist redirect; the file that was
/// redirected away from is not decoded to its end here.
const MPV_END_FILE_REASON_REDIRECT: c_int = 5;

/// `mpv_event` layout (client.h). Only `event_id` and `data` are read.
///
/// `error` is never consulted: every call this module makes is a **synchronous**
/// API call (`mpv_command`, `mpv_get_property_string`, …), so no reply event
/// carries a result here. For an END_FILE event the failure detail lives in the
/// `mpv_event_end_file` payload — see [`MpvEventEndFile::reason`] and
/// [`MpvEventEndFile::error`].
#[repr(C)]
#[allow(dead_code)]
struct MpvEvent {
    event_id: c_int,
    /// Event-specific error code; unused, see the type-level note above.
    error: c_int,
    _reply_userdata: u64,
    /// `mpv_event_end_file *` for [`MPV_EVENT_END_FILE`], else opaque.
    data: *mut c_void,
}

/// `mpv_event_end_file` layout (client.h).
///
/// Only `reason == MPV_END_FILE_REASON_EOF` with a non-negative `error` proves
/// the demuxer read the whole file. Every other reason (STOP / QUIT / ERROR /
/// REDIRECT / unknown) or a negative `error` aborted it — the pcm output is then
/// a **partial** decode that looks perfectly valid on disk.
#[repr(C)]
#[allow(dead_code)]
struct MpvEventEndFile {
    reason: c_int,
    error: c_int,
    playlist_entry_id: i64,
    playlist_insert_id: i64,
    playlist_insert_num_entries: c_int,
}

/// Wall-clock ceiling on one pcm decode pass. A 4-hour film decodes far
/// faster than this; it only bounds a pathological (or hung) decode.
const DECODE_TIMEOUT_SECS: u64 = 600;

/// How one pcm decode pass ended.
///
/// Only [`DecodeExit::EndFile`] proves the WAV on disk holds the whole decode.
/// A timeout, a shutdown, an idle transition or a non-`EOF` end-of-file reason
/// leaves a **partial** file whose `data` chunk looks perfectly valid, so
/// reading it would report a truncated signal as a successful extraction — the
/// caller must fail instead.
#[derive(Debug, Clone, PartialEq, Eq)]
enum DecodeExit {
    /// `MPV_EVENT_END_FILE` with `reason == MPV_END_FILE_REASON_EOF` and a
    /// non-negative `error`: mpv decoded the file to its end.
    EndFile,
    /// [`DECODE_TIMEOUT_SECS`] elapsed: the WAV is a partial decode.
    Timeout,
    /// `MPV_EVENT_SHUTDOWN` (id 1): the session died before the file ended.
    Shutdown,
    /// `MPV_EVENT_IDLE` (id 11): mpv went idle, i.e. **no file is playing**.
    /// client.h does not guarantee IDLE even arrives, and it also fires when a
    /// file is unloaded for any other reason, so it cannot prove completion —
    /// the pcm output may be a partial decode.
    Idle,
    /// `MPV_EVENT_END_FILE` with any reason other than `EOF` (STOP / QUIT /
    /// ERROR / REDIRECT / unknown) or with a negative `error`: the decode
    /// stopped before the end of the file. `code` is the mpv error code and
    /// `detail` names the end-file reason (plus `mpv_error_string` text when a
    /// code is present).
    Failed { code: c_int, detail: String },
}

impl DecodeExit {
    /// Whether the decode reached the end of the file.
    fn is_complete(&self) -> bool {
        matches!(self, DecodeExit::EndFile)
    }

    /// The failure message for an incomplete decode.
    ///
    /// Only called when [`DecodeExit::is_complete`] is false; the `EndFile`
    /// arm exists to keep the match total and is never the error text.
    fn error(&self) -> String {
        match self {
            DecodeExit::EndFile => "pcm decode completed".to_string(),
            DecodeExit::Timeout => format!(
                "pcm decode did not complete: it timed out after {DECODE_TIMEOUT_SECS} s, \
                 so the pcm output holds only a partial decode"
            ),
            DecodeExit::Shutdown =>
                "pcm decode did not complete: the mpv session shut down before end-of-file".to_string(),
            DecodeExit::Idle =>
                "pcm decode did not complete: mpv went idle without reporting end-of-file, \
                 so the pcm output holds only a partial decode"
                    .to_string(),
            DecodeExit::Failed { code, detail } => format!(
                "pcm decode did not complete: {detail} (mpv error {code}), so the pcm \
                 output holds only a partial decode"
            ),
        }
    }
}

/// The end-file reason as the name client.h gives it (`EOF`, `STOP`, `QUIT`,
/// `ERROR`, `REDIRECT`) or `UNKNOWN(n)` for a value this build does not know.
///
/// client.h says an unknown reason "should be treated as unknown", never as a
/// successful end of file.
fn end_file_reason_name(reason: c_int) -> String {
    match reason {
        MPV_END_FILE_REASON_EOF => "EOF".to_string(),
        MPV_END_FILE_REASON_STOP => "STOP".to_string(),
        MPV_END_FILE_REASON_QUIT => "QUIT".to_string(),
        MPV_END_FILE_REASON_ERROR => "ERROR".to_string(),
        MPV_END_FILE_REASON_REDIRECT => "REDIRECT".to_string(),
        other => format!("UNKNOWN({other})"),
    }
}

/// Classify one `mpv_event_end_file` payload.
///
/// Pure so the contract is unit-testable without libmpv. **Only
/// `reason == MPV_END_FILE_REASON_EOF` with a non-negative `error` is
/// [`DecodeExit::EndFile`].** `STOP` / `QUIT` / `REDIRECT` / `ERROR` / an
/// unknown reason all leave a **partial** pcm file, so they are
/// [`DecodeExit::Failed`] — which [`require_complete_decode`] turns into an
/// error. Treating them as success reported a WAV cut short by a quit/shutdown
/// as a complete extraction.
fn classify_end_file(
    reason: c_int,
    error: c_int,
    error_string: MpvErrorString,
) -> DecodeExit {
    if reason == MPV_END_FILE_REASON_EOF && error >= 0 {
        return DecodeExit::EndFile;
    }
    let mut detail = format!("end-of-file reason {}", end_file_reason_name(reason));
    if error < 0 {
        // Only for a real code: `mpv_error_string(0)` is "success" and would
        // read as if nothing went wrong.
        detail.push_str(&format!(" with mpv error: {}", error_text(error_string, error)));
    } else {
        detail.push_str(&format!(" (non-negative error code {error})"));
    }
    DecodeExit::Failed {
        code: error,
        detail,
    }
}

/// What one playloop event means to the extraction loops.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WatchedEvent {
    /// `MPV_EVENT_END_FILE` (7): the file ended; the payload decides success.
    EndFile,
    /// `MPV_EVENT_SHUTDOWN` (1): the handle is gone.
    Shutdown,
    /// `MPV_EVENT_IDLE` (11): no file is playing. Not a completion proof.
    Idle,
    /// Every other event — including the deprecated `MPV_EVENT_TICK` (14).
    Ignored,
}

/// Map a raw `mpv_event_id` to what the extraction loops do with it.
///
/// Pure and the single source of truth for both loops, so a wrong constant
/// cannot make one loop disagree with the other.
fn classify_event(event_id: c_int) -> WatchedEvent {
    match event_id {
        MPV_EVENT_END_FILE => WatchedEvent::EndFile,
        MPV_EVENT_SHUTDOWN => WatchedEvent::Shutdown,
        MPV_EVENT_IDLE => WatchedEvent::Idle,
        _ => WatchedEvent::Ignored,
    }
}

/// The [`DecodeExit`] a watched event produces, or `None` when the decode loop
/// must keep waiting.
///
/// `end_file` is `Some((reason, error))` for an END_FILE that carried a payload
/// and `None` for a payload-less END_FILE. Pure, so the id → outcome table (in
/// particular `MPV_EVENT_SHUTDOWN == 1` ending the loop and `MPV_EVENT_TICK ==
/// 14` doing nothing at all) is unit-tested without libmpv.
fn decode_exit_for_event(
    event_id: c_int,
    end_file: Option<(c_int, c_int)>,
    error_string: MpvErrorString,
) -> Option<DecodeExit> {
    match classify_event(event_id) {
        WatchedEvent::EndFile => Some(match end_file {
            Some((reason, error)) => classify_end_file(reason, error, error_string),
            None => DecodeExit::Failed {
                code: 0,
                detail: "the END_FILE event carried no payload".to_string(),
            },
        }),
        WatchedEvent::Shutdown => Some(DecodeExit::Shutdown),
        WatchedEvent::Idle => Some(DecodeExit::Idle),
        WatchedEvent::Ignored => None,
    }
}

/// Drive the session's playloop until the decode ends, the budget runs out or
/// mpv shuts down. `wait_event` blocks (up to 1 s per call), so this doubles as
/// the sleep between polls and keeps the CPU idle while mpv decodes.
fn wait_decode_end(session: &ExtractionSession) -> DecodeExit {
    let started = Instant::now();
    loop {
        if started.elapsed() > Duration::from_secs(DECODE_TIMEOUT_SECS) {
            return DecodeExit::Timeout;
        }
        // Safety: live handle + bound symbol; only `event_id` / `data` are read.
        let event = unsafe { (session.wait_event)(session.handle, 1.0) };
        if event.is_null() {
            continue;
        }
        // Safety: non-null event pointer from libmpv; only `event_id` / `data`
        // are read.
        let event = unsafe { &*(event as *const MpvEvent) };
        // END_FILE is the only event whose verdict lives in its payload; every
        // other watched event is decided by its id alone.
        let payload = if event.event_id == MPV_EVENT_END_FILE && !event.data.is_null() {
            // Safety: for END_FILE libmpv points `data` at an
            // `mpv_event_end_file` that lives until the next wait_event.
            let end = unsafe { &*(event.data as *const MpvEventEndFile) };
            Some((end.reason, end.error))
        } else {
            None
        };
        if let Some(exit) = decode_exit_for_event(event.event_id, payload, session.error_string) {
            return exit;
        }
    }
}

/// Turn an incomplete decode into the error the caller must see.
fn require_complete_decode(exit: DecodeExit) -> Result<(), MpvError> {
    if exit.is_complete() {
        return Ok(());
    }
    Err(MpvError::Command {
        op: "extract audio".to_string(),
        detail: exit.error(),
    })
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

/// What the extractor observed after issuing one `sub-step`.
///
/// Pure data so the stop decision is unit-testable without libmpv.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct StepObservation {
    /// libmpv's `eof-reached` property read after the step.
    pub eof_reached: bool,
    /// How many consecutive steps `sub-start` has held the same value,
    /// including this one (a run of identical timestamps).
    pub same_start_streak: u32,
    /// Whether the subtitle cursor has EVER advanced past `"0"`. While it has
    /// not, `sub-start` sitting at `"0"` (or empty) is just the cursor not
    /// being on a cue yet — NOT a stall — so the streak must not be evaluated
    /// (probed: a walk that counted pre-advance `"0"` reads hit the 200-step
    /// cap at ~1149 ms with only 3 cues of a 380-event track).
    pub advanced: bool,
    /// True when `time-pos` has reached `duration` (±0.5 s) **and**
    /// `sub-start` is frozen at the same non-empty value as the previous
    /// read. Independent run-off-the-end confirmation for sessions that never
    /// fire END_FILE and never report `eof-reached`.
    pub at_end_frozen: bool,
}

/// Number of consecutive identical `sub-start` values that means "stepped past
/// the last cue".
///
/// The threshold just has to clear the *legitimate* stall from overlapping ASS
/// cues sharing one timestamp. The widest overlap cluster in the probe held for
/// 16 steps; 200 leaves >12× margin before flagging the end, while still
/// stopping quickly once the cursor is parked on the final event.
const STALL_EOF_STEPS: u32 = 200;

/// Why the cue-stepping loop stopped.
///
/// The three reasons are **separate types, not a boolean**, because only
/// [`TrackEnd::EofReached`] *proves* the walk reached the end of the track. The
/// other two are heuristics that exist only because a **paused** mpv walk never
/// raises `eof-reached` (probed: the playhead stays at 0, the cursor freezes on
/// the last cue, and the property stays `no` until the session is destroyed).
/// The caller maps them to different [`WalkExit`] variants so the difference
/// survives into the exit value and the log line instead of being flattened
/// into [`WalkExit::EndOfTrack`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TrackEnd {
    /// libmpv reported `eof-reached = yes`: the demuxer really did read to the
    /// end of the file. The only *proof* of a completed walk.
    EofReached,
    /// `sub-start` held the same value for [`STALL_EOF_STEPS`] consecutive
    /// steps after the cursor had advanced: the cursor is parked on the final
    /// event, so no further cue will ever be shown.
    Stalled,
    /// `time-pos` reached `duration` (±0.5 s) **and** `sub-start` is frozen:
    /// an independent run-off-the-end confirmation for sessions that neither
    /// fire END_FILE nor report `eof-reached`.
    AtEndFrozen,
}

impl TrackEnd {
    /// Whether this stop is proof rather than a heuristic estimate.
    pub(crate) fn is_eof_reached(self) -> bool {
        matches!(self, TrackEnd::EofReached)
    }

    /// Short stable name for a log line.
    pub(crate) fn reason(self) -> &'static str {
        match self {
            TrackEnd::EofReached => "eof-reached",
            TrackEnd::Stalled => "stalled",
            TrackEnd::AtEndFrozen => "at-end-frozen",
        }
    }
}

/// Whether the cue-stepping loop should stop after a step.
///
/// Stops when the walk has run off the end of the track: the demuxer reports
/// EOF, the cursor is confirmed frozen at the end of the timeline, or the stall
/// streak (counted ONLY after the cursor first advanced past `"0"`) exceeds
/// [`STALL_EOF_STEPS`]. Critically, a frozen `"0"` BEFORE the first real cue is
/// demuxer warm-up, not EOF, and a *short* stall in `sub-start` is **not** EOF
/// either: overlapping ASS events make `sub-start` repeat across several real,
/// distinct cues, which is exactly what a low threshold used to misread as
/// end-of-file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StepDecision {
    Continue,
    /// The walk ran off the end of the track; `end` records on what evidence.
    Stop { end: TrackEnd },
}

pub(crate) fn decide_step(obs: StepObservation) -> StepDecision {
    // Path 1 — proof: libmpv says the file was read to the end.
    if obs.eof_reached {
        return StepDecision::Stop {
            end: TrackEnd::EofReached,
        };
    }
    // A frozen `"0"` (or empty) start BEFORE the first real cue is the
    // demuxer warming up, not end-of-file: keep stepping.
    if !obs.advanced {
        return StepDecision::Continue;
    }
    // Path 2 — heuristic: playhead parked at the end of the timeline with a
    // frozen cursor.
    if obs.at_end_frozen {
        return StepDecision::Stop {
            end: TrackEnd::AtEndFrozen,
        };
    }
    // Path 3 — heuristic: the cursor has held one timestamp so long that only
    // the final event can explain it.
    if obs.same_start_streak >= STALL_EOF_STEPS {
        return StepDecision::Stop {
            end: TrackEnd::Stalled,
        };
    }
    StepDecision::Continue
}

/// Upper bound on cue-advance steps per extraction. An episode carries a few
/// thousand cues at most; stepping past EOF is harmless (the loop breaks on
/// an unchanged `sub-start`), so this is a safety cap, not a precision knob.
const MAX_SUB_STEPS: usize = 20_000;

/// Bound on steps taken before the cursor ever reaches a cue.
///
/// On a fully-cached file the first cue is visible on the first read, so this
/// only fires for a track with no text events (or a cache that never filled):
/// it stops the walk instead of burning the whole [`MAX_SUB_STEPS`] budget.
const PRE_ADVANCE_STEPS: u32 = 2_000;

/// Wall-clock ceiling on the paused cue walk. The walk itself takes well under
/// a second on a 23.7-min episode (371 steps); this is a generous bound.
const SUB_CUE_TIMEOUT_SECS: u64 = 60;

/// Seconds of slack when comparing the demuxer cache position to the media
/// duration. `demuxer-cache-duration` reports the media time covered by the
/// *last packet the demuxer read*, so "full file read" lands one packet short
/// of `duration` (probed: 1421.8 vs 1422.0 on `Yani Neko - 01`).
const DEMUX_CACHE_SLACK_SECS: f64 = 1.0;

/// How long the demuxer cache position may stand still before the walk gives up
/// waiting for a fuller read-ahead (a file larger than [`CUE_CACHE_MAX_BYTES`]
/// can never be fully cached, so waiting forever would waste the budget).
const DEMUX_CACHE_IDLE_MS: u64 = 800;

/// Hard ceiling on the read-ahead wait. A 574 MiB episode is fully cached in
/// ~6 s cold / instantly warm; this only bounds a pathological read.
const DEMUX_CACHE_WAIT_MS: u64 = 20_000;

/// Upper bound on `demuxer-max-bytes` for the cue walk. The demuxer can only
/// step through subtitle events it has actually read, so the cache has to hold
/// (nearly) the whole file; capping it keeps a huge remux from exhausting RAM.
const CUE_CACHE_MAX_BYTES: u64 = 4 * 1024 * 1024 * 1024;

/// Headroom added on top of the file size when sizing the demuxer cache.
const CUE_CACHE_HEADROOM_BYTES: u64 = 256 * 1024 * 1024;

/// `demuxer-max-bytes` for a media file of `file_len` bytes.
///
/// The paused walk can only enumerate subtitle events the demuxer has read, and
/// the demuxer stops reading once the cache is full. Sizing the cache to the
/// file (+ headroom) is therefore what makes the walk cover the whole track;
/// the cap keeps a very large file from reserving unbounded memory.
pub(crate) fn cue_cache_bytes(file_len: u64) -> u64 {
    file_len
        .saturating_add(CUE_CACHE_HEADROOM_BYTES)
        .min(CUE_CACHE_MAX_BYTES)
}

/// What the walk should do about a demuxer that has not finished reading yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CacheWaitDecision {
    /// The demuxer has read (essentially) the whole file — start stepping.
    Ready,
    /// Still reading; keep waiting.
    KeepWaiting,
    /// The read stalled (cache cap) or the budget ran out — the walk must NOT
    /// start, because stepping over the cached prefix would silently truncate
    /// the track. The caller turns this into an error (see
    /// [`cache_give_up_error`]).
    GiveUp,
}

/// Whether the demuxer has read enough of the file for the paused cue walk.
///
/// Pure so the wait contract is unit-testable without libmpv.
pub(crate) fn decide_cache_wait(
    cached_secs: f64,
    duration_sec: f64,
    idle_ms: u64,
    waited_ms: u64,
) -> CacheWaitDecision {
    if duration_sec > 0.0 && cached_secs >= duration_sec - DEMUX_CACHE_SLACK_SECS {
        return CacheWaitDecision::Ready;
    }
    if idle_ms >= DEMUX_CACHE_IDLE_MS || waited_ms >= DEMUX_CACHE_WAIT_MS {
        return CacheWaitDecision::GiveUp;
    }
    CacheWaitDecision::KeepWaiting
}

/// Why [`wait_for_demux_cache`] refused to hand the session to the cue walk.
///
/// `None` means the demuxer read (essentially) the whole file. `Some(reason)`
/// is a **fail-closed** verdict: the walk would only see the cached prefix, and
/// that truncation is not distinguishable from EOF afterwards, so the caller
/// must report the extraction as failed instead of returning a short cue list.
///
/// Pure so the contract is unit-testable without libmpv.
pub(crate) fn demux_cache_shortfall(cached_secs: f64, duration_sec: f64) -> Option<String> {
    if duration_sec > 0.0 && cached_secs < duration_sec - DEMUX_CACHE_SLACK_SECS {
        return Some(format!(
            "the demuxer only read {cached_secs:.1}s of {duration_sec:.1}s before the \
             read-ahead stalled or timed out; a cue walk over that prefix would silently \
             truncate the subtitle track"
        ));
    }
    None
}

/// The error text for a [`CacheWaitDecision::GiveUp`] verdict.
///
/// **`GiveUp` is always a failure.** It used to be tolerated, which let the walk
/// run over whatever prefix happened to be cached: a track with 380 events was
/// reported as 31 cues and nothing in the result said so. Even when the duration
/// itself is unknown there is no way to prove the cache covers the file, so the
/// message says exactly that instead of silently succeeding.
pub(crate) fn cache_give_up_error(cached_secs: f64, duration_sec: f64) -> String {
    match demux_cache_shortfall(cached_secs, duration_sec) {
        Some(detail) => detail,
        None => format!(
            "the read-ahead stalled or timed out after {cached_secs:.1}s and the media \
             duration is unknown ({duration_sec}); the cue walk cannot prove it read the \
             whole subtitle track, so no cues are returned"
        ),
    }
}

/// Refuse to walk cues unless the media duration is known.
///
/// Both fail-closed gates downstream (the read-ahead check and the walk itself)
/// compare against the duration; with `duration <= 0` or non-finite there is no
/// way to tell "the track has 31 cues" from "only 31 were reached", so the
/// extraction fails instead of guessing.
pub(crate) fn require_known_duration(duration_sec: f64) -> Result<f64, String> {
    if duration_sec.is_finite() && duration_sec > 0.0 {
        return Ok(duration_sec);
    }
    Err(format!(
        "could not read the media duration (got {duration_sec}), so a cue walk cannot \
         prove it covered the whole subtitle track"
    ))
}

/// Block until the demuxer has read the file, judged by
/// `demuxer-cache-duration` reaching the media duration.
///
/// **Why this wait exists.** `sub-step` cannot step past the packets the
/// demuxer has read, so walking too early silently truncates the result to the
/// cached prefix. That truncation is indistinguishable from EOF in the
/// properties, and it is what made the old walk return 3–31 cues on one run and
/// the full track on the next (same file, same track).
///
/// **Fails closed.** [`CacheWaitDecision::GiveUp`] used to be ignored, so the
/// walk ran over whatever prefix happened to be cached and the caller could not
/// tell the difference between "the track has 31 cues" and "only 31 were
/// reached". It is now always an error (see [`cache_give_up_error`]) — the wait
/// only returns `Ok` from [`CacheWaitDecision::Ready`].
///
/// `demuxer-cache-state` (with its `eof` field) is empty in the libmpv build
/// Entei ships; `demuxer-cache-duration` is the signal that actually reports
/// progress there.
fn wait_for_demux_cache(session: &ExtractionSession, duration_sec: f64) -> Result<(), MpvError> {
    let started = Instant::now();
    let mut best: f64 = 0.0;
    let mut idle_since = Instant::now();
    loop {
        let cached = session
            .get_property("demuxer-cache-duration")
            .and_then(|value| value.trim().parse::<f64>().ok())
            .unwrap_or(0.0);
        if cached > best + 0.5 {
            best = cached;
            idle_since = Instant::now();
        }
        match decide_cache_wait(
            best,
            duration_sec,
            idle_since.elapsed().as_millis() as u64,
            started.elapsed().as_millis() as u64,
        ) {
            CacheWaitDecision::Ready => return Ok(()),
            CacheWaitDecision::GiveUp => {
                // Never fall through to the walk: a cached prefix is a partial
                // track, and the walk could not tell the difference afterwards.
                return Err(MpvError::Command {
                    op: "extract cues".to_string(),
                    detail: cache_give_up_error(best, duration_sec),
                });
            }
            CacheWaitDecision::KeepWaiting => {}
        }
        // Yield to libmpv's demuxer thread. `wait_event` with a small timeout
        // keeps the CPU idle without losing the progress poll.
        // Safety: live handle, bound symbol; the event itself is not read.
        let _ = unsafe { (session.wait_event)(session.handle, 0.005) };
    }
}

/// How the paused cue walk ended.
///
/// A completed walk is either [`WalkExit::EndOfTrack`] — END_FILE with
/// `reason == MPV_END_FILE_REASON_EOF` and a non-negative `error`, or
/// `eof-reached` — or [`WalkExit::HeuristicEnd`], which is the end **inferred**
/// from the cursor freezing because a paused walk never raises `eof-reached`.
/// Both mean the walk visited every cue the track has. Every other variant is a
/// **cap / timeout / error / shutdown / idle / non-EOF end-of-file**, i.e. the
/// cue list is a prefix of the track; reporting it as success is the fail-open
/// behaviour this type exists to make unrepresentable at the call site.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum WalkExit {
    /// Ran off the end of the track **with proof**: END_FILE with
    /// `reason == MPV_END_FILE_REASON_EOF` and `error >= 0` (the decode loop's
    /// completion rule), or `eof-reached = yes`.
    EndOfTrack,
    /// Ran off the end of the track **by inference**: [`TrackEnd::Stalled`] or
    /// [`TrackEnd::AtEndFrozen`] — the cursor stopped moving, so nothing else
    /// can follow. This is not proof of EOF; it exists because a paused mpv walk
    /// leaves `eof-reached` at `no` and never fires END_FILE, so refusing the
    /// heuristic would discard the whole cue list. A mid-file stall
    /// misclassified as `Stalled` would therefore truncate the track — the
    /// [`STALL_EOF_STEPS`] / pre-advance guards are what keep that from
    /// happening.
    HeuristicEnd { reason: &'static str },
    /// [`MAX_SUB_STEPS`] reached without reaching the end of the track.
    StepCap,
    /// [`SUB_CUE_TIMEOUT_SECS`] elapsed before the end of the track.
    Timeout,
    /// [`PRE_ADVANCE_STEPS`] elapsed without the cursor ever reaching a cue.
    NoCue,
    /// `sub-step` itself errored, so the walk could not advance.
    StepFailed,
    /// `MPV_EVENT_SHUTDOWN`: the session died mid-walk, so the cue list stops
    /// wherever the shutdown landed. **Never** an end of track: mpv fires it
    /// when the handle is being destroyed, not when a file ends.
    Shutdown,
    /// `MPV_EVENT_IDLE`: mpv went idle, i.e. **no file is playing**. client.h
    /// does not guarantee IDLE even arrives (so it cannot be a completion
    /// proof) and it also fires when a file is unloaded for any other reason.
    /// Treating it as the end of the track returned a cue prefix as complete.
    Idle,
    /// `MPV_EVENT_END_FILE` whose payload does **not** prove end-of-file:
    /// `reason` was STOP / QUIT / ERROR / REDIRECT / unknown, `error` was
    /// negative, or the event carried no payload at all.
    ///
    /// Mirrors [`DecodeExit::Failed`] through [`classify_end_file`], so the walk
    /// can never accept an end-of-file the decode loop rejects. Accepting any
    /// END_FILE here returned the cues collected before a quit/shutdown/stop as
    /// a complete track. `code` is the mpv error code, `detail` the classified
    /// end-file reason (plus `mpv_error_string` text when a code is present).
    Failed { code: c_int, detail: String },
}

impl WalkExit {
    /// Whether this exit means the whole track was visited.
    ///
    /// `EndOfTrack` (proven) and `HeuristicEnd` (inferred from the cursor
    /// freezing) are both `Ok`; every cap / timeout / error / shutdown / idle /
    /// non-EOF END_FILE is not. See [`WalkExit::HeuristicEnd`] for why the
    /// heuristic has to count as an end.
    pub(crate) fn is_complete(&self) -> bool {
        matches!(
            self,
            WalkExit::EndOfTrack | WalkExit::HeuristicEnd { .. }
        )
    }
}

/// The error reported when [`walk_cues_paused`] did not reach the end of the
/// track. Pure so the message contract is unit-testable.
pub(crate) fn walk_exit_error(exit: WalkExit) -> String {
    // `reason` names what ended the walk (the part a log line identifies) and
    // `cause` names what ran out, so a reader sees both the event and the
    // consequence.
    let (reason, cause) = match &exit {
        WalkExit::EndOfTrack => (
            "reached the end of the track".to_string(),
            "reaching the end of the track",
        ),
        // Unreachable: `HeuristicEnd` is a completed walk. Kept so the match
        // stays total and a future caller that logs the exit has an arm.
        WalkExit::HeuristicEnd { reason } => (
            format!("reached the end of the track by the {reason} heuristic"),
            "inferring the end of the track from a frozen cursor",
        ),
        WalkExit::StepCap => (
            "step cap reached before the end of the track".to_string(),
            "the 20000-step cap",
        ),
        WalkExit::Timeout => (
            "timeout reached before the end of the track".to_string(),
            "the 60-second ceiling",
        ),
        WalkExit::NoCue => (
            "no cue was reached within the pre-advance budget".to_string(),
            "the pre-advance budget",
        ),
        WalkExit::StepFailed => (
            "sub-step failed before the end of the track".to_string(),
            "a sub-step failure",
        ),
        WalkExit::Shutdown => (
            "the mpv session shut down before the end of the track".to_string(),
            "an mpv shutdown",
        ),
        WalkExit::Idle => (
            "mpv went idle before the end of the track".to_string(),
            "mpv going idle",
        ),
        WalkExit::Failed { code, detail } => (
            format!("the file ended abnormally ({detail}, mpv error {code})"),
            "an end-of-file that did not reach the end of the track",
        ),
    };
    format!(
        "the subtitle cue walk stopped early ({reason}) after {cause}; the \
         collected cues would be a truncated prefix of the track"
    )
}

/// What one playloop event — plus the step decision taken from the same
/// iteration — means for the paused cue walk, or `None` to keep walking.
///
/// Pure, and built on [`decode_exit_for_event`] so the walk and the decode loop
/// cannot disagree: **only** `END_FILE(reason == MPV_END_FILE_REASON_EOF)` with
/// a non-negative `error` (or `eof-reached`) proves the track was completed.
/// Any other END_FILE (STOP / QUIT /
/// ERROR / REDIRECT / unknown / negative error / no payload) becomes
/// [`WalkExit::Failed`]; treating every END_FILE as success was the fail-open
/// half of the asymmetry with [`require_complete_decode`].
///
/// `decision` carries the completion verdicts that are **not** events —
/// `eof-reached` and the stall / at-end heuristics from [`decide_step`] — and
/// they only apply when the event itself carried no verdict (`MPV_EVENT_NONE`,
/// or any event the walk ignores). Its reason decides which completion it is:
/// proof ([`TrackEnd::EofReached`] → [`WalkExit::EndOfTrack`]) or inference
/// ([`TrackEnd::Stalled`] / [`TrackEnd::AtEndFrozen`] →
/// [`WalkExit::HeuristicEnd`]). Flattening both into `EndOfTrack` let a mid-file
/// stall be reported as a proven complete track.
fn walk_exit_for_observation(
    event_id: c_int,
    end_file: Option<(c_int, c_int)>,
    error_string: MpvErrorString,
    decision: StepDecision,
) -> Option<WalkExit> {
    if let Some(exit) = decode_exit_for_event(event_id, end_file, error_string) {
        return Some(match exit {
            DecodeExit::EndFile => WalkExit::EndOfTrack,
            // Unreachable from an event (`mpv_wait_event` never times the
            // decode out; the loop does), kept so the mapping is total.
            DecodeExit::Timeout => WalkExit::Timeout,
            DecodeExit::Shutdown => WalkExit::Shutdown,
            DecodeExit::Idle => WalkExit::Idle,
            DecodeExit::Failed { code, detail } => WalkExit::Failed { code, detail },
        });
    }
    if let StepDecision::Stop { end } = decision {
        return Some(if end.is_eof_reached() {
            WalkExit::EndOfTrack
        } else {
            WalkExit::HeuristicEnd {
                reason: end.reason(),
            }
        });
    }
    None
}

/// Walk every subtitle event of the armed `sid` on a **paused** session.
///
/// **Why paused.** `sub-step <skip>` does not seek: it changes the subtitle
/// delay so that the event `skip` steps away from the one currently displayed
/// is shown at the *current playback time* (`cmd_sub_step_seek` in mpv's
/// `player/command.c`). With a moving playhead the reference time changes on
/// every call, so the walk visits an unpredictable subset of events — measured
/// 40 / 139 / 55 cues across three runs of the same track. Freezing the
/// playhead makes each `sub-step 1` advance exactly one event.
///
/// The walk stops once the cursor freezes after having advanced (the last event
/// has been reached), when the session ends, or when `sub-step` errors. Hitting
/// a cap ([`MAX_SUB_STEPS`] / [`SUB_CUE_TIMEOUT_SECS`] / [`PRE_ADVANCE_STEPS`])
/// or a `sub-step` error is **not** an end of track, so those exits are errors:
/// see [`WalkExit`] and [`walk_exit_error`]. The same applies to a session that
/// shuts down or goes idle mid-walk, and to an END_FILE that did not carry
/// `reason == MPV_END_FILE_REASON_EOF` (STOP / QUIT / ERROR / REDIRECT /
/// unknown) or that carried a negative `error`.
///
/// Completion is proven by END_FILE(reason=EOF) and `eof-reached` — the same
/// rule the decode loop uses in [`require_complete_decode`]. Because the walk
/// runs **paused**, `eof-reached` never becomes `yes` (measured: the cursor
/// freezes on the last cue at playhead 0 and the property stays `no`), so the
/// frozen cursor is accepted as an **inferred** end ([`WalkExit::HeuristicEnd`])
/// instead of discarding a fully walked track. That inference is logged.
fn walk_cues_paused(session: &ExtractionSession) -> Result<Vec<ExtractedCue>, MpvError> {
    let mut cues: Vec<ExtractedCue> = Vec::new();
    // De-dup against EVERY cue seen so far: overlapping ASS events can render
    // the same (start, end, text) again on a later step, and two events that
    // alternate on top make a consecutive-only check re-record A→B→A.
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut last_start = String::new();
    let mut stall: u32 = 0;
    // Set once `sub-start` has moved past `"0"`. Before that the cursor is
    // simply not on a cue yet, so a frozen value is not a stall.
    let mut advanced = false;
    let mut pre_advance_steps: u32 = 0;
    let started = Instant::now();
    let exit = 'walk: {
        for _ in 0..MAX_SUB_STEPS {
            if started.elapsed() >= Duration::from_secs(SUB_CUE_TIMEOUT_SECS) {
                break 'walk WalkExit::Timeout;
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
            if !advanced && !start.is_empty() && start.trim() != "0" {
                advanced = true;
            }
            if !advanced {
                pre_advance_steps += 1;
                if pre_advance_steps > PRE_ADVANCE_STEPS {
                    break 'walk WalkExit::NoCue;
                }
            }
            let frozen = advanced && !start.is_empty() && start == last_start;
            if frozen {
                stall += 1;
            } else {
                stall = 0;
            }
            // Defensive backstop: a frozen cursor with the playhead parked at the
            // end of the file is an independent "run off the end" confirmation for
            // sessions that never report EOF. Under the paused walk the playhead
            // stays at 0, so this normally contributes nothing.
            let at_end_frozen = if frozen {
                let time_pos = session
                    .get_property("time-pos")
                    .and_then(|value| value.trim().parse::<f64>().ok());
                let duration = session
                    .get_property("duration")
                    .and_then(|value| value.trim().parse::<f64>().ok());
                matches!((time_pos, duration), (Some(tp), Some(dur)) if dur > 0.0 && tp >= dur - 0.5)
            } else {
                false
            };
            last_start = start;
            // `eof-reached` and the stall / at-end heuristics are BOTH completion
            // verdicts that never arrive as an event; `eof-reached` is the one
            // read straight from a property, so it is taken before the wait and
            // folded into the same verdict below. Reading it *before* `wait_event`
            // means the property and ANY END_FILE delivered in this same
            // iteration can be up to one `wait_event` timeout (10 ms) apart: they
            // describe almost the same instant and, when they disagree, the
            // END_FILE verdict wins (it is decided first) — if this iteration
            // misses the transition, the next iteration reads the property again
            // and picks it up. Nothing is lost: the loop only ends when one of
            // the two fires.
            let eof_reached = session
                .get_property("eof-reached")
                .map(|value| value.trim() == "yes")
                .unwrap_or(false);
            let decision = decide_step(StepObservation {
                eof_reached,
                same_start_streak: stall,
                advanced,
                at_end_frozen,
            });
            // Safety: live handle, bound symbol; only `event_id` / `data` are
            // read.
            let event = unsafe { (session.wait_event)(session.handle, 0.01) };
            // END_FILE is the only event whose verdict lives in its payload
            // (`mpv_event_end_file.reason` / `.error`); every other event is
            // decided by its id alone. A null event is `MPV_EVENT_NONE`.
            let mut event_id = MPV_EVENT_NONE;
            let mut payload = None;
            if !event.is_null() {
                // Safety: non-null event pointer from libmpv; the payload stays
                // valid until the next `wait_event`.
                let event = unsafe { &*(event as *const MpvEvent) };
                event_id = event.event_id;
                if event.event_id == MPV_EVENT_END_FILE && !event.data.is_null() {
                    // Safety: for END_FILE libmpv points `data` at an
                    // `mpv_event_end_file`.
                    let end = unsafe { &*(event.data as *const MpvEventEndFile) };
                    payload = Some((end.reason, end.error));
                }
            }
            // A shutdown is NOT an end of track (mpv fires it while the handle is
            // being destroyed), IDLE says "no file is playing" rather than "the
            // track ended", and an END_FILE only counts with
            // `reason == MPV_END_FILE_REASON_EOF` — exactly the decode loop's
            // rule. Anything else given a verdict here is a truncated prefix.
            if let Some(exit) = walk_exit_for_observation(
                event_id,
                payload,
                session.error_string,
                decision,
            ) {
                break 'walk exit;
            }
            if session.command(&["sub-step", "1"]).is_err() {
                break 'walk WalkExit::StepFailed;
            }
        }
        WalkExit::StepCap
    };
    // The end of the track was *inferred*, not proven (a paused walk never
    // raises `eof-reached`). Kept out of `walk_exit_error` because this is not
    // an error path, but a log line is the only way a reader can tell a
    // heuristic end from a proven one.
    if let WalkExit::HeuristicEnd { reason } = &exit {
        eprintln!(
            "tauri-plugin-mpv: subtitle cue walk ended on the '{reason}' heuristic after {} cue(s); \
             `eof-reached` does not fire on a paused walk, so the end of the track was inferred",
            cues.len()
        );
    }
    if !exit.is_complete() {
        return Err(MpvError::Command {
            op: "extract cues".to_string(),
            detail: walk_exit_error(exit),
        });
    }
    cues.sort_by(|a, b| {
        a.start
            .partial_cmp(&b.start)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    cues.dedup_by(|a, b| a.start == b.start && a.end == b.end && a.text == b.text);
    Ok(cues)
}

/// Extract every cue from one embedded subtitle track.
///
/// `track_id` selects the subtitle track; `None` prefers Japanese and falls
/// back to the first subtitle track. Returns plain-text cues (ASS tags
/// stripped by libmpv) sorted by start time.
///
/// The session is headless, muted and **paused**: no audio track is decoded.
/// Two things are required for a complete, repeatable walk, and both are
/// load-bearing:
///
/// 1. the demuxer must have read the whole file (so its cache can hold it) --
///    see [`wait_for_demux_cache`] / [`cue_cache_bytes`];
/// 2. the playhead must not move -- see [`walk_cues_paused`].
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
    let sid = resolved.to_string();
    let max_bytes = cue_cache_bytes(std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0))
        .to_string();

    let session = ExtractionSession::create(&[
        ("sid", sid.as_str()),
        ("vid", "no"),
        ("ao", "null"),
        ("pause", "yes"),
        ("demuxer-readahead-secs", "10000"),
        ("demuxer-max-bytes", max_bytes.as_str()),
        ("demuxer-max-back-bytes", "256MiB"),
    ])?;
    session.load_and_wait_ready(path)?;
    let _ = session.command(&["seek", "0", "absolute"]);

    let duration_sec = session
        .get_property("duration")
        .and_then(|value| value.trim().parse::<f64>().ok())
        .unwrap_or(0.0);
    // Fail closed: without a duration neither the read-ahead gate nor the walk
    // can tell a complete track from a cached prefix, so no cues are returned.
    let duration_sec = require_known_duration(duration_sec).map_err(|detail| MpvError::Command {
        op: "extract cues".to_string(),
        detail,
    })?;
    wait_for_demux_cache(&session, duration_sec)?;
    walk_cues_paused(&session)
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
    /// Length of the `data` chunk in bytes, clamped to the buffer that was
    /// parsed (the whole-file path parses the whole file, so this is exact
    /// there; the streaming path parses only the header, so it uses
    /// [`WavInfo::data_len_declared`] instead).
    data_len: usize,
    /// The `data` chunk size exactly as written in the RIFF header, unclamped.
    ///
    /// The streaming reader needs the **declared** size: it parses only a 4 KiB
    /// header window, so the clamped `data_len` would stop at that window's end
    /// instead of the chunk's end. The declared size is also the upper bound that
    /// makes a short read detectable (`consumed < data_len` ⇒ truncated file).
    data_len_declared: u64,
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
    let mut data_len_declared: u64 = 0;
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
                data_len_declared = size as u64;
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
    //
    // Fail closed on a float tag that is not 32-bit: `decode_pcm_sample` reads
    // **4 bytes** per float sample, so a `bps = 2` float header would make every
    // frame boundary wrong and still return `Ok` with garbage. WAVE_FORMAT_
    // IEEE_FLOAT is 32-bit (or 64-bit) by definition, never 16-bit.
    let is_float = match audio_format {
        3 => {
            if bits_per_sample != 32 {
                return Err(MpvError::Invalid(format!(
                    "WAVE_FORMAT_IEEE_FLOAT with {bits_per_sample}-bit samples is not a \
                     valid float WAV: float samples must be 32-bit"
                )));
            }
            true
        }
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
        data_len_declared,
    })
}

/// Decode a WAV byte buffer and downsample to 16 kHz mono f32.
///
/// Supports the layouts `ao = pcm` produces (32-bit float or 16-bit PCM, any
/// channel count) plus plain `RIFF`/`WAVE` framing. Pure function so it is
/// testable without libmpv.
///
/// **Unsupported depths fail closed.** [`decode_pcm_sample`] handles 16 / 24 /
/// 32-bit PCM and 32-bit float only; 8-bit PCM (and any other depth) returns
/// `MpvError::Invalid("unsupported PCM bit depth …")` instead of being decoded
/// as noise, and a float WAV whose `bits_per_sample` is not 32 is rejected by
/// [`parse_wav_header`].
///
/// **Memory shape.** This holds the caller's WAV `bytes` plus one de-interleaved
/// mono f32 buffer and decimates that buffer **in place**, so peak is ≈ 2× one
/// clip (but WAV bytes are ≈ 4 B/sample for f32 and ≈ 1 B/sample for 16-bit)
/// rather than the 3× a separate `downsampled` allocation would cost. It is
/// still O(the passed buffer), not O(media duration) — every caller passes one
/// bounded slice (a streaming chunk, one sync window, or the whole-file path
/// that the window sampler replaced). Fully streaming decode (never holding the
/// WAV bytes) is possible only by rewriting the header walk into a
/// frame-by-frame reader — deliberately not done: the only caller still passing
/// a whole file is the retired-compat `extract_audio_pcm`, and the sync path
/// already bounds every buffer to one window.
pub(crate) fn parse_wav_to_16k_mono(bytes: &[u8]) -> Result<AudioPcm, MpvError> {
    let wav = parse_wav_header(bytes)?;
    let bytes_per_frame = (wav.bits_per_sample / 8) as usize * wav.channels as usize;
    if bytes_per_frame == 0 {
        return Err(MpvError::Invalid("WAV data chunk is empty".to_string()));
    }
    // Fail closed on a truncated `data` chunk **before** the clamped slice is
    // used. `data_len` is the number of bytes actually readable (clamped to the
    // parsed buffer), `data_len_declared` is what the RIFF header promises; the
    // two differ only when the file is short, and a short file would otherwise
    // decode as a shorter-but-complete clip. Same rule as `stream_wav_frames`.
    if wav.data_len as u64 != wav.data_len_declared {
        return Err(MpvError::Invalid(format!(
            "the WAV data chunk is truncated: the header declares {} bytes but only {} are present",
            wav.data_len_declared, wav.data_len
        )));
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

    // Decimate **in place**: a separate `downsampled` vector would keep a third
    // full-length buffer alive next to the WAV bytes and `mono`. With mpv armed
    // for 16 kHz mono (the shape every caller asks for) this is a no-op, so the
    // common path allocates nothing extra.
    downsample_to_16k_in_place(&mut mono, wav.sample_rate);
    if mono.len() > MAX_OUTPUT_SAMPLES {
        return Err(MpvError::Invalid(
            "extracted audio exceeds the 4-hour output cap".to_string(),
        ));
    }
    Ok(AudioPcm {
        sample_rate: 16_000,
        samples: mono,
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
            // 24-bit little-endian PCM is **signed**: the top byte is the sign
            // extension. Widening straight into a `u32`/`i32` leaves the value
            // positive, so every negative sample would come back above +1.0
            // (0x800000 → +1.0 instead of -1.0). Shift the byte into the high
            // byte of the i32 and arithmetic-shift it back to sign-extend.
            let bits = u32::from_le_bytes([data[s], data[s + 1], data[s + 2], 0]);
            let signed = ((bits << 8) as i32) >> 8;
            Ok(signed as f32 / 8_388_608.0)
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
/// Each `on_chunk` receives mono f32 **downsampled to 16 kHz** (the same shape
/// [`AudioChunk`] documents; mpv is armed for 16 kHz mono, and a source at any
/// other rate is decimated in place before the callback), the chunk's start time
/// on the media timeline in seconds, and whether it is the last chunk. Peak
/// memory is O(`max_frames`), not O(duration). Pure I/O + the shared decoder, so
/// it is testable without libmpv.
///
/// Reads are bounded by the **declared** `data` chunk length, not by physical
/// EOF: chunks written after `data` (LIST/INFO metadata) are not signal and are
/// ignored on purpose. A short read of the declared length is an error — that is
/// exactly what a truncated decode looks like.
fn stream_wav_frames(
    path: &std::path::Path,
    max_frames: usize,
    on_chunk: &mut dyn FnMut(AudioChunk) -> Result<(), String>,
) -> Result<(), MpvError> {
    use std::io::{Read, Seek, SeekFrom};

    if max_frames == 0 {
        return Err(MpvError::Invalid("max_frames must be > 0".to_string()));
    }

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
    // The **declared** `data` chunk size is the reader's upper bound. It is a
    // whole number of frames for a WAV mpv wrote, so a non-multiple means the
    // file is malformed and the sample count would be ambiguous.
    let data_len = wav.data_len_declared;
    if data_len == 0 {
        return Err(MpvError::Invalid("WAV data chunk is empty".to_string()));
    }
    if data_len % bytes_per_frame as u64 != 0 {
        return Err(MpvError::Invalid(format!(
            "WAV data chunk of {data_len} bytes is not a whole number of \
             {bytes_per_frame}-byte frames"
        )));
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
    let mut consumed_bytes: u64 = 0;
    // One chunk of look-ahead: a chunk may only be flagged `is_last` once the
    // reader has proven there is nothing after it. Sending the chunk that just
    // filled the buffer would leave `is_last = false` on the file's final chunk
    // whenever the length is an exact multiple of the chunk size (a real case:
    // a 1422 s file at 120 s chunks ends mid-chunk, but a 1200 s one does not).
    let mut held: Option<AudioChunk> = None;
    loop {
        // Never read past the end of the `data` chunk. Bytes after it are
        // deliberately ignored: a WAV may carry further chunks (LIST/INFO,
        // bext, …) and those are metadata, not signal. Reading to physical EOF
        // instead would decode them as samples.
        let remaining = data_len - consumed_bytes;
        if remaining == 0 {
            break;
        }
        let want = bytes_per_chunk.min(remaining as usize);
        let mut filled = 0usize;
        while filled < want {
            match file.read(&mut buf[filled..want]) {
                Ok(0) => break,
                Ok(n) => filled += n,
                Err(err) => {
                    return Err(MpvError::Command {
                        op: "extract audio".to_string(),
                        detail: format!("could not read pcm data: {err}"),
                    })
                }
            }
        }
        if filled == 0 {
            // Physical EOF before the declared chunk end: caught below.
            break;
        }
        consumed_bytes += filled as u64;
        let whole_frames = filled / bytes_per_frame;
        if whole_frames == 0 {
            break;
        }
        let slice = &buf[..whole_frames * bytes_per_frame];
        let mut samples = decode_wav_data_mono(&wav, slice)?;
        downsample_to_16k_in_place(&mut samples, wav.sample_rate);
        let start_sec = consumed_frames as f64 / wav.sample_rate as f64;
        consumed_frames += whole_frames as u64;
        let chunk = AudioChunk {
            samples,
            sample_rate: 16_000,
            start_sec,
            is_last: false,
        };
        // The previously held chunk is now known NOT to be the last one.
        if let Some(previous) = held.replace(chunk) {
            on_chunk(previous).map_err(|err| MpvError::Command {
                op: "extract audio".to_string(),
                detail: format!("chunk consumer failed: {err}"),
            })?;
        }
    }
    // Nothing left to read: the held chunk was the last one.
    if let Some(mut last) = held {
        last.is_last = true;
        on_chunk(last).map_err(|err| MpvError::Command {
            op: "extract audio".to_string(),
            detail: format!("chunk consumer failed: {err}"),
        })?;
    }
    // Fail closed on a truncated WAV: a partial decode ends before its own
    // `data` chunk does, and the header looks perfectly valid in that case.
    if consumed_bytes < data_len {
        return Err(MpvError::Command {
            op: "extract audio".to_string(),
            detail: format!(
                "the pcm output is truncated: only {consumed_bytes} of {data_len} bytes \
                 of the declared data chunk could be read"
            ),
        });
    }
    Ok(())
}

/// Linear-decimate `samples` at `source_rate` down to 16 kHz mono, in place.
///
/// This is the only decimator: it reuses the allocation, so decoding never holds
/// a second full-length buffer. When the source is already 16 kHz (the shape
/// mpv is armed for) this is a no-op, so the common path does no resampling at
/// all.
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

/// Monotonic counter for temporary WAV names, so two extractions running in the
/// same process never write the same file.
static PCM_TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// A uniquely named temporary WAV that the pcm AO writes into, removed on drop.
///
/// The name carries a per-process sequence number because the pid alone collides
/// whenever two extractions overlap in one process (two windows of a sync, or a
/// cue walk next to an audio decode) — they would truncate each other's file.
///
/// Removal lives in `Drop` so **every** exit path cleans up, including the `?`
/// early returns from `load_and_wait_ready` / a failed read, which used to leak
/// the file: the explicit `remove_file` calls sat after those returns.
struct TempWav {
    path: PathBuf,
}

impl TempWav {
    /// Reserve a fresh name (the file itself is created by the pcm AO).
    fn new() -> Self {
        let seq = PCM_TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        TempWav {
            path: std::env::temp_dir()
                .join(format!("entei-audio-extract-{}-{seq}.wav", std::process::id())),
        }
    }

    fn path(&self) -> &Path {
        &self.path
    }

    /// The path as a UTF-8 string, for mpv's `ao-pcm-file` option.
    fn as_option_value(&self) -> Result<String, MpvError> {
        self.path
            .to_str()
            .map(|path| path.to_string())
            .ok_or_else(|| MpvError::Invalid("temporary audio path is not valid UTF-8".to_string()))
    }
}

impl Drop for TempWav {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Extract the primary audio track as 16 kHz mono f32.
pub(crate) fn extract_audio_pcm(path: &str, track_id: Option<i64>) -> Result<AudioPcm, MpvError> {
    let resolved = resolve_audio_track(path, track_id)?;

    // Arm `ao = pcm` and `ao-pcm-file` as BASE options. Per-file placement is
    // rejected by `loadfile` in this build (probed: `-4 invalid parameter`).
    let pcm_path = TempWav::new();
    let pcm_path_str = pcm_path.as_option_value()?;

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
    // Only a completed decode may be read back: a timeout / shutdown leaves a
    // partial WAV whose header looks valid.
    require_complete_decode(wait_decode_end(&session))?;
    // Tear mpv down **before** reading the WAV back: `mpv_terminate_destroy`
    // closes and flushes the pcm AO's output file, so reading while the handle
    // is still alive can race mpv's buffered writes.
    drop(session);
    let bytes = std::fs::read(pcm_path.path()).map_err(|err| MpvError::Command {
        op: "extract audio".to_string(),
        detail: format!("could not read the pcm output: {err}"),
    })?;
    // `pcm_path` drops here and removes the temporary WAV on every path.
    parse_wav_to_16k_mono(&bytes)
}

/// Default streamed-chunk length, in seconds. Each chunk is
/// `DEFAULT_CHUNK_SECS × 16000` samples ≈ 7.7 MB of f32 — small enough to keep
/// peak memory bounded, long enough for the VAD's frame/merge thresholds to
/// behave as they would on a whole-file pass.
pub const DEFAULT_CHUNK_SECS: f64 = 120.0;
/// Stream the primary audio track in bounded 16 kHz mono chunks using the
/// crate's default chunk length ([`DEFAULT_CHUNK_SECS`]).
///
/// Convenience wrapper over [`extract_audio_pcm_streaming`] for callers that
/// don't need to tune the chunk size. `track_id = None` prefers Japanese audio.
///
/// `Note:` after the windowed sync path replaced the chunked one, nothing in
/// the workspace calls this (nor [`extract_audio_pcm_streaming`] — the subtitle
/// sync now decodes head/middle/tail windows via [`extract_audio_windows`]).
/// It is kept as the mpv plugin's bounded-streaming API: it shares the WAV
/// header walk and per-chunk decoder with the window path, and dropping it would
/// throw away the only full-file streaming entry point. Delete it together with
/// its tests if no caller appears.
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
    if max_frames == 0 {
        return Err("max_frames must be > 0".to_string());
    }
    let resolved = resolve_audio_track(path, track_id).map_err(|err| err.message())?;

    let pcm_path = TempWav::new();
    let pcm_path_str = pcm_path.as_option_value().map_err(|err| err.message())?;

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

    // Only a completed decode may be read back: a partial WAV streams short.
    require_complete_decode(wait_decode_end(&session)).map_err(|err| err.message())?;
    // Tear mpv down **before** reading the WAV back: `Drop` (here via an
    // explicit `drop`) runs `mpv_terminate_destroy`, which closes and flushes
    // the pcm AO's output file. Reading while the handle is still alive would
    // race mpv's buffered writes and see a truncated `data` chunk.
    drop(session);
    // mpv has finished writing; now stream the WAV back from disk. `pcm_path`
    // drops at the end of this function and removes the file on every path.
    stream_wav_frames(pcm_path.path(), max_frames, on_chunk).map_err(|err| err.message())
}

// ----------------------------------------------------------------------
// Windowed audio sampling (subtitle-to-audio sync)
// ----------------------------------------------------------------------

/// One bounded time window of the media timeline to decode.
///
/// Window-sampled sync decodes only these spans instead of the whole track,
/// so the decode cost is proportional to [`sync_windows`]' probe length, not
/// to the media duration — a 4-hour film costs the same as the 3×3-minute
/// windows it samples.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AudioWindow {
    pub start_sec: f64,
    pub length_sec: f64,
}

/// Windows for offset estimation: head, middle, tail (≈3 min each by
/// default).
///
/// - Duration ≥ `3 × probe_secs`: three disjoint windows — head `[0, probe]`,
///   middle `[(dur-probe)/2, probe]`, tail `[dur-probe, probe]` — so the
///   offset evidence spans the whole runtime and a wrong fps ratio cannot
///   absorb its scaling error near one end.
/// - Duration < `3 × probe_secs`: one whole-file window `[0, dur]`.
///
/// Windows are clamped inside `[0, duration]`, sorted ascending and
/// de-duplicated. A non-finite or non-positive `duration_sec` / `probe_secs`
/// returns an empty vec — the caller must treat that as a probe failure
/// (fail-closed), not as "decode everything".
pub fn sync_windows(duration_sec: f64, probe_secs: f64) -> Vec<AudioWindow> {
    if !duration_sec.is_finite()
        || duration_sec <= 0.0
        || !probe_secs.is_finite()
        || probe_secs <= 0.0
    {
        return Vec::new();
    }
    if duration_sec < 3.0 * probe_secs {
        return vec![AudioWindow {
            start_sec: 0.0,
            length_sec: duration_sec,
        }];
    }
    let probe = probe_secs.min(duration_sec);
    let mut windows = vec![
        AudioWindow {
            start_sec: 0.0,
            length_sec: probe,
        },
        AudioWindow {
            start_sec: ((duration_sec - probe) / 2.0).max(0.0),
            length_sec: probe,
        },
        AudioWindow {
            start_sec: (duration_sec - probe).max(0.0),
            length_sec: probe,
        },
    ];
    // Clamp inside the timeline, sort ascending, drop duplicates (same start
    // to the millisecond — e.g. head/mid/tail collapsing on short media).
    for w in &mut windows {
        w.start_sec = w.start_sec.max(0.0);
        w.length_sec = w.length_sec.min((duration_sec - w.start_sec).max(0.0));
    }
    windows.sort_by(|a, b| a.start_sec.partial_cmp(&b.start_sec).unwrap_or(std::cmp::Ordering::Equal));
    windows.dedup_by(|a, b| {
        (a.start_sec * 1000.0).round() == (b.start_sec * 1000.0).round()
    });
    windows.retain(|w| w.length_sec > 0.0);
    windows
}

/// Cap a window set to at most `max_windows` — the head-first sample budget.
///
/// [`sync_windows`] returns its windows sorted ascending, so truncating keeps
/// the head window (`[0, probe]`) and drops middle/tail.
///
/// The default sync params force a single global shift
/// (`split_penalty = i64::MAX`), so every cue takes the same offset either way —
/// but the **fps ratio is not discarded**: it is estimated from whatever
/// evidence is present and then applied to every cue (`scale_time`). With
/// `Some(1)` the ratio is therefore selected from the head window's evidence
/// alone, and its confidence is lower than a three-window sample — a wrong
/// ratio mostly shows up toward the tail (at 24/25 the end of a 1400 s file is
/// ~57 s off), which one head window cannot see. Torrent playback accepts that
/// trade: reading the middle/tail would make the local relay fetch the back of a
/// file that is still downloading.
///
/// `None` keeps every window (the default three-window sample); `Some(0)` is
/// clamped to `Some(1)` so a caller can never silently disable sampling.
pub fn limit_windows(windows: Vec<AudioWindow>, max_windows: Option<usize>) -> Vec<AudioWindow> {
    match max_windows {
        Some(max) => {
            let mut windows = windows;
            windows.truncate(max.max(1));
            windows
        }
        None => windows,
    }
}

/// Blocking duration probe: [`mpv_probe_audio_meta`] without crossing IPC.
///
/// Window-sampled sync needs the media duration to place its windows, and
/// runs on a blocking thread inside the subtitles plugin, so it calls this
/// in-process instead of the Tauri command.
pub fn probe_audio_meta_blocking(path: &str, track_id: Option<i64>) -> Result<AudioMeta, String> {
    probe_audio_meta(path, track_id).map_err(|err| err.message())
}

/// Decode only the requested windows and hand each to `on_chunk`.
///
/// One `loadfile` per window with `start` / `length` armed as **base options**
/// (per-file `loadfile` options are rejected by `loadfile` in this build —
/// probed `-4 invalid parameter` — while base options land before
/// `mpv_initialize` and work). Each window decodes to its own temp WAV, is
/// handed to `on_chunk` as a single [`AudioChunk`] placed at
/// `start_sec` on the media timeline, and the temp file is removed before the
/// next window starts.
///
/// **Memory shape.** One window is live at a time, and that window's peak is its
/// WAV bytes (`ao = pcm` at 16 kHz mono f32 ≈ 11.5 MB for 3 minutes) **plus** the
/// mono f32 it is decoded into (≈ 11.5 MB), i.e. a few windows' worth — not the
/// media duration. See [`parse_wav_to_16k_mono`] (it decimates in place to avoid
/// a third full-length buffer).
///
/// This function deliberately takes **no channel**: `on_chunk` is called
/// directly and synchronously, so the consumer cannot deadlock against a
/// producer the way the discarded growing-file extractor did.
///
/// `track_id = None` prefers Japanese audio.
pub fn extract_audio_windows(
    path: &str,
    track_id: Option<i64>,
    windows: &[AudioWindow],
    on_chunk: &mut dyn FnMut(AudioChunk) -> Result<(), String>,
) -> Result<(), String> {
    // An empty request is a caller bug, not a successful no-op: returning `Ok`
    // here reads as "the track has no audio to sample" and silently disables the
    // sync evidence.
    if windows.is_empty() {
        return Err("no audio windows requested".to_string());
    }
    let resolved = resolve_audio_track(path, track_id).map_err(|err| err.message())?;
    let aid = resolved.to_string();
    let total = windows.len();
    for (index, window) in windows.iter().enumerate() {
        if !window.start_sec.is_finite()
            || window.start_sec < 0.0
            || !window.length_sec.is_finite()
            || window.length_sec <= 0.0
        {
            return Err(format!(
                "invalid audio window (start {}, length {})",
                window.start_sec, window.length_sec
            ));
        }
        let pcm_path = TempWav::new();
        let pcm_path_str = pcm_path.as_option_value().map_err(|err| err.message())?;
        let start_s = format!("{}", window.start_sec);
        let length_s = format!("{}", window.length_sec);
        // Same final-shape options as `extract_audio_pcm`, plus the window
        // bounds as base options (`start` / `length` are mpv playback-range
        // options; armed here they bound this window's decode only).
        let session = ExtractionSession::create(&[
            ("vid", "no"),
            ("ao", "pcm"),
            ("ao-pcm-file", &pcm_path_str),
            ("aid", &aid),
            ("audio-samplerate", "16000"),
            ("audio-channels", "mono"),
            ("audio-format", "float"),
            ("start", &start_s),
            ("length", &length_s),
            ("idle", "no"),
            ("keep-open", "no"),
            ("pause", "no"),
        ])
        .map_err(|err| err.message())?;
        session.load_and_wait_ready(path).map_err(|err| err.message())?;

        // Only a completed decode may be read back; a timeout / shutdown would
        // hand the VAD a short window and bias the offset estimate.
        require_complete_decode(wait_decode_end(&session)).map_err(|err| err.message())?;
        // Drop before reading: `mpv_terminate_destroy` flushes and closes the
        // pcm AO's output file (same ordering as `extract_audio_pcm_streaming`).
        drop(session);
        let bytes = std::fs::read(pcm_path.path())
            .map_err(|err| format!("could not read the window pcm output: {err}"))?;
        // `pcm_path` drops at the end of this iteration and removes the temp
        // WAV whatever happens next (including the `?` below).
        let pcm = parse_wav_to_16k_mono(&bytes).map_err(|err| err.message())?;
        on_chunk(AudioChunk {
            samples: pcm.samples,
            sample_rate: pcm.sample_rate,
            start_sec: window.start_sec,
            is_last: index + 1 == total,
        })?;
    }
    Ok(())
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
///
/// `audio-params/*` is only populated once the selected track's audio chain is
/// built, which happens **after** `track-list` fills in — so waiting for the
/// track list alone read an empty property and reported sample rate 0. Wait for
/// the track list, then poll `audio-params/samplerate` (with a short bound) so a
/// slow decoder init cannot masquerade as "no audio".
fn probe_audio_meta(path: &str, track_id: Option<i64>) -> Result<AudioMeta, MpvError> {
    const PROBE_WAIT: Duration = Duration::from_secs(5);

    let resolved = resolve_audio_track(path, track_id)?;
    let aid = resolved.to_string();
    // No pcm output needed — `ao` stays `null`, so this opens + probes the file
    // and returns without ever writing a WAV.
    let session = ExtractionSession::create(&[("aid", &aid)])?;
    session.load_and_wait_tracks(path)?;
    let started = Instant::now();
    let (sample_rate, channels) = loop {
        let sample_rate = session
            .get_property("audio-params/samplerate")
            .and_then(|s| s.trim().parse::<u32>().ok())
            .unwrap_or(0);
        let channels = session
            .get_property("audio-params/channel-count")
            .and_then(|s| s.trim().parse::<u16>().ok())
            .unwrap_or(0);
        // Both fields have to be populated: `samplerate` is set before the
        // channel layout is known, so stopping at a non-zero rate alone reported
        // `channels = 0` for a perfectly normal stereo track.
        if audio_probe_shape_is_known(sample_rate, channels)
            || started.elapsed() > PROBE_WAIT
        {
            break (sample_rate, channels);
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    let duration_sec = session
        .get_property("duration")
        .and_then(|s| s.trim().parse::<f64>().ok())
        .unwrap_or(0.0);
    require_audio_probe_shape(sample_rate, channels)?;
    Ok(AudioMeta {
        sample_rate,
        channels,
        duration_sec,
        track_id: resolved,
    })
}

/// Whether the probed audio shape is fully populated.
///
/// Pure so the contract is unit-testable without libmpv.
fn audio_probe_shape_is_known(sample_rate: u32, channels: u16) -> bool {
    sample_rate > 0 && channels > 0
}

/// Refuse a half-read audio shape.
///
/// A zero channel count used to be returned as success; the audio window sampler
/// then sized its frames off a mono assumption that may not match the decoder.
fn require_audio_probe_shape(sample_rate: u32, channels: u16) -> Result<(), MpvError> {
    if audio_probe_shape_is_known(sample_rate, channels) {
        return Ok(());
    }
    Err(MpvError::Command {
        op: "probe audio".to_string(),
        detail: format!(
            "could not read audio-params (samplerate {sample_rate}, channel-count {channels})"
        ),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn demux_cache_wait_starts_only_once_the_read_ahead_is_complete() {
        // Cache position one packet short of the duration still counts as read
        // (probed: 1421.8 vs 1422.0 on `Yani Neko - 01`).
        assert_eq!(
            decide_cache_wait(1421.8, 1422.0, 0, 0),
            CacheWaitDecision::Ready
        );
        // Still reading: keep waiting even when the position is stable.
        assert_eq!(
            decide_cache_wait(300.0, 1422.0, 500, 1000),
            CacheWaitDecision::KeepWaiting
        );
        // Read stalled (cache cap) or the budget ran out: this is a FAILURE.
        // Walking the cached prefix would silently truncate the track, so the
        // wait returns `GiveUp` and the caller turns it into an error (see
        // `demux_cache_shortfall`).
        assert_eq!(
            decide_cache_wait(300.0, 1422.0, 900, 1000),
            CacheWaitDecision::GiveUp
        );
        // Budget exhausted, even if the position is still creeping forward.
        assert_eq!(
            decide_cache_wait(1000.0, 1422.0, 0, DEMUX_CACHE_WAIT_MS),
            CacheWaitDecision::GiveUp
        );
        // Unknown duration (probe failed): never report ready on the duration
        // comparison alone; the idle/budget guards stop the wait.
        assert_eq!(
            decide_cache_wait(0.0, 0.0, 0, 0),
            CacheWaitDecision::KeepWaiting
        );
    }

    #[test]
    fn cue_cache_sizes_to_the_file_and_caps_out() {
        // 574 MiB episode: file + headroom, comfortably under the cap.
        let episode: u64 = 574 * 1024 * 1024;
        assert_eq!(
            cue_cache_bytes(episode),
            episode + CUE_CACHE_HEADROOM_BYTES
        );
        // A very large remux does not reserve unbounded memory.
        assert_eq!(cue_cache_bytes(64 * 1024 * 1024 * 1024), CUE_CACHE_MAX_BYTES);
        // Unknown file size falls back to the bare headroom.
        assert_eq!(cue_cache_bytes(0), CUE_CACHE_HEADROOM_BYTES);
    }

    #[test]
    fn eof_stops_the_walk() {
        // `eof-reached = yes` ends the walk — as a *proven* end.
        assert_eq!(
            decide_step(StepObservation {
                eof_reached: true,
                same_start_streak: 0,
                advanced: true,
                at_end_frozen: false,
            }),
            StepDecision::Stop {
                end: TrackEnd::EofReached
            }
        );
        // A long stall in `sub-start` (run-off-the-end) also stops the walk,
        // but only as the `stalled` heuristic.
        assert_eq!(
            decide_step(StepObservation {
                eof_reached: false,
                same_start_streak: 200,
                advanced: true,
                at_end_frozen: false,
            }),
            StepDecision::Stop {
                end: TrackEnd::Stalled
            }
        );
    }

    #[test]
    fn the_three_stop_paths_stay_distinguishable() {
        // The reason has to survive `decide_step`: folding it into a bare
        // `Stop` let a mid-file stall be reported as a proven end of track.
        let eof = decide_step(StepObservation {
            eof_reached: true,
            same_start_streak: 0,
            advanced: true,
            at_end_frozen: false,
        });
        let at_end = decide_step(StepObservation {
            eof_reached: false,
            same_start_streak: 3,
            advanced: true,
            at_end_frozen: true,
        });
        let stalled = decide_step(StepObservation {
            eof_reached: false,
            same_start_streak: STALL_EOF_STEPS,
            advanced: true,
            at_end_frozen: false,
        });
        assert_eq!(eof, StepDecision::Stop { end: TrackEnd::EofReached });
        assert_eq!(at_end, StepDecision::Stop { end: TrackEnd::AtEndFrozen });
        assert_eq!(stalled, StepDecision::Stop { end: TrackEnd::Stalled });
        assert_ne!(eof, at_end);
        assert_ne!(at_end, stalled);
        // Only `eof-reached` is proof.
        assert!(TrackEnd::EofReached.is_eof_reached());
        assert!(!TrackEnd::Stalled.is_eof_reached());
        assert!(!TrackEnd::AtEndFrozen.is_eof_reached());
        assert_eq!(TrackEnd::EofReached.reason(), "eof-reached");
        assert_eq!(TrackEnd::Stalled.reason(), "stalled");
        assert_eq!(TrackEnd::AtEndFrozen.reason(), "at-end-frozen");
    }

    #[test]
    fn a_short_sub_start_stall_is_not_eof() {
        // Overlapping ASS cues make `sub-start` repeat across real, distinct
        // cues. The widest probe cluster held 16 steps; well under the
        // threshold, so the walk must continue and not truncate mid-file.
        assert_eq!(
            decide_step(StepObservation {
                eof_reached: false,
                same_start_streak: 16,
                advanced: true,
                at_end_frozen: false,
            }),
            StepDecision::Continue
        );
        assert_eq!(
            decide_step(StepObservation {
                eof_reached: false,
                same_start_streak: 199,
                advanced: true,
                at_end_frozen: false,
            }),
            StepDecision::Continue
        );
    }

    #[test]
    fn pre_advance_zero_freeze_is_warmup_not_eof() {
        // The regression this fixes: right after `seek 0`, before the demuxer
        // has supplied its first subtitle packet, `sub-start` sits at `"0"`.
        // Even a 200-step streak there must NOT stop the walk (probed: the old
        // logic yielded 3 cues of a 261-cue track at ~1149 ms).
        assert_eq!(
            decide_step(StepObservation {
                eof_reached: false,
                same_start_streak: 200,
                advanced: false,
                at_end_frozen: false,
            }),
            StepDecision::Continue
        );
        // And a `"0"` streak with `eof-reached = yes` still stops (the demuxer
        // really did end without a single cue — e.g. a subtitle-less file).
        assert_eq!(
            decide_step(StepObservation {
                eof_reached: true,
                same_start_streak: 5,
                advanced: false,
                at_end_frozen: false,
            }),
            StepDecision::Stop {
                end: TrackEnd::EofReached
            }
        );
    }

    #[test]
    fn at_end_frozen_stops_the_walk() {
        // Playhead at `duration` (±0.5 s) with a frozen cursor is an
        // independent run-off-the-end confirmation.
        assert_eq!(
            decide_step(StepObservation {
                eof_reached: false,
                same_start_streak: 3,
                advanced: true,
                at_end_frozen: true,
            }),
            StepDecision::Stop {
                end: TrackEnd::AtEndFrozen
            }
        );
        // Same playhead position but the cursor NOT frozen is mid-file (last
        // cue still rendering): continue.
        assert_eq!(
            decide_step(StepObservation {
                eof_reached: false,
                same_start_streak: 0,
                advanced: true,
                at_end_frozen: false,
            }),
            StepDecision::Continue
        );
    }

    #[test]
    fn sync_windows_long_media_gives_three_disjoint_windows() {
        // 1422 s (23.7-min episode), 180 s probe: head / middle / tail.
        let windows = sync_windows(1422.0, 180.0);
        assert_eq!(windows.len(), 3);
        assert_eq!(windows[0].start_sec, 0.0);
        assert_eq!(windows[0].length_sec, 180.0);
        assert_eq!(windows[1].start_sec, 621.0); // (1422-180)/2
        assert_eq!(windows[1].length_sec, 180.0);
        assert_eq!(windows[2].start_sec, 1242.0); // 1422-180
        assert_eq!(windows[2].length_sec, 180.0);
        // Disjoint and ascending.
        assert!(windows[0].start_sec + windows[0].length_sec <= windows[1].start_sec);
        assert!(windows[1].start_sec + windows[1].length_sec <= windows[2].start_sec);
    }

    #[test]
    fn sync_windows_short_media_gives_one_whole_window() {
        let windows = sync_windows(400.0, 180.0); // 400 < 3*180
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].start_sec, 0.0);
        assert_eq!(windows[0].length_sec, 400.0);
    }

    #[test]
    fn sync_windows_at_exact_boundary_and_clamps_length() {
        // duration == 3*probe exactly: head/mid/tail are still three distinct
        // windows touching but not overlapping.
        let windows = sync_windows(540.0, 180.0);
        assert_eq!(windows.len(), 3);
        assert_eq!(windows[1].start_sec, 180.0);
        assert_eq!(windows[2].start_sec, 360.0);
        // Degenerate: media shorter than the probe clamps the length.
        let w = sync_windows(100.0, 180.0);
        assert_eq!(w.len(), 1);
        assert_eq!(w[0].length_sec, 100.0);
    }

    #[test]
    fn limit_windows_head_only_keeps_the_first_window() {
        // Default three-window sample, capped to the head sample (torrent).
        let limited = limit_windows(sync_windows(1422.0, 180.0), Some(1));
        assert_eq!(limited.len(), 1);
        assert_eq!(limited[0].start_sec, 0.0);
        assert_eq!(limited[0].length_sec, 180.0);
    }

    #[test]
    fn limit_windows_none_and_clamps_keep_the_default_sample() {
        // `None` = unchanged (local file: head / middle / tail).
        assert_eq!(limit_windows(sync_windows(1422.0, 180.0), None).len(), 3);
        // `Some(0)` cannot disable sampling.
        assert_eq!(limit_windows(sync_windows(1422.0, 180.0), Some(0)).len(), 1);
        // A budget larger than the window count is a no-op.
        assert_eq!(limit_windows(sync_windows(1422.0, 180.0), Some(9)).len(), 3);
        // Short media already has one whole-file window either way.
        assert_eq!(limit_windows(sync_windows(400.0, 180.0), Some(1)).len(), 1);
        // Empty input stays empty.
        assert!(limit_windows(Vec::new(), Some(1)).is_empty());
    }

    #[test]
    fn sync_windows_rejects_invalid_input() {
        assert!(sync_windows(0.0, 180.0).is_empty());
        assert!(sync_windows(-5.0, 180.0).is_empty());
        assert!(sync_windows(f64::NAN, 180.0).is_empty());
        assert!(sync_windows(f64::INFINITY, 180.0).is_empty());
        assert!(sync_windows(1422.0, 0.0).is_empty());
        assert!(sync_windows(1422.0, -1.0).is_empty());
        assert!(sync_windows(1422.0, f64::NAN).is_empty());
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
    fn demux_cache_give_up_is_fatal_unless_the_read_reached_the_duration() {
        // The prefix that would have been walked: 300 s of a 1422 s episode.
        let shortfall = demux_cache_shortfall(300.0, 1422.0)
            .expect("a 300 s prefix of a 1422 s file must be a failure");
        assert!(
            shortfall.contains("300.0s of 1422.0s"),
            "the message must state how much was read: {shortfall}"
        );
        assert!(
            shortfall.contains("truncate"),
            "the message must state the consequence: {shortfall}"
        );
        // One packet short of the duration is still complete (probed 1421.8/1422.0).
        assert_eq!(demux_cache_shortfall(1421.8, 1422.0), None);
        assert_eq!(demux_cache_shortfall(900.0, 900.0), None);
        // An unknown duration cannot be compared, so it is not treated as short.
        assert_eq!(demux_cache_shortfall(0.0, 0.0), None);
    }

    #[test]
    fn walk_exit_only_accepts_a_run_off_the_end() {
        assert!(WalkExit::EndOfTrack.is_complete());
        // The inferred end is a completed walk too — otherwise a paused walk
        // (which never raises `eof-reached`) would return nothing at all.
        assert!(WalkExit::HeuristicEnd {
            reason: "stalled"
        }
        .is_complete());
        assert!(WalkExit::HeuristicEnd {
            reason: "at-end-frozen"
        }
        .is_complete());
        for partial in [
            WalkExit::StepCap,
            WalkExit::Timeout,
            WalkExit::NoCue,
            WalkExit::StepFailed,
            WalkExit::Shutdown,
            WalkExit::Idle,
            // `code` is the mpv **error** code slot, not the end-file reason:
            // the reason only ever appears in `detail`.
            WalkExit::Failed {
                code: -13,
                detail: "end-of-file reason STOP".to_string(),
            },
        ] {
            assert!(!partial.is_complete(), "{partial:?} is a partial walk");
            let message = walk_exit_error(partial);
            assert!(
                message.contains("stopped early"),
                "the error must say the walk stopped early: {message}"
            );
            assert!(
                message.contains("truncated prefix"),
                "the error must say the cues are a prefix: {message}"
            );
        }
        // The reason names the mechanism, so a log line identifies the cause.
        assert!(walk_exit_error(WalkExit::StepCap).contains("step cap"));
        assert!(walk_exit_error(WalkExit::Timeout).contains("timeout"));
        assert!(walk_exit_error(WalkExit::NoCue).contains("pre-advance"));
        assert!(walk_exit_error(WalkExit::StepFailed).contains("sub-step"));
        assert!(walk_exit_error(WalkExit::Shutdown).contains("shut down"));
        assert!(walk_exit_error(WalkExit::Idle).contains("idle"));
        let failed = walk_exit_error(WalkExit::Failed {
            code: -13,
            detail: "end-of-file reason QUIT".to_string(),
        });
        assert!(
            failed.contains("QUIT") && failed.contains("-13"),
            "an END_FILE failure must name the reason and the code: {failed}"
        );
    }

    #[test]
    fn walk_requires_an_eof_end_file_like_the_decode_loop() {
        // The decode loop already fails anything but END_FILE(reason = EOF)
        // (`only_an_eof_end_file_is_a_completed_decode`). The walk used to end on
        // *any* END_FILE, so a quit / stop / shutdown / redirect mid-walk
        // returned the cues collected so far as a complete track.
        assert_eq!(
            walk_exit_for_observation(
                MPV_EVENT_END_FILE,
                Some((MPV_END_FILE_REASON_EOF, 0)),
                fake_error_string,
                StepDecision::Continue,
            ),
            Some(WalkExit::EndOfTrack),
            "END_FILE(reason=EOF) is the walk's completion proof"
        );

        for (reason, name) in [
            (MPV_END_FILE_REASON_STOP, "STOP"),
            (MPV_END_FILE_REASON_QUIT, "QUIT"),
            (MPV_END_FILE_REASON_ERROR, "ERROR"),
            (MPV_END_FILE_REASON_REDIRECT, "REDIRECT"),
            (99, "UNKNOWN(99)"),
        ] {
            let exit = walk_exit_for_observation(
                MPV_EVENT_END_FILE,
                Some((reason, 0)),
                fake_error_string,
                StepDecision::Continue,
            )
            .expect("END_FILE always yields a walk verdict");
            assert!(
                !exit.is_complete(),
                "END_FILE reason {reason} ({name}) must not end the track"
            );
            assert!(
                matches!(exit, WalkExit::Failed { .. }),
                "reason {name} must map to WalkExit::Failed, got {exit:?}"
            );
            let message = walk_exit_error(exit);
            assert!(
                message.contains(name),
                "the message must name the end-file reason: {message}"
            );
            assert!(
                message.contains("truncated prefix"),
                "the message must say the cues are a prefix: {message}"
            );
        }

        // A negative error code fails whatever the reason says.
        let negative = walk_exit_for_observation(
            MPV_EVENT_END_FILE,
            Some((MPV_END_FILE_REASON_EOF, -13)),
            fake_error_string,
            StepDecision::Continue,
        )
        .expect("END_FILE always yields a walk verdict");
        assert!(!negative.is_complete(), "a negative error code is not EOF");
        assert!(
            walk_exit_error(negative).contains("-13"),
            "the message must carry the mpv error code"
        );

        // An END_FILE without a payload is a failure, never an end of track.
        let payloadless = walk_exit_for_observation(
            MPV_EVENT_END_FILE,
            None,
            fake_error_string,
            StepDecision::Continue,
        )
        .expect("END_FILE always yields a walk verdict");
        assert!(!payloadless.is_complete());
        let payloadless_message = walk_exit_error(payloadless);
        assert!(
            payloadless_message.contains("no payload"),
            "got: {payloadless_message}"
        );

        // An event verdict is never overridden by the step decision.
        assert_eq!(
            walk_exit_for_observation(
                MPV_EVENT_SHUTDOWN,
                None,
                fake_error_string,
                StepDecision::Stop {
                    end: TrackEnd::EofReached
                },
            ),
            Some(WalkExit::Shutdown)
        );
    }

    #[test]
    fn only_an_eof_stepped_stop_is_a_proven_end_of_track() {
        // `eof-reached` is proof and maps to `EndOfTrack`.
        assert_eq!(
            walk_exit_for_observation(
                MPV_EVENT_NONE,
                None,
                fake_error_string,
                StepDecision::Stop {
                    end: TrackEnd::EofReached
                },
            ),
            Some(WalkExit::EndOfTrack)
        );
        // The stall / at-end heuristics are the *inferred* end: they must not
        // masquerade as `EndOfTrack`, but they must still complete the walk
        // (a paused walk never raises `eof-reached`, so refusing them would
        // discard the entire cue list).
        for (end, reason) in [
            (TrackEnd::Stalled, "stalled"),
            (TrackEnd::AtEndFrozen, "at-end-frozen"),
        ] {
            let exit = walk_exit_for_observation(
                MPV_EVENT_NONE,
                None,
                fake_error_string,
                StepDecision::Stop { end },
            )
            .expect("a stepped stop always yields a verdict");
            assert_eq!(
                exit,
                WalkExit::HeuristicEnd { reason },
                "{end:?} must stay distinguishable from a proven end"
            );
            assert_ne!(exit, WalkExit::EndOfTrack);
            assert!(
                exit.is_complete(),
                "{end:?} still completes the walk (is_complete == true)"
            );
        }
    }

    #[test]
    fn an_eof_reached_step_still_ends_the_walk() {
        // `eof-reached = yes` is the walk's second completion proof (a run off
        // the end of the track); tightening END_FILE must not have disabled it.
        let stop = decide_step(StepObservation {
            eof_reached: true,
            same_start_streak: 0,
            advanced: false,
            at_end_frozen: false,
        });
        assert_eq!(
            stop,
            StepDecision::Stop {
                end: TrackEnd::EofReached
            }
        );
        assert_eq!(
            walk_exit_for_observation(MPV_EVENT_NONE, None, fake_error_string, stop),
            Some(WalkExit::EndOfTrack),
            "eof-reached still completes the walk"
        );
        // The same iteration without `eof-reached` keeps walking: no event and
        // no completion signal is not a verdict.
        assert_eq!(
            walk_exit_for_observation(
                MPV_EVENT_NONE,
                None,
                fake_error_string,
                StepDecision::Continue,
            ),
            None
        );
        // A deprecated tick (14) also carries no verdict either way.
        assert_eq!(
            walk_exit_for_observation(
                MPV_EVENT_TICK,
                None,
                fake_error_string,
                StepDecision::Continue,
            ),
            None
        );
    }

    #[test]
    fn an_mpv_shutdown_is_not_an_end_of_track() {
        // mpv fires SHUTDOWN when the handle is destroyed, not when a file ends.
        // Treating it as EndOfTrack returned whatever prefix the walk had
        // collected as a complete track; it must be an error instead.
        assert!(!WalkExit::Shutdown.is_complete());
        let message = walk_exit_error(WalkExit::Shutdown);
        assert!(
            message.contains("stopped early") && message.contains("shut down"),
            "got: {message}"
        );
        assert!(
            message.contains("truncated prefix"),
            "the error must say the cues are a prefix: {message}"
        );
    }

    /// Stand-in for `mpv_error_string` so END_FILE classification is testable
    /// without libmpv.
    unsafe extern "C" fn fake_error_string(_code: c_int) -> *const c_char {
        c"test-error".as_ptr()
    }

    /// `MPV_EVENT_TICK` = 14 (client.h, deprecated). Declared in the test only:
    /// the extractor must never treat a tick as anything.
    const MPV_EVENT_TICK: c_int = 14;

    #[test]
    fn event_and_reason_ids_match_client_h() {
        // Copied from mpv v0.42.0 `include/mpv/client.h`. `MPV_EVENT_SHUTDOWN`
        // was 14 (the deprecated TICK) for a while, which made the decode loop
        // ignore the real shutdown and wait out its 10-minute timeout, and made
        // the cue walk abort a healthy walk on a tick. Pinning the numbers here
        // keeps that mistake from coming back unnoticed.
        assert_eq!(MPV_EVENT_NONE, 0, "MPV_EVENT_NONE");
        assert_eq!(MPV_EVENT_SHUTDOWN, 1, "MPV_EVENT_SHUTDOWN");
        assert_eq!(MPV_EVENT_END_FILE, 7, "MPV_EVENT_END_FILE");
        assert_eq!(MPV_EVENT_IDLE, 11, "MPV_EVENT_IDLE");
        assert_eq!(MPV_EVENT_TICK, 14, "MPV_EVENT_TICK (deprecated)");
        assert_ne!(MPV_EVENT_SHUTDOWN, MPV_EVENT_TICK, "1 is not the tick");

        assert_eq!(MPV_END_FILE_REASON_EOF, 0, "MPV_END_FILE_REASON_EOF");
        assert_eq!(MPV_END_FILE_REASON_STOP, 2, "MPV_END_FILE_REASON_STOP");
        assert_eq!(MPV_END_FILE_REASON_QUIT, 3, "MPV_END_FILE_REASON_QUIT");
        assert_eq!(MPV_END_FILE_REASON_ERROR, 4, "MPV_END_FILE_REASON_ERROR");
        assert_eq!(MPV_END_FILE_REASON_REDIRECT, 5, "MPV_END_FILE_REASON_REDIRECT");

        // The names are what the failure message shows for a partial decode.
        assert_eq!(end_file_reason_name(MPV_END_FILE_REASON_EOF), "EOF");
        assert_eq!(end_file_reason_name(MPV_END_FILE_REASON_STOP), "STOP");
        assert_eq!(end_file_reason_name(MPV_END_FILE_REASON_QUIT), "QUIT");
        assert_eq!(end_file_reason_name(MPV_END_FILE_REASON_ERROR), "ERROR");
        assert_eq!(end_file_reason_name(MPV_END_FILE_REASON_REDIRECT), "REDIRECT");
        assert_eq!(end_file_reason_name(99), "UNKNOWN(99)");
    }

    #[test]
    fn the_extraction_loops_act_on_id_one_and_ignore_a_tick() {
        // One id → outcome table shared by both loops.
        for (id, expected) in [
            (0, WatchedEvent::Ignored),  // MPV_EVENT_NONE
            (1, WatchedEvent::Shutdown), // MPV_EVENT_SHUTDOWN
            (6, WatchedEvent::Ignored),  // MPV_EVENT_START_FILE
            (7, WatchedEvent::EndFile),  // MPV_EVENT_END_FILE
            (8, WatchedEvent::Ignored),  // MPV_EVENT_FILE_LOADED
            (11, WatchedEvent::Idle),    // MPV_EVENT_IDLE
            (14, WatchedEvent::Ignored), // MPV_EVENT_TICK (deprecated)
            (22, WatchedEvent::Ignored), // MPV_EVENT_PROPERTY_CHANGE
        ] {
            assert_eq!(classify_event(id), expected, "event id {id}");
        }
    }

    #[test]
    fn a_shutdown_ends_the_decode_loop_and_a_tick_changes_nothing() {
        // `wait_decode_end`: id 1 must stop the loop as Shutdown. With the old
        // constant (14) it never matched and the loop spun until
        // DECODE_TIMEOUT_SECS while the decode was already dead.
        let shutdown = decode_exit_for_event(MPV_EVENT_SHUTDOWN, None, fake_error_string)
            .expect("SHUTDOWN yields a verdict");
        assert_eq!(shutdown, DecodeExit::Shutdown);
        assert!(!shutdown.is_complete());

        // A tick (14) must produce no verdict at all — the loop keeps waiting.
        assert_eq!(decode_exit_for_event(MPV_EVENT_TICK, None, fake_error_string), None);
        assert_eq!(decode_exit_for_event(0, None, fake_error_string), None);

        // END_FILE without a payload is a failure, never a completed decode.
        let payloadless = decode_exit_for_event(MPV_EVENT_END_FILE, None, fake_error_string)
            .expect("END_FILE always yields a verdict");
        assert!(!payloadless.is_complete());
        assert!(
            payloadless.error().contains("no payload"),
            "got: {}",
            payloadless.error()
        );

        // END_FILE carrying an EOF payload completes.
        assert_eq!(
            decode_exit_for_event(MPV_EVENT_END_FILE, Some((0, 0)), fake_error_string),
            Some(DecodeExit::EndFile)
        );
    }

    #[test]
    fn idle_never_proves_completion() {
        // client.h: IDLE means "playback was idle", i.e. no file is playing, and
        // it is not guaranteed to be sent at start-up either — so it cannot
        // prove the decode reached the end of the file.
        let idle = decode_exit_for_event(MPV_EVENT_IDLE, None, fake_error_string)
            .expect("IDLE ends the decode loop");
        assert_eq!(idle, DecodeExit::Idle);
        assert!(!idle.is_complete(), "IDLE is not a completed decode");
        assert!(idle.error().contains("idle"), "got: {}", idle.error());
        assert!(require_complete_decode(idle).is_err());

        // The cue walk turns the same event into a failure, never EndOfTrack.
        assert_eq!(classify_event(MPV_EVENT_IDLE), WatchedEvent::Idle);
        assert!(!WalkExit::Idle.is_complete(), "IDLE is not an end of track");
        assert!(walk_exit_error(WalkExit::Idle).contains("idle"));
    }

    #[test]
    fn only_an_eof_end_file_is_a_completed_decode() {
        // EOF (0) with a non-negative error code is the **only** completion
        // proof.
        assert_eq!(
            classify_end_file(MPV_END_FILE_REASON_EOF, 0, fake_error_string),
            DecodeExit::EndFile
        );
        assert!(require_complete_decode(classify_end_file(0, 0, fake_error_string)).is_ok());

        // STOP / QUIT / ERROR / REDIRECT / unknown all leave a partial WAV: a
        // quit or shutdown while the pcm AO was writing produces a file whose
        // header and `data` chunk both look valid.
        for (reason, name) in [
            (MPV_END_FILE_REASON_STOP, "STOP"),
            (MPV_END_FILE_REASON_QUIT, "QUIT"),
            (MPV_END_FILE_REASON_ERROR, "ERROR"),
            (MPV_END_FILE_REASON_REDIRECT, "REDIRECT"),
            (99, "UNKNOWN(99)"),
        ] {
            let exit = classify_end_file(reason, 0, fake_error_string);
            assert!(
                !exit.is_complete(),
                "reason {reason} ({name}) must not count as a completed decode"
            );
            let message = require_complete_decode(exit)
                .expect_err("a non-EOF end-file must fail the decode")
                .message();
            assert!(
                message.contains(name),
                "the message must name the end-file reason: {message}"
            );
            assert!(
                message.contains("partial decode"),
                "the message must say the output is partial: {message}"
            );
        }

        // A negative error code is a failure whatever the reason says, and the
        // message carries the mpv code plus its `mpv_error_string` text.
        let failed = classify_end_file(MPV_END_FILE_REASON_EOF, -12, fake_error_string);
        assert!(!failed.is_complete(), "a negative error code is not complete");
        let message = require_complete_decode(failed)
            .expect_err("END_FILE with error < 0 must fail the decode")
            .message();
        assert!(
            message.contains("-12") && message.contains("test-error"),
            "the message must carry the mpv code and its text: {message}"
        );
        assert!(
            message.contains("EOF"),
            "the message must still name the reason: {message}"
        );
        assert!(
            message.contains("partial decode"),
            "the message must say the output is partial: {message}"
        );
    }

    #[test]
    fn an_unknown_duration_makes_the_cue_walk_fail_closed() {
        assert_eq!(require_known_duration(1422.0), Ok(1422.0));
        for bad in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            let detail = require_known_duration(bad)
                .expect_err("a cue walk without a duration cannot prove completeness");
            assert!(
                detail.contains("could not read the media duration"),
                "got: {detail}"
            );
        }
        // `GiveUp` is fatal even when the duration is unknown: there is no way
        // to prove the cached prefix covers the file.
        assert!(cache_give_up_error(300.0, 1422.0).contains("truncate"));
        let unknown = cache_give_up_error(0.0, 0.0);
        assert!(
            unknown.contains("duration is unknown"),
            "an unknown duration must still be an error: {unknown}"
        );
        assert!(
            cache_give_up_error(0.0, 0.0).contains("no cues are returned"),
            "the message must state the outcome"
        );
    }

    #[test]
    fn incomplete_pcm_decode_is_an_error() {
        assert!(require_complete_decode(DecodeExit::EndFile).is_ok());
        let timeout = require_complete_decode(DecodeExit::Timeout)
            .expect_err("a timed-out decode is a partial WAV");
        assert!(
            timeout.message().contains("did not complete"),
            "got: {}",
            timeout.message()
        );
        let shutdown = require_complete_decode(DecodeExit::Shutdown)
            .expect_err("a shut-down session is a partial WAV");
        assert!(shutdown.message().contains("shut down"), "got: {}", shutdown.message());
        let idle = require_complete_decode(DecodeExit::Idle)
            .expect_err("an idle session is a partial WAV");
        assert!(idle.message().contains("idle"), "got: {}", idle.message());
    }

    #[test]
    fn decode_pcm_sample_sign_extends_24_bit_signed_pcm() {
        // 24-bit PCM is signed: the top bit is the sign. 0x800000 is the most
        // negative value (-1.0) and 0x7FFFFF the most positive (just under 1.0).
        let cases: [( [u8; 3], f32); 4] = [
            ([0x00, 0x00, 0x80], -1.0),                       // 0x800000
            ([0xFF, 0xFF, 0x7F], 8_388_607.0 / 8_388_608.0),  // 0x7FFFFF
            ([0x00, 0x00, 0x00], 0.0),                        // 0
            ([0xFF, 0xFF, 0xFF], -1.0 / 8_388_608.0),         // -1
        ];
        for (bytes, expected) in cases {
            let sample = decode_pcm_sample(&bytes, 0, false, 3, 24).expect("valid 24-bit sample");
            assert!(
                (sample - expected).abs() < 1e-9,
                "24-bit {bytes:02X?} decoded to {sample}, expected {expected}"
            );
        }
    }

    #[test]
    fn temp_wav_names_are_unique_and_the_file_is_removed_on_drop() {
        let first = TempWav::new();
        let second = TempWav::new();
        assert_ne!(first.path(), second.path(), "two extractions must not share a file");
        let name = first
            .path()
            .file_name()
            .and_then(|name| name.to_str())
            .expect("a valid UTF-8 file name")
            .to_string();
        assert!(
            name.starts_with(&format!("entei-audio-extract-{}-", std::process::id())),
            "got {name}"
        );
        // Both names carry a different sequence number.
        assert_ne!(name, second.path().file_name().unwrap().to_str().unwrap());

        // `Drop` removes the file, which is what keeps the temp dir clean on the
        // `?` early-return paths that used to skip the explicit `remove_file`.
        std::fs::write(first.path(), b"partial").expect("write a temp file");
        assert!(first.path().exists());
        let path = first.path().to_path_buf();
        drop(first);
        assert!(!path.exists(), "TempWav::drop must remove the file");
    }

    #[test]
    fn stream_wav_marks_the_final_chunk_even_on_an_exact_chunk_multiple() {
        // 4 frames at 16 kHz mono 32-bit float = exactly two 2-frame chunks, so
        // the final chunk fills the buffer completely — the case where the old
        // "a short read means EOF" rule left `is_last = false` on the last chunk.
        let path = TempWav::new();
        let samples: Vec<f32> = vec![0.1, 0.2, 0.3, 0.4];
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"RIFF");
        let data_len = (samples.len() * 4) as u32;
        bytes.extend_from_slice(&(36 + data_len).to_le_bytes());
        bytes.extend_from_slice(b"WAVE");
        bytes.extend_from_slice(b"fmt ");
        bytes.extend_from_slice(&16_u32.to_le_bytes());
        bytes.extend_from_slice(&3_u16.to_le_bytes()); // IEEE float
        bytes.extend_from_slice(&1_u16.to_le_bytes()); // mono
        bytes.extend_from_slice(&16_000_u32.to_le_bytes());
        bytes.extend_from_slice(&(16_000_u32 * 4).to_le_bytes());
        bytes.extend_from_slice(&4_u16.to_le_bytes());
        bytes.extend_from_slice(&32_u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&data_len.to_le_bytes());
        for sample in &samples {
            bytes.extend_from_slice(&sample.to_bits().to_le_bytes());
        }
        std::fs::write(path.path(), &bytes).expect("write the wav fixture");

        let mut chunks: Vec<AudioChunk> = Vec::new();
        stream_wav_frames(path.path(), 2, &mut |chunk| {
            chunks.push(chunk);
            Ok(())
        })
        .expect("stream the fixture");

        assert_eq!(chunks.len(), 2, "two 2-frame chunks");
        assert!(!chunks[0].is_last, "the first chunk is never last");
        assert!(chunks[1].is_last, "the exact-multiple final chunk must be flagged");
        assert_eq!(chunks[1].start_sec, 2.0 / 16_000.0);
        // A single-chunk file is flagged too.
        let mut single: Vec<AudioChunk> = Vec::new();
        stream_wav_frames(path.path(), 4, &mut |chunk| {
            single.push(chunk);
            Ok(())
        })
        .expect("stream the fixture as one chunk");
        assert_eq!(single.len(), 1);
        assert!(single[0].is_last);
    }

    /// Build a mono 16 kHz f32 WAV whose RIFF header declares
    /// `declared_data_len` bytes and whose body holds `samples`, optionally
    /// followed by a trailer that must be ignored by the reader.
    fn mono_float_wav(samples: &[f32], declared_data_len: u32, trailer: &[u8]) -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&(36 + declared_data_len).to_le_bytes());
        bytes.extend_from_slice(b"WAVE");
        bytes.extend_from_slice(b"fmt ");
        bytes.extend_from_slice(&16_u32.to_le_bytes());
        bytes.extend_from_slice(&3_u16.to_le_bytes()); // IEEE float
        bytes.extend_from_slice(&1_u16.to_le_bytes()); // mono
        bytes.extend_from_slice(&16_000_u32.to_le_bytes());
        bytes.extend_from_slice(&(16_000_u32 * 4).to_le_bytes());
        bytes.extend_from_slice(&4_u16.to_le_bytes());
        bytes.extend_from_slice(&32_u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&declared_data_len.to_le_bytes());
        for sample in samples {
            bytes.extend_from_slice(&sample.to_bits().to_le_bytes());
        }
        bytes.extend_from_slice(trailer);
        bytes
    }

    #[test]
    fn stream_wav_rejects_a_data_chunk_shorter_than_declared() {
        // The header promises 16 bytes (4 frames) but only 8 bytes (2 frames)
        // are on disk: exactly what a truncated decode leaves behind, and the
        // header still looks valid. Reading to physical EOF would report 2
        // frames as a successful extraction.
        let path = TempWav::new();
        let bytes = mono_float_wav(&[0.1, 0.2], 16, &[]);
        std::fs::write(path.path(), &bytes).expect("write the truncated fixture");

        let mut seen = 0usize;
        let err = stream_wav_frames(path.path(), 4, &mut |_| {
            seen += 1;
            Ok(())
        })
        .expect_err("a data chunk shorter than declared is a truncated decode");
        assert!(
            err.message().contains("truncated"),
            "got: {}",
            err.message()
        );
        assert!(
            err.message().contains("8 of 16"),
            "the message must state the shortfall: {}",
            err.message()
        );
        // The consumer still sees the frames that WERE readable, but the call
        // ends in an error, so no caller can mistake the result for a complete
        // decode.
        assert_eq!(seen, 1, "the readable prefix is flushed before the failure");
    }

    #[test]
    fn stream_wav_ignores_chunks_after_the_data_chunk() {
        // `data` declares 16 bytes (4 frames); a LIST chunk follows it. The
        // trailing bytes are metadata, not samples, so they must not be decoded
        // and must not make the read look long.
        let path = TempWav::new();
        let mut trailer = Vec::new();
        trailer.extend_from_slice(b"LIST");
        trailer.extend_from_slice(&4_u32.to_le_bytes());
        trailer.extend_from_slice(b"INFO");
        let bytes = mono_float_wav(&[0.1, 0.2, 0.3, 0.4], 16, &trailer);
        std::fs::write(path.path(), &bytes).expect("write the fixture with a trailer");

        let mut chunks: Vec<AudioChunk> = Vec::new();
        stream_wav_frames(path.path(), 4, &mut |chunk| {
            chunks.push(chunk);
            Ok(())
        })
        .expect("stream the trailer fixture");

        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].samples.len(), 4, "only the data chunk is decoded");
        assert!(chunks[0].is_last);
        assert!((chunks[0].samples[3] - 0.4).abs() < 1e-6);
    }

    #[test]
    fn stream_wav_rejects_a_data_chunk_that_is_not_whole_frames() {
        let path = TempWav::new();
        // 10 bytes cannot be a whole number of 4-byte mono f32 frames.
        let bytes = mono_float_wav(&[0.1, 0.2, 0.3], 10, &[]);
        std::fs::write(path.path(), &bytes).expect("write the malformed fixture");
        let err = stream_wav_frames(path.path(), 4, &mut |_| Ok(()))
            .expect_err("a partial frame means the sample count is ambiguous");
        assert!(
            err.message().contains("whole number of"),
            "got: {}",
            err.message()
        );
    }

    #[test]
    fn zero_chunk_length_is_rejected() {
        let path = TempWav::new();
        let err = stream_wav_frames(path.path(), 0, &mut |_| Ok(()))
            .expect_err("max_frames = 0 cannot produce a chunk");
        assert!(
            err.message().contains("max_frames must be > 0"),
            "got: {}",
            err.message()
        );
    }

    #[test]
    fn an_empty_window_list_is_an_error() {
        // Returned before the track is resolved: an empty request is a caller
        // bug, and `Ok(())` would read as "the track has nothing to sample",
        // silently disabling the sync evidence.
        let err = extract_audio_windows("unused-media.mkv", None, &[], &mut |_| Ok(()))
            .expect_err("an empty window list must fail");
        assert!(err.contains("no audio windows requested"), "got: {err}");
    }

    #[test]
    fn probe_shape_needs_both_a_samplerate_and_a_channel_count() {
        assert!(require_audio_probe_shape(48_000, 2).is_ok());
        assert!(require_audio_probe_shape(16_000, 1).is_ok());
        let no_channels = require_audio_probe_shape(48_000, 0)
            .expect_err("channels = 0 is not a usable audio shape")
            .message();
        assert!(
            no_channels.contains("channel-count 0"),
            "got: {no_channels}"
        );
        assert!(require_audio_probe_shape(0, 2).is_err());
        assert!(require_audio_probe_shape(0, 0).is_err());
        // The poll loop keeps waiting until BOTH fields are populated.
        assert!(!audio_probe_shape_is_known(48_000, 0));
        assert!(!audio_probe_shape_is_known(0, 2));
        assert!(audio_probe_shape_is_known(48_000, 2));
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
    fn parse_wav_requires_32_bit_float_samples() {
        // A float tag with a 16-bit `bits_per_sample` is not a valid WAV, but
        // `decode_pcm_sample` reads 4 bytes per float sample regardless: every
        // frame boundary would be wrong and the garbage would still come back
        // as `Ok`. Reject it at the header instead.
        let mut bytes = mono_float_wav(&[0.1, 0.2], 8, &[]);
        // `fmt ` payload layout: format@20, channels@22, rate@24, byte rate@28,
        // block align@32, bits per sample@34.
        bytes[32..34].copy_from_slice(&2_u16.to_le_bytes()); // block align
        bytes[34..36].copy_from_slice(&16_u16.to_le_bytes()); // bits per sample
        let err = parse_wav_header(&bytes)
            .err()
            .expect("a float WAV must be 32-bit");
        let message = err.message();
        assert!(message.contains("IEEE_FLOAT"), "got: {message}");
        assert!(message.contains("32-bit"), "got: {message}");
        // The 32-bit float header the fixture actually writes still parses.
        assert!(parse_wav_header(&mono_float_wav(&[0.1], 4, &[])).is_ok());
    }

    #[test]
    fn parse_wav_to_16k_mono_rejects_a_truncated_data_chunk() {
        // The header declares 16 bytes (4 frames) but only 12 bytes (3 frames)
        // are present: a decode cut short on disk, whose header still looks
        // valid. The clamped `data_len` (12) must not be accepted as a complete
        // 3-frame clip.
        let bytes = mono_float_wav(&[0.1, 0.2, 0.3], 16, &[]);
        let err = parse_wav_to_16k_mono(&bytes)
            .expect_err("a data chunk shorter than declared is a truncated decode");
        let message = err.message();
        assert!(message.contains("truncated"), "got: {message}");
        assert!(
            message.contains("declares 16 bytes") && message.contains("only 12"),
            "the message must state the declared and the readable length: {message}"
        );
    }

    #[test]
    fn parse_wav_to_16k_mono_accepts_a_complete_data_chunk() {
        // 4 frames declared and 4 frames present, followed by a LIST chunk: the
        // truncation guard must not fire, and the trailing metadata must stay
        // undecoded.
        let mut trailer = Vec::new();
        trailer.extend_from_slice(b"LIST");
        trailer.extend_from_slice(&4_u32.to_le_bytes());
        trailer.extend_from_slice(b"INFO");
        let bytes = mono_float_wav(&[0.1, 0.2, 0.3, 0.4], 16, &trailer);
        let pcm = parse_wav_to_16k_mono(&bytes).expect("a complete data chunk decodes");
        assert_eq!(pcm.sample_rate, 16_000);
        assert_eq!(pcm.samples.len(), 4, "only the data chunk is decoded");
        assert!((pcm.samples[3] - 0.4).abs() < 1e-6);
    }

    #[test]
    fn downsample_passthrough_at_target_rate() {
        let mut samples = vec![0.1_f32, 0.2, 0.3];
        downsample_to_16k_in_place(&mut samples, 16_000);
        assert_eq!(samples.len(), 3);
        assert_eq!(samples[0], 0.1);
        assert_eq!(samples[2], 0.3);
    }

    #[test]
    fn downsample_decimates_higher_rates() {
        // 48 kHz -> 16 kHz is a factor of 3. Decimation happens in place, so the
        // allocation is reused and truncated to the output length.
        let mut samples: Vec<f32> = (0..30).map(|i| i as f32).collect();
        downsample_to_16k_in_place(&mut samples, 48_000);
        assert_eq!(samples.len(), 10);
        assert_eq!(samples[0], 0.0);
        assert_eq!(samples[1], 3.0);
        assert_eq!(samples[9], 27.0);
    }
}
