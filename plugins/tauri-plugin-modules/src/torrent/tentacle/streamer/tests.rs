//! Unit tests for the streamer (design §3.3).
//!
//! Time is injected (`Instant` offsets from a fixed base) so every threshold
//! and transition is exercised deterministically, exactly like the shield's
//! `*_at` tests. A gap past `GOODPUT_CLEAR_IDLE` between test phases clears
//! the goodput ring, so each phase starts from a known state instead of
//! averaging against the previous phase's samples.

use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use super::*;

fn base() -> Instant {
    // Any fixed instant; tests only ever diff against it.
    Instant::now()
}

/// Feed `GOODPUT_MIN_SAMPLES` goodput observations (1 s apart) into `risk`.
/// The player is treated as *consuming* (not idle), which is the normal
/// streaming state when a real goodput is being sampled.
fn warm_risk(
    risk: &mut StallRisk,
    goodput: u64,
    buffer: u64,
    rate: f64,
    start: Instant,
) {
    for i in 0..GOODPUT_MIN_SAMPLES {
        risk.observe(
            goodput,
            buffer,
            rate,
            false,
            start + Duration::from_secs(i as u64),
        );
    }
}

// --- ConsumerEwma ----------------------------------------------------------

#[test]
fn ewma_starts_at_the_floor() {
    let ewma = ConsumerEwma::new();
    assert_eq!(ewma.rate(), MIN_RATE_BYTES_PER_SEC);
    assert!(ewma.is_idle(base()));
}

#[test]
fn ewma_rises_toward_the_observed_rate() {
    let mut ewma = ConsumerEwma::new();
    let t0 = base();
    // 200 KiB every 2 s window = 100 KiB/s instantaneous, well above the floor.
    let chunk: u64 = 200 * 1024;
    let mut rate = MIN_RATE_BYTES_PER_SEC;
    for i in 1..=20u32 {
        rate = ewma.observe(chunk, t0 + Duration::from_secs(2 * i as u64));
    }
    // Converged well above the 64 KiB/s floor and near (though below, due to
    // the floor clamp and EWMA lag) the 100 KiB/s target.
    assert!(rate > 90.0 * 1024.0, "rate {rate} should approach 100 KiB/s");
    assert!(rate <= 100.0 * 1024.0 + 1.0);
    assert!(!ewma.is_idle(t0 + Duration::from_secs(40)));
}

#[test]
fn ewma_clears_to_the_floor_after_a_long_pause() {
    let mut ewma = ConsumerEwma::new();
    let t0 = base();
    let chunk: u64 = 200 * 1024;
    for i in 1..=20u32 {
        ewma.observe(chunk, t0 + Duration::from_secs(2 * i as u64));
    }
    assert!(ewma.rate() > 90.0 * 1024.0);
    // 16 s of silence (past IDLE_CLEAR = 15 s) clears the estimator back to
    // the floor.
    let rate = ewma.observe(0, t0 + Duration::from_secs(56));
    assert_eq!(rate, MIN_RATE_BYTES_PER_SEC);
    assert!(ewma.is_idle(t0 + Duration::from_secs(56)));
}

// --- StallRisk -------------------------------------------------------------

#[test]
fn stall_risk_needs_enough_samples_before_it_trusts_the_ring() {
    let mut risk = StallRisk::new();
    let t0 = base();
    // A HEALTHY swarm (1 MiB/s goodput) whose samples have not yet filled the
    // ring. The player is IDLE (paused) here so the `playing_but_no_goodput`
    // branch does not fire — this test isolates the fallback-for-few-samples
    // path, not the stall-during-playback path (that is Fix 1's regression
    // test below).
    for i in 0..GOODPUT_MIN_SAMPLES - 1 {
        risk.observe(
            1024 * 1024,
            256 * 1024 * 1024,
            MIN_RATE_BYTES_PER_SEC,
            true,
            t0 + Duration::from_secs(i as u64),
        );
    }
    // Not enough trusted samples yet (player IDLE, so the fallback branch is
    // the one under test) + a large buffer → OFF. The 5th sample crosses the
    // minimum and the starved goodput drives the runway under 10 s → ON.
    assert_eq!(risk.ring_len(), GOODPUT_MIN_SAMPLES - 1);
    assert!(!risk.risk_on());
    warm_risk(
        &mut risk,
        512 * 1024,
        2 * 1024 * 1024,
        MIN_RATE_BYTES_PER_SEC,
        t0 + Duration::from_secs(GOODPUT_MIN_SAMPLES as u64),
    );
    assert!(risk.risk_on(), "starving goodput + thin buffer must raise the risk");
}

#[test]
fn stall_risk_on_and_off_with_hysteresis() {
    let t0 = base();
    let rate = MIN_RATE_BYTES_PER_SEC;

    // Phase 1 — healthy goodput (1 MiB/s) against a 32 MiB buffer:
    // runway = 32 MiB / 1 MiB/s = 32 s → OFF.
    let mut risk = StallRisk::new();
    warm_risk(&mut risk, 1024 * 1024, 32 * 1024 * 1024, rate, t0);
    assert!(!risk.risk_on());

    // Phase 2 — the buffer has drained to 4 MiB and goodput dropped to
    // 512 KiB/s: runway = 4 MiB / 512 KiB/s = 8 s < 10 s → ON.
    warm_risk(
        &mut risk,
        512 * 1024,
        4 * 1024 * 1024,
        rate,
        t0 + Duration::from_secs(10),
    );
    assert!(risk.risk_on());

    // Phase 3 — a 100 s gap past GOODPUT_CLEAR_IDLE clears the ring first (so
    // the new samples are not averaged against the stale starved ones), then a
    // deep recovery: 32 MiB / 1.5 MiB/s ≈ 21.3 s > 20 s → OFF.
    warm_risk(
        &mut risk,
        1536 * 1024,
        32 * 1024 * 1024,
        rate,
        t0 + Duration::from_secs(100),
    );
    assert!(!risk.risk_on(), "runway > 20 s must clear the risk");
}

#[test]
fn stall_risk_dead_band_holds_the_previous_verdict() {
    let mut risk = StallRisk::new();
    let t0 = base();
    let rate = MIN_RATE_BYTES_PER_SEC;

    // A previously-ON gate is held while the runway sits in the dead-band
    // (10..20 s) — it only clears once the runway climbs past 20 s. Warm the
    // ring CONTINUOUSLY (1 s gaps, never idle) so the goodput is real, then
    // land the buffer on a mid runway.
    //
    // The buffer is the runway's numerator, so shrinking it drops the runway:
    // ON (starved, 2 MiB / 512 KiB/s = 4 s) → mid (6 MiB / 512 KiB/s = 12 s,
    // dead-band) with the same goodput.
    warm_risk(&mut risk, 512 * 1024, 2 * 1024 * 1024, rate, t0);
    assert!(risk.risk_on());
    for i in GOODPUT_MIN_SAMPLES..2 * GOODPUT_MIN_SAMPLES {
        risk.observe(
            512 * 1024,
            6 * 1024 * 1024,
            rate,
            false,
            t0 + Duration::from_secs(i as u64),
        );
    }
    let runway = risk.runway_secs().unwrap();
    assert!(
        (10.0..20.0).contains(&runway),
        "expected a mid (dead-band) runway, got {runway}"
    );
    assert!(
        risk.risk_on(),
        "dead-band (10..20 s) must hold the previous ON verdict"
    );

    // Deep recovery (goodput up, buffer full): 32 MiB / 1.5 MiB/s ≈ 21.3 s
    // clears 20 s → OFF. The ring stays continuously fed (no idle clear) so
    // the new goodput really replaces the starved one.
    let deep_start = t0 + Duration::from_secs(2 * GOODPUT_MIN_SAMPLES as u64);
    for i in 0..GOODPUT_MIN_SAMPLES {
        risk.observe(
            1536 * 1024,
            32 * 1024 * 1024,
            rate,
            false,
            deep_start + Duration::from_secs(i as u64),
        );
    }
    assert!(!risk.risk_on(), "runway > 20 s must clear the risk");
}

#[test]
fn stall_risk_zero_goodput_with_buffer_raises_the_risk() {
    // BLOCKER 1 regression: a TRUSTED ring (>= 5 samples) reporting ZERO
    // goodput while the player still has buffer ahead must raise the risk
    // immediately. The old `INFINITY` runway here inverted the gate and kept
    // the prefetch running straight through a total swarm stall.
    let mut risk = StallRisk::new();
    let t0 = base();
    let rate = MIN_RATE_BYTES_PER_SEC;
    warm_risk(&mut risk, 0, 32 * 1024 * 1024, rate, t0);
    assert!(
        risk.risk_on(),
        "zero goodput + non-zero buffer must raise the risk"
    );
    assert_eq!(risk.runway_secs(), Some(0.0));
}

#[test]
fn stall_risk_idle_clear_drops_stale_samples() {
    let mut risk = StallRisk::new();
    let t0 = base();
    for i in 0..GOODPUT_RING_SECS {
        risk.observe(
            1024 * 1024,
            32 * 1024 * 1024,
            MIN_RATE_BYTES_PER_SEC,
            false,
            t0 + Duration::from_secs(i as u64),
        );
    }
    assert_eq!(risk.ring_len(), GOODPUT_RING_SECS);

    // A 100 s silent gap: the newest sample is far older than the 15 s idle
    // bound, so the ring must drop. The player here is reported idle (it has
    // genuinely stopped), so the `playing_but_no_goodput` guard does NOT fire
    // and the empty-ring fallback applies (zero buffer → runway 0 → risk ON).
    risk.evaluate(
        0,
        MIN_RATE_BYTES_PER_SEC,
        true,
        t0 + Duration::from_secs(100),
    );
    assert_eq!(risk.ring_len(), 0);
    assert!(risk.risk_on(), "an empty ring has no runway → risk stays raised");
}

#[test]
fn stall_risk_reset_keeps_the_verdict() {
    let mut risk = StallRisk::new();
    let t0 = base();
    warm_risk(&mut risk, 512 * 1024, 4 * 1024 * 1024, MIN_RATE_BYTES_PER_SEC, t0);
    assert!(risk.risk_on());
    risk.reset();
    assert_eq!(risk.ring_len(), 0);
    // The hysteresis verdict is deliberately preserved across a reset.
    assert!(risk.risk_on());
}

#[test]
fn zero_goodput_samples_do_not_refresh_the_idle_anchor() {
    // BLOCKER regression: the idle anchor (`last_sample_idle`) must only be
    // refreshed by a NON-ZERO goodput sample. A fully-stalled swarm (0-byte
    // samples, 1 s apart) must NOT keep sliding the anchor forward forever, or
    // `GOODPUT_CLEAR_IDLE` (15 s) would never be reached and the stale
    // pre-stall goodput would stay in the ring for the whole playback.
    let mut risk = StallRisk::new();
    let t0 = base();
    let rate = MIN_RATE_BYTES_PER_SEC;

    // Warm the ring with a healthy 1 MiB/s (5 samples, 0..4 s).
    warm_risk(&mut risk, 1024 * 1024, 32 * 1024 * 1024, rate, t0);
    assert_eq!(risk.ring_len(), GOODPUT_MIN_SAMPLES);

    // The swarm stalls: every 1 s tick samples 0 bytes (5..9 s). Each is a
    // fresh sample (past the 1 s gap) but must NOT refresh the idle anchor,
    // which stays pinned at the last non-zero sample (t = 4 s).
    for i in GOODPUT_MIN_SAMPLES..2 * GOODPUT_MIN_SAMPLES {
        risk.observe(
            0,
            32 * 1024 * 1024,
            rate,
            false,
            t0 + Duration::from_secs(i as u64),
        );
    }
    assert_eq!(risk.ring_len(), 2 * GOODPUT_MIN_SAMPLES);

    // Still under the 15 s idle bound (newest non-zero sample is at t = 4 s,
    // now is t = 9 s): the ring is intact and still carries the stale 1 MiB/s
    // samples.
    risk.evaluate(
        32 * 1024 * 1024,
        rate,
        false,
        t0 + Duration::from_secs(9),
    );
    assert_eq!(risk.ring_len(), 2 * GOODPUT_MIN_SAMPLES);

    // At t = 20 s the newest NON-ZERO sample is 16 s old (> 15 s), so the ring
    // must drop: the stale 1 MiB/s samples no longer mask the stall. Had the
    // anchor been (wrongly) refreshed by the 0-byte samples to t = 9, the gap
    // at t = 20 would be only 11 s < 15 s and the ring would STILL be intact.
    risk.evaluate(
        32 * 1024 * 1024,
        rate,
        false,
        t0 + Duration::from_secs(20),
    );
    assert_eq!(risk.ring_len(), 0, "zero samples must not keep the stale ring alive");

    // With the stale ring gone AND the player still consuming (consume_idle =
    // false), Fix 1 forces the runway to 0 immediately — the risk is ON here
    // before the fresh starved samples even land.
    risk.evaluate(
        32 * 1024 * 1024,
        rate,
        false,
        t0 + Duration::from_secs(20),
    );
    assert!(risk.risk_on(), "playing + cleared ring must hold the risk ON");

    // Fresh starved samples confirm it: 5 x 512 KiB/s against a 2 MiB buffer
    // → runway 4 s < 10 s, risk stays ON.
    for i in 0..GOODPUT_MIN_SAMPLES as u64 {
        risk.observe(
            512 * 1024,
            2 * 1024 * 1024,
            rate,
            false,
            t0 + Duration::from_secs(21 + i),
        );
    }
    assert!(risk.risk_on(), "stale high goodput must not mask a real stall");
}

// --- Streamer (prefetch gating) --------------------------------------------

#[test]
fn playing_with_cleared_ring_keeps_the_risk_on_despite_buffer() {
    // MED Fix 1 regression: after the goodput ring is cleared (15 s of zero
    // bytes) while the player is STILL consuming, the optimistic
    // `buffer / MIN_RATE` fallback must NOT stretch the runway and flip the
    // risk OFF. A playing player with zero goodput IS the stall — the runway
    // is forced to 0 and the risk held ON regardless of buffer depth.
    let mut risk = StallRisk::new();
    let t0 = base();
    let rate = MIN_RATE_BYTES_PER_SEC;

    // Warm the ring to a healthy OFF state (1 MiB/s against 32 MiB → 32 s).
    warm_risk(&mut risk, 1024 * 1024, 32 * 1024 * 1024, rate, t0);
    assert!(!risk.risk_on());

    // The swarm stalls for > 15 s. The player's playhead has stopped advancing
    // either (a genuinely stalled stream, not a pause) — but the EWMA's
    // `is_idle` is keyed off `last_progress`, so as long as SOME bytes were
    // consumed recently enough the streamer reports `consume_idle == false`
    // even while the ring has zero goodput. Simulate the post-clear state:
    // a > 15 s gap since the last sample drops the ring, then evaluate with
    // `consume_idle == false` and a NON-ZERO buffer.
    risk.evaluate(
        32 * 1024 * 1024,
        rate,
        false,
        t0 + Duration::from_secs(20),
    );
    assert_eq!(risk.ring_len(), 0, "ring cleared by the idle bound");
    assert!(risk.risk_on(),
        "playing + cleared ring + 32 MiB buffer must stay ON, not fall back to 32 s runway");
    assert_eq!(risk.runway_secs(), Some(0.0),
        "playing + no goodput forces the runway to 0 (no optimistic fallback)");

    // The same evaluate with the player genuinely idle (paused) must take the
    // fallback branch — the risk can clear because a paused player is not
    // being starved.
    risk.evaluate(
        32 * 1024 * 1024,
        rate,
        true,
        t0 + Duration::from_secs(21),
    );
    assert!(!risk.risk_on(),
        "idle player + cleared ring takes the rate-floor fallback (32 MiB / 64 KiB/s ≫ 20 s) → OFF");
}

#[test]
fn streamer_tick_threads_consume_idle_into_the_risk_gate() {
    // MED Fix 1 integration: `Streamer::tick` must pass its own `consume_idle`
    // verdict to `StallRisk::evaluate` so the optimistic fallback cannot fire
    // mid-stall. Drive the streamer through a healthy warm-up, then a stall
    // that keeps `served == 0` and the playhead frozen, past the 15 s idle
    // bound, with a deep buffer still ahead.
    //
    // NOTE: the async variant of this scenario lives in
    // `streamer_tick_threads_consume_idle_into_the_risk_gate_async` below; this
    // sync test covers the pure `StallRisk` level behaviour.
    let mut risk = StallRisk::new();
    let t0 = base();
    let rate = MIN_RATE_BYTES_PER_SEC;

    // Healthy warm-up (5 ticks, 1 MiB/s served, 32 MiB ahead → OFF).
    warm_risk(&mut risk, 1024 * 1024, 32 * 1024 * 1024, rate, t0);
    assert!(!risk.risk_on());

    // Total stall: > 15 s of zero goodput samples drop the ring. Evaluate
    // with `consume_idle == true` (player genuinely paused) → the fallback
    // branch applies and the deep buffer clears the risk.
    risk.evaluate(
        32 * 1024 * 1024,
        rate,
        true,
        t0 + Duration::from_secs(20),
    );
    assert_eq!(risk.ring_len(), 0, "ring cleared by the idle bound");
    assert!(!risk.risk_on(),
        "idle player + cleared ring + deep buffer falls back to a long runway → OFF");

    // CONTRAST: the same cleared-ring state but `consume_idle == false` (the
    // player is still consuming). Fix 1 forces the runway to 0 — no optimistic
    // fallback is allowed mid-stall.
    risk.evaluate(
        32 * 1024 * 1024,
        rate,
        false,
        t0 + Duration::from_secs(21),
    );
    assert!(risk.risk_on(),
        "playing + cleared ring + 32 MiB buffer must stay ON (no optimistic fallback)");
    assert_eq!(risk.runway_secs(), Some(0.0),
        "playing + no goodput forces the runway to 0");
}

#[tokio::test]
async fn streamer_tick_threads_consume_idle_into_the_risk_gate_async() {
    // MED Fix 1 integration via `Streamer::tick`: the streamer's own
    // `consume_idle` verdict is threaded into `StallRisk::evaluate`, so a
    // playing player with zero goodput and an empty ring holds the risk ON
    // even against a deep buffer.
    let streamer = Streamer::new();
    let t0 = base();

    // Healthy warm-up (5 ticks, 1 MiB/s served, 32 MiB ahead → OFF).
    for i in 0..GOODPUT_MIN_SAMPLES {
        streamer.served_handle().store(1024 * 1024, Ordering::Relaxed);
        streamer
            .tick(32 * 1024 * 1024, t0 + Duration::from_secs(i as u64))
            .await;
    }
    assert!(!streamer.prefetch_paused());

    // Total stall with the player GENUINELY paused: 20 s of zero served bytes
    // and a frozen playhead. At t = 20 the EWMA's `last_progress` is the last
    // warm-up tick (t = 4), a 16 s gap past IDLE_CLEAR → `consume_idle == true`.
    // The fallback IS allowed here and the deep buffer clears the risk.
    streamer.served_handle().store(0, Ordering::Relaxed);
    streamer
        .tick(32 * 1024 * 1024, t0 + Duration::from_secs(20))
        .await;
    assert!(!streamer.prefetch_paused(),
        "idle player + cleared ring + deep buffer falls back to a long runway → OFF");

    // CONTRAST case: the playhead advances every tick (consume_idle stays
    // false) but `served == 0` and the ring is empty — a REAL stall. The
    // optimistic fallback must NOT clear the risk.
    let stall = Streamer::new();
    for i in 0..GOODPUT_MIN_SAMPLES {
        stall.served_handle().store(1024 * 1024, Ordering::Relaxed);
        stall
            .playhead_handle()
            .store((i as u64 + 1) * 1024 * 1024, Ordering::Relaxed);
        stall
            .tick(32 * 1024 * 1024, t0 + Duration::from_secs(i as u64))
            .await;
    }
    assert!(!stall.prefetch_paused());

    // Post-idle-bound tick: served = 0 but the playhead jumped forward, so
    // `consumed = max(served, playhead_delta) > 0` keeps `consume_idle == false`.
    // The ring was cleared by the idle bound, and the playing-but-no-goodput
    // guard forces the runway to 0.
    stall.served_handle().store(0, Ordering::Relaxed);
    stall.playhead_handle().store(20 * 1024 * 1024, Ordering::Relaxed);
    stall
        .tick(32 * 1024 * 1024, t0 + Duration::from_secs(20))
        .await;
    assert!(stall.prefetch_paused(),
        "playing player + zero goodput mid-stall must keep the risk ON (no optimistic fallback)");
}

#[tokio::test]
async fn streamer_prefetch_pause_follows_the_risk() {
    let streamer = Streamer::new();
    let t0 = base();
    assert!(!streamer.prefetch_paused());

    // Starving: the buffer DRAINS every tick (the swarm cannot keep up with
    // the player), while the goodput stays low. The runway collapses below
    // 10 s and the mirror flips ON.
    let starved_buffers: [u64; 6] = [
        8 * 1024 * 1024,
        6 * 1024 * 1024,
        4 * 1024 * 1024,
        3 * 1024 * 1024,
        2 * 1024 * 1024,
        1024 * 1024,
    ];
    for (i, buffer) in starved_buffers.iter().enumerate() {
        streamer.served_handle().store(512 * 1024, Ordering::Relaxed);
        streamer
            .tick(*buffer, t0 + Duration::from_secs(i as u64))
            .await;
    }
    assert!(streamer.prefetch_paused());
    assert!(streamer.prefetch_paused_handle().load(Ordering::Relaxed));

    // Recover: a 100 s gap clears the ring, then a deep buffer against a
    // healthy goodput (32 MiB / 1.5 MiB/s ≈ 21.3 s) flips the mirror back OFF.
    let recovered = t0 + Duration::from_secs(100);
    for i in 0..=GOODPUT_MIN_SAMPLES {
        streamer.served_handle().store(1536 * 1024, Ordering::Relaxed);
        streamer
            .tick(
                32 * 1024 * 1024,
                recovered + Duration::from_secs(i as u64),
            )
            .await;
    }
    assert!(!streamer.prefetch_paused());
}

#[tokio::test]
async fn streamer_snapshot_reports_the_estimates() {
    let streamer = Streamer::new();
    let t0 = base();
    streamer.playhead_handle().store(4096, Ordering::Relaxed);
    let snap = streamer.tick(32 * 1024 * 1024, t0).await;
    // First tick: one goodput sample (drained from the served counter) folded
    // in, consumption rate still at the floor, player NOT idle (it advanced
    // the playhead / was served from).
    assert_eq!(snap.goodput_samples, 1);
    assert_eq!(snap.consume_rate, MIN_RATE_BYTES_PER_SEC);
    assert!(!snap.consume_idle);
    assert_eq!(snap.playhead_offset, 4096);
    assert_eq!(snap.buffered_ahead_bytes, 32 * 1024 * 1024);
    assert_eq!(snap.prefetch_paused(), snap.risk_on);
}

#[test]
fn stall_risk_reset_preserves_an_off_verdict() {
    // BLOCKER 4 companion: a reset from an OFF state must stay OFF (the old
    // `evaluate(0, ..)` drove the runway to 0 and flipped the mirror ON on
    // every seek). Clear the ring first so the reset is observed on its own.
    let mut risk = StallRisk::new();
    let t0 = base();
    warm_risk(&mut risk, 1024 * 1024, 32 * 1024 * 1024, MIN_RATE_BYTES_PER_SEC, t0);
    assert!(!risk.risk_on());
    risk.reset();
    assert_eq!(risk.ring_len(), 0);
    assert!(!risk.risk_on(), "reset from OFF must not force the risk ON");
}

#[tokio::test]
async fn streamer_reset_preserves_the_pause_verdict() {
    let streamer = Streamer::new();
    let t0 = base();
    // Warm the ring to a healthy OFF state, then reset: the verdict must be
    // preserved (OFF), not forced ON by the reset.
    for i in 0..GOODPUT_MIN_SAMPLES {
        streamer.served_handle().store(1024 * 1024, Ordering::Relaxed);
        streamer
            .tick(32 * 1024 * 1024, t0 + Duration::from_secs(i as u64))
            .await;
    }
    assert!(!streamer.prefetch_paused());
    streamer.reset().await;
    assert!(!streamer.prefetch_paused(), "reset from OFF must stay OFF");
    assert_eq!(streamer.goodput_samples().await, 0);

    // A second streamer driven to ON keeps its verdict across the reset too.
    let on = Streamer::new();
    for i in 0..GOODPUT_MIN_SAMPLES {
        on.served_handle().store(512 * 1024, Ordering::Relaxed);
        on.tick(4 * 1024 * 1024, t0 + Duration::from_secs(i as u64))
            .await;
    }
    assert!(on.prefetch_paused());
    on.reset().await;
    assert!(on.prefetch_paused());
    assert_eq!(on.goodput_samples().await, 0);
}
