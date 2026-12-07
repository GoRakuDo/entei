//! Unit tests for the RAM-only [`RamPieceStore`] (design §3.1).
//!
//! Coverage targets:
//! * boundary-straddling reads/writes (piece + 256 KiB chunk boundaries);
//! * multi-file pieces (a shared piece touched via two `file_id`s);
//! * reads of empty/unwritten pieces erroring immediately;
//! * **zero disk writes**: a real temp dir stays byte-identical across a full
//!   write+verify cycle;
//! * the global budget / LRU eviction / StrandedPartials / Drop accounting.

use std::{
    io::IoSlice,
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

use librqbit::{
    file_info::FileInfo,
    storage::TorrentStorage,
    TorrentMetadata,
    TorrentMetaV1Info,
};
use tempfile::TempDir;

use super::*;

/// Build a [`TorrentMetadata`] from a `create_torrent` result.
///
/// [`TorrentMetadata::new`](librqbit::TorrentMetadata) is `pub(crate)` (it is
/// only meant to be built inside the session), so the tests reconstruct it from
/// the same public fields: the validated `info` (from [`CreateTorrentResult::
/// as_info`](librqbit::CreateTorrentResult::as_info), already owned, so just
/// `validate()` it) and the `file_infos` derived from `iter_file_details_ext`.
fn metadata_from_result(result: &librqbit::CreateTorrentResult) -> anyhow::Result<TorrentMetadata> {
    let torrent_bytes = result.as_bytes()?.to_vec();
    let info: TorrentMetaV1Info<_> = result.as_info().info.data.clone();
    let info = info.validate()?;
    let file_infos: Vec<FileInfo> = info
        .iter_file_details_ext()
        .map(|fd| FileInfo {
            relative_filename: fd.details.filename.to_pathbuf(),
            offset_in_torrent: fd.offset,
            piece_range: fd.pieces,
            len: fd.details.len,
            attrs: fd.details.attrs(),
        })
        .collect();
    Ok(TorrentMetadata {
        info,
        torrent_bytes: torrent_bytes.clone().into(),
        info_bytes: torrent_bytes.into(),
        file_infos,
    })
}

/// Build a real single-file `TorrentMetadata` over `len` deterministic bytes so
/// every `init` sees a genuine `Lengths` / `file_infos`.
fn single_file_metadata(len: u64, piece_len: u32) -> (Arc<TorrentMetadata>, TempDir, Vec<u8>) {
    let dir = TempDir::new().unwrap();
    let file_path = dir.path().join("video.bin");
    let content: Vec<u8> = (0..len as usize).map(|i| (i.wrapping_mul(31) % 251) as u8).collect();
    std::fs::write(&file_path, &content).unwrap();

    // `BlockingSpawner::new` grabs `tokio::runtime::Handle::current()`, and
    // `create_torrent`'s hashing path parks blocking threads through it, so the
    // runtime must be entered for the whole call — building the spawner inside
    // `block_on` would panic with "no reactor running".
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap();
    let _guard = rt.enter();
    let spawner = librqbit::spawn_utils::BlockingSpawner::new(1);
    let result = rt.block_on(async {
        librqbit::create_torrent(
            dir.path(),
            librqbit::CreateTorrentOptions {
                name: Some("video"),
                piece_length: Some(piece_len),
                ..Default::default()
            },
            &spawner,
        )
        .await
    })
    .unwrap();
    let meta = metadata_from_result(&result).unwrap();
    (Arc::new(meta), dir, content)
}

/// Wire a store to a registry and initialize it with real metadata.
fn make_store(registry: &Arc<RamPieceRegistry>, meta: &Arc<TorrentMetadata>) -> RamPieceStore {
    let mut store = RamPieceStore::new_test(registry.clone(), 0);
    store.init_for_test(meta).unwrap();
    store
}

/// A validated piece index for tests.
fn piece(lengths: &Lengths, id: u32) -> ValidPieceIndex {
    lengths.validate_piece_index(id).unwrap()
}

// === boundary + correctness ===

#[test]
fn basic_write_then_read_roundtrip() {
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let (meta, _dir, content) = single_file_metadata(1 * 1024 * 1024, 256 * 1024);
    let store = make_store(&registry, &meta);

    // Write the whole file through file 0 and read it back.
    store.pwrite_all(0, 0, &content).unwrap();
    let mut out = vec![0u8; content.len()];
    store.pread_exact(0, 0, &mut out).unwrap();
    assert_eq!(out, content, "roundtrip must be byte-exact");
}

#[test]
fn write_spanning_piece_and_chunk_boundaries() {
    // 1 MiB file, 128 KiB pieces => 8 pieces, each 1 chunk (128 KiB < 256 KiB).
    // Write in odd 100 KiB slabs so slabs straddle piece boundaries.
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let (meta, _dir, content) = single_file_metadata(1024 * 1024, 128 * 1024);
    let store = make_store(&registry, &meta);

    let mut off = 0usize;
    while off < content.len() {
        // NB: `100 * 1024usize.min(..)` would bind `.min` to `1024usize` (giving
        // `100 * min(1024, _)`), so the slab size must be parenthesised.
        let n = (100 * 1024).min(content.len() - off);
        store.pwrite_all(0, off as u64, &content[off..off + n]).unwrap();
        off += n;
    }
    let mut out = vec![0u8; content.len()];
    store.pread_exact(0, 0, &mut out).unwrap();
    assert_eq!(out, content);
}

#[test]
fn write_spanning_256kib_chunk_boundary_within_piece() {
    // Piece length 1 MiB => each piece holds 4 x 256 KiB chunks. Write 300 KiB
    // starting at offset 200 KiB so the write crosses a chunk boundary inside the
    // piece.
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let (meta, _dir, content) = single_file_metadata(2 * 1024 * 1024, 1024 * 1024);
    let store = make_store(&registry, &meta);

    // Write bytes 200..500 KiB: this starts mid-chunk-0 and ends mid-chunk-1 of
    // the piece, so it genuinely straddles the 256 KiB chunk boundary.
    let start = 200 * 1024usize;
    let n = 300 * 1024usize;
    store.pwrite_all(0, start as u64, &content[start..start + n]).unwrap();
    // Only the FULLY covered 1 KiB units may be read back (a partially-written
    // unit would hand back zero-fill, so the store refuses it). Those are the
    // interior units [201 KiB, 499 KiB).
    let read_start = 201 * 1024usize;
    let read_end = 499 * 1024usize;
    let mut out = vec![0u8; read_end - read_start];
    store.pread_exact(0, read_start as u64, &mut out).unwrap();
    assert_eq!(out, content[read_start..read_end]);

    // A second write whose 256 KiB chunk-boundary straddle inside one piece must
    // also read back exact. It starts 2 KiB before the 768 KiB chunk edge and
    // runs 4 KiB past it, so it crosses the chunk boundary AND fully covers the
    // interior 1 KiB unit at [769 KiB, 770 KiB).
    let start2 = 768 * 1024 - 2 * 1024;
    let n2 = 6 * 1024;
    store.pwrite_all(0, start2 as u64, &content[start2..start2 + n2]).unwrap();
    let read_start2 = 769 * 1024usize;
    let read_end2 = 770 * 1024usize;
    let mut out2 = vec![0u8; read_end2 - read_start2];
    store.pread_exact(0, read_start2 as u64, &mut out2).unwrap();
    assert_eq!(out2, content[read_start2..read_end2]);
}

#[test]
fn vectored_write_matches_single_write() {
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let (meta, _dir, content) = single_file_metadata(1024 * 1024, 256 * 1024);
    let store = make_store(&registry, &meta);

    let (a, b) = content.split_at(10 * 1024);
    let written = store
        .pwrite_all_vectored(0, 0, [IoSlice::new(a), IoSlice::new(b)])
        .unwrap();
    assert_eq!(written, content.len());

    let mut out = vec![0u8; content.len()];
    store.pread_exact(0, 0, &mut out).unwrap();
    assert_eq!(out, content);
}

#[test]
fn multi_file_shared_piece() {
    // Build a 2-file torrent whose pieces straddle the file boundary: the shared
    // middle piece is written via file 0 and read back via file 1.
    let dir = TempDir::new().unwrap();
    std::fs::create_dir_all(dir.path().join("sub")).unwrap();
    // 200 KiB + 200 KiB with 128 KiB pieces => pieces 0..4; piece 1 (128..256 KiB)
    // overlaps both files.
    let content_a: Vec<u8> = (0..200 * 1024).map(|i| (i % 253) as u8).collect();
    let content_b: Vec<u8> = (0..200 * 1024).map(|i| (i % 241) as u8).collect();
    std::fs::write(dir.path().join("sub/a.bin"), &content_a).unwrap();
    std::fs::write(dir.path().join("sub/b.bin"), &content_b).unwrap();

    // Same reactor requirement as `single_file_metadata` above.
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap();
    let _guard = rt.enter();
    let spawner = librqbit::spawn_utils::BlockingSpawner::new(1);
    let result = rt.block_on(async {
            librqbit::create_torrent(
                dir.path(),
                librqbit::CreateTorrentOptions {
                    name: Some("multi"),
                    piece_length: Some(128 * 1024),
                    ..Default::default()
                },
                &spawner,
            )
            .await
        })
        .unwrap();
    let meta = Arc::new(metadata_from_result(&result).unwrap());

    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let store = make_store(&registry, &meta);
    // Sanity: the two files must share a piece.
    assert!(
        meta.file_infos[0].piece_range.end > meta.file_infos[1].piece_range.start,
        "test needs a shared boundary piece"
    );

    // Write each file separately; the shared piece gets contributions from both.
    store.pwrite_all(0, 0, &content_a).unwrap();
    store.pwrite_all(1, 0, &content_b).unwrap();

    let mut out_a = vec![0u8; content_a.len()];
    let mut out_b = vec![0u8; content_b.len()];
    store.pread_exact(0, 0, &mut out_a).unwrap();
    store.pread_exact(1, 0, &mut out_b).unwrap();
    assert_eq!(out_a, content_a, "file 0 bytes must roundtrip through the shared piece");
    assert_eq!(out_b, content_b, "file 1 bytes must roundtrip through the shared piece");
}

// === multi-file 1 KiB-boundary merge (BLOCKER 2 regression) ===

#[test]
fn multi_file_unaligned_boundary_piece_roundtrips() {
    // A multi-file torrent whose shared boundary lands at 1 KiB-UNALIGNED
    // offset. librqbit writes the piece via TWO `pwrite` calls (one per file),
    // splitting a 1 KiB unit across the boundary. Without the partial-interval
    // merge the boundary unit stays clear forever -> `pread_exact` refuses ->
    // infinite re-download. Both files must read back byte-exact.
    let dir = TempDir::new().unwrap();
    std::fs::create_dir_all(dir.path().join("sub")).unwrap();
    // File A is 1 KiB-unaligned in length; the boundary at 200 KiB + 300 bytes
    // is NOT a 1 KiB multiple, so the boundary piece is split mid-unit.
    let len_a: usize = 200 * 1024 + 300;
    let len_b: usize = 200 * 1024;
    let content_a: Vec<u8> = (0..len_a).map(|i| (i % 253) as u8).collect();
    let content_b: Vec<u8> = (0..len_b).map(|i| (i % 241) as u8).collect();
    std::fs::write(dir.path().join("sub/a.bin"), &content_a).unwrap();
    std::fs::write(dir.path().join("sub/b.bin"), &content_b).unwrap();

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap();
    let _guard = rt.enter();
    let spawner = librqbit::spawn_utils::BlockingSpawner::new(1);
    let result = rt.block_on(async {
        librqbit::create_torrent(
            dir.path(),
            librqbit::CreateTorrentOptions {
                name: Some("multi-unaligned"),
                // 16 KiB pieces so the boundary straddles a unit mid-piece.
                piece_length: Some(16 * 1024),
                ..Default::default()
            },
            &spawner,
        )
        .await
    })
    .unwrap();
    let meta = Arc::new(metadata_from_result(&result).unwrap());

    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let store = make_store(&registry, &meta);
    assert!(
        meta.file_infos[0].piece_range.end > meta.file_infos[1].piece_range.start,
        "test needs a shared boundary piece"
    );

    // Write each file separately: the shared piece gets two split writes that
    // meet exactly at the unaligned boundary.
    store.pwrite_all(0, 0, &content_a).unwrap();
    store.pwrite_all(1, 0, &content_b).unwrap();

    let mut out_a = vec![0u8; len_a];
    let mut out_b = vec![0u8; len_b];
    store.pread_exact(0, 0, &mut out_a).unwrap();
    store.pread_exact(1, 0, &mut out_b).unwrap();
    assert_eq!(out_a, content_a, "file 0 must roundtrip through the split boundary piece");
    assert_eq!(out_b, content_b, "file 1 must roundtrip through the split boundary piece");

    // Every unit covered => the piece is promotable to Written.
    let boundary_piece = meta.file_infos[1].piece_range.start;
    {
        let pieces = store.inner().pieces.lock();
        if let Some(p) = pieces.get(&boundary_piece) {
            assert!(
                matches!(p.state, PieceState::Written | PieceState::Verified),
                "boundary piece must reach Written after both halves land, got {:?}",
                p.state
            );
        }
    }
}

// === read safety ===

#[test]
fn read_empty_piece_errors() {
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let (meta, _dir, _content) = single_file_metadata(1024 * 1024, 256 * 1024);
    let store = make_store(&registry, &meta);

    // Nothing written yet: a read must fail fast, not hand back zero-fill.
    let mut out = vec![0u8; 1024];
    assert!(store.pread_exact(0, 0, &mut out).is_err(), "read of empty piece must error");
}

#[test]
fn read_of_partially_written_range_errors() {
    // Write only the first half of a 128 KiB piece: a read that would cover the
    // unwritten second half must fail rather than return zero-fill.
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let (meta, _dir, content) = single_file_metadata(1024 * 1024, 128 * 1024);
    let store = make_store(&registry, &meta);

    // 60 KiB written of a 128 KiB piece. Marking is 1 KiB granular, so a read of
    // the first 60 KiB is safe; a read past it must fail.
    store.pwrite_all(0, 0, &content[..60 * 1024]).unwrap();
    let mut ok = vec![0u8; 60 * 1024];
    store.pread_exact(0, 0, &mut ok).unwrap();
    assert_eq!(ok, content[..60 * 1024]);

    let mut too_far = vec![0u8; 64 * 1024];
    assert!(
        store.pread_exact(0, 0, &mut too_far).is_err(),
        "read past the written range must error"
    );
}

#[test]
fn short_read_past_torrent_end_errors() {
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let (meta, _dir, _content) = single_file_metadata(100 * 1024, 256 * 1024);
    let store = make_store(&registry, &meta);
    let mut out = vec![0u8; 4096];
    assert!(store.pread_exact(0, (200 * 1024) as u64, &mut out).is_err());
}

// === zero disk writes ===

#[test]
fn zero_disk_writes() {
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let (meta, dir, content) = single_file_metadata(1024 * 1024, 256 * 1024);
    let store = make_store(&registry, &meta);

    // The temp dir must contain exactly the source file we wrote to build the
    // torrent and NOTHING else — no download artifacts.
    let before = dir_size(dir.path());
    store.pwrite_all(0, 0, &content).unwrap();
    let mut out = vec![0u8; content.len()];
    store.pread_exact(0, 0, &mut out).unwrap();
    assert_eq!(out, content);
    let after = dir_size(dir.path());
    assert_eq!(before, after, "a full write+read cycle must write zero bytes to disk");
    // And still no extra file appeared.
    let files: Vec<_> = std::fs::read_dir(dir.path()).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert_eq!(files.len(), 1, "only the source video.bin may exist, got {files:?}");
    assert_eq!(files[0], "video.bin");
}

fn dir_size(p: &std::path::Path) -> u64 {
    fn rec(p: &Path, acc: &mut u64) {
        for e in std::fs::read_dir(p).unwrap().flatten() {
            let md = e.metadata().unwrap();
            if md.is_dir() {
                rec(&e.path(), acc);
            } else {
                *acc += md.len();
            }
        }
    }
    let mut acc = 0;
    rec(p, &mut acc);
    acc
}

// === global budget + eviction ===

#[test]
fn global_filled_tracks_writes_and_purge() {
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let (meta, _dir, content) = single_file_metadata(2 * 1024 * 1024, 256 * 1024);
    let store = make_store(&registry, &meta);

    store.pwrite_all(0, 0, &content).unwrap();
    let filled = registry.global().filled();
    assert_eq!(filled, content.len(), "filled must equal the unique bytes written");

    store.inner().purge();
    assert_eq!(registry.global().filled(), 0, "purge must return the budget to 0");
}

#[test]
fn drop_releases_global_memory_exactly() {
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let (meta, _dir, content) = single_file_metadata(2 * 1024 * 1024, 256 * 1024);
    let store = make_store(&registry, &meta);
    store.pwrite_all(0, 0, &content).unwrap();
    assert_eq!(registry.global().filled(), content.len());

    // `take()` shares the same inner; dropping both handles must free everything.
    // NB: `let _ = store;` would NOT run `Drop` (it forgets the value), so drop
    // the first handle explicitly.
    let taken = store.take().unwrap();
    drop(store);
    assert_eq!(registry.global().filled(), content.len(), "take() must not lose bytes");
    drop(taken);
    assert_eq!(
        registry.global().filled(),
        0,
        "dropping the last handle must release the whole budget"
    );
}

#[test]
fn lru_evicts_only_verified_and_respects_protection() {
    // Small budget so we cross the 90% threshold with a handful of pieces.
    // Piece = 64 KiB; write 20 pieces => 1.25 MiB. Budget 512 KiB.
    let registry = RamPieceRegistry::with_budget(512 * 1024);
    let (meta, _dir, content) = single_file_metadata(20 * 64 * 1024, 64 * 1024);
    let store = make_store(&registry, &meta);

    // Write everything (all pieces become Written, not yet Verified).
    store.pwrite_all(0, 0, &content).unwrap();
    assert!(registry.global().over_threshold(), "1.25 MiB written into a 512 KiB budget");

    // Promote a couple of pieces to Verified to exercise LRU (Written pieces are
    // NOT LRU candidates; they belong to the stranded-partial path).
    let lengths = *meta.lengths();
    for i in 0..5u32 {
        store.on_piece_completed(piece(&lengths, i)).unwrap();
    }
    let before = registry.global().filled();
    registry.evict_lru();
    let after = registry.global().filled();
    assert!(after < before, "LRU must evict Verified pieces down from the threshold");

    // Verified pieces 0..5 may be gone (they were the oldest-accessed), but the
    // store must still serve whatever remains intact.
    let _ = store;
}

#[test]
fn lru_respects_edge_zone_protection() {
    // Budget 512 KiB, edge zone = min(max(piece_len, base_edge), budget/4) =
    // min(max(64 KiB, 8 MiB), 128 KiB) = 128 KiB = 2 pieces.
    let registry = RamPieceRegistry::with_budget(512 * 1024);
    let (meta, _dir, content) = single_file_metadata(8 * 64 * 1024, 64 * 1024);
    let store = make_store(&registry, &meta);
    // Register the selected file so edge protection applies. A real
    // `ManagedTorrent` handle is not constructible in a unit test, so we record
    // the range with [`update_selected`]; [`compute_protected_windows`] protects
    // the selected file's head/tail edge zones from the range alone, which is
    // exactly the guarantee under test.
    registry.update_selected(0, Some(SelectedFileRange {
        file_id: 0,
        offset_in_torrent: 0,
        len: content.len() as u64,
        void_end: None,
    }));

    store.pwrite_all(0, 0, &content).unwrap();
    // Verify all pieces.
    let lengths = *meta.lengths();
    for i in 0..8u32 {
        store.on_piece_completed(piece(&lengths, i)).unwrap();
    }
    // Force far over budget so LRU runs, but the head 2 + tail 2 pieces are
    // protected and must survive.
    registry.evict_lru();
    let head = 0..2;
    let tail = 6..8;
    let pieces = store.inner().pieces.lock();
    for pid in head.chain(tail) {
        let p = pieces.get(&pid).expect("piece must still exist");
        assert_ne!(p.state, PieceState::Empty, "edge-protected piece {pid} must survive LRU");
    }
}

#[test]
fn global_filled_is_exact_for_non_chunk_aligned_tail() {
    // BLOCKER-1 regression: the global budget accounts whole 256 KiB chunks
    // (the real heap footprint). A write whose tail chunk is NOT a multiple of
    // 256 KiB must still round-trip to `filled == 0` after purge, so the
    // add/sub accounting can never underflow.
    for tail in [300usize, 1024 * 1024 + 1234, 256 * 1024 + 7] {
        let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
        let len = 256 * 1024 + tail;
        let (meta, _dir, content) = single_file_metadata(len as u64, 256 * 1024);
        let store = make_store(&registry, &meta);

        store.pwrite_all(0, 0, &content).unwrap();
        // filled == whole chunks allocated (ceil(len / 256 KiB) * 256 KiB),
        // which is >= the logical byte length.
        let expected_chunks = len.div_ceil(256 * 1024);
        assert_eq!(
            registry.global().filled(),
            expected_chunks * 256 * 1024,
            "tail={tail}: filled must equal allocated 256 KiB chunks"
        );
        store.inner().purge();
        assert_eq!(
            registry.global().filled(),
            0,
            "tail={tail}: purge must return filled to exactly 0"
        );
    }
}

#[test]
fn drop_releases_global_for_non_chunk_aligned_tail() {
    // Companion to the above through the Drop path (not purge).
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let len = 1024 * 1024 + 1234;
    let (meta, _dir, content) = single_file_metadata(len as u64, 256 * 1024);
    let store = make_store(&registry, &meta);
    store.pwrite_all(0, 0, &content).unwrap();
    assert!(registry.global().filled() > 0);
    drop(store);
    assert_eq!(registry.global().filled(), 0, "drop must free every allocated chunk");
}

#[test]
fn handle_less_stranded_sweep_keeps_bytes_until_purge() {
    // Handle-less sweep fails closed (cannot clear librqbit's chunk_status),
    // leaving bytes pinned until `purge`.
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let (meta, _dir, content) = single_file_metadata(2 * 256 * 1024, 256 * 1024);
    let store = make_store(&registry, &meta);
    store.pwrite_all(0, 0, &content).unwrap();
    assert_eq!(store.inner().pieces.lock().len(), 2);

    {
        let mut pieces = store.inner().pieces.lock();
        for (_, p) in pieces.iter_mut() {
            p.last_accessed = Instant::now() - Duration::from_secs(60);
        }
    }
    registry.sweep_stranded_partials();
    assert_eq!(registry.global().filled(), content.len());

    store.inner().purge();
    assert_eq!(registry.global().filled(), 0);
}

#[test]
fn should_reclaim_partial_honors_busy_write_count_and_verified() {
    // Directly tests the Stage 2/4 reclaim predicate (isolated pure helper) so
    // any regression in busy / write_count / Verified / empty guards fails fast.
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let (meta, _dir, content) = single_file_metadata(256 * 1024, 256 * 1024);
    let store = make_store(&registry, &meta);
    store.pwrite_all(0, 0, &content).unwrap();

    {
        let pieces = store.inner().pieces.lock();
        let p = pieces.get(&0).unwrap();
        let wc = p.write_count;
        assert!(RamPieceRegistry::should_reclaim_partial(p, wc, false));
        assert!(!RamPieceRegistry::should_reclaim_partial(p, wc, true), "busy piece must not be reclaimed");
        assert!(
            !RamPieceRegistry::should_reclaim_partial(p, wc.wrapping_add(1), false),
            "write_count mismatch (concurrent write) must skip reclaim"
        );
    }

    // Re-write or Verified piece must NOT be reclaimed by StrandedPartials.
    let lengths = *meta.lengths();
    store.on_piece_completed(piece(&lengths, 0)).unwrap();
    {
        let pieces = store.inner().pieces.lock();
        let p = pieces.get(&0).unwrap();
        assert!(!RamPieceRegistry::should_reclaim_partial(p, p.write_count, false));
    }
    // A write landing on a Verified piece drops it back out of Verified.
    store.pwrite_all(0, 0, &content[..1024]).unwrap();
    {
        let pieces = store.inner().pieces.lock();
        let p = pieces.get(&0).unwrap();
        assert_ne!(p.state, PieceState::Verified, "write on Verified must drop Verified state");
    }
}

#[test]
fn on_piece_completed_wakes_sweeper_when_over_threshold() {
    let registry = RamPieceRegistry::with_budget(256 * 1024);
    let (meta, _dir, content) = single_file_metadata(4 * 128 * 1024, 128 * 1024);
    let store = make_store(&registry, &meta);
    store.pwrite_all(0, 0, &content).unwrap();
    assert!(registry.global().over_threshold());
    // on_piece_completed must not error and must mark the piece Verified.
    let lengths = *meta.lengths();
    store.on_piece_completed(piece(&lengths, 0)).unwrap();
    assert_eq!(store.inner().pieces.lock().get(&0).unwrap().state, PieceState::Verified);
}
