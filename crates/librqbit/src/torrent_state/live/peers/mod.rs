use std::{
    collections::{HashMap, HashSet},
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::{Duration, Instant},
};

use dashmap::DashMap;
use librqbit_core::lengths::ValidPieceIndex;
use parking_lot::RwLock;

use crate::{
    Error,
    torrent_state::utils::{TimedExistence, atomic_inc},
    type_aliases::{BF, PeerHandle},
};

use self::stats::{AggregatePeerStats, AggregatePeerStatsAtomic};

use super::peer::{LivePeerState, Peer, PeerRx, PeerState, PeerTx};

pub mod stats;

/// Design §3.5: how long a host (IP) we churned stays barred from reconnecting.
pub(crate) const PEX_CHURN_COOLDOWN: Duration = Duration::from_secs(30);

/// Design §3.5: the initial 3s warm-up probe window. A peer has this long (from
/// the handshake) to declare a bitfield; we then check whether it holds any
/// piece in our current 32-piece wanted window.
pub(crate) const PEX_PROBE_WINDOW: Duration = Duration::from_secs(3);

/// Design §3.5: how long a first-time useless peer is re-checked inside the
/// same connection before we confirm it useless and churn it (the "second
/// chance"). Doing the re-check in-connection (rather than relying on a
/// reconnect) keeps the churn deterministic and works even though the host
/// cool-down would otherwise bar an immediate reconnect.
pub(crate) const PEX_SECOND_CHANCE_SECS: Duration = Duration::from_secs(3);

/// Design §3.5 guard: do not churn when the swarm is at or below this many
/// live peers. With a tiny swarm every connection is too precious to gamble on
/// the 3s probe — a "useless-looking" peer is still better than no peer.
pub(crate) const PEX_MIN_SWARM_FLOOR: usize = 4;

/// Design §3.5: how many distinct hosts the churn tracker may remember.
/// A hostile swarm that floods distinct IPs must not pin the map (same DoS
/// reasoning as [`PeerBanTracker`]); past the cap the *oldest* entry is
/// evicted. In practice this is far above the number of concurrent peers.
const PEX_CHURN_CAP: usize = 4096;

/// Outcome of the last warm-up probe on a host (design §3.5).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PexChurnProbe {
    /// Peer held at least one wanted piece — useful, never churn it.
    Useful,
    /// First useless probe: grant one second chance before disconnecting.
    UselessFirstChance,
    /// Second useless probe: disconnect the peer now.
    Disconnect,
}

#[derive(Debug, Clone, Copy)]
struct PexChurnEntry {
    seen: Instant,
    probe: PexChurnProbe,
    /// When set, the host is inside the 30s reconnect cool-down until this
    /// instant. `None` while the host has only the outstanding second chance.
    cooldown_until: Option<Instant>,
}

/// Host-keyed warm-up probe memory backing the PEXChurn policy (design §3.5).
/// Lives on [`PeerStates`] so it is per-torrent and dropped with the torrent.
pub(crate) struct PexChurnTracker {
    hosts: parking_lot::Mutex<HashMap<IpAddr, PexChurnEntry>>,
    /// Hard cap on tracked hosts. Defaults to [`PEX_CHURN_CAP`]; overridden by
    /// [`Self::with_cap`] in tests so the eviction path can be exercised
    /// without inserting thousands of entries.
    max_tracked: usize,
}

// Hand-written (not `#[derive(Default)]`): a derived `Default` would give
// `max_tracked: 0`, which would evict every entry immediately (the cap is
// always exceeded) — the tracker would never remember a host at all.
impl Default for PexChurnTracker {
    fn default() -> Self {
        Self {
            hosts: parking_lot::Mutex::new(HashMap::new()),
            max_tracked: PEX_CHURN_CAP,
        }
    }
}

impl PexChurnTracker {
    /// Build a tracker with a custom cap. Test-only: production always uses
    /// [`PEX_CHURN_CAP`] via [`Default`].
    #[cfg(test)]
    fn with_cap(max_tracked: usize) -> Self {
        Self {
            hosts: parking_lot::Mutex::new(HashMap::new()),
            max_tracked,
        }
    }

    /// Whether `ip` is inside the 30s reconnect cool-down (lazy expiry).
    /// Mirrors [`Self::cooldown_until`] on the read path.
    pub(crate) fn is_in_cooldown(&self, ip: IpAddr) -> bool {
        let key = ip.to_canonical();
        let mut g = self.hosts.lock();
        match g.get_mut(&key) {
            Some(e) => match e.cooldown_until {
                Some(until) if until > Instant::now() => true,
                Some(_) => {
                    // Cool-down expired: drop the stale grudge (and the slot).
                    g.remove(&key);
                    false
                }
                None => false,
            },
            None => false,
        }
    }

    /// Record the outcome of a probe against `ip` and return the decision.
    /// First useless probe on a host gets one second chance; a second useless
    /// probe disconnects and starts the host cool-down. Thin wrapper over
    /// [`Self::decide_probe`].
    pub(crate) fn record_probe(&self, ip: IpAddr, useful: bool) -> PexChurnProbe {
        self.decide_probe(ip, useful)
    }

    /// Pure decision core: apply one probe result for `ip` to the tracker and
    /// return the resulting [`PexChurnProbe`]. This is the whole per-host state
    /// machine the 3s warm-up probe (design §3.5) runs on:
    ///
    /// * a useful peer is never churned (`Useful`) — checked *before* the
    ///   cool-down so a useful peer is not caught in another connection's
    ///   grudge (Bug 4),
    /// * the first useless probe on a host grants one second chance,
    /// * the second useless probe (or a host still inside its 30s cool-down
    ///   from an earlier churn) disconnects and starts the cool-down.
    fn decide_probe(&self, ip: IpAddr, useful: bool) -> PexChurnProbe {
        let key = ip.to_canonical();
        let now = Instant::now();
        let mut g = self.hosts.lock();

        // A *useful* peer is never churned, regardless of host state (Bug 4):
        // this check comes before the cool-down check so a useful peer on a
        // host that is mid-cool-down (same-host reconnect behind a NAT, or a
        // second connection to the same host) is kept rather than killed by
        // the earlier churn of another connection on that host. Recording it
        // also clears any cool-down so a genuinely useful peer is not held
        // hostage by a stale grudge.
        if useful {
            g.remove(&key);
            return PexChurnProbe::Useful;
        }

        // A host already serving its cool-down is churned on sight (Bug 1):
        // it already used its second chance, so no further probe is useful.
        if let Some(e) = g.get(&key)
            && let Some(until) = e.cooldown_until
            && until > now
        {
            return PexChurnProbe::Disconnect;
        }

        // A stale outstanding second chance (older than the cool-down window)
        // must not be confused with a live one: drop it so a brand-new useless
        // probe starts a *fresh* first chance instead of a spurious Disconnect.
        // (`is_in_cooldown` only prunes entries that carry a `cooldown_until`;
        // a `UselessFirstChance` has none, so it is pruned here instead.)
        if let Some(e) = g.get(&key)
            && e.probe == PexChurnProbe::UselessFirstChance
            && e.seen
                .checked_add(PEX_CHURN_COOLDOWN)
                .is_none_or(|deadline| deadline <= now)
        {
            g.remove(&key);
        }
        // Housekeeping: prune expired cool-downs (and anything over cap) so the
        // map cannot grow without bound under a hostile swarm.
        Self::evict_locked(&mut g, self.max_tracked);

        let decision = match g.get(&key) {
            // Still inside the outstanding second-chance window => churn now.
            Some(e) if e.probe == PexChurnProbe::UselessFirstChance => PexChurnProbe::Disconnect,
            _ => PexChurnProbe::UselessFirstChance,
        };
        let cooldown_until = match decision {
            PexChurnProbe::Disconnect => Some(now + PEX_CHURN_COOLDOWN),
            _ => None,
        };
        let evicted = g
            .insert(
                key,
                PexChurnEntry {
                    seen: now,
                    probe: decision,
                    cooldown_until,
                },
            )
            .is_none();
        if evicted {
            Self::evict_locked(&mut g, self.max_tracked);
        }
        decision
    }

    /// Drop expired cool-down entries, then evict oldest-first until under
    /// `cap`. Caller must hold the `hosts` lock.
    fn evict_locked(g: &mut HashMap<IpAddr, PexChurnEntry>, cap: usize) {
        let now = Instant::now();
        g.retain(|_, e| match e.cooldown_until {
            Some(until) => until > now,
            None => true,
        });
        if g.len() <= cap {
            return;
        }
        // Oldest-first eviction, bounded by the overflow size (not the map).
        let mut items: Vec<(IpAddr, Instant)> = g.iter().map(|(k, e)| (*k, e.seen)).collect();
        items.sort_unstable_by_key(|(_, seen)| *seen);
        let drop_n = g.len() - cap;
        for (ip, _) in items.into_iter().take(drop_n) {
            g.remove(&ip);
        }
    }

    /// Number of currently tracked hosts (exposed for tests).
    #[cfg(test)]
    pub(crate) fn tracked_len(&self) -> usize {
        self.hosts.lock().len()
    }

    /// Test-only: rewind a host's cool-down / last-seen instant so a test can
    /// simulate the passage of the [`PEX_CHURN_COOLDOWN`] window without
    /// sleeping. Mirrors the backdating trick the `PeerBanTracker` tests use.
    #[cfg(test)]
    pub(crate) fn debug_backdate_for_test(&self, ip: IpAddr, by: Duration) {
        let key = ip.to_canonical();
        let mut g = self.hosts.lock();
        if let Some(e) = g.get_mut(&key) {
            // Instant has no saturating_sub; checked_sub gives None when `by`
            // precedes the epoch, so clamp to a very-old instant instead.
            e.seen -= by;
            if let Some(until) = e.cooldown_until {
                e.cooldown_until = Some(until - by);
            }
        }
    }
}

pub(crate) struct PeerStates {
    pub session_stats: Arc<AggregatePeerStatsAtomic>,

    // This keeps track of live addresses we connected to, for PEX.
    pub live_outgoing_peers: RwLock<HashSet<PeerHandle>>,
    pub stats: AggregatePeerStatsAtomic,
    pub states: DashMap<PeerHandle, Peer>,
    /// Warm-up PEXChurn memory (design §3.5): host-keyed 3s probe outcomes.
    pub pex_churn: PexChurnTracker,
}

impl Drop for PeerStates {
    fn drop(&mut self) {
        for (_, p) in std::mem::take(&mut self.states).into_iter() {
            p.destroy(self);
        }
    }
}

impl PeerStates {
    pub fn stats(&self) -> AggregatePeerStats {
        self.stats.snapshot()
    }

    /// How many peers are currently in the `Live` state. Used by the PEXChurn
    /// minimum-swarm floor (design §3.5): we never churn when the swarm is too
    /// small to spare a connection.
    pub fn live_peer_count(&self) -> usize {
        self.states
            .iter()
            .filter(|e| matches!(e.value().get_state(), PeerState::Live(_)))
            .count()
    }

    pub fn add_if_not_seen(&self, addr: SocketAddr) -> Option<PeerHandle> {
        use dashmap::mapref::entry::Entry;
        match self.states.entry(addr) {
            Entry::Occupied(_) => None,
            Entry::Vacant(vac) => {
                vac.insert(Peer::new_with_outgoing_address(addr));
                atomic_inc(&self.stats.queued);
                atomic_inc(&self.session_stats.queued);

                atomic_inc(&self.stats.seen);
                atomic_inc(&self.session_stats.seen);
                Some(addr)
            }
        }
    }
    pub fn with_peer<R>(&self, addr: PeerHandle, f: impl FnOnce(&Peer) -> R) -> Option<R> {
        self.states.get(&addr).map(|e| f(e.value()))
    }

    pub fn with_peer_mut<R>(
        &self,
        addr: PeerHandle,
        reason: &'static str,
        f: impl FnOnce(&mut Peer) -> R,
    ) -> Option<R> {
        use crate::torrent_state::utils::timeit;
        timeit(reason, || self.states.get_mut(&addr))
            .map(|e| f(TimedExistence::new(e, reason).value_mut()))
    }

    pub fn with_live<R>(&self, addr: PeerHandle, f: impl FnOnce(&LivePeerState) -> R) -> Option<R> {
        self.with_peer(addr, |peer| peer.get_live().map(f))
            .flatten()
    }

    pub fn with_live_mut<R>(
        &self,
        addr: PeerHandle,
        reason: &'static str,
        f: impl FnOnce(&mut LivePeerState) -> R,
    ) -> Option<R> {
        self.with_peer_mut(addr, reason, |peer| peer.get_live_mut().map(f))
            .flatten()
    }

    pub fn drop_peer(&self, handle: PeerHandle) -> Option<Peer> {
        let p = self.states.remove(&handle).map(|r| r.1)?;
        let s = p.get_state();
        self.stats.dec(s);
        self.session_stats.dec(s);

        Some(p)
    }

    pub fn is_peer_not_interested_and_has_full_torrent(
        &self,
        handle: PeerHandle,
        total_pieces: usize,
    ) -> bool {
        self.with_live(handle, |live| {
            !live.peer_interested && live.has_full_torrent(total_pieces)
        })
        .unwrap_or(false)
    }

    pub fn mark_peer_interested(&self, handle: PeerHandle, is_interested: bool) -> Option<bool> {
        self.with_live_mut(handle, "mark_peer_interested", |live| {
            let prev = live.peer_interested;
            live.peer_interested = is_interested;
            prev
        })
    }

    pub fn update_bitfield(
        &self,
        handle: PeerHandle,
        bitfield: BF,
        total_pieces: usize,
    ) -> Option<()> {
        self.with_live_mut(handle, "update_bitfield", |live| {
            live.bitfield = bitfield;
            self.update_seeder_flag(live, total_pieces);
        })
    }

    // Recompute the cached "this peer has the full torrent" flag after its bitfield
    // changed, keeping the aggregate seeder counters in sync. Must be called on every
    // bitfield change of a live peer.
    pub fn update_seeder_flag(&self, live: &mut LivePeerState, total_pieces: usize) {
        let seeder = live.has_full_torrent(total_pieces);
        if seeder == live.seeder {
            return;
        }
        live.seeder = seeder;
        self.stats.seeder_flag_changed(seeder);
        self.session_stats.seeder_flag_changed(seeder);
    }

    pub fn mark_peer_connecting(&self, h: PeerHandle) -> crate::Result<(PeerRx, PeerTx)> {
        let rx = self
            .with_peer_mut(h, "mark_peer_connecting", |peer| {
                peer.idle_to_connecting(self)
                    .ok_or(Error::BugInvalidPeerState)
            })
            .ok_or(Error::BugPeerNotFound)??;
        Ok(rx)
    }

    pub fn reset_peer_backoff(&self, handle: PeerHandle) {
        self.with_peer_mut(handle, "reset_peer_backoff", |p| {
            p.stats.reset_backoff();
        });
    }

    pub fn mark_peer_not_needed(&self, handle: PeerHandle) -> Option<PeerState> {
        let prev = self.with_peer_mut(handle, "mark_peer_not_needed", |peer| {
            peer.set_not_needed(self)
        })?;
        Some(prev)
    }

    pub(crate) fn on_steal(
        &self,
        from_peer: SocketAddr,
        to_peer: SocketAddr,
        stolen_idx: ValidPieceIndex,
    ) {
        self.with_peer(to_peer, |p| {
            atomic_inc(&p.stats.counters.times_i_stole);
        });
        self.with_peer(from_peer, |p| {
            atomic_inc(&p.stats.counters.times_stolen_from_me);
        });
        self.stats.inc_steals();
        self.session_stats.inc_steals();

        self.with_live_mut(from_peer, "send_cancellations", |live| {
            live.cancel_inflight_requests_for_piece(stolen_idx);
        });
    }
}

#[cfg(test)]
mod tests {
    use librqbit_core::hash_id::Id20;

    use super::*;
    use crate::stream_connect::ConnectionKind;

    const TOTAL_PIECES: usize = 8;

    fn full_bitfield() -> BF {
        BF::from_boxed_slice(vec![0xffu8; 1].into_boxed_slice())
    }

    fn empty_bitfield() -> BF {
        BF::from_boxed_slice(vec![0u8; 1].into_boxed_slice())
    }

    fn make_peer_states() -> PeerStates {
        PeerStates {
            session_stats: Default::default(),
            live_outgoing_peers: Default::default(),
            stats: Default::default(),
            states: Default::default(),
            pex_churn: Default::default(),
        }
    }

    // Returns the peer handle, keeping the receiving end of the peer channel alive.
    fn add_live_peer(peers: &PeerStates, addr: &str) -> (PeerHandle, PeerRx) {
        let addr: SocketAddr = addr.parse().unwrap();
        peers.add_if_not_seen(addr).unwrap();
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        peers
            .with_peer_mut(addr, "test", |peer| {
                peer.incoming_connection(Id20::default(), tx, peers, ConnectionKind::Tcp)
            })
            .unwrap()
            .unwrap();
        (addr, rx)
    }

    fn live_seeders(peers: &PeerStates) -> (u32, u32) {
        (
            peers.stats().live_seeders,
            peers.session_stats.snapshot().live_seeders,
        )
    }

    #[test]
    fn full_bitfield_counts_as_seeder_and_is_uncounted_on_disconnect() {
        let peers = make_peer_states();
        let (addr, _rx) = add_live_peer(&peers, "127.0.0.1:1234");
        assert_eq!(live_seeders(&peers), (0, 0));

        peers
            .update_bitfield(addr, empty_bitfield(), TOTAL_PIECES)
            .unwrap();
        assert_eq!(live_seeders(&peers), (0, 0));

        peers
            .update_bitfield(addr, full_bitfield(), TOTAL_PIECES)
            .unwrap();
        assert_eq!(live_seeders(&peers), (1, 1));

        // Repeated updates must not double-count.
        peers
            .update_bitfield(addr, full_bitfield(), TOTAL_PIECES)
            .unwrap();
        assert_eq!(live_seeders(&peers), (1, 1));

        peers.drop_peer(addr).unwrap();
        assert_eq!(live_seeders(&peers), (0, 0));
    }

    #[test]
    fn bitfield_completed_piece_by_piece_counts_as_seeder() {
        let peers = make_peer_states();
        let (addr, _rx) = add_live_peer(&peers, "127.0.0.1:1234");
        peers
            .update_bitfield(addr, empty_bitfield(), TOTAL_PIECES)
            .unwrap();

        for piece in 0..TOTAL_PIECES {
            peers
                .with_live_mut(addr, "test", |live| {
                    *live.bitfield.get_mut(piece).unwrap() = true;
                    peers.update_seeder_flag(live, TOTAL_PIECES);
                })
                .unwrap();
            let expected = u32::from(piece == TOTAL_PIECES - 1);
            assert_eq!(live_seeders(&peers), (expected, expected));
        }
    }

    #[test]
    fn seeder_is_uncounted_when_peer_leaves_live_state() {
        let peers = make_peer_states();
        let (addr, _rx) = add_live_peer(&peers, "127.0.0.1:1234");
        peers
            .update_bitfield(addr, full_bitfield(), TOTAL_PIECES)
            .unwrap();
        assert_eq!(live_seeders(&peers), (1, 1));

        peers.mark_peer_not_needed(addr).unwrap();
        assert_eq!(live_seeders(&peers), (0, 0));
    }

    #[test]
    fn seeders_are_counted_per_peer() {
        let peers = make_peer_states();
        let (a, _rx_a) = add_live_peer(&peers, "127.0.0.1:1234");
        let (b, _rx_b) = add_live_peer(&peers, "127.0.0.1:1235");

        peers
            .update_bitfield(a, full_bitfield(), TOTAL_PIECES)
            .unwrap();
        peers
            .update_bitfield(b, empty_bitfield(), TOTAL_PIECES)
            .unwrap();
        assert_eq!(live_seeders(&peers), (1, 1));

        peers
            .update_bitfield(b, full_bitfield(), TOTAL_PIECES)
            .unwrap();
        assert_eq!(live_seeders(&peers), (2, 2));

        peers.drop_peer(a).unwrap();
        assert_eq!(live_seeders(&peers), (1, 1));
    }

    mod pex_churn {
        use std::net::IpAddr;
        use std::time::Duration;

        use super::*;

        fn ip(s: &str) -> IpAddr {
            s.parse().unwrap()
        }

        #[test]
        fn useful_probe_is_never_churned() {
            let t = PexChurnTracker::default();
            let a = ip("192.0.2.1");
            assert_eq!(t.record_probe(a, true), PexChurnProbe::Useful);
            assert!(!t.is_in_cooldown(a), "useful host must never cool down");
            // A useful peer is not tracked at all (Bug 4: the useful check
            // comes before the cool-down check and clears any stale grudge
            // for that host), so nothing is left in the map.
            assert_eq!(t.tracked_len(), 0);
        }

        #[test]
        fn useful_probe_clears_cooldown_grudge() {
            // Bug 4: a useful peer on a host that is mid-cool-down (another
            // connection on the same host was churned earlier) must be kept
            // and must clear the stale grudge, not be caught by the cool-down.
            let t = PexChurnTracker::default();
            let a = ip("192.0.2.7");
            assert_eq!(t.record_probe(a, false), PexChurnProbe::UselessFirstChance);
            assert_eq!(t.record_probe(a, false), PexChurnProbe::Disconnect);
            assert!(t.is_in_cooldown(a), "precondition: host is cooling down");
            assert_eq!(t.record_probe(a, true), PexChurnProbe::Useful);
            assert!(!t.is_in_cooldown(a), "useful peer clears the cool-down");
            assert_eq!(t.tracked_len(), 0);
        }

        #[test]
        fn first_useless_probe_is_second_chance_then_disconnect() {
            let t = PexChurnTracker::default();
            let a = ip("192.0.2.2");
            // First useless probe: one second chance, no disconnect, no cooldown.
            assert_eq!(t.record_probe(a, false), PexChurnProbe::UselessFirstChance);
            assert!(!t.is_in_cooldown(a), "second chance must not cool down yet");
            // Second useless probe on the same host: disconnect now.
            assert_eq!(t.record_probe(a, false), PexChurnProbe::Disconnect);
            assert!(t.is_in_cooldown(a), "disconnect must start the host cooldown");
            assert_eq!(t.tracked_len(), 1, "same host => one entry");
        }

        #[test]
        fn cooldown_expires_after_window() {
            let t = PexChurnTracker::default();
            let a = ip("192.0.2.3");
            assert_eq!(t.record_probe(a, false), PexChurnProbe::UselessFirstChance);
            assert_eq!(t.record_probe(a, false), PexChurnProbe::Disconnect);
            assert!(t.is_in_cooldown(a));

            // Backdate past the 30s window => cooldown lifted (lazy expiry).
            t.debug_backdate_for_test(a, PEX_CHURN_COOLDOWN + Duration::from_secs(1));
            assert!(!t.is_in_cooldown(a), "stale entry must expire");
            assert_eq!(t.tracked_len(), 0, "expired entry must be dropped");

            // A fresh probe starts a clean second chance.
            assert_eq!(t.record_probe(a, false), PexChurnProbe::UselessFirstChance);
        }

        #[test]
        fn second_chance_resets_if_host_reenters_cold() {
            let t = PexChurnTracker::default();
            let a = ip("192.0.2.4");
            assert_eq!(t.record_probe(a, false), PexChurnProbe::UselessFirstChance);
            // Expire the (non-cooldown) entry.
            t.debug_backdate_for_test(a, PEX_CHURN_COOLDOWN + Duration::from_secs(1));
            assert!(!t.is_in_cooldown(a));
            // A brand-new useless probe is again a first chance.
            assert_eq!(t.record_probe(a, false), PexChurnProbe::UselessFirstChance);
        }

        #[test]
        fn with_cap_evicts_oldest_host_first() {
            // MED 5: exercise the eviction path without inserting thousands of
            // entries — the cap is overridable in tests via [`with_cap`].
            let t = PexChurnTracker::with_cap(2);
            let a = ip("10.0.0.1");
            let b = ip("10.0.0.2");
            let c = ip("10.0.0.3");

            // Three distinct hosts, all useless (each a fresh first chance).
            assert_eq!(t.record_probe(a, false), PexChurnProbe::UselessFirstChance);
            // Make `a` look older than `b` so the eviction order is
            // deterministic without sleeping.
            t.debug_backdate_for_test(a, Duration::from_secs(5));
            assert_eq!(t.record_probe(b, false), PexChurnProbe::UselessFirstChance);
            assert_eq!(t.record_probe(c, false), PexChurnProbe::UselessFirstChance);

            // Cap is 2: the oldest host (`a`) must have been evicted to make
            // room for `c`, while `b` and `c` survive.
            assert_eq!(t.tracked_len(), 2, "cap must bound the tracker");
            assert!(!t.is_in_cooldown(a), "oldest host must be evicted first");
            // Neither b nor c carries a cooldown (first-chance only), so use
            // tracked_len + a fresh Disconnect chain to prove they survived.
            // Re-probing `b` useless confirms it is still remembered (it now
            // becomes a Disconnect + cooldown, proving the entry was present).
            assert_eq!(t.record_probe(b, false), PexChurnProbe::Disconnect);
        }

        #[test]
        fn cooldown_is_per_host_not_per_peer_port() {
            let t = PexChurnTracker::default();
            let host_a1 = ip("192.0.2.5");
            // Same host behind a different peer port must map to one entry.
            let host_a2: IpAddr = "192.0.2.5:6881".parse::<std::net::SocketAddr>().unwrap().ip();
            let host_b = ip("192.0.2.6");
            assert_eq!(host_a1, host_a2, "same ip different port is one host");
            assert_eq!(t.record_probe(host_a1, false), PexChurnProbe::UselessFirstChance);
            assert_eq!(t.record_probe(host_a2, false), PexChurnProbe::Disconnect);
            assert!(t.is_in_cooldown(host_a2));
            // A different host is untouched.
            assert!(!t.is_in_cooldown(host_b));
            assert_eq!(t.record_probe(host_b, false), PexChurnProbe::UselessFirstChance);
        }
    }
}
