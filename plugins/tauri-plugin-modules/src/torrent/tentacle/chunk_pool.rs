//! Fixed-size chunk free-list backing [`crate::torrent::tentacle::piece_store`].
//!
//! The `RamPieceStore` slices every piece into fixed [`CHUNK_SIZE`] (256 KiB)
//! buffers. Rather than malloc/free a 256 KiB block on every piece write, freed
//! chunks go back onto a free-list and are reused. The free-list is capped so a
//! burst of evictions does not hoard memory: above [`ChunkPool::max_free`] the
//! chunk is simply dropped back to the allocator.

/// Chunk size, in bytes. Chosen so a 16 MiB read-ahead covers 64 chunks.
pub const CHUNK_SIZE: usize = 256 * 1024;

/// Reuse cap on the free-list, in chunks (8 * 256 KiB = 2 MiB). See
/// [`ChunkPool::new`].
const MAX_FREE_CHUNKS: usize = 8;

use parking_lot::Mutex;

/// A free-list of fixed [`CHUNK_SIZE`] buffers.
pub struct ChunkPool {
    free: Mutex<Vec<Box<[u8]>>>,
    max_free: usize,
}

impl Default for ChunkPool {
    fn default() -> Self {
        Self::new()
    }
}

impl ChunkPool {
    /// `max_free = 8` chunks (8 * 256 KiB = 2 MiB): keep only a small reuse
    /// reserve on the free-list. On Android (64 MiB budget) the old
    /// `budget / 4` formula let up to 16 MiB of freed chunks pile up in the pool,
    /// eating a quarter of the budget as invisible RSS. 2 MiB is plenty for
    /// steady-state reuse (chunks cycle through acquire/release during playback)
    /// while guaranteeing the process stays inside the 64 MiB RSS target.
    pub fn new() -> Self {
        Self {
            free: Mutex::new(Vec::new()),
            max_free: MAX_FREE_CHUNKS,
        }
    }

    pub fn max_free(&self) -> usize {
        self.max_free
    }

    /// Size of every buffer this pool hands out (`CHUNK_SIZE`). The RAM budget
    /// accounts allocations in whole chunks, so this is the add/sub unit.
    pub fn chunk_size(&self) -> usize {
        CHUNK_SIZE
    }

    /// Take a buffer off the free-list, or allocate a fresh zeroed one.
    pub fn acquire(&self) -> Box<[u8]> {
        if let Some(chunk) = self.free.lock().pop() {
            return chunk;
        }
        vec![0u8; CHUNK_SIZE].into_boxed_slice()
    }

    /// Return a buffer to the free-list, or drop it if the free-list is full.
    ///
    /// Chunks not matching [`CHUNK_SIZE`] are dropped unconditionally (defensive:
    /// only this pool's `acquire` should ever hand one out).
    pub fn release(&self, chunk: Box<[u8]>) {
        if chunk.len() != CHUNK_SIZE {
            return;
        }
        let mut free = self.free.lock();
        if free.len() >= self.max_free {
            // Over the reuse cap: drop back to the allocator.
            return;
        }
        free.push(chunk);
    }

    /// Drop every cached chunk (used by `purge`, e.g. on exit / cancel).
    pub fn clear(&self) {
        self.free.lock().clear();
    }

    /// Number of chunks currently on the free-list.
    pub fn len(&self) -> usize {
        self.free.lock().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunk_size_is_256kib() {
        assert_eq!(CHUNK_SIZE, 256 * 1024);
    }

    #[test]
    fn acquire_hands_out_zeroed_256kib_buffers() {
        let pool = ChunkPool::new();
        let chunk = pool.acquire();
        assert_eq!(chunk.len(), CHUNK_SIZE);
        assert!(chunk.iter().all(|&b| b == 0));
    }

    #[test]
    fn release_then_acquire_reuses_the_same_allocation() {
        let pool = ChunkPool::new();
        let chunk = pool.acquire();
        // Write a sentinel so we can prove the SAME buffer came back (not a fresh
        // zeroed one). Reuse only happens through `release` -> `acquire` (a bare
        // `drop` returns the chunk to the allocator, not the free-list).
        let ptr = chunk.as_ptr();
        let mut chunk = chunk;
        chunk[0] = 7; // sentinel proving it is the SAME buffer, not fresh zeroed
        pool.release(chunk);

        let reused = pool.acquire();
        assert_eq!(reused.as_ptr(), ptr, "must reuse the released allocation");
        assert_eq!(reused[0], 7, "reuse hands back the exact buffer");
    }

    #[test]
    fn max_free_is_capped_at_8_chunks() {
        // Fixed 8-chunk (2 MiB) reuse reserve regardless of budget, so a large
        // budget cannot hoard freed chunks as invisible RSS.
        assert_eq!(ChunkPool::new().max_free(), 8);
    }

    #[test]
    fn release_drops_chunks_above_max_free() {
        let pool = ChunkPool::new();
        assert_eq!(pool.max_free(), 8);

        for _ in 0..8 {
            drop(pool.acquire());
        }
        for i in 0..8u8 {
            pool.release(vec![i; CHUNK_SIZE].into_boxed_slice());
        }
        assert_eq!(pool.len(), 8, "free-list fills to max_free");
        pool.release(vec![9u8; CHUNK_SIZE].into_boxed_slice()); // over cap -> dropped
        assert_eq!(pool.len(), 8, "free-list capped at max_free");
    }

    #[test]
    fn release_ignores_wrong_length() {
        let pool = ChunkPool::new();
        pool.release(vec![0u8; 128].into_boxed_slice());
        assert!(pool.is_empty(), "wrong-length chunk must be dropped");
    }

    #[test]
    fn clear_empties_the_pool() {
        let pool = ChunkPool::new();
        pool.release(vec![0u8; CHUNK_SIZE].into_boxed_slice());
        pool.release(vec![0u8; CHUNK_SIZE].into_boxed_slice());
        assert!(!pool.is_empty());
        pool.clear();
        assert!(pool.is_empty());
    }
}
