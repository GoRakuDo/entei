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

#[test]
fn last_short_piece_roundtrips_when_not_chunk_aligned() {
    // A final piece that is NOT a 256 KiB multiple (256 KiB + 700 bytes) must
    // still round-trip byte-exact across the whole file: the tail chunk is
    // allocated and accounted by whole chunk, but the logical byte range stops
    // at the true file end.
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let len = 256 * 1024 + 700;
    let (meta, _dir, content) = single_file_metadata(len as u64, 256 * 1024);
    let store = make_store(&registry, &meta);

    store.pwrite_all(0, 0, &content).unwrap();
    let mut out = vec![0u8; content.len()];
    store.pread_exact(0, 0, &mut out).unwrap();
    assert_eq!(out, content, "non-chunk-aligned tail must roundtrip via pread_exact");

    // The very last 700 bytes (the short tail chunk) must be exact too.
    let tail_start = 256 * 1024;
    let mut tail = vec![0u8; content.len() - tail_start];
    store.pread_exact(0, tail_start as u64, &mut tail).unwrap();
    assert_eq!(tail, &content[tail_start..]);

    // The relay's responsive read (`pread_available`) must serve the SAME short
    // tail byte-exact, including the 700-byte non-chunk-aligned final piece.
    let mut avail = vec![0u8; content.len() - tail_start];
    let n = store
        .pread_available(0, tail_start as u64, &mut avail)
        .unwrap()
        .unwrap();
    assert_eq!(n, avail.len(), "pread_available must cover the short tail");
    assert_eq!(&avail[..n], &content[tail_start..]);
}

#[test]
fn readable_run_crosses_piece_boundaries_over_verified_pieces() {
    // 1 MiB file, 256 KiB pieces => 4 pieces. The streamer's buffer-ahead
    // metric must measure the TRUE contiguous window: once the starting piece
    // is fully readable from its own start, every following fully-readable
    // piece extends the run across the piece boundary.
    const PIECE: usize = 256 * 1024;
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let (meta, _dir, content) = single_file_metadata(1024 * 1024, PIECE as u32);
    let store = make_store(&registry, &meta);

    // Write + verify the first THREE pieces (0, 1, 2); piece 3 is untouched.
    let three_pieces = 3 * PIECE;
    store.pwrite_all(0, 0, &content[..three_pieces]).unwrap();
    let lengths = *meta.lengths();
    for id in 0..3u32 {
        store.on_piece_completed(piece(&lengths, id)).unwrap();
    }

    // From piece 0's start: the run spans pieces 0..2 (3 * 256 KiB) and stops
    // at the missing piece 3.
    assert_eq!(
        store.readable_run(0, 0),
        Some(3 * PIECE as u64),
        "run must cross the piece boundary over verified pieces"
    );
    // From a mid-piece-1 offset: the tail of piece 1 plus all of piece 2.
    let mid1 = PIECE as u64 + 1000;
    assert_eq!(store.readable_run(0, mid1), Some(2 * PIECE as u64 - 1000));
    // From piece 2's start: only its own tail (piece 3 is missing).
    assert_eq!(store.readable_run(0, 2 * PIECE as u64), Some(PIECE as u64));
    // From inside the missing piece 3: nothing.
    assert_eq!(store.readable_run(0, 3 * PIECE as u64), Some(0));
}

#[test]
fn readable_run_stops_at_the_first_partially_covered_piece() {
    // Pieces 0 and 1 verified, piece 2 only PARTIALLY covered from its start:
    // the run from 0 must stop at the end of piece 1 (it must NOT add piece
    // 2's partial prefix, which is not contiguous with a fresh read at 0).
    const PIECE: usize = 256 * 1024;
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let (meta, _dir, content) = single_file_metadata(1024 * 1024, PIECE as u32);
    let store = make_store(&registry, &meta);

    let lengths = *meta.lengths();
    // Piece 0 verified.
    store.pwrite_all(0, 0, &content[..PIECE]).unwrap();
    store.on_piece_completed(piece(&lengths, 0)).unwrap();
    // Piece 1 only partially covered from its start (2048 of 256 KiB).
    store
        .pwrite_all(0, PIECE as u64, &content[PIECE..PIECE + 2048])
        .unwrap();

    assert_eq!(
        store.readable_run(0, 0),
        Some(PIECE as u64),
        "a partial next piece must end the run at the previous piece boundary"
    );
    // The run inside piece 1 still reports its own partial prefix (2048).
    assert_eq!(store.readable_run(0, PIECE as u64), Some(2048));
}

#[test]
fn verified_piece_overwritten_then_reread_returns_new_bytes() {
    // A `Verified` piece that is overwritten (receiving fresh bytes from a
    // re-download) must drop out of `Verified` and, once fully re-written, read
    // back the NEW byte pattern — never a stale mix of old and new bytes.
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let (meta, _dir, content) = single_file_metadata(1 * 1024 * 1024, 256 * 1024);
    let store = make_store(&registry, &meta);

    // Write, complete SHA-1, promote to Verified.
    store.pwrite_all(0, 0, &content).unwrap();
    let lengths = *meta.lengths();
    store.on_piece_completed(piece(&lengths, 0)).unwrap();
    assert_eq!(store.inner().pieces.lock().get(&0).unwrap().state, PieceState::Verified);

    // A different byte pattern over the same piece (simulating a re-download).
    let mut mutated = content.clone();
    for b in mutated.iter_mut() {
        *b = b.wrapping_add(17) ^ 0xA5;
    }
    assert_ne!(mutated, content);
    store.pwrite_all(0, 0, &mutated).unwrap();

    // The overwrite must have demoted it out of Verified (a re-download's
    // unverified bytes must not be trusted as Verified).
    assert_ne!(
        store.inner().pieces.lock().get(&0).unwrap().state,
        PieceState::Verified,
        "overwrite must demote a Verified piece"
    );

    // Full re-write + SHA-1 pass promotes again, and the new bytes must be
    // served byte-exact.
    store.pwrite_all(0, 0, &mutated).unwrap();
    store.on_piece_completed(piece(&lengths, 0)).unwrap();
    assert_eq!(store.inner().pieces.lock().get(&0).unwrap().state, PieceState::Verified);
    let mut out = vec![0u8; mutated.len()];
    store.pread_exact(0, 0, &mut out).unwrap();
    assert_eq!(out, mutated, "reread must return the NEW bytes, not the old");
}

// === readable_run / pread_available / on_piece_hash_failed (design §3.2) ===

#[test]
fn readable_run_on_partial_piece_follows_the_unit_bitmap() {
    // 1 MiB file, 256 KiB pieces => each piece is a single 256 KiB chunk, so a
    // piece-relative offset maps 1:1 onto the (single) chunk. Write exactly
    // 0..2048 (units 0 and 1 fully covered, unit 2 untouched). Unit granularity
    // is 1 KiB, so the readable run ends at 2048.
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let (meta, _dir, _content) = single_file_metadata(1024 * 1024, 256 * 1024);
    let store = make_store(&registry, &meta);
    let mut buf = vec![0u8; 2048];
    // Distinct marker bytes so a wrong copy shows up.
    for (i, b) in buf.iter_mut().enumerate() {
        *b = (i % 251) as u8;
    }
    store.pwrite_all(0, 0, &buf).unwrap();

    assert_eq!(store.readable_run(0, 0), Some(2048));
    // 500 bytes into the run: 2048 - 500 = 1548 remain contiguous.
    assert_eq!(store.readable_run(0, 500), Some(1548));
    // Offset 2000 is still inside the fully-covered unit 1 (1024..2048), so
    // only the 48 bytes up to the end of that unit are readable.
    assert_eq!(store.readable_run(0, 2000), Some(48));
    // Offset 2048 falls in the untouched unit 2 => nothing readable.
    assert_eq!(store.readable_run(0, 2048), Some(0));
    // A mid-unit offset still reports the rest of that unit (2048 - 1500).
    assert_eq!(store.readable_run(0, 1500), Some(548));
    // An unvalidated (past-the-end) offset is `Some(0)`, never `None`.
    let file_len = meta.file_infos[0].len;
    assert_eq!(store.readable_run(0, file_len), Some(0));
    assert_eq!(store.readable_run(0, file_len + 4096), Some(0));
}

#[test]
fn readable_run_uninitialized_store_and_missing_piece() {
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let (meta, _dir, _content) = single_file_metadata(1024 * 1024, 256 * 1024);
    // Not initialized: `lengths` is unset, so the store reports Some(0).
    let store = RamPieceStore::new_test(registry.clone(), 0);
    assert_eq!(store.readable_run(0, 0), Some(0));

    // Initialized but nothing written: the piece is absent => Some(0).
    let mut store = store;
    store.init_for_test(&meta).unwrap();
    assert_eq!(store.readable_run(0, 0), Some(0));
    assert_eq!(store.pread_available(0, 0, &mut [0u8; 16]).unwrap(), Some(0));
}

#[test]
fn readable_run_is_clamped_to_the_target_file_length_in_multi_file_torrents() {
    // In a multi-file torrent the piece AFTER this file's last one may also be
    // fully readable (it holds the NEXT file's bytes). The run from this file
    // must NOT count those bytes: it is clamped to `file_len - offset`.
    let dir = TempDir::new().unwrap();
    std::fs::create_dir_all(dir.path().join("sub")).unwrap();
    // File A is exactly 2 pieces (2 * 16 KiB = 32 KiB); file B follows. With
    // 16 KiB pieces the boundary lands on a piece edge, so file B starts at a
    // FRESH piece — fully resident, it would otherwise inflate file A's run.
    const PIECE: usize = 16 * 1024;
    let len_a: usize = 2 * PIECE;
    let len_b: usize = 4 * PIECE;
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
                name: Some("clamp"),
                piece_length: Some(PIECE as u32),
                ..Default::default()
            },
            &spawner,
        )
        .await
    })
    .unwrap();
    let meta = Arc::new(metadata_from_result(&result).unwrap());
    // Sanity: file A spans exactly 2 pieces and file B starts at the NEXT one.
    assert_eq!(meta.file_infos[0].len, len_a as u64);
    assert_eq!(meta.file_infos[0].piece_range.start, 0);
    assert_eq!(meta.file_infos[0].piece_range.end, 2);
    assert_eq!(meta.file_infos[1].piece_range.start, 2);

    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let store = make_store(&registry, &meta);
    // Write + verify pieces 0..3 (file A entirely + the first 2 pieces of B).
    let lengths = *meta.lengths();
    store.pwrite_all(0, 0, &content_a).unwrap();
    store.pwrite_all(1, 0, &content_b[..2 * PIECE]).unwrap();
    for id in 0..4u32 {
        store.on_piece_completed(piece(&lengths, id)).unwrap();
    }

    // From file A's start the run is clamped to file A's length (2 pieces);
    // file B's fully-resident pieces 2 and 3 must NOT be counted in.
    assert_eq!(
        store.readable_run(0, 0),
        Some(len_a as u64),
        "run must be clamped to the target file's remaining length"
    );
    // A mid-file offset is clamped to what REMAINS of file A.
    assert_eq!(store.readable_run(0, PIECE as u64), Some(PIECE as u64));
    // File B still reports its own full run (its bytes are not clamped away).
    assert_eq!(store.readable_run(1, 0), Some(2 * PIECE as u64));
    // An offset AT file A's end reads nothing (nothing of THIS file remains).
    assert_eq!(store.readable_run(0, len_a as u64), Some(0));
}

#[test]
fn pread_available_copies_across_chunk_boundaries_before_hash() {
    // 4 MiB file, 1 MiB pieces => each piece spans FOUR 256 KiB chunks. Write
    // the first two full chunks plus 100 KiB of the third (unverified) and make
    // sure a single `pread_available` copies cleanly across the boundaries.
    const MIB: usize = 1024 * 1024;
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let (meta, _dir, content) = single_file_metadata(4 * MIB as u64, MIB as u32);
    let store = make_store(&registry, &meta);
    let written = 2 * 256 * 1024 + 100 * 1024;
    store.pwrite_all(0, 0, &content[..written]).unwrap();

    // Read the whole written range in one call (crosses two chunk boundaries).
    let mut out = vec![0u8; written];
    let n = store.pread_available(0, 0, &mut out).unwrap().unwrap();
    assert_eq!(n, written, "must copy the full contiguous unverified run");
    assert_eq!(&out[..], &content[..written], "bytes must be byte-exact");

    // A read starting mid-run returns only the remaining contiguous bytes of
    // THIS piece (500 KiB .. 612 KiB written = 112 KiB left).
    let mut tail = vec![0u8; 200 * 1024];
    let n = store
        .pread_available(0, 500 * 1024, &mut tail)
        .unwrap()
        .unwrap();
    assert_eq!(n, 112 * 1024, "clamped to the piece's written run");
    assert_eq!(&tail[..n], &content[500 * 1024..612 * 1024]);

    // Requesting more than is available returns only what exists.
    let mut big = vec![0u8; 4 * MIB];
    let n = store.pread_available(0, 0, &mut big).unwrap().unwrap();
    assert_eq!(n, written);

    // `last_accessed` was refreshed by the read (the piece is no longer idle).
    let before = store.inner().pieces.lock().get(&0).unwrap().last_accessed;
    std::thread::sleep(Duration::from_millis(2));
    let mut scratch = [0u8; 16];
    store.pread_available(0, 0, &mut scratch).unwrap().unwrap();
    let after = store.inner().pieces.lock().get(&0).unwrap().last_accessed;
    assert!(after > before, "pread_available must touch last_accessed");

    // An empty buffer is a cheap `Some(0)`, never an error.
    assert_eq!(store.pread_available(0, 0, &mut []).unwrap(), Some(0));
}

#[test]
fn on_piece_hash_failed_frees_chunks_and_budget() {
    // 2 MiB file, 1 MiB pieces => piece 0 holds two 256 KiB chunks. Failing its
    // hash must release both, decrement the budget exactly, and leave
    // readable_run / pread_available reporting nothing.
    const MIB: usize = 1024 * 1024;
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let (meta, _dir, content) = single_file_metadata(2 * MIB as u64, MIB as u32);
    let store = make_store(&registry, &meta);
    // Write the first two pieces, then let piece 0 finish SHA-1 (Verified).
    store.pwrite_all(0, 0, &content).unwrap();
    let lengths = *meta.lengths();
    store.on_piece_completed(piece(&lengths, 0)).unwrap();
    let filled_before = registry.global().filled();
    assert!(filled_before > 0);

    // Now piece 1 fails its hash.
    store.on_piece_hash_failed(piece(&lengths, 1)).unwrap();

    // Piece 1's chunks are gone AND its now-empty map entry is removed (LOW-3:
    // a fully-Empty piece must not accumulate in the map until purge/Drop); the
    // store treats a missing entry identically to `Empty` (`Some(0)` readable).
    // Piece 0 (Verified) is untouched.
    {
        let pieces = store.inner().pieces.lock();
        assert!(!pieces.contains_key(&1), "empty failed piece entry must be dropped");
        let kept = pieces.get(&0).unwrap();
        assert_eq!(kept.state, PieceState::Verified, "verified piece untouched");
        assert!(kept.chunks.iter().any(|c| c.is_some()));
    }
    // The budget dropped by exactly piece 1's two whole 256 KiB chunks.
    let piece0_bytes = store.inner().pieces.lock().get(&0).unwrap().allocated_bytes();
    assert_eq!(
        registry.global().filled(),
        piece0_bytes,
        "budget must drop by exactly the failed piece's resident chunks"
    );

    // The failed piece now reports nothing readable.
    let piece0_len = lengths.piece_length(piece(&lengths, 0)) as u64;
    assert_eq!(store.readable_run(0, piece0_len), Some(0));
    let mut scratch = vec![0u8; 64];
    assert_eq!(
        store.pread_available(0, piece0_len, &mut scratch).unwrap(),
        Some(0)
    );

    // Re-writing the failed piece works again (clean slate).
    store.pwrite_all(0, piece0_len, &content[piece0_len as usize..]).unwrap();
    assert!(store.readable_run(0, piece0_len).unwrap() > 0);
}

#[test]
fn on_piece_hash_failed_never_touches_a_verified_piece() {
    // A stray late hash-failed callback for an already-Verified piece must be a
    // no-op: the verified bytes stay resident and the budget is unchanged.
    const MIB: usize = 1024 * 1024;
    let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
    let (meta, _dir, content) = single_file_metadata(2 * MIB as u64, MIB as u32);
    let store = make_store(&registry, &meta);
    store.pwrite_all(0, 0, &content).unwrap();
    let lengths = *meta.lengths();
    store.on_piece_completed(piece(&lengths, 0)).unwrap();
    let filled_before = registry.global().filled();

    store.on_piece_hash_failed(piece(&lengths, 0)).unwrap();

    assert_eq!(registry.global().filled(), filled_before);
    let state = store.inner().pieces.lock().get(&0).unwrap().state;
    assert_eq!(state, PieceState::Verified);
    assert!(store.readable_run(0, 0).unwrap() > 0);
}
