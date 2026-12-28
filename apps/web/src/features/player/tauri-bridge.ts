/**
 * tauri-bridge — desktop (Tauri) runtime detection + unified `tauri-plugin-modules` bridge.
 * ---------------------------------------------------------------------------
 * The Entei desktop app ships `plugins/tauri-plugin-modules` in-process; all
 * native modules (`ytdlp`, `torrent`, `jimaku`, `nadeshiko`, `yomitan`) resolve
 * and relay through `plugin:modules|*`:
 *
 * - `plugin:modules|stream_youtube` resolves the stream and hands back a
 *   loopback relay URL (`http://127.0.0.1:<port>/stream/<session>`) that the
 *   `<video>` element can play directly.
 * - `plugin:modules|add_torrent` / `get_torrent_status` / `select_torrent_files`
 *   drive the torrent session, and `select_torrent_files` returns the same
 *   kind of loopback relay URL for the chosen video/subtitle file.
 *
 * The standalone browser build has no Tauri runtime, so every entry point here
 * is guarded by `isTauri()` and fails without contacting an external service.
 * Nothing in this module touches storage; upstream URLs are not logged, and
 * only the relay URLs are handed to the media element.
 *
 * Most commands use `tracedInvoke`, so the trace journal records each command
 * with its duration and outcome instead of every wrapper repeating that
 * bookkeeping. The path/clipboard/clock/extraction calls deliberately bypass it
 * (raw `window.__TAURI_INTERNALS__.invoke`): a local path argument or a 200 ms
 * clock poll must not reach the journal, and `mpv_load` failures are journalled
 * by hand through [`redactLocalPaths`] so the path never lands in the file.
 * --------------------------------------------------------------------------- */

import { traceError, tracedInvoke } from '@/features/trace/trace-logger';
import { listen } from '@tauri-apps/api/event';
import type { ScreenshotResult } from '@/features/player/screenshot-capture';
import {
  mergeRollingCues,
  parseSubtitle,
  type SubtitleCue,
  type SubtitleError,
  type SubtitleParseResult,
} from '@/features/player/subtitle-reader';
import {
  parseMediaFileName,
  type ParsedMediaName,
} from '@/features/player/filename-parser';
import { estimateMedianOffset } from '@/features/player/lazy-sync';
import type { NativeSubtitleFormat } from '@/features/player/native-subtitle';
import type { JimakuEntry, JimakuFile } from '@/features/player/jimaku-client';
import type {
  NadeshikoContextOptions,
  NadeshikoSearchOptions,
  NadeshikoSearchPage,
  NadeshikoSegmentContextResponse,
  NadeshikoUserMe as NadeshikoUserMeContract,
} from '@/modules/nadeshiko/nadeshiko-client';

/** Subset of Tauri v2's injected runtime internals that this module uses. */
interface TauriInternals {
  invoke: (
    cmd: string,
    args?: Record<string, unknown>,
    options?: unknown,
  ) => Promise<unknown>;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: Partial<TauriInternals>;
  }
}

/**
 * True when running inside the Tauri desktop webview.
 *
 * Tauri v2 injects `window.__TAURI_INTERNALS__` before the frontend boots, so
 * a plain presence check is enough (no user-agent sniffing).
 */
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/**
 * True when the Tauri webview is the Android one.
 *
 * Android is ALSO Tauri — `__TAURI_INTERNALS__` is injected there exactly as on
 * the desktop — so every Android branch has to be decided BEFORE `isTauri()`.
 * The distinction matters for Anki: the desktop plugin speaks HTTP to
 * `127.0.0.1:8765`, and there is no AnkiConnect server on a phone. Android
 * answers through the `modules` plugin's AnkiDroid module instead, which talks
 * to the AnkiDroid ContentProvider in-process.
 *
 * The user agent is the only signal that separates the two, because Tauri v2
 * injects no platform field into the page.
 */
export function isAndroid(): boolean {
  return (
    isTauri() &&
    typeof navigator !== 'undefined' &&
    /android/i.test(navigator.userAgent)
  );
}

/** AnkiConnect error kinds returned by `tauri-plugin-anki`. */
export type AnkiNativeErrorKind =
  | 'network'
  | 'api-key-required'
  | 'permission-denied'
  | 'server-error'
  | 'invalid-response';

/** Native connection states returned by `anki_check_connection`. */
export type AnkiNativeConnectionState =
  | 'connected'
  | 'unavailable'
  | 'api-key-required'
  | 'permission-denied'
  | 'unknown-error';

export interface AnkiNativeConnectionStatus {
  state: AnkiNativeConnectionState;
  endpoint: string;
  version: number | null;
  requireApiKey: boolean;
  decks: string[];
  models: string[];
  message: string | null;
  errorKind: AnkiNativeErrorKind | null;
}

/**
 * Invoke one AnkiConnect action on the platform's native route.
 *
 * Android is tested FIRST: it is a Tauri runtime too, so reaching the desktop
 * plugin there would post to `127.0.0.1:8765`, where nothing listens. The
 * AnkiDroid module answers the same action set, and this wrapper flattens its
 * reply into the same shape the desktop plugin returns (see
 * [`unwrapAnkidroidReply`]), so callers never branch on the platform.
 */
export async function ankiRequestDirect<T = unknown>(args: {
  endpoint?: string;
  action: string;
  version?: number;
  params?: Record<string, unknown>;
  key?: string;
}): Promise<T> {
  if (isAndroid()) {
    return invokePluginCommand<unknown>(
      'plugin:modules|modules_ankidroid_request',
      {
        action: args.action,
        version: args.version ?? 6,
        params: args.params ?? {},
        key: args.key,
      },
    ).then((raw) => unwrapAnkidroidReply<T>(raw));
  }
  return invokePluginCommand<T>('plugin:anki|anki_request', args);
}

/**
 * Unwrap the AnkiDroid module's `{ result, error }` envelope.
 *
 * The desktop plugin unwraps it in Rust and rejects with `{ kind, message }`;
 * `modules_ankidroid_request` returns the Kotlin envelope verbatim (the module
 * answers failures inside it), so the unwrap happens here and the Anki clients
 * above see ONE shape whichever platform they run on. A failure is re-thrown as
 * an `Error` carrying `kind`, which is the field those clients classify on.
 */
function unwrapAnkidroidReply<T>(raw: unknown): T {
  if (
    typeof raw !== 'object' ||
    raw === null ||
    !('result' in raw) ||
    !('error' in raw)
  ) {
    throw Object.assign(new Error('invalid AnkiDroid reply envelope'), {
      kind: 'invalid-response' satisfies AnkiNativeErrorKind,
    });
  }
  const { result, error } = raw as { result: unknown; error: unknown };
  if (error !== null && error !== undefined) {
    const message = String(error);
    throw Object.assign(new Error(message), {
      kind: classifyAnkidroidError(message),
    });
  }
  return result as T;
}

/**
 * Classify an AnkiDroid failure message into the desktop plugin's error kinds.
 *
 * The Kotlin side answers plain messages (it has no error taxonomy), and these
 * are the ones that carry a decision for the caller: a missing/old AnkiDroid or
 * a Kotlin worker that is still restarting (`shutting down`) is `network` (the
 * same class the desktop plugin uses for "nothing is listening"), a refused
 * database permission and a missing API key keep their own kinds, and
 * everything else is a provider-side `server-error`.
 */
function classifyAnkidroidError(message: string): AnkiNativeErrorKind {
  const lower = message.toLowerCase();
  if (
    lower.includes('not installed') ||
    lower.includes('too old') ||
    lower.includes('shutting down')
  ) {
    return 'network';
  }
  if (lower.includes('permission')) return 'permission-denied';
  if (lower.includes('api key') || lower.includes('authentication')) {
    return 'api-key-required';
  }
  return 'server-error';
}

/** Run the native version / permission / deck / model connection flow. */
export async function ankiCheckConnectionDirect(
  endpoint?: string,
  key?: string,
): Promise<AnkiNativeConnectionStatus> {
  // Android has no HTTP endpoint to probe: the AnkiDroid module does the same
  // version / permission / deck / model flow against the ContentProvider and
  // answers the identical status shape.
  const raw = isAndroid()
    ? await invokePluginCommand<unknown>(
        'plugin:modules|modules_ankidroid_check_connection',
        {},
      )
    : await invokePluginCommand<unknown>('plugin:anki|anki_check_connection', {
        endpoint,
        key,
      });
  if (!isAnkiNativeConnectionStatus(raw)) {
    throw new Error('invalid Anki connection status reply');
  }
  return raw;
}

function isAnkiNativeConnectionStatus(
  value: unknown,
): value is AnkiNativeConnectionStatus {
  if (typeof value !== 'object' || value === null) return false;
  const status = value as Record<string, unknown>;
  const validStates: AnkiNativeConnectionState[] = [
    'connected',
    'unavailable',
    'api-key-required',
    'permission-denied',
    'unknown-error',
  ];
  const validErrorKinds: Array<AnkiNativeErrorKind | null> = [
    null,
    'network',
    'api-key-required',
    'permission-denied',
    'server-error',
    'invalid-response',
  ];
  const validStringArray = (items: unknown): items is string[] =>
    Array.isArray(items) && items.every((item) => typeof item === 'string');
  return (
    validStates.includes(status.state as AnkiNativeConnectionState) &&
    typeof status.endpoint === 'string' &&
    (typeof status.version === 'number' || status.version === null) &&
    typeof status.requireApiKey === 'boolean' &&
    validStringArray(status.decks) &&
    validStringArray(status.models) &&
    (typeof status.message === 'string' || status.message === null) &&
    validErrorKinds.includes(status.errorKind as AnkiNativeErrorKind | null)
  );
}

/** Search Jimaku entries for anime or dramas. */
export function jimakuSearchEntriesDirect(
  apiKey: string,
  query: string,
  anime: boolean,
): Promise<JimakuEntry[]> {
  return invokePluginCommand<JimakuEntry[]>(
    'plugin:modules|modules_jimaku_search_entries',
    { apiKey, query, anime },
  );
}

/** Search anime and dramas together, sorted and de-duplicated natively. */
export function jimakuSearchEntriesCombinedDirect(
  apiKey: string,
  query: string,
): Promise<JimakuEntry[]> {
  return invokePluginCommand<JimakuEntry[]>(
    'plugin:modules|modules_jimaku_search_entries_combined',
    { apiKey, query },
  );
}

/** List the subtitle files for a Jimaku entry. */
export function jimakuEntryFilesDirect(
  apiKey: string,
  entryId: number,
  episode?: number,
): Promise<JimakuFile[]> {
  return invokePluginCommand<JimakuFile[]>(
    'plugin:modules|modules_jimaku_entry_files',
    { apiKey, entryId, episode },
  );
}

/** Download one public Jimaku subtitle through the native HTTP client. */
export function jimakuDownloadSubtitleDirect(url: string): Promise<string> {
  return invokePluginCommand<string>(
    'plugin:modules|modules_jimaku_download_subtitle',
    { url },
  );
}

/** Search Nadeshiko segments through the native API client. */
export function nadeshikoSearchDirect(
  apiKey: string,
  query: string,
  options?: NadeshikoSearchOptions,
): Promise<NadeshikoSearchPage> {
  return invokePluginCommand<NadeshikoSearchPage>(
    'plugin:modules|modules_nadeshiko_search',
    { apiKey, query, options },
  );
}

/** Fetch the context around one Nadeshiko segment. */
export function nadeshikoSegmentContextDirect(
  apiKey: string,
  segmentId: string,
  options?: NadeshikoContextOptions,
): Promise<NadeshikoSegmentContextResponse> {
  return invokePluginCommand<NadeshikoSegmentContextResponse>(
    'plugin:modules|modules_nadeshiko_segment_context',
    { apiKey, segmentId, options },
  );
}

/** Fetch the Nadeshiko account and quota data through the native client. */
export function nadeshikoUserMeDirect(
  apiKey: string,
): Promise<NadeshikoUserMeContract> {
  return invokePluginCommand<NadeshikoUserMeContract>(
    'plugin:modules|modules_nadeshiko_user_me',
    { apiKey },
  );
}

/* ---------------------------------------------------------------------------
 * OS clipboard (native plain-text read)
 * --------------------------------------------------------------------------
 * The Yomitan search page's clipboard monitor needs the OS clipboard, and the
 * webview cannot read it: there is no clipboard-read API in a page that has not
 * been clicked, and Android 10+ hands `getPrimaryClip()` only to the app that
 * currently has input focus. So the read is native
 * (`plugins/tauri-plugin-modules`, `modules_clipboard_read_text`): arboard on the
 * desktop, `android.content.ClipboardManager` over JNI on Android. The command
 * takes no arguments and never logs a value (see trace-logger, which records
 * arguments only) — the clipboard's own text stays out of the journal. It is also
 * the ONE command that bypasses the trace journal entirely, because the monitor
 * polls it twice a second.
 *
 * The browser build has no native half, but it does have
 * `navigator.clipboard.readText()`; it goes through the same fail-soft contract,
 * because a monitor that stopped on the first refusal would never sample again.
 * ------------------------------------------------------------------------- */

/**
 * The OS clipboard's plain text, or `null` when there is nothing to search.
 *
 * Deliberately never rejects: a missing runtime, a refused permission, a locked
 * clipboard and an empty one are all the same answer, because the caller polls
 * this on a timer and a rejection there would be an unhandled rejection per
 * second.
 */
export async function readClipboardTextDirect(): Promise<string | null> {
  if (isTauri()) {
    try {
      /* NOT `invokePluginCommand`, and that is deliberate: this is the one command
         the page POLLS (twice a second for as long as /search/ is open), so
         journalling each call would fill the 24 h trace window with identical
         clipboard reads — tens of thousands of rows — and push the entries worth
         reading out of it. The call itself is unchanged; only the trace is skipped.
         The command takes no arguments and the clipboard's text is never logged. */
      const invoke = window.__TAURI_INTERNALS__?.invoke;
      if (typeof invoke !== 'function') return null;
      const raw = await invoke('plugin:modules|modules_clipboard_read_text', {});
      return typeof raw === 'string' && raw !== '' ? raw : null;
    } catch {
      /* No plugin (an older desktop build) or a rejected command: this sample has
         nothing, and the next one asks again. */
      return null;
    }
  }
  if (typeof navigator === 'undefined' || !navigator.clipboard) return null;
  try {
    const text = await navigator.clipboard.readText();
    return typeof text === 'string' && text !== '' ? text : null;
  } catch {
    /* Not a secure context, or the user refused clipboard access. */
    return null;
  }
}

/**
 * GET `url` and return the response body as text, natively.
 *
 * The webview's own `fetch` is blocked by CORS whenever the target sends no
 * `Access-Control-Allow-Origin` header — which a user's local audio server
 * (`localhost:5050`) does not. Yomitan's `Custom URL (JSON)` audio source needs
 * exactly that lookup: it fetches a JSON payload listing the tracks for a word.
 * This routes the GET through the native plugin (`tauri-plugin-modules`), which
 * is not bound by the CORS rule.
 *
 * Outside Tauri (plain web / tests) it falls back to the platform `fetch`, so
 * the same call site works everywhere; a CORS-blocked target simply rejects
 * there, which the caller treats as "no audio".
 *
 * The body is returned raw. Parsing and validating the payload is the caller's
 * job, so this stays a dumb pipe and the reason string never carries user data.
 */
export async function fetchTextDirect(url: string, timeoutMs?: number): Promise<string> {
  if (isTauri()) {
    // The native pipe honours the caller's per-request timeout (ms) when it is a
    // positive number; the plugin falls back to its own default otherwise.
    // The key MUST be `timeoutMs`: the Rust parameter is `timeout_ms: Option<u64>`
    // and Tauri v2 does not translate key names, so a snake_case key is silently
    // read as `None` and the per-request timeout would be dropped.
    const nativeTimeoutMs =
      timeoutMs !== undefined && timeoutMs > 0 ? timeoutMs : null;
    return invokePluginCommand<string>('plugin:modules|modules_fetch_text', {
      url,
      timeoutMs: nativeTimeoutMs,
    });
  }
  const controller = new AbortController();
  const timeoutId =
    timeoutMs !== undefined && timeoutMs > 0
      ? setTimeout(() => controller.abort(), timeoutMs)
      : null;
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`http status ${response.status}`);
    }
    return await response.text();
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
  }
}

/* ---------------------------------------------------------------------------
 * Local files (OS save dialog)
 * --------------------------------------------------------------------------
 * A webview cannot write an arbitrary path: `<a download>` sends every file to
 * the browser's own downloads folder without asking where it should go. So the
 * renderer asks the OS for a path (`@tauri-apps/plugin-dialog` `save`) and this
 * is the native command that writes it.
 */

/**
 * Write `contents` (UTF-8) to `path`, natively.
 *
 * The counterpart of the save dialog: a user cancel is the caller's branch (the
 * dialog answers `null`), while a write that fails rejects with the reason the
 * plugin produced (it names the target file).
 */
export async function writeTextFileDirect(
  path: string,
  contents: string,
): Promise<void> {
  if (!isTauri()) {
    throw new Error('tauri runtime unavailable');
  }
  // On Android a save dialog answers a `content://` URI, which the filesystem
  // write command cannot open; it goes through the Storage Access Framework
  // bridge instead. Everywhere else this is an ordinary path.
  if (path.startsWith('content://')) {
    await invokePluginCommand<void>(
      'plugin:modules|modules_android_write_text_to_uri',
      { targetUri: path, contents },
    );
    return;
  }
  await invokePluginCommand<void>('plugin:modules|modules_write_text_file', {
    path,
    contents,
  });
}

/* ---------------------------------------------------------------------------
 * DenChou note-type installer (native `.apkg` download)
 * --------------------------------------------------------------------------
 * The package has to reach Anki as a FILE, not as bytes: desktop AnkiConnect's
 * `importPackage` takes a path on the machine Anki runs on, and Android has to
 * publish a `content://` URI out of a real cache file. So the download is
 * native (`app_cache_dir()/apkg_cache/DenChou.apkg`) and the renderer only
 * carries the path around.
 */

/**
 * Download an `.apkg` package and return the absolute path it was saved to.
 *
 * `url` defaults to the DenChou release asset on the Rust side, so the caller
 * that just wants the note type never has to know the repository layout. It
 * rejects with the plugin's reason (bad status, not a package, unwritable
 * cache), which the settings card shows in a toast.
 */
export async function downloadApkgDirect(url?: string): Promise<string> {
  if (!isTauri()) {
    throw new Error('tauri runtime unavailable');
  }
  return invokePluginCommand<string>('plugin:modules|modules_download_apkg', {
    url,
  });
}

/**
 * Hand a downloaded `.apkg` to the platform's Anki.
 *
 * Android publishes the file as a `content://` URI and opens AnkiDroid's import
 * screen (its confirmation dialog decides the import). Desktop resolves the
 * call without doing anything — the package was already imported through
 * AnkiConnect — so one call site serves both platforms.
 */
export async function openApkgDirect(path: string): Promise<void> {
  if (!isTauri()) {
    throw new Error('tauri runtime unavailable');
  }
  await invokePluginCommand<void>('plugin:modules|modules_open_apkg', { path });
}

/* ---------------------------------------------------------------------------
 * Yomitan dictionaries (native engine)
 * --------------------------------------------------------------------------
 * The dictionary database is Rust: `plugins/tauri-plugin-modules`
 * (SQLite at `app_data_dir/yomitan-dictionaries.db`) parses the ZIP, stores
 * every bank and answers the lookups. The web layer holds NO dictionary data —
 * no IndexedDB, no decompression, no bank conversion.
 *
 * Import takes a PATH, not bytes: the Rust importer streams the archive off
 * disk, so a multi-gigabyte dictionary costs no renderer memory, and a ZIP as a
 * JS number array over IPC would be both huge and slow. A WebView2 `File` has
 * no filesystem path, so the path comes from the native dialog plugin (the same
 * route `MediaPicker` uses for media).
 * ------------------------------------------------------------------------- */

/** One imported dictionary, as reported by the native engine (camelCase serde). */
export interface YomitanDictionarySummary {
  /** Stable FNV-1a identity of format+revision+title — what toggle/delete take. */
  id: string;
  title: string;
  /** Dictionary data format the archive declared (1 or 3). */
  format: number;
  revision: string;
  sequenced: boolean;
  author: string | null;
  url: string | null;
  description: string | null;
  /** First-import timestamp in epoch milliseconds. */
  createdAt: number;
  /** False → lookups skip this dictionary. */
  enabled: boolean;
  /**
   * True when this dictionary carries frequency metadata (`term_meta` rows in
   * the engine's `freq` mode). Only these are valid choices for the
   * "frequency sorting dictionary" setting — a plain word dictionary such as
   * JMdict has nothing to sort by.
   */
  hasFrequencyData: boolean;
}

/** One headword from the native engine (glossary is already-parsed JSON). */
export interface YomitanTermEntry {
  id: number;
  dictionaryId: string;
  expression: string;
  reading: string | null;
  definitionTags: string | null;
  rules: string | null;
  score: number;
  sequence: number;
  termTags: string | null;
  glossary: unknown;
}

/** One kanji entry from the native engine. */
export interface YomitanKanjiEntry {
  character: string;
  dictionaryId: string;
  onyomi: string | null;
  kunyomi: string | null;
  tags: string | null;
  meanings: string[];
  stats: Record<string, unknown> | null;
}

/**
 * Import one dictionary archive from an absolute path the user picked.
 *
 * Re-importing the same archive replaces that dictionary's banks in one
 * transaction and leaves it enabled. Rejects outside Tauri — the browser has no
 * dictionary engine to import into.
 */
export function yomitanImportDictionaryDirect(args: {
  zipPath: string;
}): Promise<YomitanDictionarySummary> {
  return invokePluginCommand<YomitanDictionarySummary>(
    'plugin:modules|yomitan_import_dictionary',
    { zipPath: args.zipPath },
  );
}

/**
 * Import a Yomitan "Export Database" backup (Dexie JSON) from an absolute
 * path the user picked. Streams the whole file off disk and returns every
 * dictionary the backup carried. Rejects outside Tauri.
 */
export function importDictionaryDexieDirect(path: string): Promise<YomitanDictionarySummary[]> {
  return invokePluginCommand<YomitanDictionarySummary[]>(
    'plugin:modules|yomitan_import_dictionary_dexie',
    { jsonPath: path },
  );
}

/**
 * Export every installed dictionary to a Yomitan Dexie JSON backup at an
 * absolute path the user chose in the native save dialog. Streams straight
 * to disk and returns the number of dictionaries written. Rejects outside
 * Tauri.
 */
export function exportDictionaryDexieDirect(path: string): Promise<number> {
  return invokePluginCommand<number>(
    'plugin:modules|yomitan_export_dictionary_dexie',
    { path },
  );
}

/**
 * Stage a picked `content://` file into the app cache (Android import).
 *
 * A phone's file dialog answers a `content://` URI, which the native
 * filesystem importer cannot open; this hands it across the Storage Access
 * Framework bridge and returns the staged copy's absolute path, which the
 * ordinary import commands accept. Rejects outside Tauri.
 */
export async function stageContentUriDirect(uri: string): Promise<string> {
  if (!isTauri()) {
    throw new Error('tauri runtime unavailable');
  }
  return invokePluginCommand<string>(
    'plugin:modules|modules_android_stage_content_uri',
    { uri },
  );
}

/**
 * Show or hide the Android system status bar.
 *
 * `/player/` hides the bar while it is the active route so the immersive video
 * area is not overlapped by the transparent clock/camera-cutout bar; every other
 * page restores it. The call is a no-op outside Android (desktop and the
 * standalone browser build have no system status bar to toggle) and never
 * rejects: a missing `modules` plugin or a refused command is a cosmetic no-op,
 * not a playback failure.
 */
export async function setAndroidStatusBarVisibleDirect(
  visible: boolean,
): Promise<void> {
  if (!isAndroid()) return;
  try {
    await invokePluginCommand<void>(
      'plugin:modules|modules_android_set_status_bar_visible',
      { visible },
    );
  } catch {
    /* No plugin (an older build) or a rejected command: the bar keeps its
       current visibility, which is never worth breaking a route over. */
  }
}

/**
 * Resolve the display name of a picked Android `content://` URI.
 *
 * Android's file dialog answers a `content://…/document/primary%3A…` URI rather
 * than a path, so the percent-encoded tail is not a usable media name (and the
 * encoded title leaks into the subtitle panel and the watch history). The
 * `modules` plugin asks the Storage Access Framework for the real display name.
 *
 * Returns `null` when the caller must fall back to its own decoding: outside
 * Android, for a non-`content://` URI, or when the plugin is unavailable /
 * refuses. Never rejects.
 */
export async function resolveContentUriNameDirect(
  uri: string,
): Promise<string | null> {
  if (!isAndroid() || !uri.startsWith('content://')) return null;
  try {
    const raw = await invokePluginCommand<unknown>(
      'plugin:modules|modules_android_resolve_content_uri_name',
      { uri },
    );
    return typeof raw === 'string' && raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Open a picked Android `content://` URI as a locally playable stream URL.
 *
 * `convertFileSrc` cannot read a `content://` URI (the asset protocol has no
 * SAF bridge), so a picked MKV/MP4 mounted that way reports `00:00 / 00:00` and
 * never plays. The `modules` plugin opens the URI through the Storage Access
 * Framework and relays it over a loopback HTTP URL the `<video>` element can
 * stream directly.
 *
 * Returns `null` outside Android, for a non-`content://` URI, or when the
 * plugin is unavailable / refuses (the caller keeps its previous behaviour).
 * Never rejects.
 */
export async function serveContentUriDirect(uri: string): Promise<string | null> {
  if (!isAndroid() || !uri.startsWith('content://')) return null;
  try {
    const raw = await invokePluginCommand<string>(
      'plugin:modules|modules_android_serve_content_uri',
      { uri },
    );
    return typeof raw === 'string' && raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Delete a staged import copy once the import has finished (or failed).
 *
 * The staged file lives under the app cache; the command refuses anything
 * outside that staging area, so this is safe to call unconditionally after an
 * import. Rejects outside Tauri.
 */
export async function clearStagedFileDirect(path: string): Promise<void> {
  if (!isTauri()) {
    throw new Error('tauri runtime unavailable');
  }
  return invokePluginCommand<void>(
    'plugin:modules|modules_android_clear_staged_file',
    { path },
  );
}

/**
 * Export every dictionary to a picked `content://` URI (Android).
 *
 * The Android counterpart of `exportDictionaryDexieDirect`: the backup is
 * streamed to the app cache, handed to the picked document, and the cache
 * copy is cleaned up. Returns the number of dictionaries written and
 * publishes the same export-progress event. Rejects outside Tauri.
 */
export async function exportDictionaryDexieToUriDirect(uri: string): Promise<number> {
  if (!isTauri()) {
    throw new Error('tauri runtime unavailable');
  }
  return invokePluginCommand<number>(
    'plugin:modules|modules_android_export_dictionaries_to_uri',
    { targetUri: uri },
  );
}

/**
 * Read a picked `content://` URI as UTF-8 text (Android settings import).
 *
 * The counterpart of `writeTextFileDirect` for a URI: a phone's file dialog
 * cannot produce a path, so the text crosses the SAF bridge instead. Rejects
 * outside Tauri.
 */
export async function readTextFromUriDirect(uri: string): Promise<string> {
  if (!isTauri()) {
    throw new Error('tauri runtime unavailable');
  }
  return invokePluginCommand<string>(
    'plugin:modules|modules_android_read_text_from_uri',
    { uri },
  );
}

/**
 * Progress of a running dictionary import, as published by the native engine.
 *
 * The engine reports per BANK (the only whole-file boundaries a streamed ZIP
 * has): `percent` is the share of the archive's banks already written.
 */
export interface YomitanImportProgress {
  percent: number;
  current: number;
  total: number;
}

/** Event name the Rust importer publishes its progress on. */
export const YOMITAN_IMPORT_PROGRESS_EVENT = 'yomitan:import-progress';

/**
 * Event name the Rust exporter publishes its progress on.
 *
 * The payload is a bare `u32` percent (0-100) — unlike the import event, which
 * carries a `{percent, current, total}` object, the exporter only has a
 * whole-backup row denominator to report, so it emits the number directly.
 */
export const YOMITAN_EXPORT_PROGRESS_EVENT = 'yomitan:export-progress';

/**
 * Subscribe to the native dictionary export's progress (a percent).
 *
 * Mirrors [`onYomitanImportProgress`]: returns the unsubscribe function, a
 * browser gets a no-op instead of a throw, and `listen` is imported statically
 * so an export started inside the registration hop still has a live listener.
 */
export function onYomitanExportProgress(
  callback: (percent: number) => void,
): () => void {
  if (!isTauri()) return () => {};
  let unlisten: (() => void) | null = null;
  let cancelled = false;
  void listen<unknown>(YOMITAN_EXPORT_PROGRESS_EVENT, (event) => {
    const percent = event.payload;
    if (typeof percent === 'number' && Number.isFinite(percent)) {
      callback(percent);
    }
  })
    .then((stop) => {
      if (cancelled) {
        stop();
        return;
      }
      unlisten = stop;
    })
    .catch(() => {
      // No event bridge (or a webview that blocks it): the export still runs,
      // the button just has no live percent to show.
    });
  return () => {
    cancelled = true;
    unlisten?.();
    unlisten = null;
  };
}

/**
 * Coerce one raw event payload into progress, or null when it is not one.
 *
 * The payload crosses the IPC boundary untyped, and the percent is rendered as a
 * number and drives a bar width: a malformed one is dropped, not shown.
 */
export function parseYomitanImportProgress(
  raw: unknown,
): YomitanImportProgress | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { percent, current, total } = raw as Record<string, unknown>;
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return null;
  return {
    percent: Math.min(100, Math.max(0, Math.round(percent))),
    current: typeof current === 'number' ? current : 0,
    total: typeof total === 'number' ? total : 0,
  };
}

/**
 * Subscribe to the native dictionary import's progress.
 *
 * Returns the unsubscribe function, always — a browser (no engine, no events)
 * gets a no-op instead of a throw, so callers need no runtime check.
 * Unsubscribing before the registration resolves unlistens as soon as it does,
 * so a settings page opened and closed quickly leaves no live handler behind.
 *
 * `listen` is imported STATICALLY, not on demand: a dynamically imported event
 * module is one more asynchronous hop between "the list mounted" and "the
 * webview is listening", and an import started inside that hop has nowhere to
 * report to. Nothing here runs at module load — `listen` is only called once the
 * caller has passed a callback — so the static import costs a browser build
 * nothing and the desktop build no time.
 */
export function onYomitanImportProgress(
  callback: (progress: YomitanImportProgress) => void,
): () => void {
  if (!isTauri()) return () => {};
  let unlisten: (() => void) | null = null;
  let cancelled = false;
  void listen<unknown>(YOMITAN_IMPORT_PROGRESS_EVENT, (event) => {
    const progress = parseYomitanImportProgress(event.payload);
    if (progress !== null) callback(progress);
  })
    .then((stop) => {
      if (cancelled) {
        stop();
        return;
      }
      unlisten = stop;
    })
    .catch(() => {
      // No event bridge (or a webview that blocks it): the list still works,
      // it just has no live percent to show.
    });
  return () => {
    cancelled = true;
    unlisten?.();
    unlisten = null;
  };
}

/** Every imported dictionary, newest import first. */
export function yomitanListDictionariesDirect(): Promise<
  YomitanDictionarySummary[]
> {
  return invokePluginCommand<YomitanDictionarySummary[]>(
    'plugin:modules|yomitan_list_dictionaries',
    {},
  );
}

/** Enable/disable one dictionary by id; lookups skip a disabled one. */
export function yomitanToggleDictionaryDirect(args: {
  id: string;
  enabled: boolean;
}): Promise<void> {
  return invokePluginCommand<void>('plugin:modules|yomitan_toggle_dictionary', {
    id: args.id,
    enabled: args.enabled,
  });
}

/** Delete one dictionary by id, together with every bank row it owns. */
export function yomitanDeleteDictionaryDirect(args: {
  id: string;
}): Promise<void> {
  return invokePluginCommand<void>('plugin:modules|yomitan_delete_dictionary', {
    id: args.id,
  });
}

/**
 * Headwords matching `term` exactly, from enabled dictionaries, best first.
 */
export function yomitanFindTermsDirect(args: {
  term: string;
  limit?: number;
}): Promise<YomitanTermEntry[]> {
  return invokePluginCommand<YomitanTermEntry[]>(
    'plugin:modules|yomitan_find_terms',
    args.limit === undefined ? { term: args.term } : { term: args.term, limit: args.limit },
  );
}

/* --- Bulk (deinflection) lookups -------------------------------------------
 * Yomitan's `Translator` deinflects a block of text in ONE pass: scanning
 * `食べた` asks for `[食べた, たべた, 食べる, たべる, …]` at once. These bulk
 * commands answer that whole candidate list in a single IPC crossing, and every
 * row carries the `index` of the query term that produced it (the
 * `DictionaryDatabase` contract in `@gorakudo/yomitan-headless`).
 * ------------------------------------------------------------------------- */

/**
 * How a bulk term lookup compares a stored headword to the query term.
 *
 * Note: `suffix` is accepted by the engine but answers nothing yet (SQLite cannot
 * range-scan a suffix through the expression index); no Entei surface selects it
 * today.
 */
export type YomitanTermMatchType = 'exact' | 'prefix' | 'suffix';

/** One bulk term row: a headword plus the index of the query term it answers. */
export interface YomitanBulkTermEntry {
  /** Index into the request's `terms` array. */
  index: number;
  /** Dictionary TITLE (the translator's dictionary set is keyed by title). */
  dictionary: string;
  /**
   * Engine row id. The translator de-duplicates dictionary entries BY id, so
   * this has to be the real per-row id — a constant would collapse every
   * distinct headword into one entry.
   */
  id: number;
  expression: string;
  reading: string | null;
  definitionTags: string | null;
  rules: string | null;
  score: number;
  sequence: number;
  termTags: string | null;
  glossary: unknown;
}

/** One bulk term-metadata row (frequency / pitch accent / IPA). */
export interface YomitanTermMetaEntry {
  /** Index into the request's `terms` array. */
  index: number;
  expression: string;
  /** `freq`, `pitch` or `ipa`. */
  mode: string;
  data: unknown;
  dictionary: string;
}

/** One bulk kanji row: a character entry plus the index it answers. */
export interface YomitanBulkKanjiEntry {
  /** Index into the request's `characters` array. */
  index: number;
  dictionary: string;
  character: string;
  onyomi: string | null;
  kunyomi: string | null;
  tags: string | null;
  meanings: string[];
  stats: Record<string, unknown> | null;
}

/**
 * Terms matching MANY query terms in one round trip (exact expression or
 * reading), from enabled dictionaries, highest score first.
 *
 * The bulk counterpart of [`yomitanFindTermsDirect`]: it answers the
 * `Translator`'s deinflection batch without a per-candidate IPC call.
 */
export function yomitanFindTermsBulkDirect(args: {
  terms: string[];
  /** Defaults to `exact` in the engine (what a scan uses). */
  matchType?: YomitanTermMatchType;
  /** Per-candidate row cap; the engine also caps the whole reply. */
  limit?: number;
}): Promise<YomitanBulkTermEntry[]> {
  return invokePluginCommand<YomitanBulkTermEntry[]>(
    'plugin:modules|yomitan_find_terms_bulk',
    { terms: args.terms, matchType: args.matchType, limit: args.limit },
  );
}

/** Term metadata (frequency / pitch / IPA) for MANY query terms at once. */
export function yomitanFindTermMetaBulkDirect(args: {
  terms: string[];
}): Promise<YomitanTermMetaEntry[]> {
  return invokePluginCommand<YomitanTermMetaEntry[]>(
    'plugin:modules|yomitan_find_term_meta_bulk',
    { terms: args.terms },
  );
}

/** One bulk tag row: a tag definition plus the index of the request it answers. */
export interface YomitanBulkTagEntry {
  /** Index into the request's `items` array. */
  index: number;
  name: string;
  /** `partOfSpeech`, `frequency`, `group`, … */
  category: string;
  /** The dictionary bank's `order`. */
  order: number;
  notes: string;
  score: number;
  /** Dictionary TITLE. */
  dictionary: string;
}

/** One tag lookup request: a tag name within one dictionary (by title). */
export interface YomitanTagQuery {
  query: string;
  dictionary: string;
}

/**
 * Tag definitions for MANY `{query, dictionary}` requests in one round trip.
 *
 * The translator reads tag replies POSITIONALLY, so a request with no match is
 * simply absent from the reply — each row's `index` says which request it
 * answers, and the adapter pads the gaps.
 */
export function yomitanFindTagsBulkDirect(args: {
  items: YomitanTagQuery[];
}): Promise<YomitanBulkTagEntry[]> {
  return invokePluginCommand<YomitanBulkTagEntry[]>(
    'plugin:modules|yomitan_find_tags_bulk',
    { items: args.items },
  );
}

/** Kanji entries for MANY characters in one round trip. */
export function yomitanFindKanjiBulkDirect(args: {
  characters: string[];
}): Promise<YomitanBulkKanjiEntry[]> {
  return invokePluginCommand<YomitanBulkKanjiEntry[]>(
    'plugin:modules|yomitan_find_kanji_bulk',
    { characters: args.characters },
  );
}

/** The kanji entry for one character, or null when nothing has it. */
export function yomitanFindKanjiDirect(args: {
  character: string;
}): Promise<YomitanKanjiEntry | null> {
  return invokePluginCommand<YomitanKanjiEntry | null>(
    'plugin:modules|yomitan_find_kanji',
    { character: args.character },
  );
}

/** On-disk size of the dictionary database, in bytes, as the engine measures it. */
export interface YomitanStorageUsage {
  /** Bytes the database file and its WAL sidecars hold. */
  usage: number;
  /** Bytes the volume holding them still has available. */
  quota: number;
}

/**
 * Measure the dictionary database on disk.
 *
 * The browser's own storage estimate cannot see it: the banks live in a
 * Rust-owned SQLite file outside the renderer's origin, so
 * `navigator.storage.estimate()` reports 0 however many gigabytes were imported.
 */
export function yomitanGetStorageUsageDirect(): Promise<YomitanStorageUsage> {
  return invokePluginCommand<YomitanStorageUsage>(
    'plugin:modules|yomitan_get_storage_usage',
    {},
  );
}

/** Shared traced IPC gateway for the Anki and module plugins. */
function invokePluginCommand<T>(
  command: string,
  args: Record<string, unknown>,
): Promise<T> {
  if (
    typeof window === 'undefined' ||
    typeof window.__TAURI_INTERNALS__?.invoke !== 'function'
  ) {
    return Promise.reject(new Error('tauri runtime unavailable'));
  }
  const definedArgs = Object.fromEntries(
    Object.entries(args).filter(([, value]) => value !== undefined),
  );
  return tracedInvoke(command, definedArgs) as Promise<T>;
}

/** yt-dlp stream kind understood by the plugin's format selector. */
export type YtdlpStreamMode = 'video' | 'audio';

/**
 * Mirror of the plugin's `StreamSource` struct (serde keeps Rust snake_case).
 */
export interface YtdlpStreamSource {
  /** Primary media URL (muxed stream, or the video-only stream). */
  url: string;
  /**
   * Every resolved URL in yt-dlp output order.
   *
   * - length 1 → single stream (muxed for video, audio-only for audio)
   * - length 2 → `[video, audio]`; a `<video>` pointed at `urls[0]` has no
   *   audio track.
   */
  urls: string[];
  mode: string;
  format_selector: string;
  /** `false` when the loopback relay could not bind and raw URLs were used. */
  relayed: boolean;
}

/** Mirror of the plugin's `VideoInfo` struct (serde keeps Rust snake_case). */
export interface YtdlpVideoInfo {
  id: string;
  title: string;
  uploader?: string;
  /** Duration in seconds; absent for live streams. */
  duration?: number;
  thumbnail?: string;
  is_live: boolean;
  /** Available subtitle languages (manual + automatic). */
  subtitles: string[];
  /**
   * Direct Japanese WebVTT URL published by YouTube, when one exists.
   *
   * The player fetches this itself to restore the YouTube subtitle pipeline on
   * the desktop path. Absent when the video has no
   * Japanese track, which is not an error.
   */
  subtitle_vtt_url?: string | null;
}

/** Shape check for the IPC result so a malformed reply never reaches the player. */
function parseStreamSource(raw: unknown): YtdlpStreamSource | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const { url, urls, mode, format_selector: selector, relayed } = value;
  if (typeof url !== 'string' || url.length === 0) return null;
  if (!Array.isArray(urls) || urls.some((u) => typeof u !== 'string')) {
    return null;
  }
  return {
    url,
    urls: urls as string[],
    mode: typeof mode === 'string' ? mode : 'video',
    format_selector: typeof selector === 'string' ? selector : '',
    relayed: relayed === true,
  };
}

/** Mirror of the plugin's `YtdlpStatus` struct (serde keeps Rust snake_case). */
export interface YtdlpStatus {
  /** True when a verified yt-dlp binary is resolvable (module dir, env override or `PATH`). */
  installed: boolean;
  /** Cached release version, or `null` when unknown (never a filesystem path). */
  version: string | null;
  platform: string;
}

/** Answer used outside Tauri or when the plugin is unreachable: not installed. */
const YTDLP_STATUS_UNAVAILABLE: YtdlpStatus = {
  installed: false,
  version: null,
  platform: 'unknown',
};

/** Shape check for a `YtdlpStatus` reply so a malformed one degrades to "absent". */
function normalizeYtdlpStatus(raw: unknown): YtdlpStatus {
  if (typeof raw !== 'object' || raw === null) return YTDLP_STATUS_UNAVAILABLE;
  const value = raw as Record<string, unknown>;
  return {
    installed: value.installed === true,
    version: typeof value.version === 'string' ? value.version : null,
    platform: typeof value.platform === 'string' ? value.platform : 'unknown',
  };
}

/**
 * Report whether the native yt-dlp engine is installed and its version.
 *
 * Never rejects: outside Tauri (the standalone browser build has no engine to
 * install) and on any plugin error it answers `{ installed: false }`, which is
 * exactly the state that should make a caller offer/trigger the install flow.
 */
export async function getYtdlpStatusDirect(): Promise<YtdlpStatus> {
  if (!isTauri()) return YTDLP_STATUS_UNAVAILABLE;
  try {
    const raw = await invokePluginCommand<unknown>(
      'plugin:modules|modules_ytdlp_status',
      {},
    );
    return normalizeYtdlpStatus(raw);
  } catch {
    return YTDLP_STATUS_UNAVAILABLE;
  }
}

/**
 * Download, verify and hot-swap the official yt-dlp release for this platform.
 *
 * Never rejects: the caller checks the returned `installed` flag rather than
 * catching, so a failed/ offline download simply reports "still not installed"
 * and the subsequent stream surfaces the plugin's own error. Progress is
 * published on `modules:ytdlp-install-progress` (0..=100) by the plugin.
 */
export async function installYtdlpDirect(): Promise<YtdlpStatus> {
  if (!isTauri()) return YTDLP_STATUS_UNAVAILABLE;
  try {
    const raw = await invokePluginCommand<unknown>(
      'plugin:modules|modules_ytdlp_install',
      {},
    );
    return normalizeYtdlpStatus(raw);
  } catch {
    return YTDLP_STATUS_UNAVAILABLE;
  }
}

/**
 * Remove the installed yt-dlp binary/archive and its version marker.
 *
 * Best-effort by contract: resolves outside Tauri and swallows a missing
 * plugin or an already-removed binary, so a settings toggle never breaks on a
 * no-op.
 */
export async function removeYtdlpDirect(): Promise<void> {
  if (!isTauri()) return;
  try {
    await invokePluginCommand<unknown>('plugin:modules|modules_ytdlp_remove', {});
  } catch {
    /* Already gone or the plugin refused — the caller treats this as done. */
  }
}

/**
 * Resolve a YouTube URL to a locally playable stream through the desktop
 * yt-dlp plugin.
 *
 * `maxHeight` caps the video height in pixels (e.g. `720` / `1080`); omit it
 * to use the plugin's default cap. For `mode: 'audio'` it is ignored by the
 * plugin's selector and is not sent.
 *
 * Throws when the runtime is not Tauri, when yt-dlp is missing/failing, or
 * when the plugin's reply does not match the contract. Callers map any throw
 * onto their own localized generic error — the plugin's raw message may name
 * the upstream URL, so it is never surfaced.
 */
export async function streamYouTubeDirect(
  url: string,
  mode: YtdlpStreamMode = 'video',
  maxHeight?: number,
): Promise<YtdlpStreamSource> {
  const raw = await invokePluginCommand<unknown>('plugin:modules|stream_youtube', {
    url,
    mode,
    maxHeight,
  });
  const source = parseStreamSource(raw);
  if (!source) throw new Error('invalid stream source reply');
  return source;
}

/**
 * Fetch the video metadata (title / duration / subtitle languages) for a
 * YouTube URL through the desktop plugin.
 *
 * Optional by design: the player can mount `streamYouTubeDirect`'s URL on its
 * own, so callers treat a rejection here as "no title available" rather than a
 * playback failure. yt-dlp's raw message may name the upstream URL, so callers
 * must not surface it.
 */
export async function getVideoInfoDirect(url: string): Promise<YtdlpVideoInfo> {
  const raw = await invokePluginCommand<unknown>('plugin:modules|get_video_info', {
    url,
  });
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('invalid video info reply');
  }
  const value = raw as Record<string, unknown>;
  const title = value.title;
  if (typeof title !== 'string' || title.length === 0) {
    throw new Error('invalid video info reply');
  }
  const info: YtdlpVideoInfo = {
    id: typeof value.id === 'string' ? value.id : '',
    title,
    is_live: value.is_live === true,
    subtitles: Array.isArray(value.subtitles)
      ? (value.subtitles as unknown[]).filter(
          (lang): lang is string => typeof lang === 'string',
        )
      : [],
  };
  if (typeof value.uploader === 'string') info.uploader = value.uploader;
  if (typeof value.thumbnail === 'string') info.thumbnail = value.thumbnail;
  if (typeof value.duration === 'number') info.duration = value.duration;
  if (
    typeof value.subtitle_vtt_url === 'string' &&
    value.subtitle_vtt_url.length > 0
  ) {
    info.subtitle_vtt_url = value.subtitle_vtt_url;
  }
  return info;
}

/** One file inside a torrent (mirror of the plugin's `TorrentFile`). */
export interface DirectTorrentFile {
  /** Metadata file index — what `select_torrent_files` expects. */
  index: number;
  /** Path relative to the torrent root ("Show/Episode 01.mkv"). */
  path: string;
  length: number;
}

/** Reply of `plugin:modules|add_torrent`. */
export interface DirectTorrentAdded {
  /** Plugin-level handle used by the status/select/cancel commands. */
  id: string;
  info_hash: string;
  name: string;
  /** Resolved file list. Empty only when the torrent reports no files. */
  files: DirectTorrentFile[];
}

/** Reply of `plugin:modules|get_torrent_status`. */
export interface DirectTorrentStatus {
  id: string;
  info_hash: string;
  name: string;
  /** `metadata` (list only, nothing downloaded yet) | `initializing` | `live` |
   * `paused` | `error`. */
  state: string;
  progress_bytes: number;
  total_bytes: number;
  progress_percent: number;
  download_speed_mbps: number;
  peers_live: number;
  finished: boolean;
  playable: boolean;
  error: string | null;
  files: DirectTorrentFile[];
}

/** Reply of `plugin:modules|select_torrent_files`. */
export interface DirectTorrentSelection {
  /** Loopback relay URL for the selected video. */
  video_url: string;
  /** Basename of the selected video (display name). */
  video_name: string;
  video_length: number;
  /** Loopback relay URL for the selected subtitle file, when chosen. */
  subtitle_url: string | null;
  subtitle_name: string | null;
  /**
   * Matroska audio track number the plugin auto-selected (`--alang=ja,jpn`).
   * `null` for non-Matroska files or when the header was not readable yet.
   *
   * Currently informational: relay playback stays on the HTML element (mpv is
   * only attached to a local file with an absolute path, so no second audio
   * output is created), and Chromium does not expose MKV audio tracks to
   * JavaScript. The value is kept for diagnostics and for a future native
   * relay path.
   */
  selected_audio_track: number | null;
  /** Same for the subtitle track (`--slang=ja,jpn`); informational, see above. */
  selected_subtitle_track: number | null;
}

/** Shape check for a torrent file list so malformed replies never reach the UI. */
function parseTorrentFiles(raw: unknown): DirectTorrentFile[] {
  if (!Array.isArray(raw)) return [];
  const files: DirectTorrentFile[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue;
    const value = entry as Record<string, unknown>;
    if (
      typeof value.index !== 'number' ||
      typeof value.path !== 'string' ||
      value.path.length === 0 ||
      typeof value.length !== 'number'
    ) {
      continue;
    }
    files.push({ index: value.index, path: value.path, length: value.length });
  }
  return files;
}

/**
 * Resolve a magnet URI's metadata without starting any download.
 *
 * The plugin validates the URI, resolves the info dictionary only (a few KB —
 * no file is created and no piece is fetched) and returns the plugin torrent id
 * plus the file list. The download starts later, in `selectTorrentFilesDirect`,
 * restricted to the files the user picks.
 */
export async function addTorrentDirect(
  magnetUri: string,
): Promise<DirectTorrentAdded> {
  const raw = await invokePluginCommand<unknown>('plugin:modules|add_torrent', {
    magnetUri,
  });
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('invalid add torrent reply');
  }
  const value = raw as Record<string, unknown>;
  if (typeof value.id !== 'string' || value.id.length === 0) {
    throw new Error('invalid add torrent reply');
  }
  return {
    id: value.id,
    info_hash: typeof value.info_hash === 'string' ? value.info_hash : '',
    name: typeof value.name === 'string' ? value.name : '',
    files: parseTorrentFiles(value.files),
  };
}

/** Poll one torrent's progress, state and file list. */
export async function getTorrentStatusDirect(
  id: string,
): Promise<DirectTorrentStatus> {
  const raw = await invokePluginCommand<unknown>('plugin:modules|get_torrent_status', {
    id,
  });
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('invalid torrent status reply');
  }
  const value = raw as Record<string, unknown>;
  if (typeof value.state !== 'string') {
    throw new Error('invalid torrent status reply');
  }
  return {
    id: typeof value.id === 'string' ? value.id : id,
    info_hash: typeof value.info_hash === 'string' ? value.info_hash : '',
    name: typeof value.name === 'string' ? value.name : '',
    state: value.state,
    progress_bytes:
      typeof value.progress_bytes === 'number' ? value.progress_bytes : 0,
    total_bytes: typeof value.total_bytes === 'number' ? value.total_bytes : 0,
    progress_percent:
      typeof value.progress_percent === 'number' ? value.progress_percent : 0,
    download_speed_mbps:
      typeof value.download_speed_mbps === 'number'
        ? value.download_speed_mbps
        : 0,
    peers_live: typeof value.peers_live === 'number' ? value.peers_live : 0,
    finished: value.finished === true,
    playable: value.playable === true,
    error: typeof value.error === 'string' ? value.error : null,
    files: parseTorrentFiles(value.files),
  };
}

/**
 * Start the download for the chosen files and get loopback playback URLs.
 *
 * `videoIndex`/`subtitleIndex` are the `TorrentFile.index` values from the
 * plugin's file list. This is the only call that starts downloading: every
 * other file in the torrent stays untouched. The plugin waits (bounded) for the
 * video's first byte before answering, so the returned URL is safe to mount on
 * a `<video>`.
 */
export async function selectTorrentFilesDirect(
  id: string,
  videoIndex: number,
  subtitleIndex?: number | null,
): Promise<DirectTorrentSelection> {
  const args: Record<string, unknown> = { id, videoIndex };
  if (typeof subtitleIndex === 'number') args.subtitleIndex = subtitleIndex;
  const raw = await invokePluginCommand<unknown>(
    'plugin:modules|select_torrent_files',
    args,
  );
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('invalid torrent selection reply');
  }
  const value = raw as Record<string, unknown>;
  if (typeof value.video_url !== 'string' || value.video_url.length === 0) {
    throw new Error('invalid torrent selection reply');
  }
  return {
    video_url: value.video_url,
    video_name: typeof value.video_name === 'string' ? value.video_name : '',
    video_length:
      typeof value.video_length === 'number' ? value.video_length : 0,
    subtitle_url:
      typeof value.subtitle_url === 'string' && value.subtitle_url.length > 0
        ? value.subtitle_url
        : null,
    subtitle_name:
      typeof value.subtitle_name === 'string' ? value.subtitle_name : null,
    selected_audio_track:
      typeof value.selected_audio_track === 'number'
        ? value.selected_audio_track
        : null,
    selected_subtitle_track:
      typeof value.selected_subtitle_track === 'number'
        ? value.selected_subtitle_track
        : null,
  };
}

/**
 * Remove a torrent from the in-process session.
 *
 * Best-effort by contract: the caller ignores a rejection (the session may
 * already be gone). The plugin deletes the streaming cache it wrote, so a
 * cancelled torrent leaves no partial data behind.
 */
export async function cancelTorrentDirect(id: string): Promise<void> {
  await invokePluginCommand<void>('plugin:modules|cancel_torrent', { id });
}

/**
 * Latch "mpv has drawn its first frame" on the torrent relay's streamer.
 *
 * The playback-critical prefetch gate (head bootstrap / first cluster / tail
 * Cues) keys on this latch, NOT on the relay's playhead mirror — the mirror is
 * the served-byte cursor and flips `> 0` the moment mpv reads the 15 KiB EBML
 * header, long before a frame decodes. Feeding the latch from the native mpv
 * clock tick (the same `time !== null` evidence that raises
 * `nativePictureReady`) is what un-starves the startup reads.
 *
 * Fire-and-forget by contract: callers swallow rejections (a missing plugin or
 * a torrent that is not selected yet must never surface as a UI error). Safe
 * no-op outside Tauri.
 */
export async function notifyTorrentFirstFrame(
  id: string,
  videoIndex: number,
): Promise<void> {
  await invokePluginCommand<void>('plugin:modules|notify_torrent_first_frame', {
    id,
    videoIndex,
  });
}

/**
 * Pre-warm (prefetch) ONE video file of a torrent ahead of playback.
 *
 * Fired as soon as the user ticks a video in the magnet file list, so by the
 * time they press play the first pieces are already local. The plugin aborts
 * any previous warmup for the same torrent and drops its cache, so switching
 * the tick to another video self-corrects with no client bookkeeping.
 *
 * Fire-and-forget by contract: callers swallow rejections (a missing plugin or
 * a torrent that is not ready yet must never surface as a UI error — warmup is
 * a pure optimisation, the real download still happens in
 * [`selectTorrentFilesDirect`]). Safe no-op outside Tauri.
 */
export async function warmupTorrentFileDirect(
  id: string,
  videoIndex: number,
): Promise<void> {
  if (!isTauri()) return;
  await invokePluginCommand<void>('plugin:modules|warmup_torrent_file', {
    id,
    videoIndex,
  });
}

/**
 * Abort a [`warmupTorrentFileDirect`] prefetch and delete what it cached.
 *
 * Fired when the user unticks a video (or leaves the dialog) so a warmup that
 * is no longer wanted stops pulling pieces. Best-effort by contract — callers
 * swallow rejections, and it is a safe no-op outside Tauri.
 */
export async function cancelTorrentWarmupDirect(id: string): Promise<void> {
  if (!isTauri()) return;
  await invokePluginCommand<void>('plugin:modules|cancel_torrent_warmup', {
    id,
  });
}

/* ---------------------------------------------------------------------------
 * mpv native engine (`plugin:mpv`)
 * ---------------------------------------------------------------------------
 * The desktop build ships `plugins/tauri-plugin-mpv`, which drives libmpv
 * in-process as the media renderer for a **local file with an absolute path**
 * (`vo=gpu-next`, native audio, and on Windows `wid=<HWND>` so it paints into
 * the Tauri window). Entei's HTML/CSS controls stay the only control surface
 * (`osc=no` / `osd-level=0`); the HTML `<video>` is muted and kept as the
 * timing/transport shim, while every transport event below is mirrored into
 * the native engine.
 *
 * Relay streams (torrent / YouTube loopback URLs) are deliberately NOT loaded
 * into mpv: mpv owns a native audio output, so attaching it to a stream the
 * HTML element already plays would double every sound.
 *
 * Contract shared by all six wrappers:
 * - outside Tauri (the standalone browser build) they resolve immediately and
 *   never touch the IPC bridge — no throw, no console noise;
 * - a rejection is swallowed: libmpv may be missing on the machine, and a
 *   missing native engine must never break HTML playback.
 * ------------------------------------------------------------------------- */

/**
 * Run one `plugin:mpv` command, best-effort.
 *
 * Deliberately silent on failure: the web layer is the source of truth for
 * playback state, so a missing/erroring mpv is a degraded mirror, not a user
 * facing error.
 */
async function mpvInvoke(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<void> {
  if (!isTauri()) return;
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (typeof invoke !== 'function') return;
  try {
    await tracedInvoke(cmd, args);
  } catch {
    // Native engine unavailable or rejected the command — HTML playback stands.
  }
}

/** Media/container extensions a private local file can carry. */
const MEDIA_EXTENSIONS =
  'mkv|mka|mks|mp4|m4v|webm|mov|avi|wmv|flv|ts|m2ts|mts|flac|opus|mp3|aac|m4a|wav|ogg|srt|ass|ssa|vtt|sup|sub|idx|pgs';

/** One run of characters that can belong to a path or a file name. */
const PATH_RUN = '[^\\s"\'<>|,;()/\\\\]';

/**
 * Path shapes that must never survive into a trace line.
 *
 * `traceError` persists `error.message` (`sanitize()` only redacts secret-like
 * keys and magnet URIs), so an IPC rejection that echoes the argument it was
 * given — `failed to load Z:\Anime\ep01.mkv` — would write the user's private
 * file layout to the 24 h trace file. A caller cannot assume every engine error
 * is path-free, so the message is redacted here, at the one place that knows
 * the command owned a path.
 */
const PATH_LIKE_PATTERNS: readonly RegExp[] = [
  // Windows drive path (`Z:\Anime\ep01.mkv`). The look-behind stops
  // `http://host/x` from reading as the drive path `p:/host/x`.
  /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>|,;)]*/g,
  // UNC share (`\\nas\anime\ep01.mkv`).
  /\\\\[^\s"'<>|,;)]*/g,
  // Home-relative (`~/anime/ep01.mkv`) with at least one directory.
  /(?<![A-Za-z0-9_])~[\\/][^\s"'<>|,;)]*/g,
  // POSIX absolute path with at least one directory (`/mnt/nas/ep01.mkv`).
  /(?<![A-Za-z0-9_:/-])\/(?:[^\s"'<>|,;)\/]+\/)+[^\s"'<>|,;)\/]*/g,
  // POSIX absolute path that sits directly under the root (`/a.mkv`). The rule
  // above requires a directory and would leave that basename visible.
  new RegExp(`(?<![A-Za-z0-9_:/-])/${PATH_RUN}*\\.(?:${MEDIA_EXTENSIONS})\\b`, 'gi'),
  // Relative path with at least one directory (`Anime/ep01.mkv`). The
  // look-behind and the `:`-free run keep a URL tail such as
  // `https://host/a/ep01.mkv` and a scheme like `blob:http:/` out of this rule.
  // The final segment must END in a media extension: without that condition a
  // slash-bearing token that is not a path at all — `cannot open lib/mpv`, or
  // `cannot open ffmpeg: video/mkv codec` — was rewritten to `<path>` and threw
  // away the only diagnostic detail the line carried. `i` keeps an uppercase
  // extension (`Anime/ep01.MKV`) inside the rule; the bare-name rule below
  // cannot catch it because its look-behind rejects the preceding `/`.
  new RegExp(
    `(?<![A-Za-z0-9_:/.\\\\-])(?:[^\\s"'<>|,;()/\\\\:]+/)+${PATH_RUN}*\\.(?:${MEDIA_EXTENSIONS})\\b`,
    'gi',
  ),
];

/**
 * A bare media file name (`ep01.mkv`) that no directory rule above caught.
 *
 * The look-behind is what keeps a URL intact: without it the basename of
 * `https://example.com/ep01.mkv` was rewritten to `<path>`, mangling the one
 * part of a relay/engine URL that makes a trace line diagnosable. A file name
 * that starts a line, or that follows whitespace/quotes/punctuation, still has
 * none of `[A-Za-z0-9_:/.\-]` behind it and IS redacted.
 */
const MEDIA_FILE_NAME = new RegExp(
  `(?<![A-Za-z0-9_:/.\\\\-])${PATH_RUN}*\\.(?:${MEDIA_EXTENSIONS})\\b`,
  'gi',
);

/** Replace every path/file-name shaped run in `text` with `<path>`. */
export function redactLocalPaths(text: string): string {
  let out = text;
  for (const pattern of PATH_LIKE_PATTERNS) out = out.replace(pattern, '<path>');
  return out.replace(MEDIA_FILE_NAME, '<path>');
}

/**
 * Run one `plugin:mpv` command whose arguments describe a PRIVATE local file.
 *
 * `mpv_load` is the one mpv command that must not cross the journal: the
 * journal's `sanitize()` only redacts secret-like keys and deliberately keeps
 * `url`, so a successful load would write `Z:\Anime\…` into the 24 h trace
 * file — the exact opposite of the "a local path never gets persisted"
 * contract above. Success therefore crosses the IPC bridge directly (the same
 * trade `mpvInvokeValue` makes for the 200 ms clock polls); a FAILURE is still
 * journalled, through `traceError`, but the engine's message is path-redacted
 * first ([`redactLocalPaths`]) and the argument list is never included, so no
 * path reaches the file on either outcome.
 */
async function mpvInvokePath(
  cmd: string,
  args: Record<string, unknown>,
): Promise<void> {
  if (!isTauri()) return;
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (typeof invoke !== 'function') return;
  try {
    await invoke(cmd, args);
  } catch (error) {
    // The message stays diagnosable, the path does not: an engine error that
    // echoes its argument is reduced to `ipc invoke failed: failed to load
    // <path>`. Keeping the shape of the failure is what makes a real libmpv
    // report readable in the trace; keeping the literal path is what leaked.
    const message = error instanceof Error ? error.message : String(error);
    traceError('ipc', 'invoke_error', new Error(`ipc invoke failed: ${redactLocalPaths(message)}`), {
      cmd,
    });
  }
}

/* --- Absolute local paths --------------------------------------------------
 * Tauri v2's WebView2 does NOT expose an absolute path on the standard HTML
 * `File` object (tauri-apps/tauri#11156, wry#87), so a `Pilih Media` pick can
 * only reach mpv through Tauri's native drag-drop events
 * (`getCurrentWebview().onDragDropEvent()` and the legacy `tauri://drag-drop`),
 * which carry absolute paths. `file.path` is still honoured for runtimes that
 * expose it. The recorded paths stay in module memory: they are never
 * persisted. `mpv_load` hands its path to the engine WITHOUT crossing the trace
 * journal (see [`mpvInvokePath`]), so an absolute local path never reaches the
 * 24 h trace file either.
 *
 * Note: the libmpv EXTRACTION commands (`mpv-extract-client.ts`) follow the
 * same rule — they call the raw `invoke` rather than `tracedInvoke`, so a path
 * given to `mpv_list_subtitle_tracks` / `mpv_extract_subtitle_cues` never
 * enters the journal either (pinned by `tests/mpv-extract-client.test.ts`).
 * ------------------------------------------------------------------------- */

type FileWithPath = File & { path?: unknown };

/**
 * How long a native drop's absolute paths stay usable for a `File` that has
 * none of its own.
 *
 * 60 s (was 2 s) because the two events are not ordered against each other: the
 * DOM `drop` handler and Tauri's `drag-drop` event race, and a large local file
 * (a 1.4 GB MKV takes seconds to hand over) can push the native event past a
 * 2 s window. A wrong-but-plausible path is far worse than a late one, so the
 * window stays bounded — a `File` resolved against a drop older than this is
 * refused rather than guessed.
 */
export const DROP_PATH_TTL_MS = 60_000;

/**
 * One-shot wait before a dropped `File` re-asks for its absolute path.
 *
 * Tauri's native drag-drop event and the DOM `drop` handler race: the `File`
 * usually reaches us first. This window is the second chance — long enough for
 * the IPC hop and short enough to stay invisible in the selection flow.
 */
export const DROP_PATH_RETRY_MS = 150;

let lastDropPaths: string[] = [];
let lastDropAt = 0;
/**
 * Live subscribers to the native drag-drop events.
 *
 * Player instances can overlap (a route swap mounts the new one before the old
 * one unmounts), and the recorded paths are module state the two of them share.
 * One instance's teardown must therefore not wipe the other's drop, so the
 * cache is cleared only when the LAST subscriber lets go.
 */
let dragDropSubscribers = 0;

/**
 * Normalise one native drop payload into usable absolute paths: strings only,
 * no blanks, no duplicates. Shared by BOTH event sources so they can never
 * disagree about what a drop contained.
 */
export function normalizeDropPaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const paths: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0 || paths.includes(trimmed)) continue;
    paths.push(trimmed);
  }
  return paths;
}

/**
 * Forget the recorded drop.
 *
 * Called when the drop the paths belong to is GONE: an empty `drop` payload, the
 * `enter` of a new drag, or a cancelled drag (`leave` / `tauri://drag-leave`).
 * Leaving the previous paths in place would let them answer a `File` from an
 * unrelated drop for up to the whole TTL.
 */
function clearDropPaths(): void {
  lastDropPaths = [];
  lastDropAt = 0;
}

/** Remember the paths of ONE native drop; an empty payload invalidates it. */
function recordDropPaths(raw: unknown): void {
  const paths = normalizeDropPaths(raw);
  if (paths.length === 0) {
    clearDropPaths();
    return;
  }
  lastDropPaths = paths;
  lastDropAt = Date.now();
}

/**
 * Retire one recorded path once a `File` has been given it.
 *
 * A recorded path answers exactly ONE dropped `File`. Both event sources can
 * miss the `enter` of the next drag (it is a separate event, and a fast second
 * drag has been observed to start before it lands), so without this the still
 * fresh record of drop A would answer the SAME basename dropped again — libmpv
 * opening the previous episode under the new file's name. Consumption makes the
 * record single-shot: the second `File` gets its own native path or nothing,
 * and "nothing" is the safe answer (the `blob:` fallback still plays).
 */
function consumeDropPath(path: string): void {
  const remaining = lastDropPaths.filter((entry) => entry !== path);
  if (remaining.length === lastDropPaths.length) return;
  if (remaining.length === 0) {
    clearDropPaths();
    return;
  }
  lastDropPaths = remaining;
}

/** `decodeURIComponent` that never throws on a malformed `%` tail. */
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Basename of a Windows, UNC or POSIX path (raw and percent-decoded forms). */
function basenameVariants(path: string): string[] {
  const normalized = path.replace(/[\\/]+/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  const decoded = safeDecode(base);
  return decoded === base ? [base] : [base, decoded];
}

/** True when the host OS itself ignores case in file names. */
function isWindowsHost(): boolean {
  if (typeof navigator === 'undefined') return false;
  const platform = navigator.platform ?? '';
  if (/win/i.test(platform)) return true;
  return /windows/i.test(navigator.userAgent ?? '');
}

/**
 * True when this path names a case-insensitive location.
 *
 * Case folding is a property of the filesystem the file LIVES on, so the path
 * itself decides first: a drive-letter path (`Z:\\…`) is always Windows, and a
 * POSIX path (`/mnt/nas/…`) always distinguishes `EP01.mkv` from `ep01.mkv`.
 * Only a bare name (no directory in it) falls back to the host platform.
 */
function isCaseInsensitivePath(path: string): boolean {
  if (/^[A-Za-z]:[\\/]/.test(path) || /^\\\\[^\\/]/.test(path)) return true;
  if (path.includes('/') || path.includes('\\')) return false;
  return isWindowsHost();
}

/** Does this absolute path end in one of `names` (per this path's own casing)? */
function pathMatchesName(
  path: string,
  names: readonly string[],
): boolean {
  const bases = basenameVariants(path);
  if (isCaseInsensitivePath(path)) {
    const lowered = names.map((name) => name.toLowerCase());
    return bases.some((base) => lowered.includes(base.toLowerCase()));
  }
  return bases.some((base) => names.includes(base));
}

/**
 * Pure resolver: pick the absolute path belonging to `file` from a native
 * drop list.
 *
 * - an empty list, or a drop older than [`DROP_PATH_TTL_MS`], resolves nothing
 *   (a stale or never-observed drop must never be guessed at);
 * - a SINGLE basename match wins (case-folded only where that filesystem
 *   does, tolerant of percent-encoding);
 * - NO basename match means `null`, even for a lone dropped path;
 * - TWO OR MORE basename matches mean `null` too: `Z:\A\ep01.mkv` and
 *   `Z:\B\ep01.mkv` dropped together are indistinguishable from a bare
 *   `File.name`, and picking the first one would open the WRONG file in libmpv.
 *   Ambiguity is answered fail-closed (the `blob:` fallback) rather than
 *   guessed.
 *
 * The lone-path shortcut used to be accepted as "a renamed file still gets its
 * real path", and it was wrong: the recorded drop lives for
 * [`DROP_PATH_TTL_MS`] and the DOM `File` and the native event are not ordered,
 * so dropping A and then B inside one second answered B's `File` with A's path
 * (`libmpv` opened the previous file while the UI named the new one). A late
 * native path is recovered by [`resolveDroppedFilePath`]'s retry instead, which
 * only ever accepts a path whose basename matches.
 */
export function matchPhysicalPath(
  file: File,
  paths: readonly string[],
  now: number,
  droppedAt: number,
): string | null {
  if (paths.length === 0 || droppedAt <= 0) return null;
  if (now - droppedAt > DROP_PATH_TTL_MS) return null;
  const names = basenameVariants(file.name);
  const matches = paths.filter((path) => pathMatchesName(path, names));
  // Exactly one owner, or nothing: see the ambiguity rule above. A repeated
  // identical path (only reachable if a caller skips [`normalizeDropPaths`])
  // still collapses to one match only after that dedup, so counting the raw
  // matches is the honest reading of "how many files could this be".
  if (matches.length !== 1) return null;
  return matches[0] ?? null;
}

/**
 * Subscribe to Tauri's native drag-drop paths. Returns an unsubscribe fn.
 * A no-op outside Tauri, so the standalone browser build never loads the
 * event bridge at runtime.
 *
 * Two sources, both normalised through [`recordDropPaths`]:
 * - the official v2 `getCurrentWebview().onDragDropEvent()`, which is scoped to
 *   this webview and is what carries the `drop` paths; and
 * - the legacy global `tauri://drag-drop` listener, kept because it is a
 *   different event target and has been observed to arrive first on Windows.
 *
 * Either one landing is enough — they never disagree about the contents.
 *
 * A drag that starts or is cancelled (`enter` / `leave`, or an empty `paths`
 * payload) CLEARS the cache: the paths recorded by the previous drag must never
 * answer a `File` from this one. `over` is the exception — it fires throughout a
 * drag and can arrive AFTER the drop whose paths it would erase.
 */
export function installTauriDragDropPaths(): () => void {
  if (!isTauri()) return () => {};
  dragDropSubscribers += 1;
  let disposed = false;
  const teardown: Array<() => void> = [];
  const track = (off: () => void): void => {
    if (disposed) off();
    else teardown.push(off);
  };
  void (async () => {
    try {
      const off = await listen<{ paths?: unknown }>(
        'tauri://drag-drop',
        (event) => recordDropPaths(event.payload?.paths),
      );
      track(off);
      // The legacy bridge publishes the start and the cancellation of a drag
      // on their own channels, so both are cleared explicitly. A cancelled
      // legacy drag emits no `drag-drop`, so without these the last drop's
      // paths would stay live for the whole TTL.
      for (const eventName of ['tauri://drag-enter', 'tauri://drag-leave']) {
        const offPhase = await listen(eventName, clearDropPaths);
        track(offPhase);
      }
    } catch {
      // No event bridge (e.g. a bare WebView2 host): `File.path` remains the
      // only resolver, and HTML `blob:` playback keeps working unchanged.
    }
  })();
  void (async () => {
    try {
      const { getCurrentWebview } = await import('@tauri-apps/api/webview');
      const off = await getCurrentWebview().onDragDropEvent((event) => {
        const type = event.payload.type;
        if (type === 'drop') {
          recordDropPaths(event.payload.paths);
          return;
        }
        // ONLY `enter` / `leave` end a drop: they mark the start and the
        // cancellation of a DIFFERENT drag.
        //
        // `over` deliberately does NOT clear. It is a position-only event that
        // fires continuously while a drag moves, and the two sources race: the
        // legacy `tauri://drag-drop` (which carries the paths) has been
        // observed to arrive FIRST, so a single trailing `over` would wipe the
        // paths that just landed and the dropped `File` would lose its absolute
        // path — libmpv then never opens the file. Clearing on `over` is only
        // safe if `over` always precedes the drop of the same drag, which is
        // not guaranteed; not clearing is safe either way, because `enter` of
        // the NEXT drag and every `drop` still reset the cache.
        if (type === 'enter' || type === 'leave') clearDropPaths();
      });
      track(off);
    } catch {
      // Same fallback as above: the legacy listener may still be alive.
    }
  })();
  return () => {
    // Idempotent: React can call one teardown twice (StrictMode re-runs), and a
    // second call must neither unlisten again nor decrement the shared count.
    if (disposed) return;
    disposed = true;
    for (const off of teardown.splice(0)) off();
    dragDropSubscribers = Math.max(0, dragDropSubscribers - 1);
    if (dragDropSubscribers === 0) clearDropPaths();
  };
}

/** Resolve the absolute path of a picked/dropped local `File`, else null. */
export function resolvePhysicalPath(file: File): string | null {
  if (!isTauri()) return null;
  const direct = (file as FileWithPath).path;
  if (typeof direct === 'string' && direct.trim().length > 0) {
    return direct;
  }
  const matched = matchPhysicalPath(file, lastDropPaths, Date.now(), lastDropAt);
  if (matched !== null) consumeDropPath(matched);
  return matched;
}

/** Outcome of [`resolveDroppedFilePath`]. */
export type DroppedFilePath =
  | { status: 'resolved'; path: string }
  | { status: 'missing' }
  /** A newer pick claimed the flow: this one must not select anything. */
  | { status: 'superseded' };

/**
 * Resolve a dropped `File`'s absolute path, giving the native event one short
 * second chance.
 *
 * The DOM `drop` handler and Tauri's drag-drop event are not ordered, so the
 * fast path (the path is already recorded) never waits at all; only a `File`
 * with no path yet waits [`DROP_PATH_RETRY_MS`] and asks once more.
 *
 * `isCurrent` is the caller's supersede check — a NEWER pick that started
 * during the wait wins, and this call answers `superseded` so the caller can
 * bail out without touching state. It is consulted only after an await.
 */
export async function resolveDroppedFilePath(
  file: File,
  options: {
    retryMs?: number;
    isCurrent?: () => boolean;
  } = {},
): Promise<DroppedFilePath> {
  const direct = resolvePhysicalPath(file);
  if (direct !== null) return { status: 'resolved', path: direct };
  // Only Tauri can supply a late path: outside it `File.path` and the drop
  // cache are never populated, so the caller keeps its `blob:` selection.
  if (!isTauri()) return { status: 'missing' };
  await new Promise<void>((resolve) => {
    setTimeout(resolve, options.retryMs ?? DROP_PATH_RETRY_MS);
  });
  if (options.isCurrent && !options.isCurrent()) return { status: 'superseded' };
  const late = resolvePhysicalPath(file);
  return late === null ? { status: 'missing' } : { status: 'resolved', path: late };
}

/** Run one `plugin:mpv` command that returns a value, or null on any failure.
 *
 * `mpv_get_time` / `mpv_get_duration` are polled every 200 ms while mpv is the
 * native renderer, so journalling each call would push ten identical `invoke`
 * rows a second into the trace ring and flush the entries worth reading (the
 * `mpv_load`, `media_select` and error rows) out of it — the same reason the
 * clipboard monitor bypasses the journal. Success therefore crosses the IPC
 * bridge directly; only a FAILURE is journalled, through `traceError`, so a
 * broken native clock still leaves a trace.
 */
async function mpvInvokeValue(cmd: string): Promise<unknown> {
  if (!isTauri()) return null;
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (typeof invoke !== 'function') return null;
  try {
    return await invoke(cmd);
  } catch (error) {
    traceError('ipc', 'invoke_error', error, { cmd });
    return null;
  }
}

/** The native screenshot command is only trusted for the current local file. */
let mpvNativeActive = false;
/** Suppress HTML fallback while a native file is replacing the prior frame. */
let mpvNativeLoading = false;
/** Invalidates a capture if the source changes while its native IPC is pending. */
let mpvCaptureEpoch = 0;

/** Keep screenshot selection aligned with PlayerApp's native-render state. */
export function setMpvNativeActive(active: boolean): void {
  const nextActive = active && isTauri();
  if (nextActive !== mpvNativeActive) mpvCaptureEpoch += 1;
  mpvNativeActive = nextActive;
}

/** Mark the interval in which neither old native nor stale HTML frames are valid. */
export function setMpvNativeLoading(loading: boolean): void {
  const nextLoading = loading && isTauri();
  if (nextLoading !== mpvNativeLoading) mpvCaptureEpoch += 1;
  mpvNativeLoading = nextLoading;
}

/** Capture a JPEG from mpv, surfacing failures so the caller can use canvas. */
export async function mpvScreenshot(
  mode: 'video' | 'subtitles' = 'video',
): Promise<string> {
  if (!isTauri()) throw new Error('tauri runtime unavailable');
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (typeof invoke !== 'function')
    throw new Error('tauri runtime unavailable');
  const result = await tracedInvoke('plugin:mpv|mpv_screenshot', { mode });
  if (
    typeof result !== 'string' ||
    !result.startsWith('data:image/jpeg;base64,')
  ) {
    throw new Error('invalid mpv screenshot reply');
  }
  return result;
}

/**
 * Capture a video frame, preferring the native renderer only while it owns the
 * current media. The canvas path remains the fallback for browser playback,
 * inactive mpv and any native command/decoding failure.
 */
export async function captureVideoFrameDirect(
  video?: HTMLVideoElement | null,
): Promise<ScreenshotResult> {
  const captureEpoch = mpvCaptureEpoch;
  if (isTauri() && mpvNativeLoading) {
    return {
      ok: false,
      error: {
        code: 'VIDEO_UNAVAILABLE',
        message: 'The native video frame is still loading.',
      },
    };
  }
  if (isTauri() && mpvNativeActive) {
    const captureEpoch = mpvCaptureEpoch;
    try {
      const dataUrl = await mpvScreenshot('video');
      const response = await fetch(dataUrl);
      if (!response.ok) throw new Error('failed to decode native screenshot');
      const blob = await response.blob();
      const { constrainScreenshotBlob } =
        await import('@/features/player/screenshot-capture');
      const constrainedBlob = await constrainScreenshotBlob(blob);
      if (
        captureEpoch !== mpvCaptureEpoch ||
        !mpvNativeActive ||
        mpvNativeLoading
      ) {
        return {
          ok: false,
          error: {
            code: 'VIDEO_UNAVAILABLE',
            message: 'The native video source changed during capture.',
          },
        };
      }
      return { ok: true, blob: constrainedBlob };
    } catch {
      // Native capture is best-effort; keep the existing browser route alive.
      if (
        captureEpoch !== mpvCaptureEpoch ||
        !mpvNativeActive ||
        mpvNativeLoading
      ) {
        return {
          ok: false,
          error: {
            code: 'VIDEO_UNAVAILABLE',
            message: 'The native video source changed during capture.',
          },
        };
      }
    }
  }
  const { captureVideoFrameCanvas } =
    await import('@/features/player/screenshot-capture');
  if (
    (isTauri() && mpvNativeLoading) ||
    captureEpoch !== mpvCaptureEpoch
  ) {
    return {
      ok: false,
      error: {
        code: 'VIDEO_UNAVAILABLE',
        message: 'The native video source changed during capture.',
      },
    };
  }
  const result = await captureVideoFrameCanvas(video);
  if (
    (isTauri() && mpvNativeLoading) ||
    captureEpoch !== mpvCaptureEpoch
  ) {
    return {
      ok: false,
      error: {
        code: 'VIDEO_UNAVAILABLE',
        message: 'The native video source changed during capture.',
      },
    };
  }
  return result;
}

/**
 * Native engine position (`time-pos`) in seconds.
 *
 * `null` outside Tauri, when libmpv is missing, or while the engine has no
 * file open. Used only while mpv is the native renderer: WebView2 cannot
 * decode every source libmpv can (HEVC 4:4:4 10-bit, FLAC in MKV), so the
 * element's `timeupdate` may never arrive and the native clock has to drive
 * the subtitles, seek bar and tracker instead.
 */
export async function mpvGetTime(): Promise<number | null> {
  const value = await mpvInvokeValue('plugin:mpv|mpv_get_time');
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Native engine media duration (`duration`) in seconds, or null. */
export async function mpvGetDuration(): Promise<number | null> {
  const value = await mpvInvokeValue('plugin:mpv|mpv_get_duration');
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * The video's real size as the engine reports it (`dwidth` / `dheight`).
 *
 * Returns `{ width: 0, height: 0 }` outside Tauri or while the engine has no
 * video open — the caller polls this only while the size is unknown and treats
 * a zero as "not ready yet", so a missing native half never becomes a failure.
 * Polling (rather than relying on the one-shot `mpv-video-size` event) is what
 * makes the real size land 100% of the time even when the event's listener
 * mounts a tick late.
 */
export async function mpvGetVideoSize(): Promise<{
  width: number;
  height: number;
} | null> {
  if (!isTauri()) return null;
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (typeof invoke !== 'function') return null;
  try {
    const raw = (await invoke('plugin:mpv|mpv_get_video_size')) as {
      width?: unknown;
      height?: unknown;
    } | null;
    const width = typeof raw?.width === 'number' ? raw.width : 0;
    const height = typeof raw?.height === 'number' ? raw.height : 0;
    return { width, height };
  } catch {
    // No native half (or a rejected command): the caller keeps waiting and the
    // `mpv-video-size` event remains the primary path.
    return null;
  }
}

/**
 * True when a Player source URL is something libmpv can resolve by itself.
 *
 * Local file picks reach the Player as `blob:` object URLs. mpv cannot open
 * those, and a failed `loadfile … replace` still clears the engine's current
 * file and track state — so such sources are never mirrored. Relay URLs
 * (`http(s)://`) and absolute file paths (`Z:\Anime\...`, UNC, POSIX) stay
 * eligible; the latter is what a native desktop pick hands to `mpvLoad`.
 */
export function isMpvResolvableSource(url: string): boolean {
  if (!url) return false;
  return !url.startsWith('blob:');
}

/**
 * Load a source into the native engine (`loadfile <url> replace`).
 *
 * The Player hands mpv both absolute local paths (a native desktop pick) and
 * relay URLs (`http(s)://` torrent / YouTube streams served by the companion):
 * on platforms whose WebView cannot decode the source, mpv becomes the only
 * renderer and the HTML element is paused so it never opens a second Range
 * request against the relay. Only `blob:` object URLs are refused — an object
 * URL is never resolvable by mpv, and a failed `loadfile … replace` would
 * still clear the engine's current file and track state.
 */
export async function mpvLoad(url: string): Promise<void> {
  if (!isMpvResolvableSource(url)) return;
  // Not `mpvInvoke`: the argument is the media's absolute path (or its relay
  // URL) and must not be journalled — see [`mpvInvokePath`].
  await mpvInvokePath('plugin:mpv|mpv_load', { url });
}

/** Resume native playback (`pause = no`). */
export async function mpvPlay(): Promise<void> {
  await mpvInvoke('plugin:mpv|mpv_play');
}

/** Pause native playback (`pause = yes`). */
export async function mpvPause(): Promise<void> {
  await mpvInvoke('plugin:mpv|mpv_pause');
}

/**
 * Pre-warm the native engine while `/player/` mounts, ahead of any load.
 *
 * On Android this binds the `:mpv` service and runs libmpv's create/init (the
 * ~180 ms GPU probe) behind the mount so pressing Play starts instantly. The
 * engine comes up with no video output, so warming it early opens no window
 * and draws nothing. On desktop it is a cheap no-op — the engine is created
 * lazily on first use and kept for the process lifetime, so there is no cold
 * start to hide.
 *
 * Best-effort: a missing or refused native half just means the first load pays
 * the cold start as before, which is never worth surfacing to the user.
 */
export async function mpvWarmup(): Promise<void> {
  await mpvInvoke('plugin:mpv|mpv_warmup');
}

/**
 * Tear the native engine down because the player route is being LEFT.
 *
 * Deliberately separate from [`mpvPause`]: pausing keeps the warm `:mpv`
 * process alive so a local↔torrent switch does not re-pay its cold start, while
 * releasing on unmount / pagehide lets `:mpv` destroy libmpv and exit, costing
 * zero battery and memory once the player is gone.
 *
 * Best-effort: outside Tauri, or when the native half is already gone, there is
 * nothing to release and the call resolves without touching anything.
 */
export async function mpvRelease(): Promise<void> {
  await mpvInvoke('plugin:mpv|mpv_release');
}

/**
 * The ONE route-exit sequence, pinned here so it is unit-testable.
 *
 * Leaving `/player/` must call [`mpvRelease`] and NOTHING else. In particular it
 * must never also send `plugin:mpv|mpv_pause`: `mpvRelease` runs synchronously
 * through the bridge while a pause queued behind it lands in a microtask, so the
 * engine would be unbound-and-gone by then and the pause would re-arm a binding
 * (re-starting `:mpv`) purely to pause a process that is already being torn
 * down. That is the exact re-bind bug this helper exists to prevent, so the
 * release path is kept to a single command and callers cannot accidentally add a
 * pause back in.
 */
export async function leavePlayerMpv(): Promise<void> {
  await mpvRelease();
}

/** Absolute seek in seconds; non-finite targets are dropped before the IPC. */
export async function mpvSeek(seconds: number): Promise<void> {
  if (!Number.isFinite(seconds)) return;
  await mpvInvoke('plugin:mpv|mpv_seek', { seconds });
}

/**
 * Subtitle offset in seconds (negative = earlier). Decimal precision is kept
 * as-is: the plugin formats it for `sub-delay` without rounding here.
 */
export async function mpvSetSubDelay(seconds: number): Promise<void> {
  if (!Number.isFinite(seconds)) return;
  await mpvInvoke('plugin:mpv|mpv_set_sub_delay', { seconds });
}

/**
 * Hand the active subtitle to the engine so Android's mpv draws it itself.
 *
 * Android-only on purpose: one WebView cannot place its subtitle DOM between
 * the video surface and its own controls, so the engine owns the text there
 * (see `features/player/native-subtitle.ts`). Desktop keeps the web overlay,
 * where the plugin rejects this command instead of stacking a second copy of
 * the cues under the first.
 *
 * An empty `content` clears: the engine drops the external track and stops
 * drawing text.
 */
export async function mpvSubAddNative(
  content: string,
  format: NativeSubtitleFormat,
): Promise<void> {
  await mpvInvoke('plugin:mpv|mpv_sub_add', { content, format });
}

/**
 * Select the audio/subtitle track by mpv track id (`aid` / `sid`).
 *
 * An absent or empty value is sent as `null` so the plugin leaves that track
 * untouched (it skips `None`), which keeps the engine's auto-selection intact
 * when only one of the two is known.
 *
 * Note: the Player currently loads only local files into mpv and never switches
 * their tracks, so this wrapper has no call site in the app. It stays part of
 * the plugin's command surface (and its contract test) for a future native
 * relay path.
 */
export async function mpvSetTracks(
  aid?: string | null,
  sid?: string | null,
): Promise<void> {
  await mpvInvoke('plugin:mpv|mpv_set_tracks', {
    aid: aid || null,
    sid: sid || null,
  });
}

/**
 * Move and resize the native video surface so the picture matches the HTML
 * media frame.
 *
 * The rectangle is in physical pixels relative to the Tauri window's client
 * area (the page multiplies its CSS-pixel rect by `devicePixelRatio`). The
 * plugin takes integers, so the values are rounded here: a fractional
 * argument is rejected by the IPC deserializer and the surface would then
 * silently stay where it was.
 *
 * A rectangle without area is a valid request — the media frame is gone (no
 * media, immersive mode exited), so the surface must be hidden instead of
 * resized to nothing. Values the plugin rejects anyway (a non-finite number
 * or a negative width/height) are dropped before the IPC call.
 */
export async function mpvSetBounds(
  x: number,
  y: number,
  width: number,
  height: number,
): Promise<void> {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  if (!Number.isFinite(width) || !Number.isFinite(height)) return;
  if (width < 0 || height < 0) return;
  await mpvInvoke('plugin:mpv|mpv_set_bounds', {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  });
}

/* ---------------------------------------------------------------------------
 * Native subtitle engine (`plugin:subtitles`)
 * ---------------------------------------------------------------------------
 * The desktop build ships `plugins/tauri-plugin-subtitles`, a line-by-line
 * Rust port of the three TypeScript helpers that used to run on the browser
 * main thread:
 *
 * - `subtitles_parse(content, format)` — SRT / VTT / ASS parsing.
 * - `subtitles_parse_filename(name)` — media file name → `{ title, episode }`.
 * - `subtitles_estimate_lazy_sync(refCues, driftCues)` — LazySync offset.
 *
 * Inside Tauri the work runs on Rust's blocking thread pool (1–2 ms for a
 * 3 000-cue file) instead of the webview's JavaScript thread; outside Tauri
 * (the standalone browser build) the wrappers fall back to the TypeScript
 * implementation, so both builds keep the same behaviour.
 *
 * Every wrapper is fail-soft: a missing plugin, a rejected command or a
 * malformed reply falls back to the TypeScript path instead of breaking the
 * player. The plugin's replies are validated before they reach the UI, so a
 * broken native build degrades to "slow but correct" rather than to wrong
 * cues.
 * ------------------------------------------------------------------------- */

/**
 * Run one `plugin:subtitles` command.
 *
 * Unlike the mpv wrappers this REJECTS on failure: the caller has to see the
 * error to fall back to the TypeScript implementation.
 */
async function invokeSubtitlesPlugin(
  cmd: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (typeof invoke !== 'function') {
    throw new Error('tauri runtime unavailable');
  }
  // Traced: the journal records the command, its duration and its outcome.
  return tracedInvoke(cmd, args);
}

/** Shape check for one cue of a native parse result. */
function normalizeSubtitleCue(raw: unknown): SubtitleCue | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const { id, start, end, text } = value;
  if (typeof id !== 'number' || !Number.isFinite(id)) return null;
  if (typeof start !== 'number' || !Number.isFinite(start)) return null;
  if (typeof end !== 'number' || !Number.isFinite(end)) return null;
  if (typeof text !== 'string') return null;
  return { id, start, end, text };
}

/** Shape check for one validation error of a native parse result. */
function normalizeSubtitleError(raw: unknown): SubtitleError | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const { line, message } = value;
  if (typeof line !== 'number' || !Number.isFinite(line)) return null;
  if (typeof message !== 'string') return null;
  return { line, message };
}

/**
 * Shape check for the whole native parse result.
 *
 * Returns null when the reply does not match the contract — the caller then
 * uses the TypeScript parser instead of rendering half-parsed cues.
 */
function normalizeSubtitleParseResult(
  raw: unknown,
): SubtitleParseResult | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const { cues, errors, format } = value;
  if (!Array.isArray(cues) || !Array.isArray(errors)) return null;
  if (
    format !== null &&
    format !== 'srt' &&
    format !== 'vtt' &&
    format !== 'ass'
  ) {
    return null;
  }
  const parsedCues: SubtitleCue[] = [];
  for (const entry of cues) {
    const cue = normalizeSubtitleCue(entry);
    if (!cue) return null;
    parsedCues.push(cue);
  }
  const parsedErrors: SubtitleError[] = [];
  for (const entry of errors) {
    const error = normalizeSubtitleError(entry);
    if (!error) return null;
    parsedErrors.push(error);
  }
  return { cues: parsedCues, errors: parsedErrors, format };
}

/** Shape check for the native `{ title, episode }` reply. */
function normalizeParsedMediaName(raw: unknown): ParsedMediaName | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const { title, episode } = value;
  if (typeof title !== 'string') return null;
  if (
    episode !== null &&
    episode !== undefined &&
    typeof episode !== 'number'
  ) {
    return null;
  }
  return {
    title,
    episode:
      typeof episode === 'number' && Number.isFinite(episode) ? episode : null,
  };
}

/**
 * Parse a subtitle file (SRT / VTT / ASS) through the native plugin.
 *
 * Inside Tauri the parse runs on Rust's blocking pool; outside Tauri — or
 * when the plugin is missing / rejects / answers with a malformed reply — the
 * TypeScript parser takes over and produces the same cues.
 *
 * `format` is an optional hint (`srt` / `vtt` / `ass`) that overrides the
 * auto-detection. Note: the TypeScript fallback always auto-detects, so a
 * hint only takes effect on the native path.
 */
export async function parseSubtitleDirect(
  content: string,
  format?: string | null,
): Promise<SubtitleParseResult> {
  if (isTauri()) {
    try {
      const raw = await invokeSubtitlesPlugin(
        'plugin:subtitles|subtitles_parse',
        { content, format: format ?? null },
      );
      const parsed = normalizeSubtitleParseResult(raw);
      if (parsed) {
        return { ...parsed, cues: mergeRollingCues(parsed.cues) };
      }
    } catch {
      // Native parser unavailable — the TypeScript parser takes over.
    }
  }
  return parseSubtitle(content);
}

/**
 * Extract `{ title, episode }` from a media file name through the native
 * plugin, falling back to the TypeScript parser outside Tauri.
 */
export async function parseMediaFilenameDirect(
  filename: string,
): Promise<ParsedMediaName> {
  if (isTauri()) {
    try {
      const raw = await invokeSubtitlesPlugin(
        'plugin:subtitles|subtitles_parse_filename',
        { name: filename },
      );
      const parsed = normalizeParsedMediaName(raw);
      if (parsed) return parsed;
    } catch {
      // Native parser unavailable — the TypeScript parser takes over.
    }
  }
  return parseMediaFileName(filename);
}

/**
 * Estimate the LazySync offset (reference − drift) between two subtitle
 * tracks, in **milliseconds**.
 *
 * The plugin reports the offset in seconds (the same unit as
 * `SubtitleCue.start`), so the value is converted here: the web layer works
 * in milliseconds (`LAZY_SYNC_MIN_OFFSET_MS`, `shiftCuesByOffset`).
 *
 * `null` means "no trustworthy estimate" (fail-closed) — the native estimator
 * refuses in the same situations as the TypeScript one (empty track, bimodal
 * split, offset beyond one hour).
 *
 * Note: the native path reports an offset below 100 ms as exactly 0 ms
 * ("already in sync"), while the TypeScript path reports the raw median.
 * Both stay below `LAZY_SYNC_MIN_OFFSET_MS`, so the Player treats them the
 * same way.
 */
export async function estimateLazySyncOffsetDirect(
  refCues: readonly SubtitleCue[],
  driftCues: readonly SubtitleCue[],
): Promise<number | null> {
  if (isTauri()) {
    try {
      const raw = await invokeSubtitlesPlugin(
        'plugin:subtitles|subtitles_estimate_lazy_sync',
        {
          refCues: refCues.map((cue) => ({
            id: cue.id,
            start: cue.start,
            end: cue.end,
            text: cue.text,
          })),
          driftCues: driftCues.map((cue) => ({
            id: cue.id,
            start: cue.start,
            end: cue.end,
            text: cue.text,
          })),
        },
      );
      // `null` is the plugin's fail-closed answer: no estimate at all.
      if (raw === null || raw === undefined) return null;
      if (typeof raw === 'number' && Number.isFinite(raw)) {
        // Seconds → milliseconds (the web layer's unit).
        return Math.round(raw * 1000);
      }
      // Unexpected reply shape → the TypeScript estimator takes over.
    } catch {
      // Native estimator unavailable — the TypeScript estimator takes over.
    }
  }
  // The TypeScript estimator takes (drift, ref) — the opposite order of the
  // native command, which takes (ref, drift).
  return estimateMedianOffset(driftCues, refCues)?.offsetMs ?? null;
}

/* ---------------------------------------------------------------------------
 * Embedded SQLite database (`plugin:database`)
 * ---------------------------------------------------------------------------
 * The desktop build ships `plugins/tauri-plugin-database`: a single embedded
 * SQLite file (`entei.db`) that is the source of truth for user data (timeline
 * posts + replies, watch history + sessions, mining archive, profile, and a
 * generic key/value store) on desktop. The standalone browser build has no
 * Tauri runtime and keeps its existing IndexedDB / localStorage stores; the
 * callers branch on `isTauri()` and every wrapper here REJECTS outside Tauri
 * (never a silent no-op) so the caller's fallback runs unchanged.
 *
 * All commands go through `tracedInvoke`. Database args carry user content
 * (post text, mined sentences, titles) — not credentials, tokens or URLs — so
 * the trace sanitizer's default clipping is the right treatment and none of the
 * magnet/URL redaction the torrent / yt-dlp wrappers rely on is needed here.
 * ------------------------------------------------------------------------- */

/** Mirror of the plugin's `TimelinePost` (serde camelCase). */
export interface DbTimelinePost {
  id: string;
  authorHandle: string;
  authorName: string;
  authorAvatar: string;
  content: string;
  /** Epoch milliseconds. */
  createdAt: number;
  likes: number;
  likedByMe: boolean;
  replyCount: number;
  parentId: string | null;
  authorId?: string | null;
  wireId?: string | null;
  commentsEnabled?: boolean;
  deletedAt?: number | null;
}

/** Input for `dbCreateTimelinePost` (the Rust side owns `id` / counters). */
export interface DbTimelinePostInput {
  authorHandle: string;
  authorName: string;
  authorAvatar: string;
  content: string;
  createdAt: number;
  parentId: string | null;
  authorId?: string | null;
  wireId?: string | null;
  commentsEnabled?: boolean;
}

/** Mirror of the plugin's `WatchHistoryItem` / `WatchHistoryInput`. */
export interface DbWatchHistoryItem {
  mediaId: string;
  title: string;
  titleNative: string | null;
  episode: number | null;
  source: string;
  watchedAt: number;
  duration: number | null;
  position: number | null;
  posterUrl: string | null;
  posterStatus: string | null;
  anilistId: number | null;
  /** TMDB ids are numeric; SQLite stores the integer (the web layer keeps a string). */
  tmdbId: number | null;
}

/** Input for `dbUpsertWatchHistory`, keyed by `mediaId`. */
export type DbWatchHistoryInput = DbWatchHistoryItem;

/** Mirror of the plugin's `WatchSessionItem`. */
export interface DbWatchSessionItem {
  id: string;
  mediaId: string;
  title: string;
  startTime: number;
  endTime: number;
  duration: number;
  cuesMined: number;
  minedSentences: string[];
}

/** Input for `dbSaveWatchSession`. `id` pins a stable per-sit-down identity. */
export interface DbWatchSessionInput {
  id?: string | null;
  mediaId: string;
  title: string;
  startTime: number;
  endTime: number;
  duration: number;
  cuesMined: number;
  minedSentences: string[];
}

/** Mirror of the plugin's `MiningArchiveItem`. */
export interface DbMiningArchiveItem {
  id: string;
  mediaFilename: string;
  createdAt: number;
  sentence: string;
  word: string | null;
  rangeStart: number | null;
  rangeEnd: number | null;
}

/** Input for `dbSaveMiningCard` (the Rust side owns `id`). */
export interface DbMiningArchiveInput {
  mediaFilename: string;
  createdAt: number;
  sentence: string;
  word: string | null;
  rangeStart: number | null;
  rangeEnd: number | null;
}

/** Mirror of the plugin's `UserProfile` / `UserProfileInput`. */
export interface DbUserProfile {
  handle: string;
  displayName: string;
  bio: string | null;
  avatarUrl: string | null;
  updatedAt: number;
  revision?: number;
  authorId?: string | null;
}

/** Delivery states stored in `timeline_outbox.state`. */
export type DbOutboxState =
  | 'pending'
  | 'sent'
  | 'stored'
  | 'failed_permanent';

/** Mirror of the plugin's `OutboxRow` (serde camelCase). */
export interface DbOutboxRow {
  recordId: string;
  wireId: string | null;
  kind: string;
  authorId: string;
  targetDay: string;
  payloadJson: string;
  state: DbOutboxState;
  attempts: number;
  lastError: string | null;
  nextRetryAt: number;
  createdAt: number;
}

/** Mirror of the plugin's `TimelineTombstoneRow` (serde camelCase). */
export interface DbTimelineTombstoneRow {
  recordId: string;
  wireId: string | null;
  authorId: string;
  deletedAt: number;
  published: boolean;
}

/** Mirror of the plugin's `TimelineLikeRow` (serde camelCase). */
export interface DbTimelineLikeRow {
  targetWireId: string;
  authorId: string;
  createdAt: number;
}

/** Mirror of the plugin's `WireIdMapRow` (serde camelCase). */
export interface DbWireIdMapRow {
  localId: string;
  wireId: string;
  authorId: string | null;
  updatedAt: number;
}

/**
 * One cached Freenet profile (docs `FREENET_SOCIAL_TIMELINE.md` §10.5).
 *
 * `version` is the profile contract's monotonic revision and `fetchedAt` the
 * freshness stamp the cache uses to decide whether to GET again. The `avatar`
 * column is written but NOT read here: projecting it would ship a 64 KiB byte
 * array as JSON on every cache lookup, so the renderer asks for it separately
 * through [`DbFreenetProfileAvatarRow`].
 */
export interface DbFreenetProfileRow {
  authorId: string;
  version: number;
  handle: string;
  displayName: string;
  bio: string;
  avatarMime: string;
  fetchedAt: number;
}

/**
 * One cached avatar (docs §10.7 ③).
 *
 * A separate projection from [`DbFreenetProfileRow`] on purpose: this is the
 * only field that is expensive to ship, so only the renderer that draws
 * avatars pays for it. `version` is the contract revision the bytes belong to
 * — the renderer's object-URL cache key.
 */
export interface DbFreenetProfileAvatarRow {
  authorId: string;
  version: number;
  avatarMime: string;
  /** The stored bytes, re-encoded as the wire's base64 form. */
  avatarBase64: string;
}

/** Input for `dbUpsertFreenetProfile` (the avatar as the wire's base64 text). */
export interface DbFreenetProfileInput {
  authorId: string;
  version: number;
  handle: string;
  displayName: string;
  bio: string;
  avatarMime: string;
  avatarBase64: string | null;
  fetchedAt: number;
}

/** Input for `dbUpsertProfile`. */
export type DbUserProfileInput = DbUserProfile;

/** One key/value pair of the generic settings store. */
export interface DbKvEntry {
  key: string;
  value: string;
}

/** Batch payload for the one-shot `dbMigrateV1` import. */
export interface DbMigrationPayloadV1 {
  posts: DbTimelinePost[];
  watchHistory: DbWatchHistoryItem[];
  watchSessions: DbWatchSessionItem[];
  miningArchive: DbMiningArchiveItem[];
  profile: DbUserProfile | null;
  kv: DbKvEntry[];
}

/** Run one `plugin:database` command; rejects outside Tauri. */
async function invokeDatabaseCommand<T>(
  command: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  if (!isTauri()) throw new Error('tauri runtime unavailable');
  return (await tracedInvoke(`plugin:database|${command}`, args)) as T;
}

/**
 * Build an args object dropping `undefined` entries only. Tauri passes command
 * arguments verbatim: unknown keys are ignored and a missing `Option<T>` is
 * read as `None`, so callers must supply the exact camelCase Rust parameter
 * names (a snake_case key silently becomes `None`).
 */
function withDefinedArgs(
  entries: ReadonlyArray<readonly [string, unknown]>,
): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    if (value !== undefined) args[key] = value;
  }
  return args;
}

/** List top-level posts (newest first) or, with `parentId`, that post's replies. */
export function dbGetTimelinePosts(
  opts: {
    limit?: number;
    offset?: number;
    parentId?: string | null;
    beforeCreatedAt?: number;
    beforeId?: string;
  } = {},
): Promise<DbTimelinePost[]> {
  return invokeDatabaseCommand<DbTimelinePost[]>(
    'db_get_timeline_posts',
    withDefinedArgs([
      ['limit', opts.limit],
      ['offset', opts.offset],
      ['parentId', opts.parentId ?? undefined],
      ['beforeCreatedAt', opts.beforeCreatedAt],
      ['beforeId', opts.beforeId],
    ]),
  );
}

/** Create a post or reply; the plugin generates and returns the row with its id. */
export function dbCreateTimelinePost(
  post: DbTimelinePostInput,
): Promise<DbTimelinePost> {
  return invokeDatabaseCommand<DbTimelinePost>('db_create_timeline_post', {
    post,
  });
}

/** Toggle the caller's like on one post and return the updated row. */
export function dbToggleLikePost(id: string): Promise<DbTimelinePost> {
  return invokeDatabaseCommand<DbTimelinePost>('db_toggle_like_post', { id });
}

/** Read watch history newest-first. */
export function dbGetWatchHistory(
  opts: { limit?: number; offset?: number } = {},
): Promise<DbWatchHistoryItem[]> {
  const args: Record<string, unknown> = {};
  if (opts.limit !== undefined) args.limit = opts.limit;
  if (opts.offset !== undefined) args.offset = opts.offset;
  return invokeDatabaseCommand<DbWatchHistoryItem[]>(
    'db_get_watch_history',
    args,
  );
}

/** Insert or update one watch-history entry keyed by `mediaId`. */
export function dbUpsertWatchHistory(
  item: DbWatchHistoryInput,
): Promise<void> {
  return invokeDatabaseCommand<void>('db_upsert_watch_history', { item });
}

/** Read watch sessions, optionally filtered to one media, newest first. */
export function dbGetWatchSessions(
  mediaId?: string | null,
): Promise<DbWatchSessionItem[]> {
  return invokeDatabaseCommand<DbWatchSessionItem[]>(
    'db_get_watch_sessions',
    mediaId ? { mediaId } : {},
  );
}

/** Persist or update a viewing session (upserts on a stable `id` when given). */
export function dbSaveWatchSession(session: DbWatchSessionInput): Promise<void> {
  return invokeDatabaseCommand<void>('db_save_watch_session', { session });
}

/** Read the mining archive newest-first. */
export function dbGetMiningArchive(
  opts: { limit?: number; offset?: number } = {},
): Promise<DbMiningArchiveItem[]> {
  const args: Record<string, unknown> = {};
  if (opts.limit !== undefined) args.limit = opts.limit;
  if (opts.offset !== undefined) args.offset = opts.offset;
  return invokeDatabaseCommand<DbMiningArchiveItem[]>(
    'db_get_mining_archive',
    args,
  );
}

/** Append one mined card to the archive. */
export function dbSaveMiningCard(card: DbMiningArchiveInput): Promise<void> {
  return invokeDatabaseCommand<void>('db_save_mining_card', { card });
}

/** Read the single-user profile row, or null when none exists yet. */
export function dbGetProfile(): Promise<DbUserProfile | null> {
  return invokeDatabaseCommand<DbUserProfile | null>('db_get_profile', {});
}

/** Upsert the single-user profile row. */
export function dbUpsertProfile(
  profile: DbUserProfileInput,
  allowEmptyOverwrite?: boolean,
  authorId?: string,
): Promise<DbUserProfile> {
  return invokeDatabaseCommand<DbUserProfile>(
    'db_upsert_profile',
    withDefinedArgs([
      ['profile', profile],
      ['allowEmptyOverwrite', allowEmptyOverwrite],
      ['authorId', authorId],
    ]),
  );
}

/** Read one key from the generic key/value store (null when absent). */
export function dbKvGet(key: string): Promise<string | null> {
  return invokeDatabaseCommand<string | null>('db_kv_get', { key });
}

/** Write one key to the generic key/value store. */
export function dbKvSet(key: string, value: string): Promise<void> {
  return invokeDatabaseCommand<void>('db_kv_set', { key, value });
}

/** Cached profiles for `authorIds` (unknown ids are simply absent). */
export function dbGetFreenetProfiles(
  authorIds: string[],
): Promise<DbFreenetProfileRow[]> {
  return invokeDatabaseCommand<DbFreenetProfileRow[]>('db_get_freenet_profiles', {
    authorIds,
  });
}

/** Store one fetched profile (the avatar is decoded to bytes in SQLite). */
export function dbUpsertFreenetProfile(
  profile: DbFreenetProfileInput,
): Promise<DbFreenetProfileRow> {
  return invokeDatabaseCommand<DbFreenetProfileRow>('db_upsert_freenet_profile', {
    profile,
  });
}

/**
 * Cached avatars for `authorIds` (docs §10.7 ③).
 *
 * Authors without a shared avatar are absent rather than empty, which the
 * renderer shows as the default picture.
 */
export function dbGetFreenetProfileAvatars(
  authorIds: string[],
): Promise<DbFreenetProfileAvatarRow[]> {
  return invokeDatabaseCommand<DbFreenetProfileAvatarRow[]>(
    'db_get_freenet_profile_avatars',
    { authorIds },
  );
}

/** One-shot batch import of the browser-exported data (single transaction). */
export function dbMigrateV1(payload: DbMigrationPayloadV1): Promise<void> {
  return invokeDatabaseCommand<void>('db_migrate_v1', { payload });
}

/* --- Send queue (`timeline_outbox`) --------------------------------------- */

/** Enqueue one outbound record idempotently (same semantics as `outbox_enqueue`). */
export function dbOutboxEnqueue(input: {
  recordId: string;
  wireId?: string | null;
  kind: string;
  authorId: string;
  targetDay: string;
  payloadJson: string;
  createdAt?: number;
}): Promise<DbOutboxRow> {
  return invokeDatabaseCommand<DbOutboxRow>(
    'db_outbox_enqueue',
    withDefinedArgs([
      ['recordId', input.recordId],
      ['wireId', input.wireId],
      ['kind', input.kind],
      ['authorId', input.authorId],
      ['targetDay', input.targetDay],
      ['payloadJson', input.payloadJson],
      ['createdAt', input.createdAt],
    ]),
  );
}

/** List outbox rows in queue order (oldest first). */
export function dbOutboxList(
  opts: {
    authorId?: string;
    includeFailedPermanent?: boolean;
    dueBefore?: number;
    limit?: number;
  } = {},
): Promise<DbOutboxRow[]> {
  return invokeDatabaseCommand<DbOutboxRow[]>(
    'db_outbox_list',
    withDefinedArgs([
      ['authorId', opts.authorId],
      ['includeFailedPermanent', opts.includeFailedPermanent],
      ['dueBefore', opts.dueBefore],
      ['limit', opts.limit],
    ]),
  );
}

/** Update one outbox row's delivery state. */
export function dbOutboxUpdateState(input: {
  recordId: string;
  state: DbOutboxState;
  attempts: number;
  lastError?: string | null;
  nextRetryAt: number;
}): Promise<DbOutboxRow> {
  return invokeDatabaseCommand<DbOutboxRow>(
    'db_outbox_update_state',
    withDefinedArgs([
      ['recordId', input.recordId],
      ['state', input.state],
      ['attempts', input.attempts],
      ['lastError', input.lastError],
      ['nextRetryAt', input.nextRetryAt],
    ]),
  );
}

/** Remove one outbox row; resolves `true` when a row was deleted. */
export function dbOutboxRemove(recordId: string): Promise<boolean> {
  return invokeDatabaseCommand<boolean>('db_outbox_remove', { recordId });
}

/** Cancel every unsent outbox row targeting `targetId` (record id or wire id). */
export function dbOutboxCancelByTarget(
  targetId: string,
  kinds?: string[],
): Promise<number> {
  return invokeDatabaseCommand<number>(
    'db_outbox_cancel_by_target',
    withDefinedArgs([
      ['targetId', targetId],
      ['kinds', kinds],
    ]),
  );
}

/* --- Delete ledger (`timeline_tombstones`) -------------------------------- */

/** Atomically soft-delete a post/reply, write a tombstone, cancel unsent outbox. */
export function dbDeleteTimelineEntry(input: {
  recordId: string;
  wireId?: string | null;
  authorId: string;
  deletedAt?: number;
}): Promise<DbTimelineTombstoneRow> {
  return invokeDatabaseCommand<DbTimelineTombstoneRow>(
    'db_delete_timeline_entry',
    withDefinedArgs([
      ['recordId', input.recordId],
      ['wireId', input.wireId],
      ['authorId', input.authorId],
      ['deletedAt', input.deletedAt],
    ]),
  );
}

/** Mark a tombstone as published to the network. */
export function dbMarkTombstonePublished(
  recordId: string,
): Promise<DbTimelineTombstoneRow> {
  return invokeDatabaseCommand<DbTimelineTombstoneRow>(
    'db_mark_tombstone_published',
    { recordId },
  );
}

/** Roll back an unpublished tombstone owned by `authorId` (restores the row). */
export function dbRollbackTombstone(
  recordId: string,
  authorId: string,
): Promise<boolean> {
  return invokeDatabaseCommand<boolean>('db_rollback_tombstone', {
    recordId,
    authorId,
  });
}

/** List tombstones (newest deletion first), optionally filtered by author. */
export function dbListTimelineTombstones(
  authorId?: string | null,
): Promise<DbTimelineTombstoneRow[]> {
  return invokeDatabaseCommand<DbTimelineTombstoneRow[]>(
    'db_list_timeline_tombstones',
    withDefinedArgs([['authorId', authorId ?? undefined]]),
  );
}

/* --- Normalized likes (`timeline_likes`) ---------------------------------- */

/** Idempotent like insert (re-liking never overwrites the original `createdAt`). */
export function dbUpsertTimelineLike(input: {
  targetWireId: string;
  authorId: string;
  createdAt?: number;
}): Promise<DbTimelineLikeRow> {
  return invokeDatabaseCommand<DbTimelineLikeRow>(
    'db_upsert_timeline_like',
    withDefinedArgs([
      ['targetWireId', input.targetWireId],
      ['authorId', input.authorId],
      ['createdAt', input.createdAt],
    ]),
  );
}

/** List normalized likes, optionally filtered by author and/or target wire ids. */
export function dbListTimelineLikes(
  opts: { authorId?: string; targetWireIds?: readonly string[] } = {},
): Promise<DbTimelineLikeRow[]> {
  // De-duplicate the id filter before it crosses IPC: a long feed page repeats
  // ids and would otherwise waste bind slots (SQLite caps parameters at 999).
  const targetWireIds =
    opts.targetWireIds === undefined
      ? undefined
      : Array.from(new Set(opts.targetWireIds));
  return invokeDatabaseCommand<DbTimelineLikeRow[]>(
    'db_list_timeline_likes',
    withDefinedArgs([
      ['authorId', opts.authorId],
      ['targetWireIds', targetWireIds],
    ]),
  );
}

/* --- Local id ↔ wire id map (`wire_id_map`) ------------------------------- */

/** List the local-id ↔ wire-id correspondence table, most recently updated first. */
export function dbGetWireIdMap(limit?: number): Promise<DbWireIdMapRow[]> {
  return invokeDatabaseCommand<DbWireIdMapRow[]>(
    'db_get_wire_id_map',
    withDefinedArgs([['limit', limit]]),
  );
}

/** Upsert one local-id ↔ wire-id mapping. */
export function dbUpsertWireIdMap(
  localId: string,
  wireId: string,
  authorId?: string | null,
): Promise<DbWireIdMapRow> {
  return invokeDatabaseCommand<DbWireIdMapRow>(
    'db_upsert_wire_id_map',
    withDefinedArgs([
      ['localId', localId],
      ['wireId', wireId],
      ['authorId', authorId ?? undefined],
    ]),
  );
}

/**
 * Dynamically toggle the webview background between opaque (default) and fully
 * transparent. Windows WebView2 only honours alpha 0 as transparent; every other
 * alpha is forced opaque by wry. Paired with the Tauri window's `transparent:
 * false` default so only the native-video surface lets libmpv's child HWND show
 * through — the rest of the app keeps an opaque shell.
 *
 * Rejects outside Tauri, like `openExternalUrlDirect`'s native branch: the
 * caller (PlayerApp) treats any failure as a cosmetic no-op.
 */
export async function setWebviewTransparent(transparent: boolean): Promise<void> {
  await tracedInvoke('set_webview_transparent', { transparent });
}

/**
 * Open an external URL in the user's default system browser.
 * Outside Tauri, falls back to `window.open(url, '_blank', 'noopener,noreferrer')`.
 */
export async function openExternalUrlDirect(url: string): Promise<void> {
  if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) {
    return;
  }
  if (!isTauri()) {
    if (typeof window !== 'undefined') {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
    return;
  }
  await tracedInvoke('open_external_url', { url });
}

/**
 * Race a promise with an AbortSignal so desktop Tauri IPC calls abort
 * consistently with web fetch callers when a request is cancelled.
 */
export function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };
    signal.addEventListener('abort', onAbort);
    promise.then(
      (res) => {
        cleanup();
        resolve(res);
      },
      (err) => {
        cleanup();
        reject(err);
      },
    );
  });
}
