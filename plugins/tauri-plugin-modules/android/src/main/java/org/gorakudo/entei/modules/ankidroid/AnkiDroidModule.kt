package org.gorakudo.entei.modules.ankidroid

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.SystemClock
import android.view.View
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.ichi2.anki.FlashCardsContract
import com.ichi2.anki.api.AddContentApi
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

/**
 * The Android half of Entei's Anki integration, reached through
 * `plugin:modules|modules_ankidroid_request`.
 *
 * The web layer keeps speaking the AnkiConnect wire protocol
 * (`{ action, version, params, key }` in, `{ result, error }` out); only the
 * transport changes. This module answers that protocol straight out of
 * AnkiDroid's own ContentProvider, in-process — no HTTP server on the phone and
 * no second APK.
 *
 * This class is the wire boundary and nothing else: it decodes the request,
 * routes the action to [DeckApi] / [ModelApi] / [NoteApi] / [CardApi] /
 * [MediaApi], and re-encodes the answer into the envelope. The action table
 * follows §5 of ANKIDROID_MODULE_ARCHITECTURE.md.
 *
 * Failures are answered *inside* the envelope (`{ result: null, error: "..." }`)
 * instead of `invoke.reject`: a rejected Tauri invoke surfaces as a command
 * error, while an envelope keeps the shape the TypeScript Anki clients already
 * branch on (`AnkiExportError` with a real message).
 *
 * Both commands run their provider work on [work], never on the thread Tauri
 * called them on: `runCommand` arrives on the Android UI thread
 * (`run_on_android_context`), and a hundred-note `cardsInfo`, a base64 media
 * decode or a media file write would hold that thread long enough to ANR the
 * app. The answer is sent from the worker: an invoke response travels through
 * JNI into a channel the Rust command awaits, so it has no UI thread of its own.
 */
@TauriPlugin
class AnkiDroidModule(private val activity: Activity) : Plugin(activity) {

    private val context: Context
        get() = activity.applicationContext

    /**
     * The single background thread every command runs on.
     *
     * One thread, not a pool: the API objects are thin ContentResolver wrappers
     * created per request, and serialising requests keeps AnkiDroid's provider
     * from seeing two writers at once. It is a daemon thread so a stuck provider
     * call can never keep the process alive.
     */
    private var work: ExecutorService = newWorker()

    /** Guards [pendingOAuthCallback]. */
    private val oauthCallbackLock = Any()

    /** OAuth callback URL captured before the web listener could receive it. */
    private data class PendingOAuthCallback(val url: String, val capturedAtMs: Long)

    /**
     * OAuth callback URL captured before the web listener could receive it.
     *
     * On a cold start (the OS killed Entei while the browser was approving) the
     * App Link only reaches `onCreate`; `onNewIntent` is never called and
     * `trigger` would drop the event because no listener exists yet. The URL is
     * buffered here instead and flushed as soon as the listener registers; an
     * entry older than [OAUTH_PENDING_TTL_MS] is discarded instead of being
     * delivered hours later.
     */
    private var pendingOAuthCallback: PendingOAuthCallback? = null

    private fun newWorker(): ExecutorService =
        Executors.newSingleThreadExecutor { task ->
            Thread(task, WORKER_NAME).apply { isDaemon = true }
        }

    /**
     * Run one AnkiConnect-compatible action.
     *
     * Args: `action: String`, `version: Int?`, `params: JSONObject?`, `key: String?`
     * (the API key is unused on Android — AnkiDroid authorises through the
     * manifest permission, never a bearer token).
     */
    @Command
    fun ankidroid_request(invoke: Invoke) {
        // Decoding the args is a cheap JSON parse; everything after it is provider
        // work, so the request object crosses over to the worker instead.
        val args = invoke.getArgs()
        val action = args.optString("action", "")
        val params = args.getJSObject("params") ?: JSObject()

        val answered = submit {
            invoke.resolve(
                try {
                    successEnvelope(dispatch(action, params))
                } catch (error: Throwable) {
                    // A ContentProvider failure must not tear the plugin down; the
                    // caller reports it as an Anki export error either way.
                    errorEnvelope(error.message ?: error.toString())
                }
            )
        }
        if (!answered) invoke.resolve(errorEnvelope(SHUTTING_DOWN_MESSAGE))
    }

    /**
     * Hand [task] to the background thread.
     *
     * A worker that was shut down by [onDestroy] is replaced first: Tauri can
     * hand the same plugin instance to a recreated activity, and a permanently
     * dead worker would answer every later request with a shutdown error.
     *
     * @return false only when the worker refused the task, so the caller answers
     *   the invoke itself rather than leaving the webview's promise pending
     *   forever.
     */
    private fun submit(task: () -> Unit): Boolean {
        val worker = synchronized(this) {
            if (work.isShutdown) work = newWorker()
            work
        }
        return try {
            worker.execute(task)
            true
        } catch (error: RejectedExecutionException) {
            false
        }
    }

    /**
     * Disable Android 12+ Stretch Overscroll to prevent the fixed bottom dock
     * from being pulled out of position when the user drags the screen edge.
     */
    override fun load(webView: WebView) {
        super.load(webView)
        webView.overScrollMode = View.OVER_SCROLL_NEVER
        // Cold start: the App Link that launched Entei arrives only on the
        // activity's launch intent, never through onNewIntent. Read and mark
        // the launch intent on the UI thread so it cannot race the activity.
        activity.runOnUiThread {
            takeOAuthCallbackUrl(activity.intent)?.let { url ->
                synchronized(oauthCallbackLock) {
                    pendingOAuthCallback = PendingOAuthCallback(
                        url,
                        SystemClock.elapsedRealtime(),
                    )
                }
            }
        }
    }

    /**
     * Stop accepting work when Tauri tears the plugin down.
     *
     * `shutdown` (not `shutdownNow`) lets a request that is already inside the
     * provider finish, so an in-flight note or media write is never cut in half.
     */
    override fun onDestroy(activity: AppCompatActivity) {
        // Release the loopback media server's port and socket before the worker
        // shuts down: a live server would hold the fd (and a stale token) open
        // after the webview that requested it is gone.
        ContentUriHttpServer.stop()
        work.shutdown()
        super.onDestroy(activity)
    }

    /**
     * Forward a Discord OAuth callback that reopened Entei to the Rust sign-in.
     *
     * The redirect URI registered on the Discord application is the https App
     * Link `https://entei.gorakudo.org/oauth/callback`; when App Links
     * verification is unavailable the static redirect page falls back to
     * `entei://oauth/callback`. Both arrive here via `TauriActivity` →
     * `PluginManager.onNewIntent` (singleTask activity, so the running instance
     * gets `onNewIntent` instead of a second activity). Only those two Entei
     * redirect shapes are forwarded — the raw intent URL is otherwise ignored.
     *
     * The URL (which carries the short-lived `code`) is handed to the web layer
     * as the `discord-oauth-callback` plugin event; the onboarding listener
     * immediately passes it to the Rust `discord_oauth_callback` command, where
     * the awaiting sign-in verifies `state` and completes the token exchange.
     */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val url = takeOAuthCallbackUrl(intent) ?: return
        synchronized(oauthCallbackLock) {
            pendingOAuthCallback = PendingOAuthCallback(url, SystemClock.elapsedRealtime())
        }
        flushPendingOAuthCallback()
    }

    /**
     * Deliver a buffered OAuth callback as soon as the web layer attaches the
     * `discord-oauth-callback` listener. `trigger` silently drops events when no
     * listener is registered, so a cold-start callback captured in [load] waits
     * here instead of disappearing.
     */
    @Command
    override fun registerListener(invoke: Invoke) {
        super.registerListener(invoke)
        activity.runOnUiThread { flushPendingOAuthCallback() }
    }

    /**
     * Read the OAuth callback URL out of [intent] and mark it consumed, so the
     * same Intent (restored after a rotation or activity recreation) is never
     * delivered twice.
     */
    private fun takeOAuthCallbackUrl(intent: Intent?): String? {
        val data = intent?.data ?: return null
        if (!isOAuthCallbackUri(data)) return null
        if (intent.getBooleanExtra(OAUTH_CALLBACK_CONSUMED_EXTRA, false)) return null
        intent.putExtra(OAUTH_CALLBACK_CONSUMED_EXTRA, true)
        return data.toString()
    }

    /**
     * Send the buffered callback URL once the web layer has a listener.
     *
     * Listener check, TTL check and buffer take happen in one locked section:
     * an unregistered listener leaves the buffer intact, and a stale entry
     * (older than [OAUTH_PENDING_TTL_MS]) is discarded rather than delivered.
     */
    private fun flushPendingOAuthCallback() {
        val url = synchronized(oauthCallbackLock) {
            if (!hasListener(OAUTH_CALLBACK_EVENT)) return
            val pending = pendingOAuthCallback ?: return
            if (SystemClock.elapsedRealtime() - pending.capturedAtMs >= OAUTH_PENDING_TTL_MS) {
                pendingOAuthCallback = null
                return
            }
            pendingOAuthCallback = null
            pending.url
        }
        val payload = JSObject()
        payload.put("url", url)
        trigger(OAUTH_CALLBACK_EVENT, payload)
    }

    /** True only for Entei's https App Link or the `entei://oauth/callback` fallback. */
    private fun isOAuthCallbackUri(uri: Uri): Boolean {
        val scheme = uri.scheme?.lowercase() ?: return false
        val host = uri.host?.lowercase() ?: return false
        val path = uri.path ?: return false
        if (scheme == "https") {
            return host == OAUTH_CALLBACK_HOST && path == OAUTH_CALLBACK_PATH
        }
        if (scheme == "entei") {
            return host == OAUTH_FALLBACK_HOST && path == OAUTH_CALLBACK_PATH
        }
        return false
    }

    /**
     * Route one decoded action to its API object.
     *
     * The API objects are created per request (they are thin ContentResolver
     * wrappers) so that their per-request caches — the model list, the deck
     * list — can never leak a stale collection view into a later call.
     */
    private fun dispatch(action: String, params: JSObject): Any? {
        // EXISTENCE GATE — AnkiDroid must actually be installed AND new enough
        // before ANY action answers. `version` is the web layer's reachability
        // probe, so answering it unconditionally reported "connected" on a
        // phone with no AnkiDroid at all. Failing here turns the probe into a
        // real error envelope, which the frontend classifies as disconnected.
        requireAnkiDroid()

        val decks = DeckApi(context)
        val models = ModelApi(context)
        val notes = NoteApi(context, decks, models)
        val cards = CardApi(context, decks, models, notes)
        val media = MediaApi(context)

        return when (action) {
            // The version Entei speaks. AnkiConnect and this module both answer 6,
            // so the clients' `version >= 6` checks pass unchanged on Android.
            "version" -> API_VERSION

            "requestPermission" -> mapOf(
                "permission" to if (hasReadWritePermission()) "granted" else "denied",
                "requireApiKey" to false,
            )

            // AnkiDroid detection is a SHAPE check on this reply: the web layer
            // treats "object without an `actions` array" as AnkiDroid mode. The
            // `actions` key is therefore deliberately absent — never add it.
            "apiReflect" -> mapOf("scopes" to listOf("actions"))

            "deckNames" -> decks.deckNames().toList()
            "deckNamesAndIds" -> decks.deckNamesAndIds()
            "modelNames" -> models.modelNames().toList()
            "modelNamesAndIds" -> models.modelNamesAndIds()
            "modelFieldNames" -> models.modelFieldNames(params.optString("modelName", ""))

            "canAddNotes" -> notes.canAddNotes(notesArgument(params))
            "findNotes" -> notes.findNotes(params.optString("query", ""))
            "notesInfo" -> cards.notesInfo(longList(params, "notes"))
            "cardsInfo" -> cards.cardsInfo(longList(params, "cards"))
            "findCards" -> cards.findCards(params.optString("query", ""))
            "suspend" -> cards.suspend(longList(params, "cards"))

            "addNote" -> addNote(notes, params)
            "updateNoteFields" -> updateNoteFields(notes, params)
            "addTags" -> {
                notes.addTags(longList(params, "notes"), params.optString("tags", ""))
                null
            }

            "storeMediaFile" -> media.storeMediaFile(
                params.optString("filename", ""),
                params.optString("data", ""),
            )

            else -> throw Exception("Unsupported action on Android: $action")
        }
    }

    /**
     * Fail unless AnkiDroid is installed and speaks a provider spec this module
     * supports.
     *
     * The package probe runs FIRST: it is the only call that answers without
     * throwing when AnkiDroid is absent, and [AddContentApi]'s constructor is
     * not guaranteed to survive a missing provider. The message text is
     * load-bearing — `classifyAnkidroidError` in the web layer reads the same
     * "not installed" / "too old" wording to pick its error kind.
     */
    private fun requireAnkiDroid() {
        if (AddContentApi.getAnkiDroidPackageName(context) == null) {
            throw Exception(ANKIDROID_MISSING_MESSAGE)
        }
        if (AddContentApi(context).apiHostSpecVersion < REQUIRED_PROVIDER_SPEC_VERSION) {
            throw Exception(ANKIDROID_OUTDATED_MESSAGE)
        }
    }

    /** `addNote`: `{ note: { modelName, deckName, fields, tags } }` -> new note id. */
    private fun addNote(notes: NoteApi, params: JSObject): Long {
        val note = params.optJSONObject("note")
            ?: throw Exception("addNote requires a note object")
        val fields = stringMapOf(note.optJSONObject("fields"))
        if (fields.isEmpty()) throw Exception("addNote requires note.fields")
        return notes.addNote(
            modelName = note.optString("modelName", ""),
            deckName = note.optString("deckName", ""),
            fields = fields,
            tags = stringListOf(note.optJSONArray("tags")),
        )
    }

    /** `updateNoteFields`: `{ note: { id, fields } }` -> `{ noteId }`. */
    private fun updateNoteFields(notes: NoteApi, params: JSObject): Map<String, Long> {
        val note = params.optJSONObject("note")
            ?: throw Exception("updateNoteFields requires a note object")
        val noteId = note.optLong("id", 0L)
        if (noteId <= 0L) throw Exception("updateNoteFields requires note.id")
        val updated = notes.updateNoteFields(noteId, stringMapOf(note.optJSONObject("fields")))
        if (!updated) throw Exception("Failed to update note $noteId")
        return mapOf("noteId" to noteId)
    }

    /**
     * Probe AnkiDroid in one call and answer the same
     * `AnkiNativeConnectionStatus` shape the desktop loopback plugin returns, so
     * the web layer validates both with a single guard.
     *
     * Every key is always present (explicit `JSONObject.NULL` for the empty
     * ones): the TypeScript validator rejects a status whose keys are missing.
     */
    @Command
    fun ankidroid_check_connection(invoke: Invoke) {
        val answered = submit { invoke.resolve(connectionStatus()) }
        if (!answered) invoke.resolve(newStatus())
    }

    /**
     * Open a downloaded `.apkg` in AnkiDroid's import screen.
     *
     * Args: `path: String` (the absolute path `modules_download_apkg` answered).
     *
     * A package cannot travel through the ContentProvider — there is no import
     * route there — so it reaches AnkiDroid the way a tapped `.apkg` does: as a
     * `content://` URI on an `ACTION_VIEW` intent ([ApkgImport]). AnkiDroid
     * shows its own confirmation dialog, so the import stays the user's
     * decision; this command only hands the file over.
     *
     * Runs on the UI thread Tauri called it on (an `Intent` must start from
     * there) and is wrapped in the same envelope as every other command, so a
     * failure reaches the web layer's toast instead of a rejected invoke.
     */
    @Command
    fun open_apkg(invoke: Invoke) {
        try {
            val path = invoke.getArgs().optString("path", "")
            if (path.isEmpty()) throw Exception("an apkg path is required")
            ApkgImport(context).open(path)
            invoke.resolve(successEnvelope(true))
        } catch (error: Throwable) {
            invoke.resolve(errorEnvelope(error.message ?: error.toString()))
        }
    }

    /**
     * Store one secret in the Android Keystore-backed store ([SecureStore]).
     *
     * Args: `key: String`, `value: String`. The desktop counterpart is the
     * `keyring` crate (Windows Credential Manager); Rust reaches this through
     * `tauri_plugin_modules::ankidroid::secure_store_set`.
     */
    @Command
    fun secure_store_set(invoke: Invoke) {
        val answered = submit {
            invoke.resolve(
                try {
                    val args = invoke.getArgs()
                    val key = args.optString("key", "")
                    val value = args.optString("value", "")
                    if (key.isEmpty()) throw Exception("a secure store key is required")
                    SecureStore.put(context, key, value)
                    successEnvelope(true)
                } catch (error: Throwable) {
                    errorEnvelope(error.message ?: error.toString())
                }
            )
        }
        if (!answered) invoke.resolve(errorEnvelope(SHUTTING_DOWN_MESSAGE))
    }

    /**
     * Read one secret from the Android Keystore-backed store.
     *
     * Args: `key: String`. Answers the string, or `null` when nothing is stored
     * (or the entry can no longer be decrypted).
     */
    @Command
    fun secure_store_get(invoke: Invoke) {
        val answered = submit {
            invoke.resolve(
                try {
                    val key = invoke.getArgs().optString("key", "")
                    if (key.isEmpty()) throw Exception("a secure store key is required")
                    successEnvelope(SecureStore.get(context, key))
                } catch (error: Throwable) {
                    errorEnvelope(error.message ?: error.toString())
                }
            )
        }
        if (!answered) invoke.resolve(errorEnvelope(SHUTTING_DOWN_MESSAGE))
    }

    /**
     * Delete one secret from the Android Keystore-backed store.
     *
     * Args: `key: String`. Called on explicit identity lock so the next launch
     * asks for the password again.
     */
    @Command
    fun secure_store_delete(invoke: Invoke) {
        val answered = submit {
            invoke.resolve(
                try {
                    val key = invoke.getArgs().optString("key", "")
                    if (key.isEmpty()) throw Exception("a secure store key is required")
                    SecureStore.delete(context, key)
                    successEnvelope(true)
                } catch (error: Throwable) {
                    errorEnvelope(error.message ?: error.toString())
                }
            )
        }
        if (!answered) invoke.resolve(errorEnvelope(SHUTTING_DOWN_MESSAGE))
    }

    /**
     * Stage a picked `content://` file (dictionary ZIP / Dexie JSON) into the
     * app cache and answer the copy's absolute path.
     *
     * Args: `uri: String`. The Rust side cannot open a `content://` URI with
     * `std::fs`, so an Android import stages the bytes here first and then reads
     * the returned path. Runs on [work] (a large backup is a real copy) and
     * answers inside the same envelope as every other command.
     */
    @Command
    fun stage_content_uri(invoke: Invoke) {
        val answered = submit {
            invoke.resolve(
                try {
                    val uri = invoke.getArgs().optString("uri", "")
                    if (uri.isEmpty()) throw Exception("a content uri is required")
                    successEnvelope(SafBridge.copyContentUriToCache(context, uri))
                } catch (error: Throwable) {
                    errorEnvelope(error.message ?: error.toString())
                }
            )
        }
        if (!answered) invoke.resolve(errorEnvelope(SHUTTING_DOWN_MESSAGE))
    }

    /**
     * Copy a staged local file to a `content://` URI the user picked in a save
     * dialog (the Android dictionary export hand-off).
     *
     * Args: `sourcePath: String`, `targetUri: String`.
     */
    @Command
    fun copy_file_to_content_uri(invoke: Invoke) {
        val answered = submit {
            invoke.resolve(
                try {
                    val args = invoke.getArgs()
                    val sourcePath = args.optString("sourcePath", "")
                    val targetUri = args.optString("targetUri", "")
                    if (sourcePath.isEmpty()) throw Exception("a source path is required")
                    if (targetUri.isEmpty()) throw Exception("a target uri is required")
                    SafBridge.copyFileToContentUri(context, sourcePath, targetUri)
                    successEnvelope(true)
                } catch (error: Throwable) {
                    errorEnvelope(error.message ?: error.toString())
                }
            )
        }
        if (!answered) invoke.resolve(errorEnvelope(SHUTTING_DOWN_MESSAGE))
    }

    /**
     * Write UTF-8 text to a `content://` URI the user picked (the Android
     * settings export hand-off).
     *
     * Args: `targetUri: String`, `contents: String`.
     */
    @Command
    fun write_text_to_content_uri(invoke: Invoke) {
        val answered = submit {
            invoke.resolve(
                try {
                    val args = invoke.getArgs()
                    val targetUri = args.optString("targetUri", "")
                    if (targetUri.isEmpty()) throw Exception("a target uri is required")
                    SafBridge.writeTextToContentUri(
                        context,
                        targetUri,
                        args.optString("contents", ""),
                    )
                    successEnvelope(true)
                } catch (error: Throwable) {
                    errorEnvelope(error.message ?: error.toString())
                }
            )
        }
        if (!answered) invoke.resolve(errorEnvelope(SHUTTING_DOWN_MESSAGE))
    }

    /**
     * Read a picked `content://` URI as UTF-8 text (the Android settings import
     * source).
     *
     * Args: `uri: String`. Bounded at 16 MiB by [SafBridge] so a wrong pick
     * fails with a message instead of exhausting memory.
     */
    @Command
    fun read_text_from_content_uri(invoke: Invoke) {
        val answered = submit {
            invoke.resolve(
                try {
                    val uri = invoke.getArgs().optString("uri", "")
                    if (uri.isEmpty()) throw Exception("a content uri is required")
                    successEnvelope(SafBridge.readTextFromContentUri(context, uri))
                } catch (error: Throwable) {
                    errorEnvelope(error.message ?: error.toString())
                }
            )
        }
        if (!answered) invoke.resolve(errorEnvelope(SHUTTING_DOWN_MESSAGE))
    }

    /**
     * Show or hide the Android status bar (the `/player/` immersive mode).
     *
     * Args: `visible: Boolean`. Runs on the UI thread because window inset
     * changes must happen there. Uses [WindowInsetsControllerCompat] so the
     * behaviour is consistent across API 26+; when hidden, the system bars
     * come back on a swipe from the edge (`BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE`).
     */
    @Command
    fun set_status_bar_visible(invoke: Invoke) {
        val visible = invoke.getArgs().optBoolean("visible", true)
        activity.runOnUiThread {
            try {
                val controller = androidx.core.view.WindowInsetsControllerCompat(
                    activity.window, activity.window.decorView,
                )
                if (!visible) {
                    controller.systemBarsBehavior =
                        androidx.core.view.WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                    controller.hide(androidx.core.view.WindowInsetsCompat.Type.statusBars())
                } else {
                    controller.show(androidx.core.view.WindowInsetsCompat.Type.statusBars())
                }
                invoke.resolve(successEnvelope(true))
            } catch (error: Throwable) {
                invoke.resolve(errorEnvelope(error.message ?: error.toString()))
            }
        }
    }

    /**
     * Resolve a picked `content://` URI to a human-readable display name.
     *
     * Args: `uri: String`. Returns the file's display name (e.g.
     * `[SubsPlease] Some Anime - 01.mkv`) with path separators stripped, so
     * the frontend can show it as the video title.
     */
    @Command
    fun resolve_content_uri_name(invoke: Invoke) {
        val answered = submit {
            invoke.resolve(
                try {
                    val uri = invoke.getArgs().optString("uri", "")
                    if (uri.isEmpty()) throw Exception("a content uri is required")
                    successEnvelope(
                        SafBridge.queryDisplayNamePublic(context, android.net.Uri.parse(uri)),
                    )
                } catch (error: Throwable) {
                    errorEnvelope(error.message ?: error.toString())
                }
            )
        }
        if (!answered) invoke.resolve(errorEnvelope(SHUTTING_DOWN_MESSAGE))
    }

    /**
     * Start serving a picked `content://` URI over a loopback HTTP server with
     * Range support, returning the URL the `<video>` element should use as `src`.
     *
     * Args: `uri: String`. Only one URI is served at a time; calling this again
     * stops the previous server. The URL carries a random token that rotates
     * on every call.
     */
    @Command
    fun serve_content_uri(invoke: Invoke) {
        val answered = submit {
            invoke.resolve(
                try {
                    val uri = invoke.getArgs().optString("uri", "")
                    if (uri.isEmpty()) throw Exception("a content uri is required")
                    val url = ContentUriHttpServer.register(context, uri)
                    successEnvelope(url)
                } catch (error: Throwable) {
                    errorEnvelope(error.message ?: error.toString())
                }
            )
        }
        if (!answered) invoke.resolve(errorEnvelope(SHUTTING_DOWN_MESSAGE))
    }

    /**
     * Open an http(s) URL in the user's system browser.
     *
     * Args: `url: String`. Rust's `open::that` cannot launch a browser from an
     * Android app process, so the Discord OAuth authorize page (and any other
     * native external link) goes through an `ACTION_VIEW` intent here. Only
     * http/https is accepted: this is a browser hand-off, never an arbitrary
     * intent sender.
     *
     * Discord authorize URLs (`discord.com` / `discordapp.com`) prefer the
     * installed Discord app when it can handle the URL; without the app (or if
     * the launch fails) they fall back to the default browser like any other
     * link. Discord's app only registers `https://discord.com/connect/authorize`
     * (the `/oauth2/authorize` path belongs to the `discord:` scheme), so the
     * OAuth authorize path is rewritten for the app hand-off while the query
     * string stays untouched; the browser fallback keeps the original URL.
     * `<queries><package android:name="com.discord" /></queries>` in the
     * manifest is what makes `getLaunchIntentForPackage` answer under Android
     * 11+ package visibility.
     *
     * Runs on the UI thread Tauri called it on (an `Intent` starts from there)
     * and answers in the same envelope as every other command.
     */
    @Command
    fun open_external_url(invoke: Invoke) {
        try {
            val url = invoke.getArgs().optString("url", "")
            if (!url.startsWith("http://") && !url.startsWith("https://")) {
                throw Exception("invalid url scheme")
            }
            if (!openInDiscordIfPreferred(url)) {
                val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                    addCategory(Intent.CATEGORY_BROWSABLE)
                    // The module is not an activity: without this the launch throws.
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                context.startActivity(intent)
            }
            invoke.resolve(successEnvelope(true))
        } catch (error: Throwable) {
            invoke.resolve(errorEnvelope(error.message ?: error.toString()))
        }
    }

    /**
     * Try to hand a Discord link to the Discord app instead of the browser.
     *
     * @return true when the Discord app launched (or was the intended target), so
     *   the caller must not also open the browser; false when the URL is not a
     *   Discord link, the app is absent, or the launch failed (ActivityNotFound
     *   or SecurityException), in which case the default browser fallback runs.
     */
    private fun openInDiscordIfPreferred(url: String): Boolean {
        if (!isDiscordUrl(url)) return false
        return try {
            if (context.packageManager.getLaunchIntentForPackage(DISCORD_PACKAGE) == null) {
                return false
            }
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(discordAppUrl(url))).apply {
                setPackage(DISCORD_PACKAGE)
                addCategory(Intent.CATEGORY_BROWSABLE)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
            true
        } catch (error: Throwable) {
            false
        }
    }

    /**
     * The URL the Discord app can handle: `https://discord.com/oauth2/authorize`
     * becomes `https://discord.com/connect/authorize` (query untouched) because
     * the app's https intent-filter only declares `/connect/authorize`. Every
     * other Discord URL is returned as-is.
     */
    private fun discordAppUrl(url: String): String {
        val uri = Uri.parse(url)
        val host = uri.host?.lowercase() ?: return url
        if (host != "discord.com" && host != "www.discord.com") return url
        val path = uri.path?.trimEnd('/') ?: return url
        if (path != OAUTH_AUTHORIZE_PATH) return url
        return uri.buildUpon().encodedPath(CONNECT_AUTHORIZE_PATH).build().toString()
    }

    /** True for http(s) URLs whose host is discord.com or discordapp.com (any subdomain). */
    private fun isDiscordUrl(url: String): Boolean {
        val host = Uri.parse(url).host?.lowercase() ?: return false
        return host == "discord.com" || host.endsWith(".discord.com") ||
            host == "discordapp.com" || host.endsWith(".discordapp.com")
    }

    /** Probe AnkiDroid and build the status the web layer validates. */
    private fun connectionStatus(): JSObject {
        val status = newStatus()
        try {
            // Provider visibility first: on a device without AnkiDroid this is
            // the only call that answers without throwing.
            if (AddContentApi.getAnkiDroidPackageName(context) == null) {
                status.put("state", "unavailable")
                status.put("message", ANKIDROID_MISSING_MESSAGE)
                status.put("errorKind", "network")
                return status
            }

            val api = AddContentApi(context)
            val specVersion = api.apiHostSpecVersion
            // AnkiConnect API version: always 6 to match desktop AnkiConnect
            status.put("version", API_VERSION)
            status.put("providerSpecVersion", specVersion)

            when {
                specVersion < REQUIRED_PROVIDER_SPEC_VERSION -> {
                    status.put("state", "unavailable")
                    status.put("message", ANKIDROID_OUTDATED_MESSAGE)
                    status.put("errorKind", "network")
                }

                !hasReadWritePermission() -> {
                    status.put("state", "permission-denied")
                    status.put("message", PERMISSION_MESSAGE)
                    status.put("errorKind", "permission-denied")
                }

                else -> {
                    status.put("state", "connected")
                    status.put("decks", namesOf(api.deckList?.values))
                    status.put("models", namesOf(api.getModelList(0)?.values))
                }
            }
        } catch (error: Throwable) {
            status.put("state", "unknown-error")
            status.put("message", error.message ?: error.toString())
            status.put("errorKind", "invalid-response")
        }
        return status
    }

    /** A fully populated status with the "nothing learned yet" values. */
    private fun newStatus() = JSObject().apply {
        put("state", "unknown-error")
        put("endpoint", CONTENT_ENDPOINT)
        put("version", JSONObject.NULL)
        put("requireApiKey", false)
        put("decks", JSArray())
        put("models", JSArray())
        put("message", JSONObject.NULL)
        put("errorKind", JSONObject.NULL)
    }

    /** AnkiConnect success envelope: `{ result, error: null }`. */
    private fun successEnvelope(result: Any?): JSObject = JSObject().apply {
        put("result", jsonValueOf(result))
        put("error", JSONObject.NULL)
    }

    /** AnkiConnect failure envelope: `{ result: null, error }`. */
    private fun errorEnvelope(message: String): JSObject = JSObject().apply {
        put("result", JSONObject.NULL)
        put("error", message)
    }

    /**
     * Recursively convert a Kotlin result (maps, lists, arrays, scalars) into
     * org.json values.
     *
     * The API objects return plain Kotlin collections; org.json would stringify a
     * `Map`/`List` handed to `put` as-is, so every nesting level has to be
     * converted before it reaches the envelope.
     */
    private fun jsonValueOf(value: Any?): Any = when (value) {
        null -> JSONObject.NULL
        is Map<*, *> -> JSObject().apply {
            value.forEach { (key, entryValue) -> put(key.toString(), jsonValueOf(entryValue)) }
        }
        is Iterable<*> -> JSArray(value.map { jsonValueOf(it) })
        is Array<*> -> JSArray(value.map { jsonValueOf(it) })
        is BooleanArray -> JSArray(value.toList().map { jsonValueOf(it) })
        is LongArray -> JSArray(value.toList().map { jsonValueOf(it) })
        else -> value
    }

    /** `params.notes` for `canAddNotes` (one decoded map per note). */
    private fun notesArgument(params: JSObject): List<Map<String, Any?>> {
        val array = params.optJSONArray("notes") ?: return emptyList()
        val notes = mutableListOf<Map<String, Any?>>()
        for (index in 0 until array.length()) {
            val note = array.optJSONObject(index) ?: continue
            notes.add(note.asMap())
        }
        return notes
    }

    /** `params.<key>` as a list of numeric ids (`notes`, `cards`). */
    private fun longList(params: JSObject, key: String): List<Long> {
        val array = params.optJSONArray(key) ?: return emptyList()
        return (0 until array.length()).map { array.optLong(it) }
    }

    /** `note.tags` as strings. */
    private fun stringListOf(array: JSONArray?): List<String> {
        if (array == null) return emptyList()
        return (0 until array.length()).map { array.optString(it, "") }
    }

    /** `note.fields` as `{ fieldName: value }`. */
    private fun stringMapOf(objects: JSONObject?): Map<String, String> {
        if (objects == null) return emptyMap()
        val fields = LinkedHashMap<String, String>(objects.length())
        val keys = objects.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            fields[key] = objects.optString(key, "")
        }
        return fields
    }

    /** A `string[]` for the status, from an id -> name map that may be absent. */
    private fun namesOf(names: Collection<String>?): JSArray =
        JSArray(names?.toList() ?: emptyList<String>())

    private fun hasReadWritePermission(): Boolean =
        ContextCompat.checkSelfPermission(context, AddContentApi.READ_WRITE_PERMISSION) ==
            PackageManager.PERMISSION_GRANTED

    private companion object {
        /** AnkiConnect API version this module speaks. */
        const val API_VERSION = 6

        /** Provider spec 2 (AnkiDroid 2.6+) — bulk insert and stable models. */
        const val REQUIRED_PROVIDER_SPEC_VERSION = 2

        /** What the desktop plugin reports as its endpoint, in Android terms. */
        val CONTENT_ENDPOINT = FlashCardsContract.AUTHORITY_URI.toString()

        const val ANKIDROID_MISSING_MESSAGE =
            "AnkiDroid is not installed. Install AnkiDroid to export cards on Android."

        const val ANKIDROID_OUTDATED_MESSAGE =
            "The installed AnkiDroid is too old. ContentProvider spec 2 or newer is required."

        const val PERMISSION_MESSAGE =
            "Entei does not have permission to access AnkiDroid. Grant database access to continue."

        /** Answered to a request that arrives after [onDestroy] stopped the worker. */
        const val SHUTTING_DOWN_MESSAGE =
            "The AnkiDroid module is shutting down. Reopen Entei and try again."

        /** Name of the worker thread, so it is identifiable in a thread dump. */
        const val WORKER_NAME = "entei-ankidroid"

        /** Discord app package for the OAuth hand-off preference. */
        const val DISCORD_PACKAGE = "com.discord"

        /** Authorize path the Discord web page uses (opens the browser, not the app). */
        const val OAUTH_AUTHORIZE_PATH = "/oauth2/authorize"

        /** Authorize path the Discord app's https intent-filter registers. */
        const val CONNECT_AUTHORIZE_PATH = "/connect/authorize"

        /** Plugin event carrying the Android OAuth callback URL to the web layer. */
        const val OAUTH_CALLBACK_EVENT = "discord-oauth-callback"

        /** Host of the https App Link redirect URI registered on Discord. */
        const val OAUTH_CALLBACK_HOST = "entei.gorakudo.org"

        /** Host of the `entei://oauth/callback` fallback deep link. */
        const val OAUTH_FALLBACK_HOST = "oauth"

        /** Path shared by both OAuth callback shapes. */
        const val OAUTH_CALLBACK_PATH = "/callback"

        /** Intent extra marking an OAuth callback intent as already consumed. */
        const val OAUTH_CALLBACK_CONSUMED_EXTRA =
            "org.gorakudo.entei.modules.ankidroid.OAUTH_CALLBACK_CONSUMED"

        /** How long a buffered cold-start callback stays deliverable (3 minutes). */
        const val OAUTH_PENDING_TTL_MS = 180_000L
    }
}

/**
 * Deep-copy an org.json object into Kotlin maps/lists.
 *
 * `canAddNotes` takes decoded `Map<String, Any?>` notes (its `options` block is
 * nested), so JSON has to leave the wire layer here rather than leak into
 * [NoteApi].
 */
private fun JSONObject.asMap(): Map<String, Any?> {
    val result = LinkedHashMap<String, Any?>(length())
    val keys = keys()
    while (keys.hasNext()) {
        val key = keys.next()
        val value = opt(key)
        result[key] = when {
            value is JSONObject -> value.asMap()
            JSONObject.NULL == value -> null
            else -> value
        }
    }
    return result
}
