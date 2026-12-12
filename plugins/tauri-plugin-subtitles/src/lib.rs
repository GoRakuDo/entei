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
/// `"vad"` (voice detection) or `"align"` (the timing search); `fraction` is in
/// `0.0..=1.0`.
const SUBTITLES_SYNC_PROGRESS_EVENT: &str = "jimaku-sync:progress";

/// Length of one streamed audio chunk, in seconds. The sync consumer holds at
/// most a couple of these in flight (see [`SYNC_CHANNEL_CAPACITY`]), so peak
/// memory is O(chunk), not O(duration). 120 s ≈ 120 × 16000 × 4 B ≈ 7.7 MB of
/// f32 samples per chunk — small enough to keep an episode's worth of audio
/// well under the process-memory budget while still giving the VAD a long
/// enough window for its frame/merge thresholds to behave identically to a
/// whole-file pass.
const SYNC_CHUNK_SECS: f64 = 120.0;

/// Capacity of the bounded channel feeding audio chunks from the streaming
/// extractor (producer) to the VAD consumer. `sync_channel(capacity)` bounds
/// how many chunks may be buffered before the producer blocks: at most
/// `capacity + 1` chunks are alive at once (buffered + the one being detected),
/// which caps peak memory regardless of episode length. An unbounded `channel`
/// is explicitly avoided — it would let the producer run ahead and buffer the
/// whole file.
const SYNC_CHANNEL_CAPACITY: usize = 3;

/// Compile-time guarantee that the chunk length documented above matches what
/// the mpv extractor actually streams, so the two can't drift apart.
const _: () = assert!(
    SYNC_CHUNK_SECS == tauri_plugin_mpv::extract::DEFAULT_CHUNK_SECS,
    "SYNC_CHUNK_SECS must match tauri_plugin_mpv::extract::DEFAULT_CHUNK_SECS"
);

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
            // The aligner reports its own 0..1; don't let the closing `vad 1.0`
            // (which fires after `f >= 1.0`) be mistaken for align progress.
        }
        progress(stage.get(), f)
    })
}

/// Stream the media's audio in bounded chunks, detecting speech with a
/// **bounded producer/consumer pipeline**, and return the reference VAD spans
/// for the whole timeline.
///
/// Memory shape (the whole point): the mpv extractor writes one WAV to disk and
/// [`tauri_plugin_mpv::extract::extract_audio_pcm_streaming`] streams it back in
/// ~[`SYNC_CHUNK_SECS`] slices. A **bounded** channel
/// ([`std::sync::mpsc::sync_channel`], capacity [`SYNC_CHANNEL_CAPACITY`]) —
/// *not* an unbounded `channel()` — carries each chunk to the consumer, so at
/// most `CAPACITY + 1` chunks are alive at once regardless of episode length.
/// Peak memory is O(chunk), not O(duration).
///
/// `decode_chunked` is a parameter so a unit test can inject synthetic chunks
/// without libmpv; the real command passes the mpv streaming extractor.
#[cfg(not(target_os = "android"))]
pub fn run_sync_to_audio_from_file_chunked<D>(
    drift_cues: &[SubtitleCue],
    vad: Option<&str>,
    progress: &mut dyn FnMut(&'static str, f64),
    decode_chunked: D,
) -> Result<Vec<SubtitleCue>, String>
where
    D: FnOnce(
            &mut dyn FnMut(tauri_plugin_mpv::extract::AudioChunk) -> Result<(), String>,
        ) -> Result<(), String>
        + Send
        + 'static,
{
    // The mpv extractor owns chunk sizing (its `DEFAULT_CHUNK_SECS`), so the
    // consumer only needs to drain the channel; `SYNC_CHUNK_SECS` documents the
    // design value the extractor is configured with.
    let (tx, rx) = std::sync::mpsc::sync_channel::<tauri_plugin_mpv::extract::AudioChunk>(
        SYNC_CHANNEL_CAPACITY,
    );

    // Producer: stream the WAV from disk into the bounded channel. `tx` is moved
    // into the thread and dropped on exit (including on error), which closes the
    // channel so the consumer's `recv` loop terminates instead of hanging. The
    // extractor's error is captured and returned after the consumer joins, so a
    // failed decode surfaces rather than silently yielding an empty result.
    let producer = std::thread::spawn(move || {
        let send_err = decode_chunked(&mut |chunk| match tx.send(chunk) {
            Ok(()) => Ok(()),
            // Consumer gone / send failed: stop feeding.
            Err(e) => Err(e.to_string()),
        });
        send_err
    });

    // Consumer: detect speech per chunk and shift its spans onto the whole-file
    // timeline. Each VAD call sees only one chunk's samples (O(chunk) memory);
    // after detection the chunk is dropped and the next one is pulled in. The
    // detector is created and used on this thread only, so it needs no `Send`.
    // The per-chunk loop is split into [`collect_and_align_spans`] so a unit
    // test can drive the consumer with a detector suited to synthetic audio
    // (the mean-relative energy VAD needs silence-vs-tone contrast and yields
    // no spans on a pure constant tone).
    progress("vad", 0.0);
    let detector: Box<dyn jimaku_sync::Vad> = match vad {
        Some("energy") => Box::new(jimaku_sync::EnergyVad::default()),
        _ => Box::new(jimaku_sync::make_default_vad()),
    };
    let result =
        collect_and_align_spans(drift_cues, detector.as_ref(), progress, rx);

    let producer_err = producer
        .join()
        .map_err(|e| format!("audio producer panicked: {e:?}"))
        .and_then(std::convert::identity);

    // Surface a producer (decode) failure even though the consumer drained the
    // (possibly empty) channel: an empty span set would otherwise warp the
    // drift track onto nothing and silently produce garbage timings.
    producer_err?;
    result
}

/// The consumer half of the chunked sync pipeline.
///
/// Drains bounded chunks from `rx`, detects speech in each with `detector`, and
/// places each chunk's spans on the media timeline using its `start_sec`, then
/// warps `drift_cues` onto the collected spans. Each `detect` call sees only one
/// chunk's samples, so peak memory is O(chunk) regardless of duration.
#[cfg(not(target_os = "android"))]
pub fn collect_and_align_spans(
    drift_cues: &[SubtitleCue],
    detector: &dyn jimaku_sync::Vad,
    progress: &mut dyn FnMut(&'static str, f64),
    rx: std::sync::mpsc::Receiver<tauri_plugin_mpv::extract::AudioChunk>,
) -> Result<Vec<SubtitleCue>, String> {
    let mut spans: Vec<jimaku_sync::JimakuSyncSpan> = Vec::new();
    let mut chunks_done = 0usize;
    for chunk in rx.iter() {
        let detected = detector.detect(&chunk.samples, chunk.sample_rate);
        // Place this chunk's spans on the media timeline: sample index →
        // seconds (within the chunk) → + chunk start → ms for the aligner.
        for span in detected {
            // `detector.detect` returns spans in **milliseconds** on the chunk's
            // local timeline (see `Vad::detect`), not in samples — so they are
            // placed on the media timeline by adding the chunk's start offset
            // alone. (Dividing by the sample rate here would treat those ms as
            // sample indices and shrink every span by 1/sample_rate — the bug
            // that silently broke chunked sync.)
            let start_ms = chunk.start_sec * 1000.0 + span.start as f64;
            let end_ms = chunk.start_sec * 1000.0 + span.end as f64;
            spans.push(jimaku_sync::JimakuSyncSpan::new(
                start_ms.round() as i64,
                end_ms.round() as i64,
            ));
        }
        chunks_done += 1;
        // Chunk-level progress: deterministic and monotonic (a chunked pass
        // reports the fraction of chunks consumed as coarse vad progress).
        progress("vad", (chunks_done as f64 * 0.5).min(0.5));
        drop(chunk); // release the samples before pulling the next chunk
    }

    let drift = jimaku_sync::spans_of(drift_cues);
    progress("align", 0.0);
    let alignment = jimaku_sync::best_alignment_with_progress(
        &spans,
        &drift,
        &jimaku_sync::JimakuSyncParams::default(),
        &mut |f| progress("align", f),
    );
    Ok(jimaku_sync::apply_alignment(drift_cues, &alignment))
}

/// Per-window speech probe length, in seconds. Window-sampled sync decodes
/// head / middle / tail windows of this length ([`SYNC_PROBE_SECS`] × 3 ≈
/// 9 minutes of audio, ≈ 35 MB at 16 kHz mono f32, one window at a time) so
/// the decode cost is flat in the media duration — a 4-hour film costs the
/// same as a 24-minute episode.
const SYNC_PROBE_SECS: f64 = 180.0;

/// Margin trimmed from each side of a window before its cues count as offset
/// evidence, in seconds. Cues touching a window's edge can bias the estimate
/// (their speech counterpart may lie outside the decoded window), so only
/// cues fully inside `[start + margin, end − margin]` participate.
const SYNC_WINDOW_MARGIN_SECS: f64 = 60.0;

/// The window's **voting core**: the window trimmed by `margin_secs` on both
/// sides, i.e. the absolute time range `(from, to)` whose speech and cues can
/// both be trusted to lie inside the decoded window. When the window is shorter
/// than 120 s the margin shrinks to `length / 4` so short windows keep a core.
/// Pure function, unit-tested without libmpv.
#[cfg(not(target_os = "android"))]
fn window_core(window: &tauri_plugin_mpv::extract::AudioWindow, margin_secs: f64) -> (f64, f64) {
    let length = window.length_sec.max(0.0);
    let margin = if length < 120.0 {
        length / 4.0
    } else {
        margin_secs
    };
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
///    one `loadfile` per window, `start`/`length` as base options), detect
///    speech per window, and place each window's spans on the whole timeline;
/// 4. run one [`jimaku_sync::best_alignment_with_progress`] over the windowed
///    spans against the drift cues **fully inside** the trimmed windows
///    ([`cues_within_window`]) — only reference spans **fully inside** the same
///    trimmed window participate too ([`spans_within_window`]), so edge evidence
///    cannot pull the offset. The default `split_penalty` forces a single
///    global shift, so the subset estimate yields one offset for all;
/// 5. warp **all** cues (not just the estimation subset) with that offset.
///
/// Decode cost is flat in media duration; peak memory is one window
/// (≈ 11.5 MB of f32). The heavy work runs on the blocking pool.
///
/// `max_windows` caps the sample budget: `None` keeps the default
/// head/middle/tail probe, `Some(1)` decodes ONLY the head window. Torrent
/// playback passes `Some(1)` — the media is served by the local relay while it
/// is still downloading, so touching the middle/tail would pull the back of the
/// file. Head-only still yields a usable offset because the default params
/// force a single global shift ([`tauri_plugin_mpv::extract::limit_windows`]).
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

        // 2. Offset-evidence cues: only cues fully inside the trimmed windows
        // participate in the estimate; on a sparse track that could be empty,
        // in which case fall back to the full track rather than refusing.
        let estimation_cues: Vec<SubtitleCue> = windows
            .iter()
            .flat_map(|w| cues_within_window(&drift_cues, w, SYNC_WINDOW_MARGIN_SECS))
            .collect();
        let estimation_cues = if estimation_cues.is_empty() {
            drift_cues.clone()
        } else {
            estimation_cues
        };

        // 3. Decode window by window; detect speech per window, place its spans
        // on the whole-media timeline via the chunk's `start_sec`, and keep only
        // the spans inside the window's voting core (the same trimmed range the
        // voting cues come from — see `spans_within_window`).
        let detector: Box<dyn jimaku_sync::Vad> = match vad.as_deref() {
            Some("energy") => Box::new(jimaku_sync::EnergyVad::default()),
            _ => Box::new(jimaku_sync::make_default_vad()),
        };
        let mut spans: Vec<jimaku_sync::JimakuSyncSpan> = Vec::new();
        let window_count = windows.len() as f64;
        let decoded = std::cell::Cell::new(0usize);
        tauri_plugin_mpv::extract::extract_audio_windows(
            &path,
            track_id,
            &windows,
            &mut |chunk| {
                let index = decoded.get();
                decoded.set(index + 1);
                emit.report("decode", (index + 1) as f64 / window_count);
                // `detector.detect` returns spans in **milliseconds** on the
                // chunk's local timeline (see `Vad::detect`), so placement is
                // `chunk.start_sec * 1000 + span` (same as the chunked path).
                let placed: Vec<jimaku_sync::JimakuSyncSpan> = detector
                    .detect(&chunk.samples, chunk.sample_rate)
                    .into_iter()
                    .map(|span| {
                        let start_ms = chunk.start_sec * 1000.0 + span.start as f64;
                        let end_ms = chunk.start_sec * 1000.0 + span.end as f64;
                        jimaku_sync::JimakuSyncSpan::new(
                            start_ms.round() as i64,
                            end_ms.round() as i64,
                        )
                    })
                    .collect();
                // Reference evidence is trimmed exactly like the voting cues, so
                // a span reaching into the margin cannot attract an offset.
                match windows.get(index) {
                    Some(window) => spans.extend(spans_within_window(
                        &placed,
                        window,
                        SYNC_WINDOW_MARGIN_SECS,
                    )),
                    // Unreachable: one chunk per window. Keep the evidence rather
                    // than silently dropping a chunk if the extractor changes.
                    None => spans.extend(placed),
                }
                emit.report("vad", (index + 1) as f64 / window_count);
                Ok(())
            },
        )?;
        if spans.is_empty() {
            return Err("no speech detected in the sampled audio windows".to_string());
        }

        // 4. One alignment pass over all windowed spans. The default params
        // force one global shift, so the estimation subset's offsets are all
        // equal — extend that single offset to the full cue list.
        emit.report("align", 0.0);
        let drift = jimaku_sync::spans_of(&estimation_cues);
        let alignment = jimaku_sync::best_alignment_with_progress(
            &spans,
            &drift,
            &jimaku_sync::JimakuSyncParams::default(),
            &mut |f| emit.report("align", f),
        );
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
    use tauri_plugin_mpv::extract::{AudioChunk, AudioPcm};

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

    /// One second of loud 440 Hz tone starting at `start_s`, used to build
    /// synthetic speech chunks.
    fn tone_chunk(start_s: f64, seconds: f64) -> AudioChunk {
        let sample_rate = 16_000_u32;
        let len = (sample_rate as f64 * seconds) as usize;
        let mut samples = vec![0.0_f32; len];
        for (i, sample) in samples.iter_mut().enumerate() {
            let t = start_s + (i as f64) / sample_rate as f64;
            *sample = 0.5 * (2.0 * std::f64::consts::PI * 440.0 * t).sin() as f32;
        }
        AudioChunk {
            samples,
            sample_rate,
            start_sec: start_s,
            is_last: false,
        }
    }

    #[test]
    fn chunked_pipeline_detects_speech_across_chunks() {
        // Two chunks, each carrying one 1 s tone burst at its local origin:
        // chunk 0 starts at 0 s (burst 0–1 s), chunk 1 starts at 10 s (burst
        // 10–11 s). The consumer must place each burst on the whole-file
        // timeline via `start_sec`, so the detected spans land at ~0–1 s and
        // ~10–11 s, not both at 0–1 s.
        let drift = vec![cue(0, 0.0, 1.0), cue(1, 10.0, 11.0)];
        let chunks = vec![tone_chunk(0.0, 1.0), tone_chunk(10.0, 1.0)];
        let mut handed = Vec::new();
        let result = run_sync_to_audio_from_file_chunked(
            &drift,
            Some("energy"),
            &mut |stage, _fraction| handed.push(stage.to_string()),
            |on_chunk| {
                for chunk in chunks.into_iter() {
                    on_chunk(chunk).map_err(|e| e)?;
                }
                Ok(())
            },
        )
        .expect("chunked sync should succeed");
        assert_eq!(result.len(), 2);
        // The two drift cues moved onto the two detected bursts; they must be
        // ~10 s apart from each other (the burst spacing), which only holds if
        // the second chunk's spans were offset by its `start_sec` = 10 s.
        let spacing = result[1].start - result[0].start;
        assert!(
            (spacing - 10.0).abs() < 0.5,
            "cues should land ~10 s apart (burst spacing), got {spacing}"
        );
        assert!(handed.iter().any(|s| s == "vad"));
        assert!(handed.iter().any(|s| s == "align"));
    }

    #[test]
    fn chunked_pipeline_surfaces_producer_error() {
        let drift = vec![cue(0, 0.0, 1.0)];
        let result = run_sync_to_audio_from_file_chunked(
            &drift,
            None,
            &mut |_stage, _fraction| {},
            |_on_chunk| Err("decode blew up".to_string()),
        );
        // The producer's error is carried through (the consumer still joins and
        // the pipeline reports the failure rather than a silent empty result).
        assert!(result.is_err());
    }

    #[test]
    fn chunked_pipeline_recovers_a_known_positive_offset() {
        // Offset gate (task #5). What the streaming code **owns** is: per-chunk
        // speech spans → placed on the media timeline via each chunk's
        // `start_sec` → warped onto the drift track. The VAD that *produces*
        // those spans is upstream (and is already covered by the integration
        // tests). So this test feeds the consumer a bounded channel of chunks
        // whose detected spans are known by construction, and asserts the whole
        // timeline recovers a +3.0 s shift — the exact end-to-end contract.
        //
        // Three bursts at irregular absolute times [4,6], [12,14], [17,19] s
        // (irregular so the recovered shift is a unique global maximum — see
        // chunked_pipeline_recovers note below). Drift is the same content
        // shifted EARLY by 3 s: [1,3], [9,11], [14,16]. Each burst sits fully
        // inside one chunk, so the per-chunk placement is exact.
        let sr = 16_000_u32;
        // 8 s chunk = 7 s silence + 1 s tone. Duty = 1/8 = 12.5%, far under
        // the energy VAD's ≈67% fire bound, so the tone is reliably flagged.
        //
        // **Exactness (why this is deterministic):** every burst is 1 s long and
        // sits on an integer second inside its chunk, and the energy VAD frames
        // on 20 ms boundaries — so the detected absolute span is exactly the
        // burst's [start, start+1] with no placement slop. That lets the offset
        // be computed exactly rather than fought empirically.
        let make_tone = move |start_sec: f64| -> AudioChunk {
            let len = 8 * sr as usize;
            let mut samples = vec![0.0_f32; len];
            for s in samples[(7 * sr as usize)..].iter_mut() {
                *s = 0.5;
            }
            AudioChunk {
                samples,
                sample_rate: sr,
                start_sec,
                is_last: false,
            }
        };
        // Bursts (absolute): one per chunk, each exactly the tone tail of its
        // chunk (chunk@start → burst at start+7). The chunks are spread evenly
        // across ~1400 s (one every 100 s) — NOT clustered near t=0 — to mirror
        // real operation, where drift is measured over the whole runtime and a
        // wrong fps ratio only diverges meaningfully toward the tail. A fixture
        // clustered in the first seconds lets a ratio like 24/25 absorb its own
        // scaling error into per-cue offsets and beat the identity ratio.
        let burst_starts: Vec<f64> = (0..15).map(|i| i as f64 * 100.0).collect();
        let (tx, rx) = std::sync::mpsc::sync_channel::<AudioChunk>(3);
        let producer_starts = burst_starts.clone();
        let producer = std::thread::spawn(move || {
            for chunk_start in producer_starts {
                let _ = tx.send(make_tone(chunk_start));
            }
        });
        // Speech (absolute): [start+7, start+8] for each chunk start, i.e.
        // [7,8], [107,108], … [1407,1408] s. Drift = same content 3 s EARLY, so
        // a global +3.0 s shift lands every drift cue exactly on its burst
        // (1000 ms overlap each). The ~92 s gaps between bursts far exceed the
        // cue length, so within ratio 1.0 the +3.0 s offset is the unique
        // maximum — and the spread out to 1408 s is wide enough that a wrong
        // fps ratio can't beat the identity ratio by absorbing its scaling
        // error into offsets (at 24/25 the last burst would land ~57 s off).
        let drift: Vec<SubtitleCue> = burst_starts
            .iter()
            .enumerate()
            .map(|(id, &chunk_start)| cue(id, chunk_start + 4.0, chunk_start + 5.0))
            .collect();
        let result = collect_and_align_spans(
            &drift,
            &jimaku_sync::EnergyVad::default(),
            &mut |_stage, _fraction| {},
            rx,
        )
        .expect("chunked offset-gate sync should succeed");
        producer.join().unwrap();

        let deltas: Vec<f64> = result
            .iter()
            .zip(drift.iter())
            .map(|(a, d)| a.start - d.start)
            .collect();
        // Every cue must move later by ≈ +3.0 s (the recovered global shift)
        // within the task's ±0.5 s tolerance. Report all deltas on failure.
        assert!(
            deltas.iter().all(|d| (d - 3.0).abs() <= 0.5),
            "expected a global +3.0 s shift onto the speech spans, got deltas {deltas:?}"
        );
    }
}
