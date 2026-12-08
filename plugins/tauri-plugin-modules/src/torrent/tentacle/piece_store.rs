//! RAM-only [`TorrentStorage`] backend (design §3.1).
//!
//! The player streams a torrent straight into RAM and never touches the disk:
//! pieces land here as fixed 256 KiB chunks and are evicted (LRU) once the
//! process-wide budget fills. This is the `internal/piecestore` port.
//!
//! Three cooperating types:
//!
//! * [`RamPieceStore`] — the per-torrent [`TorrentStorage`] the session holds. A
//!   thin `Arc` over [`RamPieceStoreInner`]; `take()` returns another handle onto
//!   the *same* inner so the `Initializing -> Paused` transition keeps every
//!   buffered byte. When the last `Arc` drops (torrent removed / cancelled),
//!   `RamPieceStoreInner::drop` releases each resident chunk back to the
//!   [`ChunkPool`] and subtracts it from the global [`GlobalRamBudget::filled`],
//!   so the counter stays exact even if the sweeper never ran.
//! * [`RamPieceRegistry`] — process-wide budget owner. Holds `Weak` handles to
//!   every live store plus each torrent's selected-file range, so the background
//!   sweeper can compute protected windows and evict by last-access across all
//!   torrents (not per-torrent).
//! * [`RamPieceStoreFactory`] — the [`StorageFactory`] handed to
//!   `SessionOptions::default_storage_factory`.

use std::{
    collections::HashMap,
    ops::Range,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Weak,
    },
    time::{Duration, Instant},
};

use anyhow::{bail, Context};
use librqbit::{
    file_info::FileInfo,
    storage::{BoxStorageFactory, StorageFactory, StorageFactoryExt, TorrentStorage},
    ManagedTorrentShared, TorrentMetadata,
};
use librqbit_core::lengths::{Lengths, ValidPieceIndex};
use parking_lot::Mutex;
use tokio::sync::Notify;

use super::{
    chunk_pool::{ChunkPool, CHUNK_SIZE},
    unit_set::{UnitSet, UNIT_SIZE},
};

/// Process-wide RAM budget. Android is capped lower to avoid OOM kills against
/// the rest of the app.
#[cfg(target_os = "android")]
pub const DEFAULT_BUDGET_BYTES: usize = 64 * 1024 * 1024;
#[cfg(not(target_os = "android"))]
pub const DEFAULT_BUDGET_BYTES: usize = 256 * 1024 * 1024;

/// Head/tail edge-zone floor (design §3.1.2).
#[cfg(target_os = "android")]
const BASE_EDGE_BYTES: usize = 4 * 1024 * 1024;
#[cfg(not(target_os = "android"))]
const BASE_EDGE_BYTES: usize = 8 * 1024 * 1024;

/// Start LRU eviction once `filled >= budget * 90 / 100`.
const EVICTION_THRESHOLD_NUM: usize = 90;
const EVICTION_THRESHOLD_DEN: usize = 100;

/// A `Partial`/`Written` piece idle at least this long outside every protected
/// window is a *stranded partial* and is reclaimed by the background sweep.
const STRANDED_IDLE: Duration = Duration::from_secs(20);

/// The residency state of one piece. `Empty -> Partial -> Written -> Verified`;
/// eviction returns a piece to `Empty`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum PieceState {
    /// No bytes buffered.
    Empty,
    /// Some bytes written but not every 1 KiB unit covered.
    Partial,
    /// Every unit covered but SHA-1 has not run yet.
    Written,
    /// SHA-1 verified — the only state eligible for ordinary LRU eviction.
    Verified,
}

/// Bytes currently allocated to each chunk, plus residency state.
///
/// `pub`: it is the value type of the `pub(crate) pieces` map on the
/// `pub struct RamPieceStoreInner`, so a `pub(crate)` type here would trip the
/// `private_interfaces` lint (a less-visible type reachable from a more-visible
/// one).
pub struct PieceData {
    pub(crate) state: PieceState,
    /// Fixed-size buffers, one per [`CHUNK_SIZE`] slice. `None` = not resident.
    pub(crate) chunks: Vec<Option<Box<[u8]>>>,
    /// 1 KiB coverage bitmap.
    pub(crate) units: UnitSet,
    /// Monotonic `pwrite` counter; the StrandedPartials sweep snapshots it to
    /// detect a concurrent write between "decide to evict" and "free".
    pub(crate) write_count: u64,
    pub(crate) last_accessed: Instant,
    pub(crate) piece_len: usize,
}

impl PieceData {
    fn new(piece_len: usize) -> Self {
        let chunk_count = piece_len.div_ceil(CHUNK_SIZE);
        Self {
            state: PieceState::Empty,
            chunks: (0..chunk_count).map(|_| None).collect(),
            units: UnitSet::new(piece_len),
            write_count: 0,
            last_accessed: Instant::now(),
            piece_len,
        }
    }

    /// Bytes currently allocated to this piece (resident chunks). The final
    /// chunk is only counted for its real (possibly short) tail bytes.
    fn allocated_bytes(&self) -> usize {
        let mut n = 0;
        for (i, slot) in self.chunks.iter().enumerate() {
            if slot.is_some() {
                let start = i * CHUNK_SIZE;
                let end = (start + CHUNK_SIZE).min(self.piece_len);
                n += end - start;
            }
        }
        n
    }
}

/// The selected file's extent within the torrent, plus the Matroska `void` block
/// the relay may have detected at its head.
#[derive(Clone, Debug)]
pub struct SelectedFileRange {
    pub file_id: usize,
    /// Absolute byte offset of the file within the torrent.
    pub offset_in_torrent: u64,
    pub len: u64,
    /// When the relay resolved a huge `Attachments` block, the head edge zone is
    /// anchored at `void.end` instead of the file start (design §3.4).
    pub void_end: Option<u64>,
}

/// Per-torrent bookkeeping the registry keeps for its sweeper.
struct RegisteredTorrent {
    store: Weak<RamPieceStoreInner>,
    /// Optional live handle. `None` while the torrent is still initializing or in
    /// handle-less unit tests. Without a handle the sweeper protects stream
    /// windows only (a torrent with no open stream has none) and skips the
    /// busy-check, falling back to the `write_count` + idle-time guards. LRU
    /// eviction is always safe without a handle: a `Verified` piece can never be
    /// in-flight or hashing.
    handle: Option<Weak<librqbit::ManagedTorrent>>,
    selected: Option<SelectedFileRange>,
}

/// A live snapshot entry used by the sweeper.
struct RegisteredSnapshot {
    store: Arc<RamPieceStoreInner>,
    handle: Option<Arc<librqbit::ManagedTorrent>>,
    selected: Option<SelectedFileRange>,
}

/// Atomic global RAM budget shared by every store.
pub struct GlobalRamBudget {
    budget: AtomicUsize,
    filled: AtomicUsize,
}

impl GlobalRamBudget {
    fn new(budget: usize) -> Self {
        Self {
            budget: AtomicUsize::new(budget),
            filled: AtomicUsize::new(0),
        }
    }

    pub fn budget(&self) -> usize {
        self.budget.load(Ordering::Relaxed)
    }

    pub fn filled(&self) -> usize {
        self.filled.load(Ordering::Relaxed)
    }

    fn add(&self, n: usize) {
        self.filled.fetch_add(n, Ordering::Relaxed);
    }

    fn sub(&self, n: usize) {
        // `add` / `sub` are both in units of whole 256 KiB chunks (`chunk.len()`),
        // so an underflow here would mean a bookkeeping bug. Saturate + debug-assert
        // rather than wrapping to `usize::MAX`, which would poison every later
        // `over_threshold` / `overflow` decision.
        let prev = self.filled.load(Ordering::Relaxed);
        debug_assert!(
            prev >= n,
            "GlobalRamBudget underflow: filled={prev} < sub={n} (add/sub unit mismatch)"
        );
        let _ = self.filled.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |v| {
            Some(v.saturating_sub(n))
        });
    }

    fn over_threshold(&self) -> bool {
        (self.filled() as u128) * (EVICTION_THRESHOLD_DEN as u128)
            >= (self.budget() as u128) * (EVICTION_THRESHOLD_NUM as u128)
    }

    fn overflow(&self) -> usize {
        self.filled().saturating_sub(self.budget())
    }
}

/// Process-wide owner of every live `RamPieceStore`.
pub struct RamPieceRegistry {
    global: Arc<GlobalRamBudget>,
    pool: Arc<ChunkPool>,
    torrents: Mutex<HashMap<usize, RegisteredTorrent>>,
    /// Wakes the background sweeper for an LRU pass (hot path) and StrandedPartials.
    sweep_notify: Notify,
}

impl RamPieceRegistry {
    fn new_inner(budget_bytes: usize) -> Self {
        Self {
            global: Arc::new(GlobalRamBudget::new(budget_bytes)),
            pool: Arc::new(ChunkPool::new()),
            torrents: Mutex::new(HashMap::new()),
            sweep_notify: Notify::new(),
        }
    }

    /// Build an isolated registry with `DEFAULT_BUDGET_BYTES`.
    /// Returns `Arc<Self>` because [`RamPieceStoreFactory`] holds a `Weak<Self>`.
    #[allow(clippy::new_ret_no_self)]
    pub fn new() -> Arc<Self> {
        Self::with_budget(DEFAULT_BUDGET_BYTES)
    }

    pub fn with_budget(budget_bytes: usize) -> Arc<Self> {
        Arc::new(Self::new_inner(budget_bytes))
    }

    pub fn global(&self) -> &GlobalRamBudget {
        &self.global
    }

    /// The [`StorageFactory`] to hand to `SessionOptions::default_storage_factory`.
    pub fn factory(self: &Arc<Self>) -> RamPieceStoreFactory {
        RamPieceStoreFactory {
            registry: Arc::downgrade(self),
        }
    }

    /// `edge_zone = min(max(piece_len, base_edge), budget / 4)` (design §3.1.2).
    pub fn edge_zone(&self, piece_len: usize) -> usize {
        piece_len.max(BASE_EDGE_BYTES).min(self.global.budget() / 4)
    }

    /// Contiguous bytes readable from `(file_id, offset)` in the torrent's RAM
    /// store, for the streamer's buffer-ahead metric (design §3.3).
    ///
    /// Thin wrapper over [`RamPieceStoreInner::readable_run`] on the registered
    /// store; `None` when no store is registered under `torrent_id` (or it has
    /// been dropped). Cheap: one registry-map lookup + one pieces-lock read.
    pub fn readable_run(&self, torrent_id: usize, file_id: usize, offset: u64) -> Option<u64> {
        let store = self.torrents.lock().get(&torrent_id)?.store.upgrade()?;
        store.readable_run(file_id, offset)
    }

    /// Register a live store under `torrent_id` (handle-less). The factory calls
    /// this in `create()` so a torrent is budget-tracked and purgeable from the
    /// moment it exists, even before the plugin has a `ManagedTorrent` handle.
    pub(crate) fn register_store(&self, torrent_id: usize, store: &Arc<RamPieceStoreInner>) {
        self.torrents.lock().insert(
            torrent_id,
            RegisteredTorrent {
                store: Arc::downgrade(store),
                handle: None,
                selected: None,
            },
        );
        self.sweep_notify.notify_one();
    }

    /// Update the selected range in place when a torrent is already registered.
    /// Used when the user checks a DIFFERENT file in an already-warming torrent:
    /// the store + handle are already wired (via `attach_handle_and_selected`),
    /// so only the protected window needs to move to the newly-checked file.
    /// A no-op when `selected` is `None` (never clears an established window) or
    /// no store is registered under `torrent_id`.
    pub fn update_selected(&self, torrent_id: usize, selected: Option<SelectedFileRange>) {
        if let Some(t) = self.torrents.lock().get_mut(&torrent_id) {
            if let Some(selected) = selected {
                t.selected = Some(selected);
            }
            self.sweep_notify.notify_one();
        }
    }

    /// Wire a live `ManagedTorrent` handle (and, once known, the selected video
    /// range) into an already-registered store so the sweeper can protect the
    /// active stream windows and honour the busy-check. The store itself was
    /// registered by the factory's `create()`; this only adds the handle + range.
    /// A no-op when no store is registered under `torrent_id`.
    pub fn attach_handle_and_selected(
        &self,
        torrent_id: usize,
        handle: &Arc<librqbit::ManagedTorrent>,
        selected: Option<SelectedFileRange>,
    ) {
        if let Some(t) = self.torrents.lock().get_mut(&torrent_id) {
            t.handle = Some(Arc::downgrade(handle));
            if let Some(selected) = selected {
                t.selected = Some(selected);
            }
            self.sweep_notify.notify_one();
        }
    }

    /// Anchor the selected file's head edge zone at `void.end` once the relay
    /// resolved a huge `Attachments` block, so the protected window no longer
    /// covers the embedded fonts. Applied only when `file_id` still matches the
    /// currently-selected file, so a slow head-bootstrap for a *previous*
    /// selection cannot clobber a newer selection's range. A no-op when the
    /// torrent is not registered, has no selected range yet, or the file changed.
    pub fn set_void_end(&self, torrent_id: usize, file_id: usize, void_end: Option<u64>) {
        if let Some(t) = self.torrents.lock().get_mut(&torrent_id) {
            if let Some(selected) = t.selected.as_mut() {
                if selected.file_id != file_id {
                    return;
                }
                selected.void_end = void_end;
                self.sweep_notify.notify_one();
            }
        }
    }

    /// Run the StrandedPartials reclaim predicate (isolated as a pure helper so
    /// Stage 2/4 guards can be unit-tested without needing a `ManagedTorrent`).
    fn should_reclaim_partial(p: &PieceData, snapshot_wc: u64, busy: bool) -> bool {
        !busy
            && matches!(p.state, PieceState::Partial | PieceState::Written)
            && p.allocated_bytes() > 0
            && p.write_count == snapshot_wc
    }

    /// Drop one torrent's bookkeeping and purge its store immediately.
    pub fn detach_torrent(&self, torrent_id: usize) {
        let store = self
            .torrents
            .lock()
            .remove(&torrent_id)
            .and_then(|t| t.store.upgrade());
        if let Some(store) = store {
            store.purge();
        }
    }

    /// Release every store's bytes (app teardown). Returns bytes freed.
    pub fn purge_all(&self) -> usize {
        let before = self.global.filled();
        let stores: Vec<_> = self
            .torrents
            .lock()
            .drain()
            .filter_map(|(_, t)| t.store.upgrade())
            .collect();
        for store in stores {
            store.purge();
        }
        self.pool.clear();
        before.saturating_sub(self.global.filled())
    }

    /// One background-sweep pass: StrandedPartials, then LRU if over threshold.
    pub fn run_sweep(&self) {
        self.sweep_stranded_partials();
        if self.global.over_threshold() {
            self.evict_lru();
        }
    }

    /// Wait for a sweep request (hot-path `on_piece_completed` or an attach).
    pub async fn sweep_requested(&self) {
        self.sweep_notify.notified().await;
    }

    /// Live snapshot of every registered torrent's bookkeeping.
    ///
    /// Also reaps entries whose store `Arc` has already been dropped (a torrent
    /// removed without a `detach_torrent` call), so the `torrents` map cannot
    /// grow monotonically over a long-lived session.
    fn snapshot(&self) -> Vec<RegisteredSnapshot> {
        let mut map = self.torrents.lock();
        map.retain(|_, t| t.store.upgrade().is_some());
        map.values()
            .filter_map(|t| {
                let store = t.store.upgrade()?;
                let handle = t.handle.as_ref().and_then(|w| w.upgrade());
                Some(RegisteredSnapshot {
                    store,
                    handle,
                    selected: t.selected.clone(),
                })
            })
            .collect()
    }

    /// Reclaim stranded partials: `Partial`/`Written` pieces idle past
    /// [`STRANDED_IDLE`], outside every protected window, and not in-flight /
    /// hashing. Two-stage judgement (snapshot `write_count`, check busy, evict,
    /// re-check `write_count` unchanged) so we never free bytes a concurrent
    /// writer still needs (design §3.1.3).
    fn sweep_stranded_partials(&self) {
        for snap in self.snapshot() {
            let RegisteredSnapshot {
                store,
                handle,
                selected,
            } = &snap;
            let Some(lengths) = store.lengths() else {
                continue;
            };
            let windows = compute_protected_windows(store, handle.as_ref(), selected.as_ref());

            // Collect candidates without holding the store lock across callbacks.
            let candidates: Vec<(ValidPieceIndex, u64)> = {
                let pieces = store.pieces.lock();
                pieces
                    .iter()
                    .filter(|(idx, p)| {
                        matches!(p.state, PieceState::Partial | PieceState::Written)
                            && p.allocated_bytes() > 0
                            && p.last_accessed.elapsed() >= STRANDED_IDLE
                            && !windows.iter().any(|w| w.contains(idx))
                    })
                    .filter_map(|(idx, p)| {
                        let valid = lengths.validate_piece_index(*idx)?;
                        Some((valid, p.write_count))
                    })
                    .collect()
            };

            for (idx, snapshot_wc) in candidates {
                // Fail closed: a partial can only be reclaimed safely when we
                // can also clear librqbit's `chunk_status` bits (Stage 3). That
                // needs a live handle. Without one we would free the RAM but
                // leave `PreviouslyCompleted` set, so a later re-download would
                // store nothing and SHA-1 would fail on a 0-byte hole. Leave
                // the bytes for `purge` / `Drop` to release instead.
                let Some(h) = handle.as_ref() else {
                    continue;
                };
                // Stage 1: is a peer still working on it?
                if h.is_piece_busy(idx.get()) {
                    continue;
                }
                // Stage 2: `write_count` must not have moved.
                {
                    let pieces = store.pieces.lock();
                    match pieces.get(&idx.get()) {
                        Some(p) if p.write_count == snapshot_wc => {}
                        _ => continue,
                    }
                }
                // Stage 3: clear the stale chunk_status bits so a later
                // re-download re-stores the chunks instead of seeing
                // `PreviouslyCompleted` (the false-corruption bug).
                if !matches!(h.evict_partial_piece(idx.get()), Ok(true)) {
                    continue;
                }
                // Stage 4: free the bytes. Query `is_piece_busy` BEFORE locking
                // `store.pieces` so we preserve the global lock-order invariant
                // (never acquire librqbit's state lock while holding `store.pieces`).
                let busy = h.is_piece_busy(idx.get());
                let mut pieces = store.pieces.lock();
                let Some(p) = pieces.get_mut(&idx.get()) else {
                    continue;
                };
                if !Self::should_reclaim_partial(p, snapshot_wc, busy) {
                    continue;
                }
                let freed = free_piece(p, &store.pool);
                drop(pieces);
                store.global.sub(freed);
            }
        }
    }

    /// Ordinary LRU eviction of `Verified` pieces, oldest-accessed first, across
    /// all torrents until the process is back under budget.
    pub fn evict_lru(&self) {
        let overflow = self.global.overflow();
        if overflow == 0 {
            return;
        }
        let mut released_total = 0usize;
        'outer: for snap in self.snapshot() {
            let RegisteredSnapshot {
                store,
                handle,
                selected,
            } = &snap;
            let Some(lengths) = store.lengths() else {
                continue;
            };
            let windows = compute_protected_windows(store, handle.as_ref(), selected.as_ref());

            // LRU-ordered Verified, allocated, unprotected candidates.
            let mut candidates: Vec<(Instant, u32)> = {
                let pieces = store.pieces.lock();
                pieces
                    .iter()
                    .filter(|(idx, p)| {
                        p.state == PieceState::Verified
                            && p.allocated_bytes() > 0
                            && !windows.iter().any(|w| w.contains(idx))
                    })
                    .map(|(idx, p)| (p.last_accessed, *idx))
                    .collect()
            };
            candidates.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));

            for (_, piece_id) in candidates {
                // `piece_id` is already a plain `u32`; validate only to skip
                // anything out of range.
                if lengths.validate_piece_index(piece_id).is_none() {
                    continue;
                }
                // Snapshot `write_count` before calling into librqbit so a
                // re-download that finishes on another thread between
                // `mark_piece_evicted` and the `free_piece` lock below cannot
                // have its freshly-written bytes silently wiped out.
                let snapshot_wc = {
                    let pieces = store.pieces.lock();
                    match pieces.get(&piece_id) {
                        Some(p) if p.state == PieceState::Verified => p.write_count,
                        _ => continue,
                    }
                };
                // Drop `have` and clear chunk_status in librqbit first (so the
                // player re-downloads rather than seeing stale bits).
                if let Some(h) = handle.as_ref() {
                    if h.is_piece_busy(piece_id) {
                        continue;
                    }
                    match h.mark_piece_evicted(piece_id) {
                        Ok(true) => {}
                        Ok(false) => {
                            if h.is_piece_busy(piece_id) {
                                continue;
                            }
                        }
                        Err(_) => continue,
                    }
                }
                let freed = {
                    let mut pieces = store.pieces.lock();
                    let Some(p) = pieces.get_mut(&piece_id) else {
                        continue;
                    };
                    if p.state != PieceState::Verified || p.write_count != snapshot_wc {
                        continue;
                    }
                    free_piece(p, &store.pool)
                };
                store.global.sub(freed);
                released_total += freed;
                if released_total >= overflow {
                    break 'outer;
                }
            }
        }
    }
}

impl Default for RamPieceRegistry {
    fn default() -> Self {
        Self::new_inner(DEFAULT_BUDGET_BYTES)
    }
}

/// Free a piece's resident chunks back to the pool. Returns bytes freed.
fn free_piece(p: &mut PieceData, pool: &Arc<ChunkPool>) -> usize {
    let mut freed = 0;
    for slot in p.chunks.iter_mut() {
        if let Some(chunk) = slot.take() {
            freed += chunk.len();
            pool.release(chunk);
        }
    }
    p.units.clear();
    p.state = PieceState::Empty;
    freed
}

/// Contiguous bytes readable starting at `in_piece_off` within one piece.
///
/// - `Empty` pieces have nothing (the caller handles the missing-entry case).
/// - `Verified` pieces are fully covered, so the answer is the piece tail.
/// - `Partial` / `Written` pieces follow the 1 KiB unit bitmap: the run stops at
///   the first uncovered unit (never hands back zero-fill as real data).
fn contiguous_available(p: &PieceData, in_piece_off: usize) -> u64 {
    if in_piece_off >= p.piece_len {
        return 0;
    }
    match p.state {
        PieceState::Empty => 0,
        PieceState::Verified => (p.piece_len - in_piece_off) as u64,
        PieceState::Partial | PieceState::Written => {
            let ui = in_piece_off / UNIT_SIZE;
            let run = p.units.run_from(ui);
            if run == 0 {
                0
            } else {
                ((((ui + run) * UNIT_SIZE).min(p.piece_len)) as u64)
                    .saturating_sub(in_piece_off as u64)
            }
        }
    }
}

/// Shared inner state of one torrent's RAM store. `Arc`-shared between the
/// `Initializing` and `Paused` storage handles produced by `take()`.
pub struct RamPieceStoreInner {
    /// Opaque id of the torrent this store backs. Kept for diagnostics; not read
    /// on the hot path (the registry keys its map by the same id instead).
    #[allow(dead_code)]
    pub(crate) torrent_id: usize,
    lengths: Mutex<Option<Lengths>>,
    file_infos: Mutex<Option<Arc<Vec<FileInfo>>>>,
    /// `piece_id -> PieceData`.
    pub(crate) pieces: Mutex<HashMap<u32, PieceData>>,
    pub(crate) global: Arc<GlobalRamBudget>,
    pub(crate) pool: Arc<ChunkPool>,
    /// Configured edge-zone byte size. Populated by `init` once metadata (and so
    /// the piece length) is known; read by the sweeper, so it is an atomic.
    pub(crate) edge_zone: AtomicUsize,
}

impl RamPieceStoreInner {
    pub fn lengths(&self) -> Option<Lengths> {
        *self.lengths.lock()
    }

    pub fn file_infos(&self) -> Option<Arc<Vec<FileInfo>>> {
        self.file_infos.lock().clone()
    }

    /// Contiguous bytes readable from `(file_id, offset)` in this store, without
    /// the [`TorrentStorage`] trait wrapper (the [`RamPieceRegistry`] holds a
    /// `Weak<RamPieceStoreInner>`, so it calls this directly).
    ///
    /// The run crosses PIECE boundaries: once the starting piece is fully
    /// readable from its own start, every following piece that is *also* fully
    /// readable from its start extends the run, so the streamer's buffer-ahead
    /// metric measures the true contiguous window (not just the piece tail).
    /// The scan stops at the first piece that is missing, empty, or only
    /// partially covered — exactly the pieces [`pread_available`](Self::pread_available)
    /// could not serve contiguously.
    ///
    /// The run never counts past the END of the target file: in a multi-file
    /// torrent the piece AFTER the last one of `file_id` may also be fully
    /// readable (it holds the NEXT file's bytes), but those bytes are not part
    /// of this file, so they are clamped off by `file_len - offset`.
    pub fn readable_run(&self, file_id: usize, offset: u64) -> Option<u64> {
        // `None` means "this backend cannot answer cheaply"; the RAM store can
        // always answer, so every path below returns `Some(..)`. An
        // uninitialized store (no metadata yet) reads no bytes: `Some(0)`.
        let Some(lengths) = self.lengths() else {
            return Some(0);
        };
        let pl = lengths.default_piece_length() as u64;
        if pl == 0 {
            return Some(0);
        }
        // An offset past the end of the file's torrent extent maps to a piece
        // index that is out of range: readable bytes there are `Some(0)`. An
        // uninitialized `file_infos` (no metadata) likewise reads no bytes.
        // `readable_run` ALWAYS answers `Some(..)`: `None` is reserved for
        // "this backend cannot answer cheaply", which the RAM store never is.
        // Clamp to the target file's remaining length BEFORE the absolute
        // offset is computed: an offset at or past `file_len` reads no bytes of
        // this file, and short-circuiting here avoids the (overflow-prone)
        // `offset_in_torrent + offset` addition entirely for that case. An
        // uninitialized `file_infos` (no metadata) likewise reads no bytes.
        let file_infos = self.file_infos();
        let file_remaining = match file_infos.as_ref().and_then(|v| v.get(file_id)) {
            Some(fi) if offset < fi.len => fi.len - offset,
            _ => 0,
        };
        if file_remaining == 0 {
            return Some(0);
        }
        let Ok(abs) = self.abs_offset(file_id, offset) else {
            return Some(0);
        };
        let piece_id = (abs / pl) as u32;
        let in_piece_off = (abs % pl) as usize;
        let Some(valid) = lengths.validate_piece_index(piece_id) else {
            return Some(0);
        };
        let piece_len = lengths.piece_length(valid) as usize;
        if in_piece_off >= piece_len {
            return Some(0);
        }
        let pieces = self.pieces.lock();
        let Some(start) = pieces.get(&piece_id) else {
            return Some(0);
        };
        let mut total = contiguous_available(start, in_piece_off).min(file_remaining);
        // The run can only cross into the next piece when the STARTING piece is
        // covered from its own beginning; otherwise the run ends inside it.
        if contiguous_available(start, 0) < start.piece_len as u64 {
            return Some(total);
        }
        // Scan forward over full pieces. A missing / empty / partially covered
        // piece ends the run. `validate_piece_index` bounds the loop at the
        // torrent's last piece (once it returns `None` the id is past the end).
        // The running total is clamped to the target file's remaining length so
        // the NEXT file's fully-resident pieces past this file's end are never
        // counted into this file's buffer-ahead.
        let mut next_id = piece_id + 1;
        while lengths.validate_piece_index(next_id).is_some() {
            match pieces.get(&next_id) {
                Some(next) if contiguous_available(next, 0) == next.piece_len as u64 => {
                    total += next.piece_len as u64;
                    if total >= file_remaining {
                        return Some(file_remaining);
                    }
                }
                _ => break,
            }
            next_id += 1;
        }
        Some(total)
    }

    /// Drop every resident chunk and return it to the pool; subtract from the
    /// global counter.
    pub fn purge(&self) {
        let mut pieces = self.pieces.lock();
        let mut freed = 0usize;
        for p in pieces.values_mut() {
            for slot in p.chunks.iter_mut() {
                if let Some(chunk) = slot.take() {
                    freed += chunk.len();
                    self.pool.release(chunk);
                }
            }
            p.units.clear();
            p.state = PieceState::Empty;
        }
        drop(pieces);
        if freed > 0 {
            self.global.sub(freed);
        }
    }

    /// Absolute torrent offset of `(file_id, file_offset)`.
    fn abs_offset(&self, file_id: usize, offset: u64) -> anyhow::Result<u64> {
        let file_infos = self
            .file_infos()
            .context("file_infos not set (init did not run?)")?;
        let fi = file_infos
            .get(file_id)
            .with_context(|| format!("file_id {file_id} out of range"))?;
        Ok(fi.offset_in_torrent + offset)
    }
}

impl Drop for RamPieceStoreInner {
    fn drop(&mut self) {
        // Release every still-resident chunk so the global counter stays exact
        // even when a torrent is dropped without a sweeper pass.
        let mut freed = 0usize;
        for p in self.pieces.lock().values_mut() {
            for slot in p.chunks.iter_mut() {
                if let Some(chunk) = slot.take() {
                    freed += chunk.len();
                    self.pool.release(chunk);
                }
            }
        }
        if freed > 0 {
            self.global.sub(freed);
        }
    }
}

/// The per-torrent [`TorrentStorage`] handed to the session.
#[derive(Clone)]
pub struct RamPieceStore {
    inner: Arc<RamPieceStoreInner>,
    registry: Arc<RamPieceRegistry>,
}

/// Decompose the absolute byte range `[abs, abs + len)` into
/// `(piece_id, chunk_index, offset_in_chunk, n)` steps that never straddle a
/// piece or chunk boundary. `n` sums to exactly `len` (unless the range runs off
/// the end of the torrent, which the caller detects by summing).
fn decompose(lengths: &Lengths, abs: u64, len: usize) -> Vec<(u32, u32, usize, usize)> {
    let pl = lengths.default_piece_length() as u64;
    let mut steps = Vec::new();
    if pl == 0 || len == 0 {
        return steps;
    }
    let mut piece = (abs / pl) as u32;
    let mut in_piece_off = (abs % pl) as usize;
    let mut remaining = len;
    while remaining > 0 {
        let Some(valid) = lengths.validate_piece_index(piece) else {
            break;
        };
        let piece_len = lengths.piece_length(valid) as usize;
        if in_piece_off >= piece_len {
            piece += 1;
            in_piece_off = 0;
            continue;
        }
        let chunk_index = in_piece_off / CHUNK_SIZE;
        let chunk_off = in_piece_off % CHUNK_SIZE;
        let n = remaining
            .min(piece_len - in_piece_off)
            .min(CHUNK_SIZE - chunk_off);
        steps.push((piece, chunk_index as u32, chunk_off, n));
        in_piece_off += n;
        remaining -= n;
        if in_piece_off >= piece_len {
            piece += 1;
            in_piece_off = 0;
        }
    }
    steps
}

impl TorrentStorage for RamPieceStore {
    fn init(
        &mut self,
        _shared: &ManagedTorrentShared,
        metadata: &TorrentMetadata,
    ) -> anyhow::Result<()> {
        self.init_from_metadata(metadata)
    }

    fn pread_exact(&self, file_id: usize, offset: u64, buf: &mut [u8]) -> anyhow::Result<()> {
        if buf.is_empty() {
            return Ok(());
        }
        let lengths = self.inner.lengths().context("store not initialized")?;
        let abs = self.inner.abs_offset(file_id, offset)?;

        let steps = decompose(&lengths, abs, buf.len());
        if steps.iter().map(|s| s.3).sum::<usize>() != buf.len() {
            bail!("pread ran off the end of the torrent");
        }

        // Touch `last_accessed` for EVERY piece the read touched (not just the
        // first), so LRU eviction favours all the bytes the player is actively
        // reading across the whole read range.
        let mut touched = Vec::new();

        let mut pieces = self.inner.pieces.lock();
        let mut buf_off = 0usize;
        for (piece_id, chunk_index, chunk_off, n) in steps {
            let Some(p) = pieces.get(&piece_id) else {
                bail!("piece {piece_id} not resident (Empty)");
            };
            if p.state == PieceState::Empty {
                bail!("piece {piece_id} is Empty");
            }
            let Some(chunk) = p.chunks.get(chunk_index as usize).and_then(|c| c.as_ref()) else {
                bail!("chunk {chunk_index} of piece {piece_id} not resident");
            };
            // A read is only safe if every 1 KiB unit it touches was fully
            // written; otherwise we would hand back zero-fill as real data.
            let read_start = chunk_index as usize * CHUNK_SIZE + chunk_off;
            let read_end = read_start + n;
            let first_unit = read_start / UNIT_SIZE;
            let last_unit = (read_end - 1) / UNIT_SIZE;
            for unit in first_unit..=last_unit {
                if !p.units.is_unit_set(unit) {
                    bail!("piece {piece_id} unit {unit} not written; read refused");
                }
            }
            buf[buf_off..buf_off + n].copy_from_slice(&chunk[chunk_off..chunk_off + n]);
            buf_off += n;
            touched.push(piece_id);
        }
        // Now that the immutable reads are done, refresh `last_accessed`.
        for pid in touched {
            if let Some(p) = pieces.get_mut(&pid) {
                p.last_accessed = Instant::now();
            }
        }
        drop(pieces);
        Ok(())
    }

    fn pwrite_all(&self, file_id: usize, offset: u64, buf: &[u8]) -> anyhow::Result<()> {
        self.pwrite_impl(file_id, offset, buf)
    }

    fn pwrite_all_vectored(
        &self,
        file_id: usize,
        offset: u64,
        bufs: [std::io::IoSlice<'_>; 2],
    ) -> anyhow::Result<usize> {
        // Stage into one contiguous buffer so the boundary-splitting logic runs
        // once. Max 2 * 16 KiB = 32 KiB; cheap.
        let total = bufs[0].len() + bufs[1].len();
        let mut staged = Vec::with_capacity(total);
        staged.extend_from_slice(&bufs[0]);
        staged.extend_from_slice(&bufs[1]);
        self.pwrite_impl(file_id, offset, &staged)?;
        Ok(total)
    }

    fn remove_file(&self, _file_id: usize, _filename: &std::path::Path) -> anyhow::Result<()> {
        // RAM-only: there is no file to remove. Zero disk writes by design.
        Ok(())
    }

    fn remove_directory_if_empty(&self, _path: &std::path::Path) -> anyhow::Result<()> {
        Ok(())
    }

    fn ensure_file_length(&self, _file_id: usize, _length: u64) -> anyhow::Result<()> {
        Ok(())
    }

    fn take(&self) -> anyhow::Result<Box<dyn TorrentStorage>> {
        // Share the SAME inner so the Paused state keeps every buffered byte.
        Ok(Box::new(Self {
            inner: self.inner.clone(),
            registry: self.registry.clone(),
        }))
    }

    fn on_piece_completed(&self, piece_index: ValidPieceIndex) -> anyhow::Result<()> {
        let mut pieces = self.inner.pieces.lock();
        if let Some(p) = pieces.get_mut(&piece_index.get()) {
            // A `Verified` promotion is only sound when the piece actually has
            // every byte resident. `on_piece_completed` fires after SHA-1 passes
            // (so the piece must be complete), but guard the invariant anyway:
            // promoting an incomplete `Partial` (a stray late callback) would
            // let `pread_exact` / LRU treat zero-fill holes as real data.
            if p.state == PieceState::Written || p.units.all_set() {
                p.state = PieceState::Verified;
                p.last_accessed = Instant::now();
            }
        }
        let over = self.inner.global.over_threshold();
        drop(pieces);
        if over {
            // Wake the background sweeper; never block the hash thread on
            // eviction work.
            self.registry.sweep_notify.notify_one();
        }
        Ok(())
    }

    fn on_piece_hash_failed(&self, piece_index: ValidPieceIndex) -> anyhow::Result<()> {
        // Drop the broken piece's resident chunks at once (design §3.2): a
        // re-pull must not have to wait for the LRU sweeper, and the stale
        // bytes must never be handed to the player again. `on_piece_hash_failed`
        // is only ever invoked for a piece that just failed SHA-1, so it cannot
        // be `Verified`; guard anyway so a Verified piece is never wiped by a
        // stray late callback.
        let mut pieces = self.inner.pieces.lock();
        let mut freed = 0usize;
        if let Some(p) = pieces.get_mut(&piece_index.get()) {
            if p.state != PieceState::Verified && p.allocated_bytes() > 0 {
                freed = free_piece(p, &self.inner.pool);
            }
        }
        // A hash-failed piece left fully Empty must not keep its map entry: the
        // entry carries no bytes (so `GlobalRamBudget` is unaffected) but would
        // accumulate in the map until `purge`/`Drop`. Drop it so a long-lived
        // session's `pieces` map tracks only resident pieces. `contiguous_
        // available` / `pread_available` already treat a missing entry as
        // `Some(0)`, so removing it is observationally identical to Empty.
        if freed > 0 {
            let remove = pieces
                .get(&piece_index.get())
                .is_some_and(|p| p.state == PieceState::Empty && p.chunks.iter().all(Option::is_none));
            if remove {
                pieces.remove(&piece_index.get());
            }
        }
        drop(pieces);
        if freed > 0 {
            self.inner.global.sub(freed);
        }
        Ok(())
    }

    fn readable_run(&self, file_id: usize, offset: u64) -> Option<u64> {
        self.inner.readable_run(file_id, offset)
    }

    fn pread_available(
        &self,
        file_id: usize,
        offset: u64,
        buf: &mut [u8],
    ) -> anyhow::Result<Option<usize>> {
        if buf.is_empty() {
            return Ok(Some(0));
        }
        let lengths = self.inner.lengths().context("store not initialized")?;
        let pl = lengths.default_piece_length() as u64;
        if pl == 0 {
            return Ok(Some(0));
        }
        let abs = self.inner.abs_offset(file_id, offset)?;
        let piece_id = (abs / pl) as u32;
        let in_piece_off = (abs % pl) as usize;
        // A range past the end of the torrent has nothing to serve.
        let Some(valid) = lengths.validate_piece_index(piece_id) else {
            return Ok(Some(0));
        };
        let piece_len = lengths.piece_length(valid) as usize;
        if in_piece_off >= piece_len {
            return Ok(Some(0));
        }

        // One critical section for BOTH the availability check and the copy, so
        // an eviction / hash-failure racing in between cannot make us hand back
        // bytes that were freed after we decided they were readable.
        let mut pieces = self.inner.pieces.lock();
        let Some(p) = pieces.get_mut(&piece_id) else {
            return Ok(Some(0));
        };
        if p.state == PieceState::Empty {
            return Ok(Some(0));
        }
        // Never run past this piece's end: the caller bounds by
        // `piece_remaining`, but honour the piece length here too so a caller
        // that asks for more can never pull the next (possibly absent) piece.
        let avail = contiguous_available(p, in_piece_off) as usize;
        let take = buf.len().min(avail);
        if take == 0 {
            return Ok(Some(0));
        }
        // Copy `take` bytes across (possibly several) `CHUNK_SIZE` boundaries.
        // A missing chunk inside the run would mean the unit bitmap lied, so
        // stop at the first gap and return only the prefix we could serve.
        let mut copied = 0usize;
        let mut pos = in_piece_off;
        while copied < take {
            let chunk_index = pos / CHUNK_SIZE;
            let chunk_off = pos % CHUNK_SIZE;
            let Some(chunk) = p.chunks.get(chunk_index).and_then(|c| c.as_ref()) else {
                break;
            };
            let chunk_end = ((chunk_index + 1) * CHUNK_SIZE).min(p.piece_len);
            let n = (take - copied).min(chunk_end - pos);
            if n == 0 {
                break;
            }
            buf[copied..copied + n].copy_from_slice(&chunk[chunk_off..chunk_off + n]);
            copied += n;
            pos += n;
        }
        p.last_accessed = Instant::now();
        Ok(Some(copied))
    }
}

impl RamPieceStore {
    /// Populate the store's `lengths` / `file_infos` / edge zone from resolved
    /// metadata. Shared by the trait [`TorrentStorage::init`] and the unit tests
    /// (which have no `ManagedTorrentShared` to pass).
    fn init_from_metadata(&mut self, metadata: &TorrentMetadata) -> anyhow::Result<()> {
        // `self.inner` is an `Arc` already shared with the session (the factory's
        // `create()` clones it into the `Initializing`/`Paused` storage handles),
        // so `Arc::get_mut` cannot be used here. `lengths` / `file_infos` are
        // behind a `Mutex` and `edge_zone` is an atomic, so every field is
        // written through interior mutability instead.
        let inner = &self.inner;
        *inner.lengths.lock() = Some(*metadata.lengths());
        *inner.file_infos.lock() = Some(Arc::new(metadata.file_infos.clone()));
        inner.edge_zone.store(
            self.registry
                .edge_zone(metadata.lengths().default_piece_length() as usize),
            Ordering::Relaxed,
        );
        Ok(())
    }

    /// Test/bench constructor: a store wired to `registry` but not yet
    /// initialized with metadata (call `init` to finish setup).
    #[cfg(test)]
    pub(crate) fn new_test(registry: Arc<RamPieceRegistry>, torrent_id: usize) -> Self {
        let inner = Arc::new(RamPieceStoreInner {
            torrent_id,
            lengths: Mutex::new(None),
            file_infos: Mutex::new(None),
            pieces: Mutex::new(HashMap::new()),
            global: registry.global.clone(),
            pool: registry.pool.clone(),
            edge_zone: AtomicUsize::new(registry.edge_zone(0)),
        });
        registry.register_store(torrent_id, &inner);
        Self {
            inner,
            registry,
        }
    }

    /// Test helper: run the trait `init` against real metadata without a
    /// `ManagedTorrentShared` (the store reads nothing from it).
    #[cfg(test)]
    pub(crate) fn init_for_test(&mut self, metadata: &TorrentMetadata) -> anyhow::Result<()> {
        self.init_from_metadata(metadata)
    }

    #[cfg(test)]
    pub fn inner(&self) -> &Arc<RamPieceStoreInner> {
        &self.inner
    }

    fn pwrite_impl(&self, file_id: usize, offset: u64, buf: &[u8]) -> anyhow::Result<()> {
        if buf.is_empty() {
            return Ok(());
        }
        let lengths = self.inner.lengths().context("store not initialized")?;
        let abs = self.inner.abs_offset(file_id, offset)?;
        let steps = decompose(&lengths, abs, buf.len());
        if steps.iter().map(|s| s.3).sum::<usize>() != buf.len() {
            bail!("pwrite ran off the end of the torrent");
        }

        let mut filled_add = 0usize;
        // Hoisted out of the loop: nearly every piece is `default_piece_length()`;
        // only the final piece is short and needs the per-piece lookup.
        let default_piece_len = lengths.default_piece_length() as usize;
        let mut pieces = self.inner.pieces.lock();
        let mut buf_off = 0usize;
        for (piece_id, chunk_index, chunk_off, n) in steps {
            let src = &buf[buf_off..buf_off + n];
            buf_off += n;

            let piece_len = if let Some(valid) = lengths.validate_piece_index(piece_id) {
                lengths.piece_length(valid) as usize
            } else {
                default_piece_len
            };
            let entry = pieces
                .entry(piece_id)
                .or_insert_with(|| PieceData::new(piece_len));
            // On-demand chunk allocation.
            let slot = &mut entry.chunks[chunk_index as usize];
            if slot.is_none() {
                *slot = Some(self.inner.pool.acquire());
                // `GlobalRamBudget` accounts **allocated 256 KiB chunks** (the
                // real heap footprint), so add the whole `chunk.len()` — not
                // the possibly-short tail of the final piece. The matching
                // `free_piece` / `purge` / `Drop` subtract `chunk.len()` too,
                // keeping add/sub symmetric so `filled` can never underflow on
                // a non-256-KiB-multiple tail chunk.
                filled_add += self.inner.pool.chunk_size();
                if entry.state == PieceState::Empty {
                    entry.state = PieceState::Partial;
                }
            }
            let chunk = slot.as_mut().expect("just allocated");
            chunk[chunk_off..chunk_off + n].copy_from_slice(src);

            if entry.state == PieceState::Verified {
                entry.state = PieceState::Partial;
            }
            // Unit coverage (piece-relative byte range).
            let write_start = chunk_index as usize * CHUNK_SIZE + chunk_off;
            entry.units.mark_range(write_start, write_start + n);
            entry.write_count = entry.write_count.saturating_add(1);
            entry.last_accessed = Instant::now();

            // Promote state: every unit covered => Written. `on_piece_completed`
            // later promotes to Verified once SHA-1 passes.
            if entry.units.all_set() {
                entry.state = PieceState::Written;
            }
        }
        drop(pieces);
        if filled_add > 0 {
            self.inner.global.add(filled_add);
        }
        Ok(())
    }
}

/// The pieces each torrent must keep resident:
/// 1. the selected file's head `edge_zone` (anchored at `void.end` when known) and tail `edge_zone`;
/// 2. every active stream's current read window (`active_stream_piece_windows`).
fn compute_protected_windows(
    store: &Arc<RamPieceStoreInner>,
    handle: Option<&Arc<librqbit::ManagedTorrent>>,
    selected: Option<&SelectedFileRange>,
) -> Vec<Range<u32>> {
    let Some(lengths) = store.lengths() else {
        return Vec::new();
    };
    let pl = lengths.default_piece_length() as u64;
    if pl == 0 {
        return Vec::new();
    }
    let edge_pieces = (store.edge_zone.load(Ordering::Relaxed).div_ceil(pl as usize)) as u32;
    let total = lengths.total_pieces();

    let mut windows: Vec<Range<u32>> = Vec::new();

    if let Some(sel) = selected {
        // Head edge zone, anchored at `void.end` when the relay found one.
        let head_anchor = sel.void_end.unwrap_or(sel.offset_in_torrent);
        let head_start = (head_anchor / pl) as u32;
        let head_end = (head_start + edge_pieces).min(total);
        if head_end > head_start {
            windows.push(head_start..head_end);
        }
        // Tail edge zone: last `edge` bytes of the file.
        let file_end = sel.offset_in_torrent.saturating_add(sel.len);
        let tail_start_piece = (file_end.saturating_sub(edge_pieces as u64 * pl) / pl) as u32;
        let tail_end = file_end.div_ceil(pl) as u32;
        if tail_end > tail_start_piece {
            windows.push(tail_start_piece..tail_end.min(total));
        }
    }

    // Active stream windows.
    if let Some(h) = handle {
        for w in h.active_stream_piece_windows() {
            windows.push(w);
        }
    }
    windows
}

/// [`StorageFactory`] handed to `SessionOptions::default_storage_factory`.
#[derive(Clone)]
pub struct RamPieceStoreFactory {
    registry: Weak<RamPieceRegistry>,
}

impl StorageFactory for RamPieceStoreFactory {
    type Storage = RamPieceStore;

    fn create(
        &self,
        shared: &ManagedTorrentShared,
        metadata: &TorrentMetadata,
    ) -> anyhow::Result<Self::Storage> {
        let registry = self
            .registry
            .upgrade()
            .context("RamPieceRegistry dropped before session teardown")?;
        let edge_zone =
            registry.edge_zone(metadata.lengths().default_piece_length() as usize);
        let inner = Arc::new(RamPieceStoreInner {
            torrent_id: shared.id,
            lengths: Mutex::new(Some(*metadata.lengths())),
            file_infos: Mutex::new(Some(Arc::new(metadata.file_infos.clone()))),
            pieces: Mutex::new(HashMap::new()),
            global: registry.global.clone(),
            pool: registry.pool.clone(),
            edge_zone: AtomicUsize::new(edge_zone),
        });
        registry.register_store(shared.id, &inner);
        Ok(RamPieceStore {
            inner,
            registry,
        })
    }

    fn clone_box(&self) -> BoxStorageFactory {
        self.clone().boxed()
    }
}

#[cfg(test)]
mod tests;
