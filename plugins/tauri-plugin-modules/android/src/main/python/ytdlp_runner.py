"""Chaquopy Python runner for the dynamically-installed yt-dlp.

Android forbids `exec()` on files stored in app data (SELinux `app_data_file`),
so yt-dlp cannot run as a child process there. Instead the official pure-Python
`yt-dlp` ZIPIMPORT archive is loaded in-process through Chaquopy's Python 3.11
runtime: this runner points `sys.path` at the downloaded archive and calls
`yt_dlp.main()` directly.

The archive is HOT-SWAPPED by the Rust side without an app restart, so the path
can change between calls. `run_ytdlp` therefore re-points `sys.path` on every
invocation and, when the path moved, drops every cached `yt_dlp.*` module plus
the path importer caches so the NEW archive is imported rather than a stale one.

Output discipline: yt-dlp writes progress/log lines to STDERR and the payload we
actually parse (`--dump-json`, `-g` URLs) to STDOUT. Both are captured here so
the Rust side receives clean stdout and can surface stderr only on failure.
"""

import importlib
import io
import os
import sys
import traceback

# Module-level cache of the archive we last pointed `sys.path` at. A hot-swap
# replaces the archive FILE in place, so the path alone cannot detect it — the
# caller reuses `app_data_dir/modules/ytdlp/yt-dlp` for every install. We
# therefore fingerprint the file by (path, mtime, size) and evict the cached
# `yt_dlp.*` modules whenever ANY of those differ from the previous call.
_LAST_ARCHIVE_FINGERPRINT = None


def _archive_fingerprint(archive_path):
    """Return a hashable `(mtime, size)` fingerprint of `archive_path`, or None
    when the file cannot be stat-ed (it may not exist yet)."""
    try:
        stat = os.stat(archive_path)
    except OSError:
        return None
    return (stat.st_mtime, stat.st_size)


def _evict_ytdlp_modules():
    """Drop every cached `yt_dlp` / `yt_dlp.*` module from `sys.modules`.

    A hot-swap replaces the archive on disk; without this, Python would keep
    serving the previously-imported `yt_dlp` package and the new version would
    never take effect until the process restarted.
    """
    for name in [name for name in list(sys.modules) if name == "yt_dlp" or name.startswith("yt_dlp.")]:
        del sys.modules[name]


def _point_sys_path_at(archive_path):
    """Make `archive_path` the first place Python looks for `yt_dlp`.

    `archive_path` is the downloaded ZIPIMPORT archive (a file whose path is
    added to `sys.path`; Python's `zipimporter` reads packages straight out of
    it). Idempotent: re-adding a path already present is a no-op at the front.

    Returns True when the archive's identity CHANGED since the last call — a
    different path OR the same path whose mtime/size moved (the hot-swap case).
    The caller evicts cached modules and invalidates import caches whenever
    this is True.
    """
    global _LAST_ARCHIVE_FINGERPRINT
    fingerprint = (archive_path, _archive_fingerprint(archive_path))
    changed = (
        _LAST_ARCHIVE_FINGERPRINT is not None
        and _LAST_ARCHIVE_FINGERPRINT != fingerprint
    )
    # Remove any stale reference first so the new path lands at the front and a
    # moved archive never leaves a dead entry behind.
    sys.path[:] = [entry for entry in sys.path if entry != archive_path]
    sys.path.insert(0, archive_path)
    if changed:
        _evict_ytdlp_modules()
        # `sys.path_importer_cache` keys on directory/archive paths; a stale
        # entry for the OLD bytes would otherwise shadow the swapped-in archive.
        sys.path_importer_cache.pop(archive_path, None)
        importlib.invalidate_caches()
    _LAST_ARCHIVE_FINGERPRINT = fingerprint
    return changed


def run_ytdlp(archive_path, args):
    """Run one yt-dlp invocation against the archive at `archive_path`.

    Args:
        archive_path: Absolute path to the downloaded yt-dlp ZIPIMPORT archive
            (`app_data_dir/modules/ytdlp/yt-dlp`).
        args: list of str, the argv AFTER the program name (e.g.
            `["--dump-json", "--no-playlist", "<url>"]`).

    Returns:
        dict: `{"stdout": str}` on success (yt-dlp exited 0), or
        `{"error": str}` on any failure (import error, non-zero exit, exception).

    yt-dlp's `main()` signals its exit code with `SystemExit`; a code of 0 (or
    `None`) is success and anything else is an error whose message lives on
    stderr.
    """
    stdout_buf = io.StringIO()
    stderr_buf = io.StringIO()
    exit_code = 0
    try:
        _point_sys_path_at(archive_path)
        with _swap_streams(stdout_buf, stderr_buf):
            # Deferred import: yt_dlp must be imported AFTER `sys.path` points
            # at the archive (and inside the stream swap, since some builds log
            # the version on import), and re-resolved on every call so a
            # hot-swap is picked up without a restart.
            import yt_dlp
            yt_dlp.quiet = True
            # `yt_dlp.main` is the real_process entry point; on success it never
            # returns normally — it raises SystemExit(0).
            yt_dlp.main(args)
    except SystemExit as exit_exc:
        exit_code = exit_exc.code if exit_exc.code is not None else 0
    except BaseException:
        return {"error": traceback.format_exc()}

    if exit_code in (0, None):
        return {"stdout": stdout_buf.getvalue()}
    detail = stderr_buf.getvalue().strip()
    return {"error": detail or f"yt-dlp exited with code {exit_code}"}


class _swap_streams(object):
    """Temporarily replace `sys.stdout`/`sys.stderr` with the given buffers."""

    def __init__(self, stdout_buf, stderr_buf):
        self._stdout_buf = stdout_buf
        self._stderr_buf = stderr_buf
        self._real_stdout = None
        self._real_stderr = None

    def __enter__(self):
        self._real_stdout = sys.stdout
        self._real_stderr = sys.stderr
        sys.stdout = self._stdout_buf
        sys.stderr = self._stderr_buf
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        sys.stdout = self._real_stdout
        sys.stderr = self._real_stderr
        return False
