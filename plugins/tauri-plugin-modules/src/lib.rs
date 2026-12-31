//! Unified native Entei Modules plugin.
//!
//! Consolidates all external communication and media/dictionary modules under
//! a single Tauri plugin (`tauri-plugin-modules`):
//!
//! - `clipboard` (`modules_clipboard_read_text`)
//! - `fetch` (`modules_fetch_text`) — native cross-origin GET the webview's
//!   `fetch` cannot make (no CORS headers on the target)
//! - `file` (`modules_write_text_file`) — the write half of the OS save dialog:
//!   the renderer picks a path, this writes it
//! - `jimaku` (`modules_jimaku_*`)
//! - `nadeshiko` (`modules_nadeshiko_*`)
//! - `yomitan` (`yomitan_*`)
//! - `torrent` (`add_torrent`, `get_torrent_status`, `select_torrent_files`, `inspect_torrent_tracks`, `cancel_torrent`)
//! - `ytdlp` (`get_video_info`, `stream_youtube`)
//! - `ankidroid` (`modules_ankidroid_request`, `modules_ankidroid_check_connection`) —
//!   Android-only transport to AnkiDroid's ContentProvider; the desktop build
//!   answers "only available on Android" and keeps using `tauri-plugin-anki`
//! - `apkg` (`modules_download_apkg`, `modules_open_apkg`) — the DenChou note-type
//!   installer: fetch a release `.apkg` into the app cache, then hand it to the
//!   platform's Anki (AnkiConnect `importPackage` on desktop, AnkiDroid's import
//!   screen on Android)

pub mod ankidroid;
pub mod clipboard;
pub mod fetch;
pub mod jimaku;
pub mod nadeshiko;
pub mod torrent;
pub mod yomitan;
pub mod yomitan_autodownload;
pub mod ytdlp;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::plugin::{Builder, TauriPlugin};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

pub use jimaku::{JimakuEntry, JimakuError, JimakuErrorKind, JimakuFile, JimakuResult};
pub use nadeshiko::{
    NadeshikoContextOptions, NadeshikoError, NadeshikoErrorKind, NadeshikoQuota,
    NadeshikoSearchOptions, NadeshikoSearchPage, NadeshikoSegment, NadeshikoSegmentContextResponse,
    NadeshikoSegmentUrls, NadeshikoUser, NadeshikoUserMe,
};
pub use torrent::{AddTorrentResult, SelectedTorrentFiles, TorrentFile, TorrentStatus};
pub use yomitan::{
    BulkKanjiEntry, BulkTagEntry, BulkTermEntry, DictionarySummary, ImportProgress, KanjiEntry,
    StorageUsageSnapshot, TagQuery, TermEntry, TermMatchType, TermMetaEntry,
};
pub use ytdlp::{StreamSource, VideoInfo};

#[tauri::command]
async fn modules_jimaku_search_entries(
    api_key: String,
    query: String,
    anime: bool,
) -> JimakuResult<Vec<JimakuEntry>> {
    jimaku::JimakuClient::new()
        .search_entries(&api_key, &query, anime)
        .await
}

#[tauri::command]
async fn modules_jimaku_search_entries_combined(
    api_key: String,
    query: String,
) -> JimakuResult<Vec<JimakuEntry>> {
    jimaku::JimakuClient::new()
        .search_entries_combined(&api_key, &query)
        .await
}

#[tauri::command]
async fn modules_jimaku_entry_files(
    api_key: String,
    entry_id: i64,
    episode: Option<u32>,
) -> JimakuResult<Vec<JimakuFile>> {
    jimaku::JimakuClient::new()
        .entry_files(&api_key, entry_id, episode)
        .await
}

#[tauri::command]
async fn modules_jimaku_download_subtitle(url: String) -> JimakuResult<String> {
    jimaku::JimakuClient::new().download_subtitle(&url).await
}

#[tauri::command]
async fn modules_nadeshiko_search(
    api_key: String,
    query: String,
    options: Option<NadeshikoSearchOptions>,
) -> Result<NadeshikoSearchPage, NadeshikoError> {
    nadeshiko::NadeshikoClient::new()
        .search(&api_key, &query, options.unwrap_or_default())
        .await
}

#[tauri::command]
async fn modules_nadeshiko_segment_context(
    api_key: String,
    segment_id: String,
    options: Option<nadeshiko::NadeshikoContextOptions>,
) -> Result<NadeshikoSegmentContextResponse, NadeshikoError> {
    nadeshiko::NadeshikoClient::new()
        .segment_context(&api_key, &segment_id, options.unwrap_or_default())
        .await
}

#[tauri::command]
async fn modules_nadeshiko_user_me(api_key: String) -> Result<NadeshikoUserMe, NadeshikoError> {
    nadeshiko::NadeshikoClient::new().user_me(&api_key).await
}

/// The OS clipboard's plain text, or `None` when there is nothing to search.
///
/// The read runs on the blocking pool: Windows' clipboard is a global object
/// another process may be holding (a retry inside the OS call is already a wait),
/// and Android has to attach this thread to the JVM. Neither belongs on an async
/// runtime worker.
///
/// `None` covers every kind of "no text" — an empty clipboard, a non-text one, a
/// locked one, and a desktop build with no clipboard backend at all — so the
/// caller never has to branch on a failure to keep the search page alive.
/// GET `url` and return the body as text, natively.
///
/// The webview's `fetch` is blocked by CORS when the target sends no
/// `Access-Control-Allow-Origin` header — which a user's local audio server does
/// not. This is the native pipe that reads such a payload anyway, so the Yomitan
/// `Custom URL (JSON)` audio source (a JSON list of per-word tracks) can be
/// resolved. The body is returned raw; the renderer parses and validates it.
///
/// `timeout_ms` is the caller's configured per-request timeout in milliseconds;
/// `None` (or zero) uses the built-in default, so a hung server fails the lookup
/// instead of pinning the audio menu.
#[tauri::command]
async fn modules_fetch_text(url: String, timeout_ms: Option<u64>) -> Result<String, String> {
    fetch::fetch_text(&url, timeout_ms).await
}
/// Write `contents` (UTF-8) to the `path` the user picked in the OS save dialog.
///
/// The webview has no way to write an arbitrary path: `<a download>` drops the
/// file into the browser's own downloads folder without ever asking where it
/// should go. So the renderer asks the OS for a path (`@tauri-apps/plugin-dialog`
/// `save`) and hands it here.
///
/// The write runs on the blocking pool — it is a filesystem call, and the file
/// (a settings export) is small enough that one crossing covers it.
#[tauri::command]
async fn modules_write_text_file(path: String, contents: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || write_text_file(&path, &contents))
        .await
        .map_err(|err| format!("file write task failed: {err}"))?
}

// --- DenChou note-type installer (`.apkg`) --------------------------------

/// Default source of the DenChou note-type package: the asset the upstream
/// repository attaches to its newest release.
///
/// A `latest/download/<asset>` URL always answers with the current release, so
/// the installer never has to know a version number. GitHub redirects it to the
/// storage host; `reqwest` follows redirects by default.
pub const DENCHOU_APKG_URL: &str =
    "https://github.com/GoRakuDo/DenChou/releases/latest/download/DenChou.apkg";

/// Cache directory (under the app cache dir) the downloaded package lands in.
///
/// The cache is the right home: the package is a transient installer input, the
/// OS may evict it at any time, and Android exposes exactly this subtree to
/// AnkiDroid through the module's `FileProvider` (`apkg_cache/`).
const APKG_CACHE_DIR_NAME: &str = "apkg_cache";

/// File name the downloaded package keeps. Android derives the import MIME type
/// from it, and Anki shows it in its own import dialog.
const DENCHOU_APKG_FILE_NAME: &str = "DenChou.apkg";

/// Timeout for one package download. A release asset is a few megabytes; a
/// stalled connection should fail the install instead of freezing the button.
const APKG_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(120);

/// Every download URL must start with this prefix: DenChou's own release assets.
///
/// The fetched file is written to the app cache and then handed to Anki's
/// importer, so an unrestricted `url` would let any renderer bug (or a future
/// embedded page) turn this command into "download anything into the cache and
/// feed it to Anki". A prefix check keeps the command on the one repository it
/// exists for; GitHub's redirect to the storage host still works because it is
/// followed after this check.
const DENCHOU_URL_PREFIX: &str = "https://github.com/GoRakuDo/DenChou/";

/// Largest package the installer accepts (64 MiB).
///
/// A release asset is a few megabytes; the ceiling only stops a wrong or
/// hostile answer (an HTML error page of unbounded size, a redirect to a huge
/// object) from filling the app cache and the device's storage.
const MAX_APKG_BYTES: usize = 64 * 1024 * 1024;

/// An `.apkg` is a ZIP archive, so it starts with the local file header magic.
///
/// Checked before anything is written: a release that lost its asset, a captive
/// portal or a truncated transfer answers 200 with a body that is not a package,
/// and handing that to Anki produces a confusing import error instead of one
/// honest "this is not a package" message here.
fn is_zip_package(bytes: &[u8]) -> bool {
    bytes.starts_with(&[0x50, 0x4b, 0x03, 0x04])
}

/// Validate the package URL and answer it parsed.
///
/// Only an `https` URL inside [`DENCHOU_URL_PREFIX`] passes: a renderer-supplied
/// `file://` must never turn this into a local file copier, and any other host
/// is outside what the command is for.
fn validate_apkg_url(url: &str) -> Result<reqwest::Url, String> {
    let url = url.trim();
    if !url.starts_with(DENCHOU_URL_PREFIX) {
        return Err(format!(
            "only DenChou release assets may be downloaded (expected a {DENCHOU_URL_PREFIX} URL)"
        ));
    }
    let parsed = reqwest::Url::parse(url).map_err(|err| format!("invalid url: {err}"))?;
    if parsed.scheme() != "https" {
        return Err(format!("unsupported url scheme: {}", parsed.scheme()));
    }
    Ok(parsed)
}

/// Read a response body, refusing anything past [`MAX_APKG_BYTES`].
///
/// The announced `Content-Length` is checked first so an oversized answer is
/// rejected before a single byte is buffered; a response without a length (or
/// one that lied) still stops at the cap while streaming.
async fn read_capped_body(mut response: reqwest::Response) -> Result<Vec<u8>, String> {
    let limit_message = || {
        format!(
            "the package is larger than the {} MiB download limit",
            MAX_APKG_BYTES / (1024 * 1024)
        )
    };
    if response
        .content_length()
        .is_some_and(|length| length > MAX_APKG_BYTES as u64)
    {
        return Err(limit_message());
    }

    let mut bytes: Vec<u8> = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|err| format!("failed to read body: {err}"))?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_APKG_BYTES {
            return Err(limit_message());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

/// The failure message of an AnkiConnect-style envelope, if it carries one.
///
/// The Kotlin module answers `{ result, error }` and reports failures INSIDE the
/// envelope (a rejected Tauri invoke would surface as a command error on a
/// channel the Android plugin does not control). Unwrapping it here keeps one
/// failure shape for the web layer: `modules_open_apkg` rejects with the reason
/// on Android exactly as AnkiConnect does on the desktop.
///
/// Only the Android invoke route reads it, so a desktop build would otherwise
/// flag it unused (the unit tests still exercise it everywhere).
#[cfg_attr(not(any(target_os = "android", test)), allow(dead_code))]
fn envelope_error(reply: &serde_json::Value) -> Option<String> {
    reply
        .get("error")
        .and_then(|value| value.as_str())
        .map(|message| message.to_string())
}

/// Download an `.apkg` package and answer the absolute path it was saved to.
///
/// `url` defaults to [`DENCHOU_APKG_URL`] and, when given, must stay inside
/// [`DENCHOU_URL_PREFIX`] (see [`validate_apkg_url`]). The body is capped at
/// [`MAX_APKG_BYTES`] and written to
/// `<app_cache_dir>/apkg_cache/DenChou.apkg` on the blocking pool (a package is
/// megabytes, and the async runtime's workers are shared with the torrent and
/// yt-dlp engines).
///
/// The path is returned — not the bytes — because both consumers are native:
/// desktop AnkiConnect imports a path on this machine, and Android's
/// `FileProvider` publishes a cache file the process already owns.
#[tauri::command]
async fn modules_download_apkg<R: Runtime>(
    app: AppHandle<R>,
    url: Option<String>,
) -> Result<String, String> {
    let parsed = validate_apkg_url(url.as_deref().unwrap_or(DENCHOU_APKG_URL))?;
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|err| format!("failed to resolve app_cache_dir: {err}"))?
        .join(APKG_CACHE_DIR_NAME);
    let target = dir.join(DENCHOU_APKG_FILE_NAME);

    // `build()` instead of `Client::new()`: the latter panics when its TLS
    // backend cannot initialise, and a command must answer an error, not abort.
    let client = reqwest::Client::builder()
        .build()
        .map_err(|err| format!("failed to create http client: {err}"))?;
    let response = client
        .get(parsed)
        .timeout(APKG_DOWNLOAD_TIMEOUT)
        .send()
        .await
        .map_err(|err| format!("request failed: {err}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("http status {status}"));
    }
    let bytes = read_capped_body(response).await?;
    if !is_zip_package(&bytes) {
        return Err("the downloaded file is not an apkg package".to_string());
    }

    tauri::async_runtime::spawn_blocking(move || {
        std::fs::create_dir_all(&dir)
            .map_err(|err| format!("could not create {}: {err}", dir.display()))?;
        std::fs::write(&target, &bytes)
            .map_err(|err| format!("could not write {}: {err}", target.display()))?;
        Ok(target.to_string_lossy().into_owned())
    })
    .await
    .map_err(|err| format!("package download task failed: {err}"))?
}

/// Hand a downloaded `.apkg` to the platform's Anki.
///
/// Android: the module's Kotlin `open_apkg` publishes the cache file as a
/// `content://` URI and starts AnkiDroid's import screen — a `.apkg` reaches
/// AnkiDroid's collection through its own import activity, never through a
/// provider call, so this is the only route on a phone.
///
/// Desktop: nothing to do. The renderer already imported the package through
/// AnkiConnect (`importPackage`) before calling this, and `Ok(())` keeps one
/// call site on both platforms.
#[tauri::command]
async fn modules_open_apkg<R: Runtime>(app: AppHandle<R>, path: String) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        if path.trim().is_empty() {
            return Err("no apkg path was given".to_string());
        }
        let handle = app.state::<ankidroid::AnkiDroidHandle<R>>();
        let reply = handle
            .0
            .run_mobile_plugin_async(
                ankidroid::OPEN_APKG_COMMAND,
                serde_json::json!({ "path": path }),
            )
            .await
            .map_err(|err| err.to_string())?;
        match envelope_error(&reply) {
            Some(message) => Err(message),
            None => Ok(()),
        }
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, path);
        Ok(())
    }
}

/// Shared, lock-guarded handle to the dictionary-only database connection.
///
/// This is a *separate* SQLite file from `entei.db`: no dictionary byte is ever
/// written into the user database.
pub struct YomitanDbState(Arc<Mutex<rusqlite::Connection>>);

impl YomitanDbState {
    /// Open (creating if needed) the dictionary database at `path`.
    pub fn open(path: &Path) -> Result<Self, String> {
        Ok(Self(Arc::new(Mutex::new(yomitan::open(path)?))))
    }
}

/// Run a closure against the locked connection on the blocking pool, so an import
/// (hundreds of thousands of inserts) never blocks the async runtime.
///
/// Declared BEFORE its callers: a `macro_rules!` macro is resolved by source
/// order, so a function defined above this line cannot invoke it — which is how
/// the Android export command (below) fails to find it on a real
/// `aarch64-linux-android` build even though a desktop build compiles (there the
/// calling function is `#[cfg(target_os = "android")]`-gated out entirely).
macro_rules! with_yomitan_db {
    ($state:expr, |$conn:ident| $body:expr) => {{
        let db = $state.0.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let $conn = &mut *db.lock().map_err(|e| e.to_string())?;
            $body
        })
        .await
        .map_err(|err| format!("dictionary task failed: {err}"))?
    }};
}

/// The SAF bridge commands live next to the other Android-only hand-off
/// (`modules_open_apkg`): they exist only so a `content://` URI a phone's file
/// picker produces can reach the same code paths the desktop path commands
/// serve.

/// Cache subdirectory a dictionary export writes into before it is handed to a
/// picked `content://` URI. Mirrors the import side (`SafBridge.IMPORT_TMP_DIR_NAME`).
///
/// Only the Android export route reads it, so a desktop build would otherwise
/// flag it unused.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
const YOMITAN_EXPORT_TMP_DIR_NAME: &str = "yomitan_export_tmp";

/// Stage a picked `content://` file into the app cache and answer the copy's path.
///
/// Android only: `std::fs` cannot open a `content://` URI, so the SAF bridge
/// copies the bytes out first. On desktop a `content://` URI is not something a
/// file dialog ever produces, so a non-Android caller that somehow passed one
/// still gets it echoed back unchanged (the import then fails with an honest
/// "not a file" further down) while any ordinary path is passed through as-is.
#[tauri::command]
async fn modules_android_stage_content_uri<R: Runtime>(
    app: AppHandle<R>,
    uri: String,
) -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        ankidroid::stage_content_uri(&app, uri).await
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(uri)
    }
}

/// Delete a file a previous [`modules_android_stage_content_uri`] staged.
///
/// The staged import is a transient copy of a picked file; once the import has
/// finished (or failed) the cache copy is dead weight. Only files inside the
/// staging directory may go: the canonicalised target is compared against the
/// canonicalised directory, so a caller cannot walk out of it with `../` and
/// delete an arbitrary file.
#[tauri::command]
async fn modules_android_clear_staged_file<R: Runtime>(
    app: AppHandle<R>,
    path: String,
) -> Result<(), String> {
    let staging = app
        .path()
        .app_cache_dir()
        .map_err(|err| format!("failed to resolve app_cache_dir: {err}"))?
        .join(ankidroid::IMPORT_TMP_DIR_NAME);
    tauri::async_runtime::spawn_blocking(move || {
        let target = match std::fs::canonicalize(&path) {
            Ok(canonical) => canonical,
            // Already gone is already clean.
            Err(_) => return Ok(()),
        };
        let staging = match std::fs::canonicalize(&staging) {
            Ok(canonical) => canonical,
            // No staging directory means nothing of ours exists to delete.
            Err(_) => return Ok(()),
        };
        if target.parent() != Some(staging.as_path()) {
            return Err(format!("refusing to delete a file outside the import staging area: {path}"));
        }
        std::fs::remove_file(&target).map_err(|err| format!("could not delete {}: {err}", target.display()))
    })
    .await
    .map_err(|err| format!("staged-file cleanup task failed: {err}"))?
}

/// Export every dictionary to a picked `content://` URI, Android route.
///
/// The Dexie engine writes to a path, not a URI, so the backup is streamed into
/// the app cache first, published to the URI through the SAF bridge, and the
/// cache copy is deleted whether or not the hand-off succeeded (a failed export
/// must not leave a partial backup behind). Progress is emitted on the same
/// [`YOMITAN_EXPORT_PROGRESS_EVENT`] the desktop export uses, so the button
/// draws the same bar. Returns the dictionary count.
#[tauri::command]
async fn modules_android_export_dictionaries_to_uri<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, YomitanDbState>,
    target_uri: String,
) -> Result<u64, String> {
    #[cfg(target_os = "android")]
    {
        let dir = app
            .path()
            .app_cache_dir()
            .map_err(|err| format!("failed to resolve app_cache_dir: {err}"))?
            .join(YOMITAN_EXPORT_TMP_DIR_NAME);
        let target = dir.join(format!("export_{}.json", std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|err| format!("failed to compute a timestamp: {err}"))?
            .as_millis()));
        // The Dexie exporter writes to a sibling `.json.part` and renames into
        // place only on success, so a failed export can leave EITHER file (a
        // half-written `.part`, or a complete export that never reached the
        // hand-off). Both live under this one timestamped stem.
        let part = target.with_extension("json.part");
        // Both `target` and `app` have to outlive the export call below: the
        // temp file is handed to the SAF bridge (and swept) AFTER the write, and
        // the hand-off progress is emitted on `app` after that. `with_yomitan_db!`
        // moves its closure onto the blocking pool, so hand each of them a clone
        // rather than the value itself — otherwise the command stops compiling on
        // Android with "borrow of moved value".
        let export_app = app.clone();
        let export_target = target.clone();

        let count = with_yomitan_db!(state, |conn| yomitan::export_dictionaries_to_dexie_json_with_progress(
            conn,
            &export_target,
            // Same dual-route emit as the desktop export: broadcast plus a copy
            // addressed to the one window, capped below 100 so 100 stays the
            // signal that the hand-off (not just the write) finished.
            &mut |percent: u32| {
                let clamped = percent.min(99);
                let _ = export_app.emit(YOMITAN_EXPORT_PROGRESS_EVENT, clamped);
                let _ = export_app.emit_to(MAIN_WINDOW_LABEL, YOMITAN_EXPORT_PROGRESS_EVENT, clamped);
            },
        ));
        // The write is where a multi-gigabyte backup can die halfway (disk
        // full, app killed); sweep both artifacts before the error leaves this
        // command, so a failed export never leaves hundreds of megabytes in the
        // cache for the OS to sit on.
        if let Err(error) = &count {
            let _ = std::fs::remove_file(&target);
            let _ = std::fs::remove_file(&part);
            return Err(error.clone());
        }
        let count = count.unwrap();

        // The hand-off is the other halfway-out: a ContentResolver failure must
        // not strand a finished export in the cache, so the temp file goes
        // first and the hand-off's own result propagates only afterwards.
        let handed = ankidroid::copy_file_to_content_uri(
            &app,
            target.to_string_lossy().into_owned(),
            target_uri,
        )
        .await;
        let _ = std::fs::remove_file(&target);
        handed?;

        // Hand-off finished: 100 is now honest.
        let _ = app.emit(YOMITAN_EXPORT_PROGRESS_EVENT, 100u32);
        let _ = app.emit_to(MAIN_WINDOW_LABEL, YOMITAN_EXPORT_PROGRESS_EVENT, 100u32);

        Ok(count)
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, state, target_uri);
        Err("dictionary export to a content:// URI is only available on Android".to_string())
    }
}

/// Write UTF-8 text to a picked `content://` URI (Android settings export).
#[tauri::command]
async fn modules_android_write_text_to_uri<R: Runtime>(
    app: AppHandle<R>,
    target_uri: String,
    contents: String,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        ankidroid::write_text_to_content_uri(&app, target_uri, contents).await
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, target_uri, contents);
        Err("writing to a content:// URI is only available on Android".to_string())
    }
}

/// Read a picked `content://` URI as UTF-8 text (Android settings import).
#[tauri::command]
async fn modules_android_read_text_from_uri<R: Runtime>(
    app: AppHandle<R>,
    uri: String,
) -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        ankidroid::read_text_from_content_uri(&app, uri).await
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, uri);
        Err("reading a content:// URI is only available on Android".to_string())
    }
}

/// Show or hide the Android status bar (player immersive mode).
///
/// Non-Android: silent no-op, so the frontend can call this unconditionally.
#[tauri::command]
async fn modules_android_set_status_bar_visible<R: Runtime>(
    app: AppHandle<R>,
    visible: bool,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        ankidroid::set_status_bar_visible(&app, visible).await
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, visible);
        Ok(())
    }
}

/// Allow or lock device rotation for the player (Android).
///
/// Non-Android: silent no-op returning `false`, so the frontend can call this
/// unconditionally.
#[tauri::command]
async fn modules_android_set_allow_landscape<R: Runtime>(
    app: AppHandle<R>,
    allow: bool,
) -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        ankidroid::android_set_allow_landscape(&app, allow).await
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, allow);
        Ok(false)
    }
}

/// Resolve a picked `content://` URI to a human-readable display name (Android).
#[tauri::command]
async fn modules_android_resolve_content_uri_name<R: Runtime>(
    app: AppHandle<R>,
    uri: String,
) -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        ankidroid::resolve_content_uri_name(&app, uri).await
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, uri);
        Err("resolving a content:// URI name is only available on Android".to_string())
    }
}

/// Start serving a picked `content://` URI over a loopback HTTP server with Range
/// support (Android). Returns the URL the `<video>` element should use as `src`.
#[tauri::command]
async fn modules_android_serve_content_uri<R: Runtime>(
    app: AppHandle<R>,
    uri: String,
) -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        ankidroid::serve_content_uri(&app, uri).await
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, uri);
        Err("serving a content:// URI is only available on Android".to_string())
    }
}

#[tauri::command]
async fn modules_clipboard_read_text() -> Option<String> {
    tauri::async_runtime::spawn_blocking(clipboard::read_plain_text)
        .await
        .ok()
        .flatten()
}

// --- Yomitan dictionaries --------------------------------------------------

/// Event the dictionary import publishes its progress on, as an
/// [`ImportProgress`] payload (`{ percent, current, total }`).
///
/// A Tauri event, not the command's return value: the import is one long
/// blocking call whose only result is the finished dictionary, and the UI has to
/// show what is happening while it runs.
///
/// Note: the name carries ONE colon. A `scheme://name` shape is a URL, not the
/// plain event name Tauri's listener table is keyed by, and an event the webview
/// never subscribes to is an import that looks frozen.
pub const YOMITAN_IMPORT_PROGRESS_EVENT: &str = "yomitan:import-progress";

/// Progress (a plain `u32` percent, 0-100) of a running dictionary EXPORT, as
/// published by the native engine while it streams a Dexie JSON backup to disk.
/// Like the import event, the name carries ONE colon; the webview subscribes to
/// [`onYomitanExportProgress`](the web bridge) to draw `Exporting NN%`.
pub const YOMITAN_EXPORT_PROGRESS_EVENT: &str = "yomitan:export-progress";

/// The window every progress event is addressed to as well as broadcast to.
///
/// Entei has exactly one window (`tauri.conf.json`, label `main`), so this is
/// the webview that draws the import.
const MAIN_WINDOW_LABEL: &str = "main";

/// Import a Yomitan dictionary ZIP from a path the user picked, publishing
/// [`YOMITAN_IMPORT_PROGRESS_EVENT`] as it writes. The ZIP is streamed straight
/// off disk, so a large dictionary is never held in memory.
#[tauri::command]
async fn yomitan_import_dictionary<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, YomitanDbState>,
    zip_path: String,
) -> Result<DictionarySummary, String> {
    with_yomitan_db!(state, |conn| yomitan::import_dictionary_from_path_with_progress(
        conn,
        &zip_path,
        // Emitted from the blocking pool, by BOTH routes Tauri offers: the
        // app-wide broadcast, and one addressed to the window that draws the
        // import. They are deliberately redundant — an import that appears to
        // sit at 0% until it jumps to done is what a single, silently undelivered
        // event stream looks like, and the second route is what makes that not
        // survivable. Neither may fail the import (a renderer that closed
        // mid-import makes both fail), and a repeated report is harmless on the
        // receiving end, which only ever moves its percent forward.
        &mut |report: ImportProgress| {
            // Not `Copy` (it carries the Dexie per-store label), so the dual
            // route clones for the broadcast and moves the original onward.
            let _ = app.emit(YOMITAN_IMPORT_PROGRESS_EVENT, report.clone());
            let _ = app.emit_to(MAIN_WINDOW_LABEL, YOMITAN_IMPORT_PROGRESS_EVENT, report);
        },
    ))
}

/// Import a Yomitan "Export Database" backup (a Dexie JSON file) from a path the
/// user picked, publishing [`YOMITAN_IMPORT_PROGRESS_EVENT`] as it writes.
///
/// A backup reaches several gigabytes, so it is streamed straight off disk and
/// inserted in chunked transactions — never buffered whole. Returns every
/// dictionary the backup carried (the same [`DictionarySummary`] the ZIP path
/// returns, so the web layer lists both identically).
#[tauri::command]
async fn yomitan_import_dictionary_dexie<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, YomitanDbState>,
    json_path: String,
) -> Result<Vec<DictionarySummary>, String> {
    with_yomitan_db!(state, |conn| yomitan::import_dictionary_from_dexie_json(
        conn,
        &json_path,
        // Same redundant dual-route emit as the ZIP import: an event that sits
        // at 0% until it jumps to done is what one silently undelivered stream
        // looks like, and neither route may fail the import.
        &mut |report: ImportProgress| {
            let _ = app.emit(YOMITAN_IMPORT_PROGRESS_EVENT, report.clone());
            let _ = app.emit_to(MAIN_WINDOW_LABEL, YOMITAN_IMPORT_PROGRESS_EVENT, report);
        },
    ))
}

/// Fixed source of the `漢字遣い参考` Yomitan dictionary archive (Yosia-
/// designated). Measured: HTTP 200, `Content-Length: 4919823`, `index.json`
/// title `漢字遣い参考`.
pub const KANJI_RELATED_TERMS_DICTIONARY_URL: &str = "https://drive.usercontent.google.com/download?id=1L18fSA2F7iexaYI1atq6Mhjyh0rBzDuJ&export=download";

/// The `index.json` title the archive declares; used to detect an existing
/// install and skip a redundant download.
const KANJI_RELATED_TERMS_DICTIONARY_TITLE: &str = "漢字遣い参考";

/// Size ceiling for that archive (4.9 MB measured; generous headroom, still
/// bounded so a swapped/corrupted response cannot fill the disk).
const KANJI_RELATED_TERMS_MAX_BYTES: u64 = 50 * 1024 * 1024;

/// Install the fixed `漢字遣い参考` Yomitan dictionary archive: download the ZIP
/// into a private temp directory, import it through the same engine importer the
/// file picker uses, and remove the temp directory whichever way it resolves.
///
/// Idempotent: when the dictionary is already in the DB, the existing summary is
/// returned without touching the network.
#[tauri::command]
async fn yomitan_kanji_related_terms_install<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, YomitanDbState>,
) -> Result<DictionarySummary, String> {
    // Serialise with the onboarding autodownload (and any second press): both
    // share the same dictionary DB and scratch directory conventions, so a
    // concurrent call must wait for the first to settle instead of racing the
    // temp directory cleanup.
    let _guard = yomitan_autodownload::install_lock().lock().await;

    let existing = with_yomitan_db!(state, |conn| yomitan::list_dictionaries(conn))?;
    if let Some(found) = existing
        .into_iter()
        .find(|entry| entry.title == KANJI_RELATED_TERMS_DICTIONARY_TITLE)
    {
        return Ok(found);
    }

    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|err| format!("failed to resolve app_cache_dir: {err}"))?;
    let temp_dir = cache_dir.join("yomitan-kanji-related-terms-tmp");
    if temp_dir.exists() {
        let _ = std::fs::remove_dir_all(&temp_dir);
    }
    std::fs::create_dir_all(&temp_dir)
        .map_err(|err| format!("failed to create {}: {err}", temp_dir.display()))?;

    struct TempDirCleanup(PathBuf);
    impl Drop for TempDirCleanup {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let _cleanup = TempDirCleanup(temp_dir.clone());

    let zip_path = temp_dir.join("kanji-usage-reference.zip");
    yomitan_autodownload::download_to_file_with_limit(
        KANJI_RELATED_TERMS_DICTIONARY_URL,
        &zip_path,
        KANJI_RELATED_TERMS_MAX_BYTES,
        &mut |_| {},
    )
    .await
    .map_err(|err| format!("download failed: {err}"))?;

    with_yomitan_db!(state, |conn| yomitan::import_dictionary_from_path_with_progress(
        conn,
        &zip_path,
        &mut |report: ImportProgress| {
            let _ = app.emit(YOMITAN_IMPORT_PROGRESS_EVENT, report.clone());
            let _ = app.emit_to(MAIN_WINDOW_LABEL, YOMITAN_IMPORT_PROGRESS_EVENT, report);
        },
    ))
}

/// Onboarding: check whether the fixed Yomitan dictionary bundle URL answers,
/// without throwing. Offline, 4xx, 5xx and timeouts answer `{ ok: false }`.
/// When a dictionary already exists (DB row or done marker), the network probe
/// is skipped and the reply carries `hasDictionary: true` so the UI can leave
/// the step. Never throws.
#[tauri::command]
async fn yomitan_autodownload_probe<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, YomitanDbState>,
) -> Result<yomitan_autodownload::AutodownloadProbe, String> {
    let done_marker_present = resolve_dictionary_db_dir(&app)
        .map(|dir| yomitan_autodownload::is_done_marker_present(&dir))
        .unwrap_or(false);
    let has_dictionaries_in_db = with_yomitan_db!(state, |conn| {
        yomitan::list_dictionaries(conn).map(|list| !list.is_empty())
    })
    .unwrap_or(false);
    let has_existing =
        yomitan_autodownload::has_existing_dictionary(has_dictionaries_in_db, done_marker_present);
    Ok(yomitan_autodownload::probe_for_onboarding(has_existing).await)
}

/// Emit one autodownload progress report on both routes (broadcast and the
/// main window), mirroring the Yomitan import/export progress events. Neither
/// route may fail the install (a closed renderer makes both fail).
fn emit_autodownload_progress<R: Runtime>(app: &AppHandle<R>, phase: &str, percent: u32) {
    let payload = yomitan_autodownload::AutodownloadProgress::new(phase, percent);
    let _ = app.emit(yomitan_autodownload::PROGRESS_EVENT, payload.clone());
    let _ = app.emit_to(MAIN_WINDOW_LABEL, yomitan_autodownload::PROGRESS_EVENT, payload);
}

/// Onboarding: download, extract and import the fixed Yomitan dictionary bundle.
///
/// Never throws: every outcome is a [`yomitan_autodownload::AutodownloadResult`]
/// (`{ ok: true, dictionaries }`, `{ skipped: true }` or `{ ok: false, error }`).
/// A serialising lock makes a double-start wait for the first run instead of
/// downloading twice; the waiter then sees the marker/dictionaries and skips.
#[tauri::command]
async fn yomitan_autodownload_install<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, YomitanDbState>,
) -> Result<yomitan_autodownload::AutodownloadResult, String> {
    // Tauri requires `Result` from an async command that borrows `State`; the
    // failure shape is still carried INSIDE the value (`{ ok: false, error }`),
    // so this command never rejects.
    Ok(match yomitan_autodownload_install_inner(app, state).await {
        Ok(result) => result,
        Err(err) => yomitan_autodownload::AutodownloadResult::failed(err),
    })
}

async fn yomitan_autodownload_install_inner<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, YomitanDbState>,
) -> Result<yomitan_autodownload::AutodownloadResult, String> {
    use yomitan_autodownload as ad;

    let _guard = ad::install_lock().lock().await;

    let data_dir = match resolve_dictionary_db_dir(&app) {
        Ok(dir) => dir,
        Err(err) => return Ok(ad::AutodownloadResult::failed(err)),
    };

    // Already imported (any dictionary present) or a previous autodownload ran:
    // skip without touching the network.
    let existing = match with_yomitan_db!(state, |conn| yomitan::list_dictionaries(conn)) {
        Ok(list) => list,
        Err(err) => return Ok(ad::AutodownloadResult::failed(err)),
    };
    if ad::has_existing_dictionary(
        !existing.is_empty(),
        ad::is_done_marker_present(&data_dir),
    ) {
        return Ok(ad::AutodownloadResult::skipped());
    }

    // Dropping this workspace removes the archive and JSON on every exit path.
    let workspace = match ad::TempWorkspace::create(&data_dir) {
        Ok(workspace) => workspace,
        Err(err) => return Ok(ad::AutodownloadResult::failed(err)),
    };
    let archive_path = workspace.path().join(ad::ARCHIVE_FILE_NAME);
    let json_path = workspace.path().join(ad::EXTRACTED_FILE_NAME);

    emit_autodownload_progress(&app, ad::PHASE_DOWNLOADING, 0);
    if let Err(err) = ad::download_to_file(ad::AUTODOWNLOAD_URL, &archive_path, &mut |percent| {
        emit_autodownload_progress(&app, ad::PHASE_DOWNLOADING, percent);
    })
    .await
    {
        return Ok(ad::AutodownloadResult::failed(format!("download failed: {err}")));
    }

    emit_autodownload_progress(&app, ad::PHASE_EXTRACTING, 0);
    let extract_archive = archive_path.clone();
    let extract_dest = json_path.clone();
    let extract_app = app.clone();
    let extracted = tauri::async_runtime::spawn_blocking(move || {
        ad::extract_dictionary_json(&extract_archive, &extract_dest, &mut |percent| {
            emit_autodownload_progress(&extract_app, ad::PHASE_EXTRACTING, percent);
        })
    })
    .await;
    match extracted {
        Ok(Ok(_)) => {}
        Ok(Err(err)) => return Ok(ad::AutodownloadResult::failed(err)),
        Err(err) => {
            return Ok(ad::AutodownloadResult::failed(format!("extract task failed: {err}")))
        }
    }

    emit_autodownload_progress(&app, ad::PHASE_IMPORTING, 0);
    let import_json = json_path.clone();
    let import_app = app.clone();
    let imported = with_yomitan_db!(state, |conn| yomitan::import_dictionary_from_dexie_json(
        conn,
        &import_json,
        &mut |report: ImportProgress| {
            emit_autodownload_progress(&import_app, ad::PHASE_IMPORTING, report.percent);
        },
    ));
    let dictionaries = match imported {
        Ok(dictionaries) => dictionaries,
        Err(err) => return Ok(ad::AutodownloadResult::failed(format!("import failed: {err}"))),
    };

    // The marker only guards a later run; the dictionary is already in the DB,
    // so a marker write failure is logged, not reported as an install failure.
    if let Err(err) = ad::write_done_marker(&data_dir) {
        log::warn!("yomitan autodownload marker write failed: {err}");
    }

    Ok(ad::AutodownloadResult::installed(dictionaries))
}

#[tauri::command]
async fn yomitan_list_dictionaries(
    state: State<'_, YomitanDbState>,
) -> Result<Vec<DictionarySummary>, String> {
    with_yomitan_db!(state, |conn| yomitan::list_dictionaries(conn))
}

#[tauri::command]
async fn yomitan_toggle_dictionary(
    state: State<'_, YomitanDbState>,
    id: String,
    enabled: bool,
) -> Result<(), String> {
    with_yomitan_db!(state, |conn| yomitan::toggle_dictionary(conn, &id, enabled))
}

/// Export every installed dictionary to a Yomitan Dexie JSON backup at
/// `path`, streamed straight to disk. Returns the number of dictionaries
/// written. This is the inverse of [`yomitan_import_dictionary_dexie`], so a
/// backup round-trips through any Yomitan. Publishes
/// [`YOMITAN_EXPORT_PROGRESS_EVENT`] (a `u32` percent) as it streams, so the
/// webview can draw `Exporting NN%` in the button.
#[tauri::command]
async fn yomitan_export_dictionary_dexie<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, YomitanDbState>,
    path: String,
) -> Result<u64, String> {
    with_yomitan_db!(state, |conn| yomitan::export_dictionaries_to_dexie_json_with_progress(
        conn,
        &path,
        // Same redundant dual-route emit as the imports: broadcast plus a copy
        // addressed to the one window, so a silently undelivered stream can't
        // leave the button frozen at 0%. Neither route may fail the export.
        &mut |percent: u32| {
            let _ = app.emit(YOMITAN_EXPORT_PROGRESS_EVENT, percent);
            let _ = app.emit_to(MAIN_WINDOW_LABEL, YOMITAN_EXPORT_PROGRESS_EVENT, percent);
        },
    ))
}
#[tauri::command]
async fn yomitan_delete_dictionary(
    state: State<'_, YomitanDbState>,
    id: String,
) -> Result<(), String> {
    with_yomitan_db!(state, |conn| yomitan::delete_dictionary(conn, &id))
}

/// Headwords matching `term` exactly (expression or reading) across enabled
/// dictionaries, highest score first.
#[tauri::command]
async fn yomitan_find_terms(
    state: State<'_, YomitanDbState>,
    term: String,
    limit: Option<u32>,
) -> Result<Vec<TermEntry>, String> {
    with_yomitan_db!(state, |conn| yomitan::find_terms(conn, &term, limit))
}

/// Headwords matching MANY terms at once — the deinflection batch a scan produces.
///
/// One IPC crossing for the whole batch: a scan of 「食べた」 asks for a dozen
/// candidates, and one command per candidate would be a dozen crossings per
/// pointer move.
///
/// `matchType` defaults to `exact` (what a scan uses); see
/// [`yomitan::find_terms_bulk`] for what each mode answers.
#[tauri::command]
async fn yomitan_find_terms_bulk(
    state: State<'_, YomitanDbState>,
    terms: Vec<String>,
    match_type: Option<TermMatchType>,
    limit: Option<u32>,
) -> Result<Vec<BulkTermEntry>, String> {
    with_yomitan_db!(state, |conn| {
        yomitan::find_terms_bulk(conn, &terms, match_type.unwrap_or_default(), limit)
    })
}

/// Term metadata (frequency / pitch / IPA) for MANY terms at once.
#[tauri::command]
async fn yomitan_find_term_meta_bulk(
    state: State<'_, YomitanDbState>,
    terms: Vec<String>,
) -> Result<Vec<TermMetaEntry>, String> {
    with_yomitan_db!(state, |conn| yomitan::find_term_meta_bulk(conn, &terms))
}

/// Kanji entries for MANY characters at once.
#[tauri::command]
async fn yomitan_find_kanji_bulk(
    state: State<'_, YomitanDbState>,
    characters: Vec<String>,
) -> Result<Vec<BulkKanjiEntry>, String> {
    with_yomitan_db!(state, |conn| yomitan::find_kanji_bulk(conn, &characters))
}

/// Tag definitions for MANY `{query, dictionary}` requests at once (part-of-speech
/// names, frequency labels, kanji stat names).
#[tauri::command]
async fn yomitan_find_tags_bulk(
    state: State<'_, YomitanDbState>,
    items: Vec<TagQuery>,
) -> Result<Vec<BulkTagEntry>, String> {
    with_yomitan_db!(state, |conn| yomitan::find_tags_bulk(conn, &items))
}

#[tauri::command]
async fn yomitan_find_kanji(
    state: State<'_, YomitanDbState>,
    character: String,
) -> Result<Option<KanjiEntry>, String> {
    with_yomitan_db!(state, |conn| yomitan::find_kanji(conn, &character))
}

/// Bytes the dictionary database holds on disk, plus what its volume still has
/// available — the number the settings storage meter shows.
///
/// A command rather than something the renderer measures: the banks live in a
/// Rust-owned SQLite file, invisible to `navigator.storage.estimate()`, which
/// reports 0 for the origin however many gigabytes were imported.
#[tauri::command]
async fn yomitan_get_storage_usage<R: Runtime>(
    app: AppHandle<R>,
) -> Result<StorageUsageSnapshot, String> {
    let dir = resolve_dictionary_db_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || yomitan::storage_usage(&dir))
        .await
        .map_err(|err| format!("dictionary task failed: {err}"))
}

/// Write `contents` as UTF-8 to `path`, creating a missing parent directory.
///
/// The save dialog answers with a path the user typed or picked; its parent is
/// normally an existing folder, but a path typed into the dialog may name one
/// that is not there yet. Creating it matches what every other save dialog does,
/// and a genuinely unwritable location still fails on the write itself.
///
/// Errors name the target: the toast that shows them has to tell the user which
/// file could not be written. Nothing else is included — a settings export holds
/// no credential.
fn write_text_file(path: &str, contents: &str) -> Result<(), String> {
    let path = path.trim();
    if path.is_empty() {
        return Err("no save path was given".to_string());
    }
    let target = Path::new(path);
    if let Some(parent) = target.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            std::fs::create_dir_all(parent)
                .map_err(|err| format!("could not create {}: {err}", parent.display()))?;
        }
    }
    std::fs::write(target, contents.as_bytes())
        .map_err(|err| format!("could not write {}: {err}", target.display()))
}

#[cfg(test)]
mod tests {
    use super::{
        envelope_error, is_zip_package, validate_apkg_url, write_text_file, DENCHOU_APKG_URL,
        MAX_APKG_BYTES,
    };
    use std::path::PathBuf;

    #[test]
    fn an_envelope_error_is_only_read_from_a_string() {
        // Success: the Kotlin envelope carries `error: null`.
        assert_eq!(
            envelope_error(&serde_json::json!({ "result": true, "error": null })),
            None
        );
        // Failure: the message is what the settings card's toast shows.
        assert_eq!(
            envelope_error(&serde_json::json!({ "result": null, "error": "AnkiDroid is not installed" })),
            Some("AnkiDroid is not installed".to_string())
        );
        // A reply with no envelope at all is not an error.
        assert_eq!(envelope_error(&serde_json::json!({})), None);
    }

    #[test]
    fn only_a_zip_local_file_header_counts_as_a_package() {
        // A real `.apkg` opens with `PK\x03\x04`.
        assert!(is_zip_package(b"PK\x03\x04rest-of-the-archive"));
        // An HTML error page, a JSON error body and an empty body are not.
        assert!(!is_zip_package(b"<!doctype html><html>404</html>"));
        assert!(!is_zip_package(b"{\"message\":\"Not Found\"}"));
        assert!(!is_zip_package(b""));
        // A centred ZIP end record is an archive of nothing, not a package.
        assert!(!is_zip_package(b"PK\x05\x06\x00\x00"));
    }

    #[test]
    fn a_package_url_must_stay_on_the_denchou_releases() {
        // The default asset and a versioned asset are both accepted.
        assert!(validate_apkg_url(DENCHOU_APKG_URL).is_ok());
        assert!(validate_apkg_url(
            "https://github.com/GoRakuDo/DenChou/releases/download/v1.2.0/DenChou.apkg"
        )
        .is_ok());
        // Surrounding whitespace from a caller is not a different URL.
        assert!(validate_apkg_url(&format!("  {DENCHOU_APKG_URL}\n")).is_ok());

        for rejected in [
            // A local file must never become the download source.
            "file:///C:/Windows/System32/drivers/etc/hosts",
            // Another host, including one whose path LOOKS like the prefix.
            "https://evil.example/GoRakuDo/DenChou/DenChou.apkg",
            "https://github.com/GoRakuDo/DenChouEvil/DenChou.apkg",
            // A prefix inside a query string is not a prefix of the URL.
            "https://evil.example/?u=https://github.com/GoRakuDo/DenChou/",
            // Plain http, an empty value, and a sibling repository.
            "http://github.com/GoRakuDo/DenChou/releases/latest/download/DenChou.apkg",
            "",
            "https://github.com/GoRakuDo/Other/DenChou.apkg",
        ] {
            assert!(
                validate_apkg_url(rejected).is_err(),
                "expected {rejected} to be rejected"
            );
        }
    }

    #[test]
    fn the_package_size_limit_uses_an_explicit_unit() {
        assert_eq!(MAX_APKG_BYTES, 64 * 1024 * 1024);
    }

    /// A fresh directory under the OS temp dir, named for this test.
    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("entei-modules-write-{name}"));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn writes_the_contents_and_creates_a_missing_parent() {
        let dir = scratch("nested");
        // Two levels that do not exist yet, the way a path typed into a save
        // dialog can name a folder the user has not created.
        let target = dir.join("inner").join("settings.json");

        write_text_file(&target.to_string_lossy(), "{\"version\":0}").unwrap();

        assert_eq!(std::fs::read_to_string(&target).unwrap(), "{\"version\":0}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_an_empty_path() {
        // The dialog's cancel is the caller's branch, so an empty path here is a
        // bug on the caller's side and must not reach `std::fs::write` (which
        // would report a confusing "could not write : ...").
        assert_eq!(
            write_text_file("   ", "{}"),
            Err("no save path was given".to_string())
        );
    }
}

/// Resolve `app_data_dir/yomitan-dictionaries.db` and register state at startup.
fn resolve_dictionary_db_dir<R: Runtime>(app: &tauri::AppHandle<R>) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|e| format!("failed to resolve app_data_dir: {e}"))
}

fn resolve_dictionary_db_path<R: Runtime>(app: &tauri::AppHandle<R>) -> Result<PathBuf, String> {
    Ok(resolve_dictionary_db_dir(app)?.join(yomitan::DATABASE_FILE_NAME))
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("modules")
        .invoke_handler(tauri::generate_handler![
            modules_jimaku_search_entries,
            modules_jimaku_search_entries_combined,
            modules_jimaku_entry_files,
            modules_jimaku_download_subtitle,
            modules_nadeshiko_search,
            modules_nadeshiko_segment_context,
            modules_nadeshiko_user_me,
            modules_clipboard_read_text,
            modules_fetch_text,
            modules_write_text_file,
            modules_download_apkg,
            modules_open_apkg,
            yomitan_import_dictionary,
            yomitan_import_dictionary_dexie,
            yomitan_kanji_related_terms_install,
            yomitan_autodownload_probe,
            yomitan_autodownload_install,
            yomitan_export_dictionary_dexie,
            yomitan_list_dictionaries,
            yomitan_toggle_dictionary,
            yomitan_delete_dictionary,
            yomitan_find_terms,
            yomitan_find_terms_bulk,
            yomitan_find_term_meta_bulk,
            yomitan_find_kanji_bulk,
            yomitan_find_tags_bulk,
            yomitan_find_kanji,
            yomitan_get_storage_usage,
            torrent::add_torrent,
            torrent::get_torrent_status,
            torrent::select_torrent_files,
            torrent::inspect_torrent_tracks,
            torrent::cancel_torrent,
            torrent::notify_torrent_first_frame,
            torrent::warmup_torrent_file,
            torrent::cancel_torrent_warmup,
            ytdlp::get_video_info,
            ytdlp::stream_youtube,
            ytdlp::modules_ytdlp_status,
            ytdlp::modules_ytdlp_install,
            ytdlp::modules_ytdlp_remove,
            ankidroid::modules_ankidroid_request,
            ankidroid::modules_ankidroid_check_connection,
            modules_android_stage_content_uri,
            modules_android_clear_staged_file,
            modules_android_export_dictionaries_to_uri,
            modules_android_write_text_to_uri,
            modules_android_read_text_from_uri,
            modules_android_set_status_bar_visible,
            modules_android_set_allow_landscape,
            modules_android_resolve_content_uri_name,
            modules_android_serve_content_uri
        ])
        .setup(|app, _api| {
            #[cfg(target_os = "android")]
            {
                // The Kotlin AnkiDroid module is instantiated here and only
                // here: the handle is the only way its commands reach it, so a
                // failed registration fails plugin setup instead of leaving
                // them answering into a void.
                let handle = ankidroid::init_android(app, &_api)?;
                app.manage(ankidroid::AnkiDroidHandle(handle));
            }
            let path = resolve_dictionary_db_path(app)?;
            app.manage(YomitanDbState::open(&path)?);
            ytdlp::setup(app);
            torrent::setup(app)?;
            Ok(())
        })
        .on_event(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                ytdlp::on_exit();
                torrent::on_exit(app);
            }
        })
        .build()
}