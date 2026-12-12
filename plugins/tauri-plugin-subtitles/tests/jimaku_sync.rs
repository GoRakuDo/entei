//! Integration tests for the JimakuSync subtitle-sync commands imported from
//! `subomatic-core` (voice-activity detection + alignment).
//!
//! These exercise the public surface (the `jimaku_sync` engine re-exports) and
//! the `pub(crate)` command cores (`run_sync_to_reference` /
//! `run_sync_to_audio`) directly, so the heavy sync work can be tested without
//! standing up the Tauri test harness / a mock `AppHandle` event loop.
//!
//! Parity intent: for identical input these must produce the same cue timings
//! the retired WASM build produced, because the engine's arithmetic (frame-rate
//! scan order, offset grid, `f64` rounding in `scale_time`) is unchanged.

use tauri_plugin_subtitles::jimaku_sync::{
    apply_alignment, best_alignment, spans_of, JimakuSyncAlignment, JimakuSyncParams,
};
use tauri_plugin_subtitles::{
    run_sync_to_audio, run_sync_to_audio_with_vad, run_sync_to_reference, SubtitleCue,
};

fn cue(id: usize, start: f64, end: f64, text: &str) -> SubtitleCue {
    SubtitleCue {
        id,
        start,
        end,
        text: text.to_string(),
    }
}

/// Synthesize mono f32 PCM: `silence_s` of silence, `tone_s` of a loud tone,
/// then `silence_s` of silence, at `sample_rate`.
fn silence_tone_silence(sample_rate: u32, silence_s: f64, tone_s: f64) -> Vec<f32> {
    let sr = sample_rate as usize;
    let mut samples = vec![0.0f32; (silence_s * sr as f64) as usize];
    // A loud constant (energy = 0.5) is unmistakably "speech" to EnergyVad
    // against digital silence (energy 0).
    samples.resize(samples.len() + (tone_s * sr as f64) as usize, 0.5);
    samples.resize(samples.len() + (silence_s * sr as f64) as usize, 0.0);
    samples
}

fn pcm_f32le(samples: &[f32]) -> Vec<u8> {
    samples.iter().flat_map(|s| s.to_le_bytes()).collect()
}

// ---------------------------------------------------------------------------
// spans_of (seconds -> ms Span)
// ---------------------------------------------------------------------------

#[test]
fn spans_of_converts_seconds_to_ms_with_rounding() {
    let cues = vec![cue(0, 1.0005, 2.0, "a"), cue(1, 0.0, 10.0049, "b")];
    let spans = spans_of(&cues);
    assert_eq!(spans[0].start, 1001, "1.0005 s rounds to 1001 ms");
    assert_eq!(spans[0].end, 2000);
    assert_eq!(spans[1].start, 0);
    assert_eq!(spans[1].end, 10005, "10.0049 s rounds to 10005 ms");
}

#[test]
fn spans_of_empty_is_empty() {
    assert!(spans_of(&[]).is_empty());
}

// ---------------------------------------------------------------------------
// apply_alignment (warp + id reindex + text preservation)
// ---------------------------------------------------------------------------

#[test]
fn apply_alignment_scales_then_offsets_and_reindexes_ids() {
    // Mirrors the upstream `apply_alignment_scales_then_offsets_and_keeps_payload`
    // test: ratio 2.0, offsets [+100, -100].
    let cues = vec![cue(7, 1.0, 2.0, "a"), cue(3, 10.0, 11.0, "b")];
    let alignment = JimakuSyncAlignment {
        fps_ratio: 2.0,
        offsets: vec![100, -100],
        score: 0,
    };
    let out = apply_alignment(&cues, &alignment);

    // (1.0 s -> 1000 ms) * 2 + 100 = 2100 ms = 2.1 s
    assert!((out[0].start - 2.1).abs() < 1e-9);
    assert!((out[0].end - 4.1).abs() < 1e-9);
    // (10.0 s -> 10000 ms) * 2 - 100 = 19900 ms = 19.9 s
    assert!((out[1].start - 19.9).abs() < 1e-9);
    assert!((out[1].end - 21.9).abs() < 1e-9);
    // text preserved verbatim, ids reindexed by position.
    assert_eq!(out[0].text, "a");
    assert_eq!(out[1].text, "b");
    assert_eq!(out[0].id, 0);
    assert_eq!(out[1].id, 1);
}

#[test]
fn apply_alignment_reindexes_ids_to_sequential_even_from_sparse() {
    let cues = vec![
        cue(100, 0.0, 1.0, "x"),
        cue(5, 2.0, 3.0, "y"),
        cue(999, 4.0, 5.0, "z"),
    ];
    let alignment = JimakuSyncAlignment {
        fps_ratio: 1.0,
        offsets: vec![0, 0, 0],
        score: 0,
    };
    let out = apply_alignment(&cues, &alignment);
    let ids: Vec<usize> = out.iter().map(|c| c.id).collect();
    assert_eq!(ids, vec![0, 1, 2], "ids must be reindexed 0..n");
    // Times unchanged when ratio=1.0 and offsets are all zero.
    assert!((out[2].start - 4.0).abs() < 1e-9);
}

#[test]
fn apply_alignment_with_fewer_offsets_defaults_to_zero() {
    let cues = vec![cue(0, 1.0, 2.0, "a"), cue(1, 3.0, 4.0, "b")];
    let alignment = JimakuSyncAlignment {
        fps_ratio: 1.0,
        offsets: vec![500],
        score: 0,
    };
    let out = apply_alignment(&cues, &alignment);
    assert!((out[0].start - 1.5).abs() < 1e-9, "first cue shifted +500 ms");
    assert!(
        (out[1].start - 3.0).abs() < 1e-9,
        "missing offset defaults to 0"
    );
}

// ---------------------------------------------------------------------------
// align: known global offsets via best_alignment
// ---------------------------------------------------------------------------

/// Drift cues are the reference shifted by `offset_s`; the aligner must recover
/// an offset of `-offset_s` (to add). A single global shift is forced by the
/// default `split_penalty`.
#[test]
fn best_alignment_recovers_known_offsets() {
    let reference: Vec<SubtitleCue> = (0..6)
        .map(|i| cue(i, i as f64 * 5.0, i as f64 * 5.0 + 2.0, "ref"))
        .collect();
    let ref_spans = spans_of(&reference);

    for offset_s in [1.5f64, 8.5, -3.0, 0.0] {
        let offset_ms = (offset_s * 1000.0).round() as i64;
        let drift: Vec<SubtitleCue> = reference
            .iter()
            .map(|c| {
                cue(
                    c.id,
                    c.start + offset_s,
                    c.end + offset_s,
                    &format!("d{}", c.id),
                )
            })
            .collect();
        let drift_spans = spans_of(&drift);

        let alignment = best_alignment(&ref_spans, &drift_spans, &JimakuSyncParams::default());

        // Every cue shares one offset (global shift), recovering -offset.
        assert!(
            alignment.offsets.iter().all(|&o| o == alignment.offsets[0]),
            "offset {offset_s}: not a global shift: {:?}",
            alignment.offsets
        );
        let recovered = alignment.offsets[0];
        assert!(
            (recovered + offset_ms).abs() <= 20,
            "offset {offset_s}: expected ~{} ms, got {recovered} ms", -offset_ms
        );
    }
}

#[test]
fn best_alignment_zero_offset_stays_put() {
    let reference: Vec<SubtitleCue> = (0..4)
        .map(|i| cue(i, i as f64 * 3.0, i as f64 * 3.0 + 1.5, "ref"))
        .collect();
    let alignment = best_alignment(
        &spans_of(&reference),
        &spans_of(&reference),
        &JimakuSyncParams::default(),
    );
    assert_eq!(alignment.offsets[0], 0);
    assert!((alignment.fps_ratio - 1.0).abs() < 1e-9);
}

// ---------------------------------------------------------------------------
// run_sync_to_reference (the command core)
// ---------------------------------------------------------------------------

#[test]
fn sync_to_reference_warps_and_reindexes() {
    let reference: Vec<SubtitleCue> = (0..5)
        .map(|i| cue(i, i as f64 * 4.0, i as f64 * 4.0 + 2.0, "ref"))
        .collect();
    let drift: Vec<SubtitleCue> = reference
        .iter()
        .enumerate()
        .map(|(i, c)| cue(100 + i, c.start + 1.5, c.end + 1.5, &format!("line{i}")))
        .collect();

    let out = run_sync_to_reference(&drift, &reference, &mut |_| {})
        .expect("a non-empty reference must sync");

    assert_eq!(out.len(), drift.len());
    let ids: Vec<usize> = out.iter().map(|c| c.id).collect();
    assert_eq!(ids, vec![0, 1, 2, 3, 4], "ids reindexed");
    // text preserved
    assert_eq!(out[0].text, "line0");
    assert_eq!(out[4].text, "line4");
    // warp removed the +1.5 s drift: out times ~ reference times.
    for (o, r) in out.iter().zip(reference.iter()) {
        assert!(
            (o.start - r.start).abs() <= 0.02,
            "start {} not ~{}",
            o.start,
            r.start
        );
    }
}

// ---------------------------------------------------------------------------
// run_sync_to_audio (the command core) — VAD + align over PCM
// ---------------------------------------------------------------------------

#[test]
fn sync_to_audio_aligns_to_detected_speech() {
    let sr = 8_000u32;
    // The duty cycle must stay low (< 1/threshold_factor): EnergyVad is a
    // *relative* (mean-based) detector, so a mostly-loud track raises the mean
    // above the tone and yields no spans. 3.5 s silence + 2.5 s tone gives
    // mean = (2.5/6.0)*0.5 = 0.208, threshold = mean*1.5 = 0.3125 < 0.5.
    let silence_s = 3.5f64;
    let tone_s = 2.5f64;
    let samples = silence_tone_silence(sr, silence_s, tone_s);
    // Drift cues 2.5 s early: unshifted [1,4] s sits at [3.5,6] s, exactly the
    // detected speech span.
    let drift = vec![
        cue(0, 1.0, 2.0, "a"),
        cue(1, 2.0, 3.0, "b"),
        cue(2, 3.0, 4.0, "c"),
    ];

    // This case exercises EnergyVad's relative-energy behaviour (the duty-cycle
    // bound in the comment below), so request that detector explicitly. The
    // default detector is now EarshotVad (neural, judges spectral shape — it
    // correctly rejects a constant tone as non-speech).
    let out =
        run_sync_to_audio_with_vad(&drift, &samples, sr, Some("energy"), &mut |_| {})
            .expect("sync ok");

    assert_eq!(out.len(), drift.len());
    assert_eq!(out[0].text, "a");
    // Warp shifts the cues later so they overlap the [3.5, 6] s speech window.
    // Offsets +2000 and +2500 both score 2500 total overlap; the engine breaks
    // ties toward the offset nearest zero, so it picks +2000 and cue 0 lands at
    // 3.0 s. Verify by computing the overlap score the engine maximizes.
    assert!(out[0].start > drift[0].start, "cues should shift later");
    // Per-cue overlap of the shifted track with the speech span, summed: the
    // chosen +2000 offset must beat no-shift (0) — i.e. the warp is real.
    let off_ms = ((out[0].start - drift[0].start) * 1000.0).round() as i64;
    assert_eq!(off_ms, 2000, "expected the tie-broken +2000 offset");
    let speech = (3500i64, 6000i64);
    let overlap = |cs: i64, ce: i64| (ce.min(speech.1) - cs.max(speech.0)).max(0);
    let chosen = overlap(1000 + off_ms, 2000 + off_ms)
        + overlap(2000 + off_ms, 3000 + off_ms)
        + overlap(3000 + off_ms, 4000 + off_ms);
    let unshifted = overlap(1000, 2000) + overlap(2000, 3000) + overlap(3000, 4000);
    assert!(chosen > unshifted, "chosen offset must raise overlap: {chosen} vs {unshifted}");
}

#[test]
fn sync_to_audio_rejects_zero_sample_rate() {
    let drift = vec![cue(0, 0.0, 1.0, "a")];
    let err = run_sync_to_audio(&drift, &[], 0, &mut |_| {}).unwrap_err();
    assert!(err.contains("sample_rate"), "got: {err}");
}

#[test]
fn sync_to_audio_extreme_sample_rate_does_not_panic() {
    let drift = vec![cue(0, 0.0, 1.0, "a")];
    // Must not panic on a pathological rate. Three samples hold no detectable
    // speech, and an empty detection is now an ERROR (fail-closed contract):
    // returning the cues unchanged made a silent decode look like a sync.
    let out = run_sync_to_audio(&drift, &[0.1, 0.2, 0.3], u32::MAX, &mut |_| {});
    let err = out.expect_err("no speech -> Err");
    assert!(err.contains("no speech detected"), "got: {err}");
}

// ---------------------------------------------------------------------------
// Empty / degenerate inputs must not panic
// ---------------------------------------------------------------------------

#[test]
fn sync_to_reference_fails_closed_without_reference_cues() {
    let a = vec![cue(0, 0.0, 1.0, "a")];
    // Fail closed, symmetrically with the audio path ("no speech detected"):
    // the aligner reports zero offsets when it has no reference spans, so an
    // empty reference used to come back as "already in sync" — a silent success
    // for a track that was never actually synced.
    let err = run_sync_to_reference(&a, &[], &mut |_| {})
        .expect_err("an empty reference must fail closed");
    assert_eq!(err, "no reference subtitle cues");
    let err = run_sync_to_reference(&[], &[], &mut |_| {})
        .expect_err("both sides empty must fail closed");
    assert_eq!(err, "no reference subtitle cues");
    // An empty DRIFT track with a valid reference is not an error: there is
    // simply nothing to warp.
    let out = run_sync_to_reference(&[], &a, &mut |_| {})
        .expect("a valid reference with no drift cues is a no-op");
    assert!(out.is_empty());
}

#[test]
fn sync_to_reference_fails_closed_when_reference_cues_have_no_duration() {
    // A non-empty reference is not the same as a usable one: a cue with
    // `start == end` becomes an EMPTY span, `merge_spans` drops every empty span,
    // and the aligner then reports zero offsets — so this reference used to come
    // back as "already in sync", the silent success the audio path refuses with
    // "no speech detected". Only checking `ref_cues.is_empty()` missed it.
    let drift = vec![cue(0, 1.0, 2.0, "a"), cue(1, 3.0, 4.0, "b")];
    let zero_length = vec![cue(0, 1.0, 1.0, "degenerate")];
    let err = run_sync_to_reference(&drift, &zero_length, &mut |_| {})
        .expect_err("a zero-duration reference must fail closed");
    assert_eq!(err, "reference cues have no duration");

    // Same for an inverted cue (`end < start`) and for a list where every cue is
    // degenerate — the check is on the total duration, not on the count.
    let inverted = vec![cue(0, 5.0, 2.0, "inverted")];
    let err = run_sync_to_reference(&drift, &inverted, &mut |_| {})
        .expect_err("an inverted reference cue must fail closed");
    assert_eq!(err, "reference cues have no duration");
    let all_degenerate = vec![
        cue(0, 1.0, 1.0, "a"),
        cue(1, 2.0, 2.0, "b"),
        cue(2, 9.0, 4.0, "c"),
    ];
    let err = run_sync_to_reference(&drift, &all_degenerate, &mut |_| {})
        .expect_err("an all-degenerate reference must fail closed");
    assert_eq!(err, "reference cues have no duration");

    // ONE cue with real duration is enough evidence: empty spans mixed in are
    // dropped by the aligner's merge, exactly as upstream does.
    let mixed = vec![
        cue(0, 1.0, 1.0, "degenerate"),
        cue(1, 0.0, 3.0, "real"),
    ];
    let out = run_sync_to_reference(&drift, &mixed, &mut |_| {})
        .expect("one real reference cue must still sync");
    assert_eq!(out.len(), drift.len(), "the drift track is warped, not dropped");
    assert_eq!(out[0].text, "a");
    assert_eq!(out[1].text, "b");
}

#[test]
fn sync_to_audio_with_empty_cues_does_not_panic() {
    let sr = 8_000u32;
    let samples = silence_tone_silence(sr, 0.5, 1.0);
    // No cues to warp. Whatever the detector reports the call must not panic:
    // detected speech yields an empty result, no speech yields the fail-closed
    // "no speech detected" error.
    match run_sync_to_audio(&[], &samples, sr, &mut |_| {}) {
        Ok(out) => assert!(out.is_empty(), "no cues in, no cues out"),
        Err(err) => assert!(err.contains("no speech detected"), "got: {err}"),
    }
    // Both empty: nothing to detect at all, so the pipeline fails closed rather
    // than reporting an unchanged ("successful") empty result.
    let err = run_sync_to_audio(&[], &[], sr, &mut |_| {}).unwrap_err();
    assert!(err.contains("no speech detected"), "got: {err}");
}

#[test]
fn sync_to_audio_with_tiny_pcm_does_not_panic() {
    let drift = vec![cue(0, 0.0, 1.0, "a")];
    // 1 ms of audio: shorter than a single 20 ms frame, so no speech is
    // detected and the pipeline fails closed (was: Ok with unchanged cues).
    let short_pcm = run_sync_to_audio(&drift, &[0.5], 8_000, &mut |_| {});
    assert!(short_pcm.is_err(), "a single sample cannot hold speech");
    let empty_pcm = run_sync_to_audio(&drift, &[], 8_000, &mut |_| {});
    assert!(empty_pcm.is_err(), "empty PCM cannot hold speech");
    // A `pcm_f32le` payload whose length is not a multiple of 4 cannot be a
    // whole number of f32 frames. `as_chunks` reports the remainder separately;
    // dropping it silently (the old `.0` accessor) would misplace every sample
    // after it, so the command rejects such a payload.
    let short = pcm_f32le(&[0.5, 0.5]);
    let mut truncated = short.clone();
    truncated.push(0x00); // 1 stray byte
    let (_, rest) = truncated.as_chunks::<4>();
    assert_eq!(rest.len(), 1, "the stray byte must be visible, not silently dropped");
    let (frames, rest) = short.as_chunks::<4>();
    assert!(rest.is_empty());
    assert_eq!(frames.len(), 2);
}

#[test]
fn pcm_f32le_roundtrip_matches_samples() {
    let samples = vec![0.0f32, -1.0, 0.5, f32::NAN];
    let bytes = pcm_f32le(&samples);
    assert_eq!(bytes.len(), samples.len() * 4);
    for (i, s) in samples.iter().enumerate() {
        let off = i * 4;
        let back = f32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]]);
        assert_eq!(back.to_bits(), s.to_bits(), "sample {i} roundtrip");
    }
}

// ---------------------------------------------------------------------------
// Parity: fixed input -> exact expected ms (rounding included)
// ---------------------------------------------------------------------------

#[test]
fn parity_fixed_reference_input_produces_exact_ms() {
    // A hand-computed global-shift case with no fps scaling (ratio 1.0 wins):
    // reference at 0,5,10,15 s; drift is reference + 1.5 s.
    // best_alignment must return offset -1500 ms, so warp yields exactly the
    // reference times.
    let reference: Vec<SubtitleCue> = vec![
        cue(0, 0.0, 2.0, "r0"),
        cue(1, 5.0, 7.0, "r1"),
        cue(2, 10.0, 12.0, "r2"),
        cue(3, 15.0, 17.0, "r3"),
    ];
    let drift: Vec<SubtitleCue> = reference
        .iter()
        .enumerate()
        .map(|(i, c)| cue(i, c.start + 1.5, c.end + 1.5, &format!("d{i}")))
        .collect();

    let out = run_sync_to_reference(&drift, &reference, &mut |_| {})
        .expect("a non-empty reference must sync");

    // Expected (ms) after removing the +1500 ms drift — exactly the reference.
    let expected_ms: [(i64, i64); 4] = [(0, 2000), (5000, 7000), (10000, 12000), (15000, 17000)];
    for (o, (es, ee)) in out.iter().zip(expected_ms.iter()) {
        assert_eq!((o.start * 1000.0).round() as i64, *es, "start mismatch");
        assert_eq!((o.end * 1000.0).round() as i64, *ee, "end mismatch");
    }
}

#[test]
fn parity_known_offset_audio_pipeline_matches_reference_warp() {
    // When the "speech" spans exactly equal the reference cue spans, syncing a
    // drift track to audio must produce the same times as syncing to that
    // reference directly (the alignment engine sees identical reference spans).
    let sr = 8_000u32;
    // Build PCM whose loud regions line up with the reference cue spans.
    let reference: Vec<SubtitleCue> = vec![
        cue(0, 1.0, 2.0, "r0"),
        cue(1, 3.0, 4.0, "r1"),
        cue(2, 5.0, 6.0, "r2"),
    ];
    let total_s = 7.0f64;
    let mut samples = vec![0.0f32; (total_s * sr as f64) as usize];
    for c in &reference {
        let from = (c.start * sr as f64) as usize;
        let to = (c.end * sr as f64) as usize;
        for s in samples[from..to].iter_mut() {
            *s = 0.5;
        }
    }
    let drift: Vec<SubtitleCue> = reference
        .iter()
        .enumerate()
        .map(|(i, c)| cue(i, c.start + 2.0, c.end + 2.0, &format!("d{i}")))
        .collect();

    // This parity case relies on EnergyVad flagging the constant loud regions as
    // speech (a neural detector correctly rejects them), so request energy here.
    let via_audio =
        run_sync_to_audio_with_vad(&drift, &samples, sr, Some("energy"), &mut |_| {}).unwrap();
    let via_reference = run_sync_to_reference(&drift, &reference, &mut |_| {}).unwrap();

    for (a, r) in via_audio.iter().zip(via_reference.iter()) {
        assert_eq!(
            (a.start * 1000.0).round() as i64,
            (r.start * 1000.0).round() as i64,
            "audio-vs-reference start mismatch"
        );
        assert_eq!(
            (a.end * 1000.0).round() as i64,
            (r.end * 1000.0).round() as i64,
            "audio-vs-reference end mismatch"
        );
    }
}

// ---------------------------------------------------------------------------
// EarshotVad (the default neural detector, behind the `earshot` feature)
// ---------------------------------------------------------------------------

/// Synthesize a 1 s voiced segment (a 120 Hz sawtooth glottal source plus two
/// formant-ish sine partials at 700 Hz and 1200 Hz) embedded in `total_s`
/// seconds of digital silence, starting at 1 s. A pure tone or constant DC is
/// *not* speech to a neural VAD — it judges spectral shape — so this voiced
/// source is what EarshotVad is expected to flag.
#[cfg(feature = "earshot")]
fn voiced_signal(sample_rate: u32, total_s: f64) -> Vec<f32> {
    let sr = sample_rate as f64;
    let n = (sr * total_s) as usize;
    let mut samples = vec![0.0f32; n];
    for (i, s) in samples.iter_mut().enumerate() {
        let t = i as f64 / sr;
        if (1.0..2.0).contains(&t) {
            let saw = 2.0 * ((120.0 * t) % 1.0) - 1.0;
            let f1 = (2.0 * std::f64::consts::PI * 700.0 * t).sin();
            let f2 = (2.0 * std::f64::consts::PI * 1200.0 * t).sin();
            *s = (0.4 * saw + 0.4 * f1 + 0.3 * f2) as f32 * 0.6;
        }
    }
    samples
}

#[cfg(feature = "earshot")]
mod earshot_vad {
    use super::voiced_signal;
    use tauri_plugin_subtitles::jimaku_sync::{EarshotVad, Vad};

    #[test]
    fn detects_at_least_one_span_in_voiced_signal() {
        let sr = 16_000u32;
        let samples = voiced_signal(sr, 3.0);
        let spans = EarshotVad::default().detect(&samples, sr);
        assert!(
            !spans.is_empty(),
            "a voiced segment should yield >= 1 speech span, got {spans:?}"
        );
        // The flagged span must sit over the [1, 2] s voiced window (with slack
        // for the 16 ms frame grid and merge).
        let speech = spans.iter().any(|s| s.start <= 1200 && s.end >= 800);
        assert!(speech, "a span should cover the 1-2 s voiced window: {spans:?}");
    }

    #[test]
    fn empty_input_is_empty() {
        assert!(EarshotVad::default().detect(&[], 16_000).is_empty());
    }

    #[test]
    fn zero_sample_rate_is_empty_and_does_not_panic() {
        assert!(EarshotVad::default().detect(&[0.1, 0.2], 0).is_empty());
    }

    #[test]
    fn progress_reports_completion() {
        let sr = 16_000u32;
        let samples = voiced_signal(sr, 1.0);
        let mut last = 0.0f64;
        let _ = EarshotVad::default().detect_with_progress(&samples, sr, &mut |f| last = f);
        assert_eq!(last, 1.0, "progress must end at 1.0");
    }
}
