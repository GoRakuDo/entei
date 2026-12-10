//! Streamer — the consumer-side rate estimator and stall-risk detector
//! (design §3.3).
//!
//! Two cooperating, time-injected (deterministic-testable) estimators plus the
//! self-driving [`Streamer`] that owns them and publishes the prefetch-pause
//! signal:
//!
//! * [`ConsumerEwma`] — exponential moving average of how fast the *player*
//!   consumes served bytes (Bytes/s). The rate is updated on a 2 s cadence
//!   ([`UPDATE_INTERVAL`]), floored at [`MIN_RATE_BYTES_PER_SEC`] (64 KiB/s) so
//!   the runway division always has a finite denominator, and cleared back to
//!   that floor after [`IDLE_CLEAR`] (15 s) without a consumed byte (the player
//!   paused / closed — a stale high rate must not mask a stall once playback
//!   resumes).
//! * [`StallRisk`] — hysteresis gate over the *runway*: how many seconds the
//!   bytes already buffered ahead of the playhead would last at the current
//!   consumption rate. The goodput fed into the runway is a **quantile of the
//!   last [`GOODPUT_RING_SECS`] s of 1 s samples**, with the quantile index
//!   sliding from conservative (`q = 0.10`) to optimistic (`q = 0.50`) as the
//!   buffer-ahead grows from [`BUFFER_MIN_SECS`] (10 s) to [`BUFFER_MAX_SECS`]
//!   (60 s) — a thin buffer plans for the worst peer, a deep one for a typical
//!   peer. Runway under [`RISK_ON_RUNWAY_SECS`] (10 s) raises the risk; only
//!   climbing back above [`RISK_OFF_RUNWAY_SECS`] (20 s) clears it, so a signal
//!   hovering around the threshold cannot flap the background prefetch.
//!
//! While the risk is ON, [`Streamer::prefetch_paused`] publishes `true`; the
//! plugin's head-bootstrap task polls the mirror every `STALL_RISK_POLL` and
//! drops its held stream as soon as it flips ON, so the whole swarm's
//! bandwidth is handed to the main playback stream until the runway recovers.
//! The monitor is **owned by the streamer itself** ([`Streamer::spawn_monitor`])
//! and samples the RAM registry's `readable_run` for the buffer-ahead metric,
//! so the relay's hot path stays untouched.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// EWMA smoothing factor (design §3.3: `alpha = 0.3`).
const EWMA_ALPHA: f64 = 0.3;
/// Floor on the estimated consumption rate (Bytes/s), so the runway division
/// is always finite and a cold session is treated as a *slow* consumer (not a
/// stalled one) until real samples arrive.
pub const MIN_RATE_BYTES_PER_SEC: f64 = 64.0 * 1024.0;
/// Cadence at which the EWMA folds in a new measurement window.
pub const UPDATE_INTERVAL: Duration = Duration::from_secs(2);
/// Silence longer than this resets the rate to the floor (player paused).
pub const IDLE_CLEAR: Duration = Duration::from_secs(15);

/// Length of the goodput sample ring in seconds (one 1 s sample per slot).
pub const GOODPUT_RING_SECS: usize = 30;
/// A risk verdict needs at least this many goodput samples (design §3.3).
pub const GOODPUT_MIN_SAMPLES: usize = 5;
/// Minimum gap between goodput samples. 900 ms — NOT a full second — so a
/// `STREAMER_TICK` (1 s) monitor tick that fires a few ms early (tokio
/// interval jitter) still crosses the gap and the bytes it drained are
/// sampled instead of silently dropped until the next tick.
const GOODPUT_SAMPLE_INTERVAL: Duration = Duration::from_millis(900);
/// Goodput ring is cleared when no byte arrived for this long.
const GOODPUT_CLEAR_IDLE: Duration = Duration::from_secs(15);
/// Buffer-ahead seconds at which the goodput quantile is at its most
/// conservative (`q = 0.10`).
pub const BUFFER_MIN_SECS: u64 = 10;
/// Buffer-ahead seconds at which the quantile reaches its optimistic cap.
pub const BUFFER_MAX_SECS: u64 = 60;
/// Conservative-end quantile (thin buffer).
const QUANTILE_Q_MIN: f64 = 0.10;
/// Optimistic-end quantile (deep buffer).
const QUANTILE_Q_MAX: f64 = 0.50;
/// Runway below which the risk is raised (seconds).
pub const RISK_ON_RUNWAY_SECS: f64 = 10.0;
/// Runway above which the risk is cleared (seconds; hysteresis band).
///
/// The comparison is strict (`runway > RISK_OFF_RUNWAY_SECS` clears), so a
/// runway landing EXACTLY on the threshold stays in the dead-band and holds
/// the previous verdict.
pub const RISK_OFF_RUNWAY_SECS: f64 = 20.0;

/// Estimated speed at which the player consumes served bytes.
///
/// Call [`Self::observe`] whenever the playhead advances. The window
/// accumulates consumed bytes; every [`UPDATE_INTERVAL`] the instantaneous
/// rate of the closed window is folded into the EWMA. A window of silence
/// longer than [`IDLE_CLEAR`] snaps the rate back to the floor instead of
/// decaying it asymptotically, so a resumed playback starts from a pessimistic
/// estimate rather than a stale optimistic one.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ConsumerEwma {
    rate: f64,
    bytes_in_window: u64,
    window_start: Option<Instant>,
    last_progress: Option<Instant>,
}

impl Default for ConsumerEwma {
    fn default() -> Self {
        Self::new()
    }
}

impl ConsumerEwma {
    pub fn new() -> Self {
        Self {
            rate: MIN_RATE_BYTES_PER_SEC,
            bytes_in_window: 0,
            window_start: None,
            last_progress: None,
        }
    }

    /// The smoothed consumption rate (Bytes/s). Always finite and at least
    /// [`MIN_RATE_BYTES_PER_SEC`].
    pub fn rate(&self) -> f64 {
        self.rate
    }

    /// Fold a playhead advance of `bytes` at time `now` into the estimate.
    ///
    /// Returns the (possibly refreshed) rate. Every [`UPDATE_INTERVAL`] the
    /// instantaneous rate of the closed window is folded into the EWMA. A gap
    /// longer than [`IDLE_CLEAR`] since the last *consumed* byte snaps the rate
    /// back to the floor (keyed off `last_progress`, not `window_start` — the
    /// window rolls over every [`UPDATE_INTERVAL`] and would never itself
    /// reach the idle bound).
    pub fn observe(&mut self, bytes: u64, now: Instant) -> f64 {
        if bytes > 0 {
            self.last_progress = Some(now);
        }
        if let Some(last) = self.last_progress {
            if now.duration_since(last) >= IDLE_CLEAR {
                self.rate = MIN_RATE_BYTES_PER_SEC;
                self.bytes_in_window = 0;
                self.window_start = Some(now);
                self.bytes_in_window = self.bytes_in_window.saturating_add(bytes);
                return self.rate;
            }
        }
        match self.window_start {
            None => self.window_start = Some(now),
            Some(window_start) => {
                let elapsed = now.duration_since(window_start);
                if elapsed >= UPDATE_INTERVAL {
                    let secs = elapsed.as_secs_f64().max(f64::MIN_POSITIVE);
                    let instantaneous = self.bytes_in_window as f64 / secs;
                    self.rate = (self.rate * (1.0 - EWMA_ALPHA)
                        + instantaneous * EWMA_ALPHA)
                        .max(MIN_RATE_BYTES_PER_SEC);
                    self.bytes_in_window = 0;
                    self.window_start = Some(now);
                }
            }
        }
        self.bytes_in_window = self.bytes_in_window.saturating_add(bytes);
        self.rate
    }

    /// `true` when no byte has been consumed for [`IDLE_CLEAR`] (or ever).
    pub fn is_idle(&self, now: Instant) -> bool {
        match self.last_progress {
            None => true,
            Some(last) => now.duration_since(last) >= IDLE_CLEAR,
        }
    }
}

/// Runway estimate + hysteresis gate over the background prefetch.
///
/// `runway = buffered_ahead_bytes / goodput_quantile`, where the goodput
/// quantile is drawn from the last [`GOODPUT_RING_SECS`] s of 1 s samples and
/// the quantile *index* is chosen from the buffer-ahead expressed in
/// playback-seconds through the consumption rate. The risk flips ON when the
/// runway drops under [`RISK_ON_RUNWAY_SECS`] and only clears once it climbs
/// back over [`RISK_OFF_RUNWAY_SECS`] — the dead-band in between holds the
/// previous verdict, so a borderline buffer cannot toggle the prefetch every
/// sample.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StallRisk {
    risk_on: bool,
    ring: [u64; GOODPUT_RING_SECS],
    ring_len: usize,
    ring_head: usize,
    last_runway: Option<f64>,
    last_sample: Option<Instant>,
    /// Anchor for the rolling-window clear: when the newest sample is older
    /// than [`GOODPUT_CLEAR_IDLE`] the ring is dropped, so a paused player
    /// cannot keep a stale high-goodput window alive for minutes.
    last_sample_idle: Option<Instant>,
}

impl Default for StallRisk {
    fn default() -> Self {
        Self::new()
    }
}

impl StallRisk {
    pub fn new() -> Self {
        Self {
            risk_on: false,
            ring: [0; GOODPUT_RING_SECS],
            ring_len: 0,
            ring_head: 0,
            last_runway: None,
            last_sample: None,
            last_sample_idle: None,
        }
    }

    /// Whether the risk is currently raised (prefetch should pause).
    pub fn risk_on(&self) -> bool {
        self.risk_on
    }

    /// The last computed runway (seconds), for logs / metrics.
    pub fn runway_secs(&self) -> Option<f64> {
        self.last_runway
    }

    /// How many goodput samples are currently in the ring.
    pub fn ring_len(&self) -> usize {
        self.ring_len
    }

    /// Fold a 1 s goodput sample and the current `buffered_ahead_bytes` into
    /// the gate. `consume_rate` (from the [`ConsumerEwma`]) converts the buffer
    /// into playback-seconds for the quantile index. `consume_idle` (from
    /// [`ConsumerEwma::is_idle`]) distinguishes a genuinely paused player from
    /// one that is still advancing its playhead. Returns whether the risk is ON
    /// after this observation.
    pub fn observe(
        &mut self,
        goodput_bytes: u64,
        buffered_ahead_bytes: u64,
        consume_rate: f64,
        consume_idle: bool,
        now: Instant,
    ) -> bool {
        self.sample_goodput(goodput_bytes, now);
        self.evaluate(buffered_ahead_bytes, consume_rate, consume_idle, now)
    }

    /// Re-evaluate the risk against the current `buffered_ahead_bytes` without
    /// adding a goodput sample. Cheap enough to call on every monitor tick.
    ///
    /// `consume_idle == false` (the player is still consuming) while the ring
    /// has NOTHING to report (cleared by the idle bound, or starved below
    /// [`GOODPUT_MIN_SAMPLES`] by a stalled swarm) must NOT fall back to the
    /// optimistic rate floor: a playing player with zero goodput IS the stall,
    /// so the runway is forced to 0 and the risk held ON regardless of how much
    /// buffer remains.
    pub fn evaluate(
        &mut self,
        buffered_ahead_bytes: u64,
        consume_rate: f64,
        consume_idle: bool,
        now: Instant,
    ) -> bool {
        if self
            .last_sample_idle
            .is_some_and(|last| now.duration_since(last) >= GOODPUT_CLEAR_IDLE)
        {
            self.ring_len = 0;
            self.ring_head = 0;
            self.last_sample = None;
        }
        let playing_but_no_goodput = !consume_idle && self.ring_len == 0;
        let runway = if self.ring_len >= GOODPUT_MIN_SAMPLES {
            let q = Self::quantile_for(buffered_ahead_bytes, consume_rate);
            let goodput = self.quantile(q);
            if goodput > 0.0 {
                // bytes ÷ (Bytes/s) = seconds of playback still buffered.
                buffered_ahead_bytes as f64 / goodput
            } else {
                // The ring is trusted (enough samples) yet reports ZERO
                // goodput: the swarm has stalled while the player still has
                // buffer ahead of it. Runway 0 raises the risk immediately —
                // the old `INFINITY` here inverted the gate and kept the
                // prefetch running straight through a total stall.
                0.0
            }
        } else if playing_but_no_goodput {
            // MED regression: the ring was just cleared (15 s of zero goodput)
            // or never filled, yet the player is STILL consuming. The optimistic
            // `buffer / MIN_RATE` fallback here would stretch the runway and
            // flip the risk OFF mid-stall. A playing player with no goodput is
            // a stall — hold the runway at 0 so the risk stays ON.
            0.0
        } else {
            // Not enough samples to trust the ring yet, and the player is idle
            // (paused / not started): fall back to the rate floor so a cold
            // session is treated as a *slow* consumer until real samples arrive
            // rather than as a stalled one.
            buffered_ahead_bytes as f64 / MIN_RATE_BYTES_PER_SEC
        };
        self.last_runway = Some(runway);
        self.risk_on = if self.risk_on {
            runway <= RISK_OFF_RUNWAY_SECS
        } else {
            runway < RISK_ON_RUNWAY_SECS
        };
        self.risk_on
    }

    /// Goodput quantile index for a given buffer-ahead depth, linearly
    /// interpolated from `q = 0.10` at [`BUFFER_MIN_SECS`] (10 s) to
    /// `q = 0.50` at [`BUFFER_MAX_SECS`] (60 s) and clamped to that range
    /// outside it. The buffer-ahead is expressed in playback-seconds through
    /// the consumption EWMA (`buffered_ahead_bytes / consume_rate`), so a deep
    /// buffer plans for a typical peer and a thin one for the worst.
    fn quantile_for(buffered_ahead_bytes: u64, consume_rate: f64) -> f64 {
        let buffer_secs =
            buffered_ahead_bytes as f64 / consume_rate.max(MIN_RATE_BYTES_PER_SEC);
        let clamped = buffer_secs.clamp(BUFFER_MIN_SECS as f64, BUFFER_MAX_SECS as f64);
        let span = (BUFFER_MAX_SECS - BUFFER_MIN_SECS) as f64;
        QUANTILE_Q_MIN
            + (clamped - BUFFER_MIN_SECS as f64) / span * (QUANTILE_Q_MAX - QUANTILE_Q_MIN)
    }

    /// Nearest-rank quantile of the goodput samples currently in the ring.
    ///
    /// Samples are sorted ascending and the rank is `ceil(q * n)` clamped to
    /// `[1, n]` (no interpolation between order statistics — the ring is tiny
    /// and the quantile only steers a hysteresis band).
    fn quantile(&self, q: f64) -> f64 {
        if self.ring_len == 0 {
            return 0.0;
        }
        let mut sorted: Vec<u64> = self.ring[..self.ring_len].to_vec();
        sorted.sort_unstable();
        let n = sorted.len();
        let rank = (q * n as f64).ceil() as usize;
        let rank = rank.clamp(1, n);
        sorted[rank - 1] as f64
    }

    /// Record one goodput sample, honouring the 1 s minimum gap and the 15 s
    /// idle clear.
    fn sample_goodput(&mut self, bytes: u64, now: Instant) {
        if let Some(last) = self.last_sample {
            if now.duration_since(last) < GOODPUT_SAMPLE_INTERVAL {
                return;
            }
        }
        if let Some(idle_anchor) = self.last_sample_idle {
            if now.duration_since(idle_anchor) >= GOODPUT_CLEAR_IDLE {
                self.ring_len = 0;
                self.ring_head = 0;
            }
        }
        // Only a NON-ZERO sample refreshes the idle anchor. A 0-byte sample
        // means NO byte arrived in that 1 s window — refreshing the anchor on
        // it would let a fully-stalled swarm (all-zero samples, 1 s apart)
        // keep sliding the anchor forward forever, so `GOODPUT_CLEAR_IDLE`
        // would never be reached and a stale pre-stall goodput would stay in
        // the ring for the whole playback.
        if bytes > 0 {
            self.last_sample_idle = Some(now);
        }
        self.ring[self.ring_head] = bytes;
        self.ring_head = (self.ring_head + 1) % GOODPUT_RING_SECS;
        self.ring_len = (self.ring_len + 1).min(GOODPUT_RING_SECS);
        self.last_sample = Some(now);
    }

    /// Reset the goodput ring (seek / session restart). The hysteresis verdict
    /// is preserved so a seek does not instantaneously re-enable a prefetch the
    /// next evaluation would suppress.
    pub fn reset(&mut self) {
        self.ring_len = 0;
        self.ring_head = 0;
        self.last_sample = None;
        self.last_sample_idle = None;
    }
}

/// Diagnostic snapshot of the streamer's state (logs, tests).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StreamerSnapshot {
    /// Estimated consumption rate (Bytes/s).
    pub consume_rate: f64,
    /// Whether the consumption estimator considers the player idle.
    pub consume_idle: bool,
    /// Last computed runway (seconds). `None` before the first evaluation.
    pub runway_secs: Option<f64>,
    /// Whether the stall risk is raised (prefetch paused).
    pub risk_on: bool,
    /// Goodput samples currently in the ring.
    pub goodput_samples: usize,
    /// Playhead file offset the monitor last sampled.
    pub playhead_offset: u64,
    /// Whether mpv has drawn its first frame (the player is truly consuming).
    pub first_frame_drawn: bool,
    /// Bytes contiguously servable ahead of the playhead at that sample.
    pub buffered_ahead_bytes: u64,
}

impl StreamerSnapshot {
    /// Whether background prefetch should currently be paused.
    pub fn prefetch_paused(&self) -> bool {
        self.risk_on
    }

    /// Whether a *playback-critical* prefetch (head bootstrap, first cluster,
    /// tail Cues) must currently be paused.
    ///
    /// Playback-start-critical reads are gated ONLY once mpv has actually drawn
    /// its first frame (`first_frame_drawn`). The playhead mirror is the RELAY's
    /// served-byte cursor, not mpv's playback position: it flips `> 0` the
    /// moment mpv reads the 15 KiB EBML header (or seeks to an arbitrary
    /// offset), long before the first `Cluster` decodes. Gating on
    /// `playhead > 0` therefore latched the risk gate ON during startup, which
    /// paused the very reads that fill the buffer (first cluster / tail Cues /
    /// head bootstrap) — the buffer never advanced and the swarm starved the
    /// first 96 s of the pull. `first_frame_drawn` is raised by the web layer
    /// once mpv reports a real `time-pos`, which is proof a frame decoded.
    /// Pure so the gate is unit-testable without a live monitor.
    pub fn playback_critical_paused(&self) -> bool {
        self.prefetch_paused() && self.first_frame_drawn
    }
}

/// The lock-free surface the relay's hot path touches: the served-bytes
/// counter, the playhead mirror and the prefetch-pause mirror.
#[derive(Debug, Clone)]
struct StreamerShared {
    /// Bytes served to the player since the last monitor tick (goodput).
    served: Arc<AtomicU64>,
    /// Shared pause mirror the plugin's prefetch tasks poll.
    prefetch_paused: Arc<AtomicBool>,
    /// Shared playhead mirror the relay's reader updates.
    playhead_offset: Arc<AtomicU64>,
    /// Shared first-frame-drawn latch the web layer raises once mpv reports a
    /// real `time-pos` (proof a frame decoded). The playback-critical prefetch
    /// gate reads this instead of the playhead mirror, which only tracks the
    /// relay's served-byte cursor (a header read flips it `> 0`).
    first_frame_drawn: Arc<AtomicBool>,
}

/// One playback session's streamer: consumption estimator + stall-risk gate,
/// driven by its own background monitor over the lock-free [`StreamerShared`]
/// surface.
///
/// The monitor is the only writer of the two estimators (behind `inner`), so
/// the relay never contends with the 1 s tick: it only bumps `served` /
/// `playhead_offset` and reads `prefetch_paused`, all lock-free atomics.
#[derive(Debug, Clone)]
pub struct Streamer {
    shared: StreamerShared,
    inner: Arc<tokio::sync::Mutex<StreamerInner>>,
}

#[derive(Debug)]
struct StreamerInner {
    consume: ConsumerEwma,
    risk: StallRisk,
    /// Playhead at the last tick, so `tick` can derive the playhead advance
    /// (consumption from the player's own buffer, not just freshly served).
    last_playhead: u64,
}

impl Default for Streamer {
    fn default() -> Self {
        Self::new()
    }
}

impl Streamer {
    pub fn new() -> Self {
        Self {
            shared: StreamerShared {
                served: Arc::new(AtomicU64::new(0)),
                prefetch_paused: Arc::new(AtomicBool::new(false)),
                playhead_offset: Arc::new(AtomicU64::new(0)),
                first_frame_drawn: Arc::new(AtomicBool::new(false)),
            },
            inner: Arc::new(tokio::sync::Mutex::new(StreamerInner {
                consume: ConsumerEwma::new(),
                risk: StallRisk::new(),
                last_playhead: 0,
            })),
        }
    }

    /// The shared served-bytes counter the relay's reader bumps on every read.
    pub fn served_handle(&self) -> Arc<AtomicU64> {
        Arc::clone(&self.shared.served)
    }

    /// The shared playhead mirror, for the relay's reader to bump and the
    /// monitor to sample.
    pub fn playhead_handle(&self) -> Arc<AtomicU64> {
        Arc::clone(&self.shared.playhead_offset)
    }

    /// Shared pause mirror the plugin's prefetch tasks poll (cheap to clone
    /// into a spawn).
    pub fn prefetch_paused_handle(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.shared.prefetch_paused)
    }

    /// Latch the first-frame-drawn flag ON. The web layer calls this the
    /// moment mpv reports a real `time-pos` for the loaded relay stream —
    /// proof a frame decoded and the player is truly consuming. Idempotent:
    /// every subsequent notification is a no-op.
    pub fn set_first_frame_drawn(&self) {
        self.shared.first_frame_drawn.store(true, Ordering::Relaxed);
    }

    /// Whether mpv has drawn its first frame. `false` until the web layer
    /// raises it via [`Self::set_first_frame_drawn`]; the playback-critical
    /// prefetch gate stays open (never pauses) while this is `false`.
    pub fn first_frame_drawn(&self) -> bool {
        self.shared.first_frame_drawn.load(Ordering::Relaxed)
    }

    /// Whether background prefetch should currently be paused.
    pub fn prefetch_paused(&self) -> bool {
        self.shared.prefetch_paused.load(Ordering::Relaxed)
    }

    /// The current playhead file offset (lock-free mirror read). `0` means the
    /// player has not started consuming yet — the window in which playback-
    /// critical prefetch (head bootstrap, first cluster, tail Cues) must never
    /// be gated by the stall risk.
    pub fn playhead(&self) -> u64 {
        self.shared.playhead_offset.load(Ordering::Relaxed)
    }

    /// How many goodput samples are currently in the ring (diagnostics).
    pub async fn goodput_samples(&self) -> usize {
        self.inner.lock().await.risk.ring_len()
    }

    /// One monitor tick, folding the served bytes drained from the shared
    /// counter, the playhead advance and the buffer-ahead
    /// (`readable_run(playhead)`) into both estimators. Returns the snapshot.
    ///
    /// Consumption is `max(served, playhead_delta)`: the player consumes either
    /// bytes freshly served to it OR bytes already in its own buffer (the
    /// playhead moved forward while the served counter stayed flat). Only a
    /// genuinely stalled playhead (neither) counts as idle.
    pub async fn tick(&self, buffered_ahead_bytes: u64, now: Instant) -> StreamerSnapshot {
        let served = self.shared.served.swap(0, Ordering::Relaxed);
        let playhead = self.shared.playhead_offset.load(Ordering::Relaxed);
        let (consume_rate, consume_idle, runway_secs, risk_on, goodput_samples) = {
            let mut inner = self.inner.lock().await;
            let playhead_delta = playhead.saturating_sub(inner.last_playhead);
            inner.last_playhead = playhead;
            let consumed = served.max(playhead_delta);
            let consume_rate = inner.consume.observe(consumed, now);
            let consume_idle = inner.consume.is_idle(now);
            let risk_on = inner.risk.observe(
                served,
                buffered_ahead_bytes,
                consume_rate,
                consume_idle,
                now,
            );
            let runway_secs = inner.risk.runway_secs();
            let goodput_samples = inner.risk.ring_len();
            (
                consume_rate,
                consume_idle,
                runway_secs,
                risk_on,
                goodput_samples,
            )
        };
        self.shared
            .prefetch_paused
            .store(risk_on, Ordering::Relaxed);
        StreamerSnapshot {
            consume_rate,
            consume_idle,
            runway_secs,
            risk_on,
            goodput_samples,
            playhead_offset: playhead,
            first_frame_drawn: self.first_frame_drawn(),
            buffered_ahead_bytes,
        }
    }

    /// Clear the estimators (seek / session restart). Mirrors
    /// [`StallRisk::reset`]: the goodput ring is dropped but the hysteresis
    /// verdict is PRESERVED, and the pause mirror is republished from that
    /// preserved verdict. A seek must not instantly re-enable a prefetch that
    /// the very next evaluation would suppress again — nor must it force the
    /// risk ON (the old `evaluate(0, ..)` here drove the runway to 0 and
    /// flipped the mirror ON on every seek).
    pub async fn reset(&self) {
        let risk_on = {
            let mut inner = self.inner.lock().await;
            inner.consume = ConsumerEwma::new();
            inner.risk.reset();
            inner.last_playhead = self.shared.playhead_offset.load(Ordering::Relaxed);
            // The verdict is preserved across the ring clear; republish it.
            inner.risk.risk_on()
        };
        self.shared.prefetch_paused.store(risk_on, Ordering::Relaxed);
    }

    /// Spawn the self-driving monitor that samples `buffered_ahead` every
    /// [`STREAMER_TICK`]. `readable_ahead` closes over whatever the caller
    /// needs (RAM registry + torrent id + file id + file length); returning
    /// `None` means "no store / not readable yet", which the monitor treats as
    /// zero buffer-ahead for that tick.
    ///
    /// The task exits as soon as the last [`Streamer`] handle drops (`Weak`),
    /// so a torn-down session (relay unregister / LRU eviction) stops its own
    /// monitor without an explicit cancel token.
    pub fn spawn_monitor<F>(self: &Arc<Self>, readable_ahead: F)
    where
        F: Fn(u64) -> Option<u64> + Send + 'static,
    {
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(STREAMER_TICK);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tick.tick().await;
                let Some(streamer) = weak.upgrade() else {
                    break;
                };
                let playhead = streamer
                    .shared
                    .playhead_offset
                    .load(Ordering::Relaxed);
                let ahead = readable_ahead(playhead).unwrap_or(0);
                streamer.tick(ahead, Instant::now()).await;
            }
        });
    }
}

/// How often the self-driving monitor re-evaluates the stall risk (design §3.3
/// goodput ring: one 1 s sample per tick).
pub const STREAMER_TICK: Duration = Duration::from_secs(1);

#[cfg(test)]
mod tests;
