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

use reqwest::header::{CONTENT_DISPOSITION, CONTENT_RANGE, RANGE};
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
const PROBE_TIMEOUT: Duration = Duration::from_secs(6);

/// Download timeouts: connect must be quick, the whole 40 MB transfer gets a
/// generous ceiling so a stalled connection still fails instead of pinning.
const DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const DOWNLOAD_TOTAL_TIMEOUT: Duration = Duration::from_secs(15 * 60);

/// Copy buffer for streaming (download chunks come from reqwest; extraction
/// reads through this size).
const EXTRACT_CHUNK_SIZE: usize = 64 * 1024;

/// Result of `yomitan_autodownload_probe`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutodownloadProbe {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_length: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
}

impl AutodownloadProbe {
    fn unavailable() -> Self {
        Self {
            ok: false,
            content_length: None,
            filename: None,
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

/// Check whether the fixed bundle URL answers, without throwing. Offline, 4xx,
/// 5xx and timeouts all answer `{ ok: false }`.
pub async fn probe() -> AutodownloadProbe {
    probe_url(AUTODOWNLOAD_URL, PROBE_TIMEOUT).await
}

/// Probe `url` with HEAD, falling back to a 1-byte Range GET only when the
/// server rejects HEAD itself (405/501). A real 4xx/5xx is `ok: false`.
pub async fn probe_url(url: &str, timeout: Duration) -> AutodownloadProbe {
    let client = match reqwest::Client::builder().timeout(timeout).build() {
        Ok(client) => client,
        Err(_) => return AutodownloadProbe::unavailable(),
    };

    if let Ok(response) = client.head(url).send().await {
        let status = response.status();
        if status.is_success() {
            return AutodownloadProbe {
                ok: true,
                content_length: response.content_length(),
                filename: filename_from_headers(response.headers()),
            };
        }
        if !matches!(status, StatusCode::METHOD_NOT_ALLOWED | StatusCode::NOT_IMPLEMENTED) {
            return AutodownloadProbe::unavailable();
        }
    }

    if let Ok(response) = client.get(url).header(RANGE, "bytes=0-0").send().await {
        let status = response.status();
        if status.is_success() {
            let total = response
                .headers()
                .get(CONTENT_RANGE)
                .and_then(|value| value.to_str().ok())
                .and_then(parse_content_range_total);
            return AutodownloadProbe {
                ok: true,
                content_length: total.or_else(|| response.content_length()),
                filename: filename_from_headers(response.headers()),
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
/// progress. `dest`'s parent directory is created if missing.
pub async fn download_to_file<F: FnMut(u32)>(
    url: &str,
    dest: &Path,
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
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("failed to write {}: {e}", dest.display()))?;
        received += chunk.len() as u64;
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

/// Whether a 7z entry name is the Yomitan JSON backup we extract. macOS
/// metadata (`__MACOSX/`) and directories are skipped.
fn is_dictionary_json_entry(name: &str) -> bool {
    if name.starts_with("__MACOSX/") {
        return false;
    }
    let file_name = name.rsplit(['/', '\\']).next().unwrap_or(name);
    if file_name.starts_with('.') {
        return false;
    }
    file_name.to_ascii_lowercase().ends_with(".json")
}

/// Stream the first Yomitan JSON entry of a `.7z` archive into `dest`.
///
/// Pure Rust (`sevenz-rust`); the archive is never buffered whole. Progress is
/// the extracted byte count against the entry's declared uncompressed size.
/// Returns the extracted path, or an error when no JSON entry exists.
pub fn extract_dictionary_json(
    archive: &Path,
    dest: &Path,
    on_progress: &mut dyn FnMut(u32),
) -> Result<PathBuf, String> {
    let mut reader =
        sevenz_rust::SevenZReader::open(archive, sevenz_rust::Password::empty())
            .map_err(|e| format!("failed to open 7z archive {}: {e}", archive.display()))?;
    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create {}: {e}", parent.display()))?;
        }
    }

    let mut extracted = false;
    let mut last_percent: Option<u32> = None;
    let result = reader.for_each_entries(|entry, reader| {
        if entry.is_directory() {
            return Ok(true);
        }
        if !is_dictionary_json_entry(entry.name()) {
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
            out.write_all(&buffer[..read])?;
            written += read as u64;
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
    Ok(dest.to_path_buf())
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
    async fn probe_answers_ok_false_for_a_server_error() {
        // A local server answering 500 must map to ok:false.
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
        });
        let probe = probe_url(&format!("http://{addr}/x"), Duration::from_secs(2)).await;
        assert!(!probe.ok);
        server.abort();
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
