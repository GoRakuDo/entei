//! Onboarding auto-install of Entei's bundled Yomitan dictionary set.
//!
//! One fixed Google Drive URL (provided by Yosia) serves a `.7z` containing a
//! single Yomitan export JSON (Dexie format, ~586 MB uncompressed). The flow is
//! download → extract (pure-Rust `sevenz-rust`, no external `7z` binary) →
//! import through the existing Dexie importer, reporting progress on
//! [`PROGRESS_EVENT`] as `{ phase, percent }`.
//!
//! Everything transient lives under `app_data_dir/yomitan-autodownload-tmp` and
//! is removed by [`TempWorkspace`]'s `Drop` on both success and failure. A done
//! marker (`yomitan-autodownload-done`) next to the dictionary DB keeps a second
//! session from re-downloading; the install command additionally skips when the
//! dictionary DB already has any dictionary.
//!
//! The URL is a constant, carries no secret, and may be logged freely.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use reqwest::header::{CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE, RANGE};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};

use crate::yomitan::DictionarySummary;

/// The fixed source of the Yomitan dictionary bundle (Yosia-designated).
/// Measured: HTTP 200, `application/octet-stream`, `Content-Length: 40327797`.
pub const AUTODOWNLOAD_URL: &str = "https://drive.usercontent.google.com/download?id=1eNaXF3tD36dEv704Y3y8EiZQ6VvPoWqO&export=download";

/// Tauri event carrying [`AutodownloadProgress`] (`{ phase, percent }`).
/// One colon, like the other Yomitan events: a `scheme://name` shape is a URL,
/// not an event name the webview can subscribe to.
pub const PROGRESS_EVENT: &str = "yomitan-autodownload:progress";

/// Phase labels carried by [`AutodownloadProgress::phase`].
pub const PHASE_DOWNLOADING: &str = "downloading";
pub const PHASE_EXTRACTING: &str = "extracting";
pub const PHASE_IMPORTING: &str = "importing";

/// Marker file (`app_data_dir/yomitan-autodownload-done`) written only after a
/// complete download + extract + import. Re-installing later needs a separate
/// reset flag, as specified.
pub const DONE_MARKER_FILE_NAME: &str = "yomitan-autodownload-done";

/// Scratch directory under `app_data_dir` for the archive and extracted JSON.
pub const TEMP_DIR_NAME: &str = "yomitan-autodownload-tmp";

/// Downloaded `.7z` file name inside the scratch directory.
pub const ARCHIVE_FILE_NAME: &str = "dictionary.7z";

/// Extracted JSON file name inside the scratch directory.
pub const EXTRACTED_FILE_NAME: &str = "dictionary.json";

/// Probe timeout: a reachable host answers in well under this; an offline or
/// black-holed network fails the check instead of stalling onboarding.
/// Measured: Google Drive's slow tail was 12.8 s, so 6 s timed out spuriously.
const PROBE_TIMEOUT: Duration = Duration::from_secs(15);

/// Probe connect timeout, capped by the caller's overall `timeout`.
const PROBE_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

/// Delay before the single retry after a transport error / timeout.
const PROBE_RETRY_DELAY: Duration = Duration::from_millis(300);

/// Download timeouts: connect must be quick, the whole 40 MB transfer gets a
/// generous ceiling so a stalled connection still fails instead of pinning.
const DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const DOWNLOAD_TOTAL_TIMEOUT: Duration = Duration::from_secs(15 * 60);

/// Copy buffer for streaming (download chunks come from reqwest; extraction
/// reads through this size).
const EXTRACT_CHUNK_SIZE: usize = 64 * 1024;

/// Hard cap on the downloaded archive (200 MiB). A swapped or corrupted bundle
/// must not fill the disk: exceeding it aborts the download and removes the
/// partial file.
pub const MAX_DOWNLOAD_BYTES: u64 = 200 * 1024 * 1024;

/// Hard cap on the extracted dictionary JSON (2 GiB), enforced against both the
/// archive entry's declared size and the bytes actually written.
pub const MAX_EXTRACT_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// Preferred file-name prefix of the bundled Yomitan export JSON
/// (`yomitan-dictionaries-<timestamp>.json`).
const DICTIONARY_JSON_PREFIX: &str = "yomitan-dictionaries-";

/// Result of `yomitan_autodownload_probe`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutodownloadProbe {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_length: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    /// True when the dictionary DB already holds a dictionary or a previous
    /// autodownload wrote its done marker; onboarding then skips this step.
    pub has_dictionary: bool,
}

impl AutodownloadProbe {
    fn unavailable() -> Self {
        Self {
            ok: false,
            content_length: None,
            filename: None,
            has_dictionary: false,
        }
    }
}

/// Progress payload emitted on [`PROGRESS_EVENT`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutodownloadProgress {
    pub phase: String,
    pub percent: u32,
}

impl AutodownloadProgress {
    pub fn new(phase: &str, percent: u32) -> Self {
        Self {
            phase: phase.to_string(),
            percent: percent.min(100),
        }
    }
}

/// Result of `yomitan_autodownload_install`. The command never throws; every
/// outcome is one of these shapes:
/// - `{ ok: true, dictionaries: [...] }` — installed
/// - `{ skipped: true }` — already imported / done marker present
/// - `{ ok: false, error: "..." }` — failed (temp files cleaned up)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AutodownloadResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ok: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dictionaries: Option<Vec<DictionarySummary>>,
}

impl AutodownloadResult {
    pub fn installed(dictionaries: Vec<DictionarySummary>) -> Self {
        Self {
            ok: Some(true),
            dictionaries: Some(dictionaries),
            ..Self::default()
        }
    }

    pub fn skipped() -> Self {
        Self {
            skipped: Some(true),
            ..Self::default()
        }
    }

    pub fn failed(error: impl Into<String>) -> Self {
        Self {
            ok: Some(false),
            error: Some(error.into()),
            ..Self::default()
        }
    }
}

/// Whole percent of `done / total`, clamped to 0..=100; 0 when `total` is unknown.
pub fn percent_of(done: u64, total: u64) -> u32 {
    if total == 0 {
        return 0;
    }
    ((done as f64 / total as f64) * 100.0).clamp(0.0, 100.0) as u32
}

/// Serialises install attempts. The second caller waits for the first to finish
/// and then sees its outcome (done marker / dictionaries exist → `skipped`),
/// so a double-start can never download or import twice concurrently.
pub fn install_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// Path of the done marker inside `app_data_dir`.
pub fn done_marker_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(DONE_MARKER_FILE_NAME)
}

/// Whether a previous autodownload completed.
pub fn is_done_marker_present(app_data_dir: &Path) -> bool {
    done_marker_path(app_data_dir).is_file()
}

/// Record a completed autodownload. Content is self-describing (source URL).
pub fn write_done_marker(app_data_dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(app_data_dir)
        .map_err(|e| format!("failed to create {}: {e}", app_data_dir.display()))?;
    std::fs::write(done_marker_path(app_data_dir), format!("{AUTODOWNLOAD_URL}\n"))
        .map_err(|e| format!("failed to write autodownload marker: {e}"))
}

/// Scratch workspace under `app_data_dir`; its directory is removed on drop so
/// neither a successful run nor any failure leaves the ~600 MB files behind.
pub struct TempWorkspace {
    dir: PathBuf,
}

impl TempWorkspace {
    pub fn create(app_data_dir: &Path) -> Result<Self, String> {
        let dir = app_data_dir.join(TEMP_DIR_NAME);
        // A previous aborted run (app killed mid-install) may have left files.
        if dir.exists() {
            let _ = std::fs::remove_dir_all(&dir);
        }
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("failed to create {}: {e}", dir.display()))?;
        Ok(Self { dir })
    }

    pub fn path(&self) -> &Path {
        &self.dir
    }
}

impl Drop for TempWorkspace {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// True when onboarding must skip the dictionary setup step: the dictionary DB
/// already holds a dictionary, or a previous autodownload completed (done
/// marker present).
pub fn has_existing_dictionary(has_dictionaries_in_db: bool, done_marker_present: bool) -> bool {
    has_dictionaries_in_db || done_marker_present
}

/// Check whether the fixed bundle URL answers, without throwing. Offline, 4xx,
/// 5xx and timeouts all answer `{ ok: false }`.
pub async fn probe() -> AutodownloadProbe {
    probe_url(AUTODOWNLOAD_URL, PROBE_TIMEOUT).await
}

/// Onboarding probe that short-circuits when a dictionary already exists: no
/// network round trip, and `has_dictionary: true` tells the UI to skip the
/// setup step entirely (the `ok: false` value is meaningless in that case).
pub async fn probe_for_onboarding(has_existing_dictionary: bool) -> AutodownloadProbe {
    if has_existing_dictionary {
        return AutodownloadProbe {
            ok: false,
            content_length: None,
            filename: None,
            has_dictionary: true,
        };
    }
    probe().await
}

/// Probe `url` with a single 1-byte Range GET. Google Drive answers that
/// directly with `206` + `Content-Range` + `Content-Disposition`. The body is
/// never consumed: the connection is dropped right after the headers, so the
/// transfer stops without downloading the bundle.
///
/// - `2xx` → `ok: true` with the total length and filename from the headers.
/// - explicit `4xx`/`5xx` → `ok: false` immediately, no retry (fail-closed),
///   except `416`/`405`/`501` which fall back to one legacy HEAD probe.
/// - transport error / timeout → retried once after [`PROBE_RETRY_DELAY`].
///
/// `timeout` is a single overall deadline shared by every attempt (retry and
/// HEAD fallback included), so the total wait never exceeds it.
pub async fn probe_url(url: &str, timeout: Duration) -> AutodownloadProbe {
    let client = match reqwest::Client::builder()
        .connect_timeout(PROBE_CONNECT_TIMEOUT.min(timeout))
        .timeout(timeout)
        .build()
    {
        Ok(client) => client,
        Err(_) => return AutodownloadProbe::unavailable(),
    };
    let deadline = std::time::Instant::now() + timeout;

    for attempt in 0..2 {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() {
            return AutodownloadProbe::unavailable();
        }
        match client
            .get(url)
            .header(RANGE, "bytes=0-0")
            .timeout(remaining)
            .send()
            .await
        {
            Ok(response) => {
                let status = response.status();
                if status.is_success() {
                    let total = response
                        .headers()
                        .get(CONTENT_RANGE)
                        .and_then(|value| value.to_str().ok())
                        .and_then(parse_content_range_total);
                    return AutodownloadProbe {
                        ok: true,
                        content_length: total
                            .or_else(|| content_length_from_headers(response.headers())),
                        filename: filename_from_headers(response.headers()),
                        has_dictionary: false,
                    };
                }
                if matches!(
                    status,
                    StatusCode::RANGE_NOT_SATISFIABLE
                        | StatusCode::METHOD_NOT_ALLOWED
                        | StatusCode::NOT_IMPLEMENTED
                ) {
                    return probe_with_head(&client, url, deadline).await;
                }
                return AutodownloadProbe::unavailable();
            }
            Err(err) => {
                // Only transient transport/timeout errors are worth one retry;
                // builder/redirect errors would fail identically again.
                if attempt == 0 && !err.is_builder() && !err.is_redirect() {
                    let remaining =
                        deadline.saturating_duration_since(std::time::Instant::now());
                    if remaining <= PROBE_RETRY_DELAY {
                        return AutodownloadProbe::unavailable();
                    }
                    tokio::time::sleep(PROBE_RETRY_DELAY).await;
                } else {
                    return AutodownloadProbe::unavailable();
                }
            }
        }
    }

    AutodownloadProbe::unavailable()
}

/// Legacy fallback for servers that reject Range requests (416/405/501).
/// Shares the caller's deadline so it cannot extend the probe's total wait.
async fn probe_with_head(
    client: &reqwest::Client,
    url: &str,
    deadline: std::time::Instant,
) -> AutodownloadProbe {
    let remaining = deadline.saturating_duration_since(std::time::Instant::now());
    if remaining.is_zero() {
        return AutodownloadProbe::unavailable();
    }
    if let Ok(response) = client.head(url).timeout(remaining).send().await {
        let status = response.status();
        if status.is_success() {
            return AutodownloadProbe {
                ok: true,
                // A HEAD response has an empty body, so `response.content_length()`
                // reports 0; read the Content-Length header directly instead.
                content_length: content_length_from_headers(response.headers()),
                filename: filename_from_headers(response.headers()),
                has_dictionary: false,
            };
        }
    }
    AutodownloadProbe::unavailable()
}

fn filename_from_headers(headers: &reqwest::header::HeaderMap) -> Option<String> {
    headers
        .get(CONTENT_DISPOSITION)
        .and_then(|value| value.to_str().ok())
        .and_then(parse_content_disposition_filename)
}

/// Parse the `Content-Length` header as a number (`None` when absent/invalid).
fn content_length_from_headers(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    headers
        .get(CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse().ok())
}

/// Extract the plain `filename` parameter from a `Content-Disposition` value.
/// Only the quoted/unquoted ASCII form is needed (`filename*` is not used by
/// this endpoint); an empty value is ignored.
fn parse_content_disposition_filename(value: &str) -> Option<String> {
    for part in value.split(';') {
        let part = part.trim();
        let Some((key, raw)) = part.split_once('=') else {
            continue;
        };
        if !key.trim().eq_ignore_ascii_case("filename") {
            continue;
        }
        let name = raw.trim().trim_matches('"').trim();
        if !name.is_empty() {
            return Some(name.to_string());
        }
    }
    None
}

/// Extract the total length from a `Content-Range: bytes 0-0/40327797` value.
fn parse_content_range_total(value: &str) -> Option<u64> {
    let (_, total) = value.rsplit_once('/')?;
    let total = total.trim();
    if total == "*" {
        return None;
    }
    total.parse().ok()
}

/// Stream `url` into `dest` (async, chunk by chunk), reporting whole-percent
/// progress. `dest`'s parent directory is created if missing. The transfer is
/// capped at [`MAX_DOWNLOAD_BYTES`].
pub async fn download_to_file<F: FnMut(u32)>(
    url: &str,
    dest: &Path,
    on_progress: &mut F,
) -> Result<(), String> {
    download_to_file_with_limit(url, dest, MAX_DOWNLOAD_BYTES, on_progress).await
}

/// [`download_to_file`] with an explicit byte ceiling; any failure (limit
/// exceeded, truncated body, transport error) removes the partial `dest`.
pub async fn download_to_file_with_limit<F: FnMut(u32)>(
    url: &str,
    dest: &Path,
    max_bytes: u64,
    on_progress: &mut F,
) -> Result<(), String> {
    let result = download_to_file_inner(url, dest, max_bytes, on_progress).await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(dest).await;
    }
    result
}

async fn download_to_file_inner<F: FnMut(u32)>(
    url: &str,
    dest: &Path,
    max_bytes: u64,
    on_progress: &mut F,
) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .connect_timeout(DOWNLOAD_CONNECT_TIMEOUT)
        .timeout(DOWNLOAD_TOTAL_TIMEOUT)
        .build()
        .map_err(|e| format!("failed to build download client: {e}"))?;
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("http status {status}"));
    }
    let total = response.content_length();
    if let Some(total) = total {
        if total > max_bytes {
            return Err(format!(
                "the download exceeds the size limit ({total} > {max_bytes} bytes)"
            ));
        }
    }

    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| format!("failed to create {}: {e}", parent.display()))?;
        }
    }
    let mut file = tokio::fs::File::create(dest)
        .await
        .map_err(|e| format!("failed to create {}: {e}", dest.display()))?;

    use tokio::io::AsyncWriteExt;
    let mut received: u64 = 0;
    let mut last_percent: Option<u32> = Some(0);
    on_progress(0);
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("failed to read body: {e}"))?
    {
        received += chunk.len() as u64;
        if received > max_bytes {
            return Err(format!(
                "the download exceeded the size limit ({max_bytes} bytes)"
            ));
        }
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("failed to write {}: {e}", dest.display()))?;
        let percent = percent_of(received, total.unwrap_or(0));
        if last_percent != Some(percent) {
            last_percent = Some(percent);
            on_progress(percent);
        }
    }
    file.flush()
        .await
        .map_err(|e| format!("failed to flush {}: {e}", dest.display()))?;

    if received == 0 {
        return Err("the download returned an empty body".to_string());
    }
    if let Some(total) = total {
        if received < total {
            return Err(format!(
                "the download stopped early ({received} of {total} bytes)"
            ));
        }
    }
    if last_percent != Some(100) {
        on_progress(100);
    }
    Ok(())
}

/// File-name part of a 7z entry name (which may use `/` or `\` separators).
fn entry_file_name(name: &str) -> &str {
    name.rsplit(['/', '\\']).next().unwrap_or(name)
}

/// Whether a 7z entry name is the Yomitan JSON backup we extract. macOS
/// metadata (`__MACOSX/`) and hidden files are skipped.
fn is_dictionary_json_entry(name: &str) -> bool {
    if name.starts_with("__MACOSX/") {
        return false;
    }
    let file_name = entry_file_name(name);
    if file_name.starts_with('.') {
        return false;
    }
    file_name.to_ascii_lowercase().ends_with(".json")
}

/// Select the dictionary JSON entry among `(name, declared_size)` candidates.
///
/// An archive may carry several `.json` files; the Yomitan export named
/// `yomitan-dictionaries-*.json` wins, otherwise the largest `.json` is taken.
/// Returns the entry name and its declared uncompressed size, or `None` when
/// the archive holds no candidate.
pub fn select_dictionary_json_entry<'a, I>(entries: I) -> Option<(String, u64)>
where
    I: IntoIterator<Item = (&'a str, u64)>,
{
    let mut preferred: Option<(&'a str, u64)> = None;
    let mut largest: Option<(&'a str, u64)> = None;
    for (name, size) in entries {
        if !is_dictionary_json_entry(name) {
            continue;
        }
        let file_name = entry_file_name(name).to_ascii_lowercase();
        if file_name.starts_with(DICTIONARY_JSON_PREFIX) {
            if preferred.is_none_or(|(_, best)| size > best) {
                preferred = Some((name, size));
            }
        }
        if largest.is_none_or(|(_, best)| size > best) {
            largest = Some((name, size));
        }
    }
    preferred
        .or(largest)
        .map(|(name, size)| (name.to_string(), size))
}

/// Stream the selected Yomitan JSON entry of a `.7z` archive into `dest`.
///
/// Pure Rust (`sevenz-rust`); the archive is never buffered whole. Progress is
/// the extracted byte count against the entry's declared uncompressed size.
/// The extracted JSON is capped at [`MAX_EXTRACT_BYTES`]; any failure removes
/// the partial `dest`. Returns the extracted path, or an error when no JSON
/// entry exists.
pub fn extract_dictionary_json(
    archive: &Path,
    dest: &Path,
    on_progress: &mut dyn FnMut(u32),
) -> Result<PathBuf, String> {
    extract_dictionary_json_with_limit(archive, dest, MAX_EXTRACT_BYTES, on_progress)
}

/// [`extract_dictionary_json`] with an explicit byte ceiling, enforced against
/// both the entry's declared size and the bytes actually written.
pub fn extract_dictionary_json_with_limit(
    archive: &Path,
    dest: &Path,
    max_bytes: u64,
    on_progress: &mut dyn FnMut(u32),
) -> Result<PathBuf, String> {
    match extract_dictionary_json_inner(archive, dest, max_bytes, on_progress) {
        Ok(()) => Ok(dest.to_path_buf()),
        Err(error) => {
            let _ = std::fs::remove_file(dest);
            Err(error)
        }
    }
}

fn extract_dictionary_json_inner(
    archive: &Path,
    dest: &Path,
    max_bytes: u64,
    on_progress: &mut dyn FnMut(u32),
) -> Result<(), String> {
    let mut reader =
        sevenz_rust::SevenZReader::open(archive, sevenz_rust::Password::empty())
            .map_err(|e| format!("failed to open 7z archive {}: {e}", archive.display()))?;

    // Pick the target from the archive's file table before decoding any stream.
    let candidates: Vec<(String, u64)> = reader
        .archive()
        .files
        .iter()
        .filter(|entry| !entry.is_directory())
        .map(|entry| (entry.name().to_string(), entry.size()))
        .collect();
    let (target_name, declared_size) =
        select_dictionary_json_entry(candidates.iter().map(|(name, size)| (name.as_str(), *size)))
            .ok_or_else(|| {
                "the 7z archive did not contain a JSON dictionary file".to_string()
            })?;
    if declared_size > max_bytes {
        return Err(format!(
            "the extracted dictionary exceeds the size limit ({declared_size} > {max_bytes} bytes)"
        ));
    }

    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create {}: {e}", parent.display()))?;
        }
    }

    let mut extracted = false;
    let mut last_percent: Option<u32> = None;
    let target_name = target_name.as_str();
    let result = reader.for_each_entries(|entry, reader| {
        if entry.is_directory() || entry.name() != target_name {
            // Drain skipped entries so a solid archive's decoder stays aligned.
            std::io::copy(reader, &mut std::io::sink())?;
            return Ok(true);
        }

        let total = entry.size();
        let mut out = std::io::BufWriter::new(std::fs::File::create(dest)?);
        let mut buffer = vec![0u8; EXTRACT_CHUNK_SIZE];
        let mut written: u64 = 0;
        loop {
            let read = reader.read(&mut buffer)?;
            if read == 0 {
                break;
            }
            written += read as u64;
            if written > max_bytes {
                return Err(sevenz_rust::Error::other(format!(
                    "the extracted dictionary exceeded the size limit ({max_bytes} bytes)"
                )));
            }
            out.write_all(&buffer[..read])?;
            let percent = percent_of(written, total);
            if last_percent != Some(percent) {
                last_percent = Some(percent);
                on_progress(percent);
            }
        }
        out.flush()?;
        extracted = true;
        // The bundle carries a single JSON; stop after writing it.
        Ok(false)
    });

    if let Err(error) = result {
        return Err(format!(
            "failed to extract {}: {error}",
            archive.display()
        ));
    }
    if !extracted {
        return Err("the 7z archive did not contain a JSON dictionary file".to_string());
    }
    if last_percent != Some(100) {
        on_progress(100);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn percent_is_clamped_and_zero_for_unknown_total() {
        assert_eq!(percent_of(0, 0), 0);
        assert_eq!(percent_of(100, 0), 0);
        assert_eq!(percent_of(0, 200), 0);
        assert_eq!(percent_of(50, 200), 25);
        assert_eq!(percent_of(200, 200), 100);
        // A lying server (more bytes than announced) must not emit > 100.
        assert_eq!(percent_of(300, 200), 100);
    }

    #[test]
    fn result_shapes_match_the_contract() {
        assert_eq!(
            serde_json::to_value(AutodownloadResult::skipped()).unwrap(),
            serde_json::json!({ "skipped": true })
        );
        assert_eq!(
            serde_json::to_value(AutodownloadResult::failed("boom")).unwrap(),
            serde_json::json!({ "ok": false, "error": "boom" })
        );
        let installed = AutodownloadResult::installed(Vec::new());
        assert_eq!(
            serde_json::to_value(&installed).unwrap(),
            serde_json::json!({ "ok": true, "dictionaries": [] })
        );
    }

    #[test]
    fn progress_carries_phase_and_clamped_percent() {
        let progress = AutodownloadProgress::new(PHASE_EXTRACTING, 140);
        assert_eq!(
            serde_json::to_value(&progress).unwrap(),
            serde_json::json!({ "phase": "extracting", "percent": 100 })
        );
    }

    #[test]
    fn content_disposition_filename_is_parsed() {
        assert_eq!(
            parse_content_disposition_filename(
                "attachment; filename=\"yomitan-dictionaries-2026-12-23-09-37-19-2.7z\""
            ),
            Some("yomitan-dictionaries-2026-12-23-09-37-19-2.7z".to_string())
        );
        assert_eq!(
            parse_content_disposition_filename("attachment; filename=plain.7z"),
            Some("plain.7z".to_string())
        );
        assert_eq!(parse_content_disposition_filename("attachment"), None);
        assert_eq!(
            parse_content_disposition_filename("attachment; filename=\"\""),
            None
        );
    }

    #[test]
    fn content_range_total_is_parsed() {
        assert_eq!(parse_content_range_total("bytes 0-0/40327797"), Some(40327797));
        assert_eq!(parse_content_range_total("bytes 0-0/*"), None);
        assert_eq!(parse_content_range_total("garbage"), None);
    }

    #[tokio::test]
    async fn probe_answers_ok_false_when_the_host_is_unreachable() {
        // Port 1 on loopback refuses instantly; the probe must swallow the
        // transport failure and answer ok:false rather than throwing.
        let probe = probe_url("http://127.0.0.1:1/none.7z", Duration::from_millis(500)).await;
        assert!(!probe.ok);
        assert_eq!(probe.content_length, None);
        assert_eq!(probe.filename, None);
    }

    #[tokio::test]
    async fn probe_answers_ok_false_for_a_server_error_without_retry() {
        // A local server answering 500 must map to ok:false after ONE request.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 512];
            use tokio::io::AsyncReadExt;
            let _ = socket.read(&mut buf).await;
            use tokio::io::AsyncWriteExt;
            let _ = socket
                .write_all(b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\n\r\n")
                .await;
            // A retry would open a second connection; none may arrive.
            assert!(
                tokio::time::timeout(Duration::from_millis(500), listener.accept())
                    .await
                    .is_err(),
                "explicit 500 must not be retried"
            );
        });
        let probe = probe_url(&format!("http://{addr}/x"), Duration::from_secs(2)).await;
        assert!(!probe.ok);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn probe_answers_ok_false_for_a_not_found_without_retry() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 512];
            use tokio::io::AsyncReadExt;
            let _ = socket.read(&mut buf).await;
            use tokio::io::AsyncWriteExt;
            let _ = socket
                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
                .await;
            assert!(
                tokio::time::timeout(Duration::from_millis(500), listener.accept())
                    .await
                    .is_err(),
                "explicit 404 must not be retried"
            );
        });
        let probe = probe_url(&format!("http://{addr}/x"), Duration::from_secs(2)).await;
        assert!(!probe.ok);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn probe_reads_range_get_206_headers_in_one_request() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            use tokio::io::AsyncReadExt;
            let read = socket.read(&mut buf).await.unwrap();
            let request = String::from_utf8_lossy(&buf[..read]).to_ascii_lowercase();
            assert!(
                request.starts_with("get "),
                "probe must use GET, got: {request}"
            );
            assert!(
                request.contains("range: bytes=0-0"),
                "probe must send Range: bytes=0-0, got: {request}"
            );
            use tokio::io::AsyncWriteExt;
            let _ = socket
                .write_all(
                    b"HTTP/1.1 206 Partial Content\r\n\
Content-Range: bytes 0-0/40327797\r\n\
Content-Disposition: attachment; filename=\"yomitan-dictionaries-2026-12-23-09-37-19-2.7z\"\r\n\
Content-Length: 1\r\n\
Connection: close\r\n\r\nX",
                )
                .await;
        });
        let probe = probe_url(&format!("http://{addr}/x"), Duration::from_secs(2)).await;
        assert!(probe.ok);
        assert_eq!(probe.content_length, Some(40327797));
        assert_eq!(
            probe.filename.as_deref(),
            Some("yomitan-dictionaries-2026-12-23-09-37-19-2.7z")
        );
        assert!(!probe.has_dictionary);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn probe_retries_once_after_a_transport_error() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            // First attempt: drop the connection without answering.
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = socket.read(&mut buf).await;
            drop(socket);
            // Second attempt: answer with a valid 206.
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = socket.read(&mut buf).await;
            let _ = socket
                .write_all(
                    b"HTTP/1.1 206 Partial Content\r\n\
Content-Range: bytes 0-0/1234\r\n\
Content-Disposition: attachment; filename=\"bundle.7z\"\r\n\
Content-Length: 1\r\n\
Connection: close\r\n\r\nX",
                )
                .await;
        });
        let probe = probe_url(&format!("http://{addr}/x"), Duration::from_secs(2)).await;
        assert!(probe.ok);
        assert_eq!(probe.content_length, Some(1234));
        assert_eq!(probe.filename.as_deref(), Some("bundle.7z"));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn probe_gives_up_after_two_consecutive_transport_errors() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            let mut buf = [0u8; 1024];
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let _ = socket.read(&mut buf).await;
                drop(socket);
            }
            // Exactly two attempts: a third connection must never arrive.
            assert!(
                tokio::time::timeout(Duration::from_millis(400), listener.accept())
                    .await
                    .is_err(),
                "probe must not make a third attempt"
            );
        });
        let probe = probe_url(&format!("http://{addr}/x"), Duration::from_secs(2)).await;
        assert!(!probe.ok);
        assert_eq!(probe.content_length, None);
        assert_eq!(probe.filename, None);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn probe_falls_back_to_head_after_a_range_rejection() {
        for status_line in [
            "HTTP/1.1 416 Range Not Satisfiable\r\n",
            "HTTP/1.1 405 Method Not Allowed\r\n",
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let mut buf = [0u8; 1024];
                // 1st request: GET Range rejected by the server.
                let (mut socket, _) = listener.accept().await.unwrap();
                let read = socket.read(&mut buf).await.unwrap();
                let first = String::from_utf8_lossy(&buf[..read]).to_ascii_lowercase();
                assert!(first.starts_with("get "), "1st must be GET: {first}");
                let _ = socket
                    .write_all(
                        format!(
                            "{status_line}Content-Length: 0\r\nConnection: close\r\n\r\n"
                        )
                        .as_bytes(),
                    )
                    .await;
                drop(socket);
                // 2nd request: single HEAD fallback must answer ok.
                let (mut socket, _) = listener.accept().await.unwrap();
                let read = socket.read(&mut buf).await.unwrap();
                let second = String::from_utf8_lossy(&buf[..read]).to_ascii_lowercase();
                assert!(second.starts_with("head "), "2nd must be HEAD: {second}");
                let _ = socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\n\
Content-Length: 40327797\r\n\
Content-Disposition: attachment; filename=\"bundle.7z\"\r\n\
Connection: close\r\n\r\n",
                    )
                    .await;
                drop(socket);
                // No further request may follow the HEAD fallback.
                assert!(
                    tokio::time::timeout(Duration::from_millis(300), listener.accept())
                        .await
                        .is_err(),
                    "HEAD fallback must happen only once"
                );
            });
            let probe = probe_url(&format!("http://{addr}/x"), Duration::from_secs(2)).await;
            assert!(probe.ok, "status {status_line:?} must fall back to HEAD");
            assert_eq!(probe.content_length, Some(40327797));
            assert_eq!(probe.filename.as_deref(), Some("bundle.7z"));
            server.await.unwrap();
        }
    }

    #[test]
    fn temp_workspace_is_removed_on_drop() {
        let base = std::env::temp_dir().join(format!(
            "entei-autodownload-ws-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();

        let dir = {
            let workspace = TempWorkspace::create(&base).unwrap();
            let inner = workspace.path().to_path_buf();
            std::fs::write(inner.join(ARCHIVE_FILE_NAME), b"stale").unwrap();
            assert!(inner.exists());
            inner
        };

        assert!(!dir.exists(), "temp workspace must be removed on drop");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn done_marker_round_trips() {
        let base = std::env::temp_dir().join(format!(
            "entei-autodownload-marker-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();

        assert!(!is_done_marker_present(&base));
        write_done_marker(&base).unwrap();
        assert!(is_done_marker_present(&base));
        let content = std::fs::read_to_string(done_marker_path(&base)).unwrap();
        assert!(content.contains(AUTODOWNLOAD_URL));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn extraction_rejects_a_non_archive() {
        let base = std::env::temp_dir().join(format!(
            "entei-autodownload-bad-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let archive = base.join(ARCHIVE_FILE_NAME);
        std::fs::write(&archive, b"<html>not a 7z</html>").unwrap();
        let dest = base.join(EXTRACTED_FILE_NAME);

        let error = extract_dictionary_json(&archive, &dest, &mut |_| {}).unwrap_err();
        assert!(error.contains("failed to open 7z archive"), "got: {error}");
        assert!(!dest.exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn probe_serialises_has_dictionary() {
        let probe = AutodownloadProbe::unavailable();
        assert_eq!(
            serde_json::to_value(&probe).unwrap(),
            serde_json::json!({ "ok": false, "hasDictionary": false })
        );
    }

    #[test]
    fn has_existing_dictionary_needs_db_entry_or_done_marker() {
        assert!(!has_existing_dictionary(false, false));
        assert!(has_existing_dictionary(true, false));
        assert!(has_existing_dictionary(false, true));
        assert!(has_existing_dictionary(true, true));
    }

    #[tokio::test]
    async fn onboarding_probe_short_circuits_when_a_dictionary_exists() {
        // No network: the fixed URL is irrelevant once a dictionary exists.
        let probe = probe_for_onboarding(true).await;
        assert!(!probe.ok);
        assert!(probe.has_dictionary);
        assert_eq!(probe.content_length, None);
        assert_eq!(probe.filename, None);
    }

    #[test]
    fn json_entry_selection_prefers_yomitan_dictionaries_and_then_largest() {
        let pick = |entries: &[(&str, u64)]| select_dictionary_json_entry(entries.iter().copied());

        // Preferred export wins even when another JSON is larger.
        assert_eq!(
            pick(&[
                ("meta.json", 999),
                ("yomitan-dictionaries-2026-12-23.json", 10),
            ]),
            Some(("yomitan-dictionaries-2026-12-23.json".to_string(), 10))
        );
        // Nested path still matches by file name.
        assert_eq!(
            pick(&[("bundle/yomitan-dictionaries-1.json", 5)]),
            Some(("bundle/yomitan-dictionaries-1.json".to_string(), 5))
        );
        // No preferred name: the largest JSON wins (order independent).
        assert_eq!(
            pick(&[("small.json", 3), ("big.json", 50), ("mid.json", 20)]),
            Some(("big.json".to_string(), 50))
        );
        // macOS metadata, hidden files and non-JSON entries are ignored.
        assert_eq!(
            pick(&[
                ("__MACOSX/yomitan-dictionaries-9.json", 500),
                (".hidden.json", 400),
                ("readme.txt", 300),
                ("real.json", 2),
            ]),
            Some(("real.json".to_string(), 2))
        );
        assert_eq!(pick(&[("readme.txt", 3)]), None);
        assert_eq!(pick(&[]), None);
    }

    #[test]
    fn extraction_rejects_a_json_over_the_size_limit_and_removes_partial() {
        let base = std::env::temp_dir().join(format!(
            "entei-autodownload-limit-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();

        let source_dir = base.join("src");
        std::fs::create_dir_all(&source_dir).unwrap();
        let json_body = format!("{{\"data\":\"{}\"}}", "x".repeat(1024));
        std::fs::write(
            source_dir.join("yomitan-dictionaries-2026-12-23.json"),
            &json_body,
        )
        .unwrap();
        let archive = base.join(ARCHIVE_FILE_NAME);
        sevenz_rust::compress_to_path(&source_dir, &archive).unwrap();

        let dest = base.join(EXTRACTED_FILE_NAME);
        // Declared size exceeds the limit: fail before writing, leave no file.
        let error = extract_dictionary_json_with_limit(&archive, &dest, 100, &mut |_| {})
            .unwrap_err();
        assert!(error.contains("size limit"), "got: {error}");
        assert!(!dest.exists(), "partial extract must be removed");

        // The same archive succeeds when the limit covers the entry.
        let path =
            extract_dictionary_json_with_limit(&archive, &dest, json_body.len() as u64, &mut |_| {})
                .unwrap();
        assert_eq!(path, dest);
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), json_body);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn download_rejects_a_declared_size_over_the_limit_without_writing() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 512];
            use tokio::io::AsyncReadExt;
            let _ = socket.read(&mut buf).await;
            use tokio::io::AsyncWriteExt;
            let _ = socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n")
                .await;
            let _ = socket.write_all(&[b'a'; 10]).await;
        });

        let base = std::env::temp_dir().join(format!(
            "entei-autodownload-dl-declared-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let dest = base.join(ARCHIVE_FILE_NAME);
        std::fs::write(&dest, b"stale").unwrap();

        let error = download_to_file_with_limit(&format!("http://{addr}/x"), &dest, 100, &mut |_| {})
            .await
            .unwrap_err();
        assert!(error.contains("size limit"), "got: {error}");
        assert!(!dest.exists(), "partial download must be removed");
        server.abort();
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn download_rejects_a_streamed_body_over_the_limit_and_removes_partial() {
        // No Content-Length: the server streams 500 bytes, limit is 100.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 512];
            use tokio::io::AsyncReadExt;
            let _ = socket.read(&mut buf).await;
            use tokio::io::AsyncWriteExt;
            let _ = socket
                .write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n")
                .await;
            let _ = socket.write_all(&[b'a'; 500]).await;
        });

        let base = std::env::temp_dir().join(format!(
            "entei-autodownload-dl-stream-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let dest = base.join(ARCHIVE_FILE_NAME);

        let error = download_to_file_with_limit(&format!("http://{addr}/x"), &dest, 100, &mut |_| {})
            .await
            .unwrap_err();
        assert!(error.contains("size limit"), "got: {error}");
        assert!(!dest.exists(), "partial download must be removed");
        server.abort();
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn extraction_streams_the_json_and_reports_progress() {
        // Build a real 7z holding one JSON file (plus a non-JSON that must be
        // skipped), then extract through the streaming path.
        let base = std::env::temp_dir().join(format!(
            "entei-autodownload-extract-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();

        let source_dir = base.join("src");
        std::fs::create_dir_all(&source_dir).unwrap();
        let json_body = format!(
            "{{\"data\":{{\"data\":[{{\"tableName\":\"dictionaries\",\"rows\":[]}}]}}}}"
        );
        std::fs::write(source_dir.join("readme.txt"), b"junk").unwrap();
        std::fs::write(
            source_dir.join("yomitan-dictionaries-2026-12-23.json"),
            &json_body,
        )
        .unwrap();
        let archive = base.join(ARCHIVE_FILE_NAME);
        sevenz_rust::compress_to_path(&source_dir, &archive).unwrap();

        let dest = base.join(EXTRACTED_FILE_NAME);
        let mut percents: Vec<u32> = Vec::new();
        let path = extract_dictionary_json(&archive, &dest, &mut |p| percents.push(p)).unwrap();
        assert_eq!(path, dest);
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), json_body);
        assert_eq!(percents.last(), Some(&100));
        assert!(percents.windows(2).all(|w| w[0] <= w[1]), "progress went backwards: {percents:?}");
        let _ = std::fs::remove_dir_all(&base);
    }
}
