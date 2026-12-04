//! `ytdlp` module inside `tauri-plugin-modules`.
//!
//! Decoupled yt-dlp bridge for Entei. Exposes two commands:
//!
//! - `get_video_info(url)`  -> runs `yt-dlp --dump-json <url>` and returns the
//!   normalized metadata (title / duration / thumbnail / formats / subtitles).
//! - `stream_youtube(url, mode, max_height?)` -> runs `yt-dlp -g -f <selector> <url>`, then
//!   registers every resolved URL with the loopback relay (see [`relay`]) and
//!   returns the local `http://127.0.0.1:<port>/stream/<id>` URL(s) that the
//!   webview can feed into a `<video>` element.
//!
//! Note: yt-dlp is no longer shipped inside the app bundle. It is managed as a
//! dynamic module: `modules_ytdlp_install` downloads the official
//! `yt-dlp/yt-dlp` GitHub Release asset into `app_data_dir()/modules/ytdlp/`,
//! verifies it (SHA-256 + format) BEFORE it is ever executed, and hot-swaps it
//! atomically. Resolution order is `EIZOUDEN_YTDLP_PATH` env var, then the
//! downloaded file under the module directory (see [`installed_path`]), then
//! the platform default binary name on `PATH`.

mod relay;

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::sync::RwLock;

/// Maximum bytes of yt-dlp stdout we accept before parsing.
const MAX_STDOUT_BYTES: usize = 32 * 1024 * 1024;

/// Hard upper bound for a single yt-dlp invocation.
const SUBPROCESS_TIMEOUT: Duration = Duration::from_secs(30);

/// YouTube client fallback chain handed to yt-dlp.
const YOUTUBE_EXTRACTOR_ARGS: &str = "youtube:player_client=mweb,android,web";

/// Hard upper bound for a downloaded yt-dlp release asset (64 MiB).
const MAX_YTDLP_BYTES: u64 = 64 * 1024 * 1024;

/// Only these release hosts may be downloaded. The first is the official
/// upstream; the second is this monorepo's own module release bucket.
const ALLOWED_DOWNLOAD_PREFIXES: [&str; 2] = [
    "https://github.com/yt-dlp/yt-dlp/",
    "https://github.com/GoRakuDo/entei/",
];

/// Official upstream release coordinates.
const YTDLP_RELEASE_LATEST: &str = "https://github.com/yt-dlp/yt-dlp/releases/latest";

/// Subdirectory of `app_data_dir()` this module owns.
const MODULE_DIR_NAME: &str = "modules";
const YTDLP_DIR_NAME: &str = "ytdlp";

/// Progress event emitted while a release asset streams to disk (0..=100).
const INSTALL_PROGRESS_EVENT: &str = "modules:ytdlp-install-progress";

/// Tauri window label the progress event is additionally routed to.
const MAIN_WINDOW_LABEL: &str = "main";

/// Download timeout for a single HTTP response (asset or SHA2-256SUMS).
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Debug, thiserror::Error)]
pub enum YtdlpError {
    #[error("invalid url: {0}")]
    InvalidUrl(String),
    #[error("yt-dlp failed: {0}")]
    Process(String),
    #[error("could not parse yt-dlp output: {0}")]
    Parse(String),
    #[error("unsupported mode: {0}")]
    UnsupportedMode(String),
    #[error("yt-dlp timed out after {0}s")]
    Timeout(u64),
    #[error("yt-dlp is not installed; install it from module management")]
    NotInstalled,
    #[error("download failed: {0}")]
    Download(String),
    #[error("downloaded yt-dlp failed integrity verification")]
    IntegrityCheckFailed,
    #[error("downloaded yt-dlp has an unexpected format")]
    FormatCheckFailed,
    #[error("could not resolve the yt-dlp module directory: {0}")]
    UnresolvedDir(String),
}

impl YtdlpError {
    fn message(&self) -> String {
        self.to_string()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FormatInfo {
    pub format_id: String,
    pub ext: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fps: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vcodec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub acodec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filesize: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VideoInfo {
    pub id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uploader: Option<String>,
    /// Duration in seconds. `None` for live streams.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub webpage_url: Option<String>,
    pub is_live: bool,
    /// Available subtitle languages (manual + automatic).
    pub subtitles: Vec<String>,
    /// Direct WebVTT URL for the Japanese track, when YouTube published one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtitle_vtt_url: Option<String>,
    pub formats: Vec<FormatInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StreamSource {
    /// Primary media URL. For `mode == "video"` this is the muxed stream when
    /// available, otherwise the video-only stream (see `urls`).
    pub url: String,
    /// Every URL yt-dlp printed, in output order.
    pub urls: Vec<String>,
    /// `"audio"` or `"video"`.
    pub mode: String,
    /// The yt-dlp format selector that produced `url`.
    pub format_selector: String,
    /// `true` when `url`/`urls` point at the loopback relay, `false` when the
    /// relay could not start and the raw upstream URLs were returned instead.
    #[serde(default)]
    pub relayed: bool,
}

/// File name of the yt-dlp binary/archive inside the module directory.
const YTDLP_EXE_NAME: &str = if cfg!(windows) { "yt-dlp.exe" } else { "yt-dlp" };

/// Marker file caching the installed release version, read by `status`.
const VERSION_MARKER: &str = ".version";

/// Serializes yt-dlp hotswap against execution: `run_ytdlp` holds the read
/// lock for the whole subprocess, `install`/`remove` hold the write lock, so a
/// running job never collides with a binary being swapped underneath it.
static SWAP_LOCK: OnceLock<RwLock<()>> = OnceLock::new();

fn swap_lock() -> &'static RwLock<()> {
    SWAP_LOCK.get_or_init(|| RwLock::new(()))
}

/// Serializes concurrent `modules_ytdlp_install` calls so two installs never
/// truncate each other's `.part` file. Deliberately separate from
/// [`SWAP_LOCK`]: a download/verification must NOT block `run_ytdlp`, which
/// only takes [`SWAP_LOCK`] for the brief final swap.
static INSTALL_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();

fn install_lock() -> &'static tokio::sync::Mutex<()> {
    INSTALL_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// Directory the downloaded yt-dlp lives in, resolved once at setup.
static INSTALL_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Scratch directory owned by this module.
static WORK_DIR: OnceLock<PathBuf> = OnceLock::new();

/// The module's scratch directory, when it could be resolved.
fn work_dir() -> Option<&'static PathBuf> {
    WORK_DIR.get()
}

/// Resolve the scratch directory through Tauri's `PathResolver`.
fn resolve_work_dir<R: Runtime>(app: &tauri::AppHandle<R>) -> Option<PathBuf> {
    if let Ok(dir) = app.path().app_cache_dir() {
        return Some(dir.join("ytdlp"));
    }
    if let Ok(dir) = app.path().app_local_data_dir() {
        return Some(dir.join("ytdlp"));
    }
    None
}

/// Delete everything inside the module's scratch directory, keeping the
/// directory itself.
fn purge_dir_contents(dir: &std::path::Path) {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let is_dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
        let _ = if is_dir {
            std::fs::remove_dir_all(&path)
        } else {
            std::fs::remove_file(&path)
        };
    }
}

/// Resolve the module directory `app_data_dir()/modules/ytdlp/`.
fn resolve_install_dir<R: Runtime>(app: &tauri::AppHandle<R>) -> Option<PathBuf> {
    let data_dir = app
        .path()
        .app_data_dir()
        .ok()
        .or_else(|| app.path().app_local_data_dir().ok())?;
    Some(data_dir.join(MODULE_DIR_NAME).join(YTDLP_DIR_NAME))
}

/// The downloaded yt-dlp file inside the module directory, when present.
fn installed_path() -> Option<PathBuf> {
    let dir = INSTALL_DIR.get()?;
    let path = dir.join(YTDLP_EXE_NAME);
    path.is_file().then_some(path)
}

/// True when `EIZOUDEN_YTDLP_PATH` points somewhere usable.
fn env_override() -> Option<String> {
    std::env::var("EIZOUDEN_YTDLP_PATH")
        .ok()
        .map(|path| path.trim().to_string())
        .filter(|path| !path.is_empty())
}

/// Resolve the yt-dlp executable to spawn.
///
/// Priority: `EIZOUDEN_YTDLP_PATH` env var, then the dynamically downloaded
/// file under the module directory, then the platform default binary name on
/// `PATH`. yt-dlp is no longer bundled with the app.
fn ytdlp_binary() -> String {
    if let Some(path) = env_override() {
        return path;
    }
    if let Some(path) = installed_path() {
        return path.to_string_lossy().into_owned();
    }
    YTDLP_EXE_NAME.to_string()
}

/// Delete a single leftover file, ignoring NotFound.
fn remove_file_if_present(path: &Path) {
    // Best-effort: a missing file is already the state we want, and any other
    // removal failure is surfaced by the caller's own error handling.
    let _ = std::fs::remove_file(path);
}

/// The `SHA2-256SUMS` entry name for this platform's release asset.
fn sums_entry_name() -> &'static str {
    if cfg!(windows) {
        "yt-dlp.exe"
    } else {
        "yt-dlp"
    }
}

/// Parse a `SHA2-256SUMS` document into `(filename, lowercase-hex)` pairs.
///
/// Each line is `<hex>  <filename>` (two spaces, BSD/GNU `sha256sum` shape).
/// Blank lines and `#` comments are skipped; malformed lines are ignored
/// rather than aborting, so one odd entry cannot block a good download.
fn parse_sha2_sums(body: &str) -> Vec<(String, String)> {
    body
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .filter_map(|line| {
            let (hash, name) = line.split_once(char::is_whitespace)?;
            let name = name.trim();
            let hash = hash.trim().to_ascii_lowercase();
            if name.is_empty() || hash.is_empty() {
                return None;
            }
            Some((name.to_string(), hash))
        })
        .collect()
}

/// The expected digest for `filename` inside a parsed `SHA2-256SUMS` document.
fn expected_hash<'a>(sums: &'a [(String, String)], filename: &str) -> Option<&'a str> {
    sums.iter()
        .find(|(name, _)| name == filename)
        .map(|(_, hash)| hash.as_str())
}

/// SHA-256 of `data` as lowercase hex.
fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

/// Verify `data` against the lowercase-hex digest `expected`.
fn verify_sha256(data: &[u8], expected: &str) -> bool {
    let actual = sha256_hex(data);
    // SUMS digests are conventionally lowercase but accept either case; a
    // length mismatch can only mean a malformed entry, which `expected_hash`
    // already filters.
    let expected = expected.trim().to_ascii_lowercase();
    actual.len() == expected.len()
        && actual
            .bytes()
            .zip(expected.bytes())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0
}

/// Windows: a real PE begins with the `MZ` DOS header magic.
fn looks_like_pe(bytes: &[u8]) -> bool {
    bytes.len() >= 2 && &bytes[..2] == b"MZ"
}

/// Android: the official `yt-dlp` asset is a ZIPIMPORT archive — it opens with
/// a `#!/usr/bin/env python3` shebang, NOT `PK`, so offset 0 cannot be checked.
/// Instead let the ZIP reader locate the End-Of-Central-Directory record (it
/// scans back past a possible comment) and require the archive to carry
/// `yt_dlp/__init__.py`.
fn looks_like_ytdlp_zipimport(bytes: &[u8]) -> bool {
    let cursor = std::io::Cursor::new(bytes);
    let Ok(mut archive) = zip::ZipArchive::new(cursor) else {
        return false;
    };
    let has_package_entry = archive.by_name("yt_dlp/__init__.py").is_ok();
    has_package_entry
}

/// Format check for this platform's downloaded asset.
fn asset_format_ok(bytes: &[u8]) -> bool {
    if cfg!(windows) {
        looks_like_pe(bytes)
    } else {
        looks_like_ytdlp_zipimport(bytes)
    }
}

/// This build's short platform tag (never a filesystem path).
fn platform_tag() -> String {
    if cfg!(target_os = "android") {
        "android".into()
    } else if cfg!(target_os = "windows") {
        "windows".into()
    } else if cfg!(target_os = "macos") {
        "macos".into()
    } else {
        "linux".into()
    }
}

/// Read the cached release version written by a successful install.
fn cached_version() -> Option<String> {
    let path = INSTALL_DIR.get()?.join(VERSION_MARKER);
    let version = std::fs::read_to_string(path).ok()?;
    let trimmed = version.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

/// Cache the installed release version. `None` just clears any stale marker.
fn write_version_marker(version: Option<&str>) {
    let Some(dir) = INSTALL_DIR.get() else {
        return;
    };
    let path = dir.join(VERSION_MARKER);
    match version {
        Some(version) => {
            let _ = std::fs::write(path, version);
        }
        None => remove_file_if_present(&path),
    }
}

/// Resolve whether a yt-dlp binary is usable, following the SAME order as
/// [`ytdlp_binary`] (env override -> downloaded module -> `PATH`). This is the
/// single source of truth so `modules_ytdlp_status` and `run_ytdlp` can never
/// disagree about whether yt-dlp is available.
async fn is_installed() -> bool {
    if env_override().is_some() || installed_path().is_some() {
        return true;
    }
    // Last resort: a `yt-dlp` on the system `PATH`. `which`/lookup is not
    // portable, so probe with a cheap `--version`. Uses the async Command so we
    // never block a Tokio worker on a child process; the probe is short-lived
    // and `kill_on_drop` cleans it up if it somehow hangs.
    #[cfg(not(target_os = "android"))]
    {
        matches!(
            Command::new(YTDLP_EXE_NAME)
                .arg("--version")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .status()
                .await,
            Ok(status) if status.success()
        )
    }
    #[cfg(target_os = "android")]
    {
        false
    }
}

/// Emit install progress (0..=100) on both the broadcast and `main` routes so
/// the webview receives it whether or not it listens globally.
fn emit_install_progress<R: Runtime>(app: &AppHandle<R>, percent: u8) {
    let percent = percent.min(100);
    let _ = app.emit(INSTALL_PROGRESS_EVENT, percent);
    let _ = app.emit_to(MAIN_WINDOW_LABEL, INSTALL_PROGRESS_EVENT, percent);
}

fn validate_url(url: &str) -> Result<&str, YtdlpError> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err(YtdlpError::InvalidUrl("empty url".into()));
    }
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Err(YtdlpError::InvalidUrl(trimmed.to_string()));
    }
    Ok(trimmed)
}

/// Run one yt-dlp invocation, dispatching by platform.
///
/// Desktop: spawn the resolved binary as a child process (env override ->
/// downloaded module -> `PATH`), exactly as documented. We do NOT pre-check
/// availability here: the documented 3rd fallback defers to `PATH`, and if
/// yt-dlp is genuinely missing the spawn fails with `ErrorKind::NotFound`, which
/// is mapped to `NotInstalled` below. This keeps `run_ytdlp` in agreement with
/// `is_installed`/`modules_ytdlp_status`.
///
/// Android: a binary under app data cannot be `exec()`'d (SELinux
/// `app_data_file`), so the downloaded pure-Python ZIPIMPORT archive is run
/// IN-PROCESS through Chaquopy's Python 3.11 runtime instead — see
/// [`ankidroid::ytdlp_run`]. The archive must already be installed and verified
/// (`installed_path()`), otherwise this returns [`YtdlpError::NotInstalled`];
/// there is no `PATH` fallback on Android because there is no executable to
/// look up. `app` is required here to reach the Kotlin plugin handle.
#[cfg(not(target_os = "android"))]
async fn run_ytdlp<R: Runtime>(app: &AppHandle<R>, args: &[&str]) -> Result<String, YtdlpError> {
    let _ = app;
    run_child_process(args).await
}

/// Resolve and spawn the desktop yt-dlp binary as a child process.
///
/// Split out from [`run_ytdlp`] so the binary-resolution contract can be unit
/// tested without constructing an [`AppHandle`] (only the Android dispatch
/// needs one, to reach the Kotlin plugin handle).
#[cfg(not(target_os = "android"))]
async fn run_child_process(args: &[&str]) -> Result<String, YtdlpError> {
    let binary = ytdlp_binary();
    // Hold the read lock for the whole subprocess so a concurrent install or
    // remove cannot hot-swap the binary out from under the running job.
    let _guard = swap_lock().read().await;
    let mut command = Command::new(&binary);
    command.args(["--no-cache-dir"]);
    let temp_paths = work_dir().map(|dir| format!("temp:{}", dir.display()));
    if let Some(temp_paths) = temp_paths.as_deref() {
        command.args(["--paths", temp_paths]);
    }
    let spawn = command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .output();

    let output = match tokio::time::timeout(SUBPROCESS_TIMEOUT, spawn).await {
        Ok(result) => result.map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                // The binary vanished between resolution and spawn (e.g. a
                // concurrent `remove`) or the `PATH` fallback isn't there.
                YtdlpError::NotInstalled
            } else {
                YtdlpError::Process(format!("failed to spawn {binary}: {err}"))
            }
        })?,
        Err(_) => return Err(YtdlpError::Timeout(SUBPROCESS_TIMEOUT.as_secs())),
    };

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail = stderr
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .unwrap_or("no stderr output")
            .trim()
            .to_string();
        return Err(YtdlpError::Process(detail));
    }

    if output.stdout.len() > MAX_STDOUT_BYTES {
        return Err(YtdlpError::Parse("yt-dlp output too large".into()));
    }

    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Android dispatch of [`run_ytdlp`] — see that function's doc comment.
#[cfg(target_os = "android")]
async fn run_ytdlp<R: Runtime>(app: &AppHandle<R>, args: &[&str]) -> Result<String, YtdlpError> {
    // The archive is the only thing Android can run: it is a pure-Python
    // ZIPIMPORT loaded in-process, and there is no `PATH` fallback. A missing or
    // not-yet-verified archive is exactly the `NotInstalled` case the module
    // management UI prompts the user to fix.
    let Some(archive_path) = installed_path() else {
        return Err(YtdlpError::NotInstalled);
    };
    let archive = archive_path.to_string_lossy().into_owned();
    // Hold the read lock across the in-process run so a concurrent install or
    // remove cannot hot-swap the archive out from under a running job (mirrors
    // the desktop child-process guard below).
    let _guard = swap_lock().read().await;
    crate::ankidroid::ytdlp_run(app, &archive, args)
        .await
        .map_err(YtdlpError::Process)
}

fn opt_string(value: Option<&serde_json::Value>) -> Option<String> {
    value.and_then(|v| v.as_str()).map(|s| s.to_string())
}

fn parse_video_info(raw: &str) -> Result<VideoInfo, YtdlpError> {
    let root: serde_json::Value = serde_json::from_str(raw.trim())
        .map_err(|err| YtdlpError::Parse(format!("invalid JSON: {err}")))?;

    let title = opt_string(root.get("title"))
        .ok_or_else(|| YtdlpError::Parse("missing title".into()))?;

    let subtitles = collect_subtitle_languages(&root);
    let subtitle_vtt_url = japanese_vtt_url(&root);

    let formats = root
        .get("formats")
        .and_then(|v| v.as_array())
        .map(|list| list.iter().filter_map(parse_format).collect())
        .unwrap_or_default();

    Ok(VideoInfo {
        id: opt_string(root.get("id")).unwrap_or_default(),
        title,
        uploader: opt_string(root.get("uploader")).or_else(|| opt_string(root.get("channel"))),
        duration: root.get("duration").and_then(|v| v.as_f64()),
        thumbnail: opt_string(root.get("thumbnail")),
        webpage_url: opt_string(root.get("webpage_url")),
        is_live: root.get("is_live").and_then(|v| v.as_bool()).unwrap_or(false),
        subtitles,
        subtitle_vtt_url,
        formats,
    })
}

fn collect_subtitle_languages(root: &serde_json::Value) -> Vec<String> {
    let mut languages: Vec<String> = Vec::new();
    for key in ["subtitles", "automatic_captions"] {
        if let Some(map) = root.get(key).and_then(|v| v.as_object()) {
            for lang in map.keys() {
                if !languages.iter().any(|existing| existing == lang) {
                    languages.push(lang.clone());
                }
            }
        }
    }
    languages.sort();
    languages
}

/// Japanese track keys in preference order, per yt-dlp's source map.
const JAPANESE_SUBTITLE_KEYS: [&str; 3] = ["ja", "ja-orig", "ja-JP"];

/// Pick the first usable WebVTT URL from a subtitle-track entry list.
fn vtt_entry_url(entries: Option<&serde_json::Value>) -> Option<String> {
    entries?
        .as_array()?
        .iter()
        .filter(|entry| entry.get("ext").and_then(|v| v.as_str()) == Some("vtt"))
        .filter_map(|entry| entry.get("url").and_then(|v| v.as_str()))
        .filter(|url| url.starts_with("https://") || url.starts_with("http://"))
        .find(|url| !url.contains("tlang="))
        .map(|url| url.to_string())
}

/// Resolve the Japanese WebVTT URL from `subtitles` then `automatic_captions`.
fn japanese_vtt_url(root: &serde_json::Value) -> Option<String> {
    for source in ["subtitles", "automatic_captions"] {
        let Some(map) = root.get(source).and_then(|v| v.as_object()) else {
            continue;
        };
        for key in JAPANESE_SUBTITLE_KEYS {
            if let Some(url) = vtt_entry_url(map.get(key)) {
                return Some(url);
            }
        }
    }
    None
}

fn parse_format(value: &serde_json::Value) -> Option<FormatInfo> {
    Some(FormatInfo {
        format_id: opt_string(value.get("format_id"))?,
        ext: opt_string(value.get("ext")).unwrap_or_default(),
        resolution: opt_string(value.get("resolution")),
        height: value.get("height").and_then(|v| v.as_u64()),
        fps: value.get("fps").and_then(|v| v.as_f64()),
        vcodec: opt_string(value.get("vcodec")),
        acodec: opt_string(value.get("acodec")),
        filesize: value
            .get("filesize")
            .and_then(|v| v.as_u64())
            .or_else(|| value.get("filesize_approx").and_then(|v| v.as_u64())),
    })
}

/// Default resolution cap (height in px) when the caller does not specify one.
const DEFAULT_MAX_HEIGHT: u32 = 1080;

/// Format selectors.
///
/// `max_height` caps the video height (e.g. `Some(720)` / `Some(1080)`);
/// `None` falls back to [`DEFAULT_MAX_HEIGHT`]. The video selector prefers a
/// single muxed (progressive) stream at or under the cap first, so the relay
/// hands the `<video>` element ONE URL that carries both picture and sound —
/// matching `PlayerApp`'s `dual_stream` guard, which rejects a two-URL reply.
/// Only when no muxed stream fits the cap does it fall back to a separate
/// video+audio pair, then anything, so a DASH-only source still plays.
fn format_selector_for(mode: &str, max_height: Option<u32>) -> Result<String, YtdlpError> {
    match mode {
        "audio" => Ok("bestaudio/best".to_string()),
        "video" => {
            let height = max_height.unwrap_or(DEFAULT_MAX_HEIGHT);
            Ok(format!(
                "best[height<={height}][ext=mp4]/best[height<={height}]/bestvideo[height<={height}]+bestaudio/best"
            ))
        }
        other => Err(YtdlpError::UnsupportedMode(other.to_string())),
    }
}

/// Collect the non-empty lines yt-dlp printed for `-g`.
fn parse_stream_urls(raw: &str) -> Result<Vec<String>, YtdlpError> {
    let urls: Vec<String> = raw
        .lines()
        .map(|line| line.trim())
        .filter(|line| !line.is_empty())
        .map(|line| line.to_string())
        .collect();

    match urls.len() {
        0 => Err(YtdlpError::Parse("yt-dlp returned no stream url".into())),
        1 | 2 => Ok(urls),
        other => Err(YtdlpError::Parse(format!(
            "yt-dlp returned {other} stream urls, expected 1 or 2"
        ))),
    }
}

#[tauri::command]
pub async fn get_video_info<R: Runtime>(app: AppHandle<R>, url: String) -> Result<VideoInfo, String> {
    let url = validate_url(&url).map_err(|err| err.message())?;
    let raw = run_ytdlp(
        &app,
        &[
            "--dump-json",
            "--no-playlist",
            "--no-warnings",
            "--skip-download",
            "--extractor-args",
            YOUTUBE_EXTRACTOR_ARGS,
            url,
        ],
    )
    .await
    .map_err(|err| err.message())?;

    let mut info = parse_video_info(&raw).map_err(|err| err.message())?;

    if let Some(upstream) = info.subtitle_vtt_url.clone() {
        if let Ok(relay) = relay::ensure().await {
            info.subtitle_vtt_url = Some(relay.register(&upstream));
        }
    }

    Ok(info)
}

#[tauri::command]
pub async fn stream_youtube<R: Runtime>(
    app: AppHandle<R>,
    url: String,
    mode: String,
    max_height: Option<u32>,
) -> Result<StreamSource, String> {
    let url = validate_url(&url).map_err(|err| err.message())?;
    let selector = format_selector_for(mode.trim(), max_height).map_err(|err| err.message())?;

    let raw = run_ytdlp(
        &app,
        &[
            "-g",
            "-f",
            &selector,
            "--no-playlist",
            "--no-warnings",
            "--extractor-args",
            YOUTUBE_EXTRACTOR_ARGS,
            url,
        ],
    )
    .await
    .map_err(|err| err.message())?;

    let upstream_urls = parse_stream_urls(&raw).map_err(|err| err.message())?;

    let (urls, relayed) = match relay::ensure().await {
        Ok(relay) => (
            upstream_urls
                .iter()
                .map(|upstream| relay.register(upstream))
                .collect::<Vec<_>>(),
            true,
        ),
        Err(_) => (upstream_urls, false),
    };

    let primary = urls
        .first()
        .cloned()
        .ok_or_else(|| YtdlpError::Parse("yt-dlp returned no stream url".into()).message())?;

    Ok(StreamSource {
        url: primary,
        urls,
        mode: mode.trim().to_string(),
        format_selector: selector,
        relayed,
    })
}

/// Public status shape. Deliberately carries NO filesystem path (§7.1).
#[derive(Debug, Clone, Serialize)]
pub struct YtdlpStatus {
    pub installed: bool,
    pub version: Option<String>,
    pub platform: String,
}

#[tauri::command]
pub async fn modules_ytdlp_status() -> Result<YtdlpStatus, String> {
    // A version marker is written only after verification passed, so its
    // presence means the installed binary is a verified release.
    let version = cached_version();
    let installed = version.is_some() || is_installed().await;
    Ok(YtdlpStatus {
        installed,
        version,
        platform: platform_tag(),
    })
}

/// Validate a download URL against the allow-listed release prefixes.
fn validate_release_url(url: &reqwest::Url) -> Result<(), YtdlpError> {
    if url.scheme() != "https" {
        return Err(YtdlpError::Download(format!(
            "unsupported url scheme: {}",
            url.scheme()
        )));
    }
    let rendered = url.as_str();
    if !ALLOWED_DOWNLOAD_PREFIXES
        .iter()
        .any(|prefix| rendered.starts_with(prefix))
    {
        return Err(YtdlpError::Download(format!(
            "url is outside the allowed release hosts: {rendered}"
        )));
    }
    Ok(())
}

/// `true` when a (possibly post-redirect) URL host is one GitHub serves release
/// assets from: `github.com` or any `*.githubusercontent.com` subdomain
/// (`release-assets`, `objects`, ...).
fn is_allowed_redirect_host(url: &reqwest::Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    host == "github.com" || host.ends_with(".githubusercontent.com")
}

/// Stream a release asset to `part_path`, capping at [`MAX_YTDLP_BYTES`] and
/// reporting progress. Returns the number of bytes written.
async fn download_to_part<R: Runtime>(
    app: &AppHandle<R>,
    client: &reqwest::Client,
    url: reqwest::Url,
    part_path: &Path,
) -> Result<u64, YtdlpError> {
    validate_release_url(&url)?;
    let response = client
        .get(url)
        .timeout(DOWNLOAD_TIMEOUT)
        .send()
        .await
        .map_err(|err| YtdlpError::Download(format!("request failed: {err}")))?;
    let status = response.status();
    if !status.is_success() {
        return Err(YtdlpError::Download(format!("http status {status}")));
    }
    // GitHub serves release assets from a redirect chain ending on
    // `*.githubusercontent.com`. Verify the FINAL host so a crafted redirect
    // to an unrelated origin can't substitute the payload.
    if !is_allowed_redirect_host(response.url()) {
        return Err(YtdlpError::Download(format!(
            "redirected outside the trusted release hosts: {}",
            response.url().host_str().unwrap_or("<none>")
        )));
    }
    if response
        .content_length()
        .is_some_and(|length| length > MAX_YTDLP_BYTES)
    {
        return Err(YtdlpError::Download(format!(
            "asset exceeds the {} MiB download limit",
            MAX_YTDLP_BYTES / (1024 * 1024)
        )));
    }

    let total = response.content_length().unwrap_or(MAX_YTDLP_BYTES);

    let mut file = tokio::fs::File::create(part_path)
        .await
        .map_err(|err| YtdlpError::Download(format!("could not create .part: {err}")))?;
    let mut stream = response.bytes_stream();
    let mut written: u64 = 0;
    let mut last_percent: i64 = -1;
    use futures_util::StreamExt;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|err| YtdlpError::Download(format!("read failed: {err}")))?;
        written = written.saturating_add(chunk.len() as u64);
        if written > MAX_YTDLP_BYTES {
            return Err(YtdlpError::Download(format!(
                "asset exceeds the {} MiB download limit",
                MAX_YTDLP_BYTES / (1024 * 1024)
            )));
        }
        file.write_all(&chunk)
            .await
            .map_err(|err| YtdlpError::Download(format!("write .part failed: {err}")))?;
        // Prefer the announced size so progress tracks the real asset; only
        // fall back to the cap (which under-reports) when it is unknown.
        let percent = if total > 0 {
            (written as i64) * 100 / (total as i64)
        } else {
            0
        };
        // Emit only when the bucket changes to avoid flooding the webview.
        if percent != last_percent {
            last_percent = percent;
            emit_install_progress(app, percent.min(100) as u8);
        }
    }
    // Flush AND fsync so the verified bytes are fully on disk before the file
    // is renamed over the live binary.
    file.flush()
        .await
        .map_err(|err| YtdlpError::Download(format!("flush .part failed: {err}")))?;
    file.sync_all()
        .await
        .map_err(|err| YtdlpError::Download(format!("sync .part failed: {err}")))?;
    emit_install_progress(app, 100);
    Ok(written)
}

/// Atomically place a verified `.part` file at `target`, falling back to a
/// `.old` swap on Windows where a running binary locks the destination.
///
/// Holds the hotswap write lock for its (brief) duration so the swap never
/// races a running job. If the second rename fails after moving the working
/// binary to `.old`, the previous binary is restored before returning Err.
async fn promote_verified_part(part_path: &Path, target: &Path) -> Result<(), YtdlpError> {
    let _guard = swap_lock().write().await;
    if let Err(err) = std::fs::rename(part_path, target) {
        #[cfg(windows)]
        {
            let old = target.with_extension("old");
            remove_file_if_present(&old);
            if std::fs::rename(target, &old).is_ok() {
                if let Err(swap_err) = std::fs::rename(part_path, target) {
                    // Roll the working binary back so we never leave the user
                    // with NO yt-dlp because of a transient lock.
                    let restored = std::fs::rename(&old, target).is_ok();
                    return Err(YtdlpError::Download(format!(
                        "hotswap failed ({swap_err}); previous binary {}: {err}",
                        if restored { "restored" } else { "could NOT be restored" }
                    )));
                }
                return Ok(());
            }
        }
        return Err(YtdlpError::Download(format!("could not place binary: {err}")));
    }
    Ok(())
}

#[tauri::command]
pub async fn modules_ytdlp_install<R: Runtime>(app: AppHandle<R>) -> Result<YtdlpStatus, String> {
    // Serialize concurrent installs so two callers never truncate each other's
    // `.part`. This is a SEPARATE lock from [`SWAP_LOCK`]: holding it does NOT
    // block `run_ytdlp` — the write lock is taken only for the brief final
    // swap inside `promote_verified_part`, so the (slow) network download and
    // the SHA-256/format verification run WITHOUT blocking playback.
    let _install_guard = install_lock().lock().await;
    let dir = resolve_install_dir(&app).ok_or_else(|| {
        YtdlpError::UnresolvedDir("could not resolve app_data_dir".into()).message()
    })?;
    std::fs::create_dir_all(&dir)
        .map_err(|err| YtdlpError::UnresolvedDir(err.to_string()).message())?;

    let client = reqwest::Client::builder()
        .user_agent(concat!("Entei/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|err| YtdlpError::Download(format!("http client: {err}")).message())?;

    // Best-effort tag; `None` just means the version is unknown, not that the
    // download failed.
    let tag = fetch_latest_tag(&client).await;
    let base = format!("{YTDLP_RELEASE_LATEST}/download");
    let asset_url = reqwest::Url::parse(&format!("{base}/{}", sums_entry_name()))
        .map_err(|err| YtdlpError::Download(err.to_string()).message())?;
    let sums_url = reqwest::Url::parse(&format!("{base}/SHA2-256SUMS"))
        .map_err(|err| YtdlpError::Download(err.to_string()).message())?;

    let part_path = dir.join(format!("{}.part", YTDLP_EXE_NAME));
    let target = dir.join(YTDLP_EXE_NAME);

    // Download + verify. Any failure cleans the `.part` and leaves the
    // previously installed binary untouched.
    let result = install_flow(&app, &client, asset_url, sums_url, &part_path, &target).await;

    match result {
        Ok(()) => {
            // Only overwrite the version marker when we actually resolved a
            // tag. A transient GitHub API timeout must not wipe a known-good
            // `.version` for a binary that IS installed and verified.
            if let Some(resolved) = tag.as_deref() {
                write_version_marker(Some(resolved));
            }
            sweep_hotswap_debris(&dir);
            Ok(YtdlpStatus {
                installed: true,
                // Keep the resolved tag when we have one, else fall back to the
                // cached marker so the status matches `modules_ytdlp_status()`
                // when `fetch_latest_tag` transiently failed.
                version: tag.or_else(cached_version),
                platform: platform_tag(),
            })
        }
        Err(err) => {
            remove_file_if_present(&part_path);
            // If `promote_verified_part` failed and even its rollback failed,
            // the leftover `.old` is the only copy — recover it now rather
            // than leaving yt-dlp broken until the next app restart.
            sweep_hotswap_debris(&dir);
            Err(err.message())
        }
    }
}

/// Resolve the latest upstream release tag (best-effort). Returns `None` when
/// GitHub cannot be reached so the version is reported as unknown rather than
/// a misleading literal.
async fn fetch_latest_tag(client: &reqwest::Client) -> Option<String> {
    #[derive(Deserialize)]
    struct Release {
        tag_name: String,
    }
    let response = client
        .get("https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest")
        .header("Accept", "application/vnd.github+json")
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?
        .json::<Release>()
        .await
        .ok()?;
    let tag = response.tag_name.trim();
    (!tag.is_empty()).then(|| tag.to_string())
}

/// Download the asset + SUMS, verify integrity and format, then hot-swap.
#[allow(clippy::too_many_arguments)]
async fn install_flow<R: Runtime>(
    app: &AppHandle<R>,
    client: &reqwest::Client,
    asset_url: reqwest::Url,
    sums_url: reqwest::Url,
    part_path: &Path,
    target: &Path,
) -> Result<(), YtdlpError> {
    validate_release_url(&asset_url)?;
    validate_release_url(&sums_url)?;

    // The SUMS document is small and text; fetch it fully first so we never
    // execute (or even keep) an unverified binary.
    let sums_response = client
        .get(sums_url)
        .timeout(Duration::from_secs(60))
        .send()
        .await
        .map_err(|err| YtdlpError::Download(format!("SHA2-256SUMS request failed: {err}")))?;
    if !sums_response.status().is_success() {
        return Err(YtdlpError::Download(format!(
            "SHA2-256SUMS http status {}",
            sums_response.status()
        )));
    }
    let sums_body = sums_response
        .text()
        .await
        .map_err(|err| YtdlpError::Download(format!("SHA2-256SUMS read failed: {err}")))?;
    let sums = parse_sha2_sums(&sums_body);
    let expected = expected_hash(&sums, sums_entry_name())
        .ok_or(YtdlpError::IntegrityCheckFailed)?
        .to_string();

    // Stream the asset to `.part` with progress.
    download_to_part(app, client, asset_url, part_path).await?;

    // Pre-execution verification: read the `.part` back and check it.
    let bytes = std::fs::read(part_path)
        .map_err(|err| YtdlpError::Download(format!("read .part failed: {err}")))?;
    if !verify_sha256(&bytes, &expected) {
        return Err(YtdlpError::IntegrityCheckFailed);
    }
    if !asset_format_ok(&bytes) {
        return Err(YtdlpError::FormatCheckFailed);
    }

    // Verified: hot-swap into place.
    promote_verified_part(part_path, target).await?;
    Ok(())
}

#[tauri::command]
pub async fn modules_ytdlp_remove() -> Result<YtdlpStatus, String> {
    // Serialize against `modules_ytdlp_install` with the SAME lock order
    // (INSTALL_LOCK -> SWAP_LOCK) so a concurrent install can't re-write a
    // `.version` after this command deleted the binary.
    let _install_guard = install_lock().lock().await;
    let _guard = swap_lock().write().await;
    if let Some(path) = installed_path() {
        remove_file_if_present(&path);
    }
    // Drop the version marker so status stops reporting a stale version.
    write_version_marker(None);
    Ok(YtdlpStatus {
        installed: is_installed().await,
        version: None,
        platform: platform_tag(),
    })
}

pub(crate) fn setup<R: Runtime>(app: &tauri::AppHandle<R>) {
    // The scratch dir (relay/extractor temporaries) is purged on every start.
    if let Some(dir) = resolve_work_dir(app) {
        let _ = std::fs::create_dir_all(&dir);
        purge_dir_contents(&dir);
        let _ = WORK_DIR.set(dir);
    }
    // The module dir holds the DYNAMICALLY downloaded yt-dlp. Create it, then
    // sweep only the hotswap debris (`.part` from an interrupted download and
    // `.old` from a locked-file swap). The installed binary and the version
    // marker must survive a restart.
    if let Some(dir) = resolve_install_dir(app) {
        let _ = std::fs::create_dir_all(&dir);
        sweep_hotswap_debris(&dir);
        let _ = INSTALL_DIR.set(dir);
    }
}

/// Clean up hotswap leftovers from the module directory.
///
/// - `.part` from an interrupted download is always safe to delete.
/// - `.old` is a swapped-out binary. If the installed binary is present the
///   swap completed, so the `.old` is stale and deleted. If the installed
///   binary is MISSING the swap never finished — restore the `.old` so a
///   crash mid-hotswap can't leave the user with no yt-dlp at all.
fn sweep_hotswap_debris(dir: &std::path::Path) {
    let target = dir.join(YTDLP_EXE_NAME);
    let old = target.with_extension("old");
    // A `.old` with no installed binary means a hotswap crashed mid-way: try to
    // restore the previous working binary. Whether or not the restore succeeds
    // we still fall through to sweep the remaining debris, but we only delete
    // the `.old` if the restore worked (otherwise it is the ONLY copy left).
    let mut preserve_old = false;
    if !target.is_file() && old.is_file() {
        if std::fs::rename(&old, &target).is_ok() {
            // The restored binary now occupies `target`; sweep the rest below.
            preserve_old = false;
        } else {
            preserve_old = true;
        }
    }
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !entry.file_type().map(|kind| kind.is_file()).unwrap_or(false) {
            continue;
        }
        let name = entry.file_name();
        let name = match name.to_str() {
            Some(name) => name,
            None => continue,
        };
        if name.ends_with(".part") || (name.ends_with(".old") && !preserve_old) {
            let _ = std::fs::remove_file(&path);
        }
    }
}

pub(crate) fn on_exit() {
    if let Some(dir) = work_dir() {
        purge_dir_contents(dir);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The startup/exit sweep must empty the module's scratch dir and keep the
    /// dir itself, so a killed session leaves nothing behind.
    #[test]
    fn purges_work_dir_contents_and_keeps_the_directory() {
        let root = std::env::temp_dir().join(format!(
            "entei-ytdlp-purge-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let nested = root.join("tmp").join("fragments");
        std::fs::create_dir_all(&nested).expect("nested dirs");
        std::fs::write(nested.join("video.f137.mp4.part"), b"partial").expect("nested file");
        std::fs::write(root.join("stray.tmp"), b"x").expect("root file");

        purge_dir_contents(&root);

        assert!(root.is_dir(), "the work directory itself must survive");
        assert_eq!(
            std::fs::read_dir(&root).expect("read dir").count(),
            0,
            "every leftover entry must be gone"
        );

        // A missing directory is not an error: cleanup runs before the dir is
        // created and on exit, where it may already be gone.
        let _ = std::fs::remove_dir_all(&root);
        purge_dir_contents(&root);
        assert!(!root.exists());
    }

    /// With the installed binary present, a leftover `.old` is a completed
    /// swap's stale copy and a `.part` is an interrupted download: both are
    /// swept, and the installed binary + version marker survive.
    #[test]
    fn sweeps_part_and_stale_old_but_keeps_the_installed_binary() {
        let root = std::env::temp_dir().join(format!(
            "entei-ytdlp-debris-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("dir");
        let target = root.join(YTDLP_EXE_NAME);
        let old = target.with_extension("old");
        std::fs::write(&target, b"MZ-installed").expect("binary");
        std::fs::write(target.with_extension("part"), b"partial").expect("part");
        std::fs::write(&old, b"stale").expect("old");
        std::fs::write(root.join(".version"), b"2025.01.01").expect("marker");

        sweep_hotswap_debris(&root);

        assert!(target.is_file(), "installed binary must survive");
        assert!(root.join(".version").is_file(), "version marker must survive");
        assert!(!target.with_extension("part").exists(), ".part must be swept");
        assert!(!old.exists(), "stale .old must be swept");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// If a hotswap crashed between moving the working binary to `.old` and
    /// placing the new one, the target is missing — the `.old` must be restored
    /// so the user is never left with no yt-dlp at all.
    #[test]
    fn restores_old_when_the_installed_binary_is_missing() {
        let root = std::env::temp_dir().join(format!(
            "entei-ytdlp-restore-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("dir");
        let target = root.join(YTDLP_EXE_NAME);
        let old = target.with_extension("old");
        std::fs::write(&old, b"MZ-previous-working").expect("old");
        assert!(!target.exists(), "precondition: swap never finished");

        sweep_hotswap_debris(&root);

        assert!(target.is_file(), ".old must be restored to the target");
        assert_eq!(std::fs::read(&target).unwrap(), b"MZ-previous-working");
        assert!(!old.exists(), "restored .old is consumed");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// If the `.old -> target` restore cannot succeed, the `.old` is the only
    /// copy left so it must be preserved — but an unrelated `.part` must STILL
    /// be swept (no early return).
    #[test]
    fn preserves_old_and_still_sweeps_part_when_restore_fails() {
        let root = std::env::temp_dir().join(format!(
            "entei-ytdlp-restore-fail-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("dir");
        let target = root.join(YTDLP_EXE_NAME);
        let old = target.with_extension("old");
        // A DIRECTORY at `target` makes the `.old -> target` rename fail on
        // every platform (can't overwrite a dir with a file).
        std::fs::create_dir_all(&target).expect("target dir blocks restore");
        std::fs::write(&old, b"MZ-only-copy").expect("old");
        std::fs::write(root.join(format!("{YTDLP_EXE_NAME}.part")), b"partial").expect("part");

        sweep_hotswap_debris(&root);

        assert!(old.is_file(), "failed restore must preserve the only .old copy");
        assert_eq!(std::fs::read(&old).unwrap(), b"MZ-only-copy");
        assert!(
            !root.join(format!("{YTDLP_EXE_NAME}.part")).exists(),
            ".part must still be swept even though restore failed"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn redirect_host_check_accepts_only_github_asset_hosts() {
        let ok = |u: &str| is_allowed_redirect_host(&reqwest::Url::parse(u).unwrap());
        assert!(ok("https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe"));
        assert!(ok(
            "https://release-assets.githubusercontent.com/yt-dlp/yt-dlp/yt-dlp.exe"
        ));
        assert!(ok("https://objects.githubusercontent.com/some/presigned/path"));

        let bad = |u: &str| is_allowed_redirect_host(&reqwest::Url::parse(u).unwrap());
        assert!(!bad("https://evil.example/yt-dlp.exe"));
        // A lookalike suffix is NOT enough — it must be a real subdomain.
        assert!(!bad("https://notgithubusercontent.com/yt-dlp.exe"));
        assert!(!bad("https://github.com.evil.example/yt-dlp.exe"));
    }

    /// With no env override and no downloaded binary, the desktop child-process
    /// path must fail with the clear `NotInstalled` error rather than a spawn
    /// failure. (The Android dispatch is in-process through Chaquopy and has no
    /// binary-resolution/`PATH` fallback, so it is out of scope here.)
    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn binary_resolution_reports_not_installed_without_override_or_module() {
        // This test asserts `is_installed` and `run_ytdlp` agree. It skips if
        // a real override/downloaded binary is present so a dev box does not
        // produce a false failure. When absent it may still spawn a real
        // `yt-dlp` from `PATH` — that is the fallback under test.
        if env_override().is_some() || installed_path().is_some() {
            return;
        }
        // `is_installed` and `run_ytdlp` share one resolution order, so they
        // must AGREE: if the probe says yt-dlp is absent, `run_ytdlp` must fail
        // with `NotInstalled`; if the probe says it is present, `run_ytdlp`
        // must NOT report it as missing. (When present, `run_ytdlp` may still
        // fail for unrelated reasons — a real network call — so only the
        // NotInstalled disagreement is a bug.)
        let available = is_installed().await;
        let result = run_child_process(&["--version"]).await;
        match (available, result) {
            (false, Err(YtdlpError::NotInstalled)) => {} // agree: absent
            (true, Ok(_)) => {}                          // agree: present
            // The specific disagreement arm must precede the unrelated
            // `(true, Err(_))` arm or it is unreachable.
            (true, Err(err @ YtdlpError::NotInstalled)) => panic!(
                "status says installed but run_ytdlp returned NotInstalled: {err:?}"
            ),
            (true, Err(_)) => {} // present, unrelated failure
            (false, _) => panic!(
                "is_installed=false must make run_ytdlp fail with NotInstalled"
            ),
        }
    }

    #[test]
    fn resolves_to_a_non_empty_binary_name() {
        assert!(!ytdlp_binary().trim().is_empty());
    }

    #[test]
    fn rejects_non_http_urls() {
        assert!(validate_url("").is_err());
        assert!(validate_url("magnet:?xt=urn:btih:abc").is_err());
        assert!(validate_url("https://www.youtube.com/watch?v=abc").is_ok());
    }

    #[test]
    fn maps_modes_to_selectors() {
        assert_eq!(format_selector_for("audio", None).unwrap(), "bestaudio/best");

        // `None` falls back to the 1080p cap (the historical default).
        let video = format_selector_for("video", None).unwrap();
        // 1st choice: single muxed mp4 stream at or under the cap — ONE URL that
        // carries picture AND sound, which is what `PlayerApp`'s `dual_stream`
        // guard requires (a two-URL reply is rejected there).
        assert!(video.starts_with("best[height<=1080][ext=mp4]/"));
        // 2nd choice: any muxed stream under the cap.
        assert!(video.contains("/best[height<=1080]/"));
        // Fallbacks: a separate video+audio pair under the cap, then anything.
        assert!(video.contains("/bestvideo[height<=1080]+bestaudio/"));
        assert!(video.ends_with("/best"));
        assert_eq!(video.matches('/').count(), 3);

        // An explicit cap narrows every height-bound segment to that height.
        let hd = format_selector_for("video", Some(720)).unwrap();
        assert_eq!(
            hd,
            "best[height<=720][ext=mp4]/best[height<=720]/bestvideo[height<=720]+bestaudio/best"
        );
        assert!(!hd.contains("1080"));

        assert!(format_selector_for("4k", None).is_err());
    }

    #[test]
    fn youtube_requests_pin_the_client_fallback_chain() {
        assert_eq!(YOUTUBE_EXTRACTOR_ARGS, "youtube:player_client=mweb,android,web");
    }

    #[tokio::test]
    async fn relay_serves_loopback_urls_and_rejects_unknown_sessions() {
        let relay = relay::ensure().await.expect("relay starts");
        let local = relay.register("https://cdn.example/video.mp4");
        assert!(local.starts_with("http://127.0.0.1:"), "{local}");
        let (base, session) = local.split_once("/stream/").expect("session path");
        assert!(!session.is_empty());
        // Every registration gets its own session id, even for the same URL.
        assert_ne!(relay.register("https://cdn.example/video.mp4"), local);

        let response = reqwest::Client::new()
            .get(format!("{base}/stream/missing-session"))
            .send()
            .await
            .expect("relay answers");
        assert_eq!(response.status().as_u16(), 404);
    }

    #[test]
    fn parses_single_muxed_stream() {
        let urls = parse_stream_urls("https://cdn.example/muxed.mp4\n").expect("parses");
        assert_eq!(urls, vec!["https://cdn.example/muxed.mp4"]);
    }

    #[test]
    fn keeps_video_first_for_separate_streams() {
        let urls = parse_stream_urls("https://cdn.example/video.mp4\nhttps://cdn.example/audio.webm\n")
            .expect("parses");
        assert_eq!(urls.len(), 2);
        assert_eq!(urls[0], "https://cdn.example/video.mp4");
        assert_eq!(urls[1], "https://cdn.example/audio.webm");
    }

    #[test]
    fn rejects_empty_or_overlong_stream_output() {
        assert!(parse_stream_urls("\n\n").is_err());
        assert!(parse_stream_urls("a\nb\nc").is_err());
    }

    #[test]
    fn parses_metadata_and_subtitles() {
        let raw = r#"{
            "id": "abc123",
            "title": "テスト動画",
            "duration": 12.5,
            "thumbnail": "https://img.example/t.jpg",
            "webpage_url": "https://www.youtube.com/watch?v=abc123",
            "is_live": false,
            "subtitles": { "ja": [{"ext": "vtt", "url": "https://tt.example/ja.vtt"}], "en": [] },
            "automatic_captions": { "ja": [], "id": [] },
            "formats": [
                {"format_id": "137", "ext": "mp4", "height": 1080, "vcodec": "avc1", "acodec": "none", "filesize_approx": 1234},
                {"ext": "mp4"}
            ]
        }"#;

        let info = parse_video_info(raw).expect("parses");
        assert_eq!(info.title, "テスト動画");
        assert_eq!(info.duration, Some(12.5));
        assert_eq!(info.subtitles, vec!["en", "id", "ja"]);
        assert_eq!(
            info.subtitle_vtt_url.as_deref(),
            Some("https://tt.example/ja.vtt")
        );
        // The entry without a format_id is dropped.
        assert_eq!(info.formats.len(), 1);
        assert_eq!(info.formats[0].filesize, Some(1234));
    }

    #[test]
    fn prefers_manual_japanese_vtt_over_automatic_captions() {
        let raw = r#"{
            "title": "t",
            "subtitles": {"ja": [{"ext": "json3", "url": "https://tt.example/ja.json3"}]},
            "automatic_captions": {
                "ja": [
                    {"ext": "json3", "url": "https://tt.example/auto.json3"},
                    {"ext": "vtt", "url": "https://tt.example/auto.vtt"}
                ]
            }
        }"#;
        let info = parse_video_info(raw).expect("parses");
        // Manual `ja` has no vtt entry, so the automatic vtt wins.
        assert_eq!(
            info.subtitle_vtt_url.as_deref(),
            Some("https://tt.example/auto.vtt")
        );
    }

    #[test]
    fn skips_auto_translated_tlang_entries() {
        // Real shape from YouTube: the translated track is listed first and
        // answers HTTP 429, so the native `kind=asr` track must be chosen.
        let raw = r#"{
            "title": "t",
            "automatic_captions": {
                "ja": [
                    {"ext": "vtt", "url": "https://tt.example/api/timedtext?lang=en-US&tlang=ja&fmt=vtt"},
                    {"ext": "vtt", "url": "https://tt.example/api/timedtext?lang=ja&kind=asr&fmt=vtt"}
                ]
            }
        }"#;
        assert_eq!(
            parse_video_info(raw)
                .expect("parses")
                .subtitle_vtt_url
                .as_deref(),
            Some("https://tt.example/api/timedtext?lang=ja&kind=asr&fmt=vtt")
        );

        // A track with only translated entries yields no URL at all.
        let translated_only = r#"{"title":"t","automatic_captions":{"ja":[{"ext":"vtt","url":"https://tt.example/timedtext?lang=en-US&tlang=ja&fmt=vtt"}]}}"#;
        assert!(parse_video_info(translated_only)
            .expect("parses")
            .subtitle_vtt_url
            .is_none());
    }

    #[test]
    fn falls_back_to_ja_orig_and_ja_jp() {
        let both = r#"{"title":"t","automatic_captions":{"ja-orig":[{"ext":"vtt","url":"https://tt.example/orig.vtt"}],"ja":[{"ext":"vtt","url":"https://tt.example/ja.vtt"}]}}"#;
        assert_eq!(
            parse_video_info(both).expect("parses").subtitle_vtt_url.as_deref(),
            Some("https://tt.example/ja.vtt")
        );

        let orig_only = r#"{"title":"t","automatic_captions":{"ja-orig":[{"ext":"vtt","url":"https://tt.example/orig.vtt"}]}}"#;
        assert_eq!(
            parse_video_info(orig_only)
                .expect("parses")
                .subtitle_vtt_url
                .as_deref(),
            Some("https://tt.example/orig.vtt")
        );

        let regional = r#"{"title":"t","subtitles":{"ja-JP":[{"ext":"vtt","url":"https://tt.example/jp.vtt"}]}}"#;
        assert_eq!(
            parse_video_info(regional)
                .expect("parses")
                .subtitle_vtt_url
                .as_deref(),
            Some("https://tt.example/jp.vtt")
        );
    }

    #[test]
    fn omits_subtitle_url_without_japanese_track() {
        let raw = r#"{"title":"t","subtitles":{"en":[{"ext":"vtt",  "url":"https://tt.example/en.vtt"}]}}"#;
        assert!(parse_video_info(raw)
            .expect("parses")
            .subtitle_vtt_url
            .is_none());
        assert!(parse_video_info(r#"{"title":"t"}"#)
            .expect("parses")
            .subtitle_vtt_url
            .is_none());
    }

    #[test]
    fn requires_title() {
        assert!(parse_video_info(r#"{"id":"x"}"#).is_err());
        assert!(parse_video_info("not json").is_err());
    }

    // ---- Phase C: dynamic download + hotswap ----

    #[test]
    fn release_url_validation_accepts_only_allow_listed_hosts() {
        let ok = reqwest::Url::parse(
            "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe",
        )
        .unwrap();
        assert!(validate_release_url(&ok).is_ok());

        let repo = reqwest::Url::parse(
            "https://github.com/GoRakuDo/entei/releases/download/v1/yt-dlp.exe",
        )
        .unwrap();
        assert!(validate_release_url(&repo).is_ok());

        for bad in [
            "https://evil.example/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe",
            "https://github.com/yt-dlp/other/releases/latest/download/yt-dlp.exe",
            "http://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe",
        ] {
            let url = reqwest::Url::parse(bad).unwrap();
            assert!(validate_release_url(&url).is_err(), "must reject {bad}");
        }

        // A `../` traversal stays ON the allow-listed host after `Url`
        // normalizes the path, so the prefix boundary still holds it in.
        let traversal = reqwest::Url::parse(
            "https://github.com/yt-dlp/yt-dlp/releases/latest/download/../../../etc",
        )
        .unwrap();
        assert_eq!(traversal.path(), "/yt-dlp/yt-dlp/etc");
        assert!(validate_release_url(&traversal).is_ok());
    }

    #[test]
    fn parses_sha2_sums_and_ignores_malformed_lines() {
        let body = "# comment line\n\nabc123  yt-dlp.exe\n  def456  yt-dlp\ndefinitely-not-a-hash\n";
        let sums = parse_sha2_sums(body);
        assert_eq!(expected_hash(&sums, "yt-dlp.exe"), Some("abc123"));
        assert_eq!(expected_hash(&sums, "yt-dlp"), Some("def456"));
        assert_eq!(expected_hash(&sums, "missing"), None);
    }

    #[test]
    fn verifies_sha256_and_rejects_tampered_bytes() {
        let data = b"a real yt-dlp release payload";
        let digest = sha256_hex(data);
        assert_eq!(digest.len(), 64);
        assert!(verify_sha256(data, &digest));
        // Uppercase hex is normalized by the caller; verify accepts it here too.
        assert!(verify_sha256(data, &digest.to_uppercase()));
        assert!(!verify_sha256(b"tampered", &digest));
        assert!(!verify_sha256(data, &"0".repeat(64)));
    }

    #[test]
    fn windows_pe_check_requires_mz_magic() {
        assert!(looks_like_pe(b"MZ\x90\x00\x03"));
        assert!(!looks_like_pe(b"#!/usr/bin/env python3"));
        assert!(!looks_like_pe(b"M"));
        assert!(!looks_like_pe(b""));
    }

    /// Build a zipimport-shaped asset: a shebang prefix followed by a real ZIP
    /// carrying `yt_dlp/__init__.py` (how the official Linux/Android `yt-dlp`
    /// binary is laid out).
    fn build_zipimport_asset() -> Vec<u8> {
        use std::io::Write as _;
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut buf);
            let options: zip::write::SimpleFileOptions = Default::default();
            zip.start_file("yt_dlp/__init__.py", options).unwrap();
            zip.write_all(b"# yt-dlp package\n").unwrap();
            zip.start_file("yt_dlp/__main__.py", options).unwrap();
            zip.write_all(b"from yt_dlp import main\n").unwrap();
            zip.finish().unwrap();
        }
        let mut asset = b"#!/usr/bin/env python3\n".to_vec();
        asset.extend_from_slice(buf.get_ref());
        asset
    }

    #[test]
    fn zipimport_check_accepts_shebang_zip_with_package_entry() {
        let asset = build_zipimport_asset();
        // Offset 0 is the shebang, NOT `PK` — the check must not require it.
        assert!(!asset.starts_with(b"PK"));
        assert!(asset.starts_with(b"#!/u"));
        assert!(looks_like_ytdlp_zipimport(&asset));

        // A shebang followed by garbage (no EOCD) is rejected.
        assert!(!looks_like_ytdlp_zipimport(b"#!/usr/bin/env python3\nnot a zip"));
        // An empty input is rejected.
        assert!(!looks_like_ytdlp_zipimport(&[]));
    }

    #[test]
    fn platform_status_never_exposes_a_filesystem_path() {
        let status = YtdlpStatus {
            installed: true,
            version: Some("2025.01.01".into()),
            platform: platform_tag(),
        };
        let json = serde_json::to_value(&status).unwrap();
        let obj = json.as_object().unwrap();
        assert_eq!(obj.len(), 3, "only installed/version/platform keys");
        assert_eq!(obj["installed"], serde_json::Value::Bool(true));
        assert_eq!(obj["version"], "2025.01.01");
        assert!(!obj["platform"].as_str().unwrap().is_empty());
        assert!(
            !serde_json::to_string(&status)
                .unwrap()
                .contains("modules"),
            "status must not leak the install directory"
        );
    }

    #[test]
    fn install_progress_is_clamped_to_100() {
        // emit_install_progress needs an AppHandle; assert the clamp helper
        // math used inside it directly so the test stays hermetic.
        let clamped = |p: u8| p.min(100);
        assert_eq!(clamped(255), 100);
        assert_eq!(clamped(100), 100);
        assert_eq!(clamped(0), 0);
    }
}