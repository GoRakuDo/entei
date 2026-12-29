//! 1 KiB coverage bitmap for one piece in [`crate::torrent::tentacle::piece_store`].
//!
//! A `RamPieceStore` receives arbitrary-offset `pwrite` calls (a 16 KiB peer block
//! can land anywhere inside a piece, and multi-file pieces get split writes). To
//! know whether a read is satisfiable we only trust writes that **fully cover** a
//! 1 KiB unit: a partially-written unit would let a read return a mix of peer data
//! and zero-fill. `run_from` then reports how many contiguous bytes from the start
//! of a region are known-good.

/// Unit size, in bytes.
pub const UNIT_SIZE: usize = 1024;

/// Bitmap of which 1 KiB units of a piece are fully written.
#[derive(Clone)]
pub struct UnitSet {
    /// One bit per [`UNIT_SIZE`] unit. Bit `i` = unit `i` is fully covered.
    bits: Vec<u64>,
    num_units: usize,
    piece_len: usize,
    /// Piece-relative byte sub-ranges that touched a unit **without** fully
    /// covering it yet. These are the partial head/tail edges of writes that
    /// straddle a unit boundary — which only ever happens at a multi-file
    /// boundary, where a 16 KiB block is split across two `pwrite` calls (one
    /// per file) and neither half alone covers the boundary unit.
    ///
    /// A unit becomes set the moment the union of its recorded partial ranges
    /// covers it end-to-end (`[u*UNIT_SIZE, unit_end)`), so the two halves merge
    /// into a full unit with zero heap growth in the common case (an aligned
    /// write adds no edge at all, leaving this Vec empty). See [`Self::merge_partial`].
    partial_intervals: Vec<(u32, u32)>,
}

impl UnitSet {
    pub fn new(piece_len: usize) -> Self {
        let num_units = piece_len.div_ceil(UNIT_SIZE);
        let words = num_units.div_ceil(64);
        Self {
            bits: vec![0u64; words],
            num_units,
            piece_len,
            partial_intervals: Vec::new(),
        }
    }

    pub fn num_units(&self) -> usize {
        self.num_units
    }

    #[cfg(test)]
    pub fn piece_len(&self) -> usize {
        self.piece_len
    }

    #[inline]
    fn is_set(&self, unit: usize) -> bool {
        self.bits[unit / 64] & (1u64 << (unit % 64)) != 0
    }

    #[inline]
    fn set(&mut self, unit: usize) {
        self.bits[unit / 64] |= 1u64 << (unit % 64);
    }

    pub fn is_unit_set(&self, unit: usize) -> bool {
        if unit >= self.num_units {
            return false;
        }
        self.is_set(unit)
    }

    /// Mark every 1 KiB unit **fully covered** by the piece-relative byte range
    /// `[start, end)` as set.
    ///
    /// A unit `[unit_start, unit_end)` is covered when `unit_start >= start &&
    /// unit_end <= end`, with one exception: a **trailing short unit** (the final
    /// unit of the piece, whose length is `piece_len % UNIT_SIZE`) is treated as
    /// covered once a write reaches `piece_len` — that tail can never be fully
    /// covered by an aligned write, but the bytes after it do not exist, so a write
    /// to the end of the piece completes it. Units that are only partially written
    /// are left clear, so a read touching them fails fast.
    // Hot parsing/bitmap loop: keep speed optimization under release opt-level = "s".
    #[optimize(speed)]
    pub fn mark_range(&mut self, start: usize, end: usize) {
        let end = end.min(self.piece_len);
        if start >= end || self.num_units == 0 {
            return;
        }
        let first_unit = start / UNIT_SIZE;
        let last_unit = ((end - 1) / UNIT_SIZE).min(self.num_units - 1); // inclusive
        for unit in first_unit..=last_unit {
            let unit_start = unit * UNIT_SIZE;
            let unit_end = ((unit + 1) * UNIT_SIZE).min(self.piece_len);
            let fully_covered = unit_start >= start && unit_end <= end;
            let final_unit_reached =
                unit_end == self.piece_len && unit_start >= start && end >= self.piece_len;
            if fully_covered || final_unit_reached {
                self.set(unit);
            } else {
                // This write touched only part of `unit`. Record the covered
                // sub-range so a later write to the rest of the unit can merge
                // with it and promote the unit (multi-file boundary case).
                let sub_start = start.max(unit_start);
                let sub_end = end.min(unit_end);
                if sub_start < sub_end {
                    self.merge_partial(sub_start as u32, sub_end as u32);
                }
            }
        }
    }

    /// Record a partially-covered unit sub-range `[start, end)` (piece-relative)
    /// and promote every unit the growing union now fully covers.
    ///
    /// On a multi-file boundary a 16 KiB block is written as two `pwrite` calls
    /// (one per file), so the boundary unit is touched as `[u_start, X)` by the
    /// first file and `[X, unit_end)` by the second. Neither alone covers the
    /// unit, so without this merge the unit would stay clear forever and every
    /// `pread_exact` touching it would refuse — hanging the stream and looping
    /// the re-download. Coalescing the partial ranges and promoting the moment
    /// they cover a unit fixes that with O(1) heap in the common case (aligned
    /// writes never push a range here at all, leaving the Vec empty).
    fn merge_partial(&mut self, start: u32, end: u32) {
        self.partial_intervals.push((start, end));
        self.partial_intervals.sort_unstable();

        // Coalesce overlapping / touching ranges.
        let mut merged: Vec<(u32, u32)> = Vec::with_capacity(self.partial_intervals.len());
        for &(s, e) in &self.partial_intervals {
            if let Some(last) = merged.last_mut() {
                if s <= last.1 {
                    last.1 = last.1.max(e);
                    continue;
                }
            }
            merged.push((s, e));
        }

        // Promote every unit each merged range fully covers; keep only the
        // un-promotable remainders for future merges.
        self.partial_intervals.clear();
        for (mut s, e) in merged {
            while s < e {
                let unit = s as usize / UNIT_SIZE;
                let unit_start = unit * UNIT_SIZE;
                let unit_end = ((unit + 1) * UNIT_SIZE).min(self.piece_len);
                if s as usize <= unit_start && e as usize >= unit_end {
                    self.set(unit);
                    s = unit_end as u32;
                } else {
                    let keep_end = e.min(unit_end as u32);
                    self.partial_intervals.push((s, keep_end));
                    s = keep_end;
                }
            }
        }
    }

    /// Number of consecutive set units starting at `start_unit`.
    pub fn run_from(&self, start_unit: usize) -> usize {
        let mut n = 0;
        let mut u = start_unit;
        while u < self.num_units && self.is_set(u) {
            n += 1;
            u += 1;
        }
        n
    }

    #[cfg(test)]
    pub fn run_bytes_from(&self, start_unit: usize) -> usize {
        self.run_from(start_unit) * UNIT_SIZE
    }

    pub fn clear(&mut self) {
        self.bits.iter_mut().for_each(|w| *w = 0);
        self.partial_intervals.clear();
    }

    pub fn set_all(&mut self) {
        // Set every unit bit; spare bits past `num_units` are harmless because
        // every accessor bounds-checks against `num_units`.
        for w in self.bits.iter_mut() {
            *w = !0u64;
        }
    }

    /// Whether every unit is set. A zero-unit piece is never "all set".
    pub fn all_set(&self) -> bool {
        self.num_units > 0 && (0..self.num_units).all(|u| self.is_set(u))
    }

    /// Partial sub-ranges still waiting to merge into a full unit. Empty unless a
    /// write landed mid-unit (multi-file boundary). Exposed for tests.
    #[cfg(test)]
    pub(crate) fn partial_interval_count(&self) -> usize {
        self.partial_intervals.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // A piece of 3 * UNIT_SIZE + 512 bytes (uneven tail unit).
    const PIECE_LEN: usize = 3 * UNIT_SIZE + 512;

    #[test]
    fn new_piece_has_no_units_set() {
        let u = UnitSet::new(PIECE_LEN);
        assert_eq!(u.num_units(), 4, "3 full + 1 short tail unit");
        assert!(!u.all_set());
        assert_eq!(u.run_from(0), 0);
    }

    #[test]
    fn mark_exact_single_unit() {
        let mut u = UnitSet::new(PIECE_LEN);
        u.mark_range(UNIT_SIZE, 2 * UNIT_SIZE);
        assert!(u.is_unit_set(1));
        assert!(!u.is_unit_set(0));
        assert!(!u.is_unit_set(2));
    }

    #[test]
    fn mark_partially_covered_unit_leaves_it_clear() {
        let mut u = UnitSet::new(PIECE_LEN);
        // Write only the first half of unit 0.
        u.mark_range(0, UNIT_SIZE / 2);
        assert!(!u.is_unit_set(0), "partial unit must not be marked");
    }

    #[test]
    fn mark_full_piece_sets_all_including_tail_unit() {
        let mut u = UnitSet::new(PIECE_LEN);
        u.mark_range(0, PIECE_LEN);
        assert!(u.all_set(), "a full write covers every unit incl. the tail");
        assert_eq!(u.run_from(0), 4);
    }

    #[test]
    fn mark_range_spanning_units() {
        let mut u = UnitSet::new(PIECE_LEN);
        // Write units 1 and 2 fully (offsets 1024..3072).
        u.mark_range(UNIT_SIZE, 3 * UNIT_SIZE);
        assert!(!u.is_unit_set(0));
        assert!(u.is_unit_set(1));
        assert!(u.is_unit_set(2));
        // Unit 3 is the short tail (3072..3584). A write to 3072..3584 completes it.
        assert!(!u.is_unit_set(3));
        u.mark_range(3 * UNIT_SIZE, PIECE_LEN);
        assert!(u.is_unit_set(3), "tail unit completed by a write to piece end");
        assert_eq!(u.run_from(1), 3);
    }

    #[test]
    fn run_from_counts_consecutive_set_units() {
        let mut u = UnitSet::new(PIECE_LEN);
        u.mark_range(0, PIECE_LEN);
        u.clear();
        u.mark_range(UNIT_SIZE, 3 * UNIT_SIZE); // units 1,2
        assert_eq!(u.run_from(1), 2);
        assert_eq!(u.run_from(2), 1);
        assert_eq!(u.run_from(3), 0);
        assert_eq!(u.run_bytes_from(1), 2 * UNIT_SIZE);
    }

    #[test]
    fn out_of_bounds_unit_is_never_set() {
        let u = UnitSet::new(PIECE_LEN);
        assert!(!u.is_unit_set(u.num_units()));
        assert!(!u.is_unit_set(9999));
    }

    #[test]
    fn set_all_makes_every_unit_set() {
        let mut u = UnitSet::new(PIECE_LEN);
        u.set_all();
        assert!(u.all_set());
        assert_eq!(u.run_from(0), 4);
    }

    #[test]
    fn zero_length_piece() {
        let mut u = UnitSet::new(0);
        assert_eq!(u.num_units(), 0);
        // No-op, must not panic.
        u.mark_range(0, 100);
        assert!(!u.all_set());
        assert_eq!(u.run_from(0), 0);
    }

    // === multi-file boundary merge (BLOCKER 2 regression) ===

    #[test]
    fn boundary_unit_promoted_once_both_halves_are_written() {
        // Unit 0 is touched as [0, 300) by file A, then [300, 1024) by file B.
        // Neither alone covers the unit; the merge must promote it.
        let mut u = UnitSet::new(PIECE_LEN);
        u.mark_range(0, 300);
        assert!(!u.is_unit_set(0), "first half alone must not promote");
        assert_eq!(u.partial_interval_count(), 1, "one pending partial edge");

        u.mark_range(300, 1024);
        assert!(u.is_unit_set(0), "merged halves must promote unit 0");
        assert_eq!(u.partial_interval_count(), 0, "promoted unit must not linger as a partial");
    }

    #[test]
    fn boundary_unit_with_gap_stays_clear() {
        // [0, 300) + [301, 1024): the 1-byte hole at 300 must NOT be filled.
        let mut u = UnitSet::new(PIECE_LEN);
        u.mark_range(0, 300);
        u.mark_range(301, 1024);
        assert!(!u.is_unit_set(0), "a gap must prevent promotion (no zero-fill)");
        // Both partial edges are retained so a later write to [300, 301) merges.
        assert_eq!(u.partial_interval_count(), 2);

        // Closing the gap promotes the unit.
        u.mark_range(300, 301);
        assert!(u.is_unit_set(0));
        assert_eq!(u.partial_interval_count(), 0);
    }

    #[test]
    fn aligned_writes_leave_no_partial_edges() {
        // The common case: a 16 KiB aligned write covers whole units and must
        // not grow the partial-interval Vec at all (zero overhead).
        let mut u = UnitSet::new(PIECE_LEN);
        u.mark_range(0, 16 * UNIT_SIZE.min(PIECE_LEN));
        assert_eq!(u.partial_interval_count(), 0);
        assert!(u.is_unit_set(0));
    }

    #[test]
    fn multi_boundary_tail_unit_merges_to_end() {
        // The final short unit [3072, 3584): file A writes [3072, 3200), file B
        // writes [3200, PIECE_LEN). The merge must complete the tail unit.
        let mut u = UnitSet::new(PIECE_LEN);
        u.mark_range(3 * UNIT_SIZE, 3 * UNIT_SIZE + 128);
        assert!(!u.is_unit_set(3));
        u.mark_range(3 * UNIT_SIZE + 128, PIECE_LEN);
        assert!(u.is_unit_set(3), "merged tail must promote");
        assert_eq!(u.partial_interval_count(), 0);
    }
}
