package org.gorakudo.entei.mpv

import android.util.Log
import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import dev.jdtech.mpv.MPVLib
import java.io.File
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

/**
 * The Android half of Entei's native mpv playback bridge, reached through
 * `plugin:mpv|mpv_*`.
 *
 * Android WebView cannot decode HEVC Main 10 (H.265 10-bit), Dolby TrueHD or
 * DTS: such a file plays as a black picture with sound only, or not at all.
 * This plugin is the escape hatch — a real libmpv, hardware-decoding through
 * MediaCodec, painting into a [SurfaceView] that sits directly BEHIND the
 * WebView so the HTML media frame's transparent area is a window onto the
 * native picture. Entei's own HTML/CSS controls stay the only control surface:
 * `osc = no` / `osd-level = 0` keep mpv from drawing anything of its own, and
 * `sid = no` keeps its subtitle renderer off because Entei draws every cue in
 * HTML.
 *
 * The Rust half of this plugin does not open a second mpv on Android. It
 * registers this class and forwards every command here, so there is exactly
 * one engine. The command names and argument names match the desktop Rust
 * commands one for one, so the web layer speaks the same wire protocol on both
 * platforms.
 *
 * Threading: Tauri calls every `@Command` on the Android main thread, and an
 * mpv call that decodes, seeks or reads a property would hold that thread long
 * enough to ANR the app. Every mpv touch therefore runs on [mpvThread], a
 * single-thread executor that also owns the [mpv] instance for its whole
 * lifecycle (mpv's client API is thread-safe, but serialising through one
 * thread keeps create/init/destroy ordering trivially correct). Work that must
 * touch the view hierarchy — moving the [surfaceView] — hops to the UI thread
 * through [runOnUiThread]; everything else stays off it.
 */
@TauriPlugin
class MpvPlugin(private val activity: android.app.Activity) : Plugin(activity) {

    private val context get() = activity.applicationContext

    /** Serialises every mpv call onto one thread; also the owner of [mpv]. */
    private val mpvThread: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "entei-mpv").apply { isDaemon = false }
    }

    /** The live engine, created lazily on [mpvThread]. Null until then. */
    private var mpv: MPVLib? = null

    /** Guards the one-shot `media ready` diagnostic log per loaded file. */
    private var mediaReadyLogged = false

    /** The native picture surface, inserted behind the WebView. */
    private var surfaceView: SurfaceView? = null

    /** The last Surface handed to us by the holder, kept for a deferred attach. */
    private var currentSurface: Surface? = null

    /**
     * The rectangle the page last asked for, in physical pixels relative to the
     * content view. Applied on the UI thread whenever the surface is (re)created
     * or the page sends a new one.
     */
    private var bounds: IntArray = intArrayOf(0, 0, 0, 0)

    // ------------------------------------------------------------------ //
    // Engine lifecycle                                                    //
    // ------------------------------------------------------------------ //

    /**
     * Create and initialise mpv exactly once, on [mpvThread].
     *
     * Lifecycle is `create -> setOptionString* -> init`: options must land
     * before `init`, or mpv has already started and ignores them. `create`
     * returns null when the native library could not be loaded or the instance
     * could not be allocated — that becomes an error the command reports, never
     * a crash.
     */
    private fun ensureMpv(): MPVLib {
        mpv?.let { return it }
        val instance = MPVLib.create(context)
            ?: throw IllegalStateException("MPVLib.create returned null: libmpv could not start")
        // Options before init. `vo = gpu` + `gpu-context = android` +
        // `gpu-api = opengl` / `opengl-es = yes` render through the GPU into
        // the attached Surface, and `fbo-format = rgba8` keeps 10-bit sources
        // from flickering on Mali's 16-bit FBO. `hwdec = mediacodec-copy`
        // hardware-decodes HEVC Main 10 and copies the frame out, dodging the
        // Surface-init race that makes zero-copy report a NULL window.
        // `ao = audiotrack,opensles` is Android's native audio path.
        // `pause = yes` holds the engine until Play, `sid = no` keeps mpv's
        // subtitles off (Entei renders cues in HTML), and `osc = no` /
        // `osd-level = 0` keep its UI off.
        for ((name, value) in BASE_OPTIONS) {
            instance.setOptionString(name, value)
        }
        instance.init()
        mpv = instance
        // A surface may already be waiting (it is created as soon as the view
        // is added, which can precede the first command). Attach it now.
        currentSurface?.let { instance.attachSurface(it) }
        return instance
    }

    /**
     * Run `body` on [mpvThread] and answer `invoke` from there.
     *
     * The answer is sent from the worker, never from the caller: an invoke
     * response travels through JNI into a channel the Rust command awaits, so
     * it has no thread of its own and the main thread is released the moment
     * the work is handed off. Blocking here on a `Future.get()` would hold the
     * main thread for the whole decode/seek and ANR the app — the exact thing
     * this executor exists to prevent.
     */
    private fun onMpvThread(invoke: Invoke, body: () -> JSObject) {
        val answered = try {
            mpvThread.execute {
                try {
                    invoke.resolve(body())
                } catch (error: Throwable) {
                    Log.e(TAG, "mpv command failed", error)
                    invoke.reject(error.message ?: error.toString())
                }
            }
            true
        } catch (_: RejectedExecutionException) {
            false
        }
        if (!answered) invoke.reject("mpv engine is shutting down")
    }

    // ------------------------------------------------------------------ //
    // Surface                                                             //
    // ------------------------------------------------------------------ //

    /**
     * Add the [SurfaceView] at index 0 of the content view — directly behind
     * the WebView — and start listening for its surface.
     *
     * Index 0 is what puts the native picture UNDER the HTML UI: the WebView
     * fills the content view above it, and only where the page paints nothing
     * (the transparent media frame) does the picture show through.
     */
    private fun ensureSurfaceView(): Boolean {
        if (surfaceView != null) return true
        val root = activity.findViewById<View>(android.R.id.content) as? ViewGroup
            ?: return false
        val view = SurfaceView(activity)
        view.setZOrderMediaOverlay(false)
        view.holder.addCallback(surfaceCallback)
        // Added GONE and at MATCH_PARENT: the holder only creates a Surface
        // once the view is both laid out and visible, so starting hidden keeps
        // `surfaceCreated` from firing while [bounds] is still `[0,0,0,0]` —
        // the 0x0 collapse that used to leave `currentSurface == null` when
        // `mpv_load` ran. The first real bounds (or the load-time fallback
        // below) makes it VISIBLE, which is what actually creates the Surface.
        root.addView(
            view,
            0,
            android.widget.FrameLayout.LayoutParams(
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
            ),
        )
        view.visibility = View.GONE
        surfaceView = view
        Log.i(TAG, "surface view added (hidden, awaiting bounds)")
        return true
    }

    /**
     * Create the [SurfaceView] as soon as the WebView is available, so the
     * native picture surface exists before the first `mpv_load` reaches the
     * engine. Without this the first load could start decoding into a surface
     * that does not exist yet.
     */
    override fun load(webView: WebView) {
        super.load(webView)
        activity.runOnUiThread { ensureSurfaceView() }
    }

    /**
     * Move and resize the surface to the page's rectangle, on the UI thread.
     *
     * A rectangle without area is a HIDE request, not a 0x0 resize: the page
     * sends `0,0,0,0` whenever the media frame is gone (the home screen, a
     * closed player), and honouring it literally used to leave a live
     * [SurfaceView] behind the WebView, which flickered black-and-white over
     * whatever was on screen. Hiding the view also destroys its Surface, whose
     * `surfaceDestroyed` detaches it from the engine.
     *
     * `onDone` runs on the UI thread only after the reassigned `layoutParams`
     * have been through a real layout traversal (`view.post`), so a caller
     * that resolves an invoke (see `mpv_set_bounds`) answers once the surface
     * has actually been measured and positioned — never from the same frame
     * that only posted the update.
     */
    private fun applyBoundsOnUi(onDone: () -> Unit = {}) {
        val view = surfaceView
        if (view == null) {
            onDone()
            return
        }
        val (x, y, w, h) = bounds
        activity.runOnUiThread {
            if (w <= 0 || h <= 0) {
                view.visibility = View.GONE
                Log.i(TAG, "surface hidden (empty bounds)")
                view.post { onDone() }
                return@runOnUiThread
            }
            val params = view.layoutParams
            if (params is ViewGroup.MarginLayoutParams) {
                params.setMargins(x, y, 0, 0)
            }
            params.width = w
            params.height = h
            view.layoutParams = params
            view.visibility = View.VISIBLE
            Log.i(TAG, "surface bounds applied: ${w}x${h} @($x,$y)")
            view.post { onDone() }
        }
    }

    private val surfaceCallback = object : SurfaceHolder.Callback {
        override fun surfaceCreated(holder: SurfaceHolder) {
            currentSurface = holder.surface
            Log.i(TAG, "surfaceCreated")
            // Attach on the mpv thread; if the engine does not exist yet,
            // ensureMpv attaches the stored surface when it is created.
            try {
                mpvThread.execute {
                    val engine = mpv ?: return@execute
                    engine.attachSurface(holder.surface)
                    // `surfaceCreated` can land after `surfaceChanged` (or
                    // without one yet), so size the surface here too rather
                    // than relying on ordering between the two callbacks.
                    holder.surfaceFrame?.let { frame ->
                        if (frame.width() > 0 && frame.height() > 0) {
                            engine.setPropertyString(
                                "android-surface-size",
                                "${frame.width()}x${frame.height()}",
                            )
                        }
                    }
                }
            } catch (_: RejectedExecutionException) {
            }
        }

        override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
            currentSurface = holder.surface
            Log.i(TAG, "surfaceChanged: ${width}x${height}")
            try {
                mpvThread.execute {
                    val engine = mpv ?: return@execute
                    engine.setPropertyString("android-surface-size", "${width}x${height}")
                }
            } catch (_: RejectedExecutionException) {
            }
        }

        override fun surfaceDestroyed(holder: SurfaceHolder) {
            currentSurface = null
            Log.i(TAG, "surfaceDestroyed")
            try {
                mpvThread.execute { mpv?.detachSurface() }
            } catch (_: RejectedExecutionException) {
            }
        }
    }

    // ------------------------------------------------------------------ //
    // Commands — names and argument names match the desktop Rust commands //
    // ------------------------------------------------------------------ //

    @Command
    fun mpv_load(invoke: Invoke) {
        val url = invoke.getArgs().optString("url", "")
        if (url.isBlank()) {
            invoke.reject("empty url")
            return
        }
        // The Surface must exist before the engine opens the file, otherwise
        // the first frames decode into nothing. Tauri runs @Command on the UI
        // thread, so this creates the view synchronously when needed.
        ensureSurfaceView()
        // A page that has not sent `mpv_set_bounds` yet still has `bounds` at
        // `[0,0,0,0]`, and the view was added GONE — so no Surface would ever
        // be created and `mpv_load` would decode into a null window. Fall back
        // to a full-content-view, VISIBLE surface for the first load; the
        // page's first real `mpv_set_bounds` reshapes it right after.
        if (bounds[2] <= 0 || bounds[3] <= 0) {
            activity.runOnUiThread {
                surfaceView?.let { view ->
                    view.layoutParams = android.widget.FrameLayout.LayoutParams(
                        android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
                        android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
                    )
                    view.visibility = View.VISIBLE
                }
            }
        }
        Log.i(TAG, "mpv_load: ${describeUrl(url)}")
        mediaReadyLogged = false
        onMpvThread(invoke) {
            val engine = ensureMpv()
            engine.command(arrayOf("loadfile", url, "replace"))
            // `loadfile` starts the engine's own clock, so the hold is
            // re-asserted here exactly like the desktop plugin does.
            engine.setPropertyString("pause", "yes")
            JSObject()
        }
    }

    @Command
    fun mpv_play(invoke: Invoke) {
        onMpvThread(invoke) {
            ensureMpv().setPropertyString("pause", "no")
            JSObject()
        }
    }

    @Command
    fun mpv_pause(invoke: Invoke) {
        onMpvThread(invoke) {
            ensureMpv().setPropertyString("pause", "yes")
            JSObject()
        }
    }

    @Command
    fun mpv_seek(invoke: Invoke) {
        val seconds = invoke.getArgs().optDouble("seconds", Double.NaN)
        if (!seconds.isFinite()) {
            invoke.reject("seek target must be a finite number")
            return
        }
        onMpvThread(invoke) {
            ensureMpv().command(arrayOf("seek", seconds.toString(), "absolute"))
            JSObject()
        }
    }

    @Command
    fun mpv_get_time(invoke: Invoke) {
        onMpvThread(invoke) {
            val value = mpv?.getPropertyDouble("time-pos")
            numberResult(value)
        }
    }

    @Command
    fun mpv_get_duration(invoke: Invoke) {
        onMpvThread(invoke) {
            val value = mpv?.getPropertyDouble("duration")
            maybeLogMediaReady(value)
            numberResult(value)
        }
    }

    /**
     * Log HW-decode success exactly once per load, the first time the polled
     * `duration` comes back as a real number — proof on a real device that the
     * file actually opened and decoded (the web layer polls this every 200 ms).
     */
    private fun maybeLogMediaReady(duration: Double?) {
        if (duration == null || !duration.isFinite() || mediaReadyLogged) return
        mediaReadyLogged = true
        val engine = mpv ?: return
        val hwdec = runCatching { engine.getPropertyString("hwdec-current") }.getOrNull() ?: "?"
        val vo = runCatching { engine.getPropertyString("vo") }.getOrNull() ?: "?"
        Log.i(TAG, "media ready: duration=$duration hwdec=$hwdec vo=$vo")
    }

    /**
     * Move the native picture to the HTML media frame. `x`/`y`/`width`/`height`
     * are physical pixels relative to the content view, exactly like the
     * desktop `mpv_set_bounds` contract.
     */
    @Command
    fun mpv_set_bounds(invoke: Invoke) {
        val args = invoke.getArgs()
        val x = args.optInt("x", 0)
        val y = args.optInt("y", 0)
        val w = args.optInt("width", 0)
        val h = args.optInt("height", 0)
        if (w < 0 || h < 0) {
            invoke.reject("surface bounds must not be negative")
            return
        }
        bounds = intArrayOf(x, y, w, h)
        if (!ensureSurfaceView()) {
            invoke.reject("content view unavailable")
            return
        }
        Log.i(TAG, "mpv_set_bounds: ${w}x${h} @($x,$y)")
        // Resolve only once the moved surface has been through a real layout
        // traversal, so the web layer's next paint sees the moved surface.
        applyBoundsOnUi { invoke.resolve(JSObject()) }
    }

    /** Select audio (`aid`) / subtitle (`sid`) tracks; empty leaves them alone. */
    @Command
    fun mpv_set_tracks(invoke: Invoke) {
        val args = invoke.getArgs()
        val aid = args.optString("aid", "").trim()
        val sid = args.optString("sid", "").trim()
        onMpvThread(invoke) {
            val engine = ensureMpv()
            if (aid.isNotEmpty()) engine.setPropertyString("aid", aid)
            if (sid.isNotEmpty()) engine.setPropertyString("sid", sid)
            JSObject()
        }
    }

    @Command
    fun mpv_set_sub_delay(invoke: Invoke) {
        val seconds = invoke.getArgs().optDouble("seconds", Double.NaN)
        if (!seconds.isFinite()) {
            invoke.reject("sub-delay must be a finite number")
            return
        }
        onMpvThread(invoke) {
            ensureMpv().setPropertyString("sub-delay", seconds.toString())
            JSObject()
        }
    }

    /**
     * Capture the current frame as a JPEG data URL.
     *
     * mpv writes the frame to a cache file (`screenshot-to-file`), which is
     * read back, encoded, and removed before the answer is sent — the same
     * contract as the desktop plugin, so the web layer's mining flow needs no
     * platform branch.
     */
    @Command
    fun mpv_screenshot(invoke: Invoke) {
        val mode = invoke.getArgs().optString("mode", "video")
        if (mode != "video" && mode != "subtitles") {
            invoke.reject("screenshot mode must be `video` or `subtitles`")
            return
        }
        onMpvThread(invoke) {
            val engine = ensureMpv()
            val file = File(context.cacheDir, "entei-screenshot-${System.nanoTime()}.jpg")
            try {
                val rc = engine.commandWithResult(
                    arrayOf("screenshot-to-file", file.absolutePath, mode),
                )
                if (rc < 0) {
                    throw IllegalStateException("screenshot failed with mpv error $rc")
                }
                val bytes = file.readBytes()
                val encoded = android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)
                val result = JSObject()
                result.put("result", "data:image/jpeg;base64,$encoded")
                result
            } finally {
                file.delete()
            }
        }
    }

    /** Wrap an optional mpv number in the `{ result: number | null }` envelope. */
    private fun numberResult(value: Double?): JSObject {
        val result = JSObject()
        if (value != null && value.isFinite()) {
            result.put("result", value)
        } else {
            result.put("result", null)
        }
        return result
    }

    override fun onPause(activity: AppCompatActivity) {
        super.onPause(activity)
        // Backgrounding the app detaches the Surface; hold the engine so it
        // does not keep decoding (and sounding) behind whatever comes next.
        try {
            mpvThread.execute { mpv?.setPropertyString("pause", "yes") }
        } catch (_: RejectedExecutionException) {
        }
    }

    override fun onDestroy(activity: AppCompatActivity) {
        try {
            mpvThread.execute {
                mpv?.destroy()
                mpv = null
            }
        } catch (_: RejectedExecutionException) {
        }
        mpvThread.shutdown()
        super.onDestroy(activity)
    }

    companion object {
        private const val TAG = "EnteiMpv"

        /**
         * Mask a media URL for diagnostics: scheme + path length only, so no
         * token, session id or upstream host reaches logcat.
         */
        private fun describeUrl(url: String): String {
            val scheme = url.substringBefore(":", "").ifBlank { "?" }
            return "$scheme:…(len=${url.length})"
        }

        /**
         * mpv options applied once, between `create` and `init`. See
         * [ensureMpv] for what each one guarantees. Order mirrors the desktop
         * `lib.rs` `BASE_OPTIONS`.
         *
         * Android GPU notes: `fbo-format = rgba8` keeps the 10-bit
         * (`yuv420p10`) SW path from flickering black-and-white on Mali, whose
         * OpenGL ES FBO is 16-bit and cannot hold the extra bits cleanly.
         * `hwdec = mediacodec-copy` (not the zero-copy `mediacodec`) avoids the
         * `android.view.Surface` initialisation race that reports
         * `Both surface and native_window are NULL` and drops HW decode.
         */
        private val BASE_OPTIONS: List<Pair<String, String>> = listOf(
            "vo" to "gpu",
            "gpu-context" to "android",
            "gpu-api" to "opengl",
            "opengl-es" to "yes",
            "fbo-format" to "rgba8",
            "hwdec" to "mediacodec-copy",
            "hwdec-codecs" to "all",
            "ao" to "audiotrack,opensles",
            "audio-channels" to "stereo",
            "osc" to "no",
            "osd-level" to "0",
            "pause" to "yes",
            "alang" to "ja,jpn",
            "sid" to "no",
            "sub-visibility" to "no",
            "idle" to "yes",
        )
    }
}
