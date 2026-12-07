use std::collections::HashSet;

use anyhow::Context;
use buffers::ByteBuf;
use librqbit_core::lengths::{ChunkInfo, Lengths, ValidPieceIndex};
use peer_binary_protocol::Piece;
use tracing::{debug, trace};

use crate::{
    bitv::{BitV, BoxBitV},
    file_info::FileInfo,
    type_aliases::{BF, BS, FileInfos, FilePriorities},
};

pub struct ChunkTracker {
    // This forms the basis of a "queue" to pull from.
    // It's set to 1 if we need a piece, but the moment we start requesting a peer,
    // it's set to 0.
    //
    // Initially this is the opposite of "have", until we start making requests.
    // An in-flight request is not in in the queue, and not in "have".
    //
    // needed initial value = selected & !have
    queue_pieces: BF,

    // This has a bit set per each chunk (block) that we have written to the output file.
    // It doesn't mean it's valid yet. Used to track how much is left in each piece.
    chunk_status: BF,

    // These are the pieces that we actually have, fully checked and downloaded.
    have: BoxBitV,

    // The pieces that the user selected. This doesn't change unless update_only_files
    // was called.
    selected: BF,

    // How many bytes do we have per each file.
    per_file_bytes: Vec<u64>,

    lengths: Lengths,

    // Quick to retrieve stats, that MUST be in sync with the BFs
    // above (have/selected).
    hns: HaveNeededSelected,
}

#[derive(Default, Debug, PartialEq, Eq, Clone, Copy)]
pub struct HaveNeededSelected {
    // How many bytes we have downloaded and verified.
    pub have_bytes: u64,
    // How many bytes do we need to download for selected to be
    // a subset of have.
    pub needed_bytes: u64,
    // How many bytes the user selected (by picking files).
    pub selected_bytes: u64,
}

impl HaveNeededSelected {
    pub const fn progress(&self) -> u64 {
        self.selected_bytes - self.needed_bytes
    }

    pub const fn total(&self) -> u64 {
        self.selected_bytes
    }

    pub const fn finished(&self) -> bool {
        self.needed_bytes == 0
    }
}

// Compute the have-status of chunks.
//
// Save as "have_pieces", but there's one bit per chunk (not per piece).
fn compute_chunk_have_status(lengths: &Lengths, have_pieces: &BS) -> anyhow::Result<BF> {
    if have_pieces.len() < lengths.total_pieces() as usize {
        anyhow::bail!(
            "bug: have_pieces.len() < lengths.total_pieces(); {} < {}",
            have_pieces.len(),
            lengths.total_pieces()
        );
    }

    let required_size = lengths.chunk_bitfield_bytes();
    let vec = vec![0u8; required_size];
    let mut chunk_bf = BF::from_boxed_slice(vec.into_boxed_slice());

    for piece in lengths.iter_piece_infos() {
        let chunks = lengths.chunks_per_piece(piece.piece_index) as usize;
        let offset = (lengths.default_chunks_per_piece() * piece.piece_index.get()) as usize;
        let range = offset..(offset + chunks);
        if have_pieces[piece.piece_index.get() as usize] {
            chunk_bf
                .get_mut(range.clone())
                .with_context(|| {
                    format!("bug in bitvec: error getting range {range:?} from chunk_bf")
                })?
                .fill(true);
        }
    }
    Ok(chunk_bf)
}

fn compute_queued_pieces_unchecked(have_pieces: &BS, selected_pieces: &BS) -> BF {
    // it's needed ONLY if it's selected and we don't have it.
    use core::ops::BitAnd;
    use core::ops::Not;

    have_pieces
        .to_bitvec()
        .not()
        .bitand(selected_pieces)
        .into_boxed_bitslice()
}

fn compute_queued_pieces(have_pieces: &BS, selected_pieces: &BS) -> anyhow::Result<BF> {
    if have_pieces.len() != selected_pieces.len() {
        anyhow::bail!(
            "have_pieces.len() != selected_pieces.len(), {} != {}",
            have_pieces.len(),
            selected_pieces.len()
        );
    }

    Ok(compute_queued_pieces_unchecked(
        have_pieces,
        selected_pieces,
    ))
}

pub(crate) fn compute_selected_pieces(
    lengths: &Lengths,
    only_files_is_empty_or_contains: impl Fn(usize) -> bool,
    file_infos: &FileInfos,
) -> BF {
    let mut bf = BF::from_boxed_slice(vec![0u8; lengths.piece_bitfield_bytes()].into_boxed_slice());
    for (_, fi) in file_infos
        .iter()
        .enumerate()
        .filter(|(_, fi)| !fi.attrs.padding)
        .filter(|(id, _)| only_files_is_empty_or_contains(*id))
    {
        if let Some(r) = bf.get_mut(fi.piece_range_usize()) {
            r.fill(true);
        }
    }
    bf
}

#[derive(Debug)]
pub enum ChunkMarkingResult {
    PreviouslyCompleted,
    NotCompleted,
    Completed,
}

impl ChunkTracker {
    pub fn new(
        // Have pieces are the ones we have already downloaded and verified.
        have_pieces: BoxBitV,
        // Selected pieces are the ones the user has selected
        selected_pieces: BF,
        lengths: Lengths,
        file_infos: &FileInfos,
    ) -> anyhow::Result<Self> {
        let needed_pieces = compute_queued_pieces(have_pieces.as_slice(), &selected_pieces)
            .context("error computing needed pieces")?;

        // TODO: ideally this needs to be a list based on needed files, e.g.
        // last needed piece for each file. But let's keep simple for now.

        let mut ct = Self {
            chunk_status: compute_chunk_have_status(&lengths, have_pieces.as_slice())
                .context("error computing chunk status")?,
            queue_pieces: needed_pieces,
            selected: selected_pieces,
            lengths,
            have: have_pieces,
            hns: HaveNeededSelected::default(),
            per_file_bytes: vec![0; file_infos.len()],
        };
        ct.recalculate_per_file_bytes(file_infos);
        ct.hns = ct.calc_hns();
        Ok(ct)
    }

    fn recalculate_per_file_bytes(&mut self, file_infos: &FileInfos) {
        for (slot, fi) in self.per_file_bytes.iter_mut().zip(file_infos.iter()) {
            *slot = fi
                .piece_range
                .clone()
                .filter(|p| self.have.as_slice()[*p as usize])
                .map(|id| {
                    self.lengths
                        .size_of_piece_in_file(id, fi.offset_in_torrent, fi.len)
                })
                .sum();
        }
    }

    pub fn get_lengths(&self) -> &Lengths {
        &self.lengths
    }

    pub fn get_have_pieces(&self) -> &dyn BitV {
        &*self.have
    }

    pub fn get_have_pieces_mut(&mut self) -> &mut dyn BitV {
        &mut *self.have
    }

    pub fn reserve_needed_piece(&mut self, index: ValidPieceIndex) {
        self.queue_pieces.set(index.get() as usize, false)
    }

    pub fn get_hns(&self) -> &HaveNeededSelected {
        &self.hns
    }

    fn calc_hns(&self) -> HaveNeededSelected {
        let mut hns = HaveNeededSelected::default();
        for piece in self.lengths.iter_piece_infos() {
            let id = piece.piece_index.get() as usize;
            let len = piece.len as u64;
            let is_have = self.have.as_slice()[id];
            let is_selected = self.selected[id];
            let is_needed = is_selected && !is_have;
            hns.have_bytes += len * (is_have as u64);
            hns.selected_bytes += len * (is_selected as u64);
            hns.needed_bytes += len * (is_needed as u64);
        }
        hns
    }

    pub(crate) fn iter_queued_pieces<'a>(
        &'a self,
        file_priorities: &'a FilePriorities,
        file_infos: &'a FileInfos,
    ) -> impl Iterator<Item = ValidPieceIndex> + 'a {
        file_priorities
            .iter()
            .filter_map(|p| Some((*p, file_infos.get(*p)?)))
            .filter(|(id, f)| self.per_file_bytes[*id] != f.len)
            .flat_map(|(_id, f)| f.iter_piece_priorities())
            .filter(|id| self.queue_pieces[*id])
            .filter_map(|id| id.try_into().ok())
            .filter_map(|id| self.lengths.validate_piece_index(id))
    }

    pub(crate) fn is_piece_have(&self, id: ValidPieceIndex) -> bool {
        self.have.as_slice()[id.get() as usize]
    }

    /// Whether the user selected the file(s) that this piece belongs to.
    /// Used by tests and future Phase 1B streamer priority logic.
    #[allow(dead_code)]
    pub fn is_piece_selected(&self, id: ValidPieceIndex) -> bool {
        self.selected[id.get() as usize]
    }

    /// Whether this piece is currently in the download queue.
    /// Used by tests to verify the queue invariant after eviction.
    #[allow(dead_code)]
    pub fn is_piece_queued(&self, id: ValidPieceIndex) -> bool {
        self.queue_pieces[id.get() as usize]
    }

    /// Test/debug helper: read one bit of the chunk-status bitmap by absolute chunk id.
    #[cfg(test)]
    pub(crate) fn chunk_status_is_set(&self, absolute_chunk_id: usize) -> bool {
        self.chunk_status[absolute_chunk_id]
    }

    /// Test/debug helper: whether any chunk-status bit in the given absolute chunk-id
    /// range is set. Used by the partial-eviction tests to observe that a stranded
    /// partial's bits survive until [`Self::clear_partial_chunk_status`] clears them.
    #[cfg(test)]
    pub(crate) fn chunk_status_is_set_any(&self, range: std::ops::Range<usize>) -> bool {
        self.chunk_status
            .get(range)
            .map(|s| s.any())
            .unwrap_or(false)
    }

    #[allow(dead_code)]
    pub fn piece_length(&self, id: ValidPieceIndex) -> u64 {
        self.lengths.piece_length(id) as u64
    }

    /// How many bytes of `piece_id` fall inside `file_info`. Used by eviction to undo
    /// the per-file bookkeeping done in [`Self::update_file_have_on_piece_completed`].
    pub fn size_of_piece_in_file(&self, piece_id: ValidPieceIndex, file_info: &FileInfo) -> u64 {
        self.lengths
            .size_of_piece_in_file(piece_id.get(), file_info.offset_in_torrent, file_info.len)
    }

    /// Undo a completed download of `index`, as if we no longer had it.
    ///
    /// This is the RAM-eviction primitive: the bytes backing this piece were dropped by
    /// the storage layer, so every piece-level bit and stat must go back to the "not
    /// have" state so a later read re-downloads it instead of erroring forever.
    ///
    /// The caller is responsible for the in-flight / hash-check guards (see
    /// [`PieceTracker::mark_piece_evicted`]); this only manipulates the bitfields.
    ///
    /// Returns `false` (a no-op) if we didn't have the piece to begin with.
    pub fn mark_piece_evicted(&mut self, index: ValidPieceIndex) -> bool {
        let id = index.get() as usize;
        if !self.have.as_slice()[id] {
            return false;
        }
        self.have.as_slice_mut().set(id, false);
        // The piece is no longer ours: pull it out of the upload/upload-ready set too.
        if let Some(s) = self
            .chunk_status
            .get_mut(self.lengths.chunk_range(index))
        {
            s.fill(false);
        }
        // Deliberately NOT re-queuing. Entei runs with `only_files = Some(vec![])` and
        // drives download purely through streaming `priority_pieces`; setting the queue
        // bit here would make every out-of-window peer grab it forever
        // (evict -> re-download -> evict loop).
        self.queue_pieces.set(id, false);

        let len = self.lengths.piece_length(index) as u64;
        self.hns.have_bytes = self.hns.have_bytes.saturating_sub(len);
        if self.selected[id] {
            self.hns.needed_bytes = self.hns.needed_bytes.saturating_add(len);
        }
        true
    }

    /// Undo the per-file bookkeeping of an evicted piece.
    ///
    /// Mirrors [`Self::update_file_have_on_piece_completed`], which adds the piece's
    /// overlap into `per_file_bytes[file_id]` on completion. Call this once per file the
    /// piece overlaps with, using the same `file_info`, so re-download can add it back
    /// without double-counting past `file_info.len`.
    pub fn update_file_have_on_piece_evicted(
        &mut self,
        piece_id: ValidPieceIndex,
        file_id: usize,
        file_info: &FileInfo,
    ) {
        let diff_have = self.size_of_piece_in_file(piece_id, file_info);
        self.per_file_bytes[file_id] = self.per_file_bytes[file_id].saturating_sub(diff_have);
    }

    /// Clear the chunk-status bits of a NOT-HAVE piece without touching `queue_pieces`.
    ///
    /// This is the StrandedPartials primitive (see design §3.1.3): an unfinished piece
    /// (`have == false`) whose bytes were dropped from the RAM store can leave stale
    /// `chunk_status` bits behind (the chunks were received and marked downloaded, but
    /// the SHA-1 never ran because the store dropped the bytes first). If we freed the
    /// chunks and left those bits set, a later re-download would hit
    /// `ChunkMarkingResult::PreviouslyCompleted` for every chunk and skip re-storing
    /// them, producing a 0-byte hole that then fails SHA-1 as if the peer had sent
    /// corrupt data.
    ///
    /// `have` and `queue_pieces` are left untouched on purpose: the piece is not-have
    /// already, and forcing `queue_pieces = false` here would suppress the stream-window
    /// re-acquisition that is supposed to pull it again. Returns `true` when a partial
    /// was cleared, `false` when the piece was already complete (`have`) or had no
    /// chunk-status bits to clear.
    pub fn clear_partial_chunk_status(&mut self, index: ValidPieceIndex) -> bool {
        let id = index.get() as usize;
        if self.have.as_slice()[id] {
            // Complete piece: chunk_status is an upload signal for a piece we hold and
            // must NOT be cleared (that would break is_chunk_ready_to_upload()).
            return false;
        }
        let Some(s) = self.chunk_status.get_mut(self.lengths.chunk_range(index)) else {
            return false;
        };
        if s.any() {
            s.fill(false);
            true
        } else {
            false
        }
    }

    pub fn mark_piece_broken_if_not_have(&mut self, index: ValidPieceIndex) {
        if self
            .have
            .as_slice()
            .get(index.get() as usize)
            .map(|r| *r)
            .unwrap_or_default()
        {
            return;
        }
        debug!("marking piece={} as broken", index);
        self.queue_pieces.set(index.get() as usize, true);
        if let Some(s) = self.chunk_status.get_mut(self.lengths.chunk_range(index)) {
            s.fill(false);
        }
    }

    pub fn mark_piece_downloaded(&mut self, idx: ValidPieceIndex) {
        let id = idx.get() as usize;
        // While its hash was being checked the piece was neither in-flight nor have, and
        // anything that queues "selected and not have" - update_only_files() re-selecting
        // its file - queued it. A piece we have is not one a peer should be handed, so
        // whatever queued it in that window is undone here.
        self.queue_pieces.set(id, false);
        if !self.have.as_slice()[id] {
            self.have.as_slice_mut().set(id, true);
            let len = self.lengths.piece_length(idx) as u64;
            self.hns.have_bytes += len;
            if self.selected[id] {
                self.hns.needed_bytes -= len;
            }
        }
    }

    pub fn is_chunk_ready_to_upload(&self, chunk: &ChunkInfo) -> bool {
        self.have
            .as_slice()
            .get(chunk.piece_index.get() as usize)
            .map(|b| *b)
            .unwrap_or(false)
    }

    pub fn get_remaining_bytes(&self) -> u64 {
        self.hns.needed_bytes
    }

    // return true if the whole piece is marked downloaded
    pub fn mark_chunk_downloaded(
        &mut self,
        piece: &Piece<ByteBuf<'_>>,
    ) -> Option<ChunkMarkingResult> {
        let chunk_info = self.lengths.chunk_info_from_received_data(
            self.lengths.validate_piece_index(piece.index)?,
            piece.begin,
            piece.len().try_into().unwrap(),
        )?;
        let chunk_range = self.lengths.chunk_range(chunk_info.piece_index);
        let chunk_range = self.chunk_status.get_mut(chunk_range).unwrap();
        if chunk_range.all() {
            return Some(ChunkMarkingResult::PreviouslyCompleted);
        }
        chunk_range.set(chunk_info.chunk_index as usize, true);
        trace!(
            "piece={}, chunk_info={:?}, bits={:?}",
            piece.index, chunk_info, chunk_range,
        );

        if chunk_range.all() {
            return Some(ChunkMarkingResult::Completed);
        }
        Some(ChunkMarkingResult::NotCompleted)
    }

    pub fn update_only_files(
        &mut self,
        file_infos: &FileInfos,
        new_only_files: &HashSet<usize>,
    ) -> anyhow::Result<HaveNeededSelected> {
        let selected = compute_selected_pieces(
            &self.lengths,
            |idx| new_only_files.contains(&idx),
            file_infos,
        );
        let prev_selected = std::mem::replace(&mut self.selected, selected);

        // prev_selected=false and selected=true and have=false: requeue the piece
        {
            let mut b = BF::from_boxed_slice(
                vec![0u8; self.lengths.piece_bitfield_bytes()].into_boxed_slice(),
            );
            for idx in self
                .selected
                .iter_ones()
                .filter(|idx| !prev_selected[*idx] && !self.have.as_slice()[*idx])
            {
                b.set(idx, true);
            }

            for idx in b.iter_ones() {
                #[allow(clippy::cast_possible_truncation)]
                if let Some(idx) = self.lengths.validate_piece_index(idx as u32) {
                    self.mark_piece_broken_if_not_have(idx);
                }
            }
        }

        // selected=false, have=false: don't need the piece, and don't have it - cancel downloading it
        {
            // TODO: is there a better way to write this?
            // self.queue_pieces &= self.have | self.selected;
            let mut have_or_selected: BF = self.selected.clone();
            have_or_selected |= self.have.as_slice();
            self.queue_pieces &= have_or_selected;
        }

        self.hns = self.calc_hns();
        Ok(self.hns)
    }

    pub(crate) fn get_selected_pieces(&self) -> &BF {
        &self.selected
    }

    pub fn is_file_finished(&self, file_info: &FileInfo) -> bool {
        self.have
            .as_slice()
            .get(file_info.piece_range_usize())
            .map(|r| r.all())
            .unwrap_or(true)
    }

    pub(crate) fn is_finished(&self) -> bool {
        self.get_hns().finished()
    }

    pub fn per_file_have_bytes(&self) -> &[u64] {
        &self.per_file_bytes
    }

    // Returns remaining bytes for the file. Callers that race an eviction against
    // piece completion rely on the `have` guard: bytes are only credited while the
    // piece is still marked as have, so a completed-then-evicted piece cannot push
    // `per_file_bytes` past the file length.
    pub fn update_file_have_on_piece_completed(
        &mut self,
        piece_id: ValidPieceIndex,
        file_id: usize,
        file_info: &FileInfo,
    ) -> u64 {
        if !self.have.as_slice()[piece_id.get() as usize] {
            // Piece was evicted between hash-ok and this call: do not credit bytes we
            // no longer hold, otherwise the next re-download double-counts.
            return file_info.len.saturating_sub(self.per_file_bytes[file_id]);
        }
        let diff_have = self.size_of_piece_in_file(piece_id, file_info);
        self.per_file_bytes[file_id] = self.per_file_bytes[file_id].saturating_add(diff_have);
        file_info.len.saturating_sub(self.per_file_bytes[file_id])
    }
}

#[cfg(test)]
mod tests {
    use librqbit_core::{constants::CHUNK_SIZE, lengths::Lengths};
    use std::collections::HashSet;

    use crate::{
        bitv::BitV, chunk_tracker::HaveNeededSelected, file_info::FileInfo, type_aliases::BF,
    };

    use super::{ChunkTracker, compute_chunk_have_status};

    #[test]
    fn test_compute_chunk_status() {
        // Create the most obnoxious lengths, and ensure it doesn't break in that case.
        let piece_length = CHUNK_SIZE * 2 + 1;
        let l = Lengths::new(piece_length as u64 * 2 + 1, piece_length).unwrap();

        assert_eq!(l.total_pieces(), 3);
        assert_eq!(l.default_chunks_per_piece(), 3);
        assert_eq!(l.total_chunks(), 7);

        {
            let mut have_pieces =
                BF::from_boxed_slice(vec![u8::MAX; l.piece_bitfield_bytes()].into_boxed_slice());
            have_pieces.set(0, false);

            let chunks = compute_chunk_have_status(&l, &have_pieces).unwrap();
            assert!(!chunks[0]);
            assert!(!chunks[1]);
            assert!(!chunks[2]);
            assert!(chunks[3]);
            assert!(chunks[4]);
            assert!(chunks[5]);
            assert!(chunks[6]);
        }

        {
            let mut have_pieces =
                BF::from_boxed_slice(vec![u8::MAX; l.piece_bitfield_bytes()].into_boxed_slice());
            have_pieces.set(1, false);

            let chunks = compute_chunk_have_status(&l, &have_pieces).unwrap();
            dbg!(&chunks);
            assert!(chunks[0]);
            assert!(chunks[1]);
            assert!(chunks[2]);
            assert!(!chunks[3]);
            assert!(!chunks[4]);
            assert!(!chunks[5]);
            assert!(chunks[6]);
        }

        {
            let mut have_pieces =
                BF::from_boxed_slice(vec![u8::MAX; l.piece_bitfield_bytes()].into_boxed_slice());
            have_pieces.set(2, false);

            let chunks = compute_chunk_have_status(&l, &have_pieces).unwrap();
            dbg!(&chunks);
            assert!(chunks[0]);
            assert!(chunks[1]);
            assert!(chunks[2]);
            assert!(chunks[3]);
            assert!(chunks[4]);
            assert!(chunks[5]);
            assert!(!chunks[6]);
        }

        {
            // A more reasonable case.
            let piece_length = CHUNK_SIZE * 2;
            let l = Lengths::new(piece_length as u64 * 2 + 1, piece_length).unwrap();

            assert_eq!(l.total_pieces(), 3);
            assert_eq!(l.default_chunks_per_piece(), 2);
            assert_eq!(l.total_chunks(), 5);

            {
                let mut have_pieces = BF::from_boxed_slice(
                    vec![u8::MAX; l.piece_bitfield_bytes()].into_boxed_slice(),
                );
                have_pieces.set(1, false);

                let chunks = compute_chunk_have_status(&l, &have_pieces).unwrap();
                dbg!(&chunks);
                assert!(chunks[0]);
                assert!(chunks[1]);
                assert!(!chunks[2]);
                assert!(!chunks[3]);
                assert!(chunks[4]);
            }

            {
                let mut have_pieces = BF::from_boxed_slice(
                    vec![u8::MAX; l.piece_bitfield_bytes()].into_boxed_slice(),
                );
                have_pieces.set(2, false);

                let chunks = compute_chunk_have_status(&l, &have_pieces).unwrap();
                dbg!(&chunks);
                assert!(chunks[0]);
                assert!(chunks[1]);
                assert!(chunks[2]);
                assert!(chunks[3]);
                assert!(!chunks[4]);
            }
        }
    }

    #[test]
    fn test_update_only_files() {
        let piece_len = CHUNK_SIZE * 2 + 1;
        let total_len = piece_len as u64 * 2 + 1;
        let l = Lengths::new(total_len, piece_len).unwrap();
        assert_eq!(l.total_pieces(), 3);
        assert_eq!(l.total_chunks(), 7);

        let all_files = vec![
            FileInfo {
                relative_filename: "0".into(),
                offset_in_torrent: 0,
                piece_range: 0..1,
                len: piece_len as u64,
                attrs: Default::default(),
            },
            FileInfo {
                relative_filename: "1".into(),
                offset_in_torrent: piece_len as u64,
                piece_range: 1..2,
                len: 1,
                attrs: Default::default(),
            },
            FileInfo {
                relative_filename: "2".into(),
                offset_in_torrent: piece_len as u64 + 1,
                piece_range: 1..1,
                len: 0,
                attrs: Default::default(),
            },
            FileInfo {
                relative_filename: "3".into(),
                offset_in_torrent: piece_len as u64 + 1,
                piece_range: 1..3,
                len: piece_len as u64,
                attrs: Default::default(),
            },
        ];

        let bf_len = l.piece_bitfield_bytes();
        let initial_have = BF::from_boxed_slice(vec![0u8; bf_len].into_boxed_slice());
        let initial_selected = {
            let mut bf = BF::from_boxed_slice(vec![0u8; bf_len].into_boxed_slice());
            bf.get_mut(0..3).unwrap().fill(true);
            bf
        };

        // Initially, we need all files and all pieces.
        let mut ct = ChunkTracker::new(
            initial_have.clone().into_dyn(),
            initial_selected.clone(),
            l,
            &Default::default(),
        )
        .unwrap();

        // Select all file, no changes.
        assert_eq!(
            ct.update_only_files(&all_files, &HashSet::from_iter([0, 1, 2, 3]))
                .unwrap(),
            HaveNeededSelected {
                have_bytes: 0,
                selected_bytes: total_len,
                needed_bytes: total_len,
            }
        );
        assert_eq!(ct.have.as_slice(), initial_have.as_bitslice());
        assert_eq!(ct.queue_pieces, initial_selected);

        // Select only the first file.
        println!("Select only the first file.");
        assert_eq!(
            ct.update_only_files(&all_files, &HashSet::from_iter([0]))
                .unwrap(),
            HaveNeededSelected {
                have_bytes: 0,
                selected_bytes: all_files[0].len,
                needed_bytes: all_files[0].len,
            }
        );
        assert!(ct.queue_pieces[0]);
        assert!(!ct.queue_pieces[1]);
        assert!(!ct.queue_pieces[2]);

        // Select only the second file.
        assert_eq!(
            ct.update_only_files(&all_files, &HashSet::from_iter([1]))
                .unwrap(),
            HaveNeededSelected {
                have_bytes: 0,
                selected_bytes: piece_len as u64,
                needed_bytes: piece_len as u64,
            }
        );
        assert!(!ct.queue_pieces[0]);
        assert!(ct.queue_pieces[1]);
        assert!(!ct.queue_pieces[2]);

        // Select only the third file (zero sized one!).
        assert_eq!(
            ct.update_only_files(&all_files, &HashSet::from_iter([2]))
                .unwrap(),
            HaveNeededSelected {
                have_bytes: 0,
                selected_bytes: 0,
                needed_bytes: 0,
            }
        );
        assert!(!ct.queue_pieces[0]);
        assert!(!ct.queue_pieces[1]);
        assert!(!ct.queue_pieces[2]);

        // Select only the fourth file.
        assert_eq!(
            ct.update_only_files(&all_files, &HashSet::from_iter([3]))
                .unwrap(),
            HaveNeededSelected {
                have_bytes: 0,
                selected_bytes: (piece_len + 1) as u64,
                needed_bytes: (piece_len + 1) as u64,
            }
        );
        assert!(!ct.queue_pieces[0]);
        assert!(ct.queue_pieces[1]);
        assert!(ct.queue_pieces[2]);

        // Select first and last file
        assert_eq!(
            ct.update_only_files(&all_files, &HashSet::from_iter([0, 3]))
                .unwrap(),
            HaveNeededSelected {
                have_bytes: 0,
                selected_bytes: all_files[0].len + all_files[3].len + 1,
                needed_bytes: all_files[0].len + all_files[3].len + 1,
            }
        );
        assert!(ct.queue_pieces[0]);
        assert!(ct.queue_pieces[1]);
        assert!(ct.queue_pieces[2]);

        // Select all files
        assert_eq!(
            ct.update_only_files(&all_files, &HashSet::from_iter([0, 1, 2, 3]))
                .unwrap(),
            HaveNeededSelected {
                have_bytes: 0,
                selected_bytes: total_len,
                needed_bytes: total_len
            }
        );
        assert!(ct.queue_pieces[0]);
        assert!(ct.queue_pieces[1]);
        assert!(ct.queue_pieces[2]);
    }

    // Between its last chunk arriving and its hash passing, a piece is neither queued,
    // in-flight nor have. update_only_files() sees "selected and not have" and queues it,
    // and the hash then passes: without this, the piece is have AND queued, and the next
    // peer to ask is handed a piece we have.
    #[test]
    fn test_a_piece_queued_during_its_hash_check_is_dequeued_when_it_passes() {
        let piece_len = CHUNK_SIZE * 2;
        let l = Lengths::new(piece_len as u64 * 3, piece_len).unwrap();
        let files = vec![FileInfo {
            relative_filename: "0".into(),
            offset_in_torrent: 0,
            piece_range: 0..3,
            len: piece_len as u64 * 3,
            attrs: Default::default(),
        }];
        let bf_len = l.piece_bitfield_bytes();
        let have = BF::from_boxed_slice(vec![0u8; bf_len].into_boxed_slice());
        let mut selected = BF::from_boxed_slice(vec![0u8; bf_len].into_boxed_slice());
        selected.get_mut(0..3).unwrap().fill(true);
        let mut ct = ChunkTracker::new(have.into_dyn(), selected, l, &files).unwrap();
        let p0 = l.validate_piece_index(0).unwrap();

        // A peer takes the piece, delivers all of it, and the hash check starts: it is
        // out of the queue and, in the real thing, just out of the in-flight map too.
        ct.reserve_needed_piece(p0);
        assert!(!ct.queue_pieces[0]);

        // Meanwhile the user deselects the file and selects it again.
        ct.update_only_files(&files, &HashSet::new()).unwrap();
        ct.update_only_files(&files, &HashSet::from_iter([0]))
            .unwrap();
        assert!(ct.queue_pieces[0]);

        // The hash passes.
        ct.mark_piece_downloaded(p0);
        assert!(ct.is_piece_have(p0));
        assert!(
            !ct.queue_pieces[0],
            "a piece we have is still queued, so a second peer will download it again"
        );
    }

    /// RAM-eviction primitive: verify `mark_piece_evicted` restores the exact state a
    /// fresh `new()` would have for a piece we never had, so a later re-download can
    /// bring it back without any double-counting in `have_bytes` / `needed_bytes` /
    /// `per_file_bytes`.
    ///
    /// Mirrors the two-step production flow in `TorrentStateLive::mark_piece_evicted`:
    /// `mark_piece_evicted()` for the piece-level bits, then
    /// `update_file_have_on_piece_evicted()` per overlapping file.
    #[test]
    fn test_mark_piece_evicted_restores_not_have_state() {
        let piece_len = 16384u32;
        let num_pieces = 4u32;
        let total = piece_len as u64 * num_pieces as u64;
        let l = Lengths::new(total, piece_len).unwrap();
        let file_len = total;
        let files = vec![FileInfo {
            relative_filename: "test.dat".into(),
            offset_in_torrent: 0,
            piece_range: 0..num_pieces,
            len: file_len,
            attrs: Default::default(),
        }];

        let bf_len = l.piece_bitfield_bytes();
        let have = BF::from_boxed_slice(vec![0u8; bf_len].into_boxed_slice());
        let mut selected = BF::from_boxed_slice(vec![0u8; bf_len].into_boxed_slice());
        selected.get_mut(0..num_pieces as usize).unwrap().fill(true);

        let mut ct = ChunkTracker::new(have.into_dyn(), selected, l, &files).unwrap();
        let p0 = l.validate_piece_index(0).unwrap();
        let p1 = l.validate_piece_index(1).unwrap();

        // Download p0 and p1.
        ct.mark_piece_downloaded(p0);
        ct.mark_piece_downloaded(p1);
        let remaining_p0 = ct.update_file_have_on_piece_completed(p0, 0, &files[0]);
        let remaining_p1 = ct.update_file_have_on_piece_completed(p1, 0, &files[0]);
        assert_eq!(ct.per_file_have_bytes()[0], piece_len as u64 * 2);
        assert_eq!(remaining_p0, file_len - piece_len as u64);
        assert_eq!(remaining_p1, file_len - piece_len as u64 * 2);

        let hns_after = *ct.get_hns();
        // mark_piece_downloaded() itself does the have_bytes += / needed_bytes -= bookkeeping.
        assert_eq!(hns_after.have_bytes, piece_len as u64 * 2);
        assert_eq!(hns_after.needed_bytes, file_len - piece_len as u64 * 2);

        // Evict p0.
        assert!(ct.mark_piece_evicted(p0));
        assert!(!ct.is_piece_have(p0));
        assert!(!ct.is_piece_queued(p0), "queue bit must NOT be set on evict");
        assert!(ct.is_piece_have(p1), "other pieces must be untouched");

        // Chunk status for p0 all false. p0 has default_chunks_per_piece = 1 chunk
        // (piece_len == CHUNK_SIZE? no, piece_len=16 KiB == CHUNK_SIZE so 1 chunk).
        let chunk_range = l.chunk_range(p0);
        let chunk_bits: Vec<bool> = (chunk_range.start..chunk_range.end)
            .map(|i| ct.chunk_status_is_set(i))
            .collect();
        assert!(chunk_bits.iter().all(|b| !*b), "chunk status must be cleared");

        let hns = *ct.get_hns();
        // have_bytes drops by piece_len (p0 is gone, p1 is still here).
        assert_eq!(hns.have_bytes, piece_len as u64);
        // selected => needed_bytes goes back up by piece_len. There are 4 pieces total,
        // we have p1, so 3 pieces are still needed.
        assert_eq!(hns.needed_bytes, piece_len as u64 * 3);

        // Mirrors the production call sequence in TorrentStateLive::mark_piece_evicted:
        // the piece-level bits and the per-file counters are two separate steps.
        ct.update_file_have_on_piece_evicted(p0, 0, &files[0]);
        assert_eq!(ct.per_file_have_bytes()[0], piece_len as u64);

        // Re-download p0: per_file_bytes must land back at 2*piece_len, NOT 3*piece_len.
        ct.mark_piece_downloaded(p0);
        let remaining = ct.update_file_have_on_piece_completed(p0, 0, &files[0]);
        assert_eq!(ct.per_file_have_bytes()[0], piece_len as u64 * 2);
        assert_eq!(remaining, file_len - piece_len as u64 * 2);
    }

    #[test]
    fn test_mark_piece_evicted_noop_when_not_have() {
        let piece_len = 16384u32;
        let l = Lengths::new(piece_len as u64 * 2, piece_len).unwrap();
        let files = vec![FileInfo {
            relative_filename: "f".into(),
            offset_in_torrent: 0,
            piece_range: 0..2,
            len: piece_len as u64 * 2,
            attrs: Default::default(),
        }];
        let bf_len = l.piece_bitfield_bytes();
        let have = BF::from_boxed_slice(vec![0u8; bf_len].into_boxed_slice());
        let mut selected = BF::from_boxed_slice(vec![0u8; bf_len].into_boxed_slice());
        selected.get_mut(0..2).unwrap().fill(true);
        let mut ct = ChunkTracker::new(have.into_dyn(), selected, l, &files).unwrap();
        let p0 = l.validate_piece_index(0).unwrap();

        assert!(!ct.mark_piece_evicted(p0), "evict of a not-have piece is a no-op");
        // new() with selected-but-not-have bits gives needed == selected == file_len.
        let hns = *ct.get_hns();
        assert_eq!(hns.have_bytes, 0);
        assert_eq!(hns.selected_bytes, piece_len as u64 * 2);
        assert_eq!(hns.needed_bytes, piece_len as u64 * 2);
        assert_eq!(ct.per_file_have_bytes()[0], 0);
    }

    /// Eviction of a piece that STRADDLES two files must subtract exactly the overlap
    /// from EACH file, and a later re-download must restore both to their originals
    /// without double-counting. This is the multi-file analogue of
    /// `test_mark_piece_evicted_restores_not_have_state`.
    ///
    /// Layout: 3 pieces, piece_len = P.
    ///   file0: offset 0,      len 1.5P  -> overlaps piece0 fully (P) + piece1 half (0.5P)
    ///   file1: offset 1.5P,   len 1.5P  -> overlaps piece1 half (0.5P) + piece2 fully (P)
    /// Piece 1 is the boundary piece.
    #[test]
    fn test_mark_piece_evicted_straddling_two_files() {
        let p = 16384u32;
        let num_pieces = 3u32;
        let total = p as u64 * num_pieces as u64;
        let l = Lengths::new(total, p).unwrap();
        let f0_len = p as u64 + p as u64 / 2; // 1.5P
        let f1_len = total - f0_len; // 1.5P
        let files = vec![
            FileInfo {
                relative_filename: "file0".into(),
                offset_in_torrent: 0,
                piece_range: 0..2, // exclusive upper bound
                len: f0_len,
                attrs: Default::default(),
            },
            FileInfo {
                relative_filename: "file1".into(),
                offset_in_torrent: f0_len,
                piece_range: 1..num_pieces,
                len: f1_len,
                attrs: Default::default(),
            },
        ];
        let bf_len = l.piece_bitfield_bytes();
        let have = BF::from_boxed_slice(vec![0u8; bf_len].into_boxed_slice());
        let mut selected = BF::from_boxed_slice(vec![0u8; bf_len].into_boxed_slice());
        selected.get_mut(0..num_pieces as usize).unwrap().fill(true);
        let mut ct = ChunkTracker::new(have.into_dyn(), selected, l, &files).unwrap();
        let p1 = l.validate_piece_index(1).unwrap();

        // Sanity: piece 1 straddles both files by exactly half a piece each.
        assert_eq!(ct.size_of_piece_in_file(p1, &files[0]), p as u64 / 2);
        assert_eq!(ct.size_of_piece_in_file(p1, &files[1]), p as u64 / 2);

        // Download everything and credit all piece/file overlaps, mirroring the
        // production flow (mark_piece_downloaded then per-file credit).
        for id in 0..num_pieces {
            let pi = l.validate_piece_index(id).unwrap();
            ct.mark_piece_downloaded(pi);
            for (fid, fi) in files.iter().enumerate() {
                if fi.piece_range.contains(&id) {
                    ct.update_file_have_on_piece_completed(pi, fid, fi);
                }
            }
        }
        assert_eq!(ct.per_file_have_bytes()[0], f0_len);
        assert_eq!(ct.per_file_have_bytes()[1], f1_len);

        // Evict the boundary piece: both files lose their half-piece overlap.
        assert!(ct.mark_piece_evicted(p1));
        ct.update_file_have_on_piece_evicted(p1, 0, &files[0]);
        ct.update_file_have_on_piece_evicted(p1, 1, &files[1]);
        assert_eq!(
            ct.per_file_have_bytes()[0],
            f0_len - p as u64 / 2,
            "file0 loses only its half of the straddling piece"
        );
        assert_eq!(
            ct.per_file_have_bytes()[1],
            f1_len - p as u64 / 2,
            "file1 loses only its half of the straddling piece"
        );

        // Re-download piece 1: both files must return to their ORIGINAL lengths, not
        // overshoot them (no double-count past file_len).
        ct.mark_piece_downloaded(p1);
        let rem0 = ct.update_file_have_on_piece_completed(p1, 0, &files[0]);
        let rem1 = ct.update_file_have_on_piece_completed(p1, 1, &files[1]);
        assert_eq!(ct.per_file_have_bytes()[0], f0_len);
        assert_eq!(ct.per_file_have_bytes()[1], f1_len);
        assert_eq!(rem0, 0, "file0 fully re-credited");
        assert_eq!(rem1, 0, "file1 fully re-credited");
    }
}
