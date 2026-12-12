// SPDX-License-Identifier: Apache-2.0
#![forbid(unsafe_code)]
//! JimakuSync — timing-only subtitle synchronization, imported from
//! `subomatic-core`.
//!
//! Only the two pieces that matter are vendored here — voice-activity
//! detection ([`vad`]) and the alignment engine ([`align`]). The subtitle
//! model, the format parsers and the WASM bindings are **not** imported:
//! Entei already parses subtitles natively ([`crate::parser`]) into
//! [`SubtitleCue`] (seconds, `f64`), and the WASM path is being retired.
//!
//! Boundary adapters convert between Entei's [`SubtitleCue`] and the engine's
//! [`JimakuSyncSpan`] (integer milliseconds). The engine itself is unchanged from
//! upstream, so its numeric output (frame-rate scan, offset grid, `f64`
//! rounding) matches the retired WASM build bit-for-bit for the same input.
//!
//! Upstream keeps this layer pure with `#![forbid(unsafe_code)]`; JimakuSync
//! applies the same lint and contains no `unsafe` blocks.
//!
//! This is the JimakuSync implementation, derived from subomatic-core
//! (c) Luca Gibelli, Apache-2.0. See `THIRD_PARTY_NOTICES.md` in the crate root
//! for attribution.

pub mod align;
pub mod vad;

pub use align::{
    best_alignment, best_alignment_with_progress, scale_time, JimakuSyncAlignment,
    JimakuSyncParams, SearchRange,
};
pub use vad::{EnergyVad, Vad, make_default_vad};
#[cfg(feature = "earshot")]
pub use vad::EarshotVad;

use crate::parser::SubtitleCue;

/// Exact NTSC film frame rate (24000/1001 ≈ 23.976) — the single source for the
/// alignment engine's play-rate scan. Mirrors upstream `subomatic-core`.
pub(crate) const NTSC_FILM_FPS: f64 = 24_000.0 / 1_001.0;

/// A half-open time interval in integer milliseconds: `[start, end)`.
///
/// Used both for subtitle cues and for reference voice-activity spans, since the
/// alignment engine treats every input as a set of intervals.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct JimakuSyncSpan {
    pub start: i64,
    pub end: i64,
}

impl JimakuSyncSpan {
    /// Create a span. If `end <= start` the span is considered empty.
    pub fn new(start: i64, end: i64) -> Self {
        JimakuSyncSpan { start, end }
    }

    /// Duration in milliseconds (0 if the span is empty).
    pub fn len(&self) -> i64 {
        self.end.saturating_sub(self.start).max(0)
    }

    /// Whether the span covers no time.
    pub fn is_empty(&self) -> bool {
        self.end <= self.start
    }

    /// Length of the overlap between two spans, in milliseconds (0 if disjoint).
    pub fn overlap(&self, other: &JimakuSyncSpan) -> i64 {
        self.end
            .min(other.end)
            .saturating_sub(self.start.max(other.start))
            .max(0)
    }

    /// This span moved later by `delta` ms (earlier if `delta` is negative).
    ///
    /// Saturating arithmetic keeps pathological times within `i64` bounds
    /// instead of overflowing.
    pub fn shifted(&self, delta: i64) -> JimakuSyncSpan {
        JimakuSyncSpan {
            start: self.start.saturating_add(delta),
            end: self.end.saturating_add(delta),
        }
    }
}

/// Convert a cue's second-based times to the engine's millisecond [`JimakuSyncSpan`].
///
/// `seconds * 1000.0` then `f64::round` (half-away-from-zero) — the same
/// conversion the retired WASM path performed on the browser side, so the
/// integer-ms grid the aligner sees is identical.
fn span_of(start_s: f64, end_s: f64) -> JimakuSyncSpan {
    JimakuSyncSpan::new((start_s * 1000.0).round() as i64, (end_s * 1000.0).round() as i64)
}

/// The engine's view of a subtitle track: one [`JimakuSyncSpan`] per cue, in order.
pub fn spans_of(cues: &[SubtitleCue]) -> Vec<JimakuSyncSpan> {
    cues.iter().map(|c| span_of(c.start, c.end)).collect()
}

/// Apply a [`Alignment`] warp to `cues`, returning new cues.
///
/// Mirrors upstream `Subtitle::apply_alignment`: each cue's time is first
/// scaled by the frame-rate ratio, then shifted by its per-cue offset
/// (`scale_time(t, ratio).saturating_add(offset)`). `text` is left untouched;
/// `id` is reindexed by position (0, 1, 2, …) so a caller can treat the result
/// as a fresh track.
pub fn apply_alignment(cues: &[SubtitleCue], alignment: &JimakuSyncAlignment) -> Vec<SubtitleCue> {
    cues.iter()
        .enumerate()
        .map(|(i, cue)| {
            let offset = alignment.offsets.get(i).copied().unwrap_or(0);
            SubtitleCue {
                id: i,
                start: scale_time((cue.start * 1000.0).round() as i64, alignment.fps_ratio)
                    .saturating_add(offset) as f64
                    / 1000.0,
                end: scale_time((cue.end * 1000.0).round() as i64, alignment.fps_ratio)
                    .saturating_add(offset) as f64
                    / 1000.0,
                text: cue.text.clone(),
            }
        })
        .collect()
}
