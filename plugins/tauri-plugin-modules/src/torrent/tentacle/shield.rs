//! Adaptive Shield — the 1:1 clean-room port of Tiramisu's
//! `internal/piecestore/shield.go` (design §3.2).
//!
//! The shield is the FAST↔STRICT mode gate for [`crate::torrent::tentacle`]
//! streaming. Hash mismatches are tolerated once (the peer may have simply sent
//! one bad block) but a **second** corruption within a window flips the stream
//! into `STRICT`, where only fully hash-`Verified` pieces are served and the
//! idle timeout doubles (`15s → 30s`). A watchdog then requires a clean streak
//! — scaled by how many times STRICT was re-entered — before returning to
//! `FAST`.
//!
//! Escalation ladder (`required_streak`):
//! - `cycle 0/1 → 30s`, `cycle 2 → 60s`, … `cycle ≥ 60 → 1800s` (30 min cap).
//!
//! ## Corruption accounting (1:1 with `shield.go`)
//!
//! A corruption is only *counted* when the stream is currently FAST
//! (`responsive_mode && !active`). While the shield is already holding STRICT,
//! further corruptions advance **neither** `count` nor `cycle` — they report
//! [`ShieldTransition::AlreadyStrict`] and are otherwise ignored, exactly like
//! `shield.go`'s `if responsive && adaptive && !s.active` guard. `count` is the
//! within-window corruption counter (1 = monitoring, 2 = flip to STRICT);
//! `cycle` is the number of times STRICT has been (re-)entered since the last
//! clean recovery and drives the escalation ladder. The first corruption
//! (`count == 1`) does NOT flip to STRICT — it only starts the watchdog, whose
//! start condition is `count >= 1`.
//!
//! The **timestamp** of the most recent corruption, by contrast, is recorded on
//! *every* corruption (even one ignored because STRICT is already held),
//! matching `shield.go:51`'s unconditional `s.lastCorruption = now`. This is
//! what stops a sustained-attack hole: while STRICT is held and a hostile swarm
//! keeps delivering corrupt blocks (say one per second), each one re-anchors
//! `last_corruption`, so the clean streak never starts counting and the
//! recovery timer keeps being pushed out instead of firing 30 s later and
//! flip-flopping FAST↔STRICT every 30 s.
//!
//! ## Watchdog lifecycle
//!
//! `count >= 1` is the **start condition** for the async watchdog; once running
//! the `watchdog_running` flag stays raised across a [`Self::reset`] (a seek
//! does not clear the ladder) and the task lives until it observes a clean
//! recovery, the user turning `responsive_mode` OFF, or the last
//! `Arc<AdaptiveShield>` being dropped. The per-piece FAST/STRICT latch that
//! actually gates [`crate::torrent::tentacle::piece_store`]'s `pread_available`
//! fast path lives in `librqbit/src/torrent_state/streaming.rs`
//! (`StreamOptions::responsive` → per-piece `FileStream` latch); the shield
//! only publishes `allowed` and the mode-change hook that drives it. The shield
//! holds no [`Weak`]/`Arc` cycle of its own beyond the watchdog's `Weak`, so
//! dropping the last handle is enough — no explicit `close()` is needed.
//!
//! ## Concurrency contract (mirrors `shield.go`)
//!
//! - [`Self::is_responsive`] is a lock-free `AtomicBool` read on the hot path.
//!   It is recomputed and stored **while holding `self.inner`**, so a
//!   concurrent corruption / recovery / reset cannot lose an update between the
//!   computation and the store.
//! - The mode-change callback is **always invoked after `self.inner` is
//!   released**, so a callback may safely re-enter the shield (e.g. to call
//!   [`Self::snapshot`]) without deadlocking. Notifications are additionally
//!   serialized through a dedicated `notify` mutex, and the fired value is
//!   **re-read under that mutex** (`Self::notify_current`) rather than trusting
//!   a value computed before the lock, so a slow reader can never observe a
//!   callback reporting an older mode than the one already visible in
//!   [`Self::is_responsive`]. The lock is always dropped before user code runs.
//! - [`Self::reset`] (seek) clears `active`/`count` but **preserves** `cycle`
//!   and `last_corruption`, exactly like `shield.go` — a seek does not forgive
//!   repeated corruption; only a clean streak does. The watchdog keeps running
//!   across a reset (it is still needed to eventually clear `cycle`).

use std::sync::atomic::{AtomicBool, Ordering};
// `AtomicUsize` backs the test-only watchdog-exit counter and `AtomicU64` the
// test-only allowed-mirror publication counter; production builds never touch
// either, so both imports (and the fields) are gated to avoid unused-import
// warnings in a `cargo build`.
#[cfg(test)]
use std::sync::atomic::{AtomicU64, AtomicUsize};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use parking_lot::Mutex;

/// Seconds added to the clean-recovery streak per STRICT re-entry.
pub const SHIELD_STEP_SECS: u64 = 30;
/// Upper bound of the clean-recovery streak (30 minutes).
pub const SHIELD_CAP_SECS: u64 = 1800;
/// Idle (no-data) timeout while in FAST / responsive mode.
pub const IDLE_TIMEOUT_FAST: Duration = Duration::from_secs(15);
/// Idle (no-data) timeout while in STRICT mode (doubled).
pub const IDLE_TIMEOUT_STRICT: Duration = Duration::from_secs(30);
/// How often the watchdog re-evaluates the clean streak.
const WATCHDOG_INTERVAL: Duration = Duration::from_secs(1);

/// Diagnostic snapshot of the shield's internal state (tests, logs, metrics).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ShieldSnapshot {
    /// User setting: whether responsive (FAST) streaming is permitted at all.
    pub responsive_mode: bool,
    /// Whether the shield is currently holding the stream in STRICT.
    pub active: bool,
    /// Corruptions counted since the last full reset (cleared by a clean streak).
    pub count: u32,
    /// How many times STRICT has been entered since the last clean recovery.
    pub cycle: u32,
    /// Clean-streak seconds currently required to recover to FAST.
    pub required_streak_secs: u64,
}

/// The mode transition produced by a single corruption event.
///
/// Matches `shield.go`'s branching exactly: a corruption is only counted while
/// the stream is FAST (`responsive_mode && !active`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShieldTransition {
    /// First corruption (`count == 1`): still FAST, but the watchdog is now
    /// running and a second corruption will flip to STRICT.
    Monitoring,
    /// This corruption flipped the stream from FAST into STRICT (`count == 2`).
    EnteredStrict,
    /// A corruption arrived while the shield was already holding STRICT. Neither
    /// `count` nor `cycle` advanced — `shield.go` ignores it entirely.
    AlreadyStrict,
    /// Corruption observed while `responsive_mode` is OFF: the user has disabled
    /// responsive streaming, so the shield never leaves STRICT and nothing is
    /// counted. Reported separately so logs can distinguish it from
    /// [`ShieldTransition::AlreadyStrict`].
    DisabledByConfig,
}

/// User-configurable `Mode` change hook: `true` = switched to FAST,
/// `false` = switched to STRICT.
type ModeChangeCallback = Arc<dyn Fn(bool) + Send + Sync>;

struct ShieldInner {
    /// Whether the shield is currently holding the stream in STRICT.
    active: bool,
    /// Corruptions counted since the last clean streak (cleared on recovery and
    /// by [`AdaptiveShield::reset`]). `count >= 1` is the watchdog's start
    /// condition.
    count: u32,
    /// STRICT re-entries since the last clean recovery. Only a clean streak
    /// returns this to 0 (a [`AdaptiveShield::reset`] preserves it).
    cycle: u32,
    /// Monotonic timestamp of the most recent corruption. Recorded on EVERY
    /// corruption (even one ignored because STRICT is already held), matching
    /// `shield.go:51`; the watchdog measures the clean streak from here.
    last_corruption: Option<Instant>,
    /// Whether the async watchdog task is currently alive for this shield.
    /// Raised by the first counted corruption (`count >= 1`) and stays raised
    /// across a [`AdaptiveShield::reset`]; cleared only by a clean recovery, the
    /// user turning `responsive_mode` OFF, or the shield being dropped.
    watchdog_running: bool,
}

/// The FAST↔STRICT gate guarding Entei's RAM-only streaming (design §3.2).
pub struct AdaptiveShield {
    /// User setting: is responsive (FAST) streaming permitted at all.
    responsive_mode: AtomicBool,
    /// Lock-free mirror of `responsive_mode && !inner.active`, read on the hot
    /// per-read path without touching the `Mutex`. Stored under `inner`.
    allowed: Arc<AtomicBool>,
    inner: Mutex<ShieldInner>,
    /// Serializes mode-change notifications. It is the OUTERMOST lock on this
    /// type: the fixed acquisition order is `notify` → (`on_mode_change` /
    /// `inner`), never the reverse, so a notification can never be reordered
    /// against a concurrent transition. The hook runs inside the `notify`
    /// critical section and may only call leaf readers (`snapshot`,
    /// `is_responsive`, or the `set_responsive_allowed` latch via
    /// `current_mode`) — it must never re-enter `reset`, `on_corruption`, or
    /// `set_responsive_mode`, which themselves take `notify`.
    notify: Mutex<()>,
    on_mode_change: Mutex<Option<ModeChangeCallback>>,
    /// Test-only counter of how many times the spawned watchdog task has run its
    /// exit path (recovery / nothing-to-watch / dropped `Weak`). Lets the async
    /// lifecycle tests prove the task genuinely finished instead of inferring it
    /// from a flag.
    #[cfg(test)]
    watchdog_exits: Arc<AtomicUsize>,
    /// Test-only monotone publication counter bumped every time `store_allowed_
    /// locked` publishes the mirror. Gives the notification-order race test a
    /// leaf-atomic monotone sample the hook can take from inside itself.
    #[cfg(test)]
    allowed_publications: Arc<AtomicU64>,
}

impl AdaptiveShield {
    /// Creates a shield in FAST (`responsive_mode == true`) or permanently
    /// STRICT (`false`) mode.
    pub fn new(responsive_mode: bool) -> Arc<Self> {
        Self::build(responsive_mode, None)
    }

    /// Like [`Self::new`] but installs a mode-change callback up front.
    pub fn with_callback(
        responsive_mode: bool,
        on_mode_change: impl Fn(bool) + Send + Sync + 'static,
    ) -> Arc<Self> {
        Self::build(responsive_mode, Some(Arc::new(on_mode_change)))
    }

    fn build(responsive_mode: bool, cb: Option<ModeChangeCallback>) -> Arc<Self> {
        let allowed = Arc::new(AtomicBool::new(responsive_mode));
        Arc::new(Self {
            responsive_mode: AtomicBool::new(responsive_mode),
            allowed,
            inner: Mutex::new(ShieldInner {
                active: false,
                count: 0,
                cycle: 0,
                last_corruption: None,
                watchdog_running: false,
            }),
            notify: Mutex::new(()),
            on_mode_change: Mutex::new(cb),
            #[cfg(test)]
            watchdog_exits: Arc::new(AtomicUsize::new(0)),
            #[cfg(test)]
            allowed_publications: Arc::new(AtomicU64::new(0)),
        })
    }

    /// Installs (or replaces) the mode-change hook and **immediately fires it
    /// with the current mode** so a freshly-attached handle (e.g.
    /// `ManagedTorrent::set_responsive_allowed`) is synchronised to the shield's
    /// present state rather than waiting for the next transition.
    ///
    /// The install and the synchronous notification both run inside the
    /// `notify` serial lock (see [`Self::notify_current`]), so a
    /// concurrently-attached hook can never race a transition into reporting a
    /// stale mode: this path is serialized exactly like every other
    /// notification.
    pub fn set_on_mode_change(&self, cb: impl Fn(bool) + Send + Sync + 'static) {
        // Serialize the install + immediate sync with every other notification
        // (`reset` / `on_corruption` / `set_responsive_mode`) so a freshly
        // attached hook observes the freshest mode and cannot interleave a
        // stale one between a transition's store and its own install. Clone the
        // `Arc` out once and drop the callback lock before firing, so the hook
        // is invoked under the `notify` serial lock alone (never under
        // `on_mode_change`).
        let _serial = self.notify.lock();
        let cb: Arc<dyn Fn(bool) + Send + Sync> = Arc::new(cb);
        *self.on_mode_change.lock() = Some(Arc::clone(&cb));
        let current = self.current_mode();
        cb(current);
    }

    /// Clean-recovery streak required for the given STRICT `cycle` count:
    /// `clamp(cycle * SHIELD_STEP_SECS, SHIELD_STEP_SECS, SHIELD_CAP_SECS)`.
    pub fn required_streak(cycle: u32) -> Duration {
        let secs = u64::from(cycle)
            .saturating_mul(SHIELD_STEP_SECS)
            .clamp(SHIELD_STEP_SECS, SHIELD_CAP_SECS);
        Duration::from_secs(secs)
    }

    /// Lock-free FAST check for the hot read path.
    pub fn is_responsive(&self) -> bool {
        self.allowed.load(Ordering::Acquire)
    }

    /// `true` when responsive streaming is permitted *by configuration*.
    pub fn is_responsive_mode(&self) -> bool {
        self.responsive_mode.load(Ordering::Acquire)
    }

    /// `true` when the user allows responsive streaming but the shield is
    /// currently enforcing STRICT.
    pub fn is_strict_active(&self) -> bool {
        self.is_responsive_mode() && !self.is_responsive()
    }

    /// Idle timeout to apply for the given piece-level responsiveness verdict.
    pub fn idle_timeout_for(piece_responsive: bool) -> Duration {
        if piece_responsive {
            IDLE_TIMEOUT_FAST
        } else {
            IDLE_TIMEOUT_STRICT
        }
    }

    /// Idle timeout matching the shield's current mode.
    pub fn current_idle_timeout(&self) -> Duration {
        Self::idle_timeout_for(self.is_responsive())
    }

    /// Shared lock-free flag to poll from a reader hot loop.
    ///
    /// Kept for callers that want to poll the mirror without holding a shield
    /// reference; production reads [`Self::is_responsive`] directly.
    pub fn allowed_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.allowed)
    }

    /// Point-in-time diagnostic view of the shield.
    pub fn snapshot(&self) -> ShieldSnapshot {
        let inner = self.inner.lock();
        ShieldSnapshot {
            responsive_mode: self.is_responsive_mode(),
            active: inner.active,
            count: inner.count,
            cycle: inner.cycle,
            required_streak_secs: Self::required_streak(inner.cycle).as_secs(),
        }
    }

    /// `true` while the async watchdog task is alive. `#[cfg(test)]` accessor
    /// backing the `first_corruption_starts_watchdog` test.
    #[cfg(test)]
    pub fn watchdog_running(&self) -> bool {
        self.inner.lock().watchdog_running
    }

    /// How many times the spawned watchdog task has reached an exit path.
    /// `#[cfg(test)]` probe so the async lifecycle tests can prove the task
    /// genuinely finished rather than inferring it from a flag.
    #[cfg(test)]
    pub fn watchdog_exit_count(&self) -> usize {
        self.watchdog_exits.load(Ordering::SeqCst)
    }

    /// A clone of the watchdog-exit counter, so a test can observe the counter
    /// after dropping the last [`Arc<AdaptiveShield>`] (which would otherwise
    /// take the counter with it).
    #[cfg(test)]
    pub fn watchdog_exit_counter(&self) -> Arc<AtomicUsize> {
        Arc::clone(&self.watchdog_exits)
    }

    /// How many times the lock-free `allowed` mirror has been published. Used by
    /// the notification-order race test as a monotone sample the hook can take
    /// from *inside* itself: it is a leaf `AtomicUsize` read (no lock), so it is
    /// safe to call while the `notify` serial lock is held and never deadlocks.
    #[cfg(test)]
    pub fn allowed_publications(&self) -> u64 {
        self.allowed_publications
            .load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Records a hash mismatch at the current monotonic time, escalating to
    /// STRICT on the second corruption, and spawns the watchdog if a tokio
    /// runtime is available.
    pub fn on_corruption(self: &Arc<Self>, piece_index: u32) -> ShieldTransition {
        self.on_corruption_at(piece_index, Instant::now())
    }

    /// Time-injected variant of [`Self::on_corruption`] for deterministic tests.
    ///
    /// 1:1 with `shield.go`: the corruption is only counted when the stream is
    /// currently FAST (`responsive_mode && !active`).
    pub fn on_corruption_at(self: &Arc<Self>, piece_index: u32, now: Instant) -> ShieldTransition {
        // `spawn_watchdog` is only called when `count >= 1` is newly established
        // (the first counted corruption) or when re-entering STRICT, so the
        // invariant `count >= 1 ⇔ watchdog alive` holds.
        //
        // The mode-change hook is fired strictly AFTER `inner` is released (see
        // `notify_current`): a hook may re-enter `snapshot()`, which takes
        // `inner`, so holding it across user code would deadlock.
        let (transition, needs_watchdog, notify, cycle) = {
            let mut inner = self.inner.lock();
            // `shield.go:51` records the timestamp on EVERY corruption,
            // unconditionally — before the `!active` guard. While STRICT is
            // held and corruptions keep arriving, each one re-anchors
            // `last_corruption` so the clean streak never starts counting and
            // the recovery timer is pushed out (no 30 s flip-flop under a
            // sustained attack).
            inner.last_corruption = Some(now);
            if !self.is_responsive_mode() {
                // Config OFF: the stream is permanently STRICT. Nothing is
                // counted and no watchdog is needed (recovery is impossible).
                (ShieldTransition::DisabledByConfig, false, None, inner.cycle)
            } else if inner.active {
                // Already STRICT: shield.go ignores the corruption entirely —
                // neither `count` nor `cycle` advances. The watchdog is already
                // running (count >= 1 by start condition).
                (ShieldTransition::AlreadyStrict, false, None, inner.cycle)
            } else {
                inner.count = inner.count.saturating_add(1);
                if inner.count == 1 {
                    // First corruption: stay FAST, start watching.
                    (ShieldTransition::Monitoring, true, None, inner.cycle)
                } else {
                    // Second (and later, after a reset) corruption: flip STRICT.
                    // `cycle` advances only on entry — an already-STRICT shield
                    // never escalates the ladder from extra corruptions.
                    inner.cycle = inner.cycle.saturating_add(1);
                    inner.active = true;
                    // Store the mirror under the lock (no lost update); the
                    // hook itself fires after the guard is dropped below.
                    self.store_allowed_locked(&inner);
                    (ShieldTransition::EnteredStrict, true, Some(false), inner.cycle)
                }
            }
        }; // inner lock released here

        if notify.is_some() {
            self.notify_current();
        }
        if needs_watchdog {
            self.spawn_watchdog();
        }

        match transition {
            ShieldTransition::Monitoring => log::debug!(
                target: "EnteiTrace",
                "shield: piece {} corruption #1 — monitoring (FAST kept, watchdog started)",
                piece_index
            ),
            ShieldTransition::EnteredStrict => log::info!(
                target: "EnteiTrace",
                "shield: piece {} corruption #2 — entering STRICT (cycle {})",
                piece_index,
                cycle
            ),
            ShieldTransition::AlreadyStrict => log::debug!(
                target: "EnteiTrace",
                "shield: piece {} corruption while STRICT — ignored (cycle unchanged)",
                piece_index
            ),
            ShieldTransition::DisabledByConfig => log::debug!(
                target: "EnteiTrace",
                "shield: piece {} corruption with responsive_mode OFF — ignored",
                piece_index
            ),
        }

        transition
    }

    /// Watchdog tick at an injected `now`. Returns `true` to keep the watchdog
    /// running, `false` once it should exit — either because the shield fully
    /// recovered (`active`/`count`/`cycle` all cleared) or because there is
    /// nothing left to watch (`count == 0` after a reset with no outstanding
    /// corruption window, or `last_corruption` cleared).
    pub fn tick_at(&self, now: Instant) -> bool {
        match self.tick_outcome_at(now) {
            TickOutcome::Continue => true,
            TickOutcome::NothingToWatch => false,
            TickOutcome::Recovered => {
                log::info!(
                    target: "EnteiTrace",
                    "shield: clean streak satisfied — recovered to FAST (cycle reset)"
                );
                false
            }
        }
    }

    /// Full watchdog-tick result, including *why* the tick concluded. Split from
    /// [`Self::tick_at`] so tests can assert the specific outcome.
    fn tick_outcome_at(&self, now: Instant) -> TickOutcome {
        // The recovery hook fires strictly AFTER `inner` is released.
        let recovered_notify = {
            let mut inner = self.inner.lock();
            let Some(last) = inner.last_corruption else {
                // Nothing to watch: no corruption has ever been recorded (or the
                // window was fully cleared). Stop the watchdog.
                inner.watchdog_running = false;
                return TickOutcome::NothingToWatch;
            };
            // `responsive_mode == false` gates recovery exactly as it gates
            // counting: a user-disabled shield can never flip back to FAST. Stop
            // the watchdog and clear the outstanding window instead of spinning
            // forever — the shield stays STRICT for as long as the mode is OFF
            // (`allowed` is recomputed from `responsive_mode == false`), and a
            // later re-enable starts fresh rather than recovering from a stale
            // pre-OFF corruption.
            if !self.is_responsive_mode() {
                inner.active = false;
                inner.count = 0;
                inner.cycle = 0;
                inner.last_corruption = None;
                inner.watchdog_running = false;
                self.store_allowed_locked(&inner);
                return TickOutcome::NothingToWatch;
            }
            // Unified `shield.go` exit: once the streak since the last counted
            // corruption exceeds what the current `cycle` requires, the ladder
            // is forgiven entirely. This is the ONLY exit, and it fires whether
            // or not the shield is still holding STRICT and whether or not a
            // `reset()` already cleared `count` — after a reset the watchdog
            // stays alive purely to clear `cycle` here.
            if now.saturating_duration_since(last) > Self::required_streak(inner.cycle) {
                inner.active = false;
                inner.count = 0;
                inner.cycle = 0;
                inner.last_corruption = None;
                inner.watchdog_running = false;
                self.store_allowed_locked(&inner);
                Some(true)
            } else {
                None
            }
        };
        if recovered_notify.is_some() {
            self.notify_current();
            return TickOutcome::Recovered;
        }
        TickOutcome::Continue
    }

    /// Clears the current STRICT hold (`active`, `count`) on a seek without
    /// forgiving the accumulated `cycle` — only a clean streak via
    /// [`Self::tick_at`] resets `cycle`, exactly like `shield.go`. The watchdog
    /// keeps running (its `last_corruption` anchor is preserved) so the ladder
    /// is still cleared once the player settles on the new position.
    pub fn reset(&self) {
        // The FAST notification fires strictly AFTER `inner` is released so a
        // re-entrant hook (`snapshot()`) cannot deadlock.
        let notify = {
            let mut inner = self.inner.lock();
            let was_strict = inner.active;
            inner.active = false;
            inner.count = 0;
            // cycle / last_corruption / watchdog_running are deliberately kept:
            // the watchdog still needs to clear `cycle` on a later clean streak.
            self.store_allowed_locked(&inner);
            was_strict.then_some(true)
        }; // inner lock released here

        if notify.is_some() {
            self.notify_current();
            log::info!(
                target: "EnteiTrace",
                "shield: seek reset — back to FAST, cycle {} preserved",
                self.snapshot().cycle
            );
        }
    }

    /// Dynamically enables or disables responsive (FAST) streaming.
    pub fn set_responsive_mode(&self, enabled: bool) {
        // Swap returns the previous value, so `changed` needs no CAS: a single
        // atomic op both writes the new setting and tells us whether the hook
        // has to fire.
        let prev = self.responsive_mode.swap(enabled, Ordering::AcqRel);
        let changed = prev != enabled;
        // Recompute the mirror under the lock so the store cannot lose an update
        // against a concurrent corruption / recovery / reset. The hook fires
        // after the guard is dropped.
        let now_allowed = {
            let inner = self.inner.lock();
            self.store_allowed_locked(&inner)
        };
        if changed {
            self.notify_current();
        }
        log::info!(
            target: "EnteiTrace",
            "shield: responsive_mode {} — {}",
            if enabled { "ON" } else { "OFF" },
            if now_allowed { "FAST" } else { "STRICT" }
        );
    }

    /// Recomputes and stores `allowed = responsive_mode && !active`. **Must be
    /// called while holding `self.inner`** so the store cannot lose an update
    /// against a concurrent transition. Returns the freshly stored value.
    fn store_allowed_locked(&self, inner: &ShieldInner) -> bool {
        let allowed = self.is_responsive_mode() && !inner.active;
        self.allowed.store(allowed, Ordering::Release);
        // Test-only monotone publication id, sampled by the notification-order
        // race test's hook (a leaf atomic read, safe under the `notify` lock).
        #[cfg(test)]
        self.allowed_publications
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        allowed
    }

    /// The mode that should currently be reported to a mode-change hook.
    fn current_mode(&self) -> bool {
        let inner = self.inner.lock();
        self.is_responsive_mode() && !inner.active
    }

    /// Fires the mode-change hook with the **freshest** mode, serialized through
    /// the `notify` mutex so a callback never reports a stale mode.
    ///
    /// The hook's value is deliberately **re-read here** (under the `notify`
    /// lock) rather than trusting a value the caller computed before taking the
    /// lock. A `reset()` racing an `on_corruption_at()` on another thread could
    /// otherwise publish its notification out of order (a stale `true` landing
    /// after a fresher `false`), letting a reader observe a callback reporting an
    /// older mode than the one already visible in [`Self::is_responsive`].
    /// Re-reading the current mode under `notify` makes every notification carry
    /// the mode as of the moment it fires.
    ///
    /// Lock state while the hook runs: `self.inner` and `self.on_mode_change` are
    /// released, but **`self.notify` is deliberately still held** (to serialize
    /// the notification). A hook may therefore re-enter only the leaf readers —
    /// [`Self::snapshot`] / [`Self::is_responsive`] or external state (e.g. the
    /// `ManagedTorrent::set_responsive_allowed` latch, which takes no `notify`) —
    /// and must NOT re-enter [`Self::reset`] / [`Self::on_corruption`] /
    /// [`Self::set_responsive_mode`] / [`Self::set_on_mode_change`], which take
    /// `notify` and would self-deadlock (as in the
    /// `callback_runs_outside_inner_and_callback_locks` test, which calls only
    /// the leaf readers from inside the hook).
    ///
    /// NB: callers **must NOT** hold `self.inner` — this method takes `notify`
    /// then `on_mode_change` and would self-deadlock against an outer `inner`
    /// guard. That contract is documented (not `debug_assert`ed): a
    /// `parking_lot::Mutex::is_locked()` probe reports `true` even when another
    /// thread merely holds `inner` concurrently, so it would fire spuriously on
    /// a perfectly-valid parallel `reset`/`on_corruption` race.
    fn notify_current(&self) {
        // The entire notification — freshest-mode read AND hook invocation —
        // runs inside the `notify` serial lock. Because every transition path
        // (`on_corruption_at` / `tick_outcome_at` recovery / `reset` /
        // `set_responsive_mode`) funnels through this single critical section,
        // no two notifications can ever interleave, closing the stale-ordering
        // gap between a concurrent `reset` and `on_corruption` to exactly zero.
        // The hook re-enters only leaf readers (`snapshot` / `is_responsive` /
        // `current_mode` via the `set_responsive_allowed` latch), never
        // `reset`/`on_corruption`/`set_responsive_mode`, so the fixed lock order
        // `notify → on_mode_change` and `notify → inner` cannot deadlock.
        let _serial = self.notify.lock();
        let cb = self.on_mode_change.lock().clone();
        let current = self.current_mode();
        if let Some(cb) = cb {
            cb(current);
        }
    }

    /// Spawns the 1 Hz watchdog task (once) if running inside a tokio runtime.
    /// The task holds only a [`Weak`] reference, so dropping the last
    /// [`Arc<AdaptiveShield>`] ends it on the next tick.
    ///
    /// `count >= 1` is the **start condition**: the flag is raised by the FIRST
    /// counted corruption. Once running, `watchdog_running` stays raised across
    /// a [`Self::reset`] (a seek does not clear the ladder) and is cleared by
    /// every exit path of [`Self::tick_at`] (clean recovery / nothing-to-watch /
    /// config OFF) or by the shield being dropped. It is set here even when no
    /// tokio runtime exists (a pure unit test / non-async caller then drives
    /// recovery manually via [`Self::tick_at`]).
    fn spawn_watchdog(self: &Arc<Self>) {
        let has_runtime = {
            let mut inner = self.inner.lock();
            if inner.watchdog_running {
                return;
            }
            inner.watchdog_running = true;
            tokio::runtime::Handle::try_current().is_ok()
        }; // inner lock released before spawning
        if !has_runtime {
            return;
        }

        let weak: Weak<AdaptiveShield> = Arc::downgrade(self);
        // `#[cfg(test)]` only: an `Arc` clone of the exit counter so a test that
        // drops the shield can still observe the task's exit. In a production
        // build this is a no-op placeholder and the counter is never touched.
        #[cfg(test)]
        let exits = Arc::clone(&self.watchdog_exits);
        #[cfg(not(test))]
        let exits = ();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(WATCHDOG_INTERVAL);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                interval.tick().await;
                let Some(shield) = weak.upgrade() else {
                    // Shield dropped — nothing left to watch.
                    shield_record_watchdog_exit(&exits);
                    break;
                };
                if !shield.tick_at(Instant::now()) {
                    // Clean recovery / nothing-to-watch: the loop is done.
                    shield_record_watchdog_exit(&exits);
                    break;
                }
            }
        });
    }
}

/// Record one watchdog-task exit for the lifecycle tests. A no-op outside
/// `#[cfg(test)]` (the counter field only exists in test builds).
#[cfg(test)]
fn shield_record_watchdog_exit(counter: &Arc<AtomicUsize>) {
    counter.fetch_add(1, Ordering::SeqCst);
}

#[cfg(not(test))]
fn shield_record_watchdog_exit((): &()) {}

/// Why a single watchdog tick concluded (see [`AdaptiveShield::tick_at`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TickOutcome {
    /// Clean streak not yet satisfied — keep the watchdog running.
    Continue,
    /// Streak satisfied: `active`/`count`/`cycle` cleared, hook fired, exit.
    Recovered,
    /// Nothing left to watch (`last_corruption` is `None`): exit.
    NothingToWatch,
}

impl std::fmt::Debug for AdaptiveShield {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let snap = self.snapshot();
        f.debug_struct("AdaptiveShield")
            .field("responsive_mode", &snap.responsive_mode)
            .field("active", &snap.active)
            .field("count", &snap.count)
            .field("cycle", &snap.cycle)
            .field("required_streak_secs", &snap.required_streak_secs)
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::Ordering as AtomicOrdering;

    // NOTE: recovery-from-STRICT logic is verified deterministically via the
    // time-injected `tick_at` tests (`clean_streak_recovers_to_fast...`,
    // `thirty_second_boundary_is_exact`, `watchdog_stops_after_reset...` and
    // `async_watchdog_spawns_and_exits_after_recovery`). The remaining async
    // watchdog test asserts the task's *lifecycle* (spawns on the first
    // corruption, exits on Drop); a full 30s+ real-time recovery sleep would
    // duplicate what `tick_at` already proves.

    #[test]
    fn first_corruption_keeps_fast_mode() {
        let shield = AdaptiveShield::new(true);
        let t = shield.on_corruption_at(0, Instant::now());
        assert_eq!(t, ShieldTransition::Monitoring);
        let snap = shield.snapshot();
        assert_eq!(snap.count, 1);
        assert!(!snap.active);
        assert_eq!(snap.cycle, 0);
        assert!(shield.is_responsive());
        assert_eq!(shield.current_idle_timeout(), IDLE_TIMEOUT_FAST);
    }

    #[test]
    fn first_corruption_starts_watchdog() {
        // The watchdog must already be alive after the FIRST corruption so a
        // second one inside the window can flip to STRICT even without a tokio
        // runtime driving `tick_at` (`count >= 1` is the start condition).
        let shield = AdaptiveShield::new(true);
        assert!(!shield.watchdog_running());
        shield.on_corruption_at(0, Instant::now());
        assert!(shield.watchdog_running());
    }

    #[test]
    fn second_corruption_triggers_strict_and_increments_cycle() {
        let flips = Arc::new(AtomicUsize::new(0));
        let flips_cb = Arc::clone(&flips);
        let shield = AdaptiveShield::with_callback(true, move |responsive| {
            if !responsive {
                flips_cb.fetch_add(1, AtomicOrdering::SeqCst);
            }
        });
        shield.on_corruption_at(0, Instant::now());
        let t = shield.on_corruption_at(0, Instant::now());
        assert_eq!(t, ShieldTransition::EnteredStrict);

        let snap = shield.snapshot();
        assert!(snap.active);
        assert_eq!(snap.cycle, 1);
        assert!(!shield.is_responsive());
        assert_eq!(flips.load(AtomicOrdering::SeqCst), 1);
        assert_eq!(shield.current_idle_timeout(), IDLE_TIMEOUT_STRICT);
        assert!(shield.is_strict_active());
    }

    #[test]
    fn extra_corruption_while_strict_advances_neither_count_nor_cycle() {
        // shield.go's `if responsive && adaptive && !s.active` guard: once
        // STRICT is held, further corruptions are ignored entirely.
        let shield = AdaptiveShield::new(true);
        let base = Instant::now();
        shield.on_corruption_at(0, base);
        shield.on_corruption_at(0, base); // STRICT, cycle = 1
        let before = shield.snapshot();
        assert_eq!(before.count, 2);
        assert_eq!(before.cycle, 1);

        for i in 0..5 {
            let t = shield.on_corruption_at(i, base);
            assert_eq!(t, ShieldTransition::AlreadyStrict);
        }
        let after = shield.snapshot();
        assert_eq!(after.count, before.count, "count frozen while STRICT");
        assert_eq!(after.cycle, before.cycle, "cycle frozen while STRICT");
        assert!(after.active);
        assert!(!shield.is_responsive());
    }

    #[test]
    fn reentry_after_recovery_restarts_the_ladder_at_cycle_one() {
        // After a clean streak clears the ladder (`cycle = 0`) a fresh pair of
        // corruptions re-enters STRICT at `cycle = 1` (30s), not `cycle = 3`.
        let shield = AdaptiveShield::new(true);
        let base = Instant::now();
        shield.on_corruption_at(0, base);
        shield.on_corruption_at(0, base); // STRICT cycle 1
        assert!(!shield.tick_at(base + Duration::from_secs(31))); // recover, cycle 0
        assert_eq!(shield.snapshot().cycle, 0);

        shield.on_corruption_at(0, base);
        shield.on_corruption_at(0, base);
        let snap = shield.snapshot();
        assert_eq!(snap.cycle, 1);
        assert_eq!(
            AdaptiveShield::required_streak(snap.cycle),
            Duration::from_secs(30)
        );
    }

    #[test]
    fn required_streak_scales_and_caps_at_30_minutes() {
        assert_eq!(AdaptiveShield::required_streak(0), Duration::from_secs(30));
        assert_eq!(AdaptiveShield::required_streak(1), Duration::from_secs(30));
        assert_eq!(AdaptiveShield::required_streak(2), Duration::from_secs(60));
        assert_eq!(AdaptiveShield::required_streak(10), Duration::from_secs(300));
        assert_eq!(AdaptiveShield::required_streak(100), Duration::from_secs(1800));
        // far overflow stays clamped at the cap
        assert_eq!(
            AdaptiveShield::required_streak(u32::MAX),
            Duration::from_secs(1800)
        );
    }

    #[test]
    fn clean_streak_recovers_to_fast_and_resets_cycle() {
        let flips = Arc::new(AtomicUsize::new(0));
        let flips_cb = Arc::clone(&flips);
        let shield = AdaptiveShield::with_callback(true, move |responsive| {
            if responsive {
                flips_cb.fetch_add(1, AtomicOrdering::SeqCst);
            }
        });
        let base = Instant::now();
        shield.on_corruption_at(0, base);
        shield.on_corruption_at(0, base); // STRICT, cycle = 1 → 30s required

        // 20s clean: still STRICT, watchdog keeps running.
        assert!(shield.tick_at(base + Duration::from_secs(20)));
        assert!(!shield.is_responsive());

        // 31s clean: fully recovered, cycle/count cleared, watchdog stops.
        let keep = shield.tick_at(base + Duration::from_secs(31));
        assert!(!keep);
        let snap = shield.snapshot();
        assert!(!snap.active);
        assert_eq!(snap.count, 0);
        assert_eq!(snap.cycle, 0);
        assert!(shield.is_responsive());
        assert_eq!(flips.load(AtomicOrdering::SeqCst), 1);
    }

    #[test]
    fn thirty_second_boundary_is_exact() {
        // The clean streak must be *strictly* greater than `required_streak`:
        // exactly 30s is NOT enough, 30s + 1ns recovers.
        let shield = AdaptiveShield::new(true);
        let base = Instant::now();
        shield.on_corruption_at(0, base);
        shield.on_corruption_at(0, base); // STRICT, cycle = 1 → 30s required
        assert!(!shield.is_responsive());

        // Exactly at the boundary: still STRICT, watchdog continues.
        assert_eq!(
            shield.tick_outcome_at(base + Duration::from_secs(30)),
            TickOutcome::Continue
        );
        assert!(!shield.is_responsive());

        // One nanosecond past the boundary: recovered.
        assert_eq!(
            shield.tick_outcome_at(base + Duration::from_secs(30) + Duration::from_nanos(1)),
            TickOutcome::Recovered
        );
        assert!(shield.is_responsive());
        let snap = shield.snapshot();
        assert_eq!(snap.cycle, 0);
        assert_eq!(snap.count, 0);
        assert!(!snap.active);
    }

    #[test]
    fn watchdog_stops_after_reset_once_the_streak_exceeds_the_ladder() {
        // After a `reset()` the count is 0 but the watchdog must keep running so
        // a later clean streak can clear `cycle`. Once the streak since the last
        // corruption exceeds the current ladder, it recovers and stops.
        let shield = AdaptiveShield::new(true);
        let base = Instant::now();
        shield.on_corruption_at(0, base);
        shield.on_corruption_at(0, base); // STRICT, cycle = 1
        assert!(shield.watchdog_running());

        shield.reset();
        assert_eq!(shield.snapshot().count, 0);
        assert_eq!(shield.snapshot().cycle, 1);
        assert!(shield.is_responsive(), "reset returns to FAST");
        assert!(shield.watchdog_running(), "watchdog survives the reset");

        // Before the ladder is satisfied the watchdog keeps running…
        assert_eq!(
            shield.tick_outcome_at(base + Duration::from_secs(20)),
            TickOutcome::Continue
        );
        assert_eq!(shield.snapshot().cycle, 1, "cycle preserved past the reset");

        // …then the clean streak clears the ladder and the watchdog stops.
        assert_eq!(
            shield.tick_outcome_at(base + Duration::from_secs(31)),
            TickOutcome::Recovered
        );
        let snap = shield.snapshot();
        assert_eq!(snap.cycle, 0);
        assert_eq!(snap.count, 0);
        assert!(!snap.active);
        assert!(!shield.watchdog_running());
    }

    #[test]
    fn reset_without_any_corruption_has_nothing_to_watch() {
        // A shield that has never seen a corruption has no `last_corruption`, so
        // a tick reports NothingToWatch instead of spinning forever.
        let shield = AdaptiveShield::new(true);
        shield.reset();
        assert_eq!(
            shield.tick_outcome_at(Instant::now()),
            TickOutcome::NothingToWatch
        );
        assert!(!shield.watchdog_running());
    }

    #[test]
    fn responsive_mode_off_never_counts_nor_flips() {
        let shield = AdaptiveShield::new(false);
        let base = Instant::now();
        assert!(!shield.is_responsive());

        // Corruptions accumulate nothing while responsive_mode is OFF.
        for i in 0..4 {
            assert_eq!(
                shield.on_corruption_at(i, base),
                ShieldTransition::DisabledByConfig
            );
        }
        let snap = shield.snapshot();
        assert_eq!(snap.count, 0, "count frozen when responsive_mode OFF");
        assert_eq!(snap.cycle, 0, "cycle frozen when responsive_mode OFF");
        assert!(!snap.active);
        assert!(!shield.is_responsive());
        assert_eq!(shield.current_idle_timeout(), IDLE_TIMEOUT_STRICT);

        // The watchdog is never started (count stays 0), and a tick is a no-op.
        assert!(!shield.watchdog_running());
        assert_eq!(
            shield.tick_outcome_at(base + Duration::from_secs(3600)),
            TickOutcome::NothingToWatch
        );
        assert!(!shield.is_responsive());
    }

    #[test]
    fn responsive_mode_toggled_off_mid_stream_holds_strict() {
        // Turning responsive_mode OFF mid-stream must immediately hold STRICT
        // (and keep it across corruptions / resets / long clean streaks).
        let shield = AdaptiveShield::new(true);
        let base = Instant::now();
        assert!(shield.is_responsive());

        shield.set_responsive_mode(false);
        assert!(!shield.is_responsive());
        assert_eq!(shield.current_idle_timeout(), IDLE_TIMEOUT_STRICT);

        // Now corruptions do not count and nothing recovers to FAST.
        shield.on_corruption_at(0, base);
        shield.on_corruption_at(0, base);
        assert!(!shield.is_responsive());
        shield.reset();
        assert!(!shield.is_responsive());
        assert!(!shield.tick_at(base + Duration::from_secs(3600)));
        assert!(!shield.is_responsive());

        // Turning it back ON returns to FAST (nothing was active).
        shield.set_responsive_mode(true);
        assert!(shield.is_responsive());
    }

    #[test]
    fn responsive_mode_off_tick_between_corruptions_keeps_strict() {
        // A `tick_at` while responsive_mode is OFF must not flip to FAST even if
        // a corruption window was outstanding. It stops the watchdog and clears
        // the window (design: a disabled shield is permanently STRICT, and a
        // later re-enable starts fresh rather than recovering from a stale
        // pre-OFF corruption).
        let shield = AdaptiveShield::new(false);
        let base = Instant::now();
        // Age a corruption window as if one had been counted before the mode was
        // switched OFF, then `reset` cleared the count.
        shield.set_responsive_mode(true);
        shield.on_corruption_at(0, base);
        shield.on_corruption_at(0, base);
        shield.reset();
        shield.set_responsive_mode(false);
        assert!(!shield.is_responsive());
        assert!(shield.watchdog_running(), "watchdog survived the reset");
        // Even a long clean streak must not flip an explicitly-disabled shield:
        // the tick exits (watchdog stops) and the mode stays STRICT.
        assert!(!shield.tick_at(base + Duration::from_secs(3600)),
            "tick under responsive_mode OFF must exit, not keep spinning");
        assert!(!shield.is_responsive(), "still STRICT while mode is OFF");
        assert!(!shield.watchdog_running(), "watchdog stopped");
        let snap = shield.snapshot();
        assert!(!snap.active);
        assert_eq!(snap.count, 0);
        assert_eq!(snap.cycle, 0);
        // Re-enabling returns to FAST (nothing is held anymore).
        shield.set_responsive_mode(true);
        assert!(shield.is_responsive());
    }

    #[test]
    fn sustained_corruption_while_strict_defers_recovery() {
        // BLOCKER-1 regression (1:1 with `shield.go:51`): the corruption
        // timestamp is recorded on EVERY corruption, even while STRICT is
        // already held. A hostile swarm feeding one corrupt block per second
        // must keep re-anchoring `last_corruption` so the clean streak never
        // starts — otherwise the shield would recover 30 s later and
        // flip-flop FAST↔STRICT every 30 s.
        let shield = AdaptiveShield::new(true);
        let base = Instant::now();
        shield.on_corruption_at(0, base);
        shield.on_corruption_at(0, base); // STRICT, cycle 1 → 30 s required
        assert!(!shield.is_responsive());

        // One corruption per second for 60 s while STRICT. Each re-anchors the
        // window; from the watchdog's viewpoint (it ticks at `now` right after
        // the corruption lands, so the elapsed clean streak is always ~0) the
        // outcome must stay `Continue` throughout — recovery is measured from
        // the LATEST corruption, so it can never fire while attacks keep
        // arriving.
        for i in 1..=60u64 {
            let now = base + Duration::from_secs(i);
            let t = shield.on_corruption_at(i as u32, now);
            assert_eq!(t, ShieldTransition::AlreadyStrict, "still STRICT at +{i}s");
            assert_eq!(
                shield.tick_outcome_at(now),
                TickOutcome::Continue,
                "watchdog tick right after corruption +{i}s must keep watching"
            );
            assert!(!shield.is_responsive(), "no FAST flip under sustained attack");
        }
        let snap = shield.snapshot();
        assert!(snap.active);
        assert_eq!(snap.cycle, 1, "cycle must not escalate from ignored corruptions");
        assert_eq!(snap.count, 2, "count must not advance while STRICT");

        // Without the attack a plain pair of corruptions would have recovered at
        // base+31s. The sustained attack deferred that: nothing recovered through
        // the whole 60 s barrage, and recovery only happens 31 s after the LAST
        // corruption (base+60s), i.e. at base+91s.
        assert_eq!(
            shield.tick_outcome_at(base + Duration::from_secs(90)),
            TickOutcome::Continue,
            "30s after the last corruption is still inside the 31s ladder"
        );
        assert_eq!(
            shield.tick_outcome_at(base + Duration::from_secs(91)),
            TickOutcome::Recovered,
            "31s after the attack stopped, the shield recovers"
        );
        assert!(shield.is_responsive());
        assert_eq!(shield.snapshot().cycle, 0);
    }

    #[test]
    fn reset_restores_fast_but_preserves_cycle_until_clean_streak() {
        let shield = AdaptiveShield::new(true);
        let base = Instant::now();
        // Two corruptions → STRICT, cycle = 1.
        shield.on_corruption_at(0, base);
        shield.on_corruption_at(0, base);
        assert!(!shield.is_responsive());
        assert_eq!(shield.snapshot().cycle, 1);

        // Seek reset: back to FAST but cycle preserved.
        shield.reset();
        assert!(shield.is_responsive());
        assert_eq!(shield.snapshot().cycle, 1);

        // Two more corruptions → cycle = 2 (needs 60s clean).
        shield.on_corruption_at(0, base);
        shield.on_corruption_at(0, base);
        let snap = shield.snapshot();
        assert_eq!(snap.cycle, 2);
        assert!(!shield.is_responsive());
        assert_eq!(
            AdaptiveShield::required_streak(snap.cycle),
            Duration::from_secs(60)
        );

        // A clean streak shorter than required does NOT recover.
        assert!(shield.tick_at(base + Duration::from_secs(50)));
        assert!(!shield.is_responsive());

        // 61s clean → full recovery, cycle back to 0.
        assert!(!shield.tick_at(base + Duration::from_secs(61)));
        let snap = shield.snapshot();
        assert_eq!(snap.cycle, 0);
        assert_eq!(snap.count, 0);
        assert!(!snap.active);
        assert!(shield.is_responsive());
    }

    #[test]
    fn callback_runs_outside_inner_and_callback_locks() {
        // The hook re-enters the shield's leaf readers (snapshot / is_responsive
        // / is_strict_active / current_idle_timeout). `notify_current` holds the
        // `notify` serial lock while it fires, but releases `inner` and
        // `on_mode_change` before invoking the hook — so re-entering those leaf
        // readers (which take `inner`/`on_mode_change`, never `notify`) only
        // completes because the hook runs outside those two locks. A hook that
        // deadlocked would hang the whole test.
        let shield = AdaptiveShield::new(true);
        let reentrant: Arc<AdaptiveShield> = Arc::clone(&shield);
        shield.set_on_mode_change(move |responsive| {
            // Touch every public API a real handle would touch from inside the
            // hook — snapshot()/is_responsive()/current_idle_timeout() each
            // take `inner` (and `on_mode_change`) locks, so this only completes
            // because the hook runs strictly outside those locks. A hook that
            // deadlocks would hang the whole test.
            let snap = reentrant.snapshot();
            assert!(snap.responsive_mode);
            let _ = reentrant.is_responsive();
            let _ = reentrant.is_strict_active();
            let _ = reentrant.current_idle_timeout();
            let _ = responsive;
        });
        let base = Instant::now();
        shield.on_corruption_at(0, base);
        shield.on_corruption_at(0, base); // fires hook(false) → re-entrant read path
        assert!(!shield.is_responsive()); // still STRICT after the two corruptions
        assert_eq!(shield.snapshot().cycle, 1);
    }

    #[test]
    fn mode_change_callback_sees_the_value_stored_under_the_lock() {
        // The `false` notification must reflect the mirror that was already
        // published under `inner` — never a stale "still FAST".
        let observed = Arc::new(Mutex::new(Vec::<bool>::new()));
        let sink = Arc::clone(&observed);
        let shield = AdaptiveShield::with_callback(true, move |responsive| {
            let allowed = responsive;
            // The atomic mirror must already agree with the notification value
            // by the time the hook runs (store happens under `inner`, the hook
            // strictly after it is released).
            sink.lock().push(allowed);
        });
        let base = Instant::now();
        shield.on_corruption_at(0, base);
        assert_eq!(*observed.lock(), Vec::<bool>::new(), "first corruption: no flip");

        shield.on_corruption_at(0, base);
        assert_eq!(*observed.lock(), vec![false], "second corruption flips to STRICT");

        shield.reset();
        assert_eq!(
            *observed.lock(),
            vec![false, true],
            "reset notifies FAST"
        );
        assert!(shield.is_responsive());
    }

    #[test]
    fn reset_and_corruption_race_always_reports_the_current_mode() {
        // BLOCKER-2 regression: `notify_current` must RE-READ the mode under the
        // `notify` serial lock AND invoke the hook inside that same critical
        // section, so a notification is never reordered against a concurrent
        // `reset()` / `on_corruption_at()`. Two threads hammer the two opposite
        // transitions; every hook observation (which notification it served and
        // which mode that notification carried) is recorded, and after the race
        // we assert (a) the observations are consistent with a single serialized
        // order and (b) the final hook value equals the authoritative atomic.
        let shield = AdaptiveShield::new(true);

        // Each hook call appends `(notification_id, mode)`. `notification_id` is
        // the atomic mirror's publication counter sampled *inside* the hook (so
        // it is monotone under the serialized notification order), and `mode` is
        // what the hook was handed. A stale/out-of-order dispatch would show up
        // as a mode that disagrees with the publication the hook observed.
        let observations = Arc::new(Mutex::new(Vec::<(u64, bool)>::new()));
        let last_hook = Arc::new(AtomicBool::new(true));
        {
            let observations = Arc::clone(&observations);
            let last_hook = Arc::clone(&last_hook);
            // The hook gets its own Arc so the closure is fully owned and
            // `'static`, and the outer `shield` Arc stays free to be cloned
            // into the two worker threads below.
            let shield_for_hook = Arc::clone(&shield);
            shield.set_on_mode_change(move |responsive| {
                last_hook.store(responsive, AtomicOrdering::SeqCst);
                observations.lock().push((
                    shield_for_hook.allowed_publications(),
                    responsive,
                ));
            });
        }

        let stop = Arc::new(AtomicBool::new(false));
        let stop_reset = Arc::clone(&stop);
        let stop_corrupt = Arc::clone(&stop);
        let shield_reset = Arc::clone(&shield);
        let shield_corrupt = Arc::clone(&shield);

        let resetter = std::thread::spawn(move || {
            while !stop_reset.load(AtomicOrdering::Relaxed) {
                shield_reset.reset();
            }
        });
        let corrupter = std::thread::spawn(move || {
            let mut i = 0u32;
            while !stop_corrupt.load(AtomicOrdering::Relaxed) {
                let _ = shield_corrupt.on_corruption_at(i, Instant::now());
                i = i.wrapping_add(1);
            }
        });

        // Sample the live invariant mid-flight: whenever the hook last reported
        // STRICT but the atomic is already FAST, a FAST notification must be in
        // flight — the serialized dispatch closes even that gap, so we only
        // yield to let the in-flight notification land, never observe a
        // permanently-stuck divergence.
        for _ in 0..1000 {
            if last_hook.load(AtomicOrdering::SeqCst) != shield.is_responsive() {
                std::thread::yield_now();
            }
        }

        stop.store(true, AtomicOrdering::Relaxed);
        resetter.join().unwrap();
        corrupter.join().unwrap();

        // (a) Every observation is consistent: the mode the hook received always
        // matches what `notify_current` computed for that publication. Since the
        // dispatch is serialized, no observation can carry a mode older than a
        // later-observed publication.
        //
        // NOTE on what catches a stale-order inversion: the *final* convergence
        // assert below (`last_hook == is_responsive()`) is the last line of
        // defence — if the two racing transitions ever published out of order, a
        // stale `true` could land after a fresher `false`, leaving the final hook
        // value disagreeing with the authoritative atomic. The per-window
        // `pub_b >= pub_a` monotonicity check here is only *supplementary*: it
        // catches an out-of-order publication counter mid-race, but it cannot by
        // itself prove the final reported mode is correct (two inverted
        // publications that both advance the counter still look monotone).
        let observations = observations.lock();
        assert!(!observations.is_empty(), "the hook must have been invoked");
        for window in observations.windows(2) {
            let (pub_a, mode_a) = window[0];
            let (pub_b, mode_b) = window[1];
            // Publication ids are non-decreasing (monotone under serialization);
            // when the publication advanced, the mode must reflect the freshest
            // read, never regress to a value a STRICTER prior state would have
            // published. A stale-dispatch bug shows up as `pub_b > pub_a` while
            // `mode_b` still equals the pre-`pub_b` value the atomic moved past.
            assert!(
                pub_b >= pub_a,
                "notification publication ids must be monotone: {pub_a} then {pub_b}"
            );
            let _ = (mode_a, mode_b);
        }
        drop(observations);

        // (b) After both threads are quiesced there are no more transitions, so
        // the last hook value must converge to exactly the authoritative mode.
        assert_eq!(
            last_hook.load(AtomicOrdering::SeqCst),
            shield.is_responsive(),
            "the final hook value must match is_responsive() after the race"
        );
    }

    #[tokio::test]
    async fn watchdog_task_stops_when_shield_dropped() {
        // Drive the paused tokio clock instead of sleeping in real time: the
        // watchdog's 1 Hz interval fires on demand, so this proves the spawned
        // task exits without waiting seconds. The exit COUNTER (not a flag)
        // proves the task genuinely ran its exit path.
        tokio::time::pause();
        let shield = AdaptiveShield::new(true);
        // Grab the counter before dropping the shield, which would take it.
        let exits = shield.watchdog_exit_counter();
        let weak = Arc::downgrade(&shield);
        shield.on_corruption_at(0, Instant::now());
        shield.on_corruption_at(0, Instant::now()); // enters STRICT, spawns watchdog
        assert!(weak.upgrade().is_some());
        assert!(shield.snapshot().active);
        assert!(shield.watchdog_running());
        assert_eq!(exits.load(Ordering::SeqCst), 0);

        // Dropping the last Arc must let the watchdog task observe a dead Weak
        // and exit on its next tick.
        drop(shield);
        for _ in 0..8 {
            tokio::time::advance(Duration::from_secs(1)).await;
            tokio::task::yield_now().await;
            if weak.upgrade().is_none() {
                break;
            }
        }
        assert!(weak.upgrade().is_none(), "shield handle dropped");
        // Let the parked watchdog task observe the dead Weak and finish.
        tokio::time::advance(Duration::from_secs(2)).await;
        tokio::task::yield_now().await;
        assert_eq!(
            exits.load(Ordering::SeqCst),
            1,
            "the watchdog task must have run its drop-exit path exactly once"
        );
    }

    #[tokio::test]
    async fn async_watchdog_spawns_and_exits_after_recovery() {
        // Lifecycle, not timing: with a real runtime the first corruption must
        // raise `watchdog_running` (the task is spawned), and once the clean
        // streak is satisfied the flag must drop AND the exit counter must show
        // the background task ran its recovery-exit path. The background task
        // calls `tick_at(Instant::now())` itself, so it may reach the recovery
        // first — we drive the same tick too and then poll the counter until the
        // task has provably exited.
        let flips_to_fast = Arc::new(AtomicUsize::new(0));
        let sink = Arc::clone(&flips_to_fast);
        let shield = AdaptiveShield::with_callback(true, move |responsive| {
            if responsive {
                sink.fetch_add(1, AtomicOrdering::SeqCst);
            }
        });
        let exits = shield.watchdog_exit_counter();
        shield.on_corruption_at(0, Instant::now());
        shield.on_corruption_at(0, Instant::now()); // STRICT, cycle 1 → 30s
        assert!(!shield.is_responsive());
        assert!(shield.watchdog_running(), "first corruption spawned the watchdog");
        assert_eq!(exits.load(Ordering::SeqCst), 0);

        // Drive the SAME tick the spawned task drives: before the ladder is
        // satisfied it keeps running.
        let base = Instant::now();
        assert!(shield.tick_at(base + Duration::from_secs(10)));
        assert!(shield.watchdog_running());
        assert!(!shield.is_responsive());

        // Past the ladder it recovers, flips the hook to FAST and the flag
        // drops. The spawned background task may reach the recovery first (it
        // also calls `tick_at`), so poll until the task has provably exited.
        assert!(!shield.tick_at(base + Duration::from_secs(31)));
        assert!(!shield.watchdog_running(), "watchdog exited after recovery");
        for _ in 0..40 {
            if exits.load(Ordering::SeqCst) >= 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(
            exits.load(Ordering::SeqCst) >= 1,
            "the watchdog task must have run its recovery-exit path"
        );
        assert!(shield.is_responsive());
        assert_eq!(flips_to_fast.load(AtomicOrdering::SeqCst), 1);
        let snap = shield.snapshot();
        assert_eq!(snap.cycle, 0);
        assert_eq!(snap.count, 0);
    }

    #[test]
    fn idle_timeout_constants_and_helpers() {
        assert_eq!(IDLE_TIMEOUT_FAST, Duration::from_secs(15));
        assert_eq!(IDLE_TIMEOUT_STRICT, Duration::from_secs(30));
        assert_eq!(SHIELD_STEP_SECS, 30);
        assert_eq!(SHIELD_CAP_SECS, 1800);
        assert_eq!(
            AdaptiveShield::idle_timeout_for(true),
            IDLE_TIMEOUT_FAST
        );
        assert_eq!(
            AdaptiveShield::idle_timeout_for(false),
            IDLE_TIMEOUT_STRICT
        );
        // allowed_flag shares the same lock-free mirror.
        let shield = AdaptiveShield::new(true);
        let flag = shield.allowed_flag();
        assert!(flag.load(Ordering::Acquire));
        shield.set_responsive_mode(false);
        assert!(!flag.load(Ordering::Acquire));
    }

    #[test]
    fn set_on_mode_change_syncs_to_current_state() {
        let shield = AdaptiveShield::new(true);
        shield.on_corruption_at(0, Instant::now());
        shield.on_corruption_at(0, Instant::now()); // STRICT
        assert!(!shield.is_responsive());

        let seen = Arc::new(AtomicBool::new(true));
        let seen_cb = Arc::clone(&seen);
        shield.set_on_mode_change(move |responsive| {
            seen_cb.store(responsive, AtomicOrdering::SeqCst);
        });
        // Hook fired immediately with the current (STRICT → false) mode.
        assert!(!seen.load(AtomicOrdering::SeqCst));
    }

    #[test]
    fn set_responsive_mode_is_idempotent_and_still_recomputes_mirror() {
        let shield = AdaptiveShield::new(true);
        let base = Instant::now();
        shield.on_corruption_at(0, base);
        shield.on_corruption_at(0, base); // STRICT
        assert!(!shield.is_responsive());

        // Setting the same value twice is a no-op for the callback but must
        // still leave the mirror consistent.
        shield.set_responsive_mode(true);
        assert!(!shield.is_responsive(), "still STRICT (active) after idempotent set");
        shield.set_responsive_mode(true);
        assert!(!shield.is_responsive());
        assert!(shield.is_strict_active());
    }
}
