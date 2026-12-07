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

/// Tunable options for a [`FileStream`].
///
/// `readahead_bytes` is how far ahead of the current read position the piece scheduler
/// will keep queued. Lower it on memory-constrained hosts (e.g. Android) so multiple
/// concurrent streams fit inside a shared RAM budget.
#[derive(Clone, Copy, Debug)]
pub struct StreamOptions {
    pub readahead_bytes: u64,
}

impl Default for StreamOptions {
    fn default() -> Self {
        Self {
            readahead_bytes: PER_STREAM_BUF_DEFAULT,
        }
    }
}

impl StreamOptions {
    /// Explicit constructor, so future options can be added without breaking callers
    /// that use `..Default::default()` today.
    pub const fn new(readahead_bytes: u64) -> Self {
        Self { readahead_bytes }
    }
}

struct StreamState {
    file_id: usize,
    file_len: u64,
    file_abs_offset: u64,
    position: u64,
    waker: Option<Waker>,
    readahead_bytes: u64,
}

impl StreamState {
    fn current_piece(&self, lengths: &Lengths) -> Option<CurrentPiece> {
        lengths.compute_current_piece(self.position, self.file_abs_offset)
    }

    fn queue<'a>(&self, lengths: &'a Lengths) -> impl Iterator<Item = ValidPieceIndex> + use<'a> {
        let start = self.file_abs_offset + self.position;
        let end = start
            .saturating_add(self.readahead_bytes)
            .min(self.file_abs_offset + self.file_len);
        let dpl = lengths.default_piece_length();
        let start_id = (start / dpl as u64).try_into().unwrap();
        let end_id = end.div_ceil(dpl as u64).try_into().unwrap();
        // `readahead_bytes == 0` makes `end == start`, so `end_id == ceil(start/dpl)`.
        // That is usually `start_id`, giving an empty window — but when `position` is
        // not piece-aligned, `ceil` rounds up to the NEXT piece, so the window yields
        // exactly the one piece the current read is in. That is intentional: even with
        // zero readahead we still keep the in-progress piece queued so `poll_read` can
        // finish it. Overflow is impossible via `saturating_add`.
        (start_id..end_id).filter_map(|i| lengths.validate_piece_index(i))
    }

    fn set_readahead_bytes(&mut self, bytes: u64) {
        self.readahead_bytes = bytes;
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

    // Interleave 1st, 2nd etc pieces from each active stream in turn until they get 1/10th of the file .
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

        let mut all: Vec<_> = self.streams.iter().map(|s| s.queue(lengths)).collect();

        // Shuffle to decrease determinism and make queueing fairer.
        use rand::seq::SliceRandom;
        all.shuffle(&mut rand::rng());

        Interleave { all: all.into() }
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
    /// re-pulls them. Each stream contributes `start_piece.saturating_sub(1)..end_piece`
    /// computed from its `position` and `readahead_bytes`, exactly matching the pieces
    /// [`Self::iter_next_pieces`] queues — so "protected" and "being pulled" agree.
    ///
    /// Returns an empty vec when the torrent is not streaming anything yet (`Paused` /
    /// `Initializing`), which is the caller's signal that nothing is window-protected.
    pub(crate) fn active_piece_windows(&self, lengths: &Lengths) -> Vec<std::ops::Range<u32>> {
        let dpl = lengths.default_piece_length() as u64;
        if dpl == 0 {
            return Vec::new();
        }
        let mut ranges = Vec::new();
        for s in self.streams.iter() {
            let s = s.value();
            let start = s.file_abs_offset + s.position;
            let end = start
                .saturating_add(s.readahead_bytes)
                .min(s.file_abs_offset + s.file_len);
            let start_piece = (start / dpl) as u32;
            let end_piece = end.div_ceil(dpl) as u32;
            if end_piece > start_piece {
                // One piece of backward slack: `poll_read` may still be mid-read on the
                // piece just before `start_piece`, so protect it from a concurrent evict.
                let lo = start_piece.saturating_sub(1);
                ranges.push(lo..end_piece);
            }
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
            StreamState {
                file_id,
                position: 0,
                waker: None,
                file_len: fd_len,
                file_abs_offset: fd_offset,
                readahead_bytes: opts.readahead_bytes,
            },
        );

        debug!(stream_id = s.stream_id, file_id, "started stream");

        Ok(s)
    }

    /// Piece ranges every active stream currently needs (see
    /// [`TorrentStreams::active_piece_windows`]). Empty unless the torrent is
    /// streaming (`Paused` / `Initializing` return `[]`).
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

    fn make_lengths(num_pieces: u32, piece_len: u32) -> Lengths {
        Lengths::new(piece_len as u64 * num_pieces as u64, piece_len).unwrap()
    }

    fn make_state(file_len: u64, abs_offset: u64, readahead: u64) -> StreamState {
        StreamState {
            file_id: 0,
            file_len,
            file_abs_offset: abs_offset,
            position: 0,
            waker: None,
            readahead_bytes: readahead,
        }
    }

    #[test]
    fn stream_options_default_is_32mib() {
        assert_eq!(StreamOptions::default().readahead_bytes, PER_STREAM_BUF_DEFAULT);
        assert_eq!(PER_STREAM_BUF_DEFAULT, 32 * 1024 * 1024);
    }

    #[test]
    fn queue_respects_configured_readahead() {
        // 10 pieces of 64 KiB each.
        let piece_len = 65536u32;
        let num_pieces = 10u32;
        let total = piece_len as u64 * num_pieces as u64;
        let l = make_lengths(num_pieces, piece_len);

        // 3-piece readahead: exactly pieces 0, 1, 2.
        let s = make_state(total, 0, piece_len as u64 * 3);
        let queued: Vec<_> = s.queue(&l).map(|p| p.get()).collect();
        assert_eq!(queued, vec![0, 1, 2], "readahead must bound the queue window");

        // 1-piece readahead: only piece 0.
        let s = make_state(total, 0, piece_len as u64);
        let queued: Vec<_> = s.queue(&l).map(|p| p.get()).collect();
        assert_eq!(queued, vec![0]);
    }

    #[test]
    fn queue_readahead_zero_is_empty_not_panic() {
        let piece_len = 65536u32;
        let num_pieces = 4u32;
        let total = piece_len as u64 * num_pieces as u64;
        let l = make_lengths(num_pieces, piece_len);
        // Piece-aligned position (0): the window is genuinely empty.
        let s = make_state(total, 0, 0);
        assert_eq!(s.queue(&l).count(), 0, "readahead=0, aligned: queues nothing, no panic");
    }

    #[test]
    fn queue_readahead_zero_still_lists_current_piece_when_unaligned() {
        // With a non-piece-aligned position, `end = start.saturating_add(0) = start`
        // and `end_id = ceil(start / dpl)` rounds UP to the next piece boundary. So
        // the window is not empty — it lists exactly the one piece the current read
        // is in the middle of, which `poll_read` needs to finish the read.
        let piece_len = 65536u32;
        let num_pieces = 4u32;
        let total = piece_len as u64 * num_pieces as u64;
        let l = make_lengths(num_pieces, piece_len);
        let mut s = make_state(total, 0, 0);
        s.position = 1000; // 1000 < piece_len, so we are inside piece 0.
        let queued: Vec<_> = s.queue(&l).map(|p| p.get()).collect();
        assert_eq!(queued, vec![0], "readahead=0 keeps the in-progress piece queued");
    }

    #[test]
    fn queue_does_not_overflow_on_huge_readahead() {
        // `start + readahead_bytes` must not overflow u64 when readahead is enormous.
        let piece_len = 65536u32;
        let num_pieces = 4u32;
        let total = piece_len as u64 * num_pieces as u64;
        let l = make_lengths(num_pieces, piece_len);
        // The stream is near the end of the file, and readahead is u64::MAX.
        let mut s = make_state(total, 0, u64::MAX);
        s.position = total - 1;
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
    }

    #[test]
    fn queue_default_uses_full_32mib_window() {
        // A 128 MiB torrent with the default 32 MiB readahead should queue ~32 MiB
        // worth of pieces, NOT the whole file.
        let piece_len = 1024u32 * 1024u32; // 1 MiB pieces
        let num_pieces = 128u32;
        let total = piece_len as u64 * num_pieces as u64;
        let l = make_lengths(num_pieces, piece_len);
        let s = make_state(total, 0, PER_STREAM_BUF_DEFAULT);
        let queued: Vec<_> = s.queue(&l).map(|p| p.get()).collect();
        assert_eq!(queued.len(), 32, "default window = 32 MiB / 1 MiB pieces = 32");
        assert_eq!(queued.first(), Some(&0));
        assert_eq!(queued.last(), Some(&31));
    }

    #[test]
    fn set_readahead_bytes_dynamically_changes_window() {
        let piece_len = 65536u32;
        let num_pieces = 10u32;
        let total = piece_len as u64 * num_pieces as u64;
        let l = make_lengths(num_pieces, piece_len);
        let mut s = make_state(total, 0, piece_len as u64 * 3);
        assert_eq!(s.queue(&l).count(), 3);
        s.set_readahead_bytes(piece_len as u64);
        assert_eq!(s.queue(&l).count(), 1);
    }

    // === Phase 1B: active_piece_windows (sweeper protection windows) ===

    #[test]
    fn active_piece_windows_includes_backward_slack() {
        // 10 pieces of 16 KiB. A stream at the start of file 0 with a 2-piece
        // readahead covers pieces 0..2; with the backward-slack rule the protected
        // window widens to 0..2 (start_piece=0, saturating_sub(1) stays 0).
        let l = make_lengths(10, 16384);
        let streams = TorrentStreams::default();
        streams.streams.insert(
            0,
            StreamState {
                file_id: 0,
                file_len: 16384 * 10,
                file_abs_offset: 0,
                position: 0,
                waker: None,
                readahead_bytes: 16384 * 2,
            },
        );
        let windows = streams.active_piece_windows(&l);
        assert_eq!(windows, vec![0..2], "start(0).sat_sub(1)=0 ..= end_piece 2");
    }

    #[test]
    fn active_piece_windows_backward_slack_when_mid_file() {
        // Position at the start of piece 3 (abs offset 3*16KiB), readahead 1 piece:
        // start_piece = 3, end_piece = 4, so the window is 2..4 (backward slack of 1).
        let l = make_lengths(10, 16384);
        let streams = TorrentStreams::default();
        streams.streams.insert(
            0,
            StreamState {
                file_id: 0,
                file_len: 16384 * 10,
                file_abs_offset: 0,
                position: 16384 * 3,
                waker: None,
                readahead_bytes: 16384,
            },
        );
        let windows = streams.active_piece_windows(&l);
        assert_eq!(windows, vec![2..4]);
    }

    #[test]
    fn active_piece_windows_empty_when_no_streams() {
        let l = make_lengths(10, 16384);
        let streams = TorrentStreams::default();
        assert!(streams.active_piece_windows(&l).is_empty());
    }
}
