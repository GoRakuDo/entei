package org.gorakudo.entei.mpv

import android.os.Build
import android.os.Bundle
import android.os.Message
import android.os.Messenger
import android.view.Surface

/**
 * Wire protocol shared by the two processes that make up native playback:
 *
 *  - the MAIN process, where [MpvPlugin] owns the [SurfaceView] and the WebView
 *    (and must never touch `MPVLib`, see its class doc);
 *  - the `:mpv` process, where [MpvService] is the sole owner of the libmpv
 *    instance.
 *
 * The two talk over a [Messenger] pair. Every message's `what` is one of the
 * `MSG_*` constants below; every value rides in the message's `Bundle` under
 * the `KEY_*` names. Keeping the numbers and keys in one object is what lets
 * two processes agree on the wire format without a shared binary.
 */
object MpvIpc {
    // -- main process -> :mpv process commands --------------------------------

    /** Register `msg.replyTo` as the channel for state events. No bundle. */
    const val MSG_REGISTER_CLIENT = 1

    /** Attach a freshly created [Surface]. Bundle: [KEY_SURFACE]/[KEY_WIDTH]/[KEY_HEIGHT]. */
    const val MSG_ATTACH_SURFACE = 2

    /** The attached Surface changed size. Bundle: [KEY_WIDTH]/[KEY_HEIGHT]. */
    const val MSG_SURFACE_SIZE = 3

    /** Detach and release the current Surface. Bundle: [KEY_REQ_ID]. Reply: [MSG_DETACH_ACK]. */
    const val MSG_DETACH_SURFACE = 4

    /** Open `url`, replacing whatever is playing. Bundle: [KEY_URL]/[KEY_REQ_ID]. */
    const val MSG_LOAD = 5

    /** Resume playback. Bundle: [KEY_REQ_ID]. */
    const val MSG_PLAY = 6

    /** Hold playback. Bundle: [KEY_REQ_ID]. */
    const val MSG_PAUSE = 7

    /** Seek to an absolute position in seconds. Bundle: [KEY_REQ_ID]/[KEY_SECONDS]. */
    const val MSG_SEEK = 8

    /** Select audio/subtitle tracks. Bundle: [KEY_REQ_ID]/[KEY_AID]/[KEY_SID]. */
    const val MSG_SET_TRACKS = 9

    /** Set the subtitle delay in seconds. Bundle: [KEY_REQ_ID]/[KEY_SECONDS]. */
    const val MSG_SET_SUB_DELAY = 10

    /** Write the current frame to a cache file. Bundle: [KEY_REQ_ID]/[KEY_MODE]. */
    const val MSG_SCREENSHOT = 11

    /**
     * Pre-warm the engine ahead of the first [MSG_LOAD]: create + init libmpv
     * now so pressing Play does not pay the cold-start cost later. No bundle
     * beyond [KEY_REQ_ID]. The engine is created with `vo = null` /
     * `force-window = no` exactly as in [MSG_LOAD], so no video output is
     * opened until a Surface arrives in [MSG_ATTACH_SURFACE].
     */
    const val MSG_WARMUP = 12

    /**
     * Hand the active subtitle to the engine so mpv draws it itself.
     * Bundle: [KEY_REQ_ID]/[KEY_SUB_PATH]. An EMPTY path clears: the external
     * track is removed and `sub-visibility` goes back to `no`.
     *
     * Android cannot stack the HTML subtitle DOM between the video surface and
     * the player UI (one WebView = one surface, so a DOM element is either
     * above or below the picture, never below it while the controls stay
     * above), so the picture and its text share mpv's own surface instead.
     */
    const val MSG_SUB_ADD = 13

    // Shutdown is intentionally NOT a message: tearing the engine down goes
    // through `unbindService` -> `MpvService.onDestroy`, so libmpv is destroyed
    // on the service's single mpv thread and the `:mpv` process exits without a
    // self-kill racing `BIND_AUTO_CREATE` into a fresh service.

    // -- :mpv process -> main process events ----------------------------------

    /**
     * An observed property changed. Bundle: [KEY_NAME] plus the value under
     * [KEY_VALUE_DOUBLE], [KEY_VALUE_LONG] or [KEY_VALUE_FLAG] depending on the
     * property's format.
     */
    const val MSG_PROP_UPDATE = 100

    /** A command finished. Bundle: [KEY_REQ_ID]/[KEY_OK]/[KEY_ERROR]/[KEY_PATH]. */
    const val MSG_CMD_RESULT = 101

    /** The Surface handed over with [MSG_ATTACH_SURFACE] has been detached. Bundle: [KEY_REQ_ID]. */
    const val MSG_DETACH_ACK = 102

    // -- bundle keys ----------------------------------------------------------

    const val KEY_SURFACE = "surface"
    const val KEY_WIDTH = "width"
    const val KEY_HEIGHT = "height"
    const val KEY_URL = "url"
    const val KEY_REQ_ID = "reqId"
    const val KEY_SECONDS = "seconds"
    const val KEY_AID = "aid"
    const val KEY_SID = "sid"
    const val KEY_MODE = "mode"
    const val KEY_NAME = "name"
    const val KEY_VALUE_DOUBLE = "valueDouble"
    const val KEY_VALUE_LONG = "valueLong"
    const val KEY_VALUE_FLAG = "valueFlag"
    const val KEY_OK = "ok"
    const val KEY_ERROR = "error"
    const val KEY_PATH = "path"
    const val KEY_SUB_PATH = "subPath"

    /** Convenience builders so both sides construct bundles identically. */
    fun msg(what: Int, reqId: Long = 0L): Message =
        Message.obtain(null, what).apply {
            data = Bundle()
            if (reqId != 0L) data.putLong(KEY_REQ_ID, reqId)
        }

    fun resultMessage(reqId: Long, ok: Boolean, error: String? = null, path: String? = null): Message =
        Message.obtain(null, MSG_CMD_RESULT).apply {
            data = Bundle().apply {
                putLong(KEY_REQ_ID, reqId)
                putBoolean(KEY_OK, ok)
                if (!error.isNullOrBlank()) putString(KEY_ERROR, error)
                if (!path.isNullOrBlank()) putString(KEY_PATH, path)
            }
        }

    /**
     * Read a [Surface] out of a [Bundle] across the API 33 `getParcelable`
     * deprecation split: the typed overload exists from 33, the untyped one is
     * what earlier releases have.
     */
    fun readSurface(bundle: Bundle): Surface? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            bundle.getParcelable(KEY_SURFACE, Surface::class.java)
        } else {
            @Suppress("DEPRECATION")
            bundle.getParcelable(KEY_SURFACE)
        }
}
