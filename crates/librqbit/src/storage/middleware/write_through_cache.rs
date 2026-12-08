/*
A storage middleware that caches pieces in memory, so that subsequent reads (for checksumming) are
free.

An example, untested and unproven to be useful.
*/

use std::num::NonZeroUsize;

use anyhow::Context;
use librqbit_core::lengths::{Lengths, ValidPieceIndex};
use lru::LruCache;
use parking_lot::RwLock;

use crate::{
    FileInfos, ManagedTorrentShared,
    storage::{StorageFactory, StorageFactoryExt, TorrentStorage},
    torrent_state::TorrentMetadata,
};

#[derive(Clone, Copy)]
pub struct WriteThroughCacheStorageFactory<U> {
    max_cache_bytes: u64,
    underlying: U,
}

impl<U> WriteThroughCacheStorageFactory<U> {
    pub fn new(max_cache_bytes: u64, underlying: U) -> Self {
        Self {
            max_cache_bytes,
            underlying,
        }
    }
}

impl<U: StorageFactory + Clone> StorageFactory for WriteThroughCacheStorageFactory<U> {
    type Storage = WriteThroughCacheStorage<U::Storage>;

    fn create(
        &self,
        shared: &crate::ManagedTorrentShared,
        metadata: &TorrentMetadata,
    ) -> anyhow::Result<Self::Storage> {
        let pieces = self
            .max_cache_bytes
            .div_ceil(metadata.info.lengths().default_piece_length() as u64)
            .try_into()?;
        let pieces = NonZeroUsize::new(pieces).context("bug: pieces == 0")?;
        let lru = RwLock::new(LruCache::new(pieces));
        Ok(WriteThroughCacheStorage {
            lru,
            underlying: self.underlying.create(shared, metadata)?,
            lengths: *metadata.info.lengths(),
            file_infos: metadata.file_infos.clone(),
        })
    }

    fn is_type_id(&self, type_id: std::any::TypeId) -> bool {
        self.underlying.is_type_id(type_id)
    }

    fn clone_box(&self) -> crate::storage::BoxStorageFactory {
        self.clone().boxed()
    }
}

pub struct WriteThroughCacheStorage<U> {
    lru: RwLock<LruCache<ValidPieceIndex, Box<[u8]>>>,
    lengths: Lengths,
    file_infos: FileInfos,
    underlying: U,
}

impl<U: TorrentStorage> TorrentStorage for WriteThroughCacheStorage<U> {
    fn pread_exact(&self, file_id: usize, offset: u64, buf: &mut [u8]) -> anyhow::Result<()> {
        let file = self.file_infos.get(file_id).context("wrong file")?;
        let current = self
            .lengths
            .compute_current_piece(offset, file.offset_in_torrent)
            .context("wrong piece")?;
        let mut g = self.lru.write();
        if let Some(p) = g.get(&current.id) {
            let start = current.piece_offset as usize;
            let end = start + buf.len();
            let pbuf = p.get(start..end).context("bugged length")?;
            buf.copy_from_slice(pbuf);
            return Ok(());
        }
        self.underlying.pread_exact(file_id, offset, buf)
    }

    fn pwrite_all(&self, file_id: usize, offset: u64, buf: &[u8]) -> anyhow::Result<()> {
        let file = self.file_infos.get(file_id).context("wrong file")?;
        let current = self
            .lengths
            .compute_current_piece(offset, file.offset_in_torrent)
            .context("wrong piece")?;
        let mut g = self.lru.write();
        let pbuf = g.get_or_insert_mut(current.id, || {
            vec![0; self.lengths.piece_length(current.id) as usize].into_boxed_slice()
        });
        let start = current.piece_offset as usize;
        let end = start + buf.len();
        pbuf.get_mut(start..end)
            .context("bugged range")?
            .copy_from_slice(buf);
        self.underlying.pwrite_all(file_id, offset, buf)
    }

    fn remove_file(&self, file_id: usize, filename: &std::path::Path) -> anyhow::Result<()> {
        self.underlying.remove_file(file_id, filename)
    }

    fn ensure_file_length(&self, file_id: usize, length: u64) -> anyhow::Result<()> {
        self.underlying.ensure_file_length(file_id, length)
    }

    fn take(&self) -> anyhow::Result<Box<dyn TorrentStorage>> {
        let replacement_cache = LruCache::new(NonZeroUsize::new(1).context("unreachable")?);
        let lru = std::mem::replace(&mut *self.lru.write(), replacement_cache);
        Ok(Box::new(WriteThroughCacheStorage {
            lru: RwLock::new(lru),
            underlying: self.underlying.take()?,
            lengths: self.lengths,
            file_infos: self.file_infos.clone(),
        }))
    }

    fn remove_directory_if_empty(&self, path: &std::path::Path) -> anyhow::Result<()> {
        self.underlying.remove_directory_if_empty(path)
    }

    fn init(
        &mut self,
        shared: &ManagedTorrentShared,
        metadata: &TorrentMetadata,
    ) -> anyhow::Result<()> {
        self.underlying.init(shared, metadata)
    }

    fn on_piece_completed(&self, piece_index: ValidPieceIndex) -> anyhow::Result<()> {
        self.underlying.on_piece_completed(piece_index)
    }

    fn on_piece_hash_failed(&self, piece_index: ValidPieceIndex) -> anyhow::Result<()> {
        // Drop the cached copy *before* the underlying store does its cleanup:
        // a piece that just failed SHA-1 must not be served from our LRU on the
        // re-pull, or the same bad bytes would be handed out again (and the
        // caller's `pread_exact` would keep succeeding against stale data).
        // `pop` (not `get` + defer) so the entry is gone even if the underlying
        // store ignores the callback.
        self.lru.write().pop(&piece_index);
        self.underlying.on_piece_hash_failed(piece_index)
    }

    fn readable_run(&self, file_id: usize, offset: u64) -> Option<u64> {
        self.underlying.readable_run(file_id, offset)
    }

    fn pread_available(
        &self,
        file_id: usize,
        offset: u64,
        buf: &mut [u8],
    ) -> anyhow::Result<Option<usize>> {
        self.underlying.pread_available(file_id, offset, buf)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::test_util::{
        NUM_PIECES, PIECE_LEN, Probe, assert_forwards_defaults, lengths,
    };

    fn make_storage(
        probe: Probe,
    ) -> WriteThroughCacheStorage<Probe> {
        WriteThroughCacheStorage {
            lru: RwLock::new(LruCache::new(NonZeroUsize::new(4).unwrap())),
            lengths: lengths(),
            file_infos: vec![crate::file_info::FileInfo {
                relative_filename: "test.dat".into(),
                offset_in_torrent: 0,
                len: PIECE_LEN as u64 * NUM_PIECES as u64,
                piece_range: 0..NUM_PIECES,
                attrs: Default::default(),
            }],
            underlying: probe,
        }
    }

    #[test]
    fn test_the_defaulted_methods_reach_the_underlying_storage() {
        let storage = make_storage(Probe::default());
        assert_forwards_defaults(&storage, &storage.underlying);
    }

    #[test]
    fn on_piece_hash_failed_drops_the_cached_copy() {
        let probe = Probe::default();
        let storage = make_storage(probe);
        let piece = lengths().validate_piece_index(0).unwrap();

        // Write the piece so it lands in the LRU.
        let chunk = vec![0xABu8; PIECE_LEN as usize];
        storage.pwrite_all(0, 0, &chunk).unwrap();
        assert!(
            storage.lru.write().contains(&piece),
            "pwrite_all must populate the LRU for the affected piece"
        );

        // Simulate SHA-1 failure: the cached (bad) copy must be dropped and
        // the callback forwarded.
        storage.on_piece_hash_failed(piece).unwrap();
        assert!(
            !storage.lru.write().contains(&piece),
            "on_piece_hash_failed must evict the cached copy, or the same bad \
             bytes would be served again on re-pull"
        );
        assert_eq!(
            *storage.underlying.hash_failed.lock(),
            vec![0],
            "on_piece_hash_failed must still reach the underlying store"
        );

        // And a subsequent read must go through to the underlying storage (the
        // Probe's pread_exact is a no-op that leaves the buffer untouched), not
        // be served from a resurrected cache entry.
        let mut buf = vec![0u8; PIECE_LEN as usize];
        storage.pread_exact(0, 0, &mut buf).unwrap();
        assert!(
            buf.iter().all(|&b| b == 0),
            "read after hash-failure must not be served from a stale cache entry"
        );
    }
}
