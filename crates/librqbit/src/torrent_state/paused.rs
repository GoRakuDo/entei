use std::{collections::HashSet, sync::Arc};

use librqbit_core::lengths::ValidPieceIndex;

use crate::{
    chunk_tracker::{ChunkTracker, HaveNeededSelected},
    type_aliases::FileStorage,
};

use super::{ManagedTorrentShared, TorrentMetadata, streaming::TorrentStreams};

pub struct TorrentStatePaused {
    pub(crate) shared: Arc<ManagedTorrentShared>,
    pub(crate) metadata: Arc<TorrentMetadata>,
    pub(crate) files: FileStorage,
    pub(crate) chunk_tracker: ChunkTracker,
    pub(crate) streams: Arc<TorrentStreams>,
}

impl TorrentStatePaused {
    pub(crate) fn update_only_files(&mut self, only_files: &HashSet<usize>) -> anyhow::Result<()> {
        self.chunk_tracker
            .update_only_files(&self.metadata.file_infos, only_files)?;
        Ok(())
    }

    pub(crate) fn hns(&self) -> &HaveNeededSelected {
        self.chunk_tracker.get_hns()
    }

    /// Evict a completed piece from a paused torrent.
    ///
    /// A paused torrent has no peers, so there is nothing in flight and nothing being
    /// hash-checked: the only guard needed is the `have` check inside the ChunkTracker.
    /// Returns `Ok(false)` if we did not have the piece.
    pub fn mark_piece_evicted(&mut self, piece_id: ValidPieceIndex) -> anyhow::Result<bool> {
        let applied = self.chunk_tracker.mark_piece_evicted(piece_id);
        if applied {
            for (idx, fi) in self.metadata.file_infos.iter().enumerate() {
                if fi.piece_range.contains(&piece_id.get()) {
                    self.chunk_tracker
                        .update_file_have_on_piece_evicted(piece_id, idx, fi);
                }
            }
        }
        Ok(applied)
    }

    /// Reclaim an unfinished piece's bytes from a paused torrent (StrandedPartials).
    ///
    /// A paused torrent has no peers, so nothing is in-flight or hash-checking; the
    /// only guard needed is the `have` check inside `clear_partial_chunk_status`. See
    /// [`ChunkTracker::clear_partial_chunk_status`].
    pub fn evict_partial_piece(&mut self, piece_id: ValidPieceIndex) -> anyhow::Result<bool> {
        Ok(self.chunk_tracker.clear_partial_chunk_status(piece_id))
    }
}
