use std::{
    collections::VecDeque,
    io::SeekFrom,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    task::{Poll, Waker},
    time::Instant,
};

use anyhow::Context;
use dashmap::DashMap;

use librqbit_core::lengths::{CurrentPiece, Lengths, ValidPieceIndex};
use tokio::{
    io::{AsyncRead, AsyncSeek},
    sync::OwnedSemaphorePermit,
};
use tracing::{debug, trace};

use crate::{ManagedTorrent, file_info::FileInfo, storage::TorrentStorage};

use super::{ManagedTorrentHandle, TorrentMetadata};

type StreamId = usize;

// 32 mb lookahead by default.
pub const PER_STREAM_BUF_DEFAULT: u64 = 32 * 1024 * 1024;

/// Why a [`FileStream`] is open. Determines how the piece scheduler ranks this
/// stream's queue against the others (see [`TorrentStreams::iter_next_pieces`])
/// and whether its window is RAM-store pin-protected (see
/// [`TorrentStreams::active_piece_windows`]).
///
/// Mirrors the upstream tentacle streamer's `Kind` (design §3.3).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum StreamKind {
    /// A blocked seek target or a tail Cues read. Highest priority: its whole queue
    /// is enumerated before any [`StreamKind::Stream`] or [`StreamKind::Prefetch`]
    /// queue, and its window IS pin-protected so the reader never stalls mid-seek.
    Demand,
    /// The live playback HTTP-Range stream (the default). Middle priority,
    /// pin-protected.
    #[default]
    Stream,
    /// A background head/tail warm-up. Lowest priority (its queue is enumerated
    /// last) and NOT pin-protected: a `Prefetch` may be dropped wholesale under RAM
    /// pressure and re-pulled later without stalling real playback. Its head/tail
    /// coverage is instead handled by the RAM store's Edge protection.
    ///
    /// Today a `Prefetch` is merely demoted to the lowest tier and left unpinned; the
    /// stall-risk gate that pauses background prefetch when the real playback is at
    /// risk of stalling is a future `Streamer` / risk integration (design §3.3),
    /// not something `librqbit` applies yet.
    Prefetch,
}

impl StreamKind {
    /// Index into the `[Demand, Stream, Prefetch]` tier array used by
    /// [`TorrentStreams::iter_next_pieces`]. Lower = higher priority.
    fn tier_index(self) -> usize {
        match self {
            StreamKind::Demand => 0,
            StreamKind::Stream => 1,
            StreamKind::Prefetch => 2,
        }
    }
}

/// Tunable options for a [`FileStream`].
///
/// `readahead_bytes` is how far ahead of the current read position the piece scheduler
/// will keep queued. Lower it on memory-constrained hosts (e.g. Android) so multiple
/// concurrent streams fit inside a shared RAM budget.
///
/// `kind` selects the scheduling priority tier and pin behaviour — see [`StreamKind`].
///
/// `responsive` turns on the fast path from design §3.2: instead of waiting for the
/// full SHA-1 pass to complete, `poll_read` may serve whatever contiguous prefix of
/// the current piece has already arrived via
/// [`TorrentStorage::pread_available`]. See [`FileStream`] for the per-piece latch
/// that sits on top of this flag (it can only ever be lowered mid-piece, never
/// raised).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StreamOptions {
    pub readahead_bytes: u64,
    pub kind: StreamKind,
    pub responsive: bool,
}

impl Default for StreamOptions {
    fn default() -> Self {
        Self {
            readahead_bytes: PER_STREAM_BUF_DEFAULT,
            kind: StreamKind::Stream,
            responsive: false,
        }
    }
}

impl StreamOptions {
    /// Explicit constructor, so future options can be added without breaking callers
    /// that use `..Default::default()` today.
    ///
    /// Backward compatible: always a [`StreamKind::Stream`] and NOT responsive. Use
    /// [`Self::with_kind`] to open a [`StreamKind::Demand`] or [`StreamKind::Prefetch`]
    /// stream, and [`Self::with_options`] to enable `responsive`.
    pub const fn new(readahead_bytes: u64) -> Self {
        Self {
            readahead_bytes,
            kind: StreamKind::Stream,
            responsive: false,
        }
    }

    /// Like [`Self::new`], but also selects the stream's [`StreamKind`].
    ///
    /// Backward compatible: `responsive` stays `false`, matching every caller that
    /// pre-dates the responsive fast path.
    pub const fn with_kind(readahead_bytes: u64, kind: StreamKind) -> Self {
        Self {
            readahead_bytes,
            kind,
            responsive: false,
        }
    }

    /// Full constructor. Use this to turn on `responsive` (design §3.2), which lets
    /// [`FileStream::poll_read`] serve contiguous not-yet-verified bytes from a RAM
    /// store. See [`FileStream`] for the per-piece latch semantics.
    pub const fn with_options(
        readahead_bytes: u64,
        kind: StreamKind,
        responsive: bool,
    ) -> Self {
        Self {
            readahead_bytes,
            kind,
            responsive,
        }
    }
}

struct StreamState {
    file_id: usize,
    file_len: u64,
    file_abs_offset: u64,
    position: u64,
    waker: Option<Waker>,
    readahead_bytes: u64,
    kind: StreamKind,
    /// Whether this stream was opened with
    /// [`StreamOptions::responsive == true`]. Purely a scheduling hint: it lets
    /// [`TorrentStreams::wake_streams_for_piece_progress`] skip streams that
    /// can never take the fast path, so a strict reader is not woken on every
    /// chunk only to re-park. Mirrors [`FileStream::opts_responsive`].
    responsive: bool,
}

impl StreamState {
    fn current_piece(&self, lengths: &Lengths) -> Option<CurrentPiece> {
        lengths.compute_current_piece(self.position, self.file_abs_offset)
    }

    /// The half-open absolute piece range this stream currently needs:
    /// `start_piece..end_piece`, clamped to the file end and to the torrent's total
    /// piece count. `None` when the window is empty (or `default_piece_length == 0`,
    /// which cannot happen for a resolved torrent but is guarded defensively).
    ///
    /// `readahead_bytes == 0` makes `end == start`, so `end_piece == ceil(start/dpl)`.
    /// That is usually `start_piece`, giving an empty window — but when `position` is
    /// not piece-aligned, `ceil` rounds up to the NEXT piece, so the window is exactly
    /// the one piece the current read is in. That is intentional: even with zero
    /// readahead we still keep the in-progress piece queued so `poll_read` can finish
    /// it. Overflow is impossible via `saturating_add`.
    fn piece_window(&self, lengths: &Lengths) -> Option<std::ops::Range<u32>> {
        let dpl = lengths.default_piece_length();
        if dpl == 0 {
            return None;
        }
        let dpl = dpl as u64;
        let start = self.file_abs_offset + self.position;
        let end = start
            .saturating_add(self.readahead_bytes)
            .min(self.file_abs_offset + self.file_len);
        let start_piece = (start / dpl) as u32;
        let end_piece = end.div_ceil(dpl) as u32;
        if end_piece <= start_piece {
            return None;
        }
        // Clamp to the torrent: a stream near the end of the last file must not
        // enumerate pieces past the real final piece.
        let end_piece = end_piece.min(lengths.total_pieces());
        if end_piece <= start_piece {
            return None;
        }
        Some(start_piece..end_piece)
    }

    fn queue<'a>(&self, lengths: &'a Lengths) -> impl Iterator<Item = ValidPieceIndex> + use<'a> {
        let window = self.piece_window(lengths);
        window
            .into_iter()
            .flat_map(move |r| r)
            .filter_map(move |i| lengths.validate_piece_index(i))
    }

    fn set_readahead_bytes(&mut self, bytes: u64) {
        self.readahead_bytes = bytes;
    }

    fn set_kind(&mut self, kind: StreamKind) {
        self.kind = kind;
    }

    /// Builder-style position override (test construction only; production opens a
    /// fresh stream at position 0 via [`Self::from_options`]).
    #[cfg(test)]
    fn with_position(mut self, position: u64) -> Self {
        self.position = position;
        self
    }

    /// Build a fresh [`StreamState`] from open-time [`StreamOptions`]. Kept as a
    /// small pure function so tests can assert `opts.kind` propagation directly.
    fn from_options(file_id: usize, file_len: u64, file_abs_offset: u64, opts: StreamOptions) -> Self {
        Self {
            file_id,
            file_len,
            file_abs_offset,
            position: 0,
            waker: None,
            readahead_bytes: opts.readahead_bytes,
            kind: opts.kind,
            responsive: opts.responsive,
        }
    }
}

#[derive(Default)]
pub(crate) struct TorrentStreams {
    next_stream_id: AtomicUsize,
    streams: DashMap<StreamId, StreamState>,
}

impl TorrentStreams {
    fn next_id(&self) -> usize {
        self.next_stream_id.fetch_add(1, Ordering::Relaxed)
    }

    fn register_waker(&self, stream_id: StreamId, waker: Waker) {
        if let Some(mut s) = self.streams.get_mut(&stream_id) {
            let vm = s.value_mut();
            vm.waker = Some(waker);
        }
    }

    // Streams are ranked into priority tiers by [`StreamKind`] (design §3.3):
    // `Demand` (blocked seek / tail Cues) beats `Stream` (live playback) beats
    // `Prefetch` (background warm-up). Within a tier every active stream is still
    // shuffled and round-robined fairly via [`Interleave`], but tiers are chained
    // strictly in order, so a `Demand` queue is drained before a single `Stream`
    // piece is queued. `Prefetch` therefore only makes progress when nothing
    // higher-priority is waiting.
    //
    // Each stream's [`StreamState::queue`] borrows only `lengths`, never the
    // `DashMap` guard, so the per-stream iterators can be collected lazily: we hold
    // no shard lock across the returned iterator and allocate nothing but the
    // (tier-bucketed) iterator handles themselves.
    pub(crate) fn iter_next_pieces<'a>(
        &'a self,
        lengths: &'a Lengths,
    ) -> impl Iterator<Item = ValidPieceIndex> + 'a {
        struct Interleave<I> {
            all: VecDeque<I>,
        }

        impl<I: Iterator<Item = ValidPieceIndex>> Iterator for Interleave<I> {
            type Item = ValidPieceIndex;

            fn next(&mut self) -> Option<Self::Item> {
                while let Some(mut it) = self.all.pop_front() {
                    if let Some(piece) = it.next() {
                        self.all.push_back(it);
                        return Some(piece);
                    }
                }
                None
            }
        }

        // Bucket each active stream's lazy queue into its priority tier.
        let mut tiers: [Vec<_>; 3] = [Vec::new(), Vec::new(), Vec::new()];
        for s in self.streams.iter() {
            let s = s.value();
            let tier = s.kind.tier_index();
            tiers[tier].push(s.queue(lengths));
        }

        // Shuffle within a tier to decrease determinism and make queueing fairer.
        use rand::seq::SliceRandom;
        let mut rng = rand::rng();
        for tier in &mut tiers {
            tier.shuffle(&mut rng);
        }

        let [demand, stream, prefetch] = tiers;
        // Strict tier order: all Demand, then all Stream, then all Prefetch.
        Interleave { all: demand.into() }
            .chain(Interleave { all: stream.into() })
            .chain(Interleave { all: prefetch.into() })
    }

    pub(crate) fn wake_streams_on_piece_completed(
        &self,
        piece_id: ValidPieceIndex,
        lengths: &Lengths,
    ) {
        // Collect the wakers to fire while holding the DashMap shard guards,
        // then drop the guards and wake outside the loop. `Waker::wake` can
        // run arbitrary scheduler code that may itself touch the same
        // `TorrentStreams` (e.g. re-poll the stream it just woke); calling it
        // with a shard write guard still held risks a deadlock on a contended
        // shard.
        let mut to_wake: Vec<Waker> = Vec::new();
        for mut w in self.streams.iter_mut() {
            if w.value().current_piece(lengths).map(|p| p.id) == Some(piece_id)
                && let Some(waker) = w.value_mut().waker.take()
            {
                debug!(
                    stream_id = *w.key(),
                    piece_id = piece_id.get(),
                    "waking stream"
                );
                to_wake.push(waker);
            }
        }
        for waker in to_wake {
            waker.wake();
        }
    }

    /// Same shape as [`Self::wake_streams_on_piece_completed`], but fired after
    /// *any* chunk lands on the piece (not just the last one). This is what
    /// unblocks the `responsive` fast path (design §3.2): a stream parked in
    /// `poll_read` on a not-yet-verified piece re-checks
    /// [`TorrentStorage::pread_available`] and serves whatever contiguous
    /// prefix has arrived, so it must be woken per-chunk rather than waiting
    /// for the SHA-1 pass to complete.
    ///
    /// Strict (non-responsive) readers also wake up here, but re-park
    /// immediately because `have` is still `false` — their real wake is still
    /// the post-verification `wake_streams_on_piece_completed`, so this call
    /// only costs them one extra poll per chunk.
    pub(crate) fn wake_streams_for_piece_progress(
        &self,
        piece_id: ValidPieceIndex,
        lengths: &Lengths,
    ) {
        // Same shape as [`Self::wake_streams_on_piece_completed`]: take the
        // wakers out under the shard guards, then fire them after the guards
        // are dropped (see the comment there for why).
        let mut to_wake: Vec<Waker> = Vec::new();
        for mut w in self.streams.iter_mut() {
            let s = w.value();
            // A stream opened without `responsive` can never take the fast
            // path, so a mid-piece chunk is irrelevant to it — its real wake
            // is still the post-verification
            // [`Self::wake_streams_on_piece_completed`]. Skip it here to
            // avoid a pointless poll + immediate re-park per chunk.
            if !s.responsive {
                continue;
            }
            if s.current_piece(lengths).map(|p| p.id) == Some(piece_id)
                && let Some(waker) = w.value_mut().waker.take()
            {
                trace!(
                    stream_id = *w.key(),
                    piece_id = piece_id.get(),
                    "waking stream for piece progress"
                );
                to_wake.push(waker);
            }
        }
        for waker in to_wake {
            waker.wake();
        }
    }

    fn drop_stream(&self, stream_id: StreamId) -> Option<StreamState> {
        debug!(stream_id, "dropping stream");
        self.streams.remove(&stream_id).map(|s| s.1)
    }

    /// Whether no streams are currently open. Used to disarm the warm-up phase
    /// (design §3.5) when the last [`FileStream`] against this torrent closes,
    /// so the PEXChurn probe only runs while something is actively streaming.
    pub(crate) fn is_empty(&self) -> bool {
        self.streams.is_empty()
    }

    pub(crate) fn streamed_file_ids(&self) -> impl Iterator<Item = usize> + '_ {
        self.streams.iter().map(|s| s.value().file_id)
    }

    /// Absolute piece ranges every active stream currently needs.
    ///
    /// Used by the RAM store's eviction sweeper to build its "protected windows": the
    /// pieces an open stream is reading right now (plus one piece of backward slack for
    /// an in-progress `poll_read`) must never be dropped, or the reader stalls while it
    /// re-pulls them. Each [`StreamKind::Demand`] / [`StreamKind::Stream`] stream
    /// contributes `start_piece.saturating_sub(1)..end_piece` via
    /// [`StreamState::piece_window`], exactly matching the pieces
    /// [`Self::iter_next_pieces`] queues — so "protected" and "being pulled" agree.
    ///
    /// [`StreamKind::Prefetch`] streams are deliberately EXCLUDED: they carry no pin
    /// (design §3.3), so under RAM pressure their bytes may be evicted and re-pulled
    /// later without stalling real playback. Their head/tail coverage is handled by the
    /// RAM store's Edge protection instead. Only `Demand` and `Stream` are protected.
    ///
    /// An empty result means there is nothing pin-protected right now — the torrent is
    /// not streaming (`Paused` / `Initializing`), or only unpinned `Prefetch` streams
    /// are open. Whether head/tail bytes are Edge-protected regardless is decided
    /// independently by the caller's `RamPieceRegistry`. Callers treat empty as "no
    /// stream-window protection", not necessarily "nothing at all is being read".
    pub(crate) fn active_piece_windows(&self, lengths: &Lengths) -> Vec<std::ops::Range<u32>> {
        let mut ranges = Vec::new();
        for s in self.streams.iter() {
            let s = s.value();
            if s.kind == StreamKind::Prefetch {
                // No pin for background prefetch (see doc comment above).
                continue;
            }
            let Some(window) = s.piece_window(lengths) else {
                continue;
            };
            let start_piece = window.start;
            let end_piece = window.end;
            // One piece of backward slack: `poll_read` may still be mid-read on the
            // piece just before `start_piece`, so protect it from a concurrent evict.
            let lo = start_piece.saturating_sub(1);
            ranges.push(lo..end_piece);
        }
        ranges
    }
}

pub struct FileStream {
    torrent: ManagedTorrentHandle,
    metadata: Arc<TorrentMetadata>,
    streams: Arc<TorrentStreams>,
    stream_id: usize,
    file_id: usize,
    position: u64,

    // file params
    file_len: u64,
    file_torrent_abs_offset: u64,

    _blocking_permit: OwnedSemaphorePermit,

    /// Whether the caller opened this stream with
    /// [`StreamOptions::responsive == true`] (design §3.2). Without this the
    /// per-piece latch below never lets `poll_read` take the fast path, no
    /// matter what [`ManagedTorrent::is_responsive_allowed`] says.
    opts_responsive: bool,
    /// The piece id the current latch applies to (`None` until the first
    /// `poll_read` after open or after a `start_seek`). Reset on seek so the
    /// fresh [`Shield`][crate::torrent_state::ManagedTorrent] state is picked
    /// up immediately instead of inheriting the previous position's latch.
    mode_piece: Option<u32>,
    /// The latched answer for [`Self::mode_piece`]. Set once on entry into the
    /// piece (from `opts_responsive && torrent.is_responsive_allowed()`), then
    /// only ever lowered mid-piece: a fast-path recovery has to wait for the
    /// next piece boundary (or a seek) so a single piece never flip-flops
    /// between STRICT and FAST.
    piece_responsive: bool,
    /// Bookkeeping for the *chimera* hazard (design §3.2 / BLOCKER): when the
    /// responsive fast path hands out `Some(n > 0)` bytes from a not-yet
    /// verified piece, we record `(piece_id, corruption_seq_before)` here,
    /// where `corruption_seq_before` is `current_corruption_seq() + 1` — i.e.
    /// the seq the *next* `record_broken_piece` call will assign. On every
    /// subsequent `poll_read` inside the same piece we re-check whether that
    /// piece has since been found corrupt (or demoted mid-piece to STRICT).
    /// If so, we return [`std::io::ErrorKind::InvalidData`] instead of
    /// concatenating the re-pulled tail onto a head we now know is bad — the
    /// HTTP layer surfaces the error and the player re-requests the range from
    /// a clean state.
    ///
    /// Reset to `None` on a piece boundary (`current.id != pid`) or on a
    /// `start_seek`: an unverified read only taints the piece it came from.
    ///
    /// `None` also means “we have not returned any unverified byte yet”, in
    /// which case a corruption is harmless — the stream has nothing to undo.
    unverified_read: Option<(u32, u64)>,
}

macro_rules! map_io_err {
    ($e:expr) => {
        $e.map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))
    };
}

macro_rules! poll_try_io {
    ($e:expr) => {{
        let e = map_io_err!($e);
        match e {
            Ok(r) => r,
            Err(e) => {
                debug!("stream error {e:#}");
                return Poll::Ready(Err(e));
            }
        }
    }};
}

/// Update the per-piece `responsive` latch (design §3.2 / §3.3).
///
/// Called once per `poll_read` with the current piece id (`pid`) and the
/// answer `shield_ok` the torrent-level flag gives us *right now*. Split out
/// as a free function so it can be unit-tested without spinning up a real
/// torrent.
///
/// - Entering a NEW piece (including the first poll after open or after a
///   seek): latch `shield_ok`.
/// - Staying in the same piece and the shield has since demoted us
///   (`shield_ok == false`): lower the latch immediately (STRICT wins on
///   the affected piece).
/// - Staying in the same piece and the shield has since re-promoted us
///   (`shield_ok == true` but we already latched `false`): keep the latch
///   as-is. Promotion only takes effect at the next piece boundary (or on a
///   seek), so a single piece never flip-flops between FAST and STRICT.
fn update_responsive_latch(
    mode_piece: &mut Option<u32>,
    piece_responsive: &mut bool,
    shield_ok: bool,
    pid: u32,
) {
    if *mode_piece != Some(pid) {
        *mode_piece = Some(pid);
        *piece_responsive = shield_ok;
    } else if !shield_ok {
        *piece_responsive = false;
    }
}

impl AsyncRead for FileStream {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        tbuf: &mut tokio::io::ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        // if the file is over, return 0
        if self.position == self.file_len {
            debug!(
                stream_id = self.stream_id,
                file_id = self.file_id,
                "stream completed, EOF"
            );
            return Poll::Ready(Ok(()));
        }

        let current = poll_try_io!(
            self.metadata
                .lengths()
                .compute_current_piece(self.position, self.file_torrent_abs_offset)
                .context("invalid position")
        );

        let pid = current.id.get();
        let this = self.as_mut().get_mut();

        // Crossed into a new piece since the last poll (or a seek landed us
        // somewhere else): drop the unverified-read taint. It only applies to
        // the piece the bytes came from.
        if this.unverified_read.is_some_and(|(p, _)| p != pid) {
            this.unverified_read = None;
        }

        // Latch the `responsive` decision for this piece. Tiramisu's
        // `AdaptiveShield` (design §3.2) flips the torrent-wide flag when a
        // piece fails SHA-1; we pin the answer per-piece so a single piece
        // never flip-flops between FAST and STRICT mid-read.
        //
        // - Entering a NEW piece (including the first poll after open or
        //   after a seek): latch whatever the shield says *right now*.
        // - Staying in the same piece and the shield has since demoted us:
        //   lower the latch immediately (STRICT wins on the affected piece).
        // - Staying in the same piece and the shield has since re-promoted
        //   us: keep the latch as-is. Promotion only takes effect at the
        //   next piece boundary (or a seek), so one bad piece always finishes
        //   STRICT even if the shield recovers mid-piece.
        let shield_ok = this.opts_responsive && this.torrent.is_responsive_allowed();
        update_responsive_latch(&mut this.mode_piece, &mut this.piece_responsive, shield_ok, pid);

        // if the piece is not there, register to wake when it is
        // check if we have the piece for real
        //
        // NB: the waker MUST be registered before we consult the responsive
        // fast path below, otherwise a chunk landing between our `have`
        // check and our `pread_available` call would find no waker and the
        // stream would sleep forever (classic lost wakeup).
        let have = poll_try_io!(this.torrent.with_chunk_tracker(|ct| {
            let have = ct.get_have_pieces().as_slice()[pid as usize];
            if !have {
                this.streams
                    .register_waker(this.stream_id, cx.waker().clone());
            }
            have
        }));

        // Chimera guard (BLOCKER / MED-1): if we already handed out bytes
        // from this piece via the fast path and it has *since* gone bad, we
        // must not stitch more bytes onto the ones we served. Surface
        // `InvalidData` so the HTTP layer drops the connection and the player
        // re-requests the range from a clean state.
        //
        // Two independent triggers:
        //   1. The piece failed SHA-1 after we started reading it (`broken == true`,
        //      `record_broken_piece` bumped the seq past our snapshot). This
        //      aborts even if `have == true` (a re-pull has finished), because the
        //      head bytes we already served came from the old corrupt copy and
        //      must not be stitched to a fresh tail.
        //   2. The shield demoted to STRICT mid-read (`!this.piece_responsive`),
        //      BUT only if `!have`. If the piece has already passed SHA-1
        //      (`have == true`), the bytes we served were identical to the
        //      verified copy — no chimera can occur, so demotion caused by a
        //      different piece's failure must not abort a piece that is already
        //      verified.
        //
        // Only fires when `unverified_read` is `Some`: if we have not served
        // any unverified byte yet, the corruption costs us nothing and the
        // re-pull is handled silently below.
        if let Some((up, since_seq)) = this.unverified_read {
            debug_assert_eq!(up, pid, "unverified_read must be reset on piece boundary");
            let broken = this
                .torrent
                .shared
                .was_piece_broken_since(pid, since_seq);
            if broken || (!this.piece_responsive && !have) {
                debug!(
                    stream_id = this.stream_id,
                    file_id = this.file_id,
                    piece_id = pid,
                    broken,
                    have,
                    piece_responsive = this.piece_responsive,
                    "piece corrupted mid-stream after unverified read, aborting"
                );
                return Poll::Ready(Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    format!("piece {pid} corrupted mid-stream"),
                )));
            }
        }

        // Both branches below copy `bytes_to_read` bytes into `tbuf`; a zero
        // length copy is a legal EOF-ish no-op but must not be turned into a
        // `Pending` (tokio's `ReadBuf` contract: returning `Pending` with an
        // empty buffer risks a spin). Compute the count and bail out on zero
        // *before* the `!have && !piece_responsive` park below so a zero-byte
        // read never has to wait on a chunk that could not help it anyway.
        let bytes_to_read: usize = poll_try_io!(
            (tbuf.initialize_unfilled().len() as u64)
                .min(current.piece_remaining as u64)
                .min(this.file_len - this.position)
                .try_into()
        );
        if bytes_to_read == 0 {
            return Poll::Ready(Ok(()));
        }

        if !have && !this.piece_responsive {
            debug!(stream_id = this.stream_id, file_id = this.file_id, piece_id = %current.id, "poll pending, not have");
            return Poll::Pending;
        }

        if have {
            // actually stream the piece
            let buf = tbuf.initialize_unfilled();
            let buf = &mut buf[..bytes_to_read];

            let start = Instant::now();
            // NB: deliberately NOT using `poll_try_io!` here — we need to
            // inspect the error to distinguish a real storage failure from a
            // lost race against an eviction (see below). The double `Result`
            // shape matches the original `poll_try_io!(poll_try_io!(...))`:
            // outer = `with_storage_and_file` state lookup, inner = the read.
            let read_result = this.torrent.shared.spawner.block_in_place(|| {
                this.torrent.with_storage_and_file(
                    this.file_id,
                    |files, _fi| {
                        files.pread_exact(this.file_id, this.position, buf)?;
                        Ok::<_, anyhow::Error>(())
                    },
                    &this.metadata,
                )
            });
            // Flatten the double `Result`: the outer comes from
            // `with_storage_and_file`'s own state lookup, the inner from the
            // read. If the outer state lookup failed (e.g. invalid state), we
            // must error immediately rather than masquerading as an eviction.
            let (read_result, is_state_err) = match read_result {
                Ok(Ok(())) => (Ok(()), false),
                Ok(Err(e)) => (Err(std::io::Error::new(
                    std::io::ErrorKind::Other,
                    format!("{e:#}"),
                )), false),
                Err(e) => (Err(std::io::Error::new(
                    std::io::ErrorKind::Other,
                    format!("{e:#}"),
                )), true),
            };

            // TOCTOU vs eviction (MED): `pread_exact` may have failed because
            // a concurrent [`ManagedTorrent::mark_piece_evicted`] (or a RAM
            // store's StrandedPartials sweep) dropped the piece's bytes
            // between our `have` check and the read. Re-check `have` before
            // giving up: if the piece is no longer marked had, we just lost a
            // race, not the data — park and wait for the re-pull instead of
            // killing the stream (a `Prefetch` stream in particular must not
            // die just because its bytes were reclaimed). State errors fail immediately.
            if let Err(err) = read_result {
                if is_state_err {
                    debug!("storage state error {err:#}");
                    return Poll::Ready(Err(err));
                }
                let still_have = this
                    .torrent
                    .with_chunk_tracker(|ct| {
                        ct.get_have_pieces().as_slice()[pid as usize]
                    })
                    .unwrap_or(false);
                if !still_have {
                    debug!(
                        stream_id = this.stream_id,
                        file_id = this.file_id,
                        piece_id = pid,
                        error = ?err,
                        "pread_exact raced an eviction, re-parking"
                    );
                    this.streams
                        .register_waker(this.stream_id, cx.waker().clone());
                    return Poll::Pending;
                }
                let io_err =
                    std::io::Error::new(std::io::ErrorKind::Other, format!("{err:#}"));
                debug!("stream error {io_err:#}");
                return Poll::Ready(Err(io_err));
            }

            trace!(
                buflen = bytes_to_read,
                stream_id = this.stream_id,
                file_id = this.file_id,
                read_time = ?start.elapsed(),
                "will write bytes"
            );

            this.advance(bytes_to_read as u64);
            tbuf.advance(bytes_to_read);

            return Poll::Ready(Ok(()));
        }

        // Not have, but `piece_responsive` is on: the RAM store has not
        // finished SHA-1 on this piece yet, but it may already be holding
        // contiguous bytes we can serve. Ask it how many bytes are
        // available at the current position and copy them out in one
        // storage-locked pass, so the eviction / hash-failure races that a
        // two-step `readable_run` + `pread_exact` would be open to cannot
        // bite us here.
        let buf = tbuf.initialize_unfilled();
        let buf = &mut buf[..bytes_to_read];

        // Snapshot the corruption seq BEFORE the read: if a hash failure
        // lands after this point, `was_piece_broken_since` will catch it on
        // the next poll.
        //
        // We snapshot `current_corruption_seq() + 1` (not the raw value) so
        // the chimera guard only fires on corruptions that happen STRICTLY
        // AFTER this read. `was_piece_broken_since` is inclusive
        // (`seq >= since_seq`), so passing the raw value would also match a
        // break that had already been recorded before this read started —
        // which would systematically abort the first post-corruption FAST
        // re-read of the same piece (the piece the shield has *not* yet
        // demoted) even though its bytes came from a fresh, valid pull.
        let seq_before = this
            .torrent
            .shared
            .current_corruption_seq()
            .saturating_add(1);
        let read = poll_try_io!(poll_try_io!(this.torrent.shared.spawner.block_in_place(
            || {
                this.torrent.with_storage_and_file(
                    this.file_id,
                    |files, _fi| {
                        files.pread_available(
                            this.file_id,
                            this.position,
                            buf,
                        )
                    },
                    &this.metadata,
                )
            }
        )));

        match read {
            Some(n) if n > 0 => {
                // We just handed out unverified bytes. Remember the piece and
                // the corruption seq that was current before the read, so a
                // later `record_broken_piece` on this piece is caught (see the
                // chimera guard above). Only set on the first unverified byte
                // of the piece; subsequent reads refresh nothing (the guard
                // stays anchored to the first served byte's snapshot).
                if this.unverified_read.is_none() {
                    this.unverified_read = Some((pid, seq_before));
                }
                trace!(
                    bytes = n,
                    stream_id = this.stream_id,
                    file_id = this.file_id,
                    piece_id = %current.id,
                    "responsive fast path served bytes before SHA-1 completion"
                );
                this.advance(n as u64);
                tbuf.advance(n);
                Poll::Ready(Ok(()))
            }
            // `Some(0)` = the piece is resident but no bytes at this offset
            // have arrived yet; `None` = this storage backend cannot answer
            // the question (e.g. a plain filesystem). In both cases the waker
            // was already registered above, so the next chunk landing on this
            // piece (see `wake_streams_for_piece_progress`) will re-poll us.
            Some(_) | None => {
                trace!(
                    stream_id = this.stream_id,
                    file_id = this.file_id,
                    piece_id = %current.id,
                    "responsive fast path has nothing to serve yet, re-parking"
                );
                Poll::Pending
            }
        }
    }
}

impl AsyncSeek for FileStream {
    fn start_seek(
        mut self: std::pin::Pin<&mut Self>,
        position: std::io::SeekFrom,
    ) -> std::io::Result<()> {
        let end_i64 = map_io_err!(TryInto::<i64>::try_into(self.file_len))?;
        let new_pos: i64 = match position {
            SeekFrom::Start(s) => map_io_err!(s.try_into())?,
            SeekFrom::End(e) => map_io_err!(TryInto::<i64>::try_into(self.file_len))? + e,
            SeekFrom::Current(o) => map_io_err!(TryInto::<i64>::try_into(self.position))? + o,
        };

        if new_pos < 0 || new_pos > end_i64 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                anyhow::anyhow!("invalid seek"),
            ));
        }

        self.as_mut().set_position(map_io_err!(new_pos.try_into())?);
        // Reset the per-piece responsive latch on seek: the new position may be
        // in a different piece whose shield state has changed since the old one
        // was latched. Without this a seek into a piece we have never polled
        // would inherit the previous position's decision, and a seek backwards
        // into the same piece would keep the demotion we already served past.
        self.mode_piece = None;
        self.piece_responsive = false;
        // Same reasoning for the chimera guard: the unverified bytes we may
        // have handed out belonged to the old position's piece, not to
        // wherever we just seeked to.
        self.unverified_read = None;
        debug!(stream_id = self.stream_id, position = self.position, "seek");
        Ok(())
    }

    fn poll_complete(
        self: std::pin::Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
    ) -> Poll<std::io::Result<u64>> {
        Poll::Ready(Ok(self.position))
    }
}

impl Drop for FileStream {
    fn drop(&mut self) {
        self.streams.drop_stream(self.stream_id);
        // BLOCKER 3: disarm the warm-up phase once the last stream is gone so
        // the PEXChurn probe does not churn peers while nothing is streaming
        // (outside warm-up every peer is useful enough to keep).
        if self.streams.is_empty() {
            self.torrent.set_warmup_active(false);
        }
    }
}

impl ManagedTorrent {
    fn with_storage_and_file<F, R>(
        &self,
        file_id: usize,
        f: F,
        metadata: &TorrentMetadata,
    ) -> anyhow::Result<R>
    where
        F: FnOnce(&dyn TorrentStorage, &FileInfo) -> R,
    {
        self.with_state(|s| {
            let files = match s {
                crate::ManagedTorrentState::Paused(p) => &*p.files,
                crate::ManagedTorrentState::Live(l) => &*l.files,
                s => anyhow::bail!("with_storage_and_file: invalid state: {}", s.name()),
            };
            let fi = metadata.file_infos.get(file_id).context("invalid file")?;
            Ok(f(files, fi))
        })
    }

    fn streams(&self) -> anyhow::Result<Arc<TorrentStreams>> {
        self.with_state(|s| match s {
            crate::ManagedTorrentState::Paused(p) => Ok(p.streams.clone()),
            crate::ManagedTorrentState::Live(l) => Ok(l.streams.clone()),
            s => anyhow::bail!("streams: invalid state {}", s.name()),
        })
    }

    fn maybe_reconnect_needed_peers_for_file(&self, file_id: usize) -> bool {
        // If we have the full file, don't bother.
        if self.is_file_finished(file_id) {
            return false;
        }
        self.with_state(|state| {
            if let crate::ManagedTorrentState::Live(l) = &state {
                l.reconnect_all_not_needed_peers();
            }
        });
        true
    }

    fn is_file_finished(&self, file_id: usize) -> bool {
        let metadata = self.metadata.load();
        let metadata = match metadata.as_ref() {
            Some(r) => r,
            None => return false,
        };
        // TODO: would be nice to remove locking
        self.with_chunk_tracker(|ct| ct.is_file_finished(&metadata.file_infos[file_id]))
            .unwrap_or(false)
    }

    pub async fn stream(self: Arc<Self>, file_id: usize) -> anyhow::Result<FileStream> {
        self.stream_with_options(file_id, StreamOptions::default())
            .await
    }

    /// Like [`Self::stream`], but with caller-chosen options.
    ///
    /// `opts.readahead_bytes` bounds how far ahead of the current read position this
    /// stream will queue pieces. `0` is legal: on a piece-aligned position the window
    /// is empty (nothing extra is queued), but on a non-aligned position it still
    /// enumerates the single piece the current read is in — see
    /// [`StreamState::piece_window`] for the exact `ceil` rule. Either way an
    /// in-progress read can always finish.
    pub async fn stream_with_options(
        self: Arc<Self>,
        file_id: usize,
        opts: StreamOptions,
    ) -> anyhow::Result<FileStream> {
        // Streams need live or paused state, so wait out the initial check
        // of existing data instead of failing while it runs.
        self.wait_until_initialized().await?;
        let metadata = self
            .metadata
            .load_full()
            .context("torrent metadata is not resolved")?;
        let (fd_len, fd_offset) = self.with_storage_and_file(
            file_id,
            |_fd, fi| (fi.len, fi.offset_in_torrent),
            &metadata,
        )?;
        let streams = self.streams()?;
        let blocking_permit = self.shared().spawner.semaphore().acquire_owned().await?;
        let s = FileStream {
            stream_id: streams.next_id(),
            streams: streams.clone(),
            file_id,
            position: 0,

            file_len: fd_len,
            file_torrent_abs_offset: fd_offset,
            _blocking_permit: blocking_permit,
            torrent: self,
            metadata,
            opts_responsive: opts.responsive,
            mode_piece: None,
            piece_responsive: false,
            unverified_read: None,
        };
        s.torrent.maybe_reconnect_needed_peers_for_file(file_id);
        streams.streams.insert(
            s.stream_id,
            StreamState::from_options(file_id, fd_len, fd_offset, opts),
        );

        // BLOCKER 3: arm the warm-up phase (design §3.5) for the duration of
        // this stream so the PEXChurn 3s probe runs during cold-start. Disarmed
        // in [`FileStream::Drop`] when the last stream closes.
        s.torrent.set_warmup_active(true);

        debug!(stream_id = s.stream_id, file_id, "started stream");

        Ok(s)
    }

    /// Piece ranges every active stream currently needs (see
    /// [`TorrentStreams::active_piece_windows`]). An empty result means there is
    /// nothing pin-protected right now — no pin-target `Stream` / `Demand` window:
    /// non-streaming, or `Prefetch` only. Whether head/tail bytes are Edge-protected
    /// regardless is decided independently by the caller's `RamPieceRegistry`.
    ///
    /// Called by the RAM store's sweeper through `handle.active_stream_piece_windows()`.
    pub fn active_stream_piece_windows(&self) -> Vec<std::ops::Range<u32>> {
        let Ok(streams) = self.streams() else {
            return Vec::new();
        };
        let metadata = match self.metadata.load_full() {
            Some(m) => m,
            None => return Vec::new(),
        };
        let lengths = metadata.lengths();
        streams.active_piece_windows(lengths)
    }

    /// Whether a piece is busy (in-flight or being SHA-1 hash-checked) and must not
    /// have its backing bytes dropped by the RAM store's StrandedPartials sweep.
    /// See [`TorrentStateLive::is_piece_busy`].
    pub fn is_piece_busy(&self, piece_id: u32) -> bool {
        // NB: this uses the raw `self.locked.read()`, not `TorrentStateLive::
        // lock_read(label)` — the latter is only reachable *through* a live
        // state, and here we may not even be Live (Paused / Initializing). The
        // instrumented wrapper would also deadlock if called from inside a
        // `lock_read` guard, which the caller of this free function must not.
        let g = self.locked.read();
        match &g.state {
            crate::ManagedTorrentState::Live(l) => {
                // Clone the Arc and drop our read guard first: the inner call takes the
                // live state's own write lock (self-deadlock otherwise).
                let live = l.clone();
                drop(g);
                live.is_piece_busy(piece_id)
            }
            // A paused torrent has no peers and nothing in flight, so nothing is busy.
            crate::ManagedTorrentState::Paused(_) => false,
            _ => false,
        }
    }

    /// Reclaim an unfinished piece's bytes: clear its stale chunk-status bits without
    /// losing the download (which stays re-acquirable via the stream window).
    /// Returns `Ok(true)` when the partial was cleared. See
    /// [`TorrentStateLive::evict_partial_piece`].
    pub fn evict_partial_piece(&self, piece_id: u32) -> anyhow::Result<bool> {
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
            crate::ManagedTorrentState::Live(l) => {
                let live = l.clone();
                drop(g);
                live.evict_partial_piece(valid)
            }
            crate::ManagedTorrentState::Paused(_) => {
                // Paused mutates in place: drop the read guard, then re-check under a
                // write lock (RwLock is not re-entrant).
                drop(g);
                let mut wg = self.locked.write();
                match &mut wg.state {
                    crate::ManagedTorrentState::Paused(p) => p.evict_partial_piece(valid),
                    _ => Ok(false),
                }
            }
            _ => Ok(false),
        }
    }
}

impl FileStream {
    pub fn position(&self) -> u64 {
        self.position
    }

    /// Dynamically adjust this stream's readahead window.
    ///
    /// Takes effect on the next `queue()` call (i.e. on the next scheduler pass), not
    /// retroactively: pieces already queued stay queued.
    pub fn set_readahead_bytes(&self, bytes: u64) {
        if let Some(mut s) = self.streams.streams.get_mut(&self.stream_id) {
            s.value_mut().set_readahead_bytes(bytes);
        }
    }

    /// Dynamically change this stream's [`StreamKind`] (priority tier + pin).
    ///
    /// Lets a consumer promote a stream after the fact — e.g. a `Prefetch` warm-up
    /// that the player later blocks on can be promoted to `Demand` to jump the queue
    /// and gain pin protection. Takes effect on the next scheduler pass, not
    /// retroactively: pieces already queued stay queued.
    pub fn set_kind(&self, kind: StreamKind) {
        if let Some(mut s) = self.streams.streams.get_mut(&self.stream_id) {
            s.value_mut().set_kind(kind);
        }
    }

    fn advance(&mut self, diff: u64) {
        self.set_position(self.position + diff)
    }

    fn set_position(&mut self, new_pos: u64) {
        self.position = new_pos;
        self.streams
            .streams
            .get_mut(&self.stream_id)
            .unwrap()
            .value_mut()
            .position = new_pos;
    }

    pub fn len(&self) -> u64 {
        self.file_len
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use librqbit_core::lengths::Lengths;

    /// File length used by every test stream: 10 pieces of 16 KiB = the full torrent
    /// for `make_lengths(10, 16384)`, keeping `piece_window` clamping consistent.
    const FILE_LEN: u64 = 16384 * 10;

    fn make_lengths(num_pieces: u32, piece_len: u32) -> Lengths {
        Lengths::new(piece_len as u64 * num_pieces as u64, piece_len).unwrap()
    }

    // === Phase 3A: per-piece responsive latch (design §3.2 / §3.3) ===
    //
    // `update_responsive_latch` is the whole policy, so it gets exhaustive
    // coverage here instead of behind a live torrent that would make every
    // branch take a separate integration test to reach.

    fn latch_current(mode_piece: Option<u32>, piece_responsive: bool) -> (Option<u32>, bool) {
        (mode_piece, piece_responsive)
    }

    #[test]
    fn responsive_latch_first_poll_latches_current_shield_state() {
        // First ever poll: `mode_piece` is `None`, so the latch takes whatever
        // the shield says right now. FAST stays FAST, STRICT stays STRICT.
        let (mp, pr) = latch_current(None, false);
        let (mp, pr) = {
            let mut mp = mp;
            let mut pr = pr;
            update_responsive_latch(&mut mp, &mut pr, true, 0);
            (mp, pr)
        };
        assert_eq!(mp, Some(0));
        assert!(pr, "first poll with shield=FAST must latch FAST");

        let (mp, pr) = latch_current(None, false);
        let (mp, pr) = {
            let mut mp = mp;
            let mut pr = pr;
            update_responsive_latch(&mut mp, &mut pr, false, 0);
            (mp, pr)
        };
        assert_eq!(mp, Some(0));
        assert!(!pr, "first poll with shield=STRICT must latch STRICT");
    }

    #[test]
    fn responsive_latch_demotes_immediately_mid_piece() {
        // Same piece, shield flipped to STRICT after we entered it: the
        // affected piece must switch to STRICT without waiting for the next
        // piece boundary, otherwise we keep handing out bytes from a piece we
        // now know is bad.
        let mut mp = Some(2);
        let mut pr = true;
        update_responsive_latch(&mut mp, &mut pr, false, 2);
        assert_eq!(mp, Some(2));
        assert!(!pr, "mid-piece demotion to STRICT must apply immediately");
    }

    #[test]
    fn responsive_latch_does_not_promote_mid_piece() {
        // Same piece, shield recovered to FAST after we entered under STRICT:
        // stay STRICT until the next piece boundary or a seek. This is the
        // "ピース単位で responsive 判定を固定" rule from design §3.2 — a single
        // piece must never flip-flop between FAST and STRICT.
        let mut mp = Some(2);
        let mut pr = false;
        update_responsive_latch(&mut mp, &mut pr, true, 2);
        assert_eq!(mp, Some(2));
        assert!(!pr, "mid-piece promotion to FAST must NOT take effect");
    }

    #[test]
    fn responsive_latch_re_latches_on_piece_boundary() {
        // Cross into the next piece: re-latch to the current shield state,
        // which is how a STRICT piece hands over to a FAST one.
        let mut mp = Some(2);
        let mut pr = false;
        update_responsive_latch(&mut mp, &mut pr, true, 3);
        assert_eq!(mp, Some(3));
        assert!(pr, "entering a new piece re-latches FAST when shield allows");

        // And back the other way: FAST piece -> STRICT piece.
        let mut mp = Some(2);
        let mut pr = true;
        update_responsive_latch(&mut mp, &mut pr, false, 3);
        assert_eq!(mp, Some(3));
        assert!(!pr);
    }

    // === Phase 3A: StreamOptions::with_options ===

    #[test]
    fn stream_options_with_options_sets_responsive() {
        let o = StreamOptions::with_options(1234, StreamKind::Demand, true);
        assert_eq!(o.readahead_bytes, 1234);
        assert_eq!(o.kind, StreamKind::Demand);
        assert!(o.responsive);

        let o = StreamOptions::with_options(1234, StreamKind::Stream, false);
        assert!(!o.responsive);
    }

    #[test]
    fn stream_options_new_and_with_kind_stay_unresponsive() {
        // Backward compat: every caller that pre-dates the responsive fast
        // path keeps the old behaviour (no fast path).
        assert!(!StreamOptions::default().responsive);
        assert!(!StreamOptions::new(0).responsive);
        assert!(!StreamOptions::with_kind(0, StreamKind::Prefetch).responsive);

        // `with_options` is const-evaluable (needed for a `static`).
        const O: StreamOptions = StreamOptions::with_options(0, StreamKind::Stream, true);
        assert!(O.responsive);
    }

    // === Phase 3A: wake_streams_for_piece_progress ===
    //
    // This is the trigger that unblocks the responsive fast path when a chunk
    // lands on the piece the stream is parked on. Without it a stream in the
    // `Some(0) -> Pending` branch would sleep forever.

    #[test]
    fn wake_for_piece_progress_wakes_only_streams_on_that_piece() {
        use std::sync::{Arc, atomic::{AtomicUsize, Ordering}};
        use std::task::Wake;

        // Two streams, each parked on a different piece. Waking piece 0 must
        // fire stream A's waker and leave stream B's untouched.
        let l = make_lengths(4, 16384);
        let streams = TorrentStreams::default();

        struct CountingWaker(Arc<AtomicUsize>);
        impl Wake for CountingWaker {
            fn wake(self: Arc<Self>) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
            fn wake_by_ref(self: &Arc<Self>) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
        }

        let wakes_a = Arc::new(AtomicUsize::new(0));
        let wakes_b = Arc::new(AtomicUsize::new(0));

        // Both streams are opened with `responsive: true`: the per-chunk wake
        // only targets responsive readers (strict readers re-park immediately
        // and get their real wake from `wake_streams_on_piece_completed`).
        let id_a = insert_stream_with_responsive(&streams, 0, 16384, true); // wants piece 0
        let id_b = insert_stream_with_responsive(&streams, 16384, 16384, true); // wants piece 1

        streams.register_waker(id_a, Waker::from(Arc::new(CountingWaker(wakes_a.clone()))));
        streams.register_waker(id_b, Waker::from(Arc::new(CountingWaker(wakes_b.clone()))));

        // A chunk lands on piece 0.
        let piece0 = l.validate_piece_index(0).unwrap();
        streams.wake_streams_for_piece_progress(piece0, &l);

        assert_eq!(wakes_a.load(Ordering::SeqCst), 1, "stream parked on piece 0 must wake");
        assert_eq!(wakes_b.load(Ordering::SeqCst), 0, "stream parked on piece 1 must NOT wake");

        // The waker is taken (consumed) after firing, so a second wake for
        // the same piece is a no-op until the stream re-registers.
        streams.wake_streams_for_piece_progress(piece0, &l);
        assert_eq!(wakes_a.load(Ordering::SeqCst), 1, "waker must be consumed on first fire");

        // A chunk lands on piece 1: now B fires, A stays at 1.
        let piece1 = l.validate_piece_index(1).unwrap();
        streams.wake_streams_for_piece_progress(piece1, &l);
        assert_eq!(wakes_a.load(Ordering::SeqCst), 1);
        assert_eq!(wakes_b.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn wake_for_piece_progress_matches_wake_on_completed_semantics() {
        use std::sync::{Arc, atomic::{AtomicUsize, Ordering}};
        use std::task::Wake;

        // Same stream, same piece: both the per-chunk and the per-completed
        // wake must hit it. The per-chunk one is what unblocks responsive
        // readers mid-piece; the per-completed one is what unblocks strict
        // readers after SHA-1. A responsive stream should be wakeable by either.
        let l = make_lengths(4, 16384);
        let streams = TorrentStreams::default();

        struct CountingWaker(Arc<AtomicUsize>);
        impl Wake for CountingWaker {
            fn wake(self: Arc<Self>) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
            fn wake_by_ref(self: &Arc<Self>) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
        }

        let wakes = Arc::new(AtomicUsize::new(0));
        let id = insert_stream_with_responsive(&streams, 0, 16384, true);
        streams.register_waker(id, Waker::from(Arc::new(CountingWaker(wakes.clone()))));

        let piece0 = l.validate_piece_index(0).unwrap();
        streams.wake_streams_for_piece_progress(piece0, &l);
        assert_eq!(wakes.load(Ordering::SeqCst), 1, "per-chunk wake must fire");

        // Re-register (the stream re-polls and parks again) then fire the
        // post-verification wake. Both must reach the same stream.
        streams.register_waker(id, Waker::from(Arc::new(CountingWaker(wakes.clone()))));
        streams.wake_streams_on_piece_completed(piece0, &l);
        assert_eq!(wakes.load(Ordering::SeqCst), 2, "post-verification wake must also fire");
    }

    /// A stream spanning the whole torrent (file_abs_offset 0, file_len = total).
    /// `position`/`readahead` are in bytes; piece window derived via [`StreamState::piece_window`].
    fn make_state(lengths: &Lengths, position: u64, readahead: u64) -> StreamState {
        StreamState::from_options(
            0,
            lengths.total_length(),
            0,
            StreamOptions::with_kind(readahead, StreamKind::Stream),
        )
        .with_position(position)
    }

    /// Insert a stream of a given kind into `streams`, returning its id. The stream
    /// spans the whole torrent so `position`/`readahead` map cleanly to piece ids.
    fn insert_stream(
        streams: &TorrentStreams,
        kind: StreamKind,
        position: u64,
        readahead: u64,
    ) -> usize {
        insert_stream_at(streams, kind, 0, position, readahead)
    }

    /// Like [`insert_stream`], but the file starts at `abs_offset` with its own
    /// `file_len`, for windows that must be clamped to a file end short of the
    /// torrent end.
    fn insert_stream_at(
        streams: &TorrentStreams,
        kind: StreamKind,
        abs_offset: u64,
        position: u64,
        readahead: u64,
    ) -> usize {
        let id = streams.next_id();
        streams.streams.insert(
            id,
            StreamState::from_options(
                0,
                FILE_LEN,
                abs_offset,
                StreamOptions::with_kind(readahead, kind),
            )
            .with_position(position),
        );
        id
    }

    #[test]
    fn stream_options_default_is_32mib() {
        assert_eq!(StreamOptions::default().readahead_bytes, PER_STREAM_BUF_DEFAULT);
        assert_eq!(PER_STREAM_BUF_DEFAULT, 32 * 1024 * 1024);
    }

    #[test]
    fn stream_options_default_and_new_are_stream_kind() {
        // `Default` and `new` both stay on the live-playback tier for backward compat.
        assert_eq!(StreamOptions::default().kind, StreamKind::Stream);
        assert_eq!(StreamOptions::new(0).kind, StreamKind::Stream);
        assert_eq!(StreamKind::default(), StreamKind::Stream);
        // `with_kind` is the only way to select another tier.
        assert_eq!(StreamOptions::with_kind(8, StreamKind::Demand).kind, StreamKind::Demand);
        assert_eq!(StreamOptions::with_kind(8, StreamKind::Prefetch).kind, StreamKind::Prefetch);
    }

    // === Phase 2: StreamKind tiering (iter_next_pieces / active_piece_windows) ===

    #[test]
    fn iter_next_pieces_respects_demand_stream_prefetch_tier_order() {
        // 4 pieces of 16 KiB. Each stream gets a readahead that covers a distinct
        // piece set so we can tell which tier a queued piece came from.
        let l = make_lengths(4, 16384);
        let streams = TorrentStreams::default();
        // Prefetch first (id 0), then Demand (1), then Stream (2) — insertion order
        // deliberately NOT the tier order, so a passing test proves real re-ordering.
        insert_stream(&streams, StreamKind::Prefetch, 16384 * 3, 16384); // wants piece 3
        insert_stream(&streams, StreamKind::Demand, 0, 16384 * 2); // wants pieces 0,1
        insert_stream(&streams, StreamKind::Stream, 16384 * 2, 16384); // wants piece 2

        let queued: Vec<_> = streams.iter_next_pieces(&l).map(|p| p.get()).collect();

        // Strict tier order Demand -> Stream -> Prefetch, all of each tier drained first.
        assert_eq!(
            queued,
            vec![0, 1, // Demand tier
                 2, // Stream tier
                 3] // Prefetch tier
        );
    }

    #[test]
    fn iter_next_pieces_interleaves_fairly_within_a_tier() {
        // Two Demand streams, each wanting 2 distinct pieces, interleaved round-robin:
        // 1st piece of A, 1st of B, 2nd of A, 2nd of B — all before anything else.
        let l = make_lengths(4, 16384);
        let streams = TorrentStreams::default();
        insert_stream(&streams, StreamKind::Demand, 0, 16384 * 2); // wants pieces 0,1
        insert_stream(&streams, StreamKind::Demand, 16384 * 2, 16384 * 2); // wants pieces 2,3

        let queued: Vec<_> = streams.iter_next_pieces(&l).map(|p| p.get()).collect();

        // Interleave: both 1st pieces, then both 2nd pieces. No Prefetch/Stream so tier
        // order does not reorder across these two — just verify all 4 present, and that
        // the two "first" pieces (one from each stream) come before the two "second".
        let mut sorted = queued.clone();
        sorted.sort();
        assert_eq!(sorted, vec![0, 1, 2, 3], "no piece lost, none duplicated");
        // The two streams' first pieces are {0,2}; they must both precede {1,3}.
        let pos = |p: u32| queued.iter().position(|x| *x == p).unwrap();
        assert!(pos(0) < pos(1) && pos(2) < pos(3), "round-robin within tier: {queued:?}");
    }

    #[test]
    fn iter_next_pieces_prefetch_starved_until_higher_tiers_empty() {
        // A Demand stream with a deep queue must fully drain before the Prefetch
        // stream queues anything, no matter how many pieces are involved.
        let l = make_lengths(8, 16384);
        let streams = TorrentStreams::default();
        insert_stream(&streams, StreamKind::Prefetch, 16384 * 6, 16384 * 2); // wants 6,7
        insert_stream(&streams, StreamKind::Demand, 0, 16384 * 4); // wants 0..4

        let queued: Vec<_> = streams.iter_next_pieces(&l).map(|p| p.get()).collect();

        // All Demand (0..4) strictly before any Prefetch (6,7).
        assert_eq!(queued, vec![0, 1, 2, 3, 6, 7]);
    }

    #[test]
    fn active_piece_windows_excludes_prefetch_but_keeps_demand_and_stream() {
        let l = make_lengths(10, 16384);
        let streams = TorrentStreams::default();
        // Stream at piece 0..2 -> window 0..2 (with backward slack).
        insert_stream(&streams, StreamKind::Stream, 0, 16384 * 2);
        // Demand at piece 4..6 -> window 3..6.
        insert_stream(&streams, StreamKind::Demand, 16384 * 4, 16384 * 2);
        // Prefetch at piece 8..10 -> must be EXCLUDED.
        insert_stream(&streams, StreamKind::Prefetch, 16384 * 8, 16384 * 2);

        let mut windows = streams.active_piece_windows(&l);
        windows.sort_by(|a, b| a.start.cmp(&b.start).then(a.end.cmp(&b.end)));
        assert_eq!(windows, vec![0..2, 3..6], "Prefetch excluded, Demand+Stream protected");
    }

    #[test]
    fn active_piece_windows_only_prefetch_is_empty() {
        let l = make_lengths(10, 16384);
        let streams = TorrentStreams::default();
        insert_stream(&streams, StreamKind::Prefetch, 0, 16384 * 2);
        assert!(
            streams.active_piece_windows(&l).is_empty(),
            "prefetch-only: nothing window-protected"
        );
    }

    #[test]
    fn queue_respects_configured_readahead() {
        // 10 pieces of 64 KiB each.
        let piece_len = 65536u32;
        let num_pieces = 10u32;
        let l = make_lengths(num_pieces, piece_len);

        // 3-piece readahead: exactly pieces 0, 1, 2.
        let s = make_state(&l, 0, piece_len as u64 * 3);
        let queued: Vec<_> = s.queue(&l).map(|p| p.get()).collect();
        assert_eq!(queued, vec![0, 1, 2], "readahead must bound the queue window");

        // 1-piece readahead: only piece 0.
        let s = make_state(&l, 0, piece_len as u64);
        let queued: Vec<_> = s.queue(&l).map(|p| p.get()).collect();
        assert_eq!(queued, vec![0]);
    }

    #[test]
    fn queue_readahead_zero_is_empty_not_panic() {
        let piece_len = 65536u32;
        let num_pieces = 4u32;
        let l = make_lengths(num_pieces, piece_len);
        // Piece-aligned position (0): the window is genuinely empty.
        let s = make_state(&l, 0, 0);
        assert_eq!(s.queue(&l).count(), 0, "readahead=0, aligned: queues nothing, no panic");
    }

    #[test]
    fn queue_readahead_zero_still_lists_current_piece_when_unaligned() {
        // With a non-piece-aligned position, `end = start.saturating_add(0) = start`
        // and `end_piece = ceil(start / dpl)` rounds UP to the next piece boundary. So
        // the window is not empty — it lists exactly the one piece the current read
        // is in the middle of, which `poll_read` needs to finish the read.
        let piece_len = 65536u32;
        let num_pieces = 4u32;
        let l = make_lengths(num_pieces, piece_len);
        let s = make_state(&l, 1000, 0); // 1000 < piece_len, inside piece 0.
        let queued: Vec<_> = s.queue(&l).map(|p| p.get()).collect();
        assert_eq!(queued, vec![0], "readahead=0 keeps the in-progress piece queued");
    }

    #[test]
    fn queue_does_not_overflow_on_huge_readahead() {
        // `start + readahead_bytes` must not overflow u64 when readahead is enormous.
        let piece_len = 65536u32;
        let num_pieces = 4u32;
        let l = make_lengths(num_pieces, piece_len);
        // The stream is near the end of the file, and readahead is u64::MAX.
        let s = make_state(&l, l.total_length() - 1, u64::MAX);
        // Must clamp to the file end rather than wrapping around.
        let queued: Vec<_> = s.queue(&l).map(|p| p.get()).collect();
        assert_eq!(queued, vec![(num_pieces - 1)], "clamped to last piece, no overflow wrap");
    }

    #[test]
    fn stream_options_new_constructor() {
        let o = StreamOptions::new(1234);
        assert_eq!(o.readahead_bytes, 1234);
        // `new` must be usable in const context (compile-time check via a const item).
        const O: StreamOptions = StreamOptions::new(0);
        assert_eq!(O.readahead_bytes, 0);
        // `PartialEq` lets callers compare options directly.
        assert_eq!(StreamOptions::new(1), StreamOptions::new(1));
    }

    #[test]
    fn queue_default_uses_full_32mib_window() {
        // A 128 MiB torrent with the default 32 MiB readahead should queue ~32 MiB
        // worth of pieces, NOT the whole file.
        let piece_len = 1024u32 * 1024u32; // 1 MiB pieces
        let num_pieces = 128u32;
        let l = make_lengths(num_pieces, piece_len);
        let s = make_state(&l, 0, PER_STREAM_BUF_DEFAULT);
        let queued: Vec<_> = s.queue(&l).map(|p| p.get()).collect();
        assert_eq!(queued.len(), 32, "default window = 32 MiB / 1 MiB pieces = 32");
        assert_eq!(queued.first(), Some(&0));
        assert_eq!(queued.last(), Some(&31));
    }

    #[test]
    fn set_readahead_bytes_dynamically_changes_window() {
        let piece_len = 65536u32;
        let num_pieces = 10u32;
        let l = make_lengths(num_pieces, piece_len);
        let mut s = make_state(&l, 0, piece_len as u64 * 3);
        assert_eq!(s.queue(&l).count(), 3);
        s.set_readahead_bytes(piece_len as u64);
        assert_eq!(s.queue(&l).count(), 1);
    }

    // === Phase 2: StreamKind propagation (from_options / set_kind) ===

    #[test]
    fn from_options_propagates_kind() {
        for kind in [StreamKind::Demand, StreamKind::Stream, StreamKind::Prefetch] {
            let s = StreamState::from_options(3, 1000, 200, StreamOptions::with_kind(64, kind));
            assert_eq!(s.kind, kind, "{kind:?} must propagate into StreamState");
            assert_eq!(s.file_id, 3);
            assert_eq!(s.file_len, 1000);
            assert_eq!(s.file_abs_offset, 200);
            assert_eq!(s.position, 0, "a fresh stream starts at position 0");
            assert_eq!(s.readahead_bytes, 64);
        }
    }

    #[test]
    fn set_kind_dynamically_changes_kind() {
        let l = make_lengths(10, 16384);
        let mut s = make_state(&l, 0, 16384);
        assert_eq!(s.kind, StreamKind::Stream);
        s.set_kind(StreamKind::Demand);
        assert_eq!(s.kind, StreamKind::Demand);
        s.set_kind(StreamKind::Prefetch);
        assert_eq!(s.kind, StreamKind::Prefetch);
    }

    #[test]
    fn iter_next_pieces_empty_when_no_streams() {
        let l = make_lengths(10, 16384);
        let streams = TorrentStreams::default();
        assert_eq!(
            streams.iter_next_pieces(&l).count(),
            0,
            "no active streams: nothing queued"
        );
    }

    // === Phase 3A: ManagedTorrentShared corruption tracking ===
    //
    // The BLOCKER fix's bookkeeping lives on `ManagedTorrentShared` and is a
    // pure function of the calls made against it, so it gets direct coverage
    // in `torrent_state/mod.rs`'s own test module (building a bare
    // `ManagedTorrentShared` there is easier — the `StreamConnector` field is
    // private to that module). The full chimera flow (record -> next
    // `poll_read` -> `InvalidData`, and the snapshot+1 regression) runs
    // against a real `FileStream` in `tests/responsive.rs`
    // (`test_chimera_guard_*`).

    #[test]
    fn wake_for_piece_progress_skips_non_responsive_streams() {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        use std::task::Wake;

        struct CountingWaker(Arc<AtomicUsize>);
        impl Wake for CountingWaker {
            fn wake(self: Arc<Self>) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
            fn wake_by_ref(self: &Arc<Self>) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
        }

        let l = make_lengths(4, 16384);
        let streams = TorrentStreams::default();

        let wakes_responsive = Arc::new(AtomicUsize::new(0));
        let wakes_strict = Arc::new(AtomicUsize::new(0));

        // Two streams both parked on piece 0: one responsive, one strict.
        // Both are `StreamKind::Stream` so only the `responsive` flag differs.
        let id_resp = insert_stream_with_responsive(&streams, 0, 16384, true);
        let id_strict = insert_stream_with_responsive(&streams, 0, 16384, false);

        streams.register_waker(id_resp, Waker::from(Arc::new(CountingWaker(wakes_responsive.clone()))));
        streams.register_waker(id_strict, Waker::from(Arc::new(CountingWaker(wakes_strict.clone()))));

        let piece0 = l.validate_piece_index(0).unwrap();
        streams.wake_streams_for_piece_progress(piece0, &l);

        assert_eq!(
            wakes_responsive.load(Ordering::SeqCst),
            1,
            "responsive stream must be woken on chunk progress"
        );
        assert_eq!(
            wakes_strict.load(Ordering::SeqCst),
            0,
            "strict stream must NOT be woken on chunk progress (it can never take the fast path)"
        );

        // The strict stream still gets the post-verification wake.
        streams.register_waker(id_strict, Waker::from(Arc::new(CountingWaker(wakes_strict.clone()))));
        streams.wake_streams_on_piece_completed(piece0, &l);
        assert_eq!(
            wakes_strict.load(Ordering::SeqCst),
            1,
            "strict stream must be woken on piece completed"
        );
    }

    /// Like [`insert_stream`], but lets the caller pick `responsive` too — the
    /// tests that care about the fast path need to distinguish the two.
    fn insert_stream_with_responsive(
        streams: &TorrentStreams,
        position: u64,
        readahead: u64,
        responsive: bool,
    ) -> usize {
        let id = streams.next_id();
        streams.streams.insert(
            id,
            StreamState::from_options(
                0,
                FILE_LEN,
                0,
                StreamOptions::with_options(readahead, StreamKind::Stream, responsive),
            )
            .with_position(position),
        );
        id
    }

    // === Phase 1B: active_piece_windows (sweeper protection windows) ===

    #[test]
    fn active_piece_windows_includes_backward_slack() {
        // 10 pieces of 16 KiB. A stream at the start of file 0 with a 2-piece
        // readahead covers pieces 0..2; with the backward-slack rule the protected
        // window widens to 0..2 (start_piece=0, saturating_sub(1) stays 0).
        let l = make_lengths(10, 16384);
        let streams = TorrentStreams::default();
        insert_stream(&streams, StreamKind::Stream, 0, 16384 * 2);
        let windows = streams.active_piece_windows(&l);
        assert_eq!(windows, vec![0..2], "start(0).sat_sub(1)=0 ..= end_piece 2");
    }

    #[test]
    fn active_piece_windows_backward_slack_when_mid_file() {
        // Position at the start of piece 3 (abs offset 3*16KiB), readahead 1 piece:
        // start_piece = 3, end_piece = 4, so the window is 2..4 (backward slack of 1).
        let l = make_lengths(10, 16384);
        let streams = TorrentStreams::default();
        insert_stream(&streams, StreamKind::Stream, 16384 * 3, 16384);
        let windows = streams.active_piece_windows(&l);
        assert_eq!(windows, vec![2..4]);
    }

    #[test]
    fn active_piece_windows_empty_when_no_streams() {
        let l = make_lengths(10, 16384);
        let streams = TorrentStreams::default();
        assert!(streams.active_piece_windows(&l).is_empty());
    }

    #[test]
    fn piece_window_clamps_to_total_pieces() {
        // A stream near the end of a file that ends before the torrent end must not
        // enumerate pieces past the real final piece.
        let l = make_lengths(4, 16384); // total pieces = 4
        // A file starting at piece 3 with a huge readahead would reach piece 99; the
        // window must clamp to the torrent's real end (piece 4 exclusive).
        let streams = TorrentStreams::default();
        insert_stream_at(&streams, StreamKind::Stream, 16384 * 3, 0, u64::MAX);
        let w = streams.streams.get(&0).unwrap().value().piece_window(&l).expect("non-empty window");
        assert_eq!(w, 3..4, "clamped to total_pieces, not past the torrent end");
    }

    // === Phase 4A / Patch 3: PEXChurn wanted set (design §3.5) ===

    use crate::torrent_state::live::pex_churn_wanted_set;

    #[test]
    fn pex_churn_wanted_set_unions_priority_pieces_and_active_windows() {
        // 10 pieces of 16 KiB. A Demand stream pinned on pieces 0..2 and a
        // Stream window on 2..4. The wanted set must be the union of the
        // priority queue (≤32 pieces) and every Demand/Stream pinned window.
        let l = make_lengths(10, 16384);
        let streams = TorrentStreams::default();
        insert_stream(&streams, StreamKind::Demand, 0, 16384 * 2); // pieces 0,1
        insert_stream(&streams, StreamKind::Stream, 16384 * 2, 16384 * 2); // pieces 2,3

        let wanted = pex_churn_wanted_set(&streams, &l);
        for p in 0..4u32 {
            assert!(wanted.contains(&p), "wanted set must contain piece {p}: {wanted:?}");
        }
    }

    #[test]
    fn pex_churn_wanted_set_excludes_prefetch_only_and_empty_without_streams() {
        // Prefetch-only: no pinned windows, so the wanted set is only the
        // priority queue (Prefetch pieces). With NO streams at all, the set is
        // empty (a lull — we must not churn every peer when we want nothing).
        let l = make_lengths(10, 16384);
        let none = TorrentStreams::default();
        assert!(pex_churn_wanted_set(&none, &l).is_empty(), "no streams => empty wanted set");

        let prefetch = TorrentStreams::default();
        insert_stream(&prefetch, StreamKind::Prefetch, 16384 * 6, 16384 * 2); // pieces 6,7
        let wanted = pex_churn_wanted_set(&prefetch, &l);
        assert!(wanted.contains(&6) && wanted.contains(&7), "prefetch still queues priority pieces");
        assert!(wanted.len() <= 32, "wanted set is capped at the 32-piece window");
    }

    #[test]
    fn pex_churn_wanted_set_clamps_to_total_pieces() {
        // A stream whose window would run past the torrent end must not
        // enumerate phantom pieces past the real final piece.
        let l = make_lengths(4, 16384); // total pieces = 4
        let streams = TorrentStreams::default();
        insert_stream_at(&streams, StreamKind::Stream, 16384 * 3, 0, u64::MAX);
        let wanted = pex_churn_wanted_set(&streams, &l);
        assert!(wanted.iter().all(|&p| p < 4), "no phantom pieces past the torrent end: {wanted:?}");
    }
}
