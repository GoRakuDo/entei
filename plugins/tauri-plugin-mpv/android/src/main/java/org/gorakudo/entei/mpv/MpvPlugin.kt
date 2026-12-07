package org.gorakudo.entei.mpv

import android.graphics.Bitmap
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.util.Log
import android.view.PixelCopy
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
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit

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
 *
 * Video output: `vo = mediacodec_embed` renders through Android's MediaCodec
 * straight into the [SurfaceView] and never creates an OpenGL context. The
 * previous `vo = gpu` path opened its own EGL/OpenGL ES context, which on
 * MediaTek Mali GPUs faulted and reset the GPU — and because the Chromium
 * WebView shares that GPU, every reset took the WebView's context down with it
 * (`GL_UNKNOWN_CONTEXT_RESET_KHR`), flickering the whole screen black-and-white
 * every frame. `mediacodec_embed` has no GL context to collide with, so the
 * WebView's context is never reset. The cost is that mpv no longer owns the
 * frame buffer: `screenshot-to-file` cannot read the picture back, so
 * [mpv_screenshot] captures the [SurfaceView] with [PixelCopy] instead.
 */
@TauriPlugin
class MpvPlugin(private val activity: android.app.Activity) : Plugin(activity) {

    private val context get() = activity.applicationContext

    /** Serialises every mpv call onto one thread; also the owner of [mpv]. */
    private val mpvThread: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "entei-mpv").apply { isDaemon = false }
    }

    /** UI-thread hop for view mutation. Never blocks the caller. */
    private val uiHandler = Handler(Looper.getMainLooper())

    /**
     * Background thread that receives [PixelCopy] results and does the JPEG
     * encode there, so neither the UI thread nor [mpvThread] ever blocks on the
     * capture. Created lazily on first screenshot, torn down in [onDestroy].
     */
    private var pixelCopyThread: HandlerThread? = null

    /** The live engine, created lazily on [mpvThread]. Null until then. */
    private var mpv: MPVLib? = null

    /**
     * Guards the one-shot `media ready` diagnostic log per loaded file. Written
     * and read on [mpvThread]; `@Volatile` keeps the reset in `mpv_load`
     * visible to whichever thread runs the poll.
     */
    @Volatile
    private var mediaReadyLogged = false

    /** The native picture surface, inserted behind the WebView. */
    private var surfaceView: SurfaceView? = null

    /** The last Surface handed to us by the holder, kept for a deferred attach. */
    private var currentSurface: Surface? = null

    /**
     * Signals [mpv_load] that a usable Surface exists. `mediacodec_embed`
     * cannot decode into a null window, so the load task waits (bounded) for
     * this before `loadfile`. `@Volatile` because the latch is created on the
     * command (UI) thread and awaited on [mpvThread]; the worker must observe
     * the assignment. Counted down on the UI thread from [surfaceCreated].
     */
    @Volatile
    private var surfaceLatch: CountDownLatch = CountDownLatch(0)

    /**
     * The video's real pixel size, read once the engine reports it. Used to
     * letterbox the [SurfaceView] inside the page's rectangle so
     * `mediacodec_embed`'s stretch-to-view fill keeps the aspect ratio. Reset
     * per load; re-read on the position/duration poll until non-zero.
     */
    @Volatile
    private var videoWidth: Int = 0

    @Volatile
    private var videoHeight: Int = 0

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
        // Options before init. `vo = mediacodec_embed` + `hwdec = mediacodec`
        // decode and render through Android's MediaCodec straight into the
        // attached Surface with no OpenGL context (see the class doc for why
        // the GL path had to go). `ao = audiotrack,opensles` is Android's
        // native audio path. `pause = yes` holds the engine until Play,
        // `sid = no` keeps mpv's subtitles off (Entei renders cues in HTML),
        // and `osc = no` / `osd-level = 0` keep its UI off.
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
     * Post the [SurfaceView] visibility change that makes the holder create a
     * Surface, counting [latch] down from [surfaceCreated] once it fires.
     *
     * Called on the command (UI) thread only when `currentSurface == null` —
     * with a live surface there is nothing to wait for. When the page has sent
     * real bounds they are applied verbatim; otherwise the view falls back to
     * MATCH_PARENT so a first load still has a full-size surface to decode
     * into. Runs on the UI thread via [runOnUiThread] and never blocks it.
     */
    private fun showSurfaceAndArm(latch: CountDownLatch) {
        activity.runOnUiThread {
            val view = surfaceView
            if (view != null) {
                val (x, y, w, h) = bounds
                if (w > 0 && h > 0) {
                    // Real bounds: shape the view to the page's rectangle.
                    val params = view.layoutParams
                    if (params is ViewGroup.MarginLayoutParams) {
                        params.setMargins(x, y, 0, 0)
                    }
                    params.width = w
                    params.height = h
                    view.layoutParams = params
                } else {
                    // No bounds yet: fall back to a full-content-view surface
                    // so the first load has something to decode into. The
                    // page's first `mpv_set_bounds` reshapes it right after.
                    view.layoutParams = android.widget.FrameLayout.LayoutParams(
                        android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
                        android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
                    )
                }
                view.visibility = View.VISIBLE
            }
            // If a surface already came back between the null check and this
            // post, release the wait immediately rather than letting it run to
            // the timeout.
            if (currentSurface != null) {
                latch.countDown()
            }
        }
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
     * When the video's real size is known ([videoWidth]/[videoHeight]), the
     * view is letterboxed INSIDE the requested rectangle at the video's aspect
     * ratio. `mediacodec_embed` stretches its picture across the whole view, so
     * without this a 16:9 video in a differently-shaped frame would be
     * distorted; fitting the view to the picture keeps the proportions. With no
     * size yet the rectangle is used as-is and [refreshVideoSize] re-applies it
     * once the size arrives.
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
            val (frameX, frameY, frameW, frameH) = letterbox(x, y, w, h)
            val params = view.layoutParams
            if (params is ViewGroup.MarginLayoutParams) {
                params.setMargins(frameX, frameY, 0, 0)
            }
            params.width = frameW
            params.height = frameH
            view.layoutParams = params
            view.visibility = View.VISIBLE
            if (frameW != w || frameH != h) {
                Log.i(
                    TAG,
                    "surface bounds applied (letterboxed): ${frameW}x${frameH} " +
                        "@($frameX,$frameY) inside ${w}x${h} @($x,$y)",
                )
            } else {
                Log.i(TAG, "surface bounds applied: ${w}x${h} @($x,$y)")
            }
            view.post { onDone() }
        }
    }

    /**
     * Fit the video's aspect ratio inside the `(x, y, w, h)` rectangle,
     * centred. Falls back to the rectangle itself when the video size is
     * unknown or degenerate. Runs on the UI thread; reads only volatile ints.
     */
    private fun letterbox(x: Int, y: Int, w: Int, h: Int): IntArray {
        val vw = videoWidth
        val vh = videoHeight
        if (vw <= 0 || vh <= 0 || w <= 0 || h <= 0) return intArrayOf(x, y, w, h)
        val videoAspect = vw.toDouble() / vh.toDouble()
        val boxAspect = w.toDouble() / h.toDouble()
        val fitW: Int
        val fitH: Int
        if (videoAspect > boxAspect) {
            // Video is wider: fill the width, shrink the height.
            fitW = w
            fitH = Math.max(1, Math.round(w / videoAspect).toInt())
        } else {
            // Video is taller (or equal): fill the height, shrink the width.
            fitH = h
            fitW = Math.max(1, Math.round(h * videoAspect).toInt())
        }
        val fitX = x + (w - fitW) / 2
        val fitY = y + (h - fitH) / 2
        return intArrayOf(fitX, fitY, fitW, fitH)
    }

    private val surfaceCallback = object : SurfaceHolder.Callback {
        override fun surfaceCreated(holder: SurfaceHolder) {
            // UI thread: capture the Surface reference here so the worker gets
            // a stable value regardless of what the holder reports later.
            val surface = holder.surface
            currentSurface = surface
            Log.i(TAG, "surfaceCreated")
            // Release a waiting `mpv_load` (if any) before attaching, so the
            // load task observes `currentSurface != null` when it proceeds.
            surfaceLatch.countDown()
            try {
                mpvThread.execute {
                    // `mediacodec_embed` sizes its output from the SurfaceView's
                    // layout, so only the attach is needed here — there is no
                    // `android-surface-size` to push (that property drives the
                    // GL vo's viewport, which this path does not use).
                    mpv?.attachSurface(surface)
                }
            } catch (_: RejectedExecutionException) {
            }
        }

        override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
            currentSurface = holder.surface
            Log.i(TAG, "surfaceChanged: ${width}x${height}")
            // No engine call: `mediacodec_embed` follows the SurfaceView layout
            // (see `surfaceCreated`), so a resize needs no property push.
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
        // Arm the wait ONLY when no surface is live yet: `mediacodec_embed`
        // needs a Surface before `loadfile`, but with `currentSurface` already
        // set the worker can proceed straight away. The latch is created and
        // assigned on THIS (command/UI) thread and awaited on the worker, so
        // the `@Volatile` field is what makes the assignment visible across
        // the two threads; the worker awaits the same local instance.
        val latch = if (currentSurface == null) {
            val fresh = CountDownLatch(1)
            surfaceLatch = fresh
            showSurfaceAndArm(fresh)
            fresh
        } else {
            null
        }
        Log.i(TAG, "mpv_load: ${describeUrl(url)}")
        onMpvThread(invoke) {
            val engine = ensureMpv()
            // `mediacodec_embed` needs a live Surface. Wait (bounded) for
            // `surfaceCreated` — the latch is counted down on the UI thread —
            // so `loadfile` never decodes into a null window. This runs on the
            // worker, so the UI thread is never blocked.
            if (latch != null) {
                val surfaced = latch.await(SURFACE_WAIT_SECONDS, TimeUnit.SECONDS)
                // `vo = mediacodec_embed` requires a non-zero WinID: without a
                // Surface it cannot open a MediaCodec output at all, so a
                // timeout that still leaves no surface is a hard failure —
                // reject rather than decode into a null window.
                if (!surfaced || currentSurface == null) {
                    throw IllegalStateException(
                        "native video surface not ready after ${SURFACE_WAIT_SECONDS}s",
                    )
                }
            }
            // Reset the per-load guards on the worker that will set/read them,
            // so neither flag is ever written from two threads.
            mediaReadyLogged = false
            videoWidth = 0
            videoHeight = 0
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
            refreshVideoSize()
            numberResult(value)
        }
    }

    @Command
    fun mpv_get_duration(invoke: Invoke) {
        onMpvThread(invoke) {
            val value = mpv?.getPropertyDouble("duration")
            maybeLogMediaReady(value)
            refreshVideoSize()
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
     * Read the video's real pixel size once it is available and re-fit the
     * view. `dwidth`/`dheight` only become non-zero after the first frame is
     * decoded, so this retries on every position/duration poll until it lands;
     * once [videoWidth]/[videoHeight] are set it is a cheap no-op. On the poll
     * that first succeeds it re-applies the current bounds so the
     * [SurfaceView] letterboxes to the picture's aspect ratio.
     */
    private fun refreshVideoSize() {
        if (videoWidth > 0 && videoHeight > 0) return
        val engine = mpv ?: return
        val width = runCatching { engine.getPropertyInt("dwidth") }.getOrNull() ?: 0
        val height = runCatching { engine.getPropertyInt("dheight") }.getOrNull() ?: 0
        if (width > 0 && height > 0) {
            videoWidth = width
            videoHeight = height
            Log.i(TAG, "video size: ${width}x${height}")
            // Now that the aspect ratio is known, re-fit the view. The page's
            // rectangle is unchanged; only the letterbox inside it moves.
            applyBoundsOnUi()
        }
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
     * `mediacodec_embed` renders through MediaCodec straight into the
     * [SurfaceView], so mpv's own `screenshot-to-file` has no frame buffer to
     * read and fails. Instead the current [SurfaceView] frame is captured with
     * [PixelCopy] (API 26+, our minSdk) into a bitmap pre-scaled to the
     * [MAX_SCREENSHOT_EDGE] long edge — PixelCopy scales the surface into the
     * destination, so no full-size bitmap or second scaled copy is needed —
     * then encoded as a quality-[SCREENSHOT_QUALITY] JPEG on the
     * [pixelCopyThread] and returned as the same `data:image/jpeg;base64,...`
     * the desktop plugin produces, so the web layer's mining flow needs no
     * platform branch.
     *
     * Note: `mode` is accepted for wire compatibility with the desktop command
     * but has no effect here — the captured frame is whatever the Surface is
     * showing, and Entei renders subtitles in HTML above it, so a
     * `subtitles` capture is identical to a `video` capture.
     *
     * Threading: the view read, the pre-scaled bitmap allocation and the
     * request are all issued inside [activity.runOnUiThread] (PixelCopy needs
     * a laid-out view whose surface is valid), with [ensurePixelCopyHandler]
     * as the callback looper, so the encode + resolve happen on that
     * background thread and neither the UI thread nor [mpvThread] ever blocks
     * on the capture.
     */
    @Command
    fun mpv_screenshot(invoke: Invoke) {
        val mode = invoke.getArgs().optString("mode", "video")
        if (mode != "video" && mode != "subtitles") {
            invoke.reject("screenshot mode must be `video` or `subtitles`")
            return
        }
        // Everything that touches the view — its size, its surface and the
        // PixelCopy request itself — runs on the UI thread so this command
        // makes no assumption about the calling thread. The capture's
        // callback answers on [pixelCopyThread].
        activity.runOnUiThread {
            val view = surfaceView
            if (view == null || view.visibility != View.VISIBLE || view.width <= 0 || view.height <= 0) {
                invoke.reject("native surface is not visible; nothing to capture")
                return@runOnUiThread
            }
            val surface = view.holder.surface
            if (surface == null || !surface.isValid) {
                invoke.reject("native surface is not ready; nothing to capture")
                return@runOnUiThread
            }
            val handler = ensurePixelCopyHandler()
            // Pre-scale the destination to the long-edge cap so PixelCopy hands
            // us a right-sized bitmap (it scales the surface into the
            // destination) and we never allocate a full-resolution frame plus a
            // scaled copy.
            val srcW = view.width
            val srcH = view.height
            val scale = Math.min(
                1.0,
                MAX_SCREENSHOT_EDGE.toDouble() / Math.max(srcW, srcH).toDouble(),
            )
            val targetW = Math.max(1, Math.round(srcW * scale).toInt())
            val targetH = Math.max(1, Math.round(srcH * scale).toInt())
            val bitmap = Bitmap.createBitmap(targetW, targetH, Bitmap.Config.ARGB_8888)
            // `request` can throw synchronously (bad view/surface) before the
            // callback ever runs; recycle then too so no path leaks the bitmap.
            try {
                PixelCopy.request(
                view,
                bitmap,
                { copyResult ->
                    // Background (pixelCopyThread): encode + answer here so the
                    // UI thread is never touched by the capture.
                    try {
                        if (copyResult != PixelCopy.SUCCESS) {
                            invoke.reject("PixelCopy failed with result $copyResult")
                            return@request
                        }
                        val encoded = encodeJpegDataUrl(bitmap)
                        val result = JSObject()
                        result.put("result", encoded)
                        invoke.resolve(result)
                    } catch (error: Throwable) {
                        Log.e(TAG, "screenshot encode failed", error)
                        invoke.reject(error.message ?: "screenshot failed")
                    } finally {
                        bitmap.recycle()
                    }
                },
                handler,
            )
            } catch (error: Throwable) {
                bitmap.recycle()
                Log.e(TAG, "screenshot request failed", error)
                invoke.reject(error.message ?: "screenshot failed")
            }
        }
    }

    /** The handler for [pixelCopyThread], creating the thread on first use. */
    private fun ensurePixelCopyHandler(): Handler {
        pixelCopyThread?.let { return Handler(it.looper) }
        val thread = HandlerThread("entei-mpv-pixelcopy").apply { start() }
        pixelCopyThread = thread
        return Handler(thread.looper)
    }

    /** Encode [bitmap] as a quality-[quality] JPEG `data:` URL. */
    private fun encodeJpegDataUrl(bitmap: Bitmap, quality: Int = SCREENSHOT_QUALITY): String {
        val output = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.JPEG, quality, output)
        val encoded = android.util.Base64.encodeToString(output.toByteArray(), android.util.Base64.NO_WRAP)
        return "data:image/jpeg;base64,$encoded"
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
        pixelCopyThread?.quitSafely()
        pixelCopyThread = null
        super.onDestroy(activity)
    }

    companion object {
        private const val TAG = "EnteiMpv"

        /** How long `mpv_load` waits for a Surface before loading anyway. */
        private const val SURFACE_WAIT_SECONDS = 3L

        /** Long-edge cap for a mining screenshot, matching the web layer. */
        private const val MAX_SCREENSHOT_EDGE = 1920

        /** JPEG quality for a mining screenshot. */
        private const val SCREENSHOT_QUALITY = 90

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
         * Android video notes: `vo = mediacodec_embed` renders through
         * MediaCodec into the attached Surface and creates no OpenGL context,
         * so it cannot collide with (and reset) the Chromium WebView's shared
         * GPU context the way `vo = gpu` did on Mali. `hwdec = mediacodec` is
         * the zero-copy decoder that feeds that output directly.
         *
         * `hwdec-codecs` is deliberately left at mpv's default list: the
         * default tracks what the device's MediaCodec actually reports
         * support for, whereas pinning a list (the old `all`) made mpv waste
         * decode attempts on codecs the hardware cannot handle.
         */
        private val BASE_OPTIONS: List<Pair<String, String>> = listOf(
            "vo" to "mediacodec_embed",
            "hwdec" to "mediacodec",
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
