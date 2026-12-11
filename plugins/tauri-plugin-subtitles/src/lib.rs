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
/// `"vad"` (voice detection) or `"align"` (the timing search); `fraction` is in
/// `0.0..=1.0`.
const SUBTITLES_SYNC_PROGRESS_EVENT: &str = "jimaku-sync:progress";

/// The main window label; progress is also sent here directly so a sync keeps
/// the bar moving even if the broadcast is missed (same dual-route emit as the
/// import/export plugins).
const MAIN_WINDOW_LABEL: &str = "main";

/// A sync progress update sent to the webview.
#[derive(Clone, serde::Serialize)]
pub struct SyncProgress {
    /// Which phase is running: `"vad"` or `"align"`.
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
pub fn run_sync_to_reference(
    drift_cues: &[SubtitleCue],
    ref_cues: &[SubtitleCue],
    progress: &mut dyn FnMut(f64),
) -> Vec<SubtitleCue> {
    let reference = jimaku_sync::spans_of(ref_cues);
    let drift = jimaku_sync::spans_of(drift_cues);
    let alignment = jimaku_sync::best_alignment_with_progress(
        &reference,
        &drift,
        &jimaku_sync::JimakuSyncParams::default(),
        &mut |f| progress(f),
    );
    jimaku_sync::apply_alignment(drift_cues, &alignment)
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
        // Reconstruct mono f32 samples from the little-endian byte buffer.
        // `as_chunks::<4>` borrows each 4-byte `f32` frame as a `&[u8; 4]`.
        let frames = pcm_f32le.as_chunks::<4>().0;
        let mut samples = Vec::with_capacity(frames.len());
        for chunk in frames {
            samples.push(f32::from_le_bytes(*chunk));
        }
        // An empty string means "use the default", same as absent.
        let vad = vad.filter(|v| !v.is_empty());
        let mut emit = ProgressEmitter::new(&app);
        // The core reports bare fractions for both the VAD and the align phase;
        // `run_sync_to_audio` runs them back-to-back, so tag the first as `vad`
        // until it hands off to the aligner.
        let stage = std::cell::Cell::new("vad");
        run_sync_to_audio_with_vad(&drift_cues, &samples, sample_rate, vad.as_deref(), &mut |f| {
            if stage.get() == "vad" && f >= 1.0 {
                stage.set("align");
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

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("subtitles")
        .invoke_handler(tauri::generate_handler![
            subtitles_parse,
            subtitles_parse_filename,
            subtitles_estimate_lazy_sync,
            subtitles_shift_cues_by_offset,
            jimaku_sync_to_reference,
            jimaku_sync_to_audio
        ])
        .build()
}
