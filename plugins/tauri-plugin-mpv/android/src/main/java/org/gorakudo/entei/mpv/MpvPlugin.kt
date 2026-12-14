package org.gorakudo.entei.mpv

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import android.os.Messenger
import android.os.RemoteException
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
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.ArrayDeque
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * The MAIN-process half of Entei's native mpv playback, reached through
 * `plugin:mpv|mpv_*`.
 *
 * This class is a THIN CLIENT. It imports no `MPVLib` and never touches libmpv:
 * the engine lives in a separate `:mpv` process owned by [MpvService], and this
 * class talks to it over a [Messenger] pair. See [MpvService] for why the split
 * exists (the WebView's Chromium GPU thread and libmpv's `vo = gpu` context
 * cannot share the main process's GPU without resetting each other on Mali).
 *
 * Responsibilities here are only the pieces that must live in the main process
 * to touch the view hierarchy:
 *  - own the [SurfaceView] sitting behind the WebView, and hand its
 *    [Surface] (a `Parcelable`) to `:mpv` over the binder;
 *  - cache the property values `:mpv` pushes so the web layer's
 *    `mpv_get_time` / `mpv_get_duration` answer from memory with no IPC at all;
 *  - resize / encode the screenshot bytes `:mpv` writes to its cache dir.
 *
 * Threading: Tauri calls every `@Command` on the Android main thread. Nothing
 * here blocks it — command arguments are shipped to `:mpv` and the answer comes
 * back asynchronously on [ipcHandler], which lives on the dedicated
 * [ipcThread] (NOT the main looper, so the bounded wait in
 * [surfaceDestroyed] cannot deadlock against the reply). Pending invokes are
 * parked in [pending] keyed by [reqId] and resolved from [ipcHandler].
 */
@TauriPlugin
class MpvPlugin(private val activity: android.app.Activity) : Plugin(activity) {

    private val context get() = activity.applicationContext

    // ------------------------------------------------------------------ //
    // IPC plumbing                                                        //
    // ------------------------------------------------------------------ //

    /** Dedicated thread for replies from `:mpv`. Never the main looper. */
    private var ipcThread: HandlerThread? = null
    private var ipcHandler: Handler? = null

    /** The `:mpv` end of the channel; null until [onServiceConnected]. */
    @Volatile
    private var serviceMessenger: Messenger? = null

    /** The main-process end of the channel, built on [ipcThread]'s looper. */
    private var replyMessenger: Messenger? = null

    private var bound = false

    /**
     * Set in [onDestroy]. Every entry point that touches the binding, the
     * view hierarchy or the ipc thread checks this first, so a command (or a
     * late surface callback) arriving during teardown cannot re-arm anything
     * the teardown just released.
     */
    @Volatile
    private var destroyed = false

    /** Monotonic id handed to each command so its reply can be matched. */
    private val nextReqId = AtomicLong(1L)

    /** Invokes awaiting a [MpvIpc.MSG_CMD_RESULT], keyed by reqId. */
    private val pending = ConcurrentHashMap<Long, Invoke>()

    /** Timeout handles parked next to [pending], so a late reply can cancel them. */
    private val pendingTimeouts = ConcurrentHashMap<Long, Runnable>()

    /**
     * Timeout handles parked next to [pendingOutbound], keyed by [reqId]. A
     * queued command that is never flushed (the binding never comes up) must
     * still fail its web-layer caller instead of hanging the invoke forever.
     */
    private val pendingOutboundTimeouts = ConcurrentHashMap<Long, Runnable>()

    /**
     * Commands handed to us before `onServiceConnected`. Flushed head-first the
     * moment the binding comes up so a cold start queues instead of failing.
     */
    private val pendingOutbound = ArrayDeque<OutboundCommand>()

    // ------------------------------------------------------------------ //
    // Cached engine state (pushed by `:mpv`, read with no IPC)            //
    // ------------------------------------------------------------------ //

    @Volatile private var cachedTime: Double? = null
    @Volatile private var cachedDuration: Double? = null
    @Volatile private var cachedVideoWidth: Int = 0
    @Volatile private var cachedVideoHeight: Int = 0
    @Volatile private var cachedPaused: Boolean? = null

    // ------------------------------------------------------------------ //
    // Surface                                                             //
    // ------------------------------------------------------------------ //

    /** The native picture surface, inserted behind the WebView. */
    private var surfaceView: SurfaceView? = null

    /**
     * Always-present opaque black plate at the BOTTOM of the content view
     * (index 0), directly under [surfaceView].
     *
     * Deliberately unconditional: it is never toggled by `nativePictureReady`,
     * `isMpvNative`, an HTML class or any other state. Whatever the native
     * picture does not own reads as pure black instead of letting the window /
     * intermediate container backgrounds decide what shows through, so the
     * player backdrop cannot depend on a web-layer flag that failed to arrive.
     */
    private var backdropView: View? = null

    /** The last Surface the holder produced; re-sent if `:mpv` reconnects. */
    @Volatile
    private var currentSurface: Surface? = null

    /**
     * The cache file carrying the active subtitle to `:mpv`, or null when no
     * subtitle is loaded.
     *
     * Written here (the main process) and read by `:mpv` as an ordinary file:
     * both processes share the app's cache dir, and neither the app nor the
     * engine may depend on a path the other one cannot open. Deleted on release
     * / destroy so a subtitle never outlives the playback that used it.
     */
    private var nativeSubtitleFile: File? = null

    /**
     * A `mpv_load` parked until a real Surface exists. See [mpv_load]: feeding
     * `loadfile` to `:mpv` while `currentSurface == null` starts the decoder
     * with no window, MediaCodec faults (`Both surface and native_window are
     * NULL`) and playback silently falls back to software decode. Guarded by
     * [pendingLoadLock] because it is written on the UI thread ([mpv_load],
     * [surfaceCreated]) and on the ipc thread (the [parkPendingLoad] timeout).
     */
    private val pendingLoadLock = Any()
    private var pendingLoadUrl: String? = null
    private var pendingLoadInvoke: Invoke? = null
    private var pendingLoadTimeout: Runnable? = null

    private var currentFrameWidth: Int = 0
    private var currentFrameHeight: Int = 0

    /**
     * The rectangle the page last asked for, in physical pixels relative to the
     * content view. Re-applied when the video's real size arrives.
     *
     * Written on the main thread (`mpv_set_bounds`) but read from the ipc
     * thread (`onVideoSizeKnown` -> `applyBoundsOnUi`) as well, so the array
     * reference is guarded by `synchronized(this)` and always snapshotted
     * through [currentBounds] — publishing only the reference would leave the
     * four elements' visibility racy across those threads.
     */
    private var bounds: IntArray = intArrayOf(0, 0, 0, 0)

    /** Thread-safe snapshot of [bounds]. */
    private fun currentBounds(): IntArray = synchronized(this) { bounds.copyOf() }

    /** Latch used by [surfaceDestroyed] to wait for `:mpv`'s detach ack. */
    private val detachLatch = AtomicReference<CountDownLatch?>(null)

    /** One queued outbound command waiting for the binding to come up. */
    private class OutboundCommand(
        val message: android.os.Message,
        val reqId: Long,
        val invoke: Invoke,
        val timeoutMs: Long,
    )

    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName, service: IBinder) {
            // Guard against a stale connect after `onDestroy` tore the binding
            // down: with no reply thread there is nowhere for events to land.
            val reply = replyMessenger ?: return
            if (!bound) return
            serviceMessenger = Messenger(service)
            Log.i(TAG, "bound to mpv service")
            // Tell `:mpv` where to send events, then replay whatever surface
            // already exists so a reconnect resumes drawing without a reload.
            sendToService(MpvIpc.msg(MpvIpc.MSG_REGISTER_CLIENT).apply { replyTo = reply })
            currentSurface?.let { attachSurface(it, currentFrameWidth, currentFrameHeight) }
            // Everything queued while the binding was coming up now has a live
            // channel — flush head-first to preserve submission order.
            flushPendingOutbound()
        }

        override fun onServiceDisconnected(name: ComponentName) {
            // `:mpv` crashed. The app must NOT go down with it: drop the dead
            // messenger, clear stale state and fail everything in flight so the
            // web layer sees an error and the next `mpv_load` re-binds.
            Log.w(TAG, "mpv service disconnected; will rebind on next load")
            bound = false
            serviceMessenger = null
            cachedTime = null
            cachedDuration = null
            cachedVideoWidth = 0
            cachedVideoHeight = 0
            cachedPaused = null
            for ((_, invoke) in pending) {
                runCatching { invoke.reject("mpv engine disconnected") }
            }
            pending.clear()
            pendingTimeouts.clear()
            rejectPendingOutbound("mpv engine disconnected")
        }
    }

    // ------------------------------------------------------------------ //
    // Lifecycle                                                           //
    // ------------------------------------------------------------------ //

    override fun load(webView: WebView) {
        super.load(webView)
        activity.runOnUiThread { ensureSurfaceView() }
    }

    /** Create the reply thread + messenger on first use and bind to `:mpv`. */
    private fun ensureBound() {
        if (destroyed) return
        if (serviceMessenger != null) return
        ensureIpcThread()
        if (bound) return
        val intent = Intent(context, MpvService::class.java)
        bound = try {
            context.bindService(intent, connection, Context.BIND_AUTO_CREATE)
        } catch (error: Throwable) {
            Log.e(TAG, "bindService failed", error)
            false
        }
        Log.i(TAG, "binding to mpv service (bound=$bound)")
    }

    private fun ensureIpcThread() {
        if (ipcThread?.isAlive == true) return
        val thread = HandlerThread("entei-mpv-ipc").apply { start() }
        ipcThread = thread
        ipcHandler = Handler(thread.looper)
        replyMessenger = Messenger(ReplyHandler(thread.looper))
    }

    /**
     * Dispatches every reply from `:mpv` on [ipcThread]'s looper. Living off the
     * main looper is what lets [surfaceDestroyed] block the UI thread for up to
     * a second waiting for the detach ack without deadlocking.
     */
    private inner class ReplyHandler(looper: Looper) : Handler(looper) {
        override fun handleMessage(msg: android.os.Message) {
            val bundle = msg.data ?: Bundle()
            when (msg.what) {
                MpvIpc.MSG_PROP_UPDATE -> onPropUpdate(bundle)
                MpvIpc.MSG_CMD_RESULT -> onCmdResult(bundle)
                MpvIpc.MSG_DETACH_ACK -> detachLatch.getAndSet(null)?.countDown()
            }
        }
    }

    private fun sendToService(message: android.os.Message): Boolean {
        val service = serviceMessenger ?: return false
        return try {
            service.send(message)
            true
        } catch (_: RemoteException) {
            Log.w(TAG, "send to mpv service failed (gone?)")
            false
        }
    }

    /**
     * Ship a command to `:mpv` and park `invoke` until its result comes back.
     *
     * If `:mpv` is not connected yet the command is QUEUED in
     * [pendingOutbound] and the binding kicked — a cold start now succeeds on
     * the same call instead of rejecting and depending on the web layer to
     * retry. Every parked invoke gets a hard timeout so a lost reply can never
     * wedge the queue forever.
     */
    private fun sendCommand(what: Int, invoke: Invoke, configure: (Bundle) -> Unit) {
        if (destroyed) {
            invoke.reject("mpv engine destroyed")
            return
        }
        val service = serviceMessenger
        if (service == null) {
            ensureBound()
            val reqId = nextReqId.getAndIncrement()
            val message = MpvIpc.msg(what, reqId)
            configure(message.data)
            // Every command must carry our reply messenger, or `:mpv`'s
            // `sendResult` has nowhere to send the result and the parked
            // invoke can only ever time out.
            message.replyTo = replyMessenger
            val timeoutMs = timeoutFor(what)
            synchronized(pendingOutbound) {
                pendingOutbound.addLast(OutboundCommand(message, reqId, invoke, timeoutMs))
            }
            // Arm a hard timeout even while QUEUED: the binding may never come
            // up (no mpv service in this build, a crashed `:mpv` before it can
            // connect), and an invoke parked here with no timeout would wedge
            // the web layer's `await` forever. Flushing cancels it.
            armOutboundTimeout(reqId, invoke, timeoutMs)
            Log.i(TAG, "queued outbound ${describeWhat(what)} (service not connected yet)")
            return
        }
        val reqId = nextReqId.getAndIncrement()
        val message = MpvIpc.msg(what, reqId)
        configure(message.data)
        // Reply address for `:mpv`'s `sendResult`; without it the result is
        // dropped on the service side and the invoke times out.
        message.replyTo = replyMessenger
        parkInvoke(reqId, invoke, timeoutFor(what))
        if (!sendToService(message)) {
            cancelTimeout(reqId)
            pending.remove(reqId)
            invoke.reject("mpv engine is not reachable")
        }
    }

    /** Register [invoke] and arm its timeout on the ipc thread. */
    private fun parkInvoke(reqId: Long, invoke: Invoke, timeoutMs: Long) {
        pending[reqId] = invoke
        val timeout = Runnable {
            pendingTimeouts.remove(reqId)
            pending.remove(reqId)?.reject("mpv command timeout")
        }
        pendingTimeouts[reqId] = timeout
        ipcHandler?.postDelayed(timeout, timeoutMs)
    }

    /**
     * Arm a timeout for a command QUEUED in [pendingOutbound] (binding still
     * coming up). Fires only if [flushPendingOutbound] never got to it; either
     * way the caller's `await` is bounded.
     */
    private fun armOutboundTimeout(reqId: Long, invoke: Invoke, timeoutMs: Long) {
        val timeout = Runnable {
            pendingOutboundTimeouts.remove(reqId)
            synchronized(pendingOutbound) {
                pendingOutbound.removeIf { it.reqId == reqId }
            }
            runCatching { invoke.reject("mpv engine unavailable") }
        }
        pendingOutboundTimeouts[reqId] = timeout
        ipcHandler?.postDelayed(timeout, timeoutMs)
    }

    /** Disarm a queued command's timeout once it has been handed to `:mpv`. */
    private fun cancelOutboundTimeout(reqId: Long) {
        pendingOutboundTimeouts.remove(reqId)?.let { ipcHandler?.removeCallbacks(it) }
    }

    private fun cancelTimeout(reqId: Long) {
        pendingTimeouts.remove(reqId)?.let { ipcHandler?.removeCallbacks(it) }
    }

    /**
     * Hard reply timeout for one command. Load / screenshot / warmup get the
     * long budget: they all do real work on `:mpv`'s single mpv thread (decode
     * or encode a frame, or libmpv create + init with its GPU probe), so the
     * ordinary command timeout would cut off a legitimate slow start.
     */
    private fun timeoutFor(what: Int): Long =
        if (what == MpvIpc.MSG_LOAD || what == MpvIpc.MSG_SCREENSHOT || what == MpvIpc.MSG_WARMUP) {
            LONG_COMMAND_TIMEOUT_MS
        } else {
            COMMAND_TIMEOUT_MS
        }

    /** Stable name for the wire command, for diagnostics only. */
    private fun describeWhat(what: Int): String = when (what) {
        MpvIpc.MSG_PLAY -> "play"
        MpvIpc.MSG_PAUSE -> "pause"
        MpvIpc.MSG_SEEK -> "seek"
        MpvIpc.MSG_SET_TRACKS -> "set-tracks"
        MpvIpc.MSG_SET_SUB_DELAY -> "set-sub-delay"
        MpvIpc.MSG_SUB_ADD -> "sub-add"
        MpvIpc.MSG_LOAD -> "load"
        MpvIpc.MSG_SCREENSHOT -> "screenshot"
        MpvIpc.MSG_WARMUP -> "warmup"
        else -> "msg#$what"
    }

    /** Send everything queued while the binding was down, in order. */
    private fun flushPendingOutbound() {
        while (true) {
            val command = synchronized(pendingOutbound) { pendingOutbound.pollFirst() } ?: return
            // The queued timeout is no longer wanted: from here the command is
            // either in flight (its reply parks under [pending] with its own
            // timeout) or failed outright below.
            cancelOutboundTimeout(command.reqId)
            parkInvoke(command.reqId, command.invoke, command.timeoutMs)
            if (!sendToService(command.message)) {
                cancelTimeout(command.reqId)
                pending.remove(command.reqId)
                command.invoke.reject("mpv engine is not reachable")
            }
        }
    }

    /** Fail everything queued while disconnected and clear it. */
    private fun rejectPendingOutbound(reason: String) {
        while (true) {
            val command = synchronized(pendingOutbound) { pendingOutbound.pollFirst() } ?: return
            cancelOutboundTimeout(command.reqId)
            runCatching { command.invoke.reject(reason) }
        }
    }

    // ------------------------------------------------------------------ //
    // Reply handling                                                      //
    // ------------------------------------------------------------------ //

    private fun onPropUpdate(bundle: Bundle) {
        val name = bundle.getString(MpvIpc.KEY_NAME) ?: return
        when (name) {
            "time-pos" -> cachedTime = bundle.getDouble(MpvIpc.KEY_VALUE_DOUBLE, Double.NaN)
                .takeIf { it.isFinite() }
            "duration" -> cachedDuration = bundle.getDouble(MpvIpc.KEY_VALUE_DOUBLE, Double.NaN)
                .takeIf { it.isFinite() }
            "dwidth" -> {
                val width = bundle.getLong(MpvIpc.KEY_VALUE_LONG, 0L).toInt()
                if (width > 0 && width != cachedVideoWidth) {
                    cachedVideoWidth = width
                    if (cachedVideoHeight > 0) onVideoSizeKnown()
                }
            }
            "dheight" -> {
                val height = bundle.getLong(MpvIpc.KEY_VALUE_LONG, 0L).toInt()
                if (height > 0 && height != cachedVideoHeight) {
                    cachedVideoHeight = height
                    if (cachedVideoWidth > 0) onVideoSizeKnown()
                }
            }
            "pause" -> cachedPaused = bundle.getBoolean(MpvIpc.KEY_VALUE_FLAG)
            "eof-reached" -> {
                if (bundle.getBoolean(MpvIpc.KEY_VALUE_FLAG)) {
                    // Playback reached the end of the current file. The web
                    // layer advances its playlist on this; pushing it as an
                    // event avoids any polling on either side.
                    trigger("mpv-eof", JSObject())
                }
            }
        }
    }

    /** Fire the web event + refit the surface once the video's real size lands. */
    private fun onVideoSizeKnown() {
        val w = cachedVideoWidth
        val h = cachedVideoHeight
        Log.i(TAG, "video size: ${w}x${h}")
        val payload = JSObject()
        payload.put("width", w)
        payload.put("height", h)
        // `applyBoundsOnUi` posts to the UI thread and only invokes its
        // callback after the SurfaceView has been through a real layout
        // traversal (`view.post`). Firing `trigger` from that callback
        // guarantees the surface is laid out & visible BEFORE the web layer
        // opens the native hole, closing the transient-flicker window.
        // `trigger` is safe to call from the UI thread; it just posts to the
        // webview.
        applyBoundsOnUi { trigger("mpv-video-size", payload) }
    }

    private fun onCmdResult(bundle: Bundle) {
        val reqId = bundle.getLong(MpvIpc.KEY_REQ_ID)
        cancelTimeout(reqId)
        val invoke = pending.remove(reqId) ?: return
        val ok = bundle.getBoolean(MpvIpc.KEY_OK)
        if (!ok) {
            invoke.reject(bundle.getString(MpvIpc.KEY_ERROR) ?: "mpv command failed")
            return
        }
        val path = bundle.getString(MpvIpc.KEY_PATH)
        if (path != null) {
            // Screenshot: the bytes live in `:mpv`'s cache; read + encode here.
            encodeScreenshot(invoke, path)
        } else {
            invoke.resolve(JSObject())
        }
    }

    // ------------------------------------------------------------------ //
    // SurfaceView management                                              //
    // ------------------------------------------------------------------ //

    private fun ensureSurfaceView(): Boolean {
        if (surfaceView != null) return true
        val root = activity.findViewById<View>(android.R.id.content) as? ViewGroup
            ?: return false
        // The black plate goes in FIRST so it ends up at index 0 (bottom-most);
        // the picture surface is then inserted directly above it. Anything the
        // surface does not cover shows the plate.
        ensureBackdrop(root)
        val view = SurfaceView(activity)
        view.setZOrderMediaOverlay(false)
        view.holder.addCallback(surfaceCallback)
        // Added GONE at MATCH_PARENT: the holder only creates a Surface once
        // the view is laid out AND visible, so staying hidden keeps
        // `surfaceCreated` from firing while `bounds` is still `[0,0,0,0]`.
        // Index 1 = immediately above the index-0 backdrop and still BELOW the
        // WebView (whose container sits at index 2 after both insertions).
        root.addView(
            view,
            if (backdropView != null) 1 else 0,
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
     * Insert the always-on black plate at index 0 of the content view.
     *
     * Called from [ensureSurfaceView] (plugin `load`, i.e. app start), so it
     * exists for the whole life of the player route with no state gating.
     * Idempotent: a second call is a no-op.
     */
    private fun ensureBackdrop(root: ViewGroup) {
        if (backdropView != null) return
        val plate = View(activity)
        plate.setBackgroundColor(Color.BLACK)
        root.addView(
            plate,
            0,
            android.widget.FrameLayout.LayoutParams(
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
            ),
        )
        backdropView = plate
        Log.i(TAG, "backdrop plate added at index 0 (always-on, no state gating)")
    }

    private val surfaceCallback = object : SurfaceHolder.Callback {
        override fun surfaceCreated(holder: SurfaceHolder) {
            val surface = holder.surface
            currentSurface = surface
            val frame = holder.surfaceFrame
            currentFrameWidth = frame.width()
            currentFrameHeight = frame.height()
            Log.i(TAG, "surfaceCreated")
            ensureBound()
            attachSurface(surface, currentFrameWidth, currentFrameHeight)
            // The Surface is now bound inside `:mpv` (the attach message above
            // is queued on its single handler looper ahead of anything sent
            // after it). Any load parked on a missing surface can finally be
            // handed over — this is the ONLY place a parked load is released,
            // so `loadfile` can never run against a NULL window.
            flushPendingLoad()
        }

        override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
            currentSurface = holder.surface
            currentFrameWidth = width
            currentFrameHeight = height
            Log.i(TAG, "surfaceChanged: ${width}x${height}")
            if (!sendToService(MpvIpc.msg(MpvIpc.MSG_SURFACE_SIZE).apply {
                    data.putInt(MpvIpc.KEY_WIDTH, width)
                    data.putInt(MpvIpc.KEY_HEIGHT, height)
                })
            ) {
                Log.w(TAG, "surface size push dropped (service not connected)")
            }
        }

        override fun surfaceDestroyed(holder: SurfaceHolder) {
            currentSurface = null
            Log.i(TAG, "surfaceDestroyed")
            val reply = replyMessenger ?: return
            val service = serviceMessenger ?: return
            val reqId = nextReqId.getAndIncrement()
            val latch = CountDownLatch(1)
            detachLatch.set(latch)
            val message = MpvIpc.msg(MpvIpc.MSG_DETACH_SURFACE, reqId)
            // Reply straight back to the service channel; the ack comes to
            // [ReplyHandler] on [ipcThread] and counts [latch] down.
            message.replyTo = reply
            if (sendToService(message)) {
                // UI thread waits here — safe because the ack is processed on
                // the dedicated ipc thread, not the main looper. The wait is
                // bounded well under a second: if the ack is lost (engine gone)
                // Android must still be allowed to recycle the surface.
                latch.await(DETACH_ACK_WAIT_MS, TimeUnit.MILLISECONDS)
            }
            detachLatch.getAndSet(null)
        }
    }

    private fun attachSurface(surface: Surface, width: Int, height: Int) {
        if (!sendToService(MpvIpc.msg(MpvIpc.MSG_ATTACH_SURFACE).apply {
                data.putParcelable(MpvIpc.KEY_SURFACE, surface)
                data.putInt(MpvIpc.KEY_WIDTH, width)
                data.putInt(MpvIpc.KEY_HEIGHT, height)
            })
        ) {
            Log.w(TAG, "attach dropped (service not connected); will re-attach on connect")
        }
    }

    /**
     * Move and resize the surface to the page's rectangle, on the UI thread.
     *
     * `vo = gpu` letterboxes the picture inside the Surface itself, so the view
     * is shaped to the page's rectangle verbatim — no aspect-ratio math here.
     * A rectangle without area is a HIDE: the page sends `0,0,0,0` whenever the
     * media frame is gone, and honouring it hides the view so the (still live)
     * picture never bleeds over unrelated screens.
     *
     * `onDone` runs on the UI thread only after the reassigned `layoutParams`
     * have been through a real layout traversal (`view.post`).
     */
    private fun applyBoundsOnUi(onDone: () -> Unit = {}) {
        val view = surfaceView
        if (view == null) {
            onDone()
            return
        }
        val (x, y, w, h) = currentBounds()
        activity.runOnUiThread {
            if (w <= 0 || h <= 0) {
                view.visibility = View.GONE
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

    // ------------------------------------------------------------------ //
    // Commands — names and argument names match the desktop Rust commands //
    // ------------------------------------------------------------------ //

    /**
     * Pre-warm the `:mpv` engine while `/player/` mounts, ahead of any load.
     *
     * Binding here is enough: `:mpv`'s `ensureMpv()` (the expensive libmpv
     * create + init) runs on its own mpv thread, and the engine comes up with
     * `vo = null` / `force-window = no` — so NO video output is opened before a
     * Surface exists, which is what would render black. The web layer calls
     * this once on mount and otherwise plays exactly as before: the first real
     * `mpv_load` simply finds a warm engine waiting.
     *
     * Safe to call repeatedly — `ensureBound` and `ensureMpv` are both idempotent.
     */
    @Command
    fun mpv_warmup(invoke: Invoke) {
        if (destroyed) {
            invoke.reject("mpv plugin destroyed")
            return
        }
        ensureBound()
        // The cold start touches GPU/option init on `:mpv`, which can take
        // longer than an ordinary command on a slow device — use the long
        // timeout so a legitimate warm-up is not cut off mid-init.
        sendCommand(MpvIpc.MSG_WARMUP, invoke) { }
    }

    /**
     * Tear the native engine down because the player route is being left.
     *
     * This is the ROUTE-EXIT release (unmount / pagehide), deliberately separate
     * from `mpv_pause`: switching between a local file and a torrent must keep
     * the warm `:mpv` process alive (a release here would re-pay the cold start
     * on the very next load), while leaving `/player/` entirely should cost
     * zero battery and memory.
     *
     * Order: detach the surface (fire-and-forget) → unbind FIRST so any
     * `surfaceDestroyed` the `GONE` below triggers sees a null messenger and
     * returns without the 250 ms detach-ack wait → hide the surface.
     * `MpvService.onDestroy` does the rest of the teardown on its mpv thread.
     */
    @Command
    fun mpv_release(invoke: Invoke) {
        if (destroyed) {
            invoke.resolve(JSObject())
            return
        }
        // Drop every cached property so a get_time/get_duration answered after
        // the release reports "no media", never the previous file's clock.
        cachedTime = null
        cachedDuration = null
        cachedVideoWidth = 0
        cachedVideoHeight = 0
        cachedPaused = null
        // Fail everything in flight: the engine is going away, so a reply can
        // never come. Callers see a clean error instead of timing out.
        for ((_, parked) in pending) {
            runCatching { parked.reject("mpv engine released") }
        }
        pending.clear()
        for ((_, timeout) in pendingTimeouts) {
            ipcHandler?.removeCallbacks(timeout)
        }
        pendingTimeouts.clear()
        cancelPendingLoad("mpv engine released")
        rejectPendingOutbound("mpv engine released")
        // The staged subtitle belongs to the playback that is going away.
        clearSubtitleFile()
        // Cancel the queued outbound timers BEFORE clearing: without this, the
        // Runnable handles are dropped but never removed from [ipcHandler],
        // leaking timers that still fire and re-reject Invokes the release
        // already resolved. `cancelOutboundTimeout` calls `removeCallbacks` and
        // then clears the map entry, so the second pass below is a no-op.
        for (reqId in pendingOutboundTimeouts.keys.toList()) {
            cancelOutboundTimeout(reqId)
        }
        pendingOutboundTimeouts.clear()
        // Ask `:mpv` to release the current surface BEFORE unbinding, so its
        // teardown drops the VO (`vo = null` / `detachSurface()`) cleanly. This
        // is fire-and-forget — `replyTo` is null so `MpvService` does not try to
        // send an ack we will never wait for, and the release itself does not
        // block on it.
        if (serviceMessenger != null && currentSurface != null) {
            sendToService(MpvIpc.msg(MpvIpc.MSG_DETACH_SURFACE, 0L))
        }
        // One main-thread pass: unbind first (so `serviceMessenger = null` makes
        // the subsequent `surfaceDestroyed` from the `GONE` below return
        // immediately rather than waiting on a 250 ms detach-ack), then reset
        // state and hide the surface. `MpvService.onDestroy` does its own
        // teardown on the mpv thread; no `killProcess` is needed there.
        activity.runOnUiThread {
            try {
                if (bound) context.unbindService(connection)
            } catch (error: Throwable) {
                Log.w(TAG, "unbind during release failed", error)
            }
            bound = false
            serviceMessenger = null
            synchronized(this) { bounds = intArrayOf(0, 0, 0, 0) }
            surfaceView?.visibility = View.GONE
        }
        invoke.resolve(JSObject())
    }

    @Command
    fun mpv_load(invoke: Invoke) {
        if (destroyed) {
            invoke.reject("mpv plugin destroyed")
            return
        }
        val url = invoke.getArgs().optString("url", "")
        if (url.isBlank()) {
            invoke.reject("empty url")
            return
        }
        ensureSurfaceView()
        // Drop the previous file's cached state BEFORE queuing the load, so a
        // get_time/get_duration answered from the cache can never report the
        // old file's position while the new one is still opening.
        cachedTime = null
        cachedDuration = null
        cachedVideoWidth = 0
        cachedVideoHeight = 0
        // The load MUST be parked BEFORE `ensureBound()`: bringing the binding
        // up can synchronously run `onServiceConnected` -> `flushPendingOutbound`
        // on the binder thread, so parking first is what guarantees the load is
        // already held back and can only be released from `surfaceCreated`,
        // after its Surface is bound inside `:mpv`.
        if (currentSurface == null) {
            showSurfaceAndArm()
            Log.i(TAG, "mpv_load: surface armed, waiting for it before loading ${describeUrl(url)}")
            parkPendingLoad(url, invoke)
            // Thread race: a Surface may have arrived between the
            // `currentSurface == null` check above and the park, with its
            // `surfaceCreated` -> `flushPendingLoad` already having run (and
            // found nothing parked). Re-check here so that load is handed over
            // now instead of sitting parked until its timeout.
            if (currentSurface != null) {
                flushPendingLoad()
            }
            ensureBound()
            return
        }
        ensureBound()
        Log.i(TAG, "mpv_load: ${describeUrl(url)}")
        sendCommand(MpvIpc.MSG_LOAD, invoke) { bundle ->
            bundle.putString(MpvIpc.KEY_URL, url)
        }
    }

    /**
     * Hold a `mpv_load` until a Surface is bound. Armed with the same long
     * budget a direct load would get, so a Surface that never arrives still
     * fails the web layer's `await` instead of wedging it.
     */
    private fun parkPendingLoad(url: String, invoke: Invoke) {
        // The parked timeout is posted onto [ipcHandler]; if the reply thread
        // were not up yet the `postDelayed` would silently no-op and a Surface
        // that never arrives would wedge the web layer's `await` forever. Arm
        // the thread first so the timeout below is guaranteed to fire.
        ensureIpcThread()
        // A previous parked load (web layer retried before the first Surface
        // came up) must not linger: reject it so its `await` settles and its
        // timeout handle is disarmed.
        // Reject outside the lock: `takePendingLoadLocked` only clears the
        // parked state here and hands back the parked invoke, so the reject
        // below cannot re-enter plugin code while [pendingLoadLock] is held
        // (same discipline as the timeout path).
        val superseded = synchronized(pendingLoadLock) {
            val stale = takePendingLoadLocked()
            pendingLoadUrl = url
            pendingLoadInvoke = invoke
            stale
        }
        superseded?.let { runCatching { it.second.reject("superseded by a newer mpv_load") } }
        synchronized(pendingLoadLock) {
            val timeout = object : Runnable {
                override fun run() {
                    // Identity check first: if a newer load re-parked and
                    // replaced [pendingLoadTimeout], this stale timer must
                    // not fire. Snapshot under the lock, then reject OUTSIDE
                    // it: `reject` resolves the web layer's promise and can
                    // re-enter plugin code, which must never happen while
                    // [pendingLoadLock] is held.
                    val expired = synchronized(pendingLoadLock) {
                        if (pendingLoadTimeout !== this) return@synchronized null
                        pendingLoadTimeout = null
                        val parkedInvoke = pendingLoadInvoke
                        pendingLoadUrl = null
                        pendingLoadInvoke = null
                        parkedInvoke
                    }
                    expired?.let { runCatching { it.reject("mpv load timeout (no surface)") } }
                }
            }
            pendingLoadTimeout = timeout
            ipcHandler?.postDelayed(timeout, LONG_COMMAND_TIMEOUT_MS)
        }
    }

    /**
     * Release a parked load, if any. Called from [surfaceCreated] (the Surface
     * is bound inside `:mpv` at this point) and from [onServiceConnected] when
     * a reconnect re-attaches an existing Surface. Runs on the UI thread.
     */
    private fun flushPendingLoad() {
        val url: String
        val invoke: Invoke
        synchronized(pendingLoadLock) {
            url = pendingLoadUrl ?: return
            invoke = pendingLoadInvoke ?: return
            pendingLoadTimeout?.let { ipcHandler?.removeCallbacks(it) }
            pendingLoadTimeout = null
            pendingLoadUrl = null
            pendingLoadInvoke = null
        }
        Log.i(TAG, "mpv_load: surface ready, loading ${describeUrl(url)}")
        sendCommand(MpvIpc.MSG_LOAD, invoke) { bundle ->
            bundle.putString(MpvIpc.KEY_URL, url)
        }
    }

    /** Fail a parked load outright (release / destroy / superseded). */
    private fun cancelPendingLoad(reason: String) {
        val parked = synchronized(pendingLoadLock) { takePendingLoadLocked() }
        parked?.let { runCatching { it.second.reject(reason) } }
    }

    /** Caller must hold [pendingLoadLock]. Clears the parked load and returns it for a reject outside the lock. */
    private fun takePendingLoadLocked(): Pair<String, Invoke>? {
        pendingLoadTimeout?.let { ipcHandler?.removeCallbacks(it) }
        pendingLoadTimeout = null
        val url = pendingLoadUrl
        val invoke = pendingLoadInvoke
        pendingLoadUrl = null
        pendingLoadInvoke = null
        return if (url != null && invoke != null) url to invoke else null
    }

    /**
     * Make the [SurfaceView] visible so its holder produces a Surface. Without
     * bounds yet it falls back to MATCH_PARENT so a first load has a full-size
     * surface to draw into; the page's first `mpv_set_bounds` reshapes it.
     */
    private fun showSurfaceAndArm() {
        activity.runOnUiThread {
            val view = surfaceView ?: return@runOnUiThread
            val (x, y, w, h) = currentBounds()
            if (w > 0 && h > 0) {
                val params = view.layoutParams
                if (params is ViewGroup.MarginLayoutParams) {
                    params.setMargins(x, y, 0, 0)
                }
                params.width = w
                params.height = h
                view.layoutParams = params
            } else {
                view.layoutParams = android.widget.FrameLayout.LayoutParams(
                    android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
                    android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
                )
            }
            view.visibility = View.VISIBLE
        }
    }

    @Command
    fun mpv_play(invoke: Invoke) {
        sendCommand(MpvIpc.MSG_PLAY, invoke) { }
    }

    @Command
    fun mpv_pause(invoke: Invoke) {
        // If the engine is gone (never bound, or already released on route
        // exit) there is nothing to pause — resolve instead of re-binding.
        // Binding here would start `:mpv` purely to tell it to pause, which
        // re-pays the cold start the route-exit release just avoided and is the
        // exact re-arm the web layer's exit path relies on never happening.
        if (serviceMessenger == null && !bound) {
            invoke.resolve(JSObject())
            return
        }
        sendCommand(MpvIpc.MSG_PAUSE, invoke) { }
    }

    @Command
    fun mpv_seek(invoke: Invoke) {
        val seconds = invoke.getArgs().optDouble("seconds", Double.NaN)
        if (!seconds.isFinite()) {
            invoke.reject("seek target must be a finite number")
            return
        }
        sendCommand(MpvIpc.MSG_SEEK, invoke) { bundle ->
            bundle.putDouble(MpvIpc.KEY_SECONDS, seconds)
        }
    }

    /** Answer straight from the push-cache — no IPC, no poll. */
    @Command
    fun mpv_get_time(invoke: Invoke) {
        invoke.resolve(numberResult(cachedTime))
    }

    /** Answer straight from the push-cache — no IPC, no poll. */
    @Command
    fun mpv_get_duration(invoke: Invoke) {
        invoke.resolve(numberResult(cachedDuration))
    }

    /**
     * The real video size the engine reported (`dwidth` / `dheight`), answered
     * straight from the push-cache — no IPC into `:mpv`, no poll.
     *
     * The web layer polls this while the cached size is still zero so it can
     * build the wallpaper hole from the true aspect ratio even when the
     * `mpv-video-size` event never lands (the event is a one-shot `trigger`, so
     * a listener that mounts a tick late would otherwise miss it). Zero means
     * "the engine has not opened the video yet" and is what the caller treats
     * as "keep waiting", not an error.
     */
    @Command
    fun mpv_get_video_size(invoke: Invoke) {
        val (width, height) = synchronized(this) { Pair(cachedVideoWidth, cachedVideoHeight) }
        val payload = JSObject()
        payload.put("width", width)
        payload.put("height", height)
        invoke.resolve(payload)
    }

    @Command
    fun mpv_set_bounds(invoke: Invoke) {
        if (destroyed) {
            invoke.reject("mpv plugin destroyed")
            return
        }
        val args = invoke.getArgs()
        val x = args.optInt("x", 0)
        val y = args.optInt("y", 0)
        val w = args.optInt("width", 0)
        val h = args.optInt("height", 0)
        if (w < 0 || h < 0) {
            invoke.reject("surface bounds must not be negative")
            return
        }
        synchronized(this) { bounds = intArrayOf(x, y, w, h) }
        if (!ensureSurfaceView()) {
            invoke.reject("content view unavailable")
            return
        }
        Log.i(TAG, "mpv_set_bounds: ${w}x${h} @($x,$y)")
        // Resolve only once the moved surface has been through a real layout
        // traversal, so the web layer's next paint sees the moved surface.
        applyBoundsOnUi { invoke.resolve(JSObject()) }
    }

    @Command
    fun mpv_set_tracks(invoke: Invoke) {
        val args = invoke.getArgs()
        val aid = args.optString("aid", "").trim()
        val sid = args.optString("sid", "").trim()
        sendCommand(MpvIpc.MSG_SET_TRACKS, invoke) { bundle ->
            if (aid.isNotEmpty()) bundle.putString(MpvIpc.KEY_AID, aid)
            if (sid.isNotEmpty()) bundle.putString(MpvIpc.KEY_SID, sid)
        }
    }

    /**
     * Hand the active subtitle to the engine so mpv renders it itself.
     *
     * Layer contract on Android: the player UI (SVG buttons) is the top layer,
     * the mpv SurfaceView owns the picture *and* its text in the middle, and the
     * black backdrop plate is the bottom. A single WebView cannot place a DOM
     * element between those two surfaces (its content is drawn as one block
     * above or below the whole SurfaceView), so subtitle text must be produced
     * by the engine rather than painted over the picture by the page.
     *
     * `content` is the subtitle file's text (SRT / ASS / WebVTT) exactly as the
     * web layer parsed it; an EMPTY `content` means "remove the subtitles".
     * The file name carries the format because mpv (and libass behind it) picks
     * its parser from the extension.
     */
    @Command
    fun mpv_sub_add(invoke: Invoke) {
        if (destroyed) {
            invoke.reject("mpv plugin destroyed")
            return
        }
        val args = invoke.getArgs()
        val content = args.optString("content", "")
        val format = args.optString("format", "srt").trim().lowercase()
        if (format != "srt" && format != "ass" && format != "vtt") {
            invoke.reject("subtitle format must be `srt`, `ass` or `vtt`")
            return
        }
        if (content.length > MAX_SUBTITLE_CHARS) {
            invoke.reject("subtitle is too large to hand to mpv")
            return
        }
        val path = if (content.isBlank()) {
            clearSubtitleFile()
            ""
        } else {
            val file = writeSubtitleFile(content, format)
            if (file == null) {
                invoke.reject("could not stage the subtitle file")
                return
            }
            file.absolutePath
        }
        Log.i(TAG, "mpv_sub_add: ${if (path.isEmpty()) "clear" else "${content.length} chars"}")
        sendCommand(MpvIpc.MSG_SUB_ADD, invoke) { bundle ->
            bundle.putString(MpvIpc.KEY_SUB_PATH, path)
        }
    }

    /**
     * Write [content] to the single staged subtitle slot and return the file.
     *
     * One fixed base name per format: a new subtitle always replaces the old
     * one, so repeated loads cannot leave orphaned files behind, and a stale
     * file of a DIFFERENT format is removed (mpv would otherwise be handed two
     * paths for the same playback).
     */
    private fun writeSubtitleFile(content: String, format: String): File? {
        val dir = context.cacheDir ?: return null
        val file = File(dir, "$SUBTITLE_FILE_BASE.$format")
        return try {
            for (other in SUBTITLE_FORMATS) {
                if (other == format) continue
                File(dir, "$SUBTITLE_FILE_BASE.$other").delete()
            }
            file.writeText(content, Charsets.UTF_8)
            nativeSubtitleFile = file
            file
        } catch (error: Throwable) {
            Log.e(TAG, "subtitle file write failed", error)
            null
        }
    }

    /**
     * Delete every staged subtitle file (the current slot plus any file of
     * another format a previous load left behind). Called when the web layer
     * cancels the subtitles, and on release / destroy so text never outlives
     * the playback that produced it.
     */
    private fun clearSubtitleFile() {
        nativeSubtitleFile?.delete()
        nativeSubtitleFile = null
        val dir = context.cacheDir ?: return
        for (format in SUBTITLE_FORMATS) File(dir, "$SUBTITLE_FILE_BASE.$format").delete()
    }

    @Command
    fun mpv_set_sub_delay(invoke: Invoke) {
        val seconds = invoke.getArgs().optDouble("seconds", Double.NaN)
        if (!seconds.isFinite()) {
            invoke.reject("sub-delay must be a finite number")
            return
        }
        sendCommand(MpvIpc.MSG_SET_SUB_DELAY, invoke) { bundle ->
            bundle.putDouble(MpvIpc.KEY_SECONDS, seconds)
        }
    }

    /**
     * Capture the current frame as a JPEG data URL.
     *
     * `:mpv` writes the frame to a cache file with `screenshot-to-file` (its
     * `vo = gpu` path owns a real frame buffer, unlike the old
     * `mediacodec_embed` path that needed [android.view.PixelCopy]). The reply
     * carries the file path; this side reads it on the ipc thread, downscales
     * to the long-edge cap, encodes the same `data:image/jpeg;base64,...` the
     * desktop plugin produces, and deletes the temp file in a `finally`.
     *
     * `mode` is accepted for wire compatibility with the desktop command. On
     * Android both modes are now genuinely different: the engine draws the
     * active subtitle itself (see [mpv_sub_add]), so `subtitles` captures the
     * text along with the frame, exactly as mpv defines it.
     */
    @Command
    fun mpv_screenshot(invoke: Invoke) {
        val mode = invoke.getArgs().optString("mode", "video")
        if (mode != "video" && mode != "subtitles") {
            invoke.reject("screenshot mode must be `video` or `subtitles`")
            return
        }
        sendCommand(MpvIpc.MSG_SCREENSHOT, invoke) { bundle ->
            bundle.putString(MpvIpc.KEY_MODE, mode)
        }
    }

    /** Read `:mpv`'s screenshot file, downscale + encode, delete the temp. */
    private fun encodeScreenshot(invoke: Invoke, path: String) {
        val file = java.io.File(path)
        var raw: Bitmap? = null
        var scaled: Bitmap? = null
        try {
            // The path comes across the binder from the `:mpv` process, so treat
            // it as untrusted: only a file directly inside OUR cache dir is
            // acceptable. This rejects anything from another process, another
            // user's cache or a path that traverses out via `..`.
            val expectedParent = context.cacheDir.canonicalFile
            val actualParent = file.parentFile?.canonicalFile
            if (actualParent != expectedParent) {
                invoke.reject("screenshot path is outside the app cache dir")
                return
            }
            if (!file.exists() || file.length() == 0L) {
                invoke.reject("screenshot file missing from mpv process")
                return
            }
            val decoded = BitmapFactory.decodeFile(path)
            if (decoded == null) {
                invoke.reject("screenshot file could not be decoded")
                return
            }
            raw = decoded
            val scale = Math.min(
                1.0,
                MAX_SCREENSHOT_EDGE.toDouble() / Math.max(raw.width, raw.height).toDouble(),
            )
            if (scale < 1.0) {
                val resized = Bitmap.createScaledBitmap(
                    raw,
                    Math.max(1, Math.round(raw.width * scale).toInt()),
                    Math.max(1, Math.round(raw.height * scale).toInt()),
                    true,
                )
                scaled = resized
            }
            val output = ByteArrayOutputStream()
            (scaled ?: raw).compress(Bitmap.CompressFormat.JPEG, SCREENSHOT_QUALITY, output)
            val encoded = android.util.Base64.encodeToString(
                output.toByteArray(),
                android.util.Base64.NO_WRAP,
            )
            val result = JSObject()
            result.put("result", "data:image/jpeg;base64,$encoded")
            invoke.resolve(result)
        } catch (error: Throwable) {
            Log.e(TAG, "screenshot encode failed", error)
            invoke.reject(error.message ?: "screenshot failed")
        } finally {
            // Both bitmaps are native-backed; recycle them on every path so a
            // throw between allocate and encode cannot leak them.
            scaled?.recycle()
            if (scaled !== raw) raw?.recycle()
            file.delete()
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
        // Backgrounding detaches the Surface; hold the engine so it does not
        // keep decoding (and sounding) behind whatever comes next.
        if (cachedPaused == false) {
            val reqId = nextReqId.getAndIncrement()
            sendToService(MpvIpc.msg(MpvIpc.MSG_PAUSE, reqId))
        }
    }

    override fun onDestroy(activity: AppCompatActivity) {
        // Mark destroyed first so any `mpv_*` command arriving after teardown
        // begins is rejected up front instead of re-arming timers or re-binding
        // the service we are about to drop.
        destroyed = true
        // Drop the binding first: `MpvService.onDestroy` does its own teardown
        // on the mpv thread and ends the `:mpv` process, so no shutdown message
        // is needed (and sending one would race the rebind `BIND_AUTO_CREATE`
        // would otherwise trigger). Everything still in flight fails here.
        try {
            if (bound) context.unbindService(connection)
        } catch (_: Throwable) {
        }
        bound = false
        serviceMessenger = null
        for ((_, invoke) in pending) {
            runCatching { invoke.reject("mpv engine destroyed") }
        }
        pending.clear()
        pendingTimeouts.clear()
        cancelPendingLoad("mpv engine destroyed")
        rejectPendingOutbound("mpv engine destroyed")
        clearSubtitleFile()
        // Cancel the queued outbound timers BEFORE clearing (and before the
        // ipc thread is torn down below): dropping the Runnable handles without
        // `removeCallbacks` would leave timers pending on a thread that is about
        // to quit, and on a re-bind they could fire against the wrong state.
        for (reqId in pendingOutboundTimeouts.keys.toList()) {
            cancelOutboundTimeout(reqId)
        }
        pendingOutboundTimeouts.clear()
        ipcThread?.quitSafely()
        ipcThread = null
        ipcHandler = null
        replyMessenger = null
        super.onDestroy(activity)
    }

    companion object {
        private const val TAG = "EnteiMpv"

        /** How long `surfaceDestroyed` waits for `:mpv`'s detach ack. */
        private const val DETACH_ACK_WAIT_MS = 250L

        /** Hard timeout for an ordinary command reply. */
        private const val COMMAND_TIMEOUT_MS = 5_000L

        /** Hard timeout for load / screenshot, which decode or encode a frame. */
        private const val LONG_COMMAND_TIMEOUT_MS = 15_000L

        /** Long-edge cap for a mining screenshot, matching the web layer. */
        private const val MAX_SCREENSHOT_EDGE = 1920

        /** JPEG quality for a mining screenshot. */
        private const val SCREENSHOT_QUALITY = 90

        /**
         * Base name of the staged subtitle file. Fixed (not per-load) so a new
         * subtitle always overwrites the previous one.
         */
        private const val SUBTITLE_FILE_BASE = "entei-native-sub"

        /** Every extension the staged subtitle slot can take. */
        private val SUBTITLE_FORMATS = listOf("srt", "ass", "vtt")

        /**
         * Upper bound on a subtitle handed to `:mpv` (~8 MiB of UTF-16 text).
         * Real subtitle files are two orders of magnitude smaller; anything
         * past this is not a subtitle and must not be written to the cache.
         */
        private const val MAX_SUBTITLE_CHARS = 4 * 1024 * 1024

        /** Mask a media URL for diagnostics so no token/host reaches logcat. */
        private fun describeUrl(url: String): String {
            val scheme = url.substringBefore(":", "").ifBlank { "?" }
            return "$scheme:…(len=${url.length})"
        }
    }
}
