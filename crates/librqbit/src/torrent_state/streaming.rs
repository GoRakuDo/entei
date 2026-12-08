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
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StreamOptions {
    pub readahead_bytes: u64,
    pub kind: StreamKind,
}

impl Default for StreamOptions {
    fn default() -> Self {
        Self {
            readahead_bytes: PER_STREAM_BUF_DEFAULT,
            kind: StreamKind::Stream,
        }
    }
}

impl StreamOptions {
    /// Explicit constructor, so future options can be added without breaking callers
    /// that use `..Default::default()` today.
    ///
    /// Backward compatible: always a [`StreamKind::Stream`]. Use [`Self::with_kind`]
    /// to open a [`StreamKind::Demand`] or [`StreamKind::Prefetch`] stream.
    pub const fn new(readahead_bytes: u64) -> Self {
        Self {
            readahead_bytes,
            kind: StreamKind::Stream,
        }
    }

    /// Like [`Self::new`], but also selects the stream's [`StreamKind`].
    pub const fn with_kind(readahead_bytes: u64, kind: StreamKind) -> Self {
        Self { readahead_bytes, kind }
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
        for mut w in self.streams.iter_mut() {
            if w.value().current_piece(lengths).map(|p| p.id) == Some(piece_id)
                && let Some(waker) = w.value_mut().waker.take()
            {
                debug!(
                    stream_id = *w.key(),
                    piece_id = piece_id.get(),
                    "waking stream"
                );
                waker.wake();
            }
        }
    }

    fn drop_stream(&self, stream_id: StreamId) -> Option<StreamState> {
        debug!(stream_id, "dropping stream");
        self.streams.remove(&stream_id).map(|s| s.1)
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

        // if the piece is not there, register to wake when it is
        // check if we have the piece for real
        let have = poll_try_io!(self.torrent.with_chunk_tracker(|ct| {
            let have = ct.get_have_pieces().as_slice()[current.id.get() as usize];
            if !have {
                self.streams
                    .register_waker(self.stream_id, cx.waker().clone());
            }
            have
        }));
        if !have {
            debug!(stream_id = self.stream_id, file_id = self.file_id, piece_id = %current.id, "poll pending, not have");
            return Poll::Pending;
        }

        // actually stream the piece
        let buf = tbuf.initialize_unfilled();
        let file_remaining = self.file_len - self.position;
        let bytes_to_read: usize = poll_try_io!(
            (buf.len() as u64)
                .min(current.piece_remaining as u64)
                .min(file_remaining)
                .try_into()
        );

        let buf = &mut buf[..bytes_to_read];

        let start = Instant::now();
        poll_try_io!(poll_try_io!(self.torrent.shared.spawner.block_in_place(
            || {
                self.torrent.with_storage_and_file(
                    self.file_id,
                    |files, _fi| {
                        files.pread_exact(self.file_id, self.position, buf)?;
                        Ok::<_, anyhow::Error>(())
                    },
                    &self.metadata,
                )
            }
        )));

        trace!(
            buflen = buf.len(),
            stream_id = self.stream_id,
            file_id = self.file_id,
            read_time = ?start.elapsed(),
            "will write bytes"
        );

        self.as_mut().advance(bytes_to_read as u64);
        tbuf.advance(bytes_to_read);

        Poll::Ready(Ok(()))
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
    /// stream will queue pieces. `0` is legal: the window then still enumerates the
    /// single piece the current read is in (so an in-progress read can always finish),
    /// but queues nothing further ahead.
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
        };
        s.torrent.maybe_reconnect_needed_peers_for_file(file_id);
        streams.streams.insert(
            s.stream_id,
            StreamState::from_options(file_id, fd_len, fd_offset, opts),
        );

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
}
