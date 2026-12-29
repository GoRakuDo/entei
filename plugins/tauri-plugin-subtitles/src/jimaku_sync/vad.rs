// SPDX-License-Identifier: Apache-2.0
//! Voice-activity detection: turning a decoded audio signal into the reference
//! speech [`JimakuSyncSpan`]s the aligner consumes.
//!
//! [`Vad`] is the pluggable interface. Two detectors implement it: [`EnergyVad`]
//! (a dependency-free energy-threshold fallback) and — behind the `earshot`
//! feature (on by default) — [`EarshotVad`], the pure-Rust `earshot` crate. The
//! neural [`EarshotVad`] judges spectral shape rather than just loudness, so it
//! does not false-trigger on music or SFX; it is the default detector.
//!
//! This file is the JimakuSync implementation, derived from subomatic-core
//! (c) Luca Gibelli, Apache-2.0. The numeric
//! behaviour (frame size, threshold, merge/filter) is unchanged from upstream
//! so detected spans match the retired WASM build.

use super::JimakuSyncSpan;

/// Turns a mono PCM signal into speech-activity spans.
pub trait Vad {
    /// Detect speech [`JimakuSyncSpan`]s in mono `samples` (f32 in roughly `[-1.0, 1.0]`)
    /// sampled at `sample_rate` Hz.
    fn detect(&self, samples: &[f32], sample_rate: u32) -> Vec<JimakuSyncSpan>;

    /// [`detect`](Vad::detect) that reports progress as a fraction in
    /// `0.0..=1.0`, letting a front-end drive a progress bar while a long track
    /// is scanned. The default runs `detect` and reports completion in one step;
    /// detectors with a cheap-to-sample main loop (e.g. [`EnergyVad`]) override
    /// this to report incrementally.
    fn detect_with_progress(
        &self,
        samples: &[f32],
        sample_rate: u32,
        progress: &mut dyn FnMut(f64),
    ) -> Vec<JimakuSyncSpan> {
        let spans = self.detect(samples, sample_rate);
        progress(1.0);
        spans
    }
}

/// Construct the crate's default voice-activity detector: [`EarshotVad`] when
/// the `earshot` feature is on, else [`EnergyVad`]. Lets the streaming sync
/// consumer box the default without each call site duplicating the feature
/// `cfg`.
pub fn make_default_vad() -> impl Vad {
    #[cfg(feature = "earshot")]
    return EarshotVad::default();
    #[cfg(not(feature = "earshot"))]
    return EnergyVad::default();
}

/// A simple energy-threshold voice-activity detector.
///
/// Frames the signal, marks frames whose RMS energy exceeds
/// `threshold_factor × mean energy` as speech, merges spans separated by gaps no
/// larger than `merge_gap_ms`, and drops spans shorter than `min_speech_ms`.
/// Crude but dependency-free and good enough to seed alignment.
///
/// Being a *relative* (mean-based) detector, it needs contrast between speech
/// and quieter regions; a uniformly loud signal produces no spans. Swap in a
/// model-based [`Vad`] when that matters.
#[derive(Clone, Copy, Debug)]
pub struct EnergyVad {
    /// Analysis frame size, in milliseconds.
    pub frame_ms: u32,
    /// A frame is speech when its RMS energy exceeds this multiple of the mean.
    pub threshold_factor: f32,
    /// Discard detected spans shorter than this, in milliseconds.
    pub min_speech_ms: i64,
    /// Bridge speech spans separated by a gap no larger than this, in milliseconds.
    pub merge_gap_ms: i64,
}

impl Default for EnergyVad {
    fn default() -> Self {
        EnergyVad {
            frame_ms: 20,
            threshold_factor: 1.5,
            min_speech_ms: 100,
            merge_gap_ms: 200,
        }
    }
}

impl Vad for EnergyVad {
    fn detect(&self, samples: &[f32], sample_rate: u32) -> Vec<JimakuSyncSpan> {
        self.detect_with_progress(samples, sample_rate, &mut |_| {})
    }

    // Hot numeric loop: keep speed optimization even under release opt-level = "s".
    #[optimize(speed)]
    fn detect_with_progress(
        &self,
        samples: &[f32],
        sample_rate: u32,
        progress: &mut dyn FnMut(f64),
    ) -> Vec<JimakuSyncSpan> {
        if samples.is_empty() || sample_rate == 0 {
            progress(1.0);
            return Vec::new();
        }
        let sample_rate = i64::from(sample_rate);
        let frame_len =
            (i64::from(self.frame_ms).saturating_mul(sample_rate) / 1000).max(1) as usize;
        let total_samples = samples.len() as i64;

        // RMS energy per frame; non-finite samples contribute no energy. This
        // single linear pass is the bulk of the work, so we sample progress
        // across it (sparsely — the work is the arithmetic, not these calls).
        let num_frames = samples.len().div_ceil(frame_len);
        let mut energies: Vec<f32> = Vec::with_capacity(num_frames);
        for (i, frame) in samples.chunks(frame_len).enumerate() {
            let sum_sq: f32 = frame
                .iter()
                .map(|&s| if s.is_finite() { s * s } else { 0.0 })
                .sum();
            energies.push((sum_sq / frame.len() as f32).sqrt());
            if i & 8191 == 0 {
                progress(i as f64 / num_frames as f64);
            }
        }

        let mean = energies.iter().sum::<f32>() / energies.len() as f32;
        let threshold = mean * self.threshold_factor;

        // Map a frame index to milliseconds via its sample position (drift-free,
        // and clamped to the real duration so the last partial frame can't run
        // past the end of the audio).
        let frame_to_ms = |frame_idx: usize| -> i64 {
            let sample = (frame_idx as i64)
                .saturating_mul(frame_len as i64)
                .min(total_samples);
            sample.saturating_mul(1000) / sample_rate
        };

        // Contiguous above-threshold frames become raw spans.
        let mut spans: Vec<JimakuSyncSpan> = Vec::new();
        let mut frame = 0usize;
        while frame < energies.len() {
            if energies[frame] > threshold {
                let start = frame;
                while frame < energies.len() && energies[frame] > threshold {
                    frame += 1;
                }
                spans.push(JimakuSyncSpan::new(frame_to_ms(start), frame_to_ms(frame)));
            } else {
                frame += 1;
            }
        }

        progress(1.0);
        merge_and_filter(spans, self.merge_gap_ms, self.min_speech_ms)
    }
}

/// A neural voice-activity detector backed by the pure-Rust [`earshot`] crate
/// (FFI-free, so the crate stays clean). Sharper than [`EnergyVad`] on real
/// speech — it judges spectral shape, not just loudness, so it does not
/// false-trigger on music or SFX — at the cost of one dependency, so it lives
/// behind the `earshot` feature and is the default detector.
///
/// `earshot` consumes 16 kHz mono frames of exactly 256 samples (16 ms), so the
/// input is resampled to 16 kHz first. Resampling preserves wall-clock time, so
/// the returned spans are still on the original timeline.
///
/// This is the JimakuSync implementation, derived from subomatic-core
/// (c) Luca Gibelli, Apache-2.0. Frame length, sample rate, pre-processing
/// (resample + sanitize/clamp) and post-processing (merge/filter) are unchanged
/// from upstream so detected spans match the retired WASM build.
#[cfg(feature = "earshot")]
#[derive(Clone, Copy, Debug)]
pub struct EarshotVad {
    /// A 16 ms frame counts as speech when its score exceeds this. `earshot`
    /// scores in `[0, 1]`; 0.5 is the usual voice threshold.
    pub threshold: f32,
    /// Discard detected spans shorter than this, in milliseconds.
    pub min_speech_ms: i64,
    /// Bridge speech spans separated by a gap no larger than this, in milliseconds.
    pub merge_gap_ms: i64,
}

#[cfg(feature = "earshot")]
impl Default for EarshotVad {
    fn default() -> Self {
        EarshotVad {
            threshold: 0.5,
            min_speech_ms: 100,
            merge_gap_ms: 200,
        }
    }
}

#[cfg(feature = "earshot")]
impl Vad for EarshotVad {
    fn detect(&self, samples: &[f32], sample_rate: u32) -> Vec<JimakuSyncSpan> {
        self.detect_with_progress(samples, sample_rate, &mut |_| {})
    }

    fn detect_with_progress(
        &self,
        samples: &[f32],
        sample_rate: u32,
        progress: &mut dyn FnMut(f64),
    ) -> Vec<JimakuSyncSpan> {
        // earshot's fixed frame: 256 samples = 16 ms at 16 kHz.
        const FRAME: usize = 256;
        const FRAME_MS: i64 = 16;
        if samples.is_empty() || sample_rate == 0 {
            progress(1.0);
            return Vec::new();
        }

        let audio = resample_to_16k(samples, sample_rate);
        let mut detector = earshot::Detector::default();

        // Walk fixed frames, recording runs of above-threshold (speech) frames.
        // Frame `i` spans `[i, i+1) * FRAME_MS` on the original timeline.
        let num_frames = (audio.len() / FRAME).max(1);
        let mut spans: Vec<JimakuSyncSpan> = Vec::new();
        let mut run_start: Option<usize> = None;
        for (idx, frame) in audio.as_chunks::<FRAME>().0.iter().enumerate() {
            // `predict_f32` scores the 256-sample frame in `[0, 1]`.
            let speech = detector.predict_f32(frame);
            match (speech > self.threshold, run_start) {
                (true, None) => run_start = Some(idx),
                (false, Some(start)) => {
                    spans.push(JimakuSyncSpan::new(start as i64 * FRAME_MS, idx as i64 * FRAME_MS));
                    run_start = None;
                }
                _ => {}
            }
            if idx & 8191 == 0 {
                progress(idx as f64 / num_frames as f64);
            }
        }
        if let Some(start) = run_start {
            // Extend a still-open run to the true end of the audio, so speech that
            // continues into the dropped final partial frame (< 16 ms) isn't
            // truncated at the last whole-frame boundary.
            let end_ms = audio.len() as i64 * 1000 / 16_000;
            spans.push(JimakuSyncSpan::new(start as i64 * FRAME_MS, end_ms));
        }
        progress(1.0);

        merge_and_filter(spans, self.merge_gap_ms, self.min_speech_ms)
    }
}

/// Resample a mono f32 signal to 16 kHz by linear interpolation, sanitizing
/// non-finite samples and clamping to `[-1, 1]` (earshot's required range).
/// Quality is intentionally modest: a VAD only needs the speech envelope.
#[cfg(feature = "earshot")]
// Hot numeric loop: keep speed optimization even under release opt-level = "s".
#[optimize(speed)]
fn resample_to_16k(samples: &[f32], sample_rate: u32) -> Vec<f32> {
    const TARGET: f64 = 16_000.0;
    let sanitize = |s: f32| {
        if s.is_finite() {
            s.clamp(-1.0, 1.0)
        } else {
            0.0
        }
    };
    if sample_rate == 16_000 {
        return samples.iter().map(|&s| sanitize(s)).collect();
    }
    let src_rate = f64::from(sample_rate);
    let out_len = ((samples.len() as f64) * TARGET / src_rate).floor() as usize;
    let mut out = Vec::with_capacity(out_len);
    for j in 0..out_len {
        let pos = j as f64 * src_rate / TARGET;
        let i = pos.floor() as usize;
        let frac = (pos - i as f64) as f32;
        let a = samples.get(i).copied().map(sanitize).unwrap_or(0.0);
        let b = samples.get(i + 1).copied().map(sanitize).unwrap_or(a);
        out.push(a + (b - a) * frac);
    }
    out
}

/// Merge ordered spans separated by a gap no larger than `merge_gap_ms`, then
/// drop any shorter than `min_speech_ms`.
fn merge_and_filter(spans: Vec<JimakuSyncSpan>, merge_gap_ms: i64, min_speech_ms: i64) -> Vec<JimakuSyncSpan> {
    let mut merged: Vec<JimakuSyncSpan> = Vec::with_capacity(spans.len());
    for span in spans {
        match merged.last_mut() {
            Some(last) if span.start.saturating_sub(last.end) <= merge_gap_ms => {
                last.end = last.end.max(span.end);
            }
            _ => merged.push(span),
        }
    }
    merged.retain(|s| s.len() >= min_speech_ms);
    merged
}

