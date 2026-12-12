//! `tauri-plugin-subtitles`
//!
//! Native subtitle parsing, media filename parsing and LazySync offset
//! estimation for Entei.
//!
//! The three commands are pure functions that used to run on the browser
//! main thread:
//!
//! - `subtitles_parse(content, format)` — SRT / VTT / ASS parsing.
//! - `subtitles_parse_filename(name)` — media filename → `{ title, episode }`.
//! - `subtitles_estimate_lazy_sync(ref_cues, drift_cues)` — prefix consensus
//!   offset estimation between a user subtitle track and an embedded
//!   reference track.
//! - `jimaku_sync_to_reference(drift_cues, ref_cues)` — warp a drift track
//!   onto a known-good reference track (subtitle-to-subtitle sync).
//! - `jimaku_sync_to_audio(drift_cues, pcm_f32le, sample_rate)` — warp a
//!   drift track onto speech detected in decoded mono PCM
//!   (subtitle-to-audio sync).
//!
//! The two sync commands replace the retired WASM subtitle-sync path. They
//! reuse the alignment + voice-activity engine imported into
//! [`jimaku_sync`], so their numeric output matches what the WASM build
//! produced for the same input.
//!
//! Every command runs the CPU-bound work on the blocking thread pool through
//! `tauri::async_runtime::spawn_blocking`, so neither the webview's
//! JavaScript thread nor the Tauri event loop has to wait for the parse.
//!
//! The parsing logic is a direct port of the TypeScript implementation
//! (`apps/web/src/features/player/subtitle-reader.ts`,
//! `filename-parser.ts`, `lazy-sync.ts`) and produces identical results, so
//! the two implementations can be swapped without a behaviour change.

mod filename;
mod lazy_sync;
mod parser;
pub mod jimaku_sync;

// Desktop-only: the mpv PCM extractor resolves `libmpv-2.dll` / `libmpv.so` at
// runtime, which only exists on desktop (Android owns its own Kotlin mpv). The
// file-based sync command uses the **window-sampling** extractor
// (`extract_audio_windows`) so decode cost is proportional to the sampled
// windows, not the media duration; the streaming and whole-file extractors
// remain available to other callers.
#[cfg(not(target_os = "android"))]
pub use tauri_plugin_mpv::extract::extract_audio_pcm_blocking;

pub use filename::{parse_filename, ParsedMediaName};
pub use lazy_sync::{
    estimate_lazy_sync_offset, estimate_offset_ms, shift_cues_by_offset, OffsetEstimate,
};
pub use parser::{
    detect_format, parse_subtitles, SubtitleCue, SubtitleError, SubtitleParseResult,
};

use tauri::plugin::{Builder, TauriPlugin};
use tauri::{AppHandle, Emitter, Runtime};

// The `Vad` trait must be in scope to call `EnergyVad::detect_with_progress`.
use jimaku_sync::Vad as _;

/// Progress event broadcast to the webview during a subtitle sync. `stage` is
/// `"decode"` (audio decode), `"vad"` (voice detection) or `"align"` (the
/// timing search); `fraction` is in `0.0..=1.0`.
const SUBTITLES_SYNC_PROGRESS_EVENT: &str = "jimaku-sync:progress";

/// The main window label; progress is also sent here directly so a sync keeps
/// the bar moving even if the broadcast is missed (same dual-route emit as the
/// import/export plugins).
const MAIN_WINDOW_LABEL: &str = "main";

/// A sync progress update sent to the webview.
#[derive(Clone, serde::Serialize)]
pub struct SyncProgress {
    /// Which phase is running: `"decode"` (decoding the media's audio), `"vad"`
    /// (voice detection over the decoded audio) or `"align"` (the timing
    /// search).
    pub stage: &'static str,
    /// Completion fraction in `0.0..=1.0`.
    pub fraction: f64,
}

/// A progress sink that forwards updates to the webview, thinned to ~1%
/// steps (and always at 1.0) so a long sync doesn't flood the event channel.
/// Mirrors the throttle the retired WASM binding used.
pub(crate) struct ProgressEmitter<'a, R: Runtime> {
    app: &'a AppHandle<R>,
    last_stage: &'static str,
    last_fraction: f64,
}

impl<'a, R: Runtime> ProgressEmitter<'a, R> {
    fn new(app: &'a AppHandle<R>) -> Self {
        ProgressEmitter {
            app,
            last_stage: "",
            last_fraction: 0.0,
        }
    }

    fn report(&mut self, stage: &'static str, fraction: f64) {
        let fraction = fraction.clamp(0.0, 1.0);
        if stage != self.last_stage
            || fraction >= self.last_fraction + 0.01
            || fraction >= 1.0
        {
            self.last_stage = stage;
            self.last_fraction = fraction;
            let payload = SyncProgress { stage, fraction };
            let _ = self.app.emit(SUBTITLES_SYNC_PROGRESS_EVENT, payload.clone());
            let _ = self
                .app
                .emit_to(MAIN_WINDOW_LABEL, SUBTITLES_SYNC_PROGRESS_EVENT, payload);
        }
    }
}

/// Parse a subtitle file (SRT, VTT or ASS).
///
/// `format` is optional: when it is `None` (or an unknown value) the format
/// is auto-detected from the content, exactly like the TypeScript
/// implementation.
#[tauri::command]
async fn subtitles_parse(
    content: String,
    format: Option<String>,
) -> Result<SubtitleParseResult, String> {
    tauri::async_runtime::spawn_blocking(move || parser::parse_subtitles(&content, format.as_deref()))
        .await
        .map_err(|err| format!("subtitle parse task failed: {err}"))
}

/// Extract `{ title, episode }` from a media file name.
#[tauri::command]
async fn subtitles_parse_filename(name: String) -> Result<ParsedMediaName, String> {
    tauri::async_runtime::spawn_blocking(move || filename::parse_filename(&name))
        .await
        .map_err(|err| format!("filename parse task failed: {err}"))
}

/// Estimate the constant offset (reference − drift) between two subtitle
/// tracks, in seconds.
///
/// Returns `None` when the estimator refuses (fail-closed). `Some(0.0)`
/// means "already in sync" — an offset below 100 ms is sub-frame noise and
/// is reported as zero.
#[tauri::command]
async fn subtitles_estimate_lazy_sync(
    ref_cues: Vec<SubtitleCue>,
    drift_cues: Vec<SubtitleCue>,
) -> Result<Option<f64>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        lazy_sync::estimate_lazy_sync_offset(&ref_cues, &drift_cues)
    })
    .await
    .map_err(|err| format!("lazy sync estimation task failed: {err}"))
}

/// Apply a constant offset (ms) to cues: shift `start` / `end`, clamp
/// negative starts to 0, and drop cues that collapse to a non-positive
/// length. IDs are reindexed by position and order is preserved.
///
/// Equivalent to `shiftCuesByOffset` in
/// `apps/web/src/features/player/lazy-sync.ts`. `offset_ms` is
/// milliseconds; cue times are seconds (same units as the TS version).
#[tauri::command]
async fn subtitles_shift_cues_by_offset(
    cues: Vec<SubtitleCue>,
    offset_ms: i64,
) -> Result<Vec<SubtitleCue>, String> {
    tauri::async_runtime::spawn_blocking(move || lazy_sync::shift_cues_by_offset(&cues, offset_ms))
        .await
        .map_err(|err| format!("shift cues task failed: {err}"))
}

/// The core of subtitle-to-subtitle sync, split out so it can be unit tested
/// without the Tauri test harness (the progress sink is a plain closure here).
///
/// Fails closed on an empty reference: the aligner treats "no reference spans"
/// as "nothing to change" and returns zero offsets, so a missing/empty
/// reference track would report the drift cues as already in sync. That is the
/// same silent success the audio path refuses ("no speech detected"), and the
/// two paths must be symmetric.
///
/// The same asymmetry applies to a reference whose cues all have a **non-positive
/// length** (`start >= end`, e.g. a degenerate `[1.0, 1.0]` cue):
/// [`jimaku_sync::spans_of`] turns each into an empty span, `merge_spans` drops
/// every empty span, and the aligner then returns zero offsets — so the track
/// would come back unchanged as a *successful* sync. Checking only
/// `ref_cues.is_empty()` misses that case, because the cue list is not empty,
/// only its total duration is zero. Empty spans mixed in with real ones stay
/// allowed: `merge_spans` drops them and the real evidence still decides the
/// offset.
pub fn run_sync_to_reference(
    drift_cues: &[SubtitleCue],
    ref_cues: &[SubtitleCue],
    progress: &mut dyn FnMut(f64),
) -> Result<Vec<SubtitleCue>, String> {
    if ref_cues.is_empty() {
        return Err("no reference subtitle cues".to_string());
    }
    let reference = jimaku_sync::spans_of(ref_cues);
    if reference.iter().all(|span| span.is_empty()) {
        return Err("reference cues have no duration".to_string());
    }
    let drift = jimaku_sync::spans_of(drift_cues);
    let alignment = jimaku_sync::best_alignment_with_progress(
        &reference,
        &drift,
        &jimaku_sync::JimakuSyncParams::default(),
        &mut |f| progress(f),
    );
    Ok(jimaku_sync::apply_alignment(drift_cues, &alignment))
}

/// The core of subtitle-to-audio sync, split out so it can be unit tested
/// without the Tauri test harness.
///
/// Speech is detected with the default detector ([`jimaku_sync::EarshotVad`] when
/// the `earshot` feature is on, else [`jimaku_sync::EnergyVad`]) — the same
/// default the retired WASM build used.
pub fn run_sync_to_audio(
    drift_cues: &[SubtitleCue],
    samples: &[f32],
    sample_rate: u32,
    progress: &mut dyn FnMut(f64),
) -> Result<Vec<SubtitleCue>, String> {
    run_sync_to_audio_with_vad(drift_cues, samples, sample_rate, None, progress)
}

/// Like [`run_sync_to_audio`], but lets the caller pick the voice-activity
/// detector: `"energy"` uses [`jimaku_sync::EnergyVad`], anything else (or
/// `None`) uses the default — [`jimaku_sync::EarshotVad`] when the `earshot`
/// feature is on. Mirrors the job-string interpretation of the retired WASM
/// build.
pub fn run_sync_to_audio_with_vad(
    drift_cues: &[SubtitleCue],
    samples: &[f32],
    sample_rate: u32,
    vad: Option<&str>,
    progress: &mut dyn FnMut(f64),
) -> Result<Vec<SubtitleCue>, String> {
    if sample_rate == 0 {
        return Err("sample_rate must be greater than 0".to_string());
    }
    let spans = detect_speech(samples, sample_rate, vad, progress);
    // Fail closed on silence: alignment against an empty reference is not
    // "nothing to change", it is "the evidence needed to sync is missing".
    // Returning the input unchanged here made an audio-less / silent decode look
    // like a successful sync (the file-based path already refuses).
    if spans.is_empty() {
        return Err("no speech detected in the supplied PCM".to_string());
    }
    let drift = jimaku_sync::spans_of(drift_cues);
    let alignment = jimaku_sync::best_alignment_with_progress(
        &spans,
        &drift,
        &jimaku_sync::JimakuSyncParams::default(),
        &mut |f| progress(f),
    );
    Ok(jimaku_sync::apply_alignment(drift_cues, &alignment))
}

/// Detect speech spans in decoded PCM with the requested voice-activity
/// detector. `"energy"` picks [`jimaku_sync::EnergyVad`]; anything else (the
/// default) picks [`jimaku_sync::EarshotVad`] when the `earshot` feature is on.
#[allow(unused_variables)]
fn detect_speech(
    samples: &[f32],
    sample_rate: u32,
    vad: Option<&str>,
    progress: &mut dyn FnMut(f64),
) -> Vec<jimaku_sync::JimakuSyncSpan> {
    #[cfg(feature = "earshot")]
    if vad != Some("energy") {
        return jimaku_sync::EarshotVad::default().detect_with_progress(samples, sample_rate, progress);
    }
    jimaku_sync::EnergyVad::default().detect_with_progress(samples, sample_rate, progress)
}

/// Warp a drift subtitle track onto a known-good reference track's timings
/// (subtitle-to-subtitle sync), returning re-timed cues.
///
/// `text` is preserved verbatim; `id` is reindexed by position. The alignment
/// searches common frame-rate ratios plus a per-cue offset grid — the same
/// engine the retired WASM build used, so results match it for equal input.
///
/// Fails closed when `ref_cues` is empty ("no reference subtitle cues"): with no
/// reference spans the aligner reports zero offsets, which would hand the webview
/// an "already in sync" track that was never synced — the same silent success the
/// audio path refuses with "no speech detected".
#[tauri::command]
async fn jimaku_sync_to_reference<R: Runtime>(
    app: tauri::AppHandle<R>,
    drift_cues: Vec<SubtitleCue>,
    ref_cues: Vec<SubtitleCue>,
) -> Result<Vec<SubtitleCue>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut emit = ProgressEmitter::new(&app);
        run_sync_to_reference(&drift_cues, &ref_cues, &mut |f| emit.report("align", f))
    })
    .await
    .map_err(|err| format!("subtitle sync (reference) task failed: {err}"))
    // spawn_blocking yields `Result<Result<Vec,_>, JoinError>`: flatten the task
    // error and the sync's own error into the command's single `Result`.
    .and_then(std::convert::identity)
}

/// Rebuild mono f32 samples from a little-endian byte buffer.
///
/// Pure so the wire contract is unit-testable. A length that is not a multiple of
/// 4 cannot be a whole number of `f32` frames: `as_chunks` would hand back a
/// remainder that a naive `.0` accessor silently drops, shifting every following
/// sample, so the payload is rejected instead.
fn decode_pcm_f32le(bytes: &[u8]) -> Result<Vec<f32>, String> {
    let (frames, rest) = bytes.as_chunks::<4>();
    if !rest.is_empty() {
        return Err(format!(
            "pcm_f32le length {} is not a multiple of 4 bytes ({} trailing byte(s))",
            bytes.len(),
            rest.len()
        ));
    }
    let mut samples = Vec::with_capacity(frames.len());
    for chunk in frames {
        samples.push(f32::from_le_bytes(*chunk));
    }
    Ok(samples)
}

/// Warp a drift subtitle track onto speech detected in decoded mono PCM
/// (subtitle-to-audio sync), returning re-timed cues.
///
/// `pcm_f32le` is little-endian `f32` mono samples; `sample_rate` is its rate
/// in Hz (must be > 0). Speech is detected with the default detector
/// ([`jimaku_sync::EarshotVad`] when the `earshot` feature is on, else
/// [`jimaku_sync::EnergyVad`]), then the track is warped onto those spans.
/// `vad` optionally forces a detector: `"energy"` uses the energy threshold;
/// `None`/`""`/`"earshot"` use the default.
#[tauri::command]
async fn jimaku_sync_to_audio<R: Runtime>(
    app: tauri::AppHandle<R>,
    drift_cues: Vec<SubtitleCue>,
    pcm_f32le: Vec<u8>,
    sample_rate: u32,
    vad: Option<String>,
) -> Result<Vec<SubtitleCue>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let samples = decode_pcm_f32le(&pcm_f32le)?;
        // An empty string means "use the default", same as absent.
        let vad = vad.filter(|v| !v.is_empty());
        let mut emit = ProgressEmitter::new(&app);
        // The core reports bare fractions for both the VAD and the align phase;
        // `run_sync_to_audio` runs them back-to-back, so the first `1.0` hands
        // off from `vad` to `align`.
        let stage = std::cell::Cell::new("vad");
        run_sync_to_audio_with_vad(&drift_cues, &samples, sample_rate, vad.as_deref(), &mut |f| {
            if stage.get() == "vad" && f >= 1.0 {
                stage.set("align");
                // The VAD's closing `1.0` belongs to `vad`, and the align phase
                // must OPEN at `0.0`. Reporting the handoff as `align 1.0` made
                // `ProgressEmitter` record a completed align phase, so every
                // real align fraction after it was throttled away and the bar
                // sat at 100 % for the whole search.
                emit.report("vad", 1.0);
                emit.report("align", 0.0);
                return;
            }
            emit.report(stage.get(), f)
        })
    })
    .await
    // spawn_blocking yields `Result<Result<Vec,_>, JoinError>`: the outer error is
    // the task failing to run, the inner is the sync's own error. Flatten both
    // into the command's single `Result<Vec<SubtitleCue>, String>`.
    .map_err(|err| format!("subtitle sync (audio) task failed: {err}"))
    .and_then(std::convert::identity)
}

/// The core of file-based subtitle-to-audio sync.
///
/// `decode` yields the media's 16 kHz mono PCM for a local path. Keeping it a
/// parameter lets the real command pass the libmpv extractor while a unit test
/// passes synthetic samples — no MKV or libmpv needed to exercise the
/// pipeline. The result is the warp-applied cue list only: the PCM stays on
/// the Rust side and is never serialized back to the webview.
#[cfg(not(target_os = "android"))]
pub fn run_sync_to_audio_from_file<F>(
    path: &str,
    drift_cues: &[SubtitleCue],
    track_id: Option<i64>,
    vad: Option<&str>,
    progress: &mut dyn FnMut(&'static str, f64),
    decode: F,
) -> Result<Vec<SubtitleCue>, String>
where
    F: FnOnce(&str, Option<i64>) -> Result<tauri_plugin_mpv::extract::AudioPcm, String>,
{
    let pcm = decode(path, track_id)?;
    progress("vad", 0.0);
    let stage = std::cell::Cell::new("vad");
    run_sync_to_audio_with_vad(drift_cues, &pcm.samples, pcm.sample_rate, vad, &mut |f| {
        if stage.get() == "vad" && f >= 1.0 {
            stage.set("align");
            // The VAD's closing `1.0` is `vad`'s, not align's, and the align
            // phase opens at `0.0` — reporting the handoff as `align 1.0` made
            // the webview emitter record a finished align phase and throttle
            // away every real align fraction (the bar stuck at 100 %).
            progress("vad", 1.0);
            progress("align", 0.0);
            return;
        }
        progress(stage.get(), f)
    })
}

/// Per-window speech probe length, in seconds. Window-sampled sync decodes
/// head / middle / tail windows of this length ([`SYNC_PROBE_SECS`] × 3 ≈
/// 9 minutes of audio) so the decode cost is flat in the media duration — a
/// 4-hour film costs the same as a 24-minute episode. Windows are decoded one
/// at a time, and one window's peak footprint is its decoded WAV bytes plus the
/// mono f32 it decodes into (≈ 11.5 MB + ≈ 11.5 MB at 16 kHz mono f32, see
/// [`tauri_plugin_mpv::extract::extract_audio_windows`]); nothing is held for
/// the whole duration.
///
/// Desktop-only, like every consumer of the windowed pipeline: Android has no
/// Rust-side libmpv, so the constant would be dead code there.
#[cfg(not(target_os = "android"))]
const SYNC_PROBE_SECS: f64 = 180.0;

/// Margin trimmed from each side of a window before its cues count as offset
/// evidence, in seconds. Cues touching a window's edge can bias the estimate
/// (their speech counterpart may lie outside the decoded window), so only
/// cues fully inside `[start + margin, end − margin]` participate.
/// Desktop-only (see [`SYNC_PROBE_SECS`]).
#[cfg(not(target_os = "android"))]
const SYNC_WINDOW_MARGIN_SECS: f64 = 60.0;

/// The margin trimmed from each side of a `length_sec` window, in seconds.
///
/// Three regimes, chosen so that every existing expectation survives:
///
/// - `length <= 2 × margin_secs` (`length <= 120 s`) → `length / 4`. The core is
///   then half the window (`length / 2`), so a short window keeps a core instead
///   of being trimmed away entirely (40 s → 10 s margin, 20 s core; 120 s →
///   30 s / 60 s).
/// - `length >= 3 × margin_secs` (`length >= 180 s`) → `margin_secs`. This is the
///   **180 s probe window** ([`SYNC_PROBE_SECS`]) and every longer window,
///   including the 3-window layout of media `>= 540 s`, so the production default
///   keeps its full 60 s margin and the evidence real media is estimated from
///   does not move. It is *not* every window a real file can produce:
///   [`tauri_plugin_mpv::extract::sync_windows`] hands media shorter than
///   `3 × probe` (`< 540 s`) to the aligner as **one whole-file window**, so the
///   `180 s ≤ length < 540 s` whole-file window lands here with the fixed margin
///   (see the next bullet for the band just below it).
/// - in between (strictly `2 × margin_secs < length < 3 × margin_secs`, i.e.
///   `120 s < length < 180 s`) → a linear ramp `length / 2 − margin_secs / 2`: the
///   only transition that is continuous at both ends (30 s at 120 s, 60 s at
///   180 s) and keeps the core non-empty throughout (its width stays 60 s). The
///   `length == 120 s` boundary itself matches both formulas (30 s), so it is
///   harmless that the first branch claims it. This
///   band is where the window is too long for `length / 4` and too short for the
///   fixed margin; no 180 s probe window lands there, but a whole-file window of a
///   `120 s < length < 180 s` file does (all of its margins are `< 60 s`), so it
///   is a real path, not only a hand-over zone.
///
/// Continuity is the point. The earlier `length <= 2 × margin ? length / 4 :
/// margin` branch jumped at 120 s: 119.99 s trimmed 29.9975 s (core 59.995 s)
/// while 120.01 s trimmed the full 60 s (core 0.01 s). A 120.01 s clip is
/// delivered as a **single** whole-file window, so its core collapsed to
/// nothing, every cue and span fell out, and the estimate dropped to the
/// untrimmed [`EstimationEvidence::Full`] fallback. `window_margin` has no such
/// edge: it is continuous and monotone non-decreasing in `length`.
/// Pure function, unit-tested without libmpv.
#[cfg(not(target_os = "android"))]
fn window_margin(length_sec: f64, margin_secs: f64) -> f64 {
    let length = length_sec.max(0.0);
    if length <= 2.0 * margin_secs {
        length / 4.0
    } else if length >= 3.0 * margin_secs {
        margin_secs
    } else {
        length / 2.0 - margin_secs / 2.0
    }
}

/// The window's **voting core**: the window trimmed by
/// [`window_margin`] on both sides, i.e. the absolute time range `(from, to)`
/// whose speech and cues can both be trusted to lie inside the decoded window.
/// Pure function, unit-tested without libmpv.
#[cfg(not(target_os = "android"))]
fn window_core(window: &tauri_plugin_mpv::extract::AudioWindow, margin_secs: f64) -> (f64, f64) {
    let length = window.length_sec.max(0.0);
    let margin = window_margin(length, margin_secs);
    (
        window.start_sec + margin,
        window.start_sec + length - margin,
    )
}

/// Keep cues **fully inside** the trimmed window so edges don't bias the
/// offset estimate: only cues with `start ≥ window.start + margin` and
/// `end ≤ window.end − margin` survive. Pure function, unit-tested without
/// libmpv.
#[cfg(not(target_os = "android"))]
fn cues_within_window(
    cues: &[SubtitleCue],
    window: &tauri_plugin_mpv::extract::AudioWindow,
    margin_secs: f64,
) -> Vec<SubtitleCue> {
    let (from, to) = window_core(window, margin_secs);
    cues.iter()
        .filter(|cue| cue.start >= from && cue.end <= to && cue.end > cue.start)
        .cloned()
        .collect()
}

/// Keep reference speech spans **fully inside** the window's voting core — the
/// symmetric counterpart of [`cues_within_window`].
///
/// Only cues fully inside the trimmed window may vote, so only speech fully
/// inside that same trimmed range may be voted *for*. Without this asymmetry the
/// reference keeps long spans that merely reach into the margin (an OP/ED music
/// block, a cue stretched by a slide), and those spans are unmatched evidence
/// that a block of cues can be slid *into* — while thinning the voting cue set
/// (`cues_within_window`) lowers the score at the true offset. Measured on real
/// media with the untrimmed reference, the global offset was pulled to
/// +55.76 s (Yani Neko - 01) and −34.26 s (Akane-banashi - 02) where the true
/// offset is ≈ 0 s; trimming the reference to the core returns both to within
/// 0.1 s. Pure function, unit-tested without libmpv.
#[cfg(not(target_os = "android"))]
fn spans_within_window(
    spans: &[jimaku_sync::JimakuSyncSpan],
    window: &tauri_plugin_mpv::extract::AudioWindow,
    margin_secs: f64,
) -> Vec<jimaku_sync::JimakuSyncSpan> {
    let (from, to) = window_core(window, margin_secs);
    spans
        .iter()
        .copied()
        .filter(|span| {
            let (start, end) = (span.start as f64 / 1000.0, span.end as f64 / 1000.0);
            start >= from && end <= to
        })
        .collect()
}

/// Reference speech spans and the drift cues they are matched against, at
/// **one** trim scope.
///
/// The pair must always be built at one scope: a cue set trimmed to the windows'
/// voting cores scored against whole-timeline speech (or the reverse) is exactly
/// the asymmetry that pulled a real estimate to +55.76 s, because the untrimmed
/// side keeps unmatched evidence a block of cues can be slid *into*.
///
/// The scope and its payload are **the same variant**, so a ``Core`` span set
/// paired with whole-track cues is not expressible at all — an earlier plain
/// struct with a separate `scope` field only made that mix a convention. The
/// pair can only be produced by [`estimation_evidence`], and it never leaves the
/// type again: [`EstimationEvidence::align`] consumes it and returns only the
/// resulting warp. There is deliberately **no** `into_parts` — an accessor that
/// handed back `(spans, cues)` would let a caller re-pair one variant's spans
/// with another's cues, i.e. the mix the type exists to forbid.
#[cfg(not(target_os = "android"))]
#[derive(Debug)]
enum EstimationEvidence {
    /// Spans and cues both restricted to each window's voting core.
    Core {
        spans: Vec<jimaku_sync::JimakuSyncSpan>,
        cues: Vec<SubtitleCue>,
    },
    /// Spans and cues both whole-timeline (no trim at all).
    Full {
        spans: Vec<jimaku_sync::JimakuSyncSpan>,
        cues: Vec<SubtitleCue>,
    },
}

#[cfg(not(target_os = "android"))]
impl EstimationEvidence {
    /// The name used in the `jimaku_sync_estimate_source` trace line.
    fn scope_name(&self) -> &'static str {
        match self {
            EstimationEvidence::Core { .. } => "core",
            EstimationEvidence::Full { .. } => "full",
        }
    }

    /// Align the pair and hand back **only** the resulting warp.
    ///
    /// The two halves are moved straight into [`jimaku_sync::best_alignment_with_progress`]
    /// inside this method, so no caller can hold one half against another
    /// variant's half: the same-variant guarantee is enforced at construction
    /// *and* stays unbroken afterwards, because there is nothing to take apart.
    ///
    /// Fails closed when the evidence holds no speech at all — an empty reference
    /// makes the aligner report zero offsets, which would look like a successful
    /// "already in sync" warp.
    fn align(
        self,
        progress: &mut dyn FnMut(f64),
    ) -> Result<jimaku_sync::JimakuSyncAlignment, String> {
        let (spans, cues) = match self {
            EstimationEvidence::Core { spans, cues }
            | EstimationEvidence::Full { spans, cues } => (spans, cues),
        };
        if spans.is_empty() {
            return Err("no speech detected in the sampled audio windows".to_string());
        }
        let drift = jimaku_sync::spans_of(&cues);
        Ok(jimaku_sync::best_alignment_with_progress(
            &spans,
            &drift,
            &jimaku_sync::JimakuSyncParams::default(),
            progress,
        ))
    }

    /// Read-only view of the pair for the windowed-evidence tests.
    ///
    /// Borrowing only — a test can assert what the chosen scope holds, but cannot
    /// take ownership of the halves and re-pair them, which is the property
    /// [`EstimationEvidence::align`] exists to protect.
    #[cfg(test)]
    fn parts(&self) -> (&[jimaku_sync::JimakuSyncSpan], &[SubtitleCue]) {
        match self {
            EstimationEvidence::Core { spans, cues }
            | EstimationEvidence::Full { spans, cues } => (spans, cues),
        }
    }
}

/// Pair the reference spans with the drift cues, at one scope for both sides.
///
/// The **normal** path is [`EstimationEvidence::Core`]: only cues fully inside a
/// window's voting core may vote, and only speech inside that same range may be
/// voted *for*. The **fallback** is [`EstimationEvidence::Full`], and it is taken
/// only when no cue at all lies inside any core (an OP/ED-heavy or cold-open
/// sparse track where the sampled windows hold no dialogue cue). In that case
/// both sides drop the trim together — `spans = raw_spans` (untrimmed) and
/// `cues = the whole drift track` — because trimming one side only is the
/// bug this function exists to make unrepresentable. The fallback is not a
/// failure: refusing to sync a track whose dialogue happens to sit outside the
/// three sampled windows would be worse than a whole-timeline estimate.
///
/// `core_spans` / `raw_spans` are the same detections placed on the media
/// timeline, trimmed and untrimmed respectively (see [`windowed_evidence`]).
#[cfg(not(target_os = "android"))]
fn estimation_evidence(
    drift_cues: &[SubtitleCue],
    windows: &[tauri_plugin_mpv::extract::AudioWindow],
    core_spans: Vec<jimaku_sync::JimakuSyncSpan>,
    raw_spans: Vec<jimaku_sync::JimakuSyncSpan>,
) -> EstimationEvidence {
    let core_cues: Vec<SubtitleCue> = windows
        .iter()
        .flat_map(|window| cues_within_window(drift_cues, window, SYNC_WINDOW_MARGIN_SECS))
        .collect();
    if core_cues.is_empty() {
        EstimationEvidence::Full {
            spans: raw_spans,
            cues: drift_cues.to_vec(),
        }
    } else {
        EstimationEvidence::Core {
            spans: core_spans,
            cues: core_cues,
        }
    }
}

/// Place each window's detected spans on the media timeline and pair them with
/// the drift cues.
///
/// `detected` holds one entry per window, in window order, with spans in
/// **window-local milliseconds** — the unit [`jimaku_sync::Vad::detect`] returns
/// (dividing them by the sample rate would treat ms as sample indices and shrink
/// every span, the bug that once broke the chunked path). Placement is
/// `window.start_sec * 1000 + span`, exactly as the per-window decode callback
/// used to do.
///
/// Both the trimmed (`core_spans`) and untrimmed (`raw_spans`) views are
/// collected in this **single pass over the same windows**, and the scope is
/// then chosen once by [`estimation_evidence`] — that is what keeps the two
/// sides of the estimate in the same trim state by construction.
#[cfg(not(target_os = "android"))]
fn windowed_evidence(
    drift_cues: &[SubtitleCue],
    windows: &[tauri_plugin_mpv::extract::AudioWindow],
    detected: &[Vec<jimaku_sync::JimakuSyncSpan>],
) -> EstimationEvidence {
    let mut core_spans: Vec<jimaku_sync::JimakuSyncSpan> = Vec::new();
    let mut raw_spans: Vec<jimaku_sync::JimakuSyncSpan> = Vec::new();
    for (index, window) in windows.iter().enumerate() {
        let offset_ms = window.start_sec * 1000.0;
        let placed: Vec<jimaku_sync::JimakuSyncSpan> = detected
            .get(index)
            .map(|spans| {
                spans
                    .iter()
                    .map(|span| {
                        jimaku_sync::JimakuSyncSpan::new(
                            (offset_ms + span.start as f64).round() as i64,
                            (offset_ms + span.end as f64).round() as i64,
                        )
                    })
                    .collect()
            })
            .unwrap_or_default();
        raw_spans.extend(placed.iter().copied());
        // Reference evidence is trimmed exactly like the voting cues, so a span
        // reaching into the margin cannot attract an offset.
        core_spans.extend(spans_within_window(
            &placed,
            window,
            SYNC_WINDOW_MARGIN_SECS,
        ));
    }
    estimation_evidence(drift_cues, windows, core_spans, raw_spans)
}

/// Warp a drift subtitle track onto speech detected in the media's own audio
/// track — subtitle-to-audio sync that stays **entirely in Rust**.
///
/// Window-sampled pipeline (replaces both the whole-file decode and the
/// discarded growing-file extractor):
///
/// 1. probe the media duration ([`tauri_plugin_mpv::extract::probe_audio_meta_blocking`]);
/// 2. pick head / middle / tail windows ([`tauri_plugin_mpv::extract::sync_windows`],
///    [`SYNC_PROBE_SECS`] each; one whole-file window on short media);
/// 3. decode **only** those windows ([`tauri_plugin_mpv::extract::extract_audio_windows`],
///    one `loadfile` per window, `start`/`length` as base options) and detect
///    speech per window, keeping each window's spans in window-local ms;
/// 4. place those spans on the whole timeline and pair them with the drift cues
///    at **one** trim scope ([`windowed_evidence`] → [`estimation_evidence`]):
///    normally both sides are restricted to the windows' voting cores
///    ([`cues_within_window`] / [`spans_within_window`]), so edge evidence
///    cannot pull the offset; when no cue lies inside any core both sides fall
///    back to the whole timeline together. The default `split_penalty` forces a
///    single global shift, so the subset estimate yields one offset for all;
/// 5. warp **all** cues (not just the estimation subset) with that offset.
///
/// Decode cost is flat in media duration; peak memory is one window at a time
/// (its WAV bytes plus the mono f32 it decodes into — see
/// [`tauri_plugin_mpv::extract::extract_audio_windows`]), never O(duration).
/// The heavy work runs on the blocking pool.
///
/// `max_windows` caps the sample budget: `None` keeps the default
/// head/middle/tail probe, `Some(1)` decodes ONLY the head window. Torrent
/// playback passes `Some(1)` — the media is served by the local relay while it
/// is still downloading, so touching the middle/tail would pull the back of the
/// file. The offset stays usable because the default params force a single
/// global shift, but the **fps ratio is NOT discarded**: it is picked from the
/// head window's evidence alone and then applied to every cue, so with `Some(1)`
/// its confidence is lower than a three-window sample
/// ([`tauri_plugin_mpv::extract::limit_windows`]).
#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn jimaku_sync_to_audio_from_file<R: Runtime>(
    app: tauri::AppHandle<R>,
    path: String,
    drift_cues: Vec<SubtitleCue>,
    track_id: Option<i64>,
    vad: Option<String>,
    max_windows: Option<usize>,
) -> Result<Vec<SubtitleCue>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let vad = vad.filter(|v| !v.is_empty());
        let mut emit = ProgressEmitter::new(&app);

        // 1. Duration probe — the windows need it. Fail closed on a bad probe.
        let meta =
            tauri_plugin_mpv::extract::probe_audio_meta_blocking(&path, track_id)?;
        let windows = tauri_plugin_mpv::extract::limit_windows(
            tauri_plugin_mpv::extract::sync_windows(meta.duration_sec, SYNC_PROBE_SECS),
            max_windows,
        );
        if windows.is_empty() {
            return Err("could not determine the media duration for windowed sync".to_string());
        }

        // 2. Decode window by window and detect speech per window. The spans stay
        // window-local until `windowed_evidence` places them, so the trimmed and
        // untrimmed views come from the same detections.
        let detector: Box<dyn jimaku_sync::Vad> = match vad.as_deref() {
            Some("energy") => Box::new(jimaku_sync::EnergyVad::default()),
            _ => Box::new(jimaku_sync::make_default_vad()),
        };
        let mut detected: Vec<Vec<jimaku_sync::JimakuSyncSpan>> =
            Vec::with_capacity(windows.len());
        let window_count = windows.len() as f64;
        // `decode` marks the start of the decode phase only: mpv decodes a whole
        // window inside one blocking call, so a window's decode completion is not
        // observable separately from that window's VAD pass. Reporting both per
        // window emitted `decode n/N` and `vad n/N` back to back at the same
        // fraction, so the bar stalled instead of moving; `vad` now owns the
        // per-window steps and fires once per completed window.
        emit.report("decode", 0.0);
        tauri_plugin_mpv::extract::extract_audio_windows(
            &path,
            track_id,
            &windows,
            &mut |chunk| {
                // `detector.detect` returns spans in **milliseconds** on the
                // chunk's local timeline (see `Vad::detect`).
                detected.push(detector.detect(&chunk.samples, chunk.sample_rate));
                emit.report("vad", detected.len() as f64 / window_count);
                Ok(())
            },
        )?;

        // 3. Pair the detections with the voting cues at ONE trim scope (core
        // normally, whole timeline only when no cue lies inside any core).
        let evidence = windowed_evidence(&drift_cues, &windows, &detected);
        log::trace!("jimaku_sync_estimate_source: {}", evidence.scope_name());

        // 4. One alignment pass over the windowed evidence. The evidence type
        // owns the run, so both halves are guaranteed to come from the same
        // variant and can never be scored across two different trims. The
        // default params force one global shift, so the estimation subset's
        // offsets are all equal — extend that single offset to the full cue
        // list.
        emit.report("align", 0.0);
        let alignment = evidence.align(&mut |f| emit.report("align", f))?;
        let global_offset = alignment.offsets.last().copied().unwrap_or(0);
        let full = jimaku_sync::JimakuSyncAlignment {
            fps_ratio: alignment.fps_ratio,
            offsets: vec![global_offset; drift_cues.len()],
            score: alignment.score,
        };

        // 5. Warp ALL cues (the estimation subset only chose the offset).
        Ok(jimaku_sync::apply_alignment(&drift_cues, &full))
    })
    .await
    .map_err(|err| format!("subtitle sync (audio from file) task failed: {err}"))
    .and_then(std::convert::identity)
}

// Android has no Rust-side libmpv: the Kotlin half owns the only mpv instance
// (`io.github.midasvo:libmpv`), and this crate deliberately does not link
// `libloading` there. The command is still registered unconditionally by
// `generate_handler!`, so Android needs a stub with **the same name, arity and
// signature** — an `#[cfg(not(target_os = "android"))]`-gated definition alone
// leaves `generate_handler!` referencing a symbol that does not exist and the
// Android build fails to compile.
//
// It fails closed with a reason instead of panicking: the webview is expected to
// surface this to the user (the desktop-only sync path is unavailable).
#[cfg(target_os = "android")]
#[tauri::command]
async fn jimaku_sync_to_audio_from_file<R: Runtime>(
    _app: tauri::AppHandle<R>,
    _path: String,
    _drift_cues: Vec<SubtitleCue>,
    _track_id: Option<i64>,
    _vad: Option<String>,
    _max_windows: Option<usize>,
) -> Result<Vec<SubtitleCue>, String> {
    Err(
        "subtitle-to-audio-from-file requires the desktop libmpv build; not available on Android"
            .into(),
    )
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("subtitles")
        .invoke_handler(tauri::generate_handler![
            subtitles_parse,
            subtitles_parse_filename,
            subtitles_estimate_lazy_sync,
            subtitles_shift_cues_by_offset,
            jimaku_sync_to_reference,
            jimaku_sync_to_audio,
            jimaku_sync_to_audio_from_file
        ])
        .build()
}

#[cfg(all(test, not(target_os = "android")))]
mod audio_from_file_tests {
    use super::*;
    use tauri_plugin_mpv::extract::AudioPcm;

    /// A synthetic 16 kHz mono track: two tone bursts ("speech") at
    /// 1.0–2.0 s and 3.0–4.0 s. Pure tones are loud and contiguous, so the
    /// energy VAD finds them without the `earshot` feature.
    fn synthetic_pcm() -> AudioPcm {
        let sample_rate = 16_000_u32;
        let duration_s = 5.0_f64;
        let len = (sample_rate as f64 * duration_s) as usize;
        let mut samples = vec![0.0_f32; len];
        for burst_start_s in [1.0_f64, 3.0] {
            let from = (burst_start_s * sample_rate as f64) as usize;
            let to = from + sample_rate as usize; // 1 s burst
            for (i, sample) in samples[from..to].iter_mut().enumerate() {
                // A 440 Hz tone at a healthy amplitude.
                let t = ((from + i) as f64) / sample_rate as f64;
                *sample = 0.5 * (2.0 * std::f64::consts::PI * 440.0 * t).sin() as f32;
            }
        }
        AudioPcm {
            sample_rate,
            samples,
        }
    }

    fn cue(id: usize, start: f64, end: f64) -> SubtitleCue {
        SubtitleCue {
            id,
            start,
            end,
            text: format!("line {id}"),
        }
    }

    #[test]
    fn cues_within_window_drops_edge_cues_and_shrinks_margin_on_short_windows() {
        use tauri_plugin_mpv::extract::AudioWindow;
        let mk = |id: usize, s: f64, e: f64| cue(id, s, e);
        let cues = vec![
            mk(0, 10.0, 12.0), // before from-margin (30) → dropped
            mk(1, 35.0, 40.0), // fully inside [30, 120] → kept
            mk(2, 100.0, 121.0), // end past to-margin (120) → dropped
            mk(3, 60.0, 59.0), // empty cue → dropped
        ];
        let window = AudioWindow {
            start_sec: 0.0,
            length_sec: 150.0,
        };
        let kept = cues_within_window(&cues, &window, 30.0);
        assert_eq!(kept.iter().map(|c| c.id).collect::<Vec<_>>(), vec![1]);

        // A window shorter than 120 s shrinks the margin to length/4.
        let short = AudioWindow {
            start_sec: 0.0,
            length_sec: 40.0,
        };
        let short_cues = vec![mk(0, 12.0, 15.0), mk(1, 5.0, 35.0)];
        // margin = 10 → keep cues inside [10, 30]: cue 0 only.
        let kept = cues_within_window(&short_cues, &short, 60.0);
        assert_eq!(kept.iter().map(|c| c.id).collect::<Vec<_>>(), vec![0]);

        // The boundary the old `length < 120.0` test missed: a **120 s** window
        // (what `sync_windows` returns for a 120 s clip) kept the fixed 60 s
        // margin, so the core collapsed to `[60, 60]` — zero width — and every
        // cue was dropped, failing the whole sync. `length <= 2 × margin`
        // shrinks the margin to 120/4 = 30 → core [30, 90].
        let boundary = AudioWindow {
            start_sec: 0.0,
            length_sec: 120.0,
        };
        let boundary_cues = vec![
            mk(0, 10.0, 20.0), // before the core [30, 90] → dropped
            mk(1, 40.0, 50.0), // fully inside the core → kept
            mk(2, 80.0, 95.0), // end past 90 → dropped
        ];
        let kept = cues_within_window(&boundary_cues, &boundary, 60.0);
        assert_eq!(kept.iter().map(|c| c.id).collect::<Vec<_>>(), vec![1]);

        // Empty input stays empty.
        assert!(cues_within_window(&[], &window, 30.0).is_empty());
    }

    #[test]
    fn spans_within_window_drops_spans_that_only_reach_into_the_margin() {
        use tauri_plugin_mpv::extract::AudioWindow;
        let mk = |s: f64, e: f64| {
            jimaku_sync::JimakuSyncSpan::new((s * 1000.0) as i64, (e * 1000.0) as i64)
        };
        let window = AudioWindow {
            start_sec: 0.0,
            length_sec: 180.0,
        };
        let spans = vec![
            mk(20.0, 30.0),   // entirely before the core [60, 120] → dropped
            mk(70.0, 80.0),   // fully inside the core → kept
            mk(113.0, 163.0), // long span reaching past 120 → dropped
        ];
        assert_eq!(
            spans_within_window(&spans, &window, 60.0),
            vec![mk(70.0, 80.0)]
        );

        // A window shorter than 120 s shrinks the margin to length/4 → core [10, 30].
        let short = AudioWindow {
            start_sec: 0.0,
            length_sec: 40.0,
        };
        let short_spans = vec![mk(5.0, 35.0), mk(12.0, 15.0)];
        assert_eq!(
            spans_within_window(&short_spans, &short, 60.0),
            vec![mk(12.0, 15.0)]
        );

        // The 120 s boundary: core [30, 90], not the empty `[60, 60]` the old
        // `length < 120.0` test produced (an empty reference makes the whole
        // sync fail with "no speech detected").
        let boundary = AudioWindow {
            start_sec: 0.0,
            length_sec: 120.0,
        };
        let boundary_spans = vec![
            mk(10.0, 20.0),  // before the core → dropped
            mk(40.0, 50.0),  // fully inside [30, 90] → kept
            mk(70.0, 110.0), // reaches past 90 → dropped
        ];
        assert_eq!(
            spans_within_window(&boundary_spans, &boundary, 60.0),
            vec![mk(40.0, 50.0)]
        );

        // Windows are absolute on the media timeline, not window-local.
        let shifted = AudioWindow {
            start_sec: 621.0,
            length_sec: 180.0,
        };
        let shifted_spans = vec![mk(600.0, 640.0), mk(700.0, 720.0)];
        assert_eq!(
            spans_within_window(&shifted_spans, &shifted, 60.0),
            vec![mk(700.0, 720.0)]
        );
    }

    #[test]
    fn warps_drift_cues_onto_synthetic_speech() {
        // Drift track sits 1 s EARLY relative to the bursts (cue at 0–1 s
        // should land on the 1–2 s burst).
        let drift = vec![cue(0, 0.0, 1.0), cue(1, 2.0, 3.0)];
        let mut stages = Vec::new();
        let result = run_sync_to_audio_from_file(
            "Z:\\synthetic.mkv",
            &drift,
            None,
            Some("energy"),
            &mut |stage, _fraction| stages.push(stage.to_string()),
            |_path, _track| Ok(synthetic_pcm()),
        )
        .expect("sync should succeed on synthetic audio");
        assert_eq!(result.len(), 2);
        // Text is preserved verbatim through the warp.
        assert_eq!(result[0].text, "line 0");
        // The warp moves the drift cues onto the detected bursts (1–2 s,
        // 3–4 s); confirm they moved meaningfully later than the input.
        assert!(result[0].start > 0.5, "first cue should shift later, got {}", result[0].start);
        // Progress is emitted in order: a `vad` phase precedes `align`.
        assert!(stages.iter().any(|s| s == "vad"));
        assert!(stages.iter().any(|s| s == "align"));
    }

    #[test]
    fn progress_closes_vad_and_opens_align_at_zero() {
        // Regression guard: the VAD's closing 1.0 used to be reported as
        // `align 1.0`, so `ProgressEmitter` recorded a finished align phase and
        // throttled away every real align fraction — the bar jumped to 100 % at
        // the handoff and then sat there for the whole search.
        let drift = vec![cue(0, 1.0, 2.0), cue(1, 3.0, 4.0)];
        let mut reports: Vec<(&'static str, f64)> = Vec::new();
        run_sync_to_audio_from_file(
            "Z:\\synthetic.mkv",
            &drift,
            None,
            Some("energy"),
            &mut |stage, fraction| reports.push((stage, fraction)),
            |_path, _track| Ok(synthetic_pcm()),
        )
        .expect("sync should succeed on synthetic audio");

        let first_align = reports
            .iter()
            .position(|(stage, _)| *stage == "align")
            .expect("an align phase must be reported");
        assert_eq!(
            reports[first_align].1, 0.0,
            "align must OPEN at 0.0, not at the VAD's 1.0: {reports:?}"
        );
        assert!(
            reports[..first_align].contains(&("vad", 1.0)),
            "vad must be closed at 1.0 before align opens: {reports:?}"
        );
        assert!(
            reports[first_align..].iter().any(|(_, f)| *f > 0.0),
            "align must report real progress after opening: {reports:?}"
        );
    }

    #[test]
    fn surfaces_decode_errors_as_err() {
        let drift = vec![cue(0, 0.0, 1.0)];
        let result = run_sync_to_audio_from_file(
            "Z:\\missing.mkv",
            &drift,
            None,
            None,
            &mut |_stage, _fraction| {},
            |_path, _track| Err("libmpv could not open the file".to_string()),
        );
        assert_eq!(result.unwrap_err(), "libmpv could not open the file");
    }

    /// Milliseconds helper for synthetic reference spans.
    fn span_ms(start: f64, end: f64) -> jimaku_sync::JimakuSyncSpan {
        jimaku_sync::JimakuSyncSpan::new(
            (start * 1000.0).round() as i64,
            (end * 1000.0).round() as i64,
        )
    }

    #[test]
    fn windowed_evidence_keeps_cues_and_spans_at_one_scope() {
        use tauri_plugin_mpv::extract::AudioWindow;
        let window = AudioWindow {
            start_sec: 0.0,
            length_sec: 180.0,
        };
        let windows = vec![window];
        // Window-local detections (ms) for a 180 s window whose core is [60, 120] s.
        let detected = vec![vec![
            span_ms(20.0, 30.0),   // before the core
            span_ms(70.0, 80.0),   // inside the core
            span_ms(113.0, 163.0), // reaches into the margin
        ]];

        // Normal path: a cue inside the core trims BOTH sides, so the spans that
        // only reach into the margin drop out of the reference as well.
        let drift = vec![cue(0, 70.0, 80.0), cue(1, 10.0, 20.0)];
        let core = windowed_evidence(&drift, &windows, &detected);
        assert!(
            matches!(core, EstimationEvidence::Core { .. }),
            "a cue inside the core must select the Core variant"
        );
        let (core_spans, core_cues) = core.parts();
        assert_eq!(core_spans, &[span_ms(70.0, 80.0)]);
        assert_eq!(core_cues.len(), 1);
        assert_eq!(core_cues[0].id, 0);

        // Fallback path: no cue lies inside any core, so BOTH sides drop the trim
        // together — the cue set becomes the WHOLE track (several cues, all
        // outside the core, all retained: a subset would hide a "kept only the
        // core-adjacent cues" regression) and the reference keeps every
        // detection. Trimming only one side is the +55.76 s shape.
        let outside = vec![
            cue(0, 5.0, 10.0),
            cue(1, 15.0, 20.0),
            cue(2, 150.0, 160.0),
        ];
        let full = windowed_evidence(&outside, &windows, &detected);
        assert!(
            matches!(full, EstimationEvidence::Full { .. }),
            "no cue inside any core must select the Full variant"
        );
        let (full_spans, full_cues) = full.parts();
        assert_eq!(full_spans, detected[0].as_slice());
        assert_eq!(
            full_cues.iter().map(|c| c.id).collect::<Vec<_>>(),
            vec![0, 1, 2],
            "Full must keep every cue of the track, not a subset"
        );
    }

    #[test]
    fn windowed_evidence_recovers_a_known_positive_offset() {
        use tauri_plugin_mpv::extract::AudioWindow;
        // The real three-window sample for a 1422 s episode, so each window's
        // voting core is [start + 60, start + 120].
        let windows = vec![
            AudioWindow {
                start_sec: 0.0,
                length_sec: 180.0,
            },
            AudioWindow {
                start_sec: 621.0,
                length_sec: 180.0,
            },
            AudioWindow {
                start_sec: 1242.0,
                length_sec: 180.0,
            },
        ];
        // One speech span per window, at a DIFFERENT local offset each, so the
        // pattern is not periodic and a wrong fps ratio cannot line it up. The
        // values are the windows' own ms (70/75/80 s inside the window).
        let detected = vec![
            vec![span_ms(70.0, 80.0)],
            vec![span_ms(75.0, 85.0)],
            vec![span_ms(80.0, 90.0)],
        ];
        // Absolute speech: [70,80], [696,706], [1322,1332] s. Drift is the same
        // content 3 s EARLY, so a global +3.0 s shift lands every cue on its span
        // (10 s overlap each, 30 s total) while any other shared delta loses at
        // least one cue entirely.
        let drift = vec![
            cue(0, 67.0, 77.0),
            cue(1, 693.0, 703.0),
            cue(2, 1319.0, 1329.0),
        ];

        let evidence = windowed_evidence(&drift, &windows, &detected);
        assert!(matches!(evidence, EstimationEvidence::Core { .. }));
        let (spans, cues) = evidence.parts();
        // Placement added each window's `start_sec`, and all three cues/spans
        // survived the core trim.
        assert_eq!(cues.len(), 3);
        assert_eq!(
            spans,
            &[
                span_ms(70.0, 80.0),
                span_ms(696.0, 706.0),
                span_ms(1322.0, 1332.0),
            ]
        );

        let reference = jimaku_sync::spans_of(cues);
        let alignment = jimaku_sync::best_alignment_with_progress(
            spans,
            &reference,
            &jimaku_sync::JimakuSyncParams::default(),
            &mut |_| {},
        );
        let offset_ms = alignment.offsets.last().copied().unwrap_or(0);
        // The offset grid is 20 ms and these cues sit on whole seconds, so the
        // optimum is unique: no ±500 ms slop that would also accept 2.5 s.
        assert_eq!(
            offset_ms, 3000,
            "expected exactly the +3.0 s shift onto the speech spans"
        );
        // The default params force a single global shift, so every cue carries it.
        assert_eq!(alignment.offsets, vec![offset_ms; 3]);
    }

    #[test]
    fn window_margin_is_continuous_across_the_short_window_threshold() {
        use tauri_plugin_mpv::extract::AudioWindow;
        // The old `length <= 2 * margin ? length / 4 : margin` branch jumped at
        // length == 120: 119.99 s trimmed 29.9975 s (core 59.995 s) while 120.01 s
        // trimmed the FULL 60 s (core 0.01 s). A 120.01 s clip is delivered as one
        // whole-file window, so its core vanished, every cue and span fell out and
        // the estimate dropped to the untrimmed Full fallback.
        //
        // Expected (length, margin, core width) for margin_secs = 60. The 180 s row
        // is the production default window, which must KEEP its 60 s margin so the
        // evidence real media is estimated from is unchanged.
        let table = [
            (40.0_f64, 10.0_f64, 20.0_f64),
            (119.99, 29.9975, 59.995),
            (120.0, 30.0, 60.0),
            (120.01, 30.005, 60.0),
            (150.0, 45.0, 60.0),
            (179.99, 59.995, 60.0),
            (180.0, 60.0, 60.0),
            (240.0, 60.0, 120.0),
            (540.0, 60.0, 420.0),
        ];
        let mut previous = None;
        for (length, margin, core_width) in table {
            let window = AudioWindow {
                start_sec: 0.0,
                length_sec: length,
            };
            let (from, to) = window_core(&window, 60.0);
            assert!(
                (window_margin(length, 60.0) - margin).abs() < 1e-9,
                "length {length}: window_margin {} != {margin}",
                window_margin(length, 60.0)
            );
            assert!(
                (from - margin).abs() < 1e-9,
                "length {length}: core starts at {from}, expected {margin}"
            );
            assert!(
                (to - from - core_width).abs() < 1e-9,
                "length {length}: core width {} != {core_width}",
                to - from
            );
            assert!(to > from, "length {length}: the core must stay non-empty");
            if let Some((previous_length, previous_margin)) = previous {
                assert!(
                    margin >= previous_margin,
                    "the margin must be monotone non-decreasing: {previous_length} s -> {length} s"
                );
                // Continuity: the margin never grows faster than half the window
                // (the steepest regime is the linear ramp). At the old 120 s edge
                // it grew by 30 s over 20 ms.
                let growth = margin - previous_margin;
                let window_growth = length - previous_length;
                assert!(
                    growth <= 0.5 * window_growth + 1e-9,
                    "margin jumps by {growth} s when the window grows by {window_growth} s \
                     ({previous_length} s -> {length} s)"
                );
            }
            previous = Some((length, margin));
        }

        // The HIGH-1 core: a 120.01 s window (one whole-file window) keeps a 60 s
        // core instead of the 0.01 s the old branch left.
        let just_over = AudioWindow {
            start_sec: 0.0,
            length_sec: 120.01,
        };
        let (from, to) = window_core(&just_over, 60.0);
        assert!((to - from - 60.0).abs() < 1e-9, "core width {} at 120.01 s", to - from);

        // 179.99 s and 180 s converge on the same 60 s margin.
        assert!((window_margin(179.99, 60.0) - window_margin(180.0, 60.0)).abs() <= 0.01);
        assert!((window_margin(180.0, 60.0) - 60.0).abs() < 1e-9);
        assert!((window_margin(540.0, 60.0) - 60.0).abs() < 1e-9);
    }

    #[test]
    fn full_scope_keeps_a_long_op_ed_span_from_attracting_the_offset() {
        use tauri_plugin_mpv::extract::AudioWindow;
        // Regression guard for the +55.76 s incident. The Full fallback scores an
        // UNTRIMMED reference, so a 20–25 s OP/ED music span that no cue overlaps
        // is exactly the "unmatched evidence" a block of cues can be slid into
        // (measured: +55.76 s on Yani Neko - 01, −34.26 s on Akane-banashi - 02
        // with the untrimmed reference). This drift track is already in sync, so
        // the estimate must stay at ~0 even on the untrimmed path.
        let windows = vec![
            AudioWindow {
                start_sec: 0.0,
                length_sec: 180.0,
            },
            AudioWindow {
                start_sec: 1242.0,
                length_sec: 180.0,
            },
        ];
        // Cores: [60, 120] and [1302, 1362]. Music spans sit outside them.
        let detected = vec![
            vec![
                span_ms(3.0, 25.0),    // 22 s OP music
                span_ms(68.0, 74.0),   // dialogue inside the core
                span_ms(155.0, 177.0), // 22 s ED music
            ],
            vec![
                span_ms(5.0, 30.0), // 25 s music span (absolute 1247–1272)
                span_ms(70.0, 76.0),
            ],
        ];
        // No cue is fully inside either core → Full. Cues sit on the OP/ED spans
        // and in the gaps between them, already in sync (true offset 0 s).
        let drift = vec![
            cue(0, 5.0, 12.0),
            cue(1, 50.0, 56.0),
            cue(2, 130.0, 137.0),
            cue(3, 160.0, 168.0),
            cue(4, 1250.0, 1258.0),
        ];
        let evidence = windowed_evidence(&drift, &windows, &detected);
        assert!(
            matches!(evidence, EstimationEvidence::Full { .. }),
            "the fixture must exercise the Full fallback"
        );
        let (spans, cues) = evidence.parts();
        assert_eq!(cues.len(), drift.len(), "Full keeps the whole track");
        assert_eq!(spans.len(), 5, "Full keeps every detection");

        let reference = jimaku_sync::spans_of(cues);
        let alignment = jimaku_sync::best_alignment_with_progress(
            spans,
            &reference,
            &jimaku_sync::JimakuSyncParams::default(),
            &mut |_| {},
        );
        let offset_ms = alignment.offsets.last().copied().unwrap_or(0);
        // The offset grid is 20 ms and this track is in sync on whole seconds, so
        // the optimum is exact: any slop (the earlier ±0.5 s) would also have
        // accepted a 500 ms error, which is exactly the regression this guards.
        assert_eq!(
            offset_ms, 0,
            "an in-sync track must stay at exactly 0 ms under the untrimmed Full scope"
        );
        assert_eq!(
            alignment.fps_ratio, 1.0,
            "an in-sync track must not be re-scaled by the fps scan"
        );
    }

    #[test]
    fn silent_pcm_is_rejected_as_no_speech() {
        // Regression guard: an empty VAD result used to fall through to
        // `apply_alignment`, which returned the input cues unchanged — so a
        // silent / audio-less decode looked like a successful sync. The PCM path
        // must fail closed, exactly like the sampled-window path.
        let drift = vec![cue(0, 1.0, 2.0), cue(1, 3.0, 4.0)];
        let silent = vec![0.0_f32; 16_000 * 5];
        let err = run_sync_to_audio_with_vad(&drift, &silent, 16_000, Some("energy"), &mut |_| {})
            .expect_err("silence must not be reported as a successful sync");
        assert_eq!(err, "no speech detected in the supplied PCM");

        // The same guard covers the file-based pipeline, whose decode can also
        // yield an all-zero (e.g. muted or audio-less) track.
        let err = run_sync_to_audio_from_file(
            "Z:\\silent.mkv",
            &drift,
            None,
            Some("energy"),
            &mut |_stage, _fraction| {},
            |_path, _track| {
                Ok(AudioPcm {
                    sample_rate: 16_000,
                    samples: vec![0.0_f32; 16_000 * 5],
                })
            },
        )
        .expect_err("silent file audio must fail closed");
        assert_eq!(err, "no speech detected in the supplied PCM");
    }

    #[test]
    fn decode_pcm_f32le_rejects_a_trailing_partial_frame() {
        // Whole frames decode in order.
        let mut bytes = Vec::new();
        for sample in [0.0_f32, 0.5, -0.25] {
            bytes.extend_from_slice(&sample.to_le_bytes());
        }
        assert_eq!(decode_pcm_f32le(&bytes), Ok(vec![0.0, 0.5, -0.25]));
        assert_eq!(decode_pcm_f32le(&[]), Ok(Vec::new()));

        // A 1–3 byte remainder was silently dropped by `as_chunks::<4>().0`,
        // which shifts the interpretation of everything after it. It is a
        // malformed payload, so it must be an error.
        for extra in 1..=3usize {
            let mut truncated = bytes.clone();
            truncated.extend(std::iter::repeat_n(0u8, extra));
            let err = decode_pcm_f32le(&truncated).expect_err("partial frame must be rejected");
            assert!(
                err.contains("is not a multiple of 4 bytes"),
                "unexpected error: {err}"
            );
        }
    }
}
