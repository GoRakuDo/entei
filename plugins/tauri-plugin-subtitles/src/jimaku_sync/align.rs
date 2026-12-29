// SPDX-License-Identifier: Apache-2.0
//! The alignment engine.
//!
//! Both the reference (voice-activity spans, or a known-good subtitle's cues)
//! and the target subtitle are treated as sets of time [`JimakuSyncSpan`]s.
//! [`JimakuSyncAlignment`] finds the timing correction that maximizes their
//! overlap.
//!
//! One unified dynamic program does both jobs: `align_offsets` assigns each
//! cue an offset on a quantized grid, maximizing total overlap minus a
//! `split_penalty` per change of offset between consecutive cues.
//! `split_penalty = i64::MAX` forces a single shared offset (a global shift,
//! ffsubsync-style); smaller values allow piecewise shifts that absorb ad-breaks
//! or different cuts (alass-style). [`best_alignment`] wraps that in a scan over
//! common frame-rate ratios to also correct play-rate drift (e.g. 23.976↔25).
//!
//! This file is the JimakuSync implementation, derived from subomatic-core
//! (c) Luca Gibelli, Apache-2.0. The dynamic
//! program, the offset grid, the frame-rate scan order and every `f64` rounding
//! are byte-for-byte the upstream algorithm, so a sync run here produces the
//! same cue timings as the retired WASM build for identical input.

use super::{JimakuSyncSpan, NTSC_FILM_FPS};

/// The range of offsets to search, in milliseconds.
#[derive(Clone, Copy, Debug)]
pub struct SearchRange {
    pub min_delta: i64,
    pub max_delta: i64,
    pub step: i64,
}

impl Default for SearchRange {
    fn default() -> Self {
        // ±60 s at 20 ms resolution: covers typical real-world offsets.
        SearchRange {
            min_delta: -60_000,
            max_delta: 60_000,
            step: 20,
        }
    }
}

/// Parameters for `align_offsets` / [`best_alignment`].
#[derive(Clone, Copy, Debug)]
pub struct JimakuSyncParams {
    pub range: SearchRange,
    /// Overlap (ms) charged each time consecutive cues take a different offset.
    /// `i64::MAX` forces one global shift; smaller values permit piecewise shifts
    /// (ad-breaks, different cuts). Tunable.
    pub split_penalty: i64,
}

impl Default for JimakuSyncParams {
    fn default() -> Self {
        // Default to a single global shift; lower `split_penalty` to allow splits.
        JimakuSyncParams {
            range: SearchRange::default(),
            split_penalty: i64::MAX,
        }
    }
}

/// The chosen warp: a global frame-rate scale plus a per-cue offset applied
/// after scaling, with the alignment's overlap score.
#[derive(Clone, Debug)]
pub struct JimakuSyncAlignment {
    pub fps_ratio: f64,
    pub offsets: Vec<i64>,
    pub score: i64,
}

// Upstream derived `PartialEq` on this struct; JimakuSync keeps the same
// element-wise comparison (all three fields must match) so tests that assert
// `Alignment == Alignment` behave identically.
impl PartialEq for JimakuSyncAlignment {
    fn eq(&self, other: &Self) -> bool {
        self.fps_ratio == other.fps_ratio
            && self.offsets == other.offsets
            && self.score == other.score
    }
}

/// Merge spans into sorted, disjoint intervals (overlapping or touching spans are
/// combined) so overlap is measured against their union rather than
/// double-counted where reference spans overlap.
fn merge_spans(spans: &[JimakuSyncSpan]) -> Vec<JimakuSyncSpan> {
    let mut sorted: Vec<JimakuSyncSpan> = spans.iter().copied().filter(|s| !s.is_empty()).collect();
    sorted.sort_by_key(|s| s.start);

    let mut merged: Vec<JimakuSyncSpan> = Vec::with_capacity(sorted.len());
    for span in sorted {
        match merged.last_mut() {
            Some(last) if span.start <= last.end => last.end = last.end.max(span.end),
            _ => merged.push(span),
        }
    }
    merged
}

/// The offsets to evaluate, from `min_delta` to `max_delta` in `step` increments.
fn delta_grid(range: SearchRange) -> Vec<i64> {
    let step = range.step.max(1);
    let mut grid = Vec::new();
    let mut delta = range.min_delta;
    while delta <= range.max_delta {
        grid.push(delta);
        let Some(next) = delta.checked_add(step) else {
            break;
        };
        delta = next;
    }
    grid
}

/// Cumulative coverage of sorted, disjoint reference intervals, for O(log n)
/// total-overlap queries instead of an O(n) per-shift scan.
///
/// `covered(t)` is the total reference length lying before `t`; the overlap of
/// any interval `[a, b)` with the reference union is then exactly
/// `covered(b) - covered(a)`. This is an *exact* rewrite of the naive per-span
/// sum — not an approximation — so the alignment it yields is identical, just
/// far cheaper. The `coverage_overlap_matches_naive_scan` test pins that
/// equivalence against [`overlap_at`].
struct Coverage {
    /// Interval start times, ascending (one per disjoint reference interval).
    starts: Vec<i64>,
    /// Matching interval end times.
    ends: Vec<i64>,
    /// `prefix[i]` = total length of intervals `0..i` (so `prefix[0] == 0`).
    prefix: Vec<i64>,
}

impl Coverage {
    /// Build from already-merged (sorted, disjoint) reference spans.
    fn new(merged: &[JimakuSyncSpan]) -> Self {
        let mut starts = Vec::with_capacity(merged.len());
        let mut ends = Vec::with_capacity(merged.len());
        let mut prefix = Vec::with_capacity(merged.len());
        let mut total = 0i64;
        for span in merged {
            starts.push(span.start);
            ends.push(span.end);
            prefix.push(total);
            total = total.saturating_add(span.end - span.start);
        }
        Coverage {
            starts,
            ends,
            prefix,
        }
    }

    /// Total reference length lying strictly before `t`.
    // Hot numeric loop: keep speed optimization even under release opt-level = "s".
    #[optimize(speed)]
    fn covered(&self, t: i64) -> i64 {
        // Intervals whose start precedes `t`. Since they're sorted and disjoint,
        // all but the last also *end* before `t` (their full length is
        // `prefix[i-1]`); the last is clipped to `t`.
        let i = self.starts.partition_point(|&s| s < t);
        if i == 0 {
            return 0;
        }
        self.prefix[i - 1] + (self.ends[i - 1].min(t) - self.starts[i - 1])
    }

    /// Exact total overlap between `span` and the reference union.
    // Hot numeric loop: keep speed optimization even under release opt-level = "s".
    #[optimize(speed)]
    fn overlap(&self, span: JimakuSyncSpan) -> i64 {
        (self.covered(span.end) - self.covered(span.start)).max(0)
    }
}

/// Overlap (ms) between one `cue` shifted by `delta` and the (disjoint)
/// reference, by a direct per-span scan. Retained only as the exact oracle the
/// fast [`Coverage`] path is tested against.
#[cfg(test)]
fn overlap_at(reference: &[JimakuSyncSpan], cue: JimakuSyncSpan, delta: i64) -> i64 {
    let shifted = cue.shifted(delta);
    reference.iter().map(|r| shifted.overlap(r)).sum()
}

/// Index of the highest score, breaking ties toward the offset closest to zero
/// so a no-evidence (all-equal) result lands on the smallest shift.
// Hot numeric loop: keep speed optimization even under release opt-level = "s".
#[optimize(speed)]
fn best_index(scores: &[i64], deltas: &[i64]) -> usize {
    let mut best = 0usize;
    for (i, (&score, &delta)) in scores.iter().zip(deltas).enumerate() {
        if score > scores[best]
            || (score == scores[best] && delta.unsigned_abs() < deltas[best].unsigned_abs())
        {
            best = i;
        }
    }
    best
}

/// Assign each cue an offset (ms, to add) via the piecewise dynamic program,
/// reporting progress as a fraction in `0.0..=1.0` of cues processed so a caller
/// (e.g. the webview) can drive a progress bar. The dynamic program is the
/// dominant cost of a sync, so its inner cue loop is the natural place to sample
/// progress.
///
/// Returns the per-cue offsets and the alignment's score (total overlap minus
/// split penalties). See the module docs for the `split_penalty` knob.
// Hot numeric loop: keep speed optimization even under release opt-level = "s".
#[optimize(speed)]
pub(crate) fn align_offsets_with_progress(
    reference: &[JimakuSyncSpan],
    cues: &[JimakuSyncSpan],
    params: &JimakuSyncParams,
    progress: &mut dyn FnMut(f64),
) -> (Vec<i64>, i64) {
    if cues.is_empty() {
        return (Vec::new(), 0);
    }
    let reference = merge_spans(reference);
    let deltas = delta_grid(params.range);
    if reference.is_empty() || deltas.is_empty() {
        return (vec![0; cues.len()], 0);
    }
    let coverage = Coverage::new(&reference);

    // Fast path for the default global-shift configuration
    // (`split_penalty == i64::MAX`): the piecewise DP below never switches
    // offsets in this configuration — `switch_score` is `dp[prev_best] -
    // i64::MAX` (saturating, i.e. ~0) and `dp[k] >= 0` always wins it, so
    // every cue simply stays at its own delta and the final score per delta
    // is the plain cumulative sum of overlaps. That means the O(cues × deltas)
    // `back` table (`cue count × delta count × 8 B` — ~168 MB for a 4-hour
    // film at 3500 cues × 6001 deltas) buys nothing: accumulate one score per
    // delta (O(deltas) memory), argmax at the end, and every offset is that
    // winning delta. The saturating addition order matches the DP row update
    // exactly, so the result is identical.
    if params.split_penalty == i64::MAX {
        let mut cumulative: Vec<i64> = vec![0; deltas.len()];
        let total = cues.len() as f64;
        for (idx, cue) in cues.iter().enumerate() {
            for (k, &delta) in deltas.iter().enumerate() {
                cumulative[k] = cumulative[k].saturating_add(coverage.overlap(cue.shifted(delta)));
            }
            if idx % 64 == 0 {
                progress((idx + 1) as f64 / total);
            }
        }
        progress(1.0);
        let k = best_index(&cumulative, &deltas);
        return (vec![deltas[k]; cues.len()], cumulative[k]);
    }

    // `dp[k]` = best score for cues so far with the current cue at `deltas[k]`.
    let mut dp: Vec<i64> = deltas
        .iter()
        .map(|&delta| coverage.overlap(cues[0].shifted(delta)))
        .collect();
    // `back[i][k]` = delta-index chosen for cue `i`, given cue `i+1` sits at `k`.
    let mut back: Vec<Vec<usize>> = Vec::with_capacity(cues.len().saturating_sub(1));

    let total = (cues.len() - 1).max(1) as f64;
    for (idx, &cue) in cues[1..].iter().enumerate() {
        let prev_best = best_index(&dp, &deltas);
        // Cost of arriving from a *different* previous offset (a split).
        let switch_score = dp[prev_best].saturating_sub(params.split_penalty);

        let mut row = vec![0i64; deltas.len()];
        let mut row_back = vec![0usize; deltas.len()];
        for (k, &delta) in deltas.iter().enumerate() {
            // Staying at the same offset (no penalty) vs. switching (penalty).
            let (from, base) = if dp[k] >= switch_score {
                (k, dp[k])
            } else {
                (prev_best, switch_score)
            };
            row[k] = coverage.overlap(cue.shifted(delta)).saturating_add(base);
            row_back[k] = from;
        }
        dp = row;
        back.push(row_back);
        // Sample progress every so often (the inner delta loop, not these calls,
        // is the cost) so the front-end can advance a bar without flooding it.
        if idx % 64 == 0 {
            progress((idx + 1) as f64 / total);
        }
    }
    progress(1.0);

    // Backtrack from the best final cell.
    let mut k = best_index(&dp, &deltas);
    let score = dp[k];
    let mut offsets = vec![0i64; cues.len()];
    offsets[cues.len() - 1] = deltas[k];
    for i in (1..cues.len()).rev() {
        k = back[i - 1][k];
        offsets[i - 1] = deltas[k];
    }
    (offsets, score)
}

/// Common play-rate conversion ratios to test for frame-rate drift, using exact
/// NTSC fractions (23.976 = 24000/1001, 29.97 = 30000/1001).
fn fps_ratios() -> [f64; 9] {
    let film = NTSC_FILM_FPS; // 23.976 (NTSC film)
    let video = 30_000.0 / 1_001.0; // 29.97
    [
        1.0,
        25.0 / 24.0,
        24.0 / 25.0,
        24.0 / film,
        film / 24.0,
        25.0 / film,
        film / 25.0,
        30.0 / video,
        video / 30.0,
    ]
}

/// Scale a timestamp by a frame-rate `ratio` (saturating float→int cast).
pub fn scale_time(t: i64, ratio: f64) -> i64 {
    (t as f64 * ratio).round() as i64
}

/// Find the best [`JimakuSyncAlignment`] (frame-rate ratio + per-cue offsets) by scanning
/// common play-rate ratios and running `align_offsets` for each.
pub fn best_alignment(reference: &[JimakuSyncSpan], cues: &[JimakuSyncSpan], params: &JimakuSyncParams) -> JimakuSyncAlignment {
    best_alignment_with_progress(reference, cues, params, &mut |_| {})
}

/// [`best_alignment`] that reports overall progress as a fraction in `0.0..=1.0`.
///
/// The scan tries [`fps_ratios`] in turn, so each ratio owns an equal `1/N`
/// slice of the bar and the per-cue progress from `align_offsets_with_progress`
/// fills that slice — giving smooth, monotonic forward motion across the whole
/// search.
pub fn best_alignment_with_progress(
    reference: &[JimakuSyncSpan],
    cues: &[JimakuSyncSpan],
    params: &JimakuSyncParams,
    progress: &mut dyn FnMut(f64),
) -> JimakuSyncAlignment {
    let mut best = JimakuSyncAlignment {
        fps_ratio: 1.0,
        offsets: vec![0; cues.len()],
        score: i64::MIN,
    };
    let ratios = fps_ratios();
    let n = ratios.len() as f64;
    // Prefer the identity ratio (1.0, first in `ratios`) unless another ratio
    // wins by a clear margin. The scores are total overlap in ms, so the margin
    // is scaled to the reference's total speech length — a small cue set
    // clustered near the start can otherwise let a ratio like 24/25 absorb its
    // own scaling error into per-cue offsets and win by a hair, when over a
    // full runtime that ratio would drift far off and lose. The identity ratio
    // needs no margin (a genuine speed shift scores well above it anyway).
    let reference_speech_ms: i64 = reference.iter().map(|s| s.len()).sum();
    let overlap_score_margin = (reference_speech_ms as f64 * 0.02) as i64;
    for (i, ratio) in ratios.into_iter().enumerate() {
        let scaled: Vec<JimakuSyncSpan> = cues
            .iter()
            .map(|c| JimakuSyncSpan::new(scale_time(c.start, ratio), scale_time(c.end, ratio)))
            .collect();
        let base = i as f64 / n;
        let (offsets, score) =
            align_offsets_with_progress(reference, &scaled, params, &mut |local| {
                progress(base + local / n);
            });
        // The identity ratio (index 0) wins all ties; every other ratio must
        // clear the margin to displace it.
        let margin = if i == 0 { 0 } else { overlap_score_margin };
        if score > best.score + margin {
            best = JimakuSyncAlignment {
                fps_ratio: ratio,
                offsets,
                score,
            };
        }
    }
    progress(1.0);
    best
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spans<const N: usize>(intervals: [(i64, i64); N]) -> Vec<JimakuSyncSpan> {
        intervals.iter().map(|&(a, b)| JimakuSyncSpan::new(a, b)).collect()
    }

    /// The fast prefix-sum [`Coverage`] must return the *exact* same overlap as
    /// the naive per-span scan ([`overlap_at`]) — it's an optimization, not an
    /// approximation. A randomized oracle check over many references, cues and
    /// shifts (deliberately ranging past the reference ends and through the
    /// boundary cases that trip such code up).
    #[test]
    fn coverage_overlap_matches_naive_scan() {
        // Deterministic xorshift PRNG (keeps the core dependency-free).
        struct Rng(u64);
        impl Rng {
            fn bits(&mut self) -> u64 {
                self.0 ^= self.0 << 13;
                self.0 ^= self.0 >> 7;
                self.0 ^= self.0 << 17;
                self.0
            }
            fn range(&mut self, n: i64) -> i64 {
                (self.bits() % n as u64) as i64
            }
        }
        let mut rng = Rng(0x9E37_79B9_7F4A_7C15);

        for _ in 0..5_000 {
            // Build a random reference, then merge it into the sorted, disjoint
            // form the engine feeds Coverage.
            let mut t = rng.range(40);
            let mut raw = Vec::new();
            for _ in 0..rng.range(7) {
                t += rng.range(25); // gap (>= 0; 0 means touching)
                let len = 1 + rng.range(35);
                raw.push(JimakuSyncSpan::new(t, t + len));
                t += len;
            }
            let merged = merge_spans(&raw);
            let coverage = Coverage::new(&merged);

            let a = rng.range(160) - 20;
            let cue = JimakuSyncSpan::new(a, a + rng.range(50));
            let delta = rng.range(120) - 60;

            assert_eq!(
                coverage.overlap(cue.shifted(delta)),
                overlap_at(&merged, cue, delta),
                "mismatch: merged={merged:?} cue={cue:?} delta={delta}"
            );
        }
    }

    #[test]
    fn coverage_overlap_boundary_cases() {
        let merged = merge_spans(&spans([(10, 20), (30, 40)]));
        let c = Coverage::new(&merged);
        assert_eq!(c.overlap(JimakuSyncSpan::new(0, 5)), 0); // entirely before
        assert_eq!(c.overlap(JimakuSyncSpan::new(50, 60)), 0); // entirely after
        assert_eq!(c.overlap(JimakuSyncSpan::new(10, 20)), 10); // exactly one interval
        assert_eq!(c.overlap(JimakuSyncSpan::new(20, 30)), 0); // the gap (half-open)
        assert_eq!(c.overlap(JimakuSyncSpan::new(15, 35)), 10); // [15,20)=5 + [30,35)=5
        assert_eq!(c.overlap(JimakuSyncSpan::new(0, 100)), 20); // spans both + the gap
        assert_eq!(c.overlap(JimakuSyncSpan::new(25, 25)), 0); // empty query
        assert_eq!(Coverage::new(&[]).overlap(JimakuSyncSpan::new(0, 100)), 0); // empty reference
    }

    #[test]
    fn merge_spans_unions_overlapping_intervals() {
        let merged = merge_spans(&spans([(0, 100), (50, 150), (200, 250)]));
        assert_eq!(merged, spans([(0, 150), (200, 250)]));
    }

    #[test]
    fn align_recovers_a_two_segment_split() {
        // First three cues are 1 s late; the last three are 4 s late (ad break).
        let reference = spans([
            (1_000, 2_000),
            (3_000, 4_000),
            (5_000, 6_000),
            (10_000, 11_000),
            (12_000, 13_000),
            (14_000, 15_000),
        ]);
        let cues: Vec<JimakuSyncSpan> = reference
            .iter()
            .enumerate()
            .map(|(i, r)| r.shifted(if i < 3 { 1_000 } else { 4_000 }))
            .collect();

        let params = JimakuSyncParams {
            range: SearchRange::default(),
            split_penalty: 200,
        };
        let (offsets, _) = align_offsets_with_progress(&reference, &cues, &params, &mut |_| {});

        for (i, &off) in offsets.iter().enumerate() {
            let expected = if i < 3 { -1_000 } else { -4_000 };
            assert!(
                (off - expected).abs() <= SearchRange::default().step,
                "cue {i}: expected ~{expected}, got {off}"
            );
        }
    }

    /// The `split_penalty == i64::MAX` fast path must produce the exact same
    /// offsets and score as the piecewise DP it replaced. The naive DP is
    /// re-implemented here (test-only, with the backtracking table) and a
    /// randomized oracle check compares both over many reference/cue sets.
    #[test]
    fn infinite_penalty_fast_path_matches_the_piecewise_dp() {
        struct Rng(u64);
        impl Rng {
            fn bits(&mut self) -> u64 {
                self.0 ^= self.0 << 13;
                self.0 ^= self.0 >> 7;
                self.0 ^= self.0 << 17;
                self.0
            }
            fn range(&mut self, n: i64) -> i64 {
                (self.bits() % n as u64) as i64
            }
        }
        let mut rng = Rng(0x1234_5678_9ABC_DEF0);

        // Naive replica of the pre-optimization DP (with back table).
        fn naive_dp(
            reference: &[JimakuSyncSpan],
            cues: &[JimakuSyncSpan],
            params: &JimakuSyncParams,
        ) -> (Vec<i64>, i64) {
            if cues.is_empty() {
                return (Vec::new(), 0);
            }
            let merged = merge_spans(reference);
            let deltas = delta_grid(params.range);
            if merged.is_empty() || deltas.is_empty() {
                return (vec![0; cues.len()], 0);
            }
            let coverage = Coverage::new(&merged);
            let mut dp: Vec<i64> = deltas
                .iter()
                .map(|&delta| coverage.overlap(cues[0].shifted(delta)))
                .collect();
            let mut back: Vec<Vec<usize>> = Vec::new();
            for cue in &cues[1..] {
                let prev_best = best_index(&dp, &deltas);
                let switch_score = dp[prev_best].saturating_sub(params.split_penalty);
                let mut row = vec![0i64; deltas.len()];
                let mut row_back = vec![0usize; deltas.len()];
                for (k, &delta) in deltas.iter().enumerate() {
                    let (from, base) = if dp[k] >= switch_score {
                        (k, dp[k])
                    } else {
                        (prev_best, switch_score)
                    };
                    row[k] = coverage.overlap(cue.shifted(delta)).saturating_add(base);
                    row_back[k] = from;
                }
                dp = row;
                back.push(row_back);
            }
            let mut k = best_index(&dp, &deltas);
            let score = dp[k];
            let mut offsets = vec![0i64; cues.len()];
            offsets[cues.len() - 1] = deltas[k];
            for i in (1..cues.len()).rev() {
                k = back[i - 1][k];
                offsets[i - 1] = deltas[k];
            }
            (offsets, score)
        }

        for _ in 0..200 {
            // Random reference spans on a coarse timeline.
            let mut t = rng.range(30_000);
            let mut reference = Vec::new();
            for _ in 0..rng.range(20) {
                t += rng.range(2_000);
                let len = 200 + rng.range(3_000);
                reference.push(JimakuSyncSpan::new(t, t + len));
                t += len;
            }
            // Cues: random subset-ish spread of the timeline.
            let mut cues = Vec::new();
            let mut c = rng.range(1_000);
            for _ in 0..rng.range(60) {
                c += rng.range(3_000);
                let len = 300 + rng.range(2_000);
                cues.push(JimakuSyncSpan::new(c, c + len));
            }
            let params = JimakuSyncParams::default();
            let fast = align_offsets_with_progress(&reference, &cues, &params, &mut |_| {});
            let naive = naive_dp(&reference, &cues, &params);
            assert_eq!(fast, naive, "fast path diverged\nref={reference:?}\ncues={cues:?}");
        }
    }

    #[test]
    fn align_with_infinite_penalty_is_a_global_shift() {
        let reference = spans([(1_000, 2_000), (5_000, 6_000), (9_000, 10_000)]);
        let cues: Vec<JimakuSyncSpan> = reference.iter().map(|s| s.shifted(1_500)).collect();

        let (offsets, _) =
            align_offsets_with_progress(&reference, &cues, &JimakuSyncParams::default(), &mut |_| {});

        assert!(offsets.iter().all(|&o| o == offsets[0]), "offsets differ");
        assert!((offsets[0] + 1_500).abs() <= SearchRange::default().step);
    }

    #[test]
    fn align_with_no_cues_is_empty() {
        let (offsets, score) = align_offsets_with_progress(
            &spans([(0, 1_000)]),
            &spans([]),
            &JimakuSyncParams::default(),
            &mut |_| {},
        );
        assert!(offsets.is_empty());
        assert_eq!(score, 0);
    }

    #[test]
    fn progress_is_monotonic_bounded_and_matches_plain_result() {
        let reference = spans([(1_000, 2_000), (5_000, 6_000), (9_000, 10_000)]);
        let cues: Vec<JimakuSyncSpan> = reference.iter().map(|s| s.shifted(1_500)).collect();

        let mut seen: Vec<f64> = Vec::new();
        let with =
            best_alignment_with_progress(&reference, &cues, &JimakuSyncParams::default(), &mut |f| {
                seen.push(f)
            });

        assert!(!seen.is_empty(), "no progress reported");
        assert!(
            seen.iter().all(|&f| (0.0..=1.0).contains(&f)),
            "progress out of [0,1]: {seen:?}"
        );
        assert!(
            seen.windows(2).all(|w| w[1] >= w[0]),
            "progress not monotonic: {seen:?}"
        );
        assert_eq!(seen.last(), Some(&1.0), "progress must end at 1.0");
        // Reporting progress must not change the alignment the plain path finds.
        assert_eq!(
            with,
            best_alignment(&reference, &cues, &JimakuSyncParams::default())
        );
    }

    #[test]
    fn best_alignment_recovers_an_fps_speedup() {
        let reference = spans([(1_000, 2_000), (60_000, 61_000), (3_600_000, 3_601_000)]);
        let film = 24_000.0 / 1_001.0; // 23.976
        let ratio = 25.0 / film; // the scale that restores the timing
                                 // Author cues as if mistimed at the other rate (compressed by 1/ratio).
        let cues: Vec<JimakuSyncSpan> = reference
            .iter()
            .map(|s| {
                JimakuSyncSpan::new(
                    (s.start as f64 / ratio).round() as i64,
                    (s.end as f64 / ratio).round() as i64,
                )
            })
            .collect();

        let alignment = best_alignment(&reference, &cues, &JimakuSyncParams::default());

        assert!(
            (alignment.fps_ratio - ratio).abs() < 1e-6,
            "expected ratio ~{ratio}, got {}",
            alignment.fps_ratio
        );
    }
}
