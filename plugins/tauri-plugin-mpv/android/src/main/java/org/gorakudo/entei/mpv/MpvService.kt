package org.gorakudo.entei.mpv

import android.app.Service
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.os.Process
import android.util.Log
import android.view.Surface
import android.opengl.EGL14
import android.opengl.EGLConfig
import android.opengl.EGLContext
import android.opengl.EGLDisplay
import android.opengl.GLES20
import android.opengl.GLES30
import dev.jdtech.mpv.MPVLib
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * The `:mpv` process half of native playback, declared with
 * `android:process = ":mpv"` so libmpv runs OUTSIDE the app's main process.
 *
 * Why a separate process: on the Infinix X693 (MediaTek Helio G95 / Mali-G76)
 * the app's WebView runs its own Chromium GPU thread in the main process. A
 * libmpv driven with `vo = gpu` there opens a second EGL context that collides
 * with Chromium's and faults the GPU — every frame flickers
 * `GL_UNKNOWN_CONTEXT_RESET_KHR` black-and-white. Running libmpv here isolates
 * the two GPU contexts into separate address spaces, so a reset can only take
 * down this process's picture, never the WebView's UI. [MpvPlugin] hands this
 * process the [android.view.Surface] over a [Messenger], which is all the
 * cross-process GPU plumbing needed.
 *
 * Threading: `MPVLib` is created and owned on [handler], a single-thread
 * [HandlerThread]. Every inbound command lands on that one looper, so
 * create/init/destroy ordering is serialised by construction and the engine's
 * client API is only ever touched from one thread. Property events arrive on
 * mpv's own native event thread through the [eventObserver]; each one is
 * fanned out to the registered client messenger, which is thread-safe.
 *
 * This is the ONLY class in the plugin that imports `MPVLib`. `MpvPlugin`
 * deliberately cannot see it: keeping the engine behind this process boundary
 * is the whole point of the split.
 */
class MpvService : Service() {

    /** Serialises every engine touch onto one thread; owns [mpv]. */
    private lateinit var handlerThread: HandlerThread
    private lateinit var handler: Handler

    /** Where state events go — the plugin's reply messenger, set on register. */
    @Volatile
    private var clientMessenger: Messenger? = null

    /** The live engine. Null until [ensureMpv] first runs; nulled in [onDestroy].
     *  `@Volatile` because [eventObserver] reads it on mpv's native event thread
     *  while [handler] writes it.
     */
    @Volatile
    private var mpv: MPVLib? = null

    /**
     * The Surface this process is currently drawing into. Received as a
     * `Parcelable` over the binder from the main process; each [Surface] handed
     * to [MPVLib.attachSurface] must be [Surface.release]d exactly once here
     * when it is replaced or detached, or the main process's BufferQueue and
     * binder buffers leak for the life of the `:mpv` process.
     */
    private var currentSurface: Surface? = null

    /** Fires the `media ready` diagnostic once per load (see [maybeLogMediaReady]). */
    @Volatile
    private var mediaReadyLogged = false

    private val eventObserver = object : MPVLib.EventObserver {
        override fun eventProperty(property: String, value: Long) =
            pushProp(property, longValue = value)

        override fun eventProperty(property: String, value: Double) =
            pushProp(property, doubleValue = value)

        override fun eventProperty(property: String, value: Boolean) =
            pushProp(property, flagValue = value)
    }

    // ------------------------------------------------------------------ //
    // Service lifecycle                                                   //
    // ------------------------------------------------------------------ //

    override fun onCreate() {
        super.onCreate()
        handlerThread = HandlerThread("entei-mpv").apply { start() }
        handler = Handler(handlerThread.looper)
        // Built here, not as a property initializer: the incoming handler must
        // read `handlerThread.looper`, which only exists once `onCreate` has
        // started the thread. Initialising it earlier would NPE.
        messenger = Messenger(IncomingHandler())
        Log.i(TAG, "mpv service created (pid=${Process.myPid()})")
    }

    override fun onBind(intent: Intent?): IBinder = messenger.binder

    private lateinit var messenger: Messenger

    private inner class IncomingHandler : Handler(handlerThread.looper) {
        override fun handleMessage(msg: Message) {
            this@MpvService.handleMessage(msg)
        }
    }

    // ------------------------------------------------------------------ //
    // Command dispatch (all on `handler`'s looper)                        //
    // ------------------------------------------------------------------ //

    private fun handleMessage(msg: android.os.Message) {
        val bundle: Bundle = msg.data ?: Bundle()
        val replyTo = msg.replyTo
        when (msg.what) {
            MpvIpc.MSG_REGISTER_CLIENT -> {
                clientMessenger = replyTo
                Log.i(TAG, "client registered")
            }

            MpvIpc.MSG_ATTACH_SURFACE -> {
                val surface = MpvIpc.readSurface(bundle)
                val width = bundle.getInt(MpvIpc.KEY_WIDTH)
                val height = bundle.getInt(MpvIpc.KEY_HEIGHT)
                val old = currentSurface
                currentSurface = surface
                try {
                    val engine = ensureMpv()
                    // Attach the NEW surface before releasing the old one: with
                    // `vo = gpu` both surfaces briefly share the same EGL
                    // display, and releasing the old buffer queue mid-attach
                    // can tear the just-bound one. Attach-then-release keeps a
                    // valid surface bound at every instant.
                    if (surface != null) engine.attachSurface(surface)
                    engine.setPropertyString("android-surface-size", "${width}x${height}")
                    if (old != null && old !== surface) {
                        old.release()
                    }
                } catch (error: Throwable) {
                    Log.e(TAG, "attach surface failed", error)
                }
            }

            MpvIpc.MSG_SURFACE_SIZE -> {
                val width = bundle.getInt(MpvIpc.KEY_WIDTH)
                val height = bundle.getInt(MpvIpc.KEY_HEIGHT)
                try {
                    mpv?.setPropertyString("android-surface-size", "${width}x${height}")
                } catch (error: Throwable) {
                    Log.w(TAG, "surface size push failed", error)
                }
            }

            MpvIpc.MSG_DETACH_SURFACE -> {
                val reqId = bundle.getLong(MpvIpc.KEY_REQ_ID)
                try {
                    mpv?.detachSurface()
                } catch (error: Throwable) {
                    Log.w(TAG, "detach failed", error)
                }
                currentSurface?.release()
                currentSurface = null
                // The main thread blocks up to 1s in `surfaceDestroyed` waiting
                // for this ack before it lets Android recycle the surface, so
                // it must always be sent — even if detach above threw.
                replyTo?.send(MpvIpc.msg(MpvIpc.MSG_DETACH_ACK, reqId))
            }

            MpvIpc.MSG_LOAD -> {
                val reqId = bundle.getLong(MpvIpc.KEY_REQ_ID)
                val url = bundle.getString(MpvIpc.KEY_URL).orEmpty()
                val ok = runCatching {
                    val engine = ensureMpv()
                    runMpvCommand(engine, "loadfile", url, "replace")
                    engine.setPropertyString("pause", "yes")
                }
                // A fresh file invalidates every per-load guard and the
                // time-pos throttle, so the next duration/time-pos pair starts
                // clean instead of inheriting the previous file's state.
                mediaReadyLogged = false
                timePosSent = false
                lastTimePosValue = Double.NaN
                lastTimePosAtMs = 0L
                sendResult(replyTo, reqId, ok)
            }

            MpvIpc.MSG_PLAY -> sendResult(replyTo, bundle.getLong(MpvIpc.KEY_REQ_ID), runCatching {
                ensureMpv().setPropertyString("pause", "no")
            })

            MpvIpc.MSG_PAUSE -> sendResult(replyTo, bundle.getLong(MpvIpc.KEY_REQ_ID), runCatching {
                ensureMpv().setPropertyString("pause", "yes")
            })

            MpvIpc.MSG_SEEK -> {
                val reqId = bundle.getLong(MpvIpc.KEY_REQ_ID)
                val seconds = bundle.getDouble(MpvIpc.KEY_SECONDS)
                sendResult(replyTo, reqId, runCatching {
                    runMpvCommand(ensureMpv(), "seek", seconds.toString(), "absolute")
                })
            }

            MpvIpc.MSG_SET_TRACKS -> {
                val reqId = bundle.getLong(MpvIpc.KEY_REQ_ID)
                val aid = bundle.getString(MpvIpc.KEY_AID).orEmpty()
                val sid = bundle.getString(MpvIpc.KEY_SID).orEmpty()
                sendResult(replyTo, reqId, runCatching {
                    val engine = ensureMpv()
                    if (aid.isNotEmpty()) engine.setPropertyString("aid", aid)
                    if (sid.isNotEmpty()) engine.setPropertyString("sid", sid)
                })
            }

            MpvIpc.MSG_SET_SUB_DELAY -> {
                val reqId = bundle.getLong(MpvIpc.KEY_REQ_ID)
                val seconds = bundle.getDouble(MpvIpc.KEY_SECONDS)
                sendResult(replyTo, reqId, runCatching {
                    ensureMpv().setPropertyString("sub-delay", seconds.toString())
                })
            }

            MpvIpc.MSG_SCREENSHOT -> {
                val reqId = bundle.getLong(MpvIpc.KEY_REQ_ID)
                val mode = bundle.getString(MpvIpc.KEY_MODE) ?: "video"
                val file = File(cacheDir, "mpv-shot-$reqId.jpg")
                // `screenshot-format` / `screenshot-jpeg-quality` are already
                // in BASE_OPTIONS, so only the capture itself is needed here.
                val ok = runCatching {
                    runMpvCommand(ensureMpv(), "screenshot-to-file", file.absolutePath, mode)
                }
                sendResult(replyTo, reqId, ok, path = if (ok.isSuccess) file.absolutePath else null)
            }

            else -> Log.w(TAG, "unknown msg ${msg.what}")
        }
    }

    /**
     * Run an mpv command and surface failure. `MPVLib.command` discards the
     * return code, so a command that mpv rejected (unknown file, unseekable
     * stream) looks like success to the caller. `commandWithResult` returns
     * the negative `mpv_error` code on failure, which we turn into a throw so
     * `sendResult` reports a real error to the main process.
     */
    private fun runMpvCommand(engine: MPVLib, vararg args: String) {
        val rc = engine.commandWithResult(arrayOf(*args))
        if (rc < 0) throw IllegalStateException("mpv command failed (rc=$rc): ${args.joinToString(" ")}")
    }

    // ------------------------------------------------------------------ //
    // Engine                                                              //
    // ------------------------------------------------------------------ //

    /**
     * Create and initialise mpv exactly once, on [handler]'s looper. Options
     * must land between `create` and `init`, or mpv has already started and
     * ignores them.
     */
    private fun ensureMpv(): MPVLib {
        mpv?.let { return it }
        val instance = MPVLib.create(applicationContext)
            ?: throw IllegalStateException("MPVLib.create returned null: libmpv could not start")
        for ((name, value) in BASE_OPTIONS) {
            // A rejected option is not fatal (mpv keeps going with its
            // default), but on a device whose build rejects one of these the
            // resulting behaviour is exactly the mystery we can never see in
            // logcat — so record every rejection at warn.
            val rc = instance.setOptionString(name, value)
            if (rc != 0) Log.w(TAG, "option rejected: $name=$value (rc=$rc)")
        }
        // 10-bit (yuv420p10) source on a GPU lacking `GL_EXT_texture_norm16`
        // cannot sample the 16-bit UNORM textures mpv's `gpu` VO uses both to
        // upload the decoded planes and as its render target, so every frame
        // comes out pure black. Probe once per process lifetime: supported
        // GPUs keep native 10-bit rendering untouched, unsupported ones get an
        // explicit down-conversion to 8-bit so the picture is actually visible.
        // Trade-off: on those GPUs (measured Infinix X693 / Mali-G52 MC2) the
        // `format=yuv420p` filter runs in libswscale on the CPU, adding a
        // 10-bit -> 8-bit conversion cost, and `screenshot-to-file` is also
        // captured from the 8-bit 4:2:0 chain. That beats a black frame.
        val probe = probeGpuNorm16Support()
        val hasNorm16 = probe is GpuProbe && probe.hasNorm16
        val renderer = (probe as? GpuProbe)?.renderer ?: "unknown"
        if (!hasNorm16) {
            val vfRc = instance.setOptionString("vf", "format=yuv420p")
            if (vfRc != 0) Log.w(TAG, "option rejected: vf=format=yuv420p (rc=$vfRc)")
        }
        Log.i(
            TAG,
            "gpu probe: renderer=$renderer norm16=$hasNorm16 " +
                "vf=${if (hasNorm16) "none" else "format=yuv420p"}"
        )
        instance.init()
        // Read back what mpv actually settled on. If the down-conversion filter
        // was rejected above, this logs `null` instead of us assuming it took —
        // the only way to catch a silent fallback that would leave 10-bit black.
        val effectiveVf = runCatching { instance.getPropertyString("vf") }.getOrNull()
        Log.i(TAG, "gpu probe effective vf=$effectiveVf")
        instance.addObserver(eventObserver)
        for ((name, format) in OBSERVED_PROPERTIES) {
            instance.observeProperty(name, format)
        }
        mpv = instance
        Log.i(TAG, "mpv initialised (vo=${BASE_OPTIONS_VALUE_VO} hwdec=${BASE_OPTIONS_VALUE_HWDEC})")
        return instance
    }

    /**
     * Fan one native property event out to the main process, with `time-pos`
     * thinned so the position slider updates smoothly without flooding the
     * binder with a value that only matters to two decimal places.
     */
    private fun pushProp(
        name: String,
        doubleValue: Double? = null,
        longValue: Long? = null,
        flagValue: Boolean? = null,
    ) {
        if (name == "time-pos") {
            timePosSent = true
            val now = android.os.SystemClock.elapsedRealtime()
            val v = doubleValue ?: return
            if (now - lastTimePosAtMs < TIME_POS_MIN_INTERVAL_MS &&
                Math.abs(v - lastTimePosValue) < TIME_POS_MIN_DELTA_S
            ) {
                return
            }
            lastTimePosAtMs = now
            lastTimePosValue = v
        }
        if (name == "duration") maybeLogMediaReady(doubleValue)
        pushRawProp(name, doubleValue, longValue, flagValue)
    }

    /** Send one property event to the client with no throttling. */
    private fun pushRawProp(
        name: String,
        doubleValue: Double? = null,
        longValue: Long? = null,
        flagValue: Boolean? = null,
    ) {
        val client = clientMessenger ?: return
        val message = Message.obtain(null, MpvIpc.MSG_PROP_UPDATE).apply {
            data = Bundle().apply {
                putString(MpvIpc.KEY_NAME, name)
                if (doubleValue != null) putDouble(MpvIpc.KEY_VALUE_DOUBLE, doubleValue)
                if (longValue != null) putLong(MpvIpc.KEY_VALUE_LONG, longValue)
                if (flagValue != null) putBoolean(MpvIpc.KEY_VALUE_FLAG, flagValue)
            }
        }
        // The client messenger lives on its own HandlerThread in the main
        // process; a failed send just means the client is gone until it
        // re-registers, which is harmless.
        runCatching { client.send(message) }
    }

    private var lastTimePosAtMs = 0L
    private var lastTimePosValue = Double.NaN

    /** Whether `time-pos` has ever been pushed for the current load. */
    @Volatile
    private var timePosSent = false

    /** Log HW-decode success once per load: proof on-device the file opened. */
    private fun maybeLogMediaReady(duration: Double?) {
        if (duration == null || !duration.isFinite() || mediaReadyLogged) return
        mediaReadyLogged = true
        // `duration` is read from the header and lands before the first frame
        // produces a `time-pos` event, so the main process's `cachedTime` can
        // still be null here. The web layer gates its picture on BOTH being
        // non-null, so push a `time-pos = 0.0` now to open the hole on the very
        // first frame instead of waiting up to a second for the next tick.
        if (!timePosSent) {
            timePosSent = true
            lastTimePosAtMs = android.os.SystemClock.elapsedRealtime()
            lastTimePosValue = 0.0
            pushRawProp("time-pos", doubleValue = 0.0)
        }
        val engine = mpv ?: return
        val hwdec = runCatching { engine.getPropertyString("hwdec-current") }.getOrNull() ?: "?"
        val vo = runCatching { engine.getPropertyString("vo") }.getOrNull() ?: "?"
        Log.i(TAG, "media ready: duration=$duration hwdec=$hwdec vo=$vo")
    }

    private fun sendResult(
        replyTo: Messenger?,
        reqId: Long,
        outcome: Result<*>,
        path: String? = null,
    ) {
        val ok = outcome.isSuccess
        if (!ok) {
            Log.e(TAG, "command $reqId failed", outcome.exceptionOrNull())
        }
        // Normally the command message carries our reply address; fall back to
        // the registered client so a result is never silently dropped when a
        // command arrives without one.
        val target = replyTo ?: clientMessenger ?: return
        val error = outcome.exceptionOrNull()?.message ?: outcome.exceptionOrNull()?.toString()
        runCatching { target.send(MpvIpc.resultMessage(reqId, ok, error, path)) }
    }

    // ------------------------------------------------------------------ //
    // GPU capability probe                                                //
    // ------------------------------------------------------------------ //

    /**
     * The GPU's `GL_EXT_texture_norm16` support and its renderer name.
     */
    private data class GpuProbe(val hasNorm16: Boolean, val renderer: String)

    /**
     * Cached result of [probeGpuNorm16Support]. INVARIANT: touched only from
     * [handler]'s thread (the sole thread that runs [ensureMpv]), and only
     * ever read/written before `instance.init()` — so it needs no locking and
     * no `@Volatile`. A *definitive* probe result is cached here; a transient
     * failure to probe (no EGL display, no config, context refused) is NOT —
     * see [probeGpuNorm16Support], so a bad-moment EGL error cannot permanently
     * downgrade a capable GPU to 8-bit.
     */
    private var cachedGpuProbe: GpuProbe? = null

    /**
     * Does this device's GLES renderer expose `GL_EXT_texture_norm16`?
     *
     * The extension is what lets a shader sample and target 16-bit UNORM
     * textures — the format mpv's `gpu` VO uses to upload the decoded 10-bit
     * planes and to render into. Without it (Mali-G52 / mid-range Mali and
     * some older Adreno) the sample reads zero and the picture is solid black.
     *
     * To read the extension list we need a current GLES context, so this spins
     * up a throwaway 1x1 pbuffer context on the default display. It tears
     * everything down in a `finally` (release-current, destroy
     * surface/context, terminate display, release the thread's EGL state) so
     * mpv's own context creation right after sees a clean EGL state.
     *
     * A definitive result is cached; a transient probe failure is logged and
     * returns `null` WITHOUT caching, so it is retried on the next [ensureMpv]
     * call rather than pinning a capable GPU to 8-bit for the life of the
     * process. Callers that only need a yes/no read [GpuProbe.hasNorm16] and
     * treat `null` as false — the safe side, since a working down-conversion
     * still beats a black frame.
     */
    private fun probeGpuNorm16Support(): GpuProbe? {
        cachedGpuProbe?.let { return it }
        val result = runCatching { probeGpuNorm16SupportUncached() }
            .getOrElse { error ->
                Log.w(TAG, "gpu probe failed; assuming no norm16", error)
                null
            }
        if (result != null) cachedGpuProbe = result
        return result
    }

    /**
     * The live probe. Returns `null` when support could not be determined
     * (transient EGL failure) — the caller decides whether to cache.
     */
    private fun probeGpuNorm16SupportUncached(): GpuProbe? {
        val display = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY)
        if (display == EGL14.EGL_NO_DISPLAY) {
            Log.w(TAG, "gpu probe: eglGetDisplay returned EGL_NO_DISPLAY")
            return null
        }
        if (!EGL14.eglInitialize(display, IntArray(1), 0, IntArray(1), 0)) {
            Log.w(TAG, "gpu probe: eglInitialize failed")
            return null
        }
        try {
            val configAttribs = intArrayOf(
                EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT,
                EGL14.EGL_SURFACE_TYPE, EGL14.EGL_PBUFFER_BIT,
                EGL14.EGL_NONE,
            )
            val configs = arrayOfNulls<EGLConfig>(1)
            val numConfigs = IntArray(1)
            if (!EGL14.eglChooseConfig(
                    display, configAttribs, 0, configs, 0, configs.size, numConfigs, 0
                ) || numConfigs[0] < 1 || configs[0] == null
            ) {
                Log.w(TAG, "gpu probe: eglChooseConfig returned no config")
                return null
            }
            val config = configs[0]!!
            val pbufferAttribs = intArrayOf(
                EGL14.EGL_WIDTH, 1, EGL14.EGL_HEIGHT, 1, EGL14.EGL_NONE
            )
            val surface = EGL14.eglCreatePbufferSurface(display, config, pbufferAttribs, 0)
            if (surface == EGL14.EGL_NO_SURFACE) {
                Log.w(TAG, "gpu probe: eglCreatePbufferSurface failed")
                return null
            }
            try {
                val context = createProbeContext(display, config)
                if (context == null) {
                    Log.w(TAG, "gpu probe: eglCreateContext failed for ES2 and ES3")
                    return null
                }
                try {
                    if (!EGL14.eglMakeCurrent(display, surface, surface, context)) {
                        Log.w(TAG, "gpu probe: eglMakeCurrent failed")
                        return null
                    }
                    try {
                        val renderer = GLES20.glGetString(GLES20.GL_RENDERER) ?: "unknown"
                        val esVersion = GLES20.glGetString(GLES20.GL_VERSION) ?: ""
                        val isEs3 = esVersion.contains("OpenGL ES 3")
                        val hasNorm16 = queryNorm16(isEs3)
                        return GpuProbe(hasNorm16, renderer)
                    } finally {
                        // Drop our context before mpv makes its own.
                        EGL14.eglMakeCurrent(
                            display,
                            EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT
                        )
                    }
                } finally {
                    EGL14.eglDestroyContext(display, context)
                }
            } finally {
                EGL14.eglDestroySurface(display, surface)
            }
        } finally {
            EGL14.eglTerminate(display)
            // Hand this thread's EGL state back to the driver. mpv's VO is
            // about to bind its own context on this same HandlerThread; a
            // lingering per-thread binding is exactly the kind of invisible
            // state that turns a second context creation into a GPU fault.
            EGL14.eglReleaseThread()
        }
    }

    /**
     * Is `GL_EXT_texture_norm16` exposed by the current context? On an ES3
     * context the modern `glGetStringi` enumeration is authoritative — the
     * classic `glGetString(GL_EXTENSIONS)` blob can be empty or truncated on
     * some drivers — so we read `GL_NUM_EXTENSIONS` and match each name
     * exactly. If that path yields nothing (ES2 context, or a driver that
     * reports no extensions) fall back to the whitespace-token match on the
     * classic string. Either way the match is a whole token, never a
     * substring, so a longer extension sharing the prefix cannot false-positive.
     */
    private fun queryNorm16(isEs3: Boolean): Boolean {
        if (isEs3) {
            val numBuf = IntArray(1)
            GLES20.glGetIntegerv(GLES30.GL_NUM_EXTENSIONS, numBuf, 0)
            val count = numBuf[0]
            if (count > 0) {
                for (i in 0 until count) {
                    if (GLES30.glGetStringi(GLES30.GL_EXTENSIONS, i) == "GL_EXT_texture_norm16") {
                        return true
                    }
                }
            }
        }
        // Fallback: classic extension string, whole-token match.
        return (GLES20.glGetString(GLES20.GL_EXTENSIONS) ?: "")
            .split(' ')
            .any { it == "GL_EXT_texture_norm16" }
    }

    /**
     * Try a GLES 3 context first, fall back to GLES 2 — the extension list is
     * readable from either, so the lower floor keeps the probe working on
     * devices where ES3 context creation is somehow unavailable. `null` when
     * neither version could be created.
     */
    private fun createProbeContext(display: EGLDisplay, config: EGLConfig): EGLContext? {
        for (version in intArrayOf(3, 2)) {
            val attribs = intArrayOf(EGL14.EGL_CONTEXT_CLIENT_VERSION, version, EGL14.EGL_NONE)
            val ctx = EGL14.eglCreateContext(display, config, EGL14.EGL_NO_CONTEXT, attribs, 0)
            if (ctx != EGL14.EGL_NO_CONTEXT) return ctx
        }
        return null
    }

    /** Destroy the engine on [handler]'s thread, then end the `:mpv` process. */
    private fun shutdownOnMpvThread() {
        runCatching { mpv?.destroy() }
        mpv = null
        currentSurface?.release()
        currentSurface = null
    }

    override fun onDestroy() {
        Log.i(TAG, "mpv service destroyed")
        // `MPVLib.destroy()` must be called from the same single thread that
        // created and used the engine, so post it onto [handler] and wait
        // (bounded) for it to finish rather than calling it here on the system's
        // binder thread. Ending the process LAST — after the thread is gone —
        // guarantees no libmpv/EGL state outlives the binding, and doing it
        // here (rather than in a message from the main process) means an
        // `unbindService` cannot race a self-kill into a fresh
        // `BIND_AUTO_CREATE` service.
        val latch = CountDownLatch(1)
        handler.post {
            shutdownOnMpvThread()
            latch.countDown()
        }
        latch.await(SHUTDOWN_LATCH_WAIT_MS, TimeUnit.MILLISECONDS)
        handlerThread.quitSafely()
        super.onDestroy()
        Process.killProcess(Process.myPid())
    }

    companion object {
        private const val TAG = "EnteiMpv"

        /** Position-slider throttle: at most ~10 updates/s and only on real movement. */
        private const val TIME_POS_MIN_INTERVAL_MS = 100L
        private const val TIME_POS_MIN_DELTA_S = 0.1

        /** How long `onDestroy` waits for the mpv-thread destroy before exiting. */
        private const val SHUTDOWN_LATCH_WAIT_MS = 500L

        private const val BASE_OPTIONS_VALUE_VO = "gpu"
        private const val BASE_OPTIONS_VALUE_HWDEC = "mediacodec-copy"

        /**
         * mpv options applied once, between `create` and `init`.
         *
         * Video: `vo = gpu` renders through this process's own OpenGL ES
         * context (`gpu-context = android`, `opengl-es = yes`), with no
         * Chromium context in this process to collide with. `hwdec =
         * mediacodec-copy` decodes 8-bit H.264/HEVC on the media codec and
         * copies the frame into the GL pipeline; a 10-bit HEVC file the codec
         * cannot open falls back to FFmpeg software decode feeding the same GL
         * output, which the Helio G95 sustains at 1080p24. `check-hw-profile`
         * is left at its default ON so the profile gate decides this per file.
         */
        private val BASE_OPTIONS: List<Pair<String, String>> = listOf(
            "vo" to BASE_OPTIONS_VALUE_VO,
            "gpu-context" to "android",
            "opengl-es" to "yes",
            "hwdec" to BASE_OPTIONS_VALUE_HWDEC,
            "ao" to "audiotrack,opensles",
            "audio-channels" to "stereo",
            "osc" to "no",
            "osd-level" to "0",
            "pause" to "yes",
            "alang" to "ja,jpn",
            "sid" to "no",
            "sub-visibility" to "no",
            "idle" to "yes",
            "screenshot-format" to "jpeg",
            "screenshot-jpeg-quality" to "90",
            // Network / demuxer tuning. Torrent and local HTTP relay sources
            // open slowly and seek worse than a local file: an undersized
            // demuxer buffer starves the decoder on the first keyframe and
            // every seek re-fetches from scratch. `cache = yes` + a generous
            // readahead ring keeps ~10s of the stream in memory
            // (`demuxer-readahead-secs`) bounded by the byte caps, so
            // throughput hiccups ride through and a seek inside the buffer is
            // instant. `force-seekable` + `hr-seek` make mpv treat the relay as
            // seekable and land exactly on the requested frame instead of
            // snapping to a keyframe; `network-timeout` + the lavf reconnect
            // options survive a dropped relay connection mid-stream.
            "cache" to "yes",
            "cache-pause-wait" to "10",
            "demuxer-max-bytes" to "32MiB",
            "demuxer-max-back-bytes" to "16MiB",
            "demuxer-readahead-secs" to "10",
            "force-seekable" to "yes",
            "hr-seek" to "yes",
            "network-timeout" to "15",
            "stream-lavf-o" to "reconnect=1,reconnect_streamed=1",
        )

        /** Properties pushed to the main process instead of polled. */
        private val OBSERVED_PROPERTIES: List<Pair<String, Int>> = listOf(
            "time-pos" to MPVLib.MpvFormat.MPV_FORMAT_DOUBLE,
            "duration" to MPVLib.MpvFormat.MPV_FORMAT_DOUBLE,
            "dwidth" to MPVLib.MpvFormat.MPV_FORMAT_INT64,
            "dheight" to MPVLib.MpvFormat.MPV_FORMAT_INT64,
            "pause" to MPVLib.MpvFormat.MPV_FORMAT_FLAG,
            "eof-reached" to MPVLib.MpvFormat.MPV_FORMAT_FLAG,
        )
    }
}
