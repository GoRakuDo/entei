//! LazySync offset estimation tests.
//!
//! Ported one-to-one from the TypeScript suite that guarded the browser
//! implementation: `apps/web/tests/lazy-sync.test.ts`.
//!
//! The TypeScript estimator returns milliseconds; the public Rust API
//! returns seconds so it can be added to a cue's `start` / `end` directly.
//! Both are covered here.

use tauri_plugin_subtitles::{
    estimate_lazy_sync_offset, estimate_offset_ms, shift_cues_by_offset, SubtitleCue,
};

fn cue(id: usize, start: f64, text: &str) -> SubtitleCue {
    SubtitleCue {
        id,
        start,
        end: start + 2.0,
        text: text.to_string(),
    }
}

/// Same as the TS test helper: `end` defaults to `start + 2`.
fn cue_end(id: usize, start: f64, text: &str, end: f64) -> SubtitleCue {
    SubtitleCue {
        id,
        start,
        end,
        text: text.to_string(),
    }
}

fn track(count: usize, step: f64, offset: f64, prefix: &str) -> Vec<SubtitleCue> {
    (0..count)
        .map(|index| cue(index, index as f64 * step + offset, &format!("{prefix}-{index}")))
        .collect()
}

#[test]
fn detects_a_positive_1_5_second_offset() {
    let drift = track(10, 5.0, 0.0, "ja");
    let reference = track(10, 5.0, 1.5, "en");

    let estimate = estimate_offset_ms(&drift, &reference).expect("estimate");
    assert_eq!(estimate.offset_ms, 1500.0);
    assert_eq!(estimate.pair_count, 10);

    assert_eq!(
        estimate_lazy_sync_offset(&reference, &drift),
        Some(1.5),
        "the public API reports seconds"
    );
}

#[test]
fn detects_a_positive_8_5_second_offset() {
    let drift = track(10, 3.0, 0.0, "ja");
    let reference = track(10, 3.0, 8.5, "en");

    let estimate = estimate_offset_ms(&drift, &reference).expect("estimate");
    assert_eq!(estimate.offset_ms, 8500.0);
}

#[test]
fn detects_a_positive_180_second_offset() {
    let drift = track(10, 5.0, 0.0, "ja");
    let reference = track(10, 5.0, 180.0, "en");

    let estimate = estimate_offset_ms(&drift, &reference).expect("estimate");
    assert_eq!(estimate.offset_ms, 180_000.0);
}

#[test]
fn resists_outliers() {
    let mut drift = track(12, 5.0, 0.0, "ja");
    let reference = track(12, 5.0, 5.0, "en");
    // Scatter two drift cues to wildly wrong times.
    drift[0] = cue(0, 999.0, "ja-0");
    drift[11] = cue(11, 1000.0, "ja-11");

    let estimate = estimate_offset_ms(&drift, &reference).expect("estimate");
    assert_eq!(estimate.offset_ms, 0.0);
    assert_eq!(estimate.pair_count, 10);
}

#[test]
fn prefix_consensus_on_a_long_track() {
    let drift = track(200, 5.0, 0.0, "ja");
    let reference = track(200, 5.0, 2.5, "en");

    let estimate = estimate_offset_ms(&drift, &reference).expect("estimate");
    assert_eq!(estimate.offset_ms, 2500.0);
    assert_eq!(estimate.pair_count, 30);
}

#[test]
fn handles_a_large_reference_track() {
    let drift = track(83, 0.45, 0.0, "ja");
    let reference = track(16_315, 0.45, 1.5, "en");

    let estimate = estimate_offset_ms(&drift, &reference).expect("estimate");
    assert_eq!(estimate.offset_ms, 1500.0);
    assert_eq!(estimate.pair_count, 30);
}

#[test]
fn returns_none_when_the_drift_side_is_empty() {
    let reference = track(10, 5.0, 0.0, "en");
    assert!(estimate_offset_ms(&[], &reference).is_none());
    assert!(estimate_lazy_sync_offset(&reference, &[]).is_none());
}

#[test]
fn returns_none_when_the_reference_side_is_empty() {
    let drift = track(10, 5.0, 0.0, "ja");
    assert!(estimate_offset_ms(&drift, &[]).is_none());
    assert!(estimate_lazy_sync_offset(&[], &drift).is_none());
}

#[test]
fn returns_none_when_both_sides_are_empty() {
    assert!(estimate_offset_ms(&[], &[]).is_none());
}

#[test]
fn already_in_sync_returns_zero_instead_of_none() {
    let cues = track(10, 5.0, 0.0, "line");
    let estimate = estimate_offset_ms(&cues, &cues).expect("estimate");
    assert_eq!(estimate.offset_ms, 0.0);
    assert_eq!(estimate.pair_count, 10);

    // `Some(0.0)` — "already in sync" — is not the same as `None` ("refused").
    assert_eq!(estimate_lazy_sync_offset(&cues, &cues), Some(0.0));
}

#[test]
fn fails_closed_on_a_bimodal_split() {
    // 5 pairs at −1.5 s and 5 at +1.5 s: 5/10 = 50 % is not above the 50 %
    // threshold, so no single offset dominates and the estimate is refused.
    let drift = track(10, 5.0, 10.0, "ja");
    let reference: Vec<SubtitleCue> = (0..10)
        .map(|index| {
            let start = index as f64 * 5.0 + 10.0 + if index < 5 { -1.5 } else { 1.5 };
            cue(index, start, &format!("en-{index}"))
        })
        .collect();

    assert!(estimate_offset_ms(&drift, &reference).is_none());
    assert!(estimate_lazy_sync_offset(&reference, &drift).is_none());
}

#[test]
fn picks_the_no_shift_candidate_for_a_mid_track_gap() {
    // A 3 s gap inserted mid-track splits the diffs into 3× 0 s and 3× +3 s.
    // Both candidates score 5/6 inliers and the first one encountered (the
    // no-shift candidate) wins.
    let drift = track(6, 3.0, 0.0, "ja");
    let reference: Vec<SubtitleCue> = (0..6)
        .map(|index| {
            let start = if index >= 3 {
                index as f64 * 3.0 + 3.0
            } else {
                index as f64 * 3.0
            };
            cue(index, start, &format!("en-{index}"))
        })
        .collect();

    let estimate = estimate_offset_ms(&drift, &reference).expect("estimate");
    assert_eq!(estimate.offset_ms, 0.0);
    assert_eq!(estimate.pair_count, 5);
}

#[test]
fn picks_the_smaller_offset_candidate_for_a_large_offset_with_a_gap() {
    let drift = track(6, 3.0, 0.0, "ja");
    let reference: Vec<SubtitleCue> = (0..6)
        .map(|index| {
            let start = if index >= 3 {
                index as f64 * 3.0 + 3.0
            } else {
                index as f64 * 3.0
            } + 8.7;
            cue(index, start, &format!("en-{index}"))
        })
        .collect();

    let estimate = estimate_offset_ms(&drift, &reference).expect("estimate");
    assert_eq!(estimate.offset_ms, 8700.0);
    assert_eq!(estimate.pair_count, 5);
}

#[test]
fn returns_none_when_the_offset_exceeds_one_hour() {
    let drift = track(10, 5.0, 0.0, "ja");
    let reference = track(10, 5.0, 3700.0, "en");

    assert!(estimate_offset_ms(&drift, &reference).is_none());
}

#[test]
fn detects_a_negative_offset() {
    let drift = track(10, 5.0, 3.0, "ja");
    let reference = track(10, 5.0, 0.0, "en");

    let estimate = estimate_offset_ms(&drift, &reference).expect("estimate");
    assert_eq!(estimate.offset_ms, -3000.0);
    assert_eq!(
        estimate_lazy_sync_offset(&reference, &drift),
        Some(-3.0),
        "the public API reports seconds and keeps the sign"
    );
}

#[test]
fn works_with_a_single_cue_on_each_side() {
    let drift = vec![cue(0, 10.0, "ja-0")];
    let reference = vec![cue(0, 12.5, "en-0")];

    let estimate = estimate_offset_ms(&drift, &reference).expect("estimate");
    assert_eq!(estimate.offset_ms, 2500.0);
    assert_eq!(estimate.pair_count, 1);
}

#[test]
fn detects_the_offset_when_the_reference_has_extra_sign_cues() {
    // The real-world K-ON! failure mode: the embedded reference holds three
    // extra on-screen sign cues, which shifts every rank pair. The prefix
    // consensus seeds candidates from the leading pairs and validates them
    // against the whole prefix, so the correct offset wins by a wide margin.
    let drift = track(20, 5.0, 0.0, "ja");
    let mut reference: Vec<SubtitleCue> = Vec::new();
    let mut next_id = 0usize;
    for index in 0..20 {
        let dialogue_start = index as f64 * 5.0 + 10.0;
        match index {
            0 => reference.push(cue(next_id, 12.0, "sign-A")),
            3 => reference.push(cue(next_id, 26.0, "sign-B")),
            8 => reference.push(cue(next_id, 48.0, "sign-C")),
            _ => {}
        }
        next_id += 1;
        reference.push(cue(next_id, dialogue_start, &format!("en-{index}")));
        next_id += 1;
    }
    assert_eq!(reference.len(), 23);

    let estimate = estimate_offset_ms(&drift, &reference).expect("estimate");
    assert_eq!(estimate.offset_ms, 10_000.0);
    assert!(estimate.pair_count >= 20);
}

#[test]
fn a_sub_frame_offset_is_reported_as_zero() {
        // 50 ms is below the 100 ms sub-frame threshold.
    let drift = track(10, 5.0, 0.0, "ja");
    let reference = track(10, 5.0, 0.05, "en");

    assert_eq!(estimate_lazy_sync_offset(&reference, &drift), Some(0.0));
}

// ---------------------------------------------------------------------------
// shift_cues_by_offset — ported one-to-one from the `shiftCuesByOffset`
// describe block in `apps/web/tests/lazy-sync.test.ts` (same inputs, same
// expected values).
// ---------------------------------------------------------------------------

/// The TS suite's module-level `cues`: [{0, 10, 12, A}, {1, 20, 22, B},
/// {2, 30, 32, C}] (end defaults to start + 2).
fn ts_base_cues() -> Vec<SubtitleCue> {
    vec![
        cue_end(0, 10.0, "A", 12.0),
        cue_end(1, 20.0, "B", 22.0),
        cue_end(2, 30.0, "C", 32.0),
    ]
}

#[test]
fn shift_shifts_start_and_end_by_the_offset() {
    let cues = ts_base_cues();
    let shifted = shift_cues_by_offset(&cues, 1500);
    assert_eq!(shifted[0].start, 11.5);
    assert_eq!(shifted[0].end, 13.5);
    assert_eq!(shifted[0].text, "A");
    assert_eq!(shifted[1].start, 21.5);
    assert_eq!(shifted[1].end, 23.5);
}

#[test]
fn shift_shifts_negatively_and_clamps_starts_to_zero() {
    let cues = vec![cue_end(0, 1.0, "early", 3.0), cue_end(1, 20.0, "later", 22.0)];
    let shifted = shift_cues_by_offset(&cues, -2000);
    assert_eq!(shifted.len(), 2);
    assert_eq!(shifted[0].start, 0.0);
    assert_eq!(shifted[0].end, 1.0);
    assert_eq!(shifted[0].text, "early");
    assert_eq!(shifted[1].start, 18.0);
    assert_eq!(shifted[1].end, 20.0);
    assert_eq!(shifted[1].text, "later");
}

#[test]
fn shift_drops_cues_that_collapse_to_non_positive_length() {
    let collapsed = shift_cues_by_offset(&[cue_end(0, 1.0, "early", 2.0)], -3000);
    assert!(collapsed.is_empty());

    let partial = shift_cues_by_offset(&[cue_end(0, 1.0, "early", 3.0)], -2500);
    assert_eq!(partial.len(), 1);
    assert_eq!(partial[0].start, 0.0);
    assert!(partial[0].end > 0.0);
}

#[test]
fn shift_reindexes_ids_and_preserves_text() {
    let cues = ts_base_cues();
    let shifted = shift_cues_by_offset(&cues, 500);
    let ids: Vec<usize> = shifted.iter().map(|c| c.id).collect();
    assert_eq!(ids, vec![0, 1, 2]);
    let texts: Vec<&str> = shifted.iter().map(|c| c.text.as_str()).collect();
    assert_eq!(texts, vec!["A", "B", "C"]);
}

#[test]
fn shift_returns_equivalent_cues_unchanged_for_a_zero_offset() {
    let cues = ts_base_cues();
    let shifted = shift_cues_by_offset(&cues, 0);
    let starts: Vec<f64> = shifted.iter().map(|c| c.start).collect();
    assert_eq!(starts, vec![10.0, 20.0, 30.0]);
    // Identity apart from the ID reindex: end / text are untouched.
    for (original, shifted) in cues.iter().zip(shifted.iter()) {
        assert_eq!(shifted.id, original.id);
        assert_eq!(shifted.end, original.end);
        assert_eq!(shifted.text, original.text);
    }
}

#[test]
fn shift_accepts_an_empty_slice() {
    assert!(shift_cues_by_offset(&[], 1500).is_empty());
    assert!(shift_cues_by_offset(&[], 0).is_empty());
    assert!(shift_cues_by_offset(&[], -2000).is_empty());
}

#[test]
fn shift_does_not_round_away_fractional_milliseconds() {
    // 80 ms and 250 ms must land on the exact same f64 the TS version
    // produces (`offsetMs / 1000` then a single add) — no rounding step.
    let cues = ts_base_cues();
    let shifted_80 = shift_cues_by_offset(&cues, 80);
    assert_eq!(shifted_80[0].start, 10.0 + 80.0_f64 / 1000.0);
    assert_eq!(shifted_80[0].start, 10.08);

    let shifted_250 = shift_cues_by_offset(&cues, 250);
    assert_eq!(shifted_250[1].start, 20.0 + 250.0_f64 / 1000.0);
    assert_eq!(shifted_250[1].start, 20.25);

    // A fractional-ms offset produces a fractional-second result too.
    let shifted_830 = shift_cues_by_offset(&cues, 830);
    assert_eq!(shifted_830[2].start, 30.0 + 830.0_f64 / 1000.0);
    assert_eq!(shifted_830[2].start, 30.83);
}

#[test]
fn shift_preserves_order() {
    // Out-of-order input is not re-sorted — the TS version does not sort.
    let cues = vec![cue_end(0, 30.0, "C", 32.0), cue_end(1, 10.0, "A", 12.0)];
    let shifted = shift_cues_by_offset(&cues, 1000);
    let texts: Vec<&str> = shifted.iter().map(|c| c.text.as_str()).collect();
    assert_eq!(texts, vec!["C", "A"]);
}

#[test]
fn shift_does_not_mutate_the_input_slice() {
    let cues = ts_base_cues();
    let before = cues.clone();
    let _ = shift_cues_by_offset(&cues, 1500);
    let _ = shift_cues_by_offset(&cues, -2000);
    let _ = shift_cues_by_offset(&cues, 0);
    assert_eq!(cues, before, "the input slice must stay untouched");
    // The returned Vec is independent of the input.
    let shifted = shift_cues_by_offset(&cues, 1500);
    assert_ne!(shifted[0].start, cues[0].start);
    assert_eq!(cues, before);
}

#[test]
fn shift_moves_every_cue_backward_for_a_negative_offset() {
    let cues = ts_base_cues();
    let shifted = shift_cues_by_offset(&cues, -500);
    for (original, shifted) in cues.iter().zip(shifted.iter()) {
        assert_eq!(shifted.start, original.start - 0.5);
        assert_eq!(shifted.end, original.end - 0.5);
    }
}
