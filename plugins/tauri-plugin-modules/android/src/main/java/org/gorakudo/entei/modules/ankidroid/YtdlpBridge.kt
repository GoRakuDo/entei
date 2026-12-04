package org.gorakudo.entei.modules.ankidroid

import android.content.Context
import com.chaquo.python.Python
import com.chaquo.python.PyObject
import com.chaquo.python.android.AndroidPlatform

/**
 * Chaquopy bridge that runs the dynamically-installed yt-dlp in-process.
 *
 * Android forbids `exec()` on files under app data (SELinux `app_data_file`), so
 * the official pure-Python `yt-dlp` ZIPIMPORT archive cannot be spawned as a
 * child process. Instead Chaquopy's Python 3.11 runtime loads it in-process:
 * [run] hands the downloaded archive path plus argv to `ytdlp_runner.run_ytdlp`
 * (bundled from `src/main/python/`), which points `sys.path` at the archive and
 * calls `yt_dlp.main()`.
 *
 * Every call is self-contained — Python is started lazily once, and the runner
 * re-resolves `yt_dlp` on each invocation so a hot-swapped archive is picked up
 * without an app restart (see `ytdlp_runner.py`).
 */
object YtdlpBridge {

    /** Name of the bundled Chaquopy module that owns `run_ytdlp`. */
    private const val RUNNER_MODULE = "ytdlp_runner"

    /**
     * Start Chaquopy's Python runtime if it is not already running.
     *
     * `Python.start` is idempotent-guarded here so callers never have to check
     * [Python.isStarted] themselves; it must run on a thread that has an
     * Android [Context], which the plugin's worker provides.
     */
    fun ensureStarted(context: Context) {
        if (!Python.isStarted()) {
            Python.start(AndroidPlatform(context))
        }
    }

    /**
     * Run one yt-dlp invocation against the archive at [archivePath].
     *
     * @param archivePath absolute path to the downloaded yt-dlp ZIPIMPORT
     *   archive (`app_data_dir/modules/ytdlp/yt-dlp`).
     * @param args the argv AFTER the program name (e.g.
     *   `["--dump-json", "--no-playlist", "<url>"]`).
     * @return the runner's stdout on success, or [Result.failure] carrying the
     *   runner's error message on failure.
     */
    fun run(archivePath: String, args: List<String>): Result<String> {
        val py = Python.getInstance()
        val runner: PyObject = py.getModule(RUNNER_MODULE)
        // Chaquopy does not adapt a `java.util.List` to Python's sequence
        // protocol (`__getitem__`), so the argv has to cross as a real array
        // (`args.toTypedArray()`) — passing the list verbatim makes
        // `yt_dlp.main(args)` raise `TypeError` inside the runner.
        val result: PyObject = runner.callAttr("run_ytdlp", archivePath, args.toTypedArray())
        // The runner answers `{"stdout": str}` on success or `{"error": str}` on
        // failure. Read the keys through Python's own `dict.get` (`callAttr("get",
        // …)`) — `PyObject.get` is ATTRIBUTE access (`getattr`), which is null for
        // plain dict keys, and `asMap()` keys on PyObjects so a Kotlin string
        // subscript will not type-check.
        val error = result.callAttr("get", "error")
        if (error != null) {
            return Result.failure(IllegalStateException(error.toString()))
        }
        val stdout = result.callAttr("get", "stdout")
        return Result.success(stdout?.toString() ?: "")
    }
}
