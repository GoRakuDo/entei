//! On-disk layout of the selecting-one-file Warmup Cache (design §3.6).
//!
//! Path: `<app_cache>/warmup/<info_hash>/<video_index>/` holding the warmed
//! head window (`head.bin`) and tail window (`tail.bin`) of exactly ONE video.
//! The primary warm store is RAM (`RamPieceStore`, shared with the playback
//! stream so the first GET is served with no network wait); this disk mirror is
//! the deletable artifact the switching / cancel paths must be able to drop
//! within one call (`0ms` delete) so at most one warmed file is ever kept.
//!
//! Kept as a tiny, dependency-free module so the path building and deletion can
//! be unit-tested without a live torrent session.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use tokio_util::sync::CancellationToken;

/// The interior of a [`WarmupGuard`]: the pull's join handle, its cancellation
/// token, and the warmed file's cache dir. Aborting the background pull is only
/// half of the teardown: the warmed file must also stop occupying disk, so every
/// exit path (explicit [`WarmupGuard::abort`], drop on replace /
/// `cancel_torrent_warmup` / app teardown) cancels the token, aborts the task,
/// and removes the `warmup/<hash>/<index>/` directory. The token is what stops
/// the pull from re-creating the cache dir AFTER the delete: a pull racing the
/// teardown sees `is_cancelled()` and skips `write_warmup_mirror` entirely.
struct WarmupGuardInner {
    task: super::PrefetchTask,
    cancel: CancellationToken,
    cache_dir: PathBuf,
}

impl Drop for WarmupGuardInner {
    fn drop(&mut self) {
        // Cancel FIRST so a pull between the delete below and its mirror write
        // observes the cancellation and returns without re-creating the dir.
        self.cancel.cancel();
        self.task.0.abort();
        let _ = remove_cache_dir(&self.cache_dir);
    }
}

/// An owned handle to the selecting-one-file warmup task (design §3.6).
///
/// Cloneable like [`super::TailPrefetchGuard`] so an [`super::Entry`] (which is
/// `Clone`) can carry it: cloning keeps the pull running, and only dropping the
/// LAST handle (or an explicit `abort()`) aborts the pull and deletes the cache.
#[derive(Clone)]
pub(crate) struct WarmupGuard(Arc<WarmupGuardInner>);

impl WarmupGuard {
    pub(crate) fn new(
        task: tauri::async_runtime::JoinHandle<()>,
        cancel: CancellationToken,
        cache_dir: PathBuf,
    ) -> Self {
        Self(Arc::new(WarmupGuardInner {
            task: super::PrefetchTask(task),
            cancel,
            cache_dir,
        }))
    }

    /// Abort the pull and delete the warmed file's cache directory now.
    pub(crate) fn abort(&self) {
        // Cancel before the delete for the same race reason as `Drop`.
        self.0.cancel.cancel();
        self.0.task.0.abort();
        let _ = remove_cache_dir(&self.0.cache_dir);
    }

    /// The pull's cancellation token state, for diagnostics / tests that need
    /// to tell a still-running pull from an aborted one without dropping the
    /// guard. `set_active`'s adoption trace reads this to log whether the pull
    /// it just carried over was already torn down mid-flight.
    pub(crate) fn is_cancelled(&self) -> bool {
        self.0.cancel.is_cancelled()
    }
}

/// Directory storing ONE warmed file's head + tail windows.
///
/// `info_hash` is sanitised (it is hex from librqbit, but never trusted as a
/// path component) and `video_index` becomes one path segment, so a malicious
/// infohash cannot escape the warmup root.
pub(crate) fn cache_dir(root: &Path, info_hash: &str, video_index: usize) -> PathBuf {
    root.join(sanitize_component(info_hash)).join(video_index.to_string())
}

/// Reduce a path component to a safe single segment.
///
/// Keeps only ASCII alphanumeric characters and lowercases them, so a hex
/// infohash is unchanged while anything path-shaped (`/`, `\`, `..`, control
/// bytes) collapses to a bounded, harmless segment.
fn sanitize_component(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if cleaned.is_empty() {
        "unknown".to_string()
    } else {
        cleaned
    }
}

/// Delete one warmed file's cache directory.
///
/// A missing directory is success (the common case: nothing was warmed yet, or
/// it was already removed by a previous switch), so callers can call this on
/// every teardown path unconditionally.
pub(crate) fn remove_cache_dir(dir: &Path) -> io::Result<()> {
    match std::fs::remove_dir_all(dir) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

/// Delete the whole warmup root (startup / app-teardown cleanup).
///
/// The warmup root lives OUTSIDE the torrent download dir, so the existing
/// `purge_download_dir` sweep does not reach it; this is the dedicated sweep
/// that guarantees no warmed file survives a restart (design §3.6).
pub(crate) fn purge_root(root: &Path) -> io::Result<()> {
    remove_cache_dir(root)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "entei-warmup-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn builds_nested_cache_dir() {
        let dir = cache_dir(Path::new("/cache"), "ABCdef123", 3);
        assert_eq!(dir, PathBuf::from("/cache").join("abcdef123").join("3"));
    }

    #[test]
    fn sanitises_hostile_infohash() {
        // `..`, separators and control bytes all collapse into one safe segment.
        let dir = cache_dir(Path::new("/cache"), "../../etc/passwd", 0);
        let cleaned = dir
            .strip_prefix("/cache")
            .expect("still under the warmup root")
            .components()
            .count();
        assert_eq!(cleaned, 2, "exactly <hash>/<index>, no traversal");
        assert!(
            !dir.to_string_lossy().contains(".."),
            "no `..` component may survive: {dir:?}"
        );
        // An infohash of only unsafe characters falls back to a fixed segment.
        let fallback = cache_dir(Path::new("/cache"), "///", 1);
        assert!(
            fallback.starts_with(Path::new("/cache").join("unknown")),
            "empty sanitised hash falls back to `unknown`: {fallback:?}"
        );
    }

    #[test]
    fn removes_a_missing_dir_without_error() {
        let dir = tmp_root("missing").join("deadbeef").join("0");
        assert!(remove_cache_dir(&dir).is_ok(), "missing dir is a no-op");
    }

    #[test]
    fn removes_only_the_target_cache_dir() {
        let root = tmp_root("one");
        let keep = cache_dir(&root, "aaaa", 0);
        let drop = cache_dir(&root, "bbbb", 1);
        for dir in [&keep, &drop] {
            std::fs::create_dir_all(dir).expect("create cache dir");
            std::fs::write(dir.join("head.bin"), b"head").expect("head");
            std::fs::write(dir.join("tail.bin"), b"tail").expect("tail");
        }

        remove_cache_dir(&drop).expect("remove the target");

        assert!(!drop.exists(), "the target cache dir is gone");
        assert!(keep.join("head.bin").exists(), "the other file's cache survives");
        assert!(keep.join("tail.bin").exists(), "the other tail survives");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn purge_root_clears_every_warmed_file() {
        let root = tmp_root("purge");
        for hash in ["aaaa", "bbbb"] {
            for index in 0..2 {
                let dir = cache_dir(&root, hash, index);
                std::fs::create_dir_all(&dir).expect("create");
                std::fs::write(dir.join("head.bin"), b"x").expect("write");
            }
        }
        assert!(purge_root(&root).is_ok());
        assert!(!root.exists(), "the whole warmup root is removed");
        // Purging a missing root stays a no-op.
        assert!(purge_root(&root).is_ok());
    }
}
