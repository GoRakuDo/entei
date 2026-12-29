//! Discord OAuth2 sign-in for the onboarding screen (Authorization Code + PKCE).
//! ---------------------------------------------------------------------------
//! One app command, `discord_oauth_start`, runs the whole loopback redirect
//! dance in the Rust process and returns the signed-in Discord identity:
//!
//! 1. mint a PKCE `code_verifier` (48 random bytes → 64 base64url chars, inside
//!    RFC 7636's 43..=128 bound) plus its S256 `code_challenge`, and a `state`
//! 2. the ONE redirect URI registered on the Discord application is
//!    `https://entei.gorakudo.org/oauth/callback` on BOTH platforms (Discord
//!    rejects custom schemes, and the static page forwards the query string):
//!    - desktop: the static page forwards to `http://127.0.0.1:7878/callback`,
//!      where this process binds the loopback listener (the loopback URL is
//!      NOT registered with Discord; only the https one is)
//!    - Android: the https App Link opens the app directly (with the
//!      `entei://oauth/callback` custom-scheme fallback when App Links is not
//!      verified) and the callback URL is forwarded from Kotlin to
//!      [`discord_oauth_callback`]
//! 3. open the authorize URL in the user's browser (`open`)
//! 4. await the callback (loopback HTTP on desktop, forwarded URL on Android),
//!    reject a `state` mismatch, and (desktop) answer the browser with a plain
//!    "you can go back to Entei" page
//! 5. exchange the `code` for an access token at `/oauth2/token`
//! 6. read `/users/@me`, then DOWNLOAD the avatar and keep it on disk
//!
//! The avatar is never handed to the web layer as a remote URL: step 6 saves the
//! image under `<app_data_dir>/avatars/discord-<id>.<ext>` (skipping the
//! download when the file is already there) and the command returns that LOCAL
//! path, which the frontend mounts through the asset protocol. A failed
//! download is not fatal — the path comes back empty and the onboarding screen
//! keeps its bundled placeholder.
//!
//! There is no client secret: PKCE replaces it, so nothing long-lived is ever
//! shipped in the binary. The `code`, the `code_verifier` and the access token
//! are secrets that live in this function's stack frame only — they are NEVER
//! written to the trace journal, to stdout, or to the returned value. Only the
//! public identity (`id`, `username`, `global_name`, local avatar path) crosses
//! IPC.
//!
//! The pure pieces (challenge derivation, callback parsing + state check,
//! avatar URL, avatar naming/format checks, authorize URL) are free functions so
//! they can be unit tested without a browser, a socket, or Discord itself.

use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};

use crate::trace;

/// Public OAuth2 client id of the `GoRakuDo · Entei` Discord application.
/// Public by design (it is in every authorize URL); the client SECRET is never
/// used — this flow is PKCE-only.
pub const CLIENT_ID: &str = "1584517833034039358";

/// The one redirect URI registered on the Discord application (both platforms).
/// Discord compares it byte for byte, so it is a constant rather than something
/// assembled at runtime. It is an https page Entei controls (`apps/web/public/
/// oauth/callback/index.html`) because Discord's portal rejects custom schemes.
/// The page forwards the query string to the desktop loopback listener or, on
/// Android, the https App Link already opened the app directly.
pub const REDIRECT_URI: &str = "https://entei.gorakudo.org/oauth/callback";
/// Android fallback deep link used when App Links verification did not happen:
/// the static redirect page tries this scheme after the https App Link fails.
pub const ANDROID_FALLBACK_REDIRECT_URI: &str = "entei://oauth/callback";

const AUTHORIZE_ENDPOINT: &str = "https://discord.com/oauth2/authorize";
const TOKEN_ENDPOINT: &str = "https://discord.com/api/oauth2/token";
const USER_ENDPOINT: &str = "https://discord.com/api/users/@me";
const CDN_AVATARS: &str = "https://cdn.discordapp.com/avatars";
const CDN_DEFAULT_AVATARS: &str = "https://cdn.discordapp.com/embed/avatars";
/// Loopback bind address the desktop static redirect page forwards to. It is a
/// LOCAL listener only — Discord never sees this URL (the registered redirect
/// URI is [`REDIRECT_URI`], the https page).
const CALLBACK_BIND: &str = "127.0.0.1:7878";
/// Poll interval while waiting for the Android callback URL taken from Kotlin.
const ANDROID_CALLBACK_POLL: Duration = Duration::from_millis(150);
/// How long the user may take inside the browser before the wait gives up.
const CALLBACK_TIMEOUT: Duration = Duration::from_secs(180);
/// Bound for the two Discord HTTPS calls (token exchange, profile read).
const HTTP_TIMEOUT: Duration = Duration::from_secs(20);
/// Poll interval while no connection has arrived yet.
const ACCEPT_POLL: Duration = Duration::from_millis(50);
/// Random bytes behind `code_verifier`: 48 → 64 base64url chars (RFC 7636
/// allows 43..=128, and 48 bytes is the usual recommendation).
const VERIFIER_BYTES: usize = 48;
/// Random bytes behind `state` (128 bits of entropy).
const STATE_BYTES: usize = 16;
/// Discord renders one of six default avatars for users without an upload.
const DEFAULT_AVATAR_COUNT: u64 = 6;
/// App-data subdirectory holding the downloaded avatars.
const AVATAR_SUBDIR: &str = "avatars";
/// Hard cap for one avatar download. Discord's `size=256` PNG is a few tens of
/// kB, so 2 MiB is generous and still bounds a hostile/misrouted response.
const MAX_AVATAR_BYTES: usize = 2 * 1024 * 1024;
/// Accepted avatar formats as (MIME type, file extension).
const AVATAR_FORMATS: [(&str, &str); 3] = [
    ("image/png", "png"),
    ("image/jpeg", "jpg"),
    ("image/webp", "webp"),
];
/// Structured error prefix returned by [`discord_oauth_callback`] when a
/// callback arrives with no sign-in awaiting it: the OS killed/recreated the
/// process mid-flow, so the PKCE `verifier` and `state` that the callback would
/// have to match no longer exist. Continuing would be a CSRF/PKCE violation, so
/// the callback is refused immediately (never a silent 180 s wait) with a code
/// the web layer and the trace journal can tell apart from a plain failure.
pub const OAUTH_SESSION_INTERRUPTED: &str = "OAUTH_SESSION_INTERRUPTED";

/// The signed-in Discord identity handed to the web layer.
///
/// Serialized with `camelCase` field names because that is what the frontend
/// reads (`avatarUrl`, `globalName`); Tauri does not convert names for us.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscordUser {
    /// Discord snowflake id (string: it exceeds 2^53, so JSON numbers are unsafe).
    pub id: String,
    /// The unique Discord handle (`@`-free), used as the username field default.
    pub username: String,
    /// The display name, when the user set one; `null` → the frontend falls back
    /// to `username`.
    pub global_name: Option<String>,
    /// Absolute path of the locally saved avatar
    /// (`<app_data_dir>/avatars/discord-<id>.<ext>`), which the frontend mounts
    /// through the asset protocol. Empty when the download failed — the screen
    /// then keeps its bundled placeholder, never the remote URL.
    pub avatar_path: String,
}

/// What a loopback callback request carried.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CallbackOutcome {
    /// The user approved the app and Discord handed back an authorization code.
    Code { code: String, state: String },
    /// The user (or Discord) refused; no code was issued. The `state` is kept so
    /// the caller can verify it before letting a refusal end the wait — a forged
    /// `access_denied` with a foreign state must not abort someone's sign-in.
    Denied {
        error: String,
        state: Option<String>,
    },
}

/// `BASE64URL(SHA256(verifier))`, unpadded — the PKCE S256 challenge
/// (RFC 7636 §4.2). Deterministic, hence directly unit-testable against the
/// RFC's own example.
pub fn code_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// `bytes` random bytes rendered as unpadded base64url (43..=128 chars safe).
fn random_token(bytes: usize) -> Result<String, String> {
    let mut buffer = vec![0u8; bytes];
    getrandom::fill(&mut buffer).map_err(|error| format!("random source unavailable: {error}"))?;
    Ok(URL_SAFE_NO_PAD.encode(buffer))
}

/// The avatar URL for a Discord user.
///
/// With an uploaded avatar the hash is part of the CDN path; without one Discord
/// serves one of six default avatars indexed by the user's snowflake id
/// (`(id >> 22) % 6`, the same rule discord.js and asbplayer use). An id that
/// does not parse (never happens for a real Discord user) falls back to index 0
/// rather than failing the whole sign-in.
pub fn avatar_url(id: &str, avatar: Option<&str>) -> String {
    match avatar {
        Some(hash) if !hash.is_empty() => {
            format!("{CDN_AVATARS}/{id}/{hash}.png?size=256")
        }
        _ => {
            let index = id
                .parse::<u64>()
                .map(|id| (id >> 22) % DEFAULT_AVATAR_COUNT)
                .unwrap_or(0);
            format!("{CDN_DEFAULT_AVATARS}/{index}.png")
        }
    }
}

/// The file extension for an accepted avatar `Content-Type`, or `None` when the
/// response is not one of the three formats Entei stores.
///
/// The header can carry parameters (`image/png; charset=binary`) and is
/// case-insensitive, so both are normalised away before the lookup.
pub fn avatar_extension(content_type: &str) -> Option<&'static str> {
    let mime = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    AVATAR_FORMATS
        .iter()
        .find(|(format, _)| *format == mime)
        .map(|(_, extension)| *extension)
}

/// The file stem an avatar is saved under: `discord-<id>`.
///
/// The id comes from Discord's own API, but it still decides a FILE NAME, so it
/// is restricted to `[A-Za-z0-9_-]` — a value containing `/`, `\` or `..` is
/// refused instead of being able to escape the avatar directory.
pub fn avatar_file_stem(id: &str) -> Result<String, String> {
    if id.is_empty()
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("the Discord user id is not usable as a file name".to_string());
    }
    Ok(format!("discord-{id}"))
}

/// Refuse a payload larger than [`MAX_AVATAR_BYTES`].
pub fn ensure_avatar_size(len: usize) -> Result<(), String> {
    if len > MAX_AVATAR_BYTES {
        return Err(format!(
            "the Discord avatar is too large ({len} bytes, the cap is {MAX_AVATAR_BYTES})"
        ));
    }
    Ok(())
}

/// Cheap signature check, so a mislabelled response (an HTML error page served
/// as `image/png`, a truncated body) never lands in the avatar directory.
pub fn looks_like_image(extension: &str, bytes: &[u8]) -> bool {
    match extension {
        "png" => bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]),
        "jpg" => bytes.starts_with(&[0xFF, 0xD8, 0xFF]),
        "webp" => bytes.len() > 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP",
        _ => false,
    }
}

/// Find an already-saved avatar for `stem`, in any accepted format.
///
/// Checked before every download: a repeat sign-in reuses the file instead of
/// fetching it again.
///
/// Note: the file name is keyed by user id only, so a user who changes their
/// Discord avatar keeps the old image until that file is deleted. That is the
/// documented "already there → do not download" behaviour; a hash-keyed name
/// would trade it for unbounded stale files.
fn find_existing_avatar(directory: &Path, stem: &str) -> Option<PathBuf> {
    AVATAR_FORMATS.iter().find_map(|(_, extension)| {
        let candidate = directory.join(format!("{stem}.{extension}"));
        candidate.is_file().then_some(candidate)
    })
}

/// True when `name` is a Discord avatar saved by this module:
/// `discord-<id>.<png|jpg|jpeg|webp>` with an `[A-Za-z0-9_-]` id.
///
/// Staging files (`*.part`), other users' files and anything else in the
/// directory are rejected. `jpeg` is accepted even though `save_avatar` only
/// writes `jpg`, because the web layer's avatar reader lists it too.
fn is_saved_avatar_name(name: &str) -> bool {
    let Some(stem) = name.strip_prefix("discord-") else {
        return false;
    };
    let Some((id, extension)) = stem.rsplit_once('.') else {
        return false;
    };
    if id.is_empty()
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return false;
    }
    matches!(
        extension.to_ascii_lowercase().as_str(),
        "png" | "jpg" | "jpeg" | "webp"
    )
}

/// The newest locally saved Discord avatar in `directory`, or `None` when the
/// directory is missing or holds no avatar file.
///
/// Used by the one-time startup migration (`discord_latest_avatar_path`): a
/// profile that still shows a bundled default avatar adopts the avatar a
/// previous Discord sign-in already saved here. The modification time decides
/// "newest"; equal times fall back to the lexicographically greater path so the
/// result is deterministic.
pub fn latest_discord_avatar(directory: &Path) -> Option<PathBuf> {
    let entries = std::fs::read_dir(directory).ok()?;
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if !is_saved_avatar_name(name) {
            continue;
        }
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Ok(modified) = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
        else {
            continue;
        };
        let is_better = match &best {
            None => true,
            Some((best_modified, best_path)) => {
                modified > *best_modified || (modified == *best_modified && path > *best_path)
            }
        };
        if is_better {
            best = Some((modified, path));
        }
    }
    best.map(|(_, path)| path)
}

/// Download `url` into `directory` as `<stem>.<ext>` and return the path.
///
/// The body is size-capped and signature-checked before anything is written;
/// the file lands through a `.part` rename so an interrupted write can never
/// leave a half image behind for the next sign-in to reuse.
async fn save_avatar(
    client: &reqwest::Client,
    directory: &Path,
    stem: &str,
    url: &str,
) -> Result<PathBuf, String> {
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|error| format!("the Discord avatar request failed: {error}"))?;

    let status = response.status();
    if !status.is_success() {
        return Err(format!("the Discord avatar request failed (HTTP {status})"));
    }

    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    let extension = avatar_extension(&content_type)
        .ok_or_else(|| format!("the Discord avatar has an unsupported type ({content_type})"))?;

    // Reject early when the response declares an oversized body; the real
    // length is checked again below because Content-Length can lie.
    if let Some(length) = response.content_length() {
        ensure_avatar_size(usize::try_from(length).unwrap_or(usize::MAX))?;
    }

    // Streamed with a running total: a body that never ends (or lies about its
    // length) is cut at the cap instead of being buffered whole in memory.
    let mut bytes: Vec<u8> = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("failed to read the Discord avatar: {error}"))?
    {
        bytes.extend_from_slice(&chunk);
        ensure_avatar_size(bytes.len())?;
    }
    if !looks_like_image(extension, &bytes) {
        return Err("the Discord avatar is not a valid image".to_string());
    }

    std::fs::create_dir_all(directory)
        .map_err(|error| format!("failed to create the avatar directory: {error}"))?;
    let path = directory.join(format!("{stem}.{extension}"));
    let staging = directory.join(format!("{stem}.{extension}.part"));
    std::fs::write(&staging, &bytes)
        .map_err(|error| format!("failed to save the Discord avatar: {error}"))?;
    // Windows `fs::rename` refuses an existing destination, and a second
    // sign-in (or a leftover file with another extension) can create one
    // between the lookup and this rename — so drop the old file and retry once.
    if let Err(first) = std::fs::rename(&staging, &path) {
        std::fs::remove_file(&path)
            .map_err(|_| format!("failed to move the Discord avatar into place: {first}"))?;
        std::fs::rename(&staging, &path).map_err(|error| {
            let _ = std::fs::remove_file(&staging);
            format!("failed to move the Discord avatar into place: {error}")
        })?;
    }
    Ok(path)
}

/// The LOCAL avatar path for a signed-in user (empty string when it could not be
/// saved).
async fn avatar_path(
    app: &AppHandle,
    client: &reqwest::Client,
    id: &str,
    remote_url: &str,
) -> Result<String, String> {
    let directory = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("failed to resolve the app data directory: {error}"))?
        .join(AVATAR_SUBDIR);
    let stem = avatar_file_stem(id)?;
    if let Some(existing) = find_existing_avatar(&directory, &stem) {
        return Ok(existing.to_string_lossy().into_owned());
    }
    let saved = save_avatar(client, &directory, &stem, remote_url).await?;
    Ok(saved.to_string_lossy().into_owned())
}

/// Percent-encode everything outside RFC 3986's unreserved set, so a value can
/// be embedded in a query string as-is.
fn percent_encode(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        let unreserved = byte.is_ascii_alphanumeric()
            || matches!(byte, b'-' | b'.' | b'_' | b'~');
        if unreserved {
            encoded.push(char::from(byte));
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

/// Percent-decode a query-string component (`+` is left alone: Discord's
/// redirect never encodes a space as `+`).
fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let byte = bytes[index];
        if byte == b'%' && index + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or("");
            if let Ok(value) = u8::from_str_radix(hex, 16) {
                decoded.push(value);
                index += 3;
                continue;
            }
        }
        decoded.push(byte);
        index += 1;
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

/// The Discord authorize URL the user's browser is sent to.
pub fn authorize_url(challenge: &str, state: &str) -> String {
    format!(
        "{AUTHORIZE_ENDPOINT}?response_type=code&client_id={CLIENT_ID}&scope=identify&redirect_uri={}&state={}&code_challenge={}&code_challenge_method=S256",
        percent_encode(REDIRECT_URI),
        percent_encode(state),
        percent_encode(challenge),
    )
}

/// Parse the query string of the loopback callback request.
pub fn parse_callback_query(query: &str) -> Result<CallbackOutcome, String> {
    let mut code: Option<String> = None;
    let mut state: Option<String> = None;
    let mut error: Option<String> = None;

    for pair in query.split('&').filter(|pair| !pair.is_empty()) {
        let (key, raw_value) = pair.split_once('=').unwrap_or((pair, ""));
        let value = percent_decode(raw_value);
        match key {
            "code" => code = Some(value),
            "state" => state = Some(value),
            "error" => error = Some(value),
            _ => {}
        }
    }

    // Discord reports a refusal (`access_denied`) as `?error=…&state=…`, so the
    // error branch is checked first: a denied sign-in never carries a code.
    if let Some(error) = error {
        return Ok(CallbackOutcome::Denied { error, state });
    }

    match (code, state) {
        (Some(code), Some(state)) if !code.is_empty() => {
            Ok(CallbackOutcome::Code { code, state })
        }
        _ => Err("the Discord callback carried no authorization code".to_string()),
    }
}

/// Parse a full callback URL forwarded from Android (the https App Link or the
/// `entei://oauth/callback` fallback). Only Entei's two redirect shapes are
/// accepted; anything else is refused without inspecting its query. A trailing
/// slash is tolerated on either shape (`…/oauth/callback/`), because the static
/// redirect page / App Link forwarding may keep it.
pub fn parse_callback_url(url: &str) -> Result<CallbackOutcome, String> {
    let (base, query) = url.split_once('?').unwrap_or((url, ""));
    let base = base.trim_end_matches('/');
    let is_entei_redirect = base.eq_ignore_ascii_case(REDIRECT_URI)
        || base.eq_ignore_ascii_case(ANDROID_FALLBACK_REDIRECT_URI);
    if !is_entei_redirect {
        return Err("the callback URL is not an Entei redirect".to_string());
    }
    parse_callback_query(query)
}

/// Reject a callback whose `state` is not the one this sign-in minted — the
/// defence against another page/process feeding us a code (RFC 6749 §10.12).
pub fn verify_state(received: &str, expected: &str) -> Result<(), String> {
    if received == expected {
        Ok(())
    } else {
        Err("the Discord callback carried an unexpected state".to_string())
    }
}

/// Page shown in the browser once the sign-in finished.
const SUCCESS_PAGE: &str = concat!(
    "<!doctype html><html lang=\"ja\"><head><meta charset=\"utf-8\">",
    "<title>Entei</title><style>",
    "body{margin:0;min-height:100vh;display:grid;place-items:center;",
    "background:oklch(0.19 0.012 265);color:oklch(0.95 0.01 95);",
    "font-family:system-ui,-apple-system,'Segoe UI',sans-serif;text-align:center}",
    "main{padding:2rem}",
    "h1{margin:0 0 0.5rem;font-size:1.4rem}",
    "p{margin:0;color:oklch(0.72 0.012 265)}",
    "</style></head><body><main><h1>ログインが完了しました。</h1>",
    "<p>Entei に戻れます。このタブは閉じてかまいません。</p>",
    "</main></body></html>"
);

/// Page shown when the sign-in did not complete (refusal, state mismatch…).
const FAILURE_PAGE: &str = concat!(
    "<!doctype html><html lang=\"ja\"><head><meta charset=\"utf-8\">",
    "<title>Entei</title><style>",
    "body{margin:0;min-height:100vh;display:grid;place-items:center;",
    "background:oklch(0.19 0.012 265);color:oklch(0.95 0.01 95);",
    "font-family:system-ui,-apple-system,'Segoe UI',sans-serif;text-align:center}",
    "main{padding:2rem}",
    "h1{margin:0 0 0.5rem;font-size:1.4rem}",
    "p{margin:0;color:oklch(0.72 0.012 265)}",
    "</style></head><body><main><h1>ログインが完了しませんでした。</h1>",
    "<p>Entei に戻って、もう一度お試しください。</p>",
    "</main></body></html>"
);

/// Answer one HTTP request and close the connection.
fn write_page(stream: &mut TcpStream, status: &str, page: &str) -> Result<(), String> {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{page}",
        page.len()
    );
    stream
        .write_all(response.as_bytes())
        .and_then(|()| stream.flush())
        .map_err(|error| format!("failed to answer the callback request: {error}"))
}

/// Serve one loopback connection.
///
/// `Ok(Some(code))` — the real callback arrived. `Ok(None)` — a request that
/// is NOT the user's redirect: a favicon fetch, a probe, a malformed query or a
/// callback carrying a foreign `state`. It is answered and IGNORED, because the
/// listener is a public loopback port that any local process or web page can
/// hit — one stray request must not end the sign-in.
///
/// `Err(_)` — the user really refused (`Denied`). That is the only connection
/// outcome that aborts the wait.
fn handle_connection(stream: &mut TcpStream, expected_state: &str) -> Result<Option<String>, String> {
    let mut request_line = String::new();
    let read = {
        let mut reader = BufReader::new(&mut *stream);
        reader.read_line(&mut request_line).unwrap_or(0)
    };
    if read == 0 {
        // A speculative or stalled connection (browser preconnect, a probe) is
        // not a callback: ignore it and keep waiting instead of aborting the
        // whole sign-in.
        return Ok(None);
    }

    let target = request_line.split_whitespace().nth(1).unwrap_or("/");
    // `/callback` (no query) and `/callback?foo=1` both reach the parser, which
    // rejects them: they are answered with a 400 and ignored like any other
    // stray request.
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if path != "/callback" {
        // Not our redirect (favicon, a probe): answer and keep waiting. A
        // failed write here is a browser that already hung up, which must not
        // end the sign-in.
        let _ = write_page(stream, "404 Not Found", FAILURE_PAGE);
        return Ok(None);
    }

    // Every failure path still ANSWERS the browser, so the user never sees a
    // connection reset in the middle of a sign-in. Write failures are ignored:
    // the outcome below (not the page delivery) decides the sign-in.
    let outcome = match parse_callback_query(query) {
        Ok(outcome) => outcome,
        Err(_) => {
            // `/callback` or `/callback?foo=1`: not something Discord sent.
            let _ = write_page(stream, "400 Bad Request", FAILURE_PAGE);
            return Ok(None);
        }
    };

    match outcome {
        CallbackOutcome::Denied { error, state } => {
            // A refusal only ends the wait when it carries the state this
            // sign-in minted: an external `?error=access_denied` probe must not
            // be able to abort someone's wait.
            if state
                .as_deref()
                .map(|received| verify_state(received, expected_state).is_ok())
                .unwrap_or(false)
            {
                let _ = write_page(stream, "200 OK", FAILURE_PAGE);
                Err(format!("Discord refused the sign-in ({error})"))
            } else {
                let _ = write_page(stream, "400 Bad Request", FAILURE_PAGE);
                Ok(None)
            }
        }
        CallbackOutcome::Code { code, state } => {
            // Verified BEFORE the success page is written, so a forged callback
            // never gets a "you are signed in" page — and, like any other
            // non-matching request, it does not end the wait either.
            match verify_state(&state, expected_state) {
                Ok(()) => {
                    let _ = write_page(stream, "200 OK", SUCCESS_PAGE);
                    Ok(Some(code))
                }
                Err(_) => {
                    let _ = write_page(stream, "400 Bad Request", FAILURE_PAGE);
                    Ok(None)
                }
            }
        }
    }
}

/// Wait for the loopback redirect, with a hard deadline.
fn wait_for_callback(listener: TcpListener, expected_state: &str) -> Result<String, String> {
    listener
        .set_nonblocking(true)
        .map_err(|error| format!("failed to configure the callback listener: {error}"))?;
    let deadline = Instant::now() + CALLBACK_TIMEOUT;

    loop {
        if Instant::now() >= deadline {
            return Err("timed out waiting for the Discord callback".to_string());
        }
        match listener.accept() {
            Ok((mut stream, _peer)) => {
                // Accepted sockets inherit the listener's non-blocking flag.
                let _ = stream.set_nonblocking(false);
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                if let Some(code) = handle_connection(&mut stream, expected_state)? {
                    return Ok(code);
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(ACCEPT_POLL);
            }
            Err(error) => return Err(format!("the callback listener failed: {error}")),
        }
    }
}

/// Serializes the "discard stale Kotlin callback → install/check the waiting
/// slot" section between a starting sign-in (`run`) and the orphan detector
/// (`discord_oauth_consume_orphaned_callback`), so neither can steal or discard
/// the other's callback in the gap between the slot check and the Kotlin take.
static ANDROID_OAUTH_GATE: std::sync::OnceLock<tokio::sync::Mutex<()>> =
    std::sync::OnceLock::new();

fn android_oauth_gate() -> &'static tokio::sync::Mutex<()> {
    ANDROID_OAUTH_GATE.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// Pending Android callback slot: Kotlin forwards the callback URL through the
/// `discord_oauth_callback` command, which sends it into the channel the running
/// sign-in is waiting on. `None` when no Android sign-in is awaiting.
///
/// The sender is tagged with the generation of the sign-in that installed it: a
/// second `discord_oauth_start` replaces the slot, and the older sign-in's drop
/// guard must not clear the newer slot out from under it.
type AndroidCallbackSlot = Option<(u64, std::sync::mpsc::Sender<String>)>;
static ANDROID_CALLBACK_TX: std::sync::Mutex<AndroidCallbackSlot> =
    std::sync::Mutex::new(None);

/// Monotonic id minted per Android sign-in so a slot clear only removes its own
/// entry. Starts at 1; 0 is never assigned.
static NEXT_CALLBACK_GENERATION: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(1);

/// Install the channel the Android callback command sends into. Called BEFORE
/// the authorize URL is opened so the callback can never race the waiter.
fn install_android_callback() -> Result<(u64, std::sync::mpsc::Receiver<String>), String> {
    let generation =
        NEXT_CALLBACK_GENERATION.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let receiver = install_android_callback_into(&ANDROID_CALLBACK_TX, generation)?;
    Ok((generation, receiver))
}

/// Split out of [`install_android_callback`] so slot replacement is testable
/// against a local slot without touching the global one.
fn install_android_callback_into(
    slot: &std::sync::Mutex<AndroidCallbackSlot>,
    generation: u64,
) -> Result<std::sync::mpsc::Receiver<String>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let mut guard = slot
        .lock()
        .map_err(|_| "the Discord callback slot is poisoned".to_string())?;
    *guard = Some((generation, tx));
    Ok(rx)
}

/// Clear the slot only when it still belongs to `generation` — a newer sign-in
/// that replaced the slot keeps its sender.
fn clear_android_callback_generation(
    slot: &std::sync::Mutex<AndroidCallbackSlot>,
    generation: u64,
) {
    if let Ok(mut guard) = slot.lock() {
        if matches!(guard.as_ref(), Some((current, _)) if *current == generation) {
            *guard = None;
        }
    }
}

/// Drop this sign-in's Android callback sender once the wait is over.
fn clear_android_callback(generation: u64) {
    clear_android_callback_generation(&ANDROID_CALLBACK_TX, generation);
}

/// Clears THIS sign-in's Android callback slot entry when the sign-in ends,
/// however it ends — success, timeout, a failed browser launch, or a cancelled
/// task — so a late or duplicate callback can never be delivered to a stale
/// channel. A newer sign-in that already replaced the slot is left untouched.
struct AndroidCallbackGuard {
    generation: u64,
}

impl Drop for AndroidCallbackGuard {
    fn drop(&mut self) {
        clear_android_callback(self.generation);
    }
}

/// Route one Android callback URL to the waiting sign-in.
///
/// Split out of [`discord_oauth_callback`] so the no-waiter and duplicate-event
/// paths are directly unit-testable without touching the global slot. A
/// callback that has nobody to arrive at (cold-start process killed mid sign-in,
/// or a duplicate arriving after the sign-in already finished) is refused with
/// [`OAUTH_SESSION_INTERRUPTED`] instead of a generic message.
fn deliver_android_callback(
    sender: Option<std::sync::mpsc::Sender<String>>,
    url: &str,
) -> Result<(), String> {
    match sender {
        Some(tx) => tx.send(url.to_string()).map_err(|_| {
            format!(
                "{OAUTH_SESSION_INTERRUPTED}: the Discord sign-in already ended before the callback arrived"
            )
        }),
        None => Err(format!(
            "{OAUTH_SESSION_INTERRUPTED}: the Discord sign-in was interrupted; reopen Entei and try again"
        )),
    }
}

/// Forward one Android callback URL to the running sign-in.
///
/// The web layer calls this from the Tauri plugin event the Kotlin
/// `onNewIntent` / cold-start handler fires. The URL carries the short-lived
/// `code` (and `state`), so this command never writes it to the trace journal;
/// validation happens where the sign-in awaits (state check + PKCE).
///
/// A callback with no awaiting sign-in (the OS killed the process during the
/// browser approval, so the PKCE verifier/state are gone) is refused immediately
/// with [`OAUTH_SESSION_INTERRUPTED`]; the token exchange never runs.
#[tauri::command]
pub fn discord_oauth_callback(url: String) -> Result<(), String> {
    let sender = ANDROID_CALLBACK_TX
        .lock()
        .map_err(|_| "the Discord callback slot is poisoned".to_string())?
        .as_ref()
        .map(|(_, tx)| tx.clone());
    deliver_android_callback(sender, &url)
}

/// Evaluate one Android callback URL against the minted `state`.
///
/// `Ok(Some(code))` — the genuine callback arrived; `Ok(None)` — malformed,
/// foreign or forged-state URL (ignored, the wait continues); `Err(_)` — a real
/// refusal carrying our own state ends the sign-in.
fn evaluate_android_callback(url: &str, expected_state: &str) -> Result<Option<String>, String> {
    match parse_callback_url(url) {
        Ok(CallbackOutcome::Denied { error, state }) => {
            // Only a refusal that carries our own state ends the wait; a
            // forged `access_denied` with a foreign state is ignored.
            if state
                .as_deref()
                .map(|received| verify_state(received, expected_state).is_ok())
                .unwrap_or(false)
            {
                Err(format!("Discord refused the sign-in ({error})"))
            } else {
                Ok(None)
            }
        }
        Ok(CallbackOutcome::Code { code, state }) => {
            if verify_state(&state, expected_state).is_ok() {
                Ok(Some(code))
            } else {
                Ok(None)
            }
        }
        // Malformed or foreign callback: ignore it and keep waiting.
        Err(_) => Ok(None),
    }
}

/// Wait for the Android callback URL, with the same hard deadline as the
/// desktop loopback listener.
///
/// Two sources feed the wait, checked on every tick:
/// 1. the `discord_oauth_callback` channel (existing web-forward path and tests)
/// 2. `poll_pending` — the direct Kotlin `takePendingOAuthCallback` bridge, so
///    the App Link / deep-link callback never needs a webview listener
///
/// A URL that is not an Entei redirect, carries no code, or carries a foreign
/// `state` is IGNORED (the wait continues) — the same fail-closed rule as its
/// loopback counterpart. A real refusal (`access_denied`) with our own state
/// ends the wait with an error.
async fn wait_for_android_callback<F, Fut>(
    receiver: std::sync::mpsc::Receiver<String>,
    expected_state: &str,
    timeout: Duration,
    mut poll_pending: F,
) -> Result<String, String>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<Option<String>, String>>,
{
    let deadline = Instant::now() + timeout;
    loop {
        // 1. Channel: already-forwarded callbacks (and existing tests).
        loop {
            match receiver.try_recv() {
                Ok(url) => {
                    if let Some(code) = evaluate_android_callback(&url, expected_state)? {
                        return Ok(code);
                    }
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => break,
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    return Err("the Discord sign-in was cancelled".to_string());
                }
            }
        }

        // 2. Direct Kotlin bridge: the buffered Intent callback URL.
        if let Ok(Some(url)) = poll_pending().await {
            if let Some(code) = evaluate_android_callback(&url, expected_state)? {
                return Ok(code);
            }
        }

        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("timed out waiting for the Discord callback".to_string());
        }
        // Never block an async worker: the 150 ms tick sleeps without occupying
        // a thread, capped by the remaining time so a short timeout still ends
        // on time.
        let pause = ANDROID_CALLBACK_POLL.min(remaining);
        tokio::time::sleep(pause).await;
    }
}

/// The `access_token` half of Discord's token response.
#[derive(Debug, Deserialize)]
struct TokenResponse {
    access_token: String,
}

/// The `/users/@me` payload, narrowed to the fields this app uses.
#[derive(Debug, Deserialize)]
struct RawUser {
    id: String,
    username: String,
    global_name: Option<String>,
    avatar: Option<String>,
}

/// Exchange the authorization code for a token, read the profile, and keep the
/// avatar on disk.
async fn complete_sign_in(
    app: &AppHandle,
    code: &str,
    verifier: &str,
    redirect_uri: &str,
) -> Result<DiscordUser, String> {
    let client = reqwest::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .build()
        .map_err(|error| format!("failed to build the Discord HTTP client: {error}"))?;

    let response = client
        .post(TOKEN_ENDPOINT)
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .form(&[
            ("client_id", CLIENT_ID),
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", redirect_uri),
            ("code_verifier", verifier),
        ])
        .send()
        .await
        .map_err(|error| format!("the Discord token request failed: {error}"))?;

    let status = response.status();
    if !status.is_success() {
        // Only the machine-readable `error` code is surfaced: the raw body is
        // never echoed (it can carry the code back in an error_description).
        let detail = response
            .json::<serde_json::Value>()
            .await
            .ok()
            .and_then(|value| {
                value
                    .get("error")
                    .and_then(|error| error.as_str())
                    .map(str::to_string)
            })
            .map(|error| format!(": {error}"))
            .unwrap_or_default();
        return Err(format!(
            "Discord rejected the token exchange (HTTP {status}){detail}"
        ));
    }

    let token: TokenResponse = response
        .json()
        .await
        .map_err(|error| format!("failed to read the Discord token response: {error}"))?;

    let response = client
        .get(USER_ENDPOINT)
        .bearer_auth(&token.access_token)
        .send()
        .await
        .map_err(|error| format!("the Discord profile request failed: {error}"))?;

    let status = response.status();
    if !status.is_success() {
        return Err(format!("Discord rejected the profile read (HTTP {status})"));
    }

    let user: RawUser = response
        .json()
        .await
        .map_err(|error| format!("failed to read the Discord profile: {error}"))?;

    let remote_url = avatar_url(&user.id, user.avatar.as_deref());
    let avatar_path = match avatar_path(app, &client, &user.id, &remote_url).await {
        Ok(path) => path,
        Err(message) => {
            // The avatar is decoration: a failed download must not lose the
            // sign-in. An empty path makes the screen keep its bundled
            // placeholder — the remote URL is never used directly.
            trace::log_event(
                app,
                "onboarding",
                "discord_avatar_failed",
                Some(serde_json::json!({ "error": message })),
            );
            String::new()
        }
    };

    Ok(DiscordUser {
        avatar_path,
        id: user.id,
        username: user.username,
        global_name: user.global_name,
    })
}

/// Open the authorize URL in the user's system browser.
///
/// Desktop uses `open` (the platform URL launcher). On Android that fails
/// inside an app process, so the URL crosses the modules plugin's Kotlin
/// `open_external_url` command instead, which starts an `ACTION_VIEW` intent.
async fn open_authorize_url(app: &AppHandle, url: &str) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        tauri_plugin_modules::ankidroid::open_external_url(app, url.to_string())
            .await
            .map_err(|error| format!("failed to open the Discord sign-in page: {error}"))
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        open::that(url)
            .map_err(|error| format!("failed to open the Discord sign-in page: {error}"))
    }
}

/// Run the whole sign-in, logging the failure (never the secrets) to the trace
/// journal so a broken redirect URI or a missing browser is diagnosable.
async fn run(app: &AppHandle) -> Result<DiscordUser, String> {
    let verifier = random_token(VERIFIER_BYTES)?;
    let challenge = code_challenge(&verifier);
    let state = random_token(STATE_BYTES)?;
    let url = authorize_url(&challenge, &state);
    let expected_state = state.clone();

    // The exact redirect URI the Discord portal must carry (a public constant,
    // never a secret) is journaled so a misconfigured portal entry is
    // diagnosable from the trace log.
    trace::log_event(
        app,
        "onboarding",
        "discord_oauth_redirect",
        Some(serde_json::json!({ "redirectUri": REDIRECT_URI })),
    );

    let android = cfg!(target_os = "android");

    // Prepare the callback receiver BEFORE opening the browser so the callback
    // can never race the waiter. Desktop binds the local loopback listener the
    // static redirect page forwards to; Android installs the channel Kotlin
    // forwards the App Link / deep-link URL through.
    let listener = if android {
        None
    } else {
        Some(TcpListener::bind(CALLBACK_BIND).map_err(|error| {
            format!("failed to bind the Discord callback listener on {CALLBACK_BIND}: {error}")
        })?)
    };
    let android_receiver = if android {
        // Drop any stale callback buffered by an earlier attempt (or a cold
        // start that never had a waiter) BEFORE installing the slot and opening
        // the browser, so it can never be mistaken for this sign-in's code.
        // The async gate keeps this section atomic with respect to the orphan
        // detector (`discord_oauth_consume_orphaned_callback`).
        let _gate = android_oauth_gate().lock().await;
        let _ = tauri_plugin_modules::ankidroid::android_take_oauth_callback(app).await;
        Some(install_android_callback()?)
    } else {
        None
    };
    // Clears THIS sign-in's Android slot entry on every exit path (failed
    // browser launch, join error, cancellation) — and only its own generation,
    // so a newer sign-in's slot is never wiped.
    let _android_callback_guard = android_receiver
        .as_ref()
        .map(|(generation, _)| AndroidCallbackGuard {
            generation: *generation,
        });

    open_authorize_url(app, &url).await?;

    // The desktop half (serve the redirect) runs on the blocking pool: a 180 s
    // accept loop must never occupy an async worker. The Android wait is async
    // (it polls the Kotlin bridge between channel checks), so nothing blocks.
    let outcome = if let Some((_, receiver)) = android_receiver {
        let poll_app = app.clone();
        // Log the first Kotlin poll failure only (fixed event + the bridge's
        // own error text, never a URL/code/state) so a broken bridge is
        // diagnosable without spamming the trace journal every 150 ms.
        let poll_error_logged = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        wait_for_android_callback(receiver, &expected_state, CALLBACK_TIMEOUT, move || {
            let poll_app = poll_app.clone();
            let poll_error_logged = poll_error_logged.clone();
            async move {
                match tauri_plugin_modules::ankidroid::android_take_oauth_callback(&poll_app).await {
                    Ok(url) => Ok(url),
                    Err(error) => {
                        if !poll_error_logged.swap(true, std::sync::atomic::Ordering::Relaxed) {
                            trace::log_event(
                                &poll_app,
                                "onboarding",
                                "discord_oauth_callback_poll_failed",
                                Some(serde_json::json!({ "error": error })),
                            );
                        }
                        Err(error)
                    }
                }
            }
        })
        .await
    } else {
        tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
            wait_for_callback(listener.expect("desktop listener"), &expected_state)
        })
        .await
        .map_err(|error| format!("the Discord sign-in task failed: {error}"))?
    };
    let code = outcome?;

    complete_sign_in(app, &code, &verifier, REDIRECT_URI).await
}

/// Discord sign-in for the onboarding screen.
///
/// Returns the public Discord identity; the `code`, `code_verifier` and access
/// token never leave this function.
#[tauri::command]
pub async fn discord_oauth_start(app: AppHandle) -> Result<DiscordUser, String> {
    match run(&app).await {
        Ok(user) => {
            trace::log_event(
                &app,
                "onboarding",
                "discord_oauth_ok",
                Some(serde_json::json!({ "id": user.id })),
            );
            Ok(user)
        }
        Err(message) => {
            trace::log_event(
                &app,
                "onboarding",
                "discord_oauth_failed",
                Some(serde_json::json!({ "error": message })),
            );
            Err(message)
        }
    }
}

/// Detect an orphaned Android OAuth callback after a cold start.
///
/// When the OS killed Entei during the Discord approval, the App Link opens the
/// app again with no sign-in waiting: the PKCE verifier and `state` are gone.
/// The web layer calls this on onboarding mount; `Ok(true)` means a real Entei
/// callback is sitting in the Kotlin buffer (and has now been consumed) so the
/// screen can explain the interruption instead of silently ignoring it.
///
/// Safety guard: while a sign-in is actually waiting (`ANDROID_CALLBACK_TX` is
/// `Some`), this returns `Ok(false)` WITHOUT taking the callback — the running
/// wait owns it. Non-Android targets always answer `Ok(false)`.
#[tauri::command]
pub async fn discord_oauth_consume_orphaned_callback(app: AppHandle) -> Result<bool, String> {
    if !cfg!(target_os = "android") {
        return Ok(false);
    }
    // Hold the gate across the slot check AND the Kotlin take: without it a
    // starting sign-in could install its slot after the check but before the
    // take, and this command would steal its callback.
    let _gate = android_oauth_gate().lock().await;
    let awaiting = {
        let guard = ANDROID_CALLBACK_TX
            .lock()
            .map_err(|_| "the Discord callback slot is poisoned".to_string())?;
        guard.is_some()
    };
    if awaiting {
        return Ok(false);
    }
    let Some(url) = tauri_plugin_modules::ankidroid::android_take_oauth_callback(&app).await?
    else {
        return Ok(false);
    };
    Ok(parse_callback_url(&url).is_ok())
}

/// Absolute path of the newest Discord avatar already saved on disk, or `None`
/// when there is none.
///
/// The web layer's one-time startup migration calls this when the local profile
/// still shows a bundled default avatar. The returned path is deliberately not
/// written to the trace journal (a local path never reaches the log file) and
/// the command takes no arguments, so nothing needs redaction.
#[tauri::command]
pub fn discord_latest_avatar_path(app: AppHandle) -> Option<String> {
    let directory = app.path().app_data_dir().ok()?.join(AVATAR_SUBDIR);
    latest_discord_avatar(&directory).map(|path| path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    /// RFC 7636 Appendix B's own example pair.
    const RFC_VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const RFC_CHALLENGE: &str = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

    #[test]
    fn code_challenge_matches_the_rfc_7636_example() {
        assert_eq!(code_challenge(RFC_VERIFIER), RFC_CHALLENGE);
    }

    #[test]
    fn a_generated_verifier_sits_inside_the_pkce_length_bounds() {
        let verifier = random_token(VERIFIER_BYTES).expect("random source");
        assert!(
            (43..=128).contains(&verifier.len()),
            "verifier length {} is outside RFC 7636's 43..=128",
            verifier.len()
        );
        // base64url only: no `+`, `/` or `=` padding.
        assert!(verifier
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
        assert_eq!(code_challenge(&verifier).len(), 43);
    }

    #[test]
    fn two_sign_ins_never_share_a_state_or_verifier() {
        let first = random_token(STATE_BYTES).expect("random source");
        let second = random_token(STATE_BYTES).expect("random source");
        assert_ne!(first, second);
    }

    #[test]
    fn state_verification_accepts_the_minted_state_only() {
        assert!(verify_state("abc123", "abc123").is_ok());
        assert!(verify_state("abc123", "abc124").is_err());
        assert!(verify_state("", "abc123").is_err());
    }

    #[test]
    fn callback_query_yields_code_and_state() {
        let outcome = parse_callback_query("code=NhhvTDYsFcdgNLnm&state=xyz").expect("parsed");
        assert_eq!(
            outcome,
            CallbackOutcome::Code {
                code: "NhhvTDYsFcdgNLnm".to_string(),
                state: "xyz".to_string(),
            }
        );
    }

    #[test]
    fn callback_query_decodes_percent_escapes() {
        let outcome = parse_callback_query("state=a%20b&code=c%2Dd").expect("parsed");
        assert_eq!(
            outcome,
            CallbackOutcome::Code {
                code: "c-d".to_string(),
                state: "a b".to_string(),
            }
        );
    }

    #[test]
    fn callback_query_reports_a_refusal() {
        let outcome = parse_callback_query("error=access_denied&state=xyz").expect("parsed");
        assert_eq!(
            outcome,
            CallbackOutcome::Denied {
                error: "access_denied".to_string(),
                state: Some("xyz".to_string()),
            }
        );
    }

    #[test]
    fn callback_query_without_a_code_is_an_error() {
        assert!(parse_callback_query("state=xyz").is_err());
        assert!(parse_callback_query("code=&state=xyz").is_err());
        assert!(parse_callback_query("").is_err());
    }

    #[test]
    fn avatar_url_uses_the_uploaded_hash() {
        assert_eq!(
            avatar_url("80351110224678912", Some("8342729096ea3675442027381ff50dfe")),
            "https://cdn.discordapp.com/avatars/80351110224678912/8342729096ea3675442027381ff50dfe.png?size=256"
        );
    }

    #[test]
    fn avatar_url_falls_back_to_the_indexed_default() {
        // (80351110224678912 >> 22) % 6 == 5
        assert_eq!(
            avatar_url("80351110224678912", None),
            "https://cdn.discordapp.com/embed/avatars/5.png"
        );
        // An empty hash means "no avatar" too (Discord sends null, never "").
        assert_eq!(
            avatar_url("80351110224678912", Some("")),
            "https://cdn.discordapp.com/embed/avatars/5.png"
        );
    }

    #[test]
    fn avatar_url_survives_an_unparsable_id() {
        assert_eq!(
            avatar_url("not-a-snowflake", None),
            "https://cdn.discordapp.com/embed/avatars/0.png"
        );
    }

    #[test]
    fn authorize_url_carries_the_pkce_parameters_and_the_exact_redirect() {
        let url = authorize_url(RFC_CHALLENGE, "state-value");
        assert!(url.starts_with("https://discord.com/oauth2/authorize?"));
        assert!(url.contains("response_type=code"));
        assert!(url.contains("client_id=1584517833034039358"));
        assert!(url.contains("scope=identify"));
        assert!(url.contains("redirect_uri=https%3A%2F%2Fentei.gorakudo.org%2Foauth%2Fcallback"));
        assert!(url.contains("state=state-value"));
        assert!(url.contains(&format!("code_challenge={RFC_CHALLENGE}")));
        assert!(url.contains("code_challenge_method=S256"));
        // No client secret anywhere in the flow.
        assert!(!url.contains("client_secret"));
    }

    #[test]
    fn avatar_extension_accepts_only_the_three_stored_formats() {
        assert_eq!(avatar_extension("image/png"), Some("png"));
        assert_eq!(avatar_extension("image/jpeg"), Some("jpg"));
        assert_eq!(avatar_extension("image/webp"), Some("webp"));
        // Case and header parameters are normalised away.
        assert_eq!(avatar_extension("IMAGE/PNG; charset=binary"), Some("png"));
        assert_eq!(avatar_extension(" image/webp "), Some("webp"));
        // Anything else is refused rather than guessed from the URL.
        assert_eq!(avatar_extension("image/gif"), None);
        assert_eq!(avatar_extension("image/svg+xml"), None);
        assert_eq!(avatar_extension("text/html"), None);
        assert_eq!(avatar_extension(""), None);
    }

    #[test]
    fn avatar_file_stem_cannot_escape_the_avatar_directory() {
        assert_eq!(
            avatar_file_stem("80351110224678912"),
            Ok("discord-80351110224678912".to_string())
        );
        assert!(avatar_file_stem("../escape").is_err());
        assert!(avatar_file_stem("a/b").is_err());
        assert!(avatar_file_stem("a\\b").is_err());
        assert!(avatar_file_stem("").is_err());
    }

    #[test]
    fn the_avatar_size_cap_is_two_mebibytes_and_inclusive() {
        assert!(ensure_avatar_size(0).is_ok());
        assert!(ensure_avatar_size(MAX_AVATAR_BYTES).is_ok());
        assert!(ensure_avatar_size(MAX_AVATAR_BYTES + 1).is_err());
    }

    #[test]
    fn the_signature_check_matches_each_stored_format() {
        let png = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00];
        let jpg = [0xFF, 0xD8, 0xFF, 0xE0];
        let mut webp = *b"RIFF\0\0\0\0WEBPVP8 ";
        assert!(looks_like_image("png", &png));
        assert!(looks_like_image("jpg", &jpg));
        assert!(looks_like_image("webp", &webp));
        // A mislabelled body (an HTML error page served as an image) fails.
        assert!(!looks_like_image("png", b"<!doctype html>"));
        assert!(!looks_like_image("jpg", &png));
        // Truncated / short bodies fail too.
        assert!(!looks_like_image("png", &png[..4]));
        webp[8] = b'X';
        assert!(!looks_like_image("webp", &webp));
        assert!(!looks_like_image("gif", &png));
    }

    #[test]
    fn an_already_saved_avatar_is_found_in_any_format() {
        let directory = std::env::temp_dir().join(format!(
            "entei-avatar-lookup-{}-{}",
            std::process::id(),
            random_token(6).expect("random source")
        ));
        std::fs::create_dir_all(&directory).expect("create the temp avatar directory");

        assert!(find_existing_avatar(&directory, "discord-1").is_none());

        let saved = directory.join("discord-1.webp");
        std::fs::write(&saved, b"RIFF\0\0\0\0WEBP").expect("write the temp avatar");
        assert_eq!(find_existing_avatar(&directory, "discord-1"), Some(saved));
        // Another user's file is not mistaken for this one.
        assert!(find_existing_avatar(&directory, "discord-2").is_none());

        std::fs::remove_dir_all(&directory).expect("remove the temp avatar directory");
    }

    #[test]
    fn saved_avatar_names_are_limited_to_discord_images() {
        assert!(is_saved_avatar_name("discord-1.png"));
        assert!(is_saved_avatar_name("discord-1.jpg"));
        assert!(is_saved_avatar_name("discord-1.jpeg"));
        assert!(is_saved_avatar_name("discord-1.webp"));
        assert!(is_saved_avatar_name("discord-123_abc-9.PNG"));
        assert!(!is_saved_avatar_name("discord-1.part"));
        assert!(!is_saved_avatar_name("discord-1.gif"));
        assert!(!is_saved_avatar_name("discord-.png"));
        assert!(!is_saved_avatar_name("discord-../1.png"));
        assert!(!is_saved_avatar_name("other-1.png"));
        assert!(!is_saved_avatar_name("discord-1"));
    }

    #[test]
    fn the_latest_saved_discord_avatar_wins() {
        let directory = std::env::temp_dir().join(format!(
            "entei-avatar-latest-{}-{}",
            std::process::id(),
            random_token(6).expect("random source")
        ));
        // A missing directory is simply "no avatar".
        assert!(latest_discord_avatar(&directory).is_none());

        std::fs::create_dir_all(&directory).expect("create the temp avatar directory");
        let older = directory.join("discord-1.png");
        let newer = directory.join("discord-2.webp");
        std::fs::write(&older, b"old").expect("write the older avatar");
        std::fs::write(&newer, b"new").expect("write the newer avatar");
        // Non-avatar files and staging leftovers are ignored.
        std::fs::write(directory.join("other.png"), b"other").expect("write an other file");
        std::fs::write(directory.join("discord-3.png.part"), b"part")
            .expect("write a staging file");

        let now = std::time::SystemTime::now();
        std::fs::File::options()
            .write(true)
            .open(&older)
            .expect("open the older avatar")
            .set_modified(now - Duration::from_secs(60))
            .expect("age the older avatar");
        std::fs::File::options()
            .write(true)
            .open(&newer)
            .expect("open the newer avatar")
            .set_modified(now)
            .expect("stamp the newer avatar");

        assert_eq!(latest_discord_avatar(&directory), Some(newer.clone()));

        // Flipping the modification times flips the winner.
        std::fs::File::options()
            .write(true)
            .open(&older)
            .expect("open the older avatar")
            .set_modified(now)
            .expect("stamp the older avatar");
        std::fs::File::options()
            .write(true)
            .open(&newer)
            .expect("open the newer avatar")
            .set_modified(now - Duration::from_secs(60))
            .expect("age the newer avatar");

        assert_eq!(latest_discord_avatar(&directory), Some(older));

        std::fs::remove_dir_all(&directory).expect("remove the temp avatar directory");
    }

    #[test]
    fn callback_url_parses_the_https_redirect_and_the_android_fallback() {
        let https = parse_callback_url(
            "https://entei.gorakudo.org/oauth/callback?code=abc123&state=xyz",
        )
        .expect("https callback parsed");
        assert_eq!(
            https,
            CallbackOutcome::Code {
                code: "abc123".to_string(),
                state: "xyz".to_string(),
            }
        );
        // A trailing slash on the redirect base is tolerated on both shapes.
        assert_eq!(
            parse_callback_url(
                "https://entei.gorakudo.org/oauth/callback/?code=abc123&state=xyz",
            )
            .expect("https callback with trailing slash parsed"),
            https
        );
        assert_eq!(
            parse_callback_url("entei://oauth/callback/?code=abc123&state=xyz")
                .expect("fallback callback with trailing slash parsed"),
            https
        );
        let fallback =
            parse_callback_url("entei://oauth/callback?code=abc123&state=xyz")
                .expect("fallback callback parsed");
        assert_eq!(fallback, https);
        // A refusal on either shape is still a refusal (keeping its state).
        assert_eq!(
            parse_callback_url("entei://oauth/callback?error=access_denied&state=xyz")
                .expect("fallback denial parsed"),
            CallbackOutcome::Denied {
                error: "access_denied".to_string(),
                state: Some("xyz".to_string()),
            }
        );
    }

    #[test]
    fn callback_url_rejects_foreign_redirects() {
        for url in [
            "https://evil.example/oauth/callback?code=abc&state=xyz",
            "http://entei.gorakudo.org/oauth/callback?code=abc&state=xyz",
            "https://entei.gorakudo.org/other?code=abc&state=xyz",
            "entei://other/callback?code=abc&state=xyz",
            "not a url",
        ] {
            assert!(parse_callback_url(url).is_err(), "{url} must be refused");
        }
    }

    #[test]
    fn android_callback_wait_returns_the_code_for_the_minted_state() {
        let (tx, rx) = std::sync::mpsc::channel();
        let handle = std::thread::spawn(move || {
            tauri::async_runtime::block_on(wait_for_android_callback(
                rx,
                "minted-state",
                Duration::from_secs(2),
                || async { Ok(None) },
            ))
        });
        tx.send(
            "https://entei.gorakudo.org/oauth/callback?code=good-code&state=minted-state"
                .to_string(),
        )
        .expect("send callback");
        assert_eq!(handle.join().expect("wait thread"), Ok("good-code".to_string()));
    }

    #[test]
    fn android_callback_wait_ignores_a_foreign_state_and_keeps_waiting() {
        let (tx, rx) = std::sync::mpsc::channel();
        let handle = std::thread::spawn(move || {
            tauri::async_runtime::block_on(wait_for_android_callback(
                rx,
                "minted-state",
                Duration::from_secs(2),
                || async { Ok(None) },
            ))
        });
        tx.send(
            "https://entei.gorakudo.org/oauth/callback?code=stolen&state=other-state"
                .to_string(),
        )
        .expect("send forged callback");
        // A malformed or foreign callback must not end the sign-in: the
        // genuine one after it still completes.
        tx.send("https://entei.gorakudo.org/oauth/callback?foo=1".to_string())
            .expect("send malformed callback");
        // A forged refusal with a foreign state must not end the wait either.
        tx.send(
            "https://entei.gorakudo.org/oauth/callback?error=access_denied&state=other-state"
                .to_string(),
        )
        .expect("send forged refusal");
        tx.send(
            "entei://oauth/callback?code=genuine&state=minted-state".to_string(),
        )
        .expect("send genuine callback");
        assert_eq!(
            handle.join().expect("wait thread"),
            Ok("genuine".to_string())
        );
    }

    #[test]
    fn android_callback_wait_ends_on_a_refusal_and_on_timeout() {
        let (tx, rx) = std::sync::mpsc::channel();
        let handle = std::thread::spawn(move || {
            tauri::async_runtime::block_on(wait_for_android_callback(
                rx,
                "minted-state",
                Duration::from_secs(2),
                || async { Ok(None) },
            ))
        });
        tx.send("https://entei.gorakudo.org/oauth/callback?error=access_denied&state=minted-state".to_string())
            .expect("send refusal");
        assert!(handle.join().expect("wait thread").is_err());

        // No callback at all: the bounded wait gives up instead of hanging.
        let (_tx, rx) = std::sync::mpsc::channel::<String>();
        let err = tauri::async_runtime::block_on(wait_for_android_callback(
            rx,
            "minted-state",
            Duration::from_millis(40),
            || async { Ok(None) },
        ))
        .expect_err("must time out");
        assert!(err.contains("timed out"), "{err}");
    }

    #[test]
    fn android_callback_wait_takes_the_direct_kotlin_poll_path() {
        // The Kotlin bridge answers the URL directly on the first poll (no
        // channel delivery at all) — the path the App Link now travels.
        let (_tx, rx) = std::sync::mpsc::channel::<String>();
        let outcome = tauri::async_runtime::block_on(wait_for_android_callback(
            rx,
            "minted-state",
            Duration::from_secs(2),
            || async {
                Ok(Some(
                    "https://entei.gorakudo.org/oauth/callback/?code=direct-code&state=minted-state"
                        .to_string(),
                ))
            },
        ));
        assert_eq!(outcome, Ok("direct-code".to_string()));
    }

    #[test]
    fn android_callback_wait_ignores_a_stale_direct_poll_and_takes_the_next() {
        // A pending URL with a foreign state (or a non-callback) must be
        // ignored, and the genuine one that follows must still complete.
        let (_tx, rx) = std::sync::mpsc::channel::<String>();
        let polls = std::sync::atomic::AtomicUsize::new(0);
        let outcome = tauri::async_runtime::block_on(wait_for_android_callback(
            rx,
            "minted-state",
            Duration::from_secs(2),
            || {
                let index = polls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                async move {
                    match index {
                        0 => Ok(Some(
                            "https://entei.gorakudo.org/oauth/callback?code=old&state=stale"
                                .to_string(),
                        )),
                        1 => Ok(Some("https://example.com/not-a-callback".to_string())),
                        _ => Ok(Some(
                            "entei://oauth/callback?code=real&state=minted-state".to_string(),
                        )),
                    }
                }
            },
        ));
        assert_eq!(outcome, Ok("real".to_string()));
    }

    #[test]
    fn redirect_uri_percent_encoding_round_trips() {
        assert_eq!(
            percent_decode(&percent_encode(REDIRECT_URI)),
            REDIRECT_URI.to_string()
        );
        assert_eq!(percent_encode("a-b.c_d~e"), "a-b.c_d~e");
    }

    /// Send one HTTP/1.1 request to the loopback listener and return the body
    /// the browser would have seen.
    fn request(addr: std::net::SocketAddr, path: &str) -> String {
        let mut stream = TcpStream::connect(addr).expect("connect to the callback listener");
        stream
            .write_all(format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").as_bytes())
            .expect("write the request");
        let mut response = String::new();
        let _ = stream.read_to_string(&mut response);
        response
    }

    /// Bind an ephemeral loopback port and hand it to `wait_for_callback`, so
    /// the real accept/parse/answer path is exercised without the fixed port.
    fn spawn_callback_server(
        expected_state: &'static str,
    ) -> (
        std::net::SocketAddr,
        std::thread::JoinHandle<Result<String, String>>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind an ephemeral port");
        let addr = listener.local_addr().expect("listener address");
        let handle = std::thread::spawn(move || wait_for_callback(listener, expected_state));
        (addr, handle)
    }

    #[test]
    fn the_callback_server_returns_the_code_and_a_closing_page() {
        let (addr, handle) = spawn_callback_server("minted-state");

        let response = request(addr, "/callback?code=NhhvTDYsFcdgNLnm&state=minted-state");

        assert!(response.starts_with("HTTP/1.1 200 OK"), "{response}");
        assert!(response.contains("ログインが完了しました"), "{response}");
        assert_eq!(handle.join().expect("server thread"), Ok("NhhvTDYsFcdgNLnm".to_string()));
    }

    #[test]
    fn the_callback_server_rejects_a_foreign_state_and_keeps_waiting() {
        let (addr, handle) = spawn_callback_server("minted-state");

        let response = request(addr, "/callback?code=stolen&state=other-state");

        assert!(response.starts_with("HTTP/1.1 400 Bad Request"), "{response}");
        assert!(response.contains("ログインが完了しませんでした"), "{response}");

        // A forged callback must not end the sign-in: the listener is still
        // there and the user's own redirect after it still completes.
        let genuine = request(addr, "/callback?code=NhhvTDYsFcdgNLnm&state=minted-state");
        assert!(genuine.starts_with("HTTP/1.1 200 OK"), "{genuine}");
        assert_eq!(
            handle.join().expect("server thread"),
            Ok("NhhvTDYsFcdgNLnm".to_string())
        );
    }

    #[test]
    fn the_callback_server_ignores_a_malformed_callback() {
        let (addr, handle) = spawn_callback_server("minted-state");

        // `/callback` (no query) and `/callback?foo=1` are not Discord's
        // redirect: answered with a 400 and ignored, never fatal.
        for path in ["/callback", "/callback?foo=1", "/callback?code=&state="] {
            let response = request(addr, path);
            assert!(
                response.starts_with("HTTP/1.1 400 Bad Request"),
                "{path}: {response}"
            );
        }

        let genuine = request(addr, "/callback?code=late&state=minted-state");
        assert!(genuine.starts_with("HTTP/1.1 200 OK"), "{genuine}");
        assert_eq!(handle.join().expect("server thread"), Ok("late".to_string()));
    }

    #[test]
    fn a_refusal_ends_the_wait() {
        let (addr, handle) = spawn_callback_server("minted-state");

        let response = request(addr, "/callback?error=access_denied&state=minted-state");

        assert!(response.starts_with("HTTP/1.1 200 OK"), "{response}");
        assert!(response.contains("ログインが完了しませんでした"), "{response}");
        let outcome = handle.join().expect("server thread");
        assert!(outcome.is_err(), "a refusal must not yield a code");
    }

    #[test]
    fn the_callback_server_ignores_requests_that_are_not_the_redirect() {
        let (addr, handle) = spawn_callback_server("minted-state");

        let favicon = request(addr, "/favicon.ico");
        assert!(favicon.starts_with("HTTP/1.1 404 Not Found"), "{favicon}");

        // Still waiting, and the real redirect after it still completes.
        let response = request(addr, "/callback?code=late&state=minted-state");
        assert!(response.starts_with("HTTP/1.1 200 OK"), "{response}");
        assert_eq!(handle.join().expect("server thread"), Ok("late".to_string()));
    }

    #[test]
    fn a_previous_session_guard_does_not_clear_the_newer_slot() {
        let slot: std::sync::Mutex<AndroidCallbackSlot> = std::sync::Mutex::new(None);
        let _rx_a = install_android_callback_into(&slot, 1).expect("install A");
        let rx_b = install_android_callback_into(&slot, 2).expect("install B");

        // Session A finishes (or is cancelled) after B already replaced the slot.
        clear_android_callback_generation(&slot, 1);

        // B's slot must still be alive and reachable.
        let sender = slot
            .lock()
            .expect("slot")
            .as_ref()
            .map(|(_, tx)| tx.clone());
        let url = "https://entei.gorakudo.org/oauth/callback?code=b&state=s";
        deliver_android_callback(sender, url).expect("deliver to B");
        assert_eq!(
            rx_b.recv_timeout(Duration::from_secs(1)).expect("B receives"),
            url
        );

        // Clearing B's own generation removes it.
        clear_android_callback_generation(&slot, 2);
        assert!(slot.lock().expect("slot").is_none());
    }

    #[test]
    fn a_callback_with_no_waiting_sign_in_reports_the_interrupted_code() {
        // Cold start after the OS killed Entei: the PKCE verifier/state are gone,
        // so the callback must be refused immediately with the structured code.
        let error = deliver_android_callback(
            None,
            "https://entei.gorakudo.org/oauth/callback?code=c&state=s",
        )
        .expect_err("no waiter must be refused");
        assert!(
            error.starts_with(&format!("{OAUTH_SESSION_INTERRUPTED}:")),
            "unexpected error: {error}"
        );
    }

    #[test]
    fn a_callback_is_delivered_to_a_waiting_sign_in() {
        let (tx, rx) = std::sync::mpsc::channel();
        let url = "https://entei.gorakudo.org/oauth/callback?code=c&state=s";
        assert!(deliver_android_callback(Some(tx), url).is_ok());
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(1)).expect("callback url"),
            url
        );
    }

    #[test]
    fn a_duplicate_callback_after_the_sign_in_ended_is_interrupted_not_a_panic() {
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        // The waiting sign-in already returned and dropped its receiver.
        drop(rx);
        let error = deliver_android_callback(
            Some(tx),
            "https://entei.gorakudo.org/oauth/callback?code=c&state=s",
        )
        .expect_err("a duplicate must be refused");
        assert!(
            error.starts_with(&format!("{OAUTH_SESSION_INTERRUPTED}:")),
            "unexpected error: {error}"
        );
    }
}
