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
 * libmpv driven with a GPU VO there opens a second EGL context that collides
 * with Chromium's and faults the GPU — every frame flickers
 * `GL_UNKNOWN_CONTEXT_RESET_KHR` black-and-white. Running libmpv here isolates
 * the two GPU contexts into separate address spaces, so a reset can only take
 * down this process's picture, never the WebView's UI. [MpvPlugin] hands this
 * process the [android.view.Surface] over a [Messenger], which is all the
 * cross-process GPU plumbing needed.
 *
 * VO lifecycle (matching `BaseMPVView.kt` / ephyra `MPVPlayer.kt`): the engine
 * is created with `vo = null` and `force-window = no` so NO video output is
 * opened before a Surface exists — opening a GPU VO with no surface is exactly
 * the *"...would mess up VO init before surfaceCreated() is called"* failure
 * `BaseMPVView` warns about, and it renders pure black. The real VO
 * ([ACTIVE_VO] = `gpu-next`) is only set in [MSG_ATTACH_SURFACE], and is torn
 * back down to `null` in [MSG_DETACH_SURFACE] so a background/foreground cycle
 * or a reload re-opens a fresh VO on the newly-arrived surface instead of
 * faulting on a stale `Missing surface pointer`.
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

    /**
     * Handler-thread-only: is a live video output currently open? Set once
     * [MSG_ATTACH_SURFACE] has bound a Surface and opened [ACTIVE_VO], and
     * cleared on detach / engine teardown. Gates [MSG_SURFACE_SIZE] so a size
     * push is only sent while there is an open VO to size. Only ever touched on
     * [handler]'s looper, so no locking.
     */
    private var voOpen = false

    /** Fires the `media ready` diagnostic once per load (see [maybeLogMediaReady]). */
    @Volatile
    private var mediaReadyLogged = false

    /**
     * The external subtitle file the web layer last handed over; empty when it
     * asked for no subtitles. Re-applied after every `file-loaded` (a new
     * `loadfile` drops the entry's external tracks) and on `sub-add`.
     */
    @Volatile
    private var activeSubPath: String = ""

    private val eventObserver = object : MPVLib.EventObserver {
        override fun eventProperty(property: String, value: Long) =
            pushProp(property, longValue = value)

        override fun eventProperty(property: String, value: Double) =
            pushProp(property, doubleValue = value)

        override fun eventProperty(property: String, value: Boolean) =
            pushProp(property, flagValue = value)
    }

    /**
     * Surface VO/[vo] diagnostics on-device. `requestLogMessages("v")` in
     * [ensureMpv] routes mpv's internal logging here; without it a black frame
     * is invisible in logcat because the `[vo/...]` lines that explain it are
     * swallowed. We forward anything from the video-output subsystem or at
     * WARN-or-worse severity.
     */
    private val logObserver = object : MPVLib.LogObserver {
        // Suppresses a runaway mpv repeating the identical line every frame.
        private var lastPrefix: String? = null
        private var lastLevel = -1
        private var lastText: String? = null

        override fun logMessage(prefix: String, level: Int, text: String) {
            runCatching {
                val interesting = prefix.startsWith("vo") ||
                    level <= MPVLib.MpvLogLevel.MPV_LOG_LEVEL_WARN
                if (!interesting) return
                val trimmed = text.trim()
                if (trimmed.isEmpty()) return
                // Drop exact consecutive repeats; a faulting VO can otherwise
                // spam the same line per frame and bury the rest of logcat.
                if (prefix == lastPrefix && level == lastLevel && trimmed == lastText) return
                lastPrefix = prefix
                lastLevel = level
                lastText = trimmed
                if (level <= MPVLib.MpvLogLevel.MPV_LOG_LEVEL_ERROR) {
                    Log.e(TAG, "[$prefix:$level] $trimmed")
                } else {
                    Log.i(TAG, "[$prefix:$level] $trimmed")
                }
            }
        }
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
                    if (surface != null) {
                        engine.attachSurface(surface)
                        if (width > 0 && height > 0) {
                            engine.setPropertyString("android-surface-size", "${width}x${height}")
                        }
                        // Only now, with a live Surface bound, is it safe to
                        // open a video output. Setting `force-window` first
                        // gives the VO a window to render into, then `vo`
                        // opens it.
                        engine.setPropertyString("force-window", "yes")
                        engine.setPropertyString("vo", ACTIVE_VO)
                        // If the load landed before this attach (or the track
                        // was dropped), mpv can sit with `vid = no` and the
                        // freshly-opened VO renders nothing. Nudge it back to
                        // `auto` every time the VO opens.
                        val vid = runCatching { engine.getPropertyString("vid") }.getOrNull()
                        if (vid.isNullOrEmpty() || vid == "no") {
                            engine.setPropertyString("vid", "auto")
                        }
                        voOpen = true
                        Log.i(TAG, "surface attached (${width}x${height}, vo=$ACTIVE_VO)")
                    }
                } catch (error: Throwable) {
                    Log.e(TAG, "attach surface failed", error)
                } finally {
                    // Attach-then-release: with a GPU VO both surfaces briefly
                    // share the same EGL display, and releasing the old buffer
                    // queue mid-attach can tear the just-bound one. A valid
                    // surface is bound at every instant, and the old one is
                    // freed even if attach above threw (otherwise its
                    // BufferQueue leaks for the life of the process).
                    if (old != null && old !== surface) {
                        old.release()
                    }
                }
            }

            MpvIpc.MSG_SURFACE_SIZE -> {
                val width = bundle.getInt(MpvIpc.KEY_WIDTH)
                val height = bundle.getInt(MpvIpc.KEY_HEIGHT)
                try {
                    mpv?.takeIf { voOpen }?.setPropertyString(
                        "android-surface-size", "${width}x${height}"
                    )
                } catch (error: Throwable) {
                    Log.w(TAG, "surface size push failed", error)
                }
            }

            MpvIpc.MSG_DETACH_SURFACE -> {
                val reqId = bundle.getLong(MpvIpc.KEY_REQ_ID)
                mpv?.let { engine ->
                    // Tear the VO down BEFORE dropping the Surface: leaving
                    // `vo = gpu-next` bound to a destroyed surface is what
                    // faults `[vo/gpu/android:fatal] Missing surface pointer`
                    // on the next background/foreground or reload, killing the
                    // picture entirely (`Video: no video`).
                    runCatching { engine.setPropertyString("vo", "null") }
                    runCatching { engine.setPropertyString("force-window", "no") }
                    runCatching { engine.detachSurface() }
                }
                currentSurface?.release()
                currentSurface = null
                voOpen = false
                if (mpv != null) Log.i(TAG, "surface detached (vo=null)")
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

            MpvIpc.MSG_SUB_ADD -> {
                val reqId = bundle.getLong(MpvIpc.KEY_REQ_ID)
                activeSubPath = bundle.getString(MpvIpc.KEY_SUB_PATH).orEmpty()
                sendResult(replyTo, reqId, runCatching { applySubtitle(activeSubPath) })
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

            MpvIpc.MSG_WARMUP -> {
                // Pre-warm the engine so the first real load skips the
                // create/init cost. `ensureMpv` keeps `vo = null` and
                // `force-window = no`, so NO video output is opened here —
                // opening one before a Surface exists renders pure black (see
                // the class doc). Sending a reply keeps the main process's
                // parked invoke from timing out.
                val reqId = bundle.getLong(MpvIpc.KEY_REQ_ID)
                sendResult(replyTo, reqId, runCatching { ensureMpv() })
            }

            else -> Log.w(TAG, "unknown msg ${msg.what}")
        }
    }

    /**
     * Make the engine's subtitle state match [path].
     *
     * `path` empty = "no subtitles": the external track is dropped and
     * `sub-visibility` returns to `no`, which is the state [BASE_OPTIONS]
     * starts in (the engine never draws text unless the web layer handed it
     * something). A non-empty path replaces whatever external track was there
     * before, so repeated subtitle loads cannot stack.
     *
     * Runs on [handler]'s looper (like every other engine touch).
     */
    private fun applySubtitle(path: String) {
        val engine = ensureMpv()
        // `MPVLib.command` discards the return code, which is what this needs:
        // removing a track that was never added is an ordinary "nothing to do",
        // not an error worth failing the caller's invoke over.
        runCatching { engine.command(arrayOf("sub-remove")) }
        if (path.isEmpty()) {
            runCatching { engine.setPropertyString("sub-visibility", "no") }
            return
        }
        runMpvCommand(engine, "sub-add", path, "select")
        engine.setPropertyString("sub-visibility", "yes")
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
     * ignores them. The engine is deliberately left with `vo = null` and
     * `force-window = no`: no video output is opened until a Surface arrives in
     * [MSG_ATTACH_SURFACE] (see the class doc for why).
     */
    private fun ensureMpv(): MPVLib {
        mpv?.let { return it }
        val instance = MPVLib.create(applicationContext)
            ?: throw IllegalStateException("MPVLib.create returned null: libmpv could not start")
        // Route mpv's internal logs to [logObserver] so VO/GPU faults are
        // visible in logcat instead of a black frame being a silent mystery.
        // Failure is logged, not swallowed: a dropped observer is exactly how a
        // black frame ends up with nothing in logcat to explain it.
        runCatching { instance.requestLogMessages("v") }
            .onFailure { Log.w(TAG, "requestLogMessages failed", it) }
        runCatching { instance.addLogObserver(logObserver) }
            .onFailure { Log.w(TAG, "addLogObserver failed", it) }
        for ((name, value) in BASE_OPTIONS) {
            // A rejected option is not fatal (mpv keeps going with its
            // default), but on a device whose build rejects one of these the
            // resulting behaviour is exactly the mystery we can never see in
            // logcat — so record every rejection at warn.
            val rc = instance.setOptionString(name, value)
            if (rc != 0) Log.w(TAG, "option rejected: $name=$value (rc=$rc)")
        }
        instance.init()
        instance.addObserver(eventObserver)
        for ((name, format) in OBSERVED_PROPERTIES) {
            instance.observeProperty(name, format)
        }
        mpv = instance
        Log.i(TAG, "mpv initialised (vo=null until surface attach, hwdec=${BASE_OPTIONS_VALUE_HWDEC})")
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
        // `loadfile` replaces the playlist entry, and external `sub-add` tracks
        // belong to that entry — so every new file starts with subtitles gone.
        // `file-loaded` is the only signal that the new entry is actually live,
        // so the external track the web layer handed us is re-attached here.
        // Posted onto [handler] because engine calls must not run on mpv's own
        // event thread (they are serialised by that single looper by design).
        if (name == "file-loaded" && flagValue == true && activeSubPath.isNotEmpty()) {
            handler.post {
                runCatching { applySubtitle(activeSubPath) }
                    .onFailure { Log.w(TAG, "subtitle re-attach after load failed", it) }
            }
        }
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
        // `current-vo` / `vo-configured` are what mpv actually opened, not the
        // `vo` option we asked for — without them a `vo=gpu-next` that failed
        // to come up reads as a healthy `vo` here.
        val currentVo = runCatching { engine.getPropertyString("current-vo") }.getOrNull() ?: "?"
        val voConfigured = runCatching { engine.getPropertyString("vo-configured") }.getOrNull() ?: "?"
        Log.i(
            TAG,
            "media ready: duration=$duration hwdec=$hwdec vo=$vo " +
                "current-vo=$currentVo vo-configured=$voConfigured"
        )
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

    /** Destroy the engine on [handler]'s thread, then end the `:mpv` process. */
    private fun shutdownOnMpvThread() {
        runCatching { mpv?.destroy() }
        mpv = null
        currentSurface?.release()
        currentSurface = null
        voOpen = false
    }

    override fun onDestroy() {
        Log.i(TAG, "mpv service destroyed")
        // `MPVLib.destroy()` must be called from the same single thread that
        // created and used the engine, so post it onto [handler] and wait
        // (bounded) for it to finish rather than calling it here on the system's
        // binder thread. After that, `handlerThread.quitSafely()` tears the
        // thread down — all native resources (EGL context, codec, event thread)
        // are released by `shutdownOnMpvThread()` before it.
        //
        // We deliberately do NOT call `Process.killProcess(Process.myPid())`
        // here. On StrictMode's double-invoke, or a fast re-entry after
        // `unbindService`, Android may start a fresh bind before this teardown
        // has finished. A pending `killProcess` from the OLD service instance
        // would then kill the `:mpv` process that the NEW binding is about to
        // talk to — a silent re-bind race that restarts the engine pointlessly.
        // Android's empty-service reaper handles the process exit naturally once
        // the service is unbound and the engine thread has quit.
        val latch = CountDownLatch(1)
        handler.post {
            shutdownOnMpvThread()
            latch.countDown()
        }
        val timedOut = !latch.await(SHUTDOWN_LATCH_WAIT_MS, TimeUnit.MILLISECONDS)
        if (timedOut) {
            Log.e(TAG, "mpv teardown timed out; engine may be half-destroyed")
        }
        handlerThread.quitSafely()
        super.onDestroy()
    }

    companion object {
        private const val TAG = "EnteiMpv"

        /** Position-slider throttle: at most ~10 updates/s and only on real movement. */
        private const val TIME_POS_MIN_INTERVAL_MS = 100L
        private const val TIME_POS_MIN_DELTA_S = 0.1

        /** How long `onDestroy` waits for the mpv-thread destroy before exiting. */
        private const val SHUTDOWN_LATCH_WAIT_MS = 500L

        /**
         * The video output opened once a Surface is attached. `gpu-next`
         * (libplacebo) is what the upstream ephyra app ships on this same
         * `io.github.midasvo:libmpv:1.4.0` build (mpv 0.42.0 / libplacebo
         * 7.387.0) and renders 10-bit correctly on Mali GPUs via GLES 3.2,
         * which the older `gpu` VO does not. NOT set at `init()` time — see
         * the class doc.
         */
        private const val ACTIVE_VO = "gpu-next"

        private const val BASE_OPTIONS_VALUE_HWDEC = "mediacodec-copy"

        /**
         * mpv options applied once, between `create` and `init`.
         *
         * Video: `vo = null` + `force-window = no` open NO video output here —
         * the real VO ([ACTIVE_VO]) is only set in [MSG_ATTACH_SURFACE] once a
         * Surface is bound, matching `BaseMPVView.kt`'s rule that opening a VO
         * before `surfaceCreated()` "would mess up VO init". `gpu-context =
         * android` + `opengl-es = yes` make that later VO use this process's
         * own GLES context, with no Chromium context in this process to collide
         * with. `profile = fast` and `vd-lavc-film-grain = cpu` are ephyra's
         * settings for Mali: they keep libplacebo off the film-grain shader
         * path that stalls these GPUs. `hwdec = mediacodec-copy` decodes
         * H.264/HEVC on the media codec and copies the frame into the render
         * pipeline; a codec the device cannot open falls back to FFmpeg
         * software decode feeding the same output.
         */
        private val BASE_OPTIONS: List<Pair<String, String>> = listOf(
            "vo" to "null",
            "force-window" to "no",
            "gpu-context" to "android",
            "opengl-es" to "yes",
            "profile" to "fast",
            // Safety net against the black-screen fault on Mali GPUs (GLES 3.2):
            // libplacebo's advanced scalers dispatch a shader that requires
            // linear sampling on an `r16u` texture, which Mali's GLES backend
            // does not advertise `PL_FMT_CAP_LINEAR` for. The dispatch fails
            // (`"Failed dispatching scaler.. disabling"`), the frame never
            // draws, and the Surface stays pure black. `gpu-dumb-mode = yes`
            // drops the advanced/custom-shader path in favour of plain
            // sampling, so the picture renders on Mali and every other GPU
            // that lacks linear-sampling on `r16u`.
            "gpu-dumb-mode" to "yes",
            "vd-lavc-film-grain" to "cpu",
            "hwdec" to BASE_OPTIONS_VALUE_HWDEC,
            "hwdec-codecs" to "h264,hevc,mpeg4,mpeg2video,vp8,vp9,av1",
            "ao" to "audiotrack,opensles",
            "audio-channels" to "stereo",
            "osc" to "no",
            "osd-level" to "0",
            "pause" to "yes",
            "alang" to "ja,jpn",
            "sid" to "no",
            "sub-visibility" to "no",
            // Subtitles are drawn by THIS engine on Android (the web layer
            // cannot place its DOM text below the picture while keeping the
            // controls above it), so honour the file's dialogue text but not
            // its embedded style/positioning: `force` keeps every cue on the
            // user's own bottom-centred style instead of letting an ASS header
            // park text over the middle of the picture.
            "sub-ass-override" to "force",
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
            // mpv's default is `cache-pause-initial = no`, but we pin it explicitly so
            // that any external config (mpv.conf, script overrides) can't silently
            // re-enable the initial buffering pause that delays the first frame.
            "cache-pause-initial" to "no",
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
            "file-loaded" to MPVLib.MpvFormat.MPV_FORMAT_FLAG,
        )
    }
}
