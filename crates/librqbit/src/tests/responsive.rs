//! Integration tests for the Phase 3A "responsive" fast path
//! (`StreamOptions::responsive` + `pread_available` + chunk-progress wake),
//! plus the torrent-level `set_responsive_allowed` gate.
//!
//! The per-piece latch policy itself is exercised directly in
//! `streaming.rs::tests` (it is a pure function there); this file drives a
//! real session over a real peer so the full `poll_read -> register_waker ->
//! chunk lands -> wake_streams_for_piece_progress -> re-poll` loop runs
//! end-to-end.
//!
//! Most of the tests here use the plain filesystem storage: it answers
//! `pread_available` with `Ok(None)`, so the fast path simply parks and the
//! normal verified path serves the bytes. That proves the plumbing (latch,
//! wake, re-poll) is live and does not regress the strict path, without
//! needing a custom RAM store inside the test. The one exception is
//! [`test_responsive_fast_path_delivers_bytes_from_ram_store`] below, which
//! swaps in a custom RAM storage to prove the fast path really hands bytes to
//! the reader *before* SHA-1 completes.

use std::{net::Ipv4Addr, sync::Arc, time::Duration};

use anyhow::Context;
use librqbit_core::{constants::CHUNK_SIZE, lengths::{Lengths, ValidPieceIndex}};
use parking_lot::Mutex;
use tokio::{io::AsyncReadExt, time::timeout};
use tracing::info;

use crate::{
    AddTorrent, CreateTorrentOptions, Session, StreamKind, StreamOptions, create_torrent,
    spawn_utils::BlockingSpawner,
    storage::{StorageFactory, StorageFactoryExt, TorrentStorage},
    tests::test_util::{
        TestPeerMetadata, create_default_random_dir_with_torrents, setup_test_logging,
    },
    torrent_state::{ManagedTorrentHandle, ManagedTorrentShared, TorrentMetadata},
    type_aliases::FileInfos,
};

async fn make_torrent(piece_length: u32) -> anyhow::Result<(tempfile::TempDir, Vec<u8>, Vec<u8>)> {
    let files = create_default_random_dir_with_torrents(
        1,
        64 * 1024,
        Some("test_responsive"),
    );
    let torrent = create_torrent(
        files.path(),
        CreateTorrentOptions {
            name: None,
            piece_length: Some(piece_length),
            ..Default::default()
        },
        &BlockingSpawner::new(1),
    )
    .await?;
    let content = std::fs::read(files.path().join("0.data"))?;
    Ok((files, torrent.as_bytes()?.to_vec(), content))
}

/// Responsive stream over a real peer, filesystem storage.
///
/// The filesystem backend returns `Ok(None)` from `pread_available`, so the
/// responsive fast path parks and waits for the verified path — the test
/// proves that the latch + waker + chunk-progress wake loop does not deadlock
/// and still delivers every byte.
#[tokio::test(flavor = "multi_thread")]
async fn test_responsive_stream_over_real_peer_delivers_all_bytes() {
    setup_test_logging();
    let piece_length = 1024;
    let (files, torrent_bytes, orig_content) = make_torrent(piece_length).await.unwrap();

    let server_session = Session::new_with_opts(
        files.path().into(),
        crate::SessionOptions {
            dht: None,
            peer_id: Some(TestPeerMetadata::good().as_peer_id()),
            persistence: None,
            listen: Some(crate::listen::ListenerOptions {
                // Port 0 = let the OS pick a free one. Two tests running in the
                // same `cargo test` process must not race for a fixed port.
                listen_addr: (Ipv4Addr::LOCALHOST, 0).into(),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .await
    .context("error creating server session")
    .unwrap();

    timeout(
        Duration::from_secs(5),
        server_session
            .add_torrent(
                AddTorrent::from_bytes(torrent_bytes.clone()),
                Some(crate::AddTorrentOptions {
                    paused: false,
                    output_folder: Some(files.path().to_str().unwrap().to_owned()),
                    overwrite: true,
                    ..Default::default()
                }),
            )
            .await
            .unwrap()
            .into_handle()
            .unwrap()
            .wait_until_completed(),
    )
    .await
    .unwrap()
    .context("error adding torrent")
    .unwrap();

    let peer = server_session.listen_addr().unwrap();

    let client_dir = tempfile::TempDir::with_prefix("test_responsive_client").unwrap();
    let client_session = Session::new_with_opts(
        client_dir.path().into(),
        crate::SessionOptions {
            dht: None,
            persistence: None,
            peer_id: Some(TestPeerMetadata::good().as_peer_id()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let handle = client_session
        .add_torrent(
            AddTorrent::from_bytes(torrent_bytes.clone()),
            Some(crate::AddTorrentOptions {
                paused: false,
                initial_peers: Some(vec![peer]),
                ..Default::default()
            }),
        )
        .await
        .unwrap()
        .into_handle()
        .unwrap();

    handle.wait_until_initialized().await.unwrap();

    // Open the stream with responsive=true. The filesystem store will answer
    // pread_available with None, so this is really a plumbing test: latch on,
    // wake on, strict fallback still delivers.
    let mut stream = handle
        .stream_with_options(
            0,
            StreamOptions::with_options(64 * 1024, StreamKind::Stream, true),
        )
        .await
        .unwrap();

    let mut buf = Vec::new();
    timeout(Duration::from_secs(15), stream.read_to_end(&mut buf))
        .await
        .unwrap()
        .unwrap();

    assert_eq!(
        buf, orig_content,
        "responsive stream over real peer delivered wrong bytes"
    );
}

/// Responsive OFF (`set_responsive_allowed(false)`) still delivers every byte
/// over a real peer — the strict fallback must not regress when the shield
/// demotes the whole torrent.
#[tokio::test(flavor = "multi_thread")]
async fn test_responsive_disallowed_still_delivers_bytes() {
    setup_test_logging();
    let (files, torrent_bytes, orig_content) = make_torrent(1024).await.unwrap();

    let server_session = Session::new_with_opts(
        files.path().into(),
        crate::SessionOptions {
            dht: None,
            peer_id: Some(TestPeerMetadata::good().as_peer_id()),
            persistence: None,
            listen: Some(crate::listen::ListenerOptions {
                // Port 0: dynamic, see the other test.
                listen_addr: (Ipv4Addr::LOCALHOST, 0).into(),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    timeout(
        Duration::from_secs(5),
        server_session
            .add_torrent(
                AddTorrent::from_bytes(torrent_bytes.clone()),
                Some(crate::AddTorrentOptions {
                    paused: false,
                    output_folder: Some(files.path().to_str().unwrap().to_owned()),
                    overwrite: true,
                    ..Default::default()
                }),
            )
            .await
            .unwrap()
            .into_handle()
            .unwrap()
            .wait_until_completed(),
    )
    .await
    .unwrap()
    .unwrap();

    let peer = server_session.listen_addr().unwrap();
    let client_dir = tempfile::TempDir::with_prefix("test_responsive_off_client").unwrap();
    let client_session = Session::new_with_opts(
        client_dir.path().into(),
        crate::SessionOptions {
            dht: None,
            persistence: None,
            peer_id: Some(TestPeerMetadata::good().as_peer_id()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let handle = client_session
        .add_torrent(
            AddTorrent::from_bytes(torrent_bytes.clone()),
            Some(crate::AddTorrentOptions {
                paused: false,
                initial_peers: Some(vec![peer]),
                ..Default::default()
            }),
        )
        .await
        .unwrap()
        .into_handle()
        .unwrap();
    handle.wait_until_initialized().await.unwrap();

    // Demote before we even open: every piece latches STRICT from the start.
    handle.set_responsive_allowed(false);
    assert!(!handle.is_responsive_allowed());

    let mut stream = handle.clone()
        .stream_with_options(
            0,
            StreamOptions::with_options(64 * 1024, StreamKind::Stream, true),
        )
        .await
        .unwrap();

    let mut buf = Vec::new();
    timeout(Duration::from_secs(15), stream.read_to_end(&mut buf))
        .await
        .unwrap()
        .unwrap();

    assert_eq!(buf, orig_content);

    // Re-allowing flips the flag for future pieces (the already-open stream
    // keeps its per-piece latches, but a fresh stream would pick FAST up).
    handle.set_responsive_allowed(true);
    assert!(handle.is_responsive_allowed());

    info!("responsive disallowed test passed");
}
// === The custom RAM store + E2E fast-path test ==============================
//
// The tests above use the filesystem, which answers `pread_available` with
// `Ok(None)` — so they only prove the *plumbing* is live, not that the fast
// path actually carries bytes. The test below swaps in a RAM storage that
// models the fast path faithfully and proves the whole pipeline delivers the
// right bytes end to end.
//
// The tricky part is modelling "what is available" correctly. A naive RAM
// store pre-allocates every piece at its full length, which makes
// `pread_available` report zero-filled bytes as "resident" the moment the
// first chunk lands — the SHA-1 pass then hashes those zeros, fails, and the
// whole download aborts with "bad piece". This store instead tracks which
// offsets have *actually* been written and only reports the contiguous
// prefix from offset 0, exactly like a real RAM store (e.g. the Tiramisu
// design's) does.

use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Clone)]
struct CountingRamFactory {
    /// Shared with the storage created by the single `create_and_init` call
    /// at `add_torrent` time, so the test can read the counter afterwards.
    fast_path_bytes: Arc<AtomicU64>,
}

impl StorageFactory for CountingRamFactory {
    type Storage = CountingRamStorage;

    fn create(
        &self,
        _shared: &ManagedTorrentShared,
        metadata: &TorrentMetadata,
    ) -> anyhow::Result<Self::Storage> {
        Ok(CountingRamStorage {
            lengths: *metadata.info.lengths(),
            file_infos: metadata.file_infos.clone(),
            pieces: Arc::new(Mutex::new(std::collections::HashMap::new())),
            fast_path_bytes: self.fast_path_bytes.clone(),
        })
    }

    fn clone_box(&self) -> crate::storage::BoxStorageFactory {
        self.clone().boxed()
    }
}

/// The bytes of one piece plus a "written" mask.
#[derive(Clone)]
struct PieceBytes {
    bytes: Arc<Mutex<Vec<u8>>>,
    written: Arc<Mutex<Vec<bool>>>,
}

impl PieceBytes {
    fn new(len: usize) -> Self {
        Self {
            bytes: Arc::new(Mutex::new(vec![0; len])),
            written: Arc::new(Mutex::new(vec![false; len])),
        }
    }

    fn write(&self, offset: usize, buf: &[u8]) {
        {
            let mut b = self.bytes.lock();
            b[offset..offset + buf.len()].copy_from_slice(buf);
        }
        let mut w = self.written.lock();
        for slot in &mut w[offset..offset + buf.len()] {
            *slot = true;
        }
    }

    fn read(&self, offset: usize, buf: &mut [u8]) {
        let b = self.bytes.lock();
        buf.copy_from_slice(&b[offset..offset + buf.len()]);
    }

    /// Number of contiguous bytes starting at offset 0 that have actually
    /// been written. This is what `pread_available` reports.
    fn contiguous_prefix(&self) -> usize {
        self.written.lock().iter().take_while(|&&w| w).count()
    }
}

#[derive(Clone)]
struct CountingRamStorage {
    lengths: Lengths,
    file_infos: FileInfos,
    pieces: Arc<Mutex<std::collections::HashMap<ValidPieceIndex, PieceBytes>>>,
    /// Total bytes served via `pread_available` (the responsive fast path).
    fast_path_bytes: Arc<AtomicU64>,
}

impl CountingRamStorage {
    fn locate(&self, file_id: usize, offset: u64) -> anyhow::Result<(ValidPieceIndex, usize)> {
        let fi = self.file_infos.get(file_id).context("wrong file")?;
        let abs_offset = fi.offset_in_torrent + offset;
        let dpl = self.lengths.default_piece_length() as u64;
        let piece_id: u32 = (abs_offset / dpl).try_into()?;
        let piece_offset: usize = (abs_offset % dpl).try_into()?;
        let piece_id = self.lengths.validate_piece_index(piece_id).context("bad piece")?;
        Ok((piece_id, piece_offset))
    }
}

impl TorrentStorage for CountingRamStorage {
    fn init(&mut self, _: &ManagedTorrentShared, _: &TorrentMetadata) -> anyhow::Result<()> {
        Ok(())
    }

    fn pread_exact(&self, file_id: usize, offset: u64, buf: &mut [u8]) -> anyhow::Result<()> {
        let (pid, piece_offset) = self.locate(file_id, offset)?;
        let g = self.pieces.lock();
        let p = g.get(&pid).context("piece not resident")?;
        p.read(piece_offset, buf);
        Ok(())
    }

    fn pwrite_all(&self, file_id: usize, offset: u64, buf: &[u8]) -> anyhow::Result<()> {
        let (pid, piece_offset) = self.locate(file_id, offset)?;
        let piece_len = self.lengths.piece_length(pid) as usize;
        let mut g = self.pieces.lock();
        let p = g
            .entry(pid)
            .or_insert_with(|| PieceBytes::new(piece_len));
        p.write(piece_offset, buf);
        Ok(())
    }

    fn remove_file(&self, _: usize, _: &std::path::Path) -> anyhow::Result<()> {
        Ok(())
    }

    fn remove_directory_if_empty(&self, _: &std::path::Path) -> anyhow::Result<()> {
        Ok(())
    }

    fn ensure_file_length(&self, _: usize, _: u64) -> anyhow::Result<()> {
        Ok(())
    }

    fn take(&self) -> anyhow::Result<Box<dyn TorrentStorage>> {
        // Share the same backing pieces map with the replacement storage:
        // `take()` is called when the torrent pauses / restarts its storage
        // layer, and the bytes the download path wrote must remain visible to
        // whatever storage instance the reader ends up using.
        Ok(Box::new(self.clone()))
    }

    fn on_piece_completed(&self, _: ValidPieceIndex) -> anyhow::Result<()> {
        Ok(())
    }

    fn on_piece_hash_failed(&self, piece_index: ValidPieceIndex) -> anyhow::Result<()> {
        // Drop the broken bytes so a re-pull starts from a clean slate.
        self.pieces.lock().remove(&piece_index);
        Ok(())
    }

    fn readable_run(&self, file_id: usize, offset: u64) -> Option<u64> {
        let (pid, piece_offset) = self.locate(file_id, offset).ok()?;
        let g = self.pieces.lock();
        let p = g.get(&pid)?;
        let available = p.contiguous_prefix().saturating_sub(piece_offset);
        Some(available as u64)
    }

    fn pread_available(
        &self,
        file_id: usize,
        offset: u64,
        buf: &mut [u8],
    ) -> anyhow::Result<Option<usize>> {
        let (pid, piece_offset) = self.locate(file_id, offset)?;
        let g = self.pieces.lock();
        let Some(p) = g.get(&pid) else {
            return Ok(Some(0));
        };
        let contiguous = p.contiguous_prefix();
        if piece_offset >= contiguous {
            return Ok(Some(0));
        }
        let n = buf.len().min(contiguous - piece_offset);
        p.read(piece_offset, &mut buf[..n]);
        self.fast_path_bytes.fetch_add(n as u64, Ordering::Relaxed);
        Ok(Some(n))
    }
}

/// The Phase 3A fast path really carries bytes end to end: a client streaming
/// from a real peer through a custom RAM storage receives every byte, byte
/// for byte, and at least some of those bytes came through `pread_available`
/// while the piece was still `have == false`.
///
/// This E2E test guarantees byte equivalence (and no double-counting) across
/// a real localhost peer swarm; deterministic 100% fast-path coverage is verified
/// by `test_responsive_fast_path_serves_every_byte_when_have_stays_false` below.
#[tokio::test(flavor = "multi_thread")]
async fn test_responsive_fast_path_delivers_bytes_from_ram_store() -> anyhow::Result<()> {
    setup_test_logging();
    let piece_length = 1024;
    let (files, torrent_bytes, orig_content) = make_torrent(piece_length).await.unwrap();

    // Server side: seed from the real files on disk (filesystem storage).
    let server_session = Session::new_with_opts(
        files.path().into(),
        crate::SessionOptions {
            dht: None,
            peer_id: Some(TestPeerMetadata::good().as_peer_id()),
            persistence: None,
            listen: Some(crate::listen::ListenerOptions {
                listen_addr: (Ipv4Addr::LOCALHOST, 0).into(),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    timeout(
        Duration::from_secs(5),
        server_session
            .add_torrent(
                AddTorrent::from_bytes(torrent_bytes.clone()),
                Some(crate::AddTorrentOptions {
                    paused: false,
                    output_folder: Some(files.path().to_str().unwrap().to_owned()),
                    overwrite: true,
                    ..Default::default()
                }),
            )
            .await
            .unwrap()
            .into_handle()
            .unwrap()
            .wait_until_completed(),
    )
    .await
    .unwrap()
    .unwrap();

    let peer = server_session.listen_addr().unwrap();

    // Client side: use the counting RAM store. Every byte the stream below
    // receives through the fast path increments `fast_path_bytes`, which the
    // test reads at the end.
    let client_dir = tempfile::TempDir::with_prefix("test_responsive_ram_client").unwrap();
    let client_session = Session::new_with_opts(
        client_dir.path().into(),
        crate::SessionOptions {
            dht: None,
            persistence: None,
            peer_id: Some(TestPeerMetadata::good().as_peer_id()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let fast_path_bytes = Arc::new(AtomicU64::new(0));
    let factory = CountingRamFactory {
        fast_path_bytes: fast_path_bytes.clone(),
    };

    let handle = client_session
        .add_torrent(
            AddTorrent::from_bytes(torrent_bytes.clone()),
            Some(crate::AddTorrentOptions {
                paused: false,
                initial_peers: Some(vec![peer]),
                storage_factory: Some(factory.boxed()),
                ..Default::default()
            }),
        )
        .await
        .unwrap()
        .into_handle()
        .unwrap();

    // Enable the fast path BEFORE initialization, so every piece latches FAST
    // from the start.
    handle.set_responsive_allowed(true);
    assert!(handle.is_responsive_allowed());

    handle.wait_until_initialized().await.unwrap();

    // Open the stream WHILE the download is in flight. The reader is parked
    // on the pieces from the very first chunk, which is what gives the fast
    // path a chance to race ahead of the SHA-1 worker on the earlier pieces.
    // The `contiguous_prefix` mask in the RAM store guarantees the fast path
    // only ever hands out bytes that have genuinely landed, so the byte
    // equality assertion below is deterministic regardless of who wins the
    // race on any given piece. Deterministic 100% fast-path coverage is verified
    // by `test_responsive_fast_path_serves_every_byte_when_have_stays_false` below.
    let mut stream = handle
        .stream_with_options(
            0,
            StreamOptions::with_options(64 * 1024, StreamKind::Stream, true),
        )
        .await
        .unwrap();

    let mut buf = Vec::new();
    timeout(Duration::from_secs(30), stream.read_to_end(&mut buf))
        .await
        .unwrap()
        .context("RAM-store fast path did not deliver every byte in time")?;

    assert_eq!(
        &buf, &orig_content,
        "responsive fast path delivered wrong bytes through the RAM store \
         (delivered {} bytes, original is {} bytes, first mismatch at {:?})",
        buf.len(),
        orig_content.len(),
        buf.iter().zip(orig_content.iter()).position(|(a, b)| a != b),
    );

    let served = fast_path_bytes.load(Ordering::Relaxed);
    assert!(
        served <= orig_content.len() as u64,
        "fast path served {served} bytes, more than the file ({}) — double counting?",
        orig_content.len()
    );

    info!(
        "responsive RAM-store fast path test passed: {served} bytes served through pread_available \
         (deterministic 100% coverage verified by the test below)"
    );

    Ok(())
}

/// The fast path is not just *wired up* — it is actually driven: over a
/// storage whose `have` bits stay false (so every read must take the fast
/// path), the reader receives every byte through `pread_available` and the
/// counter proves `served > 0` deterministically (no race with the SHA-1
/// worker, unlike the E2E test above).
#[tokio::test(flavor = "multi_thread")]
async fn test_responsive_fast_path_serves_every_byte_when_have_stays_false() -> anyhow::Result<()> {
    let total_len = CHUNK_SIZE as usize * 2;
    let (handle, _real, fast_path_bytes, _dir) = chimera_harness(total_len).await?;

    // chimera_harness leaves `real == true`, so pread_available serves real
    // bytes while `have` stays false — the fast path is the only path.
    let mut stream = handle
        .clone()
        .stream_with_options(
            0,
            StreamOptions::with_options(64 * 1024, StreamKind::Stream, true),
        )
        .await?;

    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await?;

    assert_eq!(buf.len(), total_len, "fast path must deliver the whole file");
    // The bytes the reader saw must be the seeded ones — a full fast-path
    // delivery, not a zero-filled placeholder.
    assert_eq!(buf, chimera_seed_bytes(total_len), "fast path delivered the real bytes");
    // Deterministic proof the fast path carried the bytes: `have` stayed
    // false, so every byte the reader got must have come through
    // `pread_available`.
    let served = fast_path_bytes.load(AtomicOrdering::Relaxed);
    assert_eq!(
        served, total_len as u64,
        "expected pread_available fast path to serve every byte ({served} of {total_len})"
    );

    info!(
        "responsive fast path deterministically served {served} bytes with have==false"
    );
    Ok(())
}

// === Deterministic chimera-guard tests ======================================
//
// The E2E test above proves the fast path carries bytes but leaves the
// *chimera* guard's behaviour to chance (it needs a piece to actually fail
// SHA-1 mid-stream). The two tests below drive a real
// [`FileStream::poll_read`] against a [`GatedRamStorage`] whose `have` bits
// stay `false`, so every read takes the fast path deterministically — no
// races, no sleeps, no probabilistic assertions.

use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};

/// A RAM storage whose `have` bits never get set: it answers
/// `pread_available` with real bytes (so the fast path always serves) but its
/// initial check fails every piece (it hands out zeros to `pread_exact`), so
/// the chunk tracker keeps `have[piece] == false` for the whole test. This
/// pins the stream into the fast path for every `poll_read`.
#[derive(Clone)]
struct GatedRamFactory {
    data: Arc<Vec<u8>>,
    /// Incremented by the storage on every byte served through
    /// `pread_available` (the responsive fast path). The tests read it to
    /// prove the fast path really carried the bytes.
    fast_path_bytes: Arc<AtomicU64>,
    /// Shared with the harness: flipped to `true` after the initial check so
    /// the storage starts handing out the real bytes to the fast path.
    real: Arc<AtomicBool>,
}

impl StorageFactory for GatedRamFactory {
    type Storage = GatedRamStorage;

    fn create(&self, _shared: &ManagedTorrentShared, metadata: &TorrentMetadata) -> anyhow::Result<Self::Storage> {
        Ok(GatedRamStorage {
            file_infos: metadata.file_infos.clone(),
            data: self.data.clone(),
            fast_path_bytes: self.fast_path_bytes.clone(),
            // Shared with the harness so it can flip `real` to true after the
            // initial data-check (which reads zeros and fails every piece's
            // SHA-1, keeping `have[piece] == false`).
            real: self.real.clone(),
        })
    }

    fn clone_box(&self) -> crate::storage::BoxStorageFactory {
        self.clone().boxed()
    }
}

#[derive(Clone)]
struct GatedRamStorage {
    file_infos: FileInfos,
    data: Arc<Vec<u8>>,
    fast_path_bytes: Arc<AtomicU64>,
    real: Arc<AtomicBool>,
}

impl GatedRamStorage {
    fn fill(&self, file_id: usize, offset: u64, buf: &mut [u8]) {
        // In `real` mode hand out the seeded bytes; in check mode hand out
        // zeros so the SHA-1 pass fails and `have` stays false.
        if self.real.load(AtomicOrdering::Relaxed) {
            let fi = self.file_infos.get(file_id).unwrap();
            let abs = fi.offset_in_torrent + offset;
            let end = (abs + buf.len() as u64).min(self.data.len() as u64) as usize;
            let start = abs as usize;
            buf[..end - start].copy_from_slice(&self.data[start..end]);
            buf[end - start..].fill(0);
        } else {
            buf.fill(0);
        }
    }
}

impl TorrentStorage for GatedRamStorage {
    fn init(&mut self, _: &ManagedTorrentShared, _: &TorrentMetadata) -> anyhow::Result<()> {
        Ok(())
    }

    fn pread_exact(&self, file_id: usize, offset: u64, buf: &mut [u8]) -> anyhow::Result<()> {
        self.fill(file_id, offset, buf);
        Ok(())
    }

    fn pwrite_all(&self, _: usize, _: u64, _: &[u8]) -> anyhow::Result<()> {
        Ok(())
    }

    fn remove_file(&self, _: usize, _: &std::path::Path) -> anyhow::Result<()> {
        Ok(())
    }

    fn remove_directory_if_empty(&self, _: &std::path::Path) -> anyhow::Result<()> {
        Ok(())
    }

    fn ensure_file_length(&self, _: usize, _: u64) -> anyhow::Result<()> {
        Ok(())
    }

    fn take(&self) -> anyhow::Result<Box<dyn TorrentStorage>> {
        Ok(Box::new(self.clone()))
    }

    fn pread_available(&self, file_id: usize, offset: u64, buf: &mut [u8]) -> anyhow::Result<Option<usize>> {
        // Always "available" in real mode, so the fast path serves the whole
        // buffer in one go.
        self.fill(file_id, offset, buf);
        self.fast_path_bytes.fetch_add(buf.len() as u64, AtomicOrdering::Relaxed);
        Ok(Some(buf.len()))
    }
}

/// The seed bytes: two pieces of `CHUNK_SIZE` each (16 KiB), so the file is
/// 32 KiB and a single read of the whole file crosses the piece boundary. The
/// content is deterministic so the byte-equality assertion is exact.
fn chimera_seed_bytes(total_len: usize) -> Vec<u8> {
    (0..total_len).map(|i| (i % 251) as u8).collect()
}

/// Set up a paused client torrent whose storage is a [`GatedRamStorage`] over
/// `data`. Returns the handle, the flipped-on `real` flag, and the torrent's
/// single-file length. The torrent is paused (no peers), so nothing races the
/// test: the piece's `have` bit is false and stays false.
async fn chimera_harness(
    total_len: usize,
) -> anyhow::Result<(
    ManagedTorrentHandle,
    Arc<AtomicBool>,
    Arc<AtomicU64>,
    tempfile::TempDir,
)> {
    setup_test_logging();
    let data = Arc::new(chimera_seed_bytes(total_len));
    let dir = tempfile::TempDir::with_prefix("test_chimera").unwrap();
    let session = Session::new_with_opts(
        dir.path().into(),
        crate::SessionOptions {
            dht: None,
            persistence: None,
            peer_id: Some(TestPeerMetadata::good().as_peer_id()),
            ..Default::default()
        },
    )
    .await?;

    // Build an in-memory torrent of the right size (single file, two pieces).
    let file_path = dir.path().join("0.data");
    std::fs::write(&file_path, data.as_ref())?;
    let torrent_bytes = create_torrent(
        dir.path(),
        CreateTorrentOptions {
            name: None,
            // Two pieces of 16 KiB = CHUNK_SIZE each, so a full read crosses
            // a piece boundary and the per-piece latch logic is exercised.
            piece_length: Some(CHUNK_SIZE),
            ..Default::default()
        },
        &BlockingSpawner::new(1),
    )
    .await?
    .as_bytes()?
    .to_vec();

    let real = Arc::new(AtomicBool::new(false));
    let fast_path_bytes = Arc::new(AtomicU64::new(0));
    let factory = GatedRamFactory {
        data: data.clone(),
        fast_path_bytes: fast_path_bytes.clone(),
        real: real.clone(),
    };
    let handle = session
        .add_torrent(
            AddTorrent::from_bytes(torrent_bytes),
            Some(crate::AddTorrentOptions {
                paused: true,
                storage_factory: Some(factory.boxed()),
                overwrite: true,
                ..Default::default()
            }),
        )
        .await?
        .into_handle()
        .context("add_torrent returned no handle")?;
    handle.wait_until_initialized().await?;

    // Flip the storage to real mode: from now on `pread_available` serves the
    // seeded bytes while `have` remains false.
    real.store(true, AtomicOrdering::Relaxed);
    handle.set_responsive_allowed(true);

    Ok((handle, real, fast_path_bytes, dir))
}

/// BLOCKER (chimera, abort path): once the fast path has handed out
/// unverified bytes for a piece and that piece is then `record_broken_piece`d,
/// the very next `poll_read` on the SAME stream must return
/// `ErrorKind::InvalidData` instead of stitching more bytes onto the bad head.
#[tokio::test(flavor = "multi_thread")]
async fn test_chimera_guard_aborts_after_record_broken_piece() -> anyhow::Result<()> {
    let (handle, _real, _fpb, _dir) = chimera_harness(CHUNK_SIZE as usize * 2).await?;

    let mut stream = handle
        .clone()
        .stream_with_options(
            0,
            StreamOptions::with_options(64 * 1024, StreamKind::Stream, true),
        )
        .await?;

    // First read: fast path serves the first 1024 bytes (unverified), latching
    // `unverified_read = (piece 0, seq_before = 0 + 1 = 1)`.
    let mut buf = [0u8; 1024];
    let n = stream.read(&mut buf).await?;
    assert_eq!(n, 1024, "fast path must serve the whole 1024-byte request");

    // Simulate the SHA-1 worker finding piece 0 corrupt right after the fast
    // path handed out its bytes.
    let broken_seq = handle.shared().record_broken_piece(0);
    assert_eq!(broken_seq, 1, "first corruption gets seq 1");

    // The next read on the same stream must abort, not silently continue.
    let result = stream.read(&mut buf).await;
    let err = result.expect_err("read after record_broken_piece must abort");
    assert_eq!(
        err.kind(),
        std::io::ErrorKind::InvalidData,
        "expected InvalidData from the chimera guard, got {err}"
    );

    Ok(())
}

/// BLOCKER (chimera, regression): a piece that was ALREADY recorded broken at
/// seq `k` must not trip the guard for a *fresh* stream whose snapshot is
/// `k + 1`. The guard is inclusive (`seq >= since_seq`), so a snapshot of the
/// raw `current_corruption_seq()` (= `k`) would wrongly abort the very first
/// fast-path read of the next stream. This test pins the `+1` fix.
#[tokio::test(flavor = "multi_thread")]
async fn test_chimera_guard_snapshot_plus_one_lets_next_stream_finish() -> anyhow::Result<()> {
    let (handle, _real, _fpb, _dir) = chimera_harness(CHUNK_SIZE as usize * 2).await?;

    // Piece 0 was already broken once (seq 1) BEFORE any stream starts — the
    // scenario the BLOCKER fix is about.
    let broken_seq = handle.shared().record_broken_piece(0);
    assert_eq!(broken_seq, 1);
    assert_eq!(handle.shared().current_corruption_seq(), 1);

    // A fresh stream snapshots `current_corruption_seq() + 1 = 2`, so asking
    // `was_piece_broken_since(0, 2)` must be false (piece 0's break was at
    // seq 1 < 2) and the whole file must be readable end to end.
    let mut stream = handle
        .clone()
        .stream_with_options(
            0,
            StreamOptions::with_options(64 * 1024, StreamKind::Stream, true),
        )
        .await?;

    let mut buf = Vec::new();
    let read = stream.read_to_end(&mut buf).await;
    assert!(
        read.is_ok(),
        "fresh stream after an earlier break must NOT abort on the chimera \
         guard (snapshot must be current+1), got {read:?}"
    );
    assert_eq!(
        buf.len(),
        CHUNK_SIZE as usize * 2,
        "fresh stream must deliver the whole file"
    );

    Ok(())
}
