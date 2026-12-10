pub mod initializing;
pub mod live;
pub mod paused;
pub mod stats;
mod streaming;
pub mod utils;

use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, Weak,
    atomic::{AtomicBool, AtomicU64, Ordering},
};
use std::time::Duration;

use anyhow::Context;
use anyhow::bail;
use arc_swap::ArcSwapOption;
use buffers::ByteBufOwned;
use bytes::Bytes;
use futures::FutureExt;
use futures::future::BoxFuture;
use librqbit_core::hash_id::Id20;
use librqbit_core::lengths::Lengths;

use librqbit_core::spawn_utils::spawn_with_cancel;
use librqbit_core::torrent_metainfo::ValidatedTorrentMetaV1Info;
pub use live::*;
use parking_lot::{Mutex, RwLock};

use tokio::sync::Notify;
use tokio::time::timeout;
use tokio_stream::StreamExt;
use tokio_util::sync::CancellationToken;
use tracing::debug;
use tracing::debug_span;
use tracing::trace;
use tracing::warn;

use crate::Session;
use crate::chunk_tracker::ChunkTracker;
use crate::file_info::FileInfo;
use crate::limits::LimitsConfig;
use crate::session::TorrentId;
use crate::spawn_utils::BlockingSpawner;
use crate::storage::BoxStorageFactory;
use crate::stream_connect::StreamConnector;
use crate::torrent_state::stats::LiveStats;
use crate::type_aliases::FileInfos;
use crate::type_aliases::PeerStream;

use initializing::TorrentStateInitializing;

use self::paused::TorrentStatePaused;
pub use self::stats::{TorrentStats, TorrentStatsState};
pub use self::streaming::{FileStream, StreamKind, StreamOptions};

// State machine transitions.
//
// - error -> initializing
// - initializing -> paused
// - paused -> live
// - live -> paused
//
// - initializing -> error
// - live -> error
pub enum ManagedTorrentState {
    Initializing(Arc<TorrentStateInitializing>),
    Paused(TorrentStatePaused),
    Live(Arc<TorrentStateLive>),
    Error(anyhow::Error),

    // This is used when swapping between states, outside world should never see it.
    None,
}

impl ManagedTorrentState {
    pub fn name(&self) -> &'static str {
        match self {
            ManagedTorrentState::Initializing(_) => "initializing",
            ManagedTorrentState::Paused(_) => "paused",
            ManagedTorrentState::Live(_) => "live",
            ManagedTorrentState::Error(_) => "error",
            ManagedTorrentState::None => "<invalid: none>",
        }
    }

    fn assert_paused(self) -> TorrentStatePaused {
        match self {
            Self::Paused(paused) => paused,
            _ => panic!("Expected paused state"),
        }
    }

    pub(crate) fn take(&mut self) -> Self {
        std::mem::replace(self, Self::None)
    }
}

pub(crate) struct ManagedTorrentLocked {
    // The torrent might not be in "paused" state technically,
    // but the intention might be for it to stay paused.
    //
    // This should change only on "unpause".
    pub(crate) paused: bool,
    pub(crate) state: ManagedTorrentState,
    pub(crate) only_files: Option<Vec<usize>>,
}

#[derive(Default)]
pub(crate) struct ManagedTorrentOptions {
    pub force_tracker_interval: Option<Duration>,
    pub peer_connect_timeout: Option<Duration>,
    pub peer_read_write_timeout: Option<Duration>,
    pub peer_max_request_window: Option<usize>,
    pub allow_overwrite: bool,
    pub output_folder: PathBuf,
    pub ratelimits: LimitsConfig,
    pub initial_peers: Vec<SocketAddr>,
    pub peer_limit: Option<usize>,
    /// Called when a downloaded piece fails SHA-1 validation. The argument is
    /// the raw piece index. Fired before the piece is re-queued, so a consumer
    /// (e.g. the AdaptiveShield in the tentacle module) can drop its
    /// `responsive` fast path for the affected window. Not serialized and not
    /// cloned; only reachable through `AddTorrentOptions`.
    #[allow(clippy::type_complexity)]
    pub on_corruption: Option<std::sync::Arc<dyn Fn(u32) + Send + Sync>>,
    #[cfg(feature = "disable-upload")]
    pub _disable_upload: std::sync::atomic::AtomicBool,
}

impl ManagedTorrentOptions {
    #[cfg(feature = "disable-upload")]
    pub fn disable_upload(&self) -> bool {
        self._disable_upload.load(std::sync::atomic::Ordering::Relaxed)
    }

    #[cfg(not(feature = "disable-upload"))]
    pub const fn disable_upload(&self) -> bool {
        false
    }
}

// Torrent bencodee "info" + some precomputed fields based on it for frequent access.
pub struct TorrentMetadata {
    pub info: ValidatedTorrentMetaV1Info<ByteBufOwned>,
    pub torrent_bytes: Bytes,
    pub info_bytes: Bytes,
    pub file_infos: FileInfos,
}

impl TorrentMetadata {
    pub(crate) fn new(
        info: ValidatedTorrentMetaV1Info<ByteBufOwned>,
        torrent_bytes: Bytes,
        info_bytes: Bytes,
    ) -> anyhow::Result<Self> {
        let file_infos = info
            .iter_file_details_ext()
            .map(|fd| {
                Ok::<_, anyhow::Error>(FileInfo {
                    relative_filename: fd.details.filename.to_pathbuf(),
                    offset_in_torrent: fd.offset,
                    piece_range: fd.pieces,
                    len: fd.details.len,
                    attrs: fd.details.attrs(),
                })
            })
            .collect::<anyhow::Result<Vec<FileInfo>>>()?;

        Ok(Self {
            info,
            torrent_bytes,
            info_bytes,
            file_infos,
        })
    }

    pub fn lengths(&self) -> &Lengths {
        self.info.lengths()
    }
}

/// Common information about torrent shared among all possible states.
///
// The reason it's not inlined into ManagedTorrent is to break the Arc cycle:
// ManagedTorrent contains the current torrent state, which in turn needs access to a bunch
// of stuff, but it shouldn't access the state.
pub struct ManagedTorrentShared {
    pub id: TorrentId,
    pub info_hash: Id20,
    pub(crate) spawner: BlockingSpawner,
    pub trackers: HashSet<url::Url>,
    pub peer_id: Id20,
    pub span: tracing::Span,
    pub(crate) options: ManagedTorrentOptions,
    pub(crate) connector: Arc<StreamConnector>,
    pub(crate) storage_factory: BoxStorageFactory,
    pub(crate) session: Weak<Session>,

    // "dn" from magnet link
    pub(crate) magnet_name: Option<String>,

    pub(crate) client_name_and_version: String,

    /// Monotonic counter bumped every time a piece is found corrupt. See
    /// [`Self::record_broken_piece`]. Relaxed ordering is enough: this only
    /// feeds a best-effort “has this piece gone bad since I started reading”
    /// check, and the authoritative state (the piece is re-queued) is carried
    /// by the chunk tracker.
    pub(crate) corruption_seq: AtomicU64,
    /// Whether the torrent is in the warm-up phase (design §3.6): a checked,
    /// not-yet-streaming file pulling its Head/Tail warm-up cache. While this
    /// is `true` the PEXChurn 3s probe (design §3.5) is armed so useless
    /// peers are churned during cold-start. Lives on the shared struct so the
    /// live peer tasks (`TorrentStateLive`) and the `ManagedTorrent` handle
    /// agree on a single source of truth.
    ///
    /// The phase is *bounded*: arming it also stamps [`Self::warmup_deadline_ms`]
    /// with a deadline ([`WARMUP_MAX_DURATION`] out) and
    /// [`ManagedTorrent::is_warmup_active`] reports `false` once that deadline
    /// passes even if the stream never explicitly disarmed it.
    pub(crate) warmup_active: AtomicBool,
    /// Absolute deadline (ms since the Unix epoch, [`WARMUP_MAX_DURATION`] past
    /// the last arm) past which the warm-up phase is over regardless of
    /// `warmup_active`. `0` means no deadline (never armed). A plain `AtomicU64`
    /// so the hot [`is_warmup_active`] path needs no lock.
    pub(crate) warmup_deadline_ms: AtomicU64,
    /// Recently-broken pieces as `piece_id -> latest_seq`, bounded at
    /// [`BROKEN_PIECES_CAP`] *distinct* pieces (least-recently-broken dropped
    /// when a new piece id would push the map past the cap; re-breaking an
    /// already-tracked piece only refreshes its seq and never evicts). This is
    /// keyed by piece id rather than a flat `(seq, piece_id)` ring so one
    /// piece's repeated corruption cannot push another tracked piece out of
    /// the map before [`FileStream`] gets to consult it. See
    /// [`Self::was_piece_broken_since`].
    pub(crate) broken_pieces: Mutex<HashMap<u32, u64>>,
}

/// Maximum number of recently-broken *distinct* pieces
/// [`ManagedTorrentShared`] remembers as `piece_id -> latest_seq`, shared
/// across every [`FileStream`] on the torrent. A small map is enough:
/// [`FileStream`] only consults it for the piece it is *currently* reading,
/// and a stream cannot have more than one unverified-read in flight at a
/// time. Keying by piece id (instead of keeping a flat ring of
/// `(seq, piece_id)`) means a single piece that keeps failing SHA-1 only ever
/// occupies one slot, so it cannot evict another piece a concurrent stream is
/// still mid-read on.
const BROKEN_PIECES_CAP: usize = 32;

/// How long the warm-up phase (design §3.5) stays armed after a stream arms it.
/// The PEXChurn 3s probe is a *cold-start* measure: it only makes sense while
/// the first connections of a fresh stream are being established. Bounding it
/// stops a long-lived stream from churning peers for its whole playback — once
/// the stream is up and pulling data, every peer is useful enough to keep.
/// Generous enough to cover the full probe sequence (probe window + second
/// chance + re-probe) on every connection the cold-start opens.
pub(crate) const WARMUP_MAX_DURATION: Duration = Duration::from_secs(30);

/// Current time in milliseconds since the Unix epoch, used for the bounded
/// warm-up deadline. `pub(crate)` so the live peer tasks' `is_warmup_active`
/// re-uses the same clock as the arming path.
pub(crate) fn now_unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .and_then(|d| u64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}

impl ManagedTorrentShared {
    /// Arm (`active = true`) or disarm (`false`) the warm-up phase. Shared is
    /// the single source of truth for the phase (and its bounded deadline), so
    /// both the [`ManagedTorrent`] handle and the live peer tasks delegate here.
    ///
    /// Arming stamps a bounded deadline ([`WARMUP_MAX_DURATION`] out) so the
    /// phase cannot stay on for the lifetime of a long stream — a stream that
    /// never disarms (or is dropped unexpectedly) still times out. Disarming
    /// clears the deadline so a later arm starts a fresh window.
    pub fn set_warmup_active(&self, active: bool) {
        if active {
            let warmup_ms = u64::try_from(WARMUP_MAX_DURATION.as_millis()).unwrap_or(u64::MAX);
            let deadline = now_unix_ms().saturating_add(warmup_ms);
            self.warmup_deadline_ms.store(deadline, Ordering::Relaxed);
            self.warmup_active.store(true, Ordering::Relaxed);
        } else {
            self.warmup_active.store(false, Ordering::Relaxed);
            self.warmup_deadline_ms.store(0, Ordering::Relaxed);
        }
    }

    /// Whether the torrent is currently in the warm-up phase. Returns `false`
    /// once the phase's bounded deadline has passed, even if the arming stream
    /// is still alive — this keeps PEXChurn from running for the whole playback
    /// of a long stream. Past the deadline it lazily clears the stale flag so
    /// the next arm starts clean.
    pub fn is_warmup_active(&self) -> bool {
        if !self.warmup_active.load(Ordering::Relaxed) {
            return false;
        }
        let deadline = self.warmup_deadline_ms.load(Ordering::Relaxed);
        if deadline == 0 || now_unix_ms() < deadline {
            return true;
        }
        // Expired: lazily disarm so the stale flag cannot mask a later arm.
        self.disarm_expired_warmup();
        false
    }

    /// Clear an expired warm-up phase. No-op unless `warmup_active` still
    /// carries a deadline that has already passed.
    fn disarm_expired_warmup(&self) {
        let deadline = self.warmup_deadline_ms.load(Ordering::Relaxed);
        if deadline == 0 || now_unix_ms() < deadline {
            return;
        }
        if self
            .warmup_deadline_ms
            .compare_exchange(deadline, 0, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
        {
            self.warmup_active.store(false, Ordering::Relaxed);
        }
    }

    /// For tests: force the warm-up phase to look expired without waiting for
    /// [`WARMUP_MAX_DURATION`].
    #[cfg(test)]
    pub fn debug_expire_warmup_for_test(&self) {
        self.warmup_deadline_ms
            .store(now_unix_ms().saturating_sub(1), Ordering::Relaxed);
    }

    pub(crate) fn client_name_and_version(&self) -> &str {
        &self.client_name_and_version
    }

    /// Record that `piece_id` just failed SHA-1 (or was otherwise found
    /// corrupt). Bumps and returns the global corruption sequence number, so
    /// the caller can later ask [`Self::was_piece_broken_since`] whether this
    /// piece went bad *after* some earlier point in time.
    ///
    /// This is the lightweight bookkeeping that lets [`FileStream`] detect the
    /// “chimera” hazard: a stream that already handed out the first `0..N`
    /// bytes of a piece via the responsive fast path must not silently
    /// concatenate the re-pulled `N..end` from a *different* copy once the
    /// first one turns out to be corrupt. `responsive_allowed` alone is not
    /// enough — it only gates *future* pieces, not one we are already inside.
    pub(crate) fn record_broken_piece(&self, piece_id: u32) -> u64 {
        let seq = self.corruption_seq.fetch_add(1, Ordering::Relaxed) + 1;
        let mut g = self.broken_pieces.lock();
        if let Some(slot) = g.get_mut(&piece_id) {
            // Re-breaking an already-tracked piece just refreshes its seq: it
            // keeps its slot and cannot push any other piece out.
            *slot = seq;
        } else {
            // Only a brand-new piece id can grow the map, so only here do we
            // enforce the cap — evicting the *least recently broken* piece
            // (smallest seq) to make room.
            if g.len() >= BROKEN_PIECES_CAP {
                let oldest = g
                    .iter()
                    .min_by_key(|(_, seq)| **seq)
                    .map(|(id, _)| *id);
                if let Some(oldest) = oldest {
                    g.remove(&oldest);
                }
            }
            g.insert(piece_id, seq);
        }
        seq
    }

    /// Whether `piece_id` has been recorded broken at or after `since_seq`.
    /// `since_seq` is a value previously returned by
    /// [`Self::record_broken_piece`] / [`Self::current_corruption_seq`], so a
    /// reader can snapshot “the world as of before I served any bytes” and
    /// later ask whether the piece it served from has gone bad since.
    pub(crate) fn was_piece_broken_since(&self, piece_id: u32, since_seq: u64) -> bool {
        let g = self.broken_pieces.lock();
        g.get(&piece_id).is_some_and(|&seq| seq >= since_seq)
    }

    /// The last sequence number assigned by [`Self::record_broken_piece`]
    /// (or `0` before any corruption). Pass
    /// `current_corruption_seq().saturating_add(1)` to
    /// [`Self::was_piece_broken_since`] to detect corruptions strictly after
    /// the snapshot — the check is INCLUSIVE (`seq >= since_seq`), so passing
    /// the raw value would also match a break that had *already* happened
    /// before the snapshot.
    pub(crate) fn current_corruption_seq(&self) -> u64 {
        self.corruption_seq.load(Ordering::Relaxed)
    }
}

pub struct ManagedTorrent {
    // Static torrent configuration that doesn't change.
    pub shared: Arc<ManagedTorrentShared>,
    // Torrent metadata. Maybe be None when the magnet is resolving (not implemented yet)
    pub metadata: ArcSwapOption<TorrentMetadata>,
    pub(crate) state_change_notify: Notify,
    pub(crate) locked: RwLock<ManagedTorrentLocked>,

    /// Whether [`FileStream`]s opened against this torrent may serve
    /// not-yet-verified bytes via the `responsive` fast path (design §3.2,
    /// §3.3). Toggled at runtime by the `AdaptiveShield` when a corruption is
    /// detected: flipping it to `false` demotes every future piece to `STRICT`
    /// (verify-before-serve), but only drops the fast path for the *current*
    /// piece — mid-piece demotion is handled in [`FileStream::poll_read`]
    /// (streaming.rs) so a stream already parked inside a broken piece reacts
    /// immediately while a stream that has not entered it yet waits for the
    /// next piece boundary (or a seek) to re-latch.
    pub(crate) responsive_allowed: AtomicBool,
}

impl ManagedTorrent {
    /// Whether the torrent is in the warm-up phase (design §3.6). Kept on
    /// [`ManagedTorrentShared`] so the live peer tasks and this handle agree
    /// on a single source of truth. While this is `true` the PEXChurn 3s probe
    /// (design §3.5) is armed so useless peers are churned during cold-start.
    ///
    /// Arm / disarm the warm-up phase. Delegates to the shared state
    /// ([`ManagedTorrentShared::set_warmup_active`]), which also stamps the
    /// bounded deadline so the phase always ends.
    pub fn set_warmup_active(&self, active: bool) {
        self.shared.set_warmup_active(active);
    }

    /// Whether the torrent is currently in the warm-up phase. Delegates to the
    /// shared state, which enforces the bounded deadline.
    pub fn is_warmup_active(&self) -> bool {
        self.shared.is_warmup_active()
    }

    pub fn id(&self) -> TorrentId {
        self.shared.id
    }

    /// Allow/deny the `responsive` fast path for every [`FileStream`] opened
    /// against this torrent (design §3.2 / §3.3). See [`Self::is_responsive_allowed`]
    /// for the exact latch semantics.
    pub fn set_responsive_allowed(&self, allowed: bool) {
        self.responsive_allowed
            .store(allowed, std::sync::atomic::Ordering::Relaxed);
    }

    /// Whether new pieces are allowed to enter the `responsive` fast path.
    ///
    /// A stream that is already inside a piece latches the answer for that
    /// piece the first time it polls and only ever *lowers* it mid-piece: a
    /// flip to `false` takes effect immediately (STRICT), a flip back to
    /// `true` only takes effect at the next piece boundary (or on a seek).
    /// That keeps `responsive` per-piece stable, matching the Tiramisu
    /// `AdaptiveShield` (design §3.2: "ピース単位で `responsive` 判定を固定").
    pub fn is_responsive_allowed(&self) -> bool {
        self.responsive_allowed.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Enable or disable uploading for this torrent **at runtime**.
    ///
    /// `disable_upload` is a plain bool on the shared options that every
    /// peer-protocol decision point re-reads live: [`PeerHandler::
    /// on_download_request`](crate::torrent_state::live) rejects inbound piece
    /// requests, `should_send_bitfield` / `should_transmit_have` stop
    /// advertising what we have, and `task_peer_adder` stops dialling new peers
    /// once the torrent is finished. Flipping it therefore takes effect on the
    /// very next inbound request — no reconnect or session restart needed.
    ///
    /// The Entei plugin enables a *low-rate* upload while downloading (to earn
    /// tit-for-tat priority from other leechers) and then disables it entirely
    /// the moment playback ends / every selected piece has landed, so it never
    /// seeds. See the plugin's `torrent_upload_stopped` trace.
    ///
    /// No-op (and invisible) when the librqbit `disable-upload` feature is not
    /// compiled in.
    #[cfg(feature = "disable-upload")]
    pub fn set_disable_upload(&self, disabled: bool) {
        self.shared.options._disable_upload.store(disabled, std::sync::atomic::Ordering::Relaxed);
    }

    pub fn name(&self) -> Option<String> {
        if let Some(m) = &*self.metadata.load() {
            return m
                .info
                .name()
                .map(|n| n.into_owned())
                .or_else(|| self.shared.magnet_name.clone());
        }
        self.shared.magnet_name.clone()
    }

    pub fn shared(&self) -> &ManagedTorrentShared {
        &self.shared
    }

    /// The resolved on-disk folder this torrent's files are written under.
    pub fn output_folder(&self) -> &Path {
        &self.shared.options.output_folder
    }

    pub fn with_metadata<R>(
        &self,
        mut f: impl FnMut(&Arc<TorrentMetadata>) -> R,
    ) -> anyhow::Result<R> {
        let r = self.metadata.load();
        let r = r.as_ref().context("torrent is not resolved")?;
        Ok(f(r))
    }

    pub fn info_hash(&self) -> Id20 {
        self.shared.info_hash
    }

    pub fn only_files(&self) -> Option<Vec<usize>> {
        self.locked.read().only_files.clone()
    }

    /// Evict a single completed piece from RAM.
    ///
    /// Works in both `Live` and `Paused` states. Returns `Ok(false)` if the piece is
    /// not currently held (in flight, being hash-checked, or already absent), in which
    /// case nothing is changed. See [`TorrentStateLive::mark_piece_evicted`] for the
    /// invariants this maintains.
    pub fn mark_piece_evicted(&self, piece_id: u32) -> anyhow::Result<bool> {
        let valid = self
            .metadata
            .load()
            .as_ref()
            .context("torrent is not resolved")?
            .lengths()
            .validate_piece_index(piece_id)
            .context("piece_id out of range")?;
        let g = self.locked.read();
        match &g.state {
            ManagedTorrentState::Live(l) => {
                // Clone the Arc out first: TorrentStateLive::mark_piece_evicted takes
                // its own write lock on the inner state, so we must not still be
                // holding our read guard (self-deadlock) when we call it.
                let live = l.clone();
                drop(g);
                live.mark_piece_evicted(valid)
            }
            ManagedTorrentState::Paused(_) => {
                // Paused state is mutated in place, which needs a write lock; drop the
                // read guard first (RwLock is not re-entrant) and re-check the state
                // under the write lock in case it flipped while we upgraded.
                drop(g);
                let mut wg = self.locked.write();
                match &mut wg.state {
                    ManagedTorrentState::Paused(p) => p.mark_piece_evicted(valid),
                    _ => Ok(false),
                }
            }
            _ => Ok(false),
        }
    }

    pub fn with_state<R>(&self, f: impl FnOnce(&ManagedTorrentState) -> R) -> R {
        f(&self.locked.read().state)
    }

    pub(crate) fn with_state_mut<R>(&self, f: impl FnOnce(&mut ManagedTorrentState) -> R) -> R {
        f(&mut self.locked.write().state)
    }

    pub(crate) fn with_chunk_tracker<R>(
        &self,
        f: impl FnOnce(&ChunkTracker) -> R,
    ) -> anyhow::Result<R> {
        let g = self.locked.read();
        match &g.state {
            ManagedTorrentState::Paused(p) => Ok(f(&p.chunk_tracker)),
            ManagedTorrentState::Live(l) => Ok(f(l
                .lock_read("chunk_tracker")
                .get_chunks()
                .context("error getting chunks")?)),
            _ => bail!("no chunk tracker, torrent neither paused nor live"),
        }
    }

    /// Get the live state if the torrent is live.
    pub fn live(&self) -> Option<Arc<TorrentStateLive>> {
        let g = self.locked.read();
        match &g.state {
            ManagedTorrentState::Live(live) => Some(live.clone()),
            _ => None,
        }
    }

    // Get live torrent but wait a bit until it's initialized if it is
    pub(crate) async fn live_wait_initializing(
        &self,
        duration: Duration,
    ) -> Option<Arc<TorrentStateLive>> {
        timeout(duration, self.wait_until_initialized())
            .await
            .ok()?
            .ok()?;
        self.live()
    }

    fn stop_with_error(&self, error: anyhow::Error) {
        let mut g = self.locked.write();

        match g.state.take() {
            ManagedTorrentState::Live(live) => {
                if let Err(err) = live.pause() {
                    warn!(
                        id = self.shared.id,
                        info_hash = ?self.shared.info_hash,
                        "error pausing live torrent during fatal error handling: {err:#}",
                    );
                }
            }
            ManagedTorrentState::Error(e) => {
                warn!(
                    id = self.shared.id,
                    info_hash = ?self.shared.info_hash,
                    "bug: torrent already was in error state when trying to stop it. Previous error was: {e:#}",
                );
            }
            ManagedTorrentState::None => {
                warn!(
                    id = self.shared.id,
                    info_hash = ?self.shared.info_hash,
                    "bug: torrent encountered in None state during fatal error handling"
                )
            }
            _ => {}
        };

        self.state_change_notify.notify_waiters();

        g.state = ManagedTorrentState::Error(error)
    }

    /// peer_rx: the peer stream. If start_paused=false, must be set.
    /// start_paused: if set, the torrent will initialize (check file integrity), but will not start
    pub(crate) fn start(
        self: &Arc<Self>,
        peer_rx: Option<PeerStream>,
        start_paused: bool,
    ) -> anyhow::Result<()> {
        fn _start<'a>(
            t: &'a Arc<ManagedTorrent>,
            peer_rx: Option<PeerStream>,
            start_paused: bool,
            session: Arc<Session>,
            g: Option<parking_lot::RwLockWriteGuard<'a, ManagedTorrentLocked>>,
            token: CancellationToken,
        ) -> anyhow::Result<()> {
            let mut g = g.unwrap_or_else(|| t.locked.write());

            match &g.state {
                ManagedTorrentState::Live(_) => {
                    bail!("torrent is already live");
                }
                ManagedTorrentState::Initializing(init) => {
                    let init = init.clone();
                    init.clear_pause_request();
                    if !init.try_start_check() {
                        return Ok(());
                    }

                    let t = t.clone();
                    let span = t.shared().span.clone();
                    let token = token.clone();

                    spawn_with_cancel(
                        debug_span!(parent: span.clone(), "initialize_and_start"),
                        "initialize_and_start",
                        token.clone(),
                        async move {
                            let concurrent_init_semaphore =
                                session.concurrent_initialize_semaphore.clone();
                            let _permit = concurrent_init_semaphore
                                .acquire()
                                .await
                                .context("bug: concurrent init semaphore was closed")?;

                            let check_result = init.check().await;
                            init.finish_check();

                            match check_result {
                                Ok(paused) => {
                                    let mut g = t.locked.write();
                                    if let ManagedTorrentState::Initializing(_) = &g.state {
                                    } else {
                                        debug!(
                                            "no need to start torrent anymore, as it switched state from initializing"
                                        );
                                        return Ok(());
                                    }

                                    g.state = ManagedTorrentState::Paused(paused);
                                    t.state_change_notify.notify_waiters();
                                    _start(&t, peer_rx, start_paused, session, Some(g), token)
                                }
                                Err(err) => {
                                    if init.is_pause_requested() {
                                        debug!("initial check paused");
                                        t.state_change_notify.notify_waiters();
                                        return Ok(());
                                    }

                                    let result = anyhow::anyhow!("{:?}", err);
                                    t.locked.write().state = ManagedTorrentState::Error(err);
                                    t.state_change_notify.notify_waiters();
                                    Err(result)
                                }
                            }
                        },
                    );
                    Ok(())
                }
                ManagedTorrentState::Paused(_) => {
                    if start_paused {
                        return Ok(());
                    }
                    let paused = g.state.take().assert_paused();
                    let (tx, rx) = tokio::sync::oneshot::channel();
                    let live = TorrentStateLive::new(paused, tx, token.clone())?;
                    g.state = ManagedTorrentState::Live(live.clone());
                    t.state_change_notify.notify_waiters();

                    spawn_fatal_errors_receiver(t, rx, token);
                    if let Some(peer_rx) = peer_rx {
                        spawn_peer_adder(&live, peer_rx);
                    }
                    Ok(())
                }
                ManagedTorrentState::Error(_) => {
                    let metadata = t.metadata.load_full().expect("TODO");
                    let initializing = Arc::new(TorrentStateInitializing::new(
                        t.shared.clone(),
                        metadata.clone(),
                        g.only_files.clone(),
                        t.shared
                            .storage_factory
                            .create_and_init(t.shared(), &metadata)?,
                        true,
                    ));
                    g.state = ManagedTorrentState::Initializing(initializing.clone());
                    t.state_change_notify.notify_waiters();

                    // Recurse.
                    _start(t, peer_rx, start_paused, session, Some(g), token)
                }
                ManagedTorrentState::None => bail!("bug: torrent is in empty state"),
            }
        }

        let session = self
            .shared
            .session
            .upgrade()
            .context("session is dead, cannot start torrent")?;
        let mut g = self.locked.write();
        g.paused = start_paused;
        let cancellation_token = session.cancellation_token().child_token();

        _start(
            self,
            peer_rx,
            start_paused,
            session,
            Some(g),
            cancellation_token,
        )
    }

    pub fn is_paused(&self) -> bool {
        self.locked.read().paused
    }

    /// Pause the torrent if it's live.
    pub(crate) fn pause(&self) -> anyhow::Result<()> {
        let mut g = self.locked.write();
        match &g.state {
            ManagedTorrentState::Live(live) => {
                let paused = live.pause()?;
                g.state = ManagedTorrentState::Paused(paused);
                g.paused = true;
                self.state_change_notify.notify_waiters();
                Ok(())
            }
            ManagedTorrentState::Initializing(init) => {
                let init = init.clone();
                g.paused = true;
                init.request_pause();
                self.state_change_notify.notify_waiters();
                Ok(())
            }
            ManagedTorrentState::Paused(_) => {
                bail!("torrent is already paused");
            }
            ManagedTorrentState::Error(_) => {
                bail!("can't pause torrent in error state")
            }
            ManagedTorrentState::None => bail!("bug: torrent is in empty state"),
        }
    }

    /// Get stats.
    pub fn stats(&self) -> TorrentStats {
        use stats::TorrentStatsState as S;
        let mut resp = TorrentStats {
            total_bytes: self
                .metadata
                .load()
                .as_ref()
                .map(|r| r.info.lengths().total_length())
                .unwrap_or_default(),
            file_progress: Vec::new(),
            state: S::Error,
            error: None,
            progress_bytes: 0,
            uploaded_bytes: 0,
            finished: false,
            live: None,
        };

        {
            let g = self.locked.read();
            match &g.state {
                ManagedTorrentState::Initializing(i) => {
                    resp.state = S::Initializing { paused: g.paused };
                    resp.progress_bytes = i.checked_bytes.load(Ordering::Relaxed);
                }
                ManagedTorrentState::Paused(p) => {
                    resp.state = S::Paused;
                    let hns = p.hns();
                    resp.total_bytes = hns.total();
                    resp.progress_bytes = hns.progress();
                    resp.finished = hns.finished();
                    resp.file_progress = p.chunk_tracker.per_file_have_bytes().to_owned();
                }
                ManagedTorrentState::Live(l) => {
                    resp.state = S::Live;
                    let live_stats = LiveStats::from(l.as_ref());
                    let hns = l.get_hns().unwrap_or_default();
                    resp.total_bytes = hns.total();
                    resp.progress_bytes = hns.progress();
                    resp.finished = hns.finished();
                    resp.uploaded_bytes = l.get_uploaded_bytes();
                    resp.file_progress = l
                        .lock_read("file_progress")
                        .get_chunks()
                        .ok()
                        .map(|c| c.per_file_have_bytes().to_owned())
                        .unwrap_or_default();
                    resp.live = Some(live_stats);
                }
                ManagedTorrentState::Error(e) => {
                    resp.state = S::Error;
                    resp.error = Some(format!("{e:?}"))
                }
                ManagedTorrentState::None => {
                    resp.state = S::Error;
                    resp.error = Some("bug: torrent in broken \"None\" state".to_string());
                }
            }
        }

        resp
    }

    #[inline(never)]
    pub fn wait_until_initialized(&self) -> BoxFuture<'_, anyhow::Result<()>> {
        async move {
            // TODO: rewrite, this polling is horrible
            loop {
                let done = self.with_state(|s| match s {
                    ManagedTorrentState::Initializing(_) => Ok(false),
                    ManagedTorrentState::Error(e) => bail!("{:?}", e),
                    ManagedTorrentState::None => bail!("bug: torrent state is None"),
                    _ => Ok(true),
                })?;
                if done {
                    return Ok(());
                }
                let _ = timeout(
                    Duration::from_millis(100),
                    self.state_change_notify.notified(),
                )
                .await;
            }
        }
        .boxed()
    }

    #[inline(never)]
    pub fn wait_until_completed(&self) -> BoxFuture<'_, anyhow::Result<()>> {
        async move {
            // TODO: rewrite, this polling is horrible
            let live = loop {
                let live = self.with_state(|s| match s {
                    ManagedTorrentState::Initializing(_) | ManagedTorrentState::Paused(_) => {
                        Ok(None)
                    }
                    ManagedTorrentState::Live(l) => Ok(Some(l.clone())),
                    ManagedTorrentState::Error(e) => bail!("{:?}", e),
                    ManagedTorrentState::None => bail!("bug: torrent state is None"),
                })?;
                if let Some(live) = live {
                    break live;
                }
                let _ = timeout(Duration::from_secs(1), self.state_change_notify.notified()).await;
            };

            live.wait_until_completed().await;
            Ok(())
        }
        .boxed()
    }

    // Returns true if needed to unpause torrent.
    // This is just implementation detail - it's easier to pause/unpause than to tinker with internals.
    pub(crate) fn update_only_files(&self, only_files: &HashSet<usize>) -> anyhow::Result<()> {
        let metadata = self.metadata.load();
        let metadata = metadata.as_ref().context("torrent is not resolved")?;
        let file_count = metadata.file_infos.len();
        for f in only_files.iter().copied() {
            if f >= file_count {
                anyhow::bail!("only_files contains invalid value {f}")
            }
        }

        // if live, need to update chunk tracker
        // - if already finished: need to pause, then unpause (to reopen files etc)
        // if paused, need to update chunk tracker

        let mut g = self.locked.write();
        match &mut g.state {
            ManagedTorrentState::Initializing(_) => bail!("can't update initializing torrent"),
            ManagedTorrentState::Error(_) => {}
            ManagedTorrentState::None => {}
            ManagedTorrentState::Paused(p) => {
                p.update_only_files(only_files)?;
            }
            ManagedTorrentState::Live(l) => {
                l.update_only_files(only_files)?;
            }
        };

        g.only_files = Some(only_files.iter().copied().collect());
        Ok(())
    }
}

pub type ManagedTorrentHandle = Arc<ManagedTorrent>;

fn spawn_fatal_errors_receiver(
    state: &Arc<ManagedTorrent>,
    rx: tokio::sync::oneshot::Receiver<anyhow::Error>,
    token: CancellationToken,
) {
    let span = state.shared.span.clone();
    let id = state.shared.id;
    let info_hash = state.shared.info_hash;
    let state = Arc::downgrade(state);
    spawn_with_cancel::<&'static str>(
        debug_span!(parent: span, "fatal_errors_receiver"),
        "fatal_errors_receiver",
        token,
        async move {
            let e = match rx.await {
                Ok(e) => e,
                Err(_) => return Ok(()),
            };
            if let Some(state) = state.upgrade() {
                state.stop_with_error(e);
            } else {
                warn!(
                    ?id,
                    ?info_hash,
                    "tried to stop the torrent with error, but couldn't upgrade the arc"
                );
            }
            Ok(())
        },
    );
}

fn spawn_peer_adder(live: &Arc<TorrentStateLive>, mut peer_rx: PeerStream) {
    live.spawn(
        debug_span!(parent: live.torrent().span.clone(), "external_peer_adder"),
        format!("[{}]external_peer_adder", live.shared.id),
        {
            let live = live.clone();
            async move {
                let live = {
                    let weak = Arc::downgrade(&live);
                    drop(live);
                    weak
                };

                loop {
                    match timeout(Duration::from_secs(5), peer_rx.next()).await {
                        Ok(Some(peer)) => {
                            trace!(?peer, "received peer");
                            let live = match live.upgrade() {
                                Some(live) => live,
                                None => return Ok(()),
                            };
                            live.add_peer_if_not_seen(peer)?;
                        }
                        Ok(None) => {
                            debug!("peer_rx closed, closing peer adder");
                            return Ok(());
                        }
                        // If timeout, check if the torrent is live.
                        Err(_) if live.strong_count() == 0 => {
                            debug!("timed out waiting for peers, torrent isn't live, closing peer adder");
                            return Ok(());
                        }
                        Err(_) => continue,
                    }
                }
            }
        },
    );
}

#[cfg(test)]
mod shared_tests {
    use super::ManagedTorrentShared;
    use crate::spawn_utils::BlockingSpawner;
    use crate::storage::StorageFactoryExt;
    use librqbit_core::hash_id::Id20;
    use std::collections::HashSet;
    use std::sync::{Arc, Weak, atomic::Ordering};

    /// Build a bare [`ManagedTorrentShared`] for the corruption-tracking
    /// tests. Every field except `corruption_seq` / `broken_pieces` is a
    /// placeholder; those tests only exercise the two new fields.
    fn test_shared() -> ManagedTorrentShared {
        ManagedTorrentShared {
            id: 0,
            info_hash: Id20::new([0u8; 20]),
            spawner: BlockingSpawner::new(1),
            trackers: HashSet::new(),
            peer_id: Id20::new([0u8; 20]),
            span: tracing::Span::none(),
            options: Default::default(),
            connector: Arc::new(crate::stream_connect::StreamConnector::for_tests()),
            storage_factory: crate::storage::filesystem::FilesystemStorageFactory::default()
                .boxed(),
            session: Weak::new(),
            magnet_name: None,
            client_name_and_version: String::new(),
            corruption_seq: std::sync::atomic::AtomicU64::new(0),
            warmup_active: std::sync::atomic::AtomicBool::new(false),
            warmup_deadline_ms: std::sync::atomic::AtomicU64::new(0),
            broken_pieces: parking_lot::Mutex::new(std::collections::HashMap::new()),
        }
    }

    #[tokio::test]
    async fn corruption_seq_starts_at_zero_and_increments_monotonically() {
        let shared = test_shared();
        assert_eq!(shared.current_corruption_seq(), 0);

        let s1 = shared.record_broken_piece(0);
        let s2 = shared.record_broken_piece(1);
        assert_eq!(s1, 1);
        assert_eq!(s2, 2, "seq must increase by exactly 1 per record");
        assert_eq!(shared.current_corruption_seq(), 2);
    }

    // Re-breaking the same piece refreshes its seq in place and must not
    // evict any other tracked piece: one piece's repeated corruption cannot
    // push another piece (that a concurrent stream may still be reading) out
    // of the map.
    #[tokio::test]
    async fn broken_pieces_map_refreshes_same_piece_in_place() {
        let shared = test_shared();

        // Track two distinct pieces, then re-break the first one several times.
        shared.record_broken_piece(7);
        shared.record_broken_piece(9);
        let first_seq = shared.was_piece_broken_since(7, 0);
        assert!(first_seq);

        // The map tracks both.
        assert_eq!(shared.broken_pieces.lock().len(), 2);

        // Re-break piece 7 past the cap several times: piece 9 must survive,
        // and piece 7's seq must move forward.
        for _ in 0..(super::BROKEN_PIECES_CAP as u64 + 5) {
            shared.record_broken_piece(7);
        }

        let (map_len, seq7, seq9) = {
            let g = shared.broken_pieces.lock();
            (g.len(), g.get(&7).copied().unwrap(), g.get(&9).copied().unwrap())
        };
        assert_eq!(map_len, 2, "re-breaking the same piece must not grow the map");
        assert!(
            seq7 > seq9,
            "piece 7's seq must have been refreshed forward past piece 9's ({seq7} vs {seq9})"
        );
        // Piece 9 was not evicted by piece 7's repeated breaks.
        assert!(shared.was_piece_broken_since(9, 0), "re-breaking one piece must not evict another");
    }

    #[tokio::test]
    async fn was_piece_broken_since_distinguishes_before_and_after() {
        let shared = test_shared();

        // Record a break of piece 5 at seq 1.
        let before = shared.current_corruption_seq();
        assert_eq!(before, 0);
        shared.record_broken_piece(5);

        // Asked "was 5 broken since before?" — yes (record at seq 1 >= 0).
        assert!(shared.was_piece_broken_since(5, before));
        // The semantics are INCLUSIVE (`seq >= since_seq`), so asking with
        // the record's own seq still finds it. A reader that wants "anything
        // NEWER than this record" must pass `recorded_seq + 1`.
        assert!(shared.was_piece_broken_since(5, 1));
        assert!(!shared.was_piece_broken_since(5, 2));
        // A different piece never broke.
        assert!(!shared.was_piece_broken_since(6, before));
    }

    #[tokio::test]
    async fn warmup_phase_is_bounded_and_self_disarms() {
        let shared = test_shared();

        // Initially disarmed.
        assert!(!shared.is_warmup_active());

        // Arming turns it on and stamps a deadline.
        shared.set_warmup_active(true);
        assert!(shared.is_warmup_active(), "arming must turn warm-up on");
        assert!(shared.warmup_deadline_ms.load(Ordering::Relaxed) > 0);

        // Force the deadline into the past: `is_warmup_active` must report
        // `false` (bounded phase, HIGH fix) and lazily clear the stale flag.
        shared.debug_expire_warmup_for_test();
        assert!(!shared.is_warmup_active(), "expired warm-up must disarm");
        assert!(!shared.warmup_active.load(Ordering::Relaxed));

        // Re-arming after expiry starts a fresh window.
        shared.set_warmup_active(true);
        assert!(shared.is_warmup_active());

        // Explicit disarm clears the deadline too.
        shared.set_warmup_active(false);
        assert!(!shared.is_warmup_active());
        assert_eq!(shared.warmup_deadline_ms.load(Ordering::Relaxed), 0);
    }

    #[tokio::test]
    async fn broken_pieces_map_evicts_oldest_seq_at_cap() {
        let shared = test_shared();

        // Overflow the ring: more than BROKEN_PIECES_CAP distinct pieces.
        let cap = super::BROKEN_PIECES_CAP;
        for i in 0..(cap as u32 + 8) {
            shared.record_broken_piece(i);
        }

        // The oldest entries must have been dropped: piece 0 (seq 1) is gone.
        assert!(
            !shared.was_piece_broken_since(0, 0),
            "oldest entries must be dropped once the ring is full"
        );
        // The newest ones are still there.
        let last = cap as u32 + 7;
        assert!(
            shared.was_piece_broken_since(last, 0),
            "most recent entries must survive the ring's eviction"
        );
        // And the seq counter kept counting monotonically regardless.
        assert_eq!(
            shared.current_corruption_seq(),
            cap as u64 + 8,
        );
    }
}
