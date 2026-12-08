// A storage that records what reached it, to check the wrappers around one against.
//
// A middleware is transparent: anything it has no opinion about has to reach what it
// wraps. The methods that make that easy to get wrong are the ones [`TorrentStorage`]
// gives a default, because forgetting one still compiles and then answers something
// plausible of its own instead of asking the storage underneath.

use std::{
    collections::HashMap,
    path::Path,
};

use librqbit_core::{
    constants::CHUNK_SIZE,
    lengths::{Lengths, ValidPieceIndex},
};
use parking_lot::Mutex;

use crate::{ManagedTorrentShared, TorrentMetadata, storage::TorrentStorage};

pub const PIECE_LEN: u32 = CHUNK_SIZE * 2;
pub const NUM_PIECES: u32 = 2;

pub fn lengths() -> Lengths {
    Lengths::new(PIECE_LEN as u64 * NUM_PIECES as u64, PIECE_LEN).unwrap()
}

pub fn piece(id: u32) -> ValidPieceIndex {
    lengths().validate_piece_index(id).unwrap()
}

#[derive(Default)]
pub struct Probe {
    /// The pieces on_piece_completed() was called for, in order.
    pub completed: Mutex<Vec<u32>>,
    /// The pieces on_piece_hash_failed() was called for, in order.
    pub hash_failed: Mutex<Vec<u32>>,
    /// The (file_id, offset) pairs readable_run() was called for.
    pub readable_runs: Mutex<Vec<(usize, u64)>>,
    /// The (file_id, offset, buf.len()) triples pread_available() was called for.
    pub pread_availables: Mutex<Vec<(usize, u64, usize)>>,
    /// Configured answers for readable_run()/pread_available(), keyed by
    /// (file_id, offset). A `None` value (or a missing key) means "the trait
    /// default behaviour": readable_run() returns None and pread_available()
    /// copies nothing.
    available: Mutex<HashMap<(usize, u64), Option<u64>>>,
}

impl Probe {
    /// Configure the value readable_run() returns and the bytes
    /// pread_available() copies. `available` is the number of readable bytes
    /// starting at offset `offset` in file `file_id`; a None entry for a
    /// (file_id, offset) key leaves the trait's default behaviour (None / no
    /// copy).
    pub fn set_available(&self, file_id: usize, offset: u64, available: Option<u64>) {
        self.available.lock().insert((file_id, offset), available);
    }
}

impl TorrentStorage for Probe {
    fn init(
        &mut self,
        _shared: &ManagedTorrentShared,
        _metadata: &TorrentMetadata,
    ) -> anyhow::Result<()> {
        Ok(())
    }

    fn pread_exact(&self, _file_id: usize, _offset: u64, _buf: &mut [u8]) -> anyhow::Result<()> {
        Ok(())
    }

    fn pwrite_all(&self, _file_id: usize, _offset: u64, _buf: &[u8]) -> anyhow::Result<()> {
        Ok(())
    }

    fn remove_file(&self, _file_id: usize, _filename: &Path) -> anyhow::Result<()> {
        Ok(())
    }

    fn remove_directory_if_empty(&self, _path: &Path) -> anyhow::Result<()> {
        Ok(())
    }

    fn ensure_file_length(&self, _file_id: usize, _length: u64) -> anyhow::Result<()> {
        Ok(())
    }

    fn take(&self) -> anyhow::Result<Box<dyn TorrentStorage>> {
        anyhow::bail!("not used")
    }

    fn on_piece_completed(&self, piece_index: ValidPieceIndex) -> anyhow::Result<()> {
        self.completed.lock().push(piece_index.get());
        Ok(())
    }

    fn on_piece_hash_failed(&self, piece_index: ValidPieceIndex) -> anyhow::Result<()> {
        self.hash_failed.lock().push(piece_index.get());
        Ok(())
    }

    fn readable_run(&self, file_id: usize, offset: u64) -> Option<u64> {
        self.readable_runs.lock().push((file_id, offset));
        self.available.lock().get(&(file_id, offset)).copied().flatten()
    }

    fn pread_available(
        &self,
        file_id: usize,
        offset: u64,
        buf: &mut [u8],
    ) -> anyhow::Result<Option<usize>> {
        self.pread_availables.lock().push((file_id, offset, buf.len()));
        let Some(available) = self.available.lock().get(&(file_id, offset)).copied().flatten()
        else {
            return Ok(None);
        };
        let n = (available as usize).min(buf.len());
        // Fill with an OFFSET-DEPENDENT pattern: byte `i` of the answer is
        // derived from the absolute torrent offset (`offset + i`), not just
        // from `i`. A wrapper that calls the underlying store at the wrong
        // offset (a classic off-by-file-offset bug in a middleware that
        // forgets to translate `offset` by `FileInfo::offset_in_torrent`)
        // would produce a different pattern and fail the assertion in
        // [`assert_forwards_defaults`] below, instead of silently passing.
        for (i, b) in buf[..n].iter_mut().enumerate() {
            *b = (offset as usize + i) as u8;
        }
        Ok(Some(n))
    }
}

// (No `ProbeFactory` here: `Probe` is `pub` so an integration test in
// `src/tests/` can hold it directly if it needs to poke at `set_available`
// between polls. For the Phase 3A tests that was not needed — they drive the
// fast path over the real filesystem storage, which answers `pread_available`
// with `Ok(None)` and lets the test assert that the strict fallback still
// delivers every byte end-to-end.)

// Everything a wrapper has to pass through to the storage it wraps and can't decide on
// its own. Called from each middleware's own tests, where its private fields are.
pub(crate) fn assert_forwards_defaults<S: TorrentStorage>(storage: &S, probe: &Probe) {
    // Reset the shared bookkeeping first: the Probe is a `Default` value created
    // inside each caller's test, but the `available` map in particular may have
    // been pre-configured there, so start from a known state.
    probe.completed.lock().clear();
    probe.hash_failed.lock().clear();
    probe.readable_runs.lock().clear();
    probe.pread_availables.lock().clear();
    probe.available.lock().clear();

    storage.on_piece_completed(piece(1)).unwrap();
    assert_eq!(
        *probe.completed.lock(),
        vec![1],
        "on_piece_completed() didn't reach the storage: a store that makes a piece \
         visible there never gets told"
    );

    storage.on_piece_hash_failed(piece(1)).unwrap();
    assert_eq!(
        *probe.hash_failed.lock(),
        vec![1],
        "on_piece_hash_failed() didn't reach the storage: a broken piece is never \
         cleaned up by the store that holds its bytes"
    );

    // readable_run() must reach the storage, and so must the value it reports:
    // configure the probe to say "128 readable bytes" and check the caller sees
    // that answer, not the trait default of None.
    probe.set_available(0, 1024, Some(128));
    assert_eq!(
        storage.readable_run(0, 1024),
        Some(128),
        "readable_run() didn't reach the storage: a RAM store's responsive fast \
         path would never be consulted"
    );
    assert_eq!(
        storage.readable_run(0, 9999),
        None,
        "readable_run() should fall through to the storage's default (None) for \
         an unconfigured offset"
    );

    // pread_available() must reach the storage and copy the bytes the storage
    // says it has, not silently succeed with an empty buffer.
    let mut buf = [0u8; 256];
    let n = storage
        .pread_available(0, 1024, &mut buf)
        .unwrap()
        .expect("pread_available() returned None: the responsive fast path would \
                 never fire through this wrapper");
    assert_eq!(
        n, 128,
        "pread_available() copied {n} bytes, not the 128 the storage reported"
    );
    assert_eq!(
        &buf[..n],
        &(0..n).map(|i| (1024usize + i) as u8).collect::<Vec<_>>()[..],
        "pread_available() did not copy the storage's bytes into the caller's buffer \
         (offset-dependent pattern mismatch: the wrapper likely called the \
         underlying store at the wrong offset)"
    );

    // A pread_available() call for an unconfigured offset returns None: the
    // wrapper must not invent its own Some(_) answer.
    assert_eq!(
        storage.pread_available(0, 9999, &mut buf).unwrap(),
        None,
        "pread_available() for an unconfigured offset should return None"
    );

    // The recording side of both also has to reach the storage, so tests can
    // tell a real call from a wrapper swallowing one.
    assert_eq!(*probe.readable_runs.lock(), vec![(0, 1024), (0, 9999)]);
    assert_eq!(
        *probe.pread_availables.lock(),
        vec![(0, 1024, 256), (0, 9999, 256)]
    );
}
