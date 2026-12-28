//! In-process Freenet local node.
//! ---------------------------------------------------------------------------
//! The Home timeline reads and writes a real Freenet contract over the local
//! node's WebSocket API (`ws://127.0.0.1:7509/v1/contract/command`, see
//! `apps/web/src/features/timeline/freenet-timeline.ts`). This module makes the
//! app itself own that node for its whole lifetime, instead of relying on a
//! `freenet local` process the user started by hand.
//!
//! Why in-process rather than a child process:
//! - Android forbids exec'ing a bundled binary out of app data, so an in-process
//!   node is the only shape that works on every platform with one code path;
//! - a child process would not inherit the app's data directory or its lifetime
//!   (quitting Entei would leave an orphaned peer behind).
//!
//! Design rules:
//! - **Never fatal.** A node that cannot start must not take the app down: the
//!   timeline already degrades to its offline behaviour when nothing answers on
//!   the port (`freenet-timeline.ts` is best-effort by contract).
//! - **Never steal a port.** The listener is bound BEFORE the node starts, so
//!   (a) an already-running node — e.g. a developer's own `freenet local` — is
//!   detected and left alone rather than fought over, and (b) nothing can take
//!   the port between the check and the serve.
//! - **Network mode, GoRakuDo-only ring.** The node joins only GoRakuDo's own
//!   gateway (kasou) and never loads the public Freenet gateway index or its
//!   compiled-in public fallbacks, so no unrelated third-party contract comes
//!   in. The gateway address and public key live in one place each
//!   ([`GATEWAY_ADDRESS`], [`GATEWAY_LAN_ADDRESS`], [`GATEWAY_PUBLIC_KEY`]);
//!   the secret key stays on kasou. The WebSocket API stays loopback-only.
//! - **Local data kept.** Local mode stored its contracts under
//!   `<store>/local`; network mode uses `<store>` itself. The stores are moved
//!   into the network layout before the node opens them, so contracts this
//!   device already holds survive the switch.
//! - **Quietly self-healing.** A start or run failure restarts the node with
//!   exponential backoff, for as long as the app lives (see
//!   [`backoff_secs`] and [`supervise`]). Nothing reaches the UI: the only
//!   trace is the journal.
//! ---------------------------------------------------------------------------

use std::{
    collections::{HashMap, HashSet},
    net::{Ipv4Addr, SocketAddr},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

/// Port the web layer dials. Kept as one constant so it cannot drift from
/// `FREENET_TIMELINE_DEFAULT_WS_URL` (which hard-codes 7509).
const NODE_PORT: u16 = 7509;

/// The ONLY gateway this node connects to: GoRakuDo's own gateway on kasou.
///
/// Primary address is the public DNS name (Cloudflare A record → router
/// UDP/TCP 33702 port forward → kasou), so devices outside the home WiFi can
/// still join the ring. freenet's `--gateway` parser (`parse_gateway`) reads
/// the address as a literal `SocketAddr` and rejects a hostname at config
/// build, so this name is resolved once per node start by [`gateway_entries`]
/// and the LAN address [`GATEWAY_LAN_ADDRESS`] is appended as a fallback.
const GATEWAY_ADDRESS: &str = "entei-fn.gorakudo.org:33702";

/// LAN fallback address of the same kasou gateway, used when the public name
/// is unreachable (no NAT loopback on the router, or offline LAN).
const GATEWAY_LAN_ADDRESS: &str = "192.168.100.46:33702";

/// kasou's X25519 transport **public** key (64 hex chars), the identity peers
/// verify it by. The matching secret stays in kasou's `secrets/transport_keypair`
/// and must never be committed here.
const GATEWAY_PUBLIC_KEY: &str =
    "389fba7964891209af885e0cf4a12de10a6119052b81a85c1a3a7de18c97c75d";

/// Public keys of the gateways this build trusts as entry points, besides the
/// built-in kasou entry.
///
/// The Supabase directory is a public table where anyone can insert a row with
/// their own key and a valid self-signature, so a signature alone proves only
/// "the row was written by the key in the row" — not that the gateway is one
/// of ours. Only entries whose key appears here (kasou's [`GATEWAY_PUBLIC_KEY`]
/// plus any future GoRakuDo gateway added to this list) are adopted; every
/// other row is dropped before it can occupy one of the
/// [`DIRECTORY_FETCH_LIMIT`] slots or reach freenet's `--gateway` list.
const TRUSTED_GATEWAY_PUBKEYS: &[&str] = &[GATEWAY_PUBLIC_KEY];

/// Whether `pubkey` appears in an allowlist of gateway keys (case-insensitive;
/// canonical pubkeys are lowercase hex).
fn is_in_allowlist(pubkey: &str, trusted: &[&str]) -> bool {
    trusted.iter().any(|key| key.eq_ignore_ascii_case(pubkey))
}

/// Whether `pubkey` is one of the trusted gateway keys.
fn is_trusted_gateway_pubkey(pubkey: &str) -> bool {
    is_in_allowlist(pubkey, TRUSTED_GATEWAY_PUBKEYS)
}

/// `--gateway` entry in freenet's `ip:port,pubkey` format.
fn gateway_entry_for(addr: &str) -> String {
    format!("{addr},{GATEWAY_PUBLIC_KEY}")
}

/// Built-in kasou gateway entries (`ip:port,pubkey`), in dial order: the
/// resolved public address(es) first, then the LAN fallback. Duplicate
/// addresses are dropped (e.g. a split-horizon router resolving the public
/// name to the LAN address).
///
/// freenet takes multiple gateways as a list of entries (`Vec<String>`, one
/// `addr,pubkey` per item): a comma separates addr from pubkey *inside* one
/// entry, not entries from each other.
fn gateway_entries_from(resolved: &[SocketAddr]) -> Vec<String> {
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut addrs: Vec<String> = Vec::new();
    for addr in resolved {
        // Cap the resolved public entries at 2 so the LAN fallback always
        // lands inside freenet's first-3 concurrent bootstrap slots even when
        // DNS returns several A records.
        if addrs.len() >= GATEWAY_RESOLVED_MAX {
            break;
        }
        let text = addr.to_string();
        if seen.insert(text.clone()) {
            addrs.push(text);
        }
    }
    let lan = GATEWAY_LAN_ADDRESS.to_string();
    if seen.insert(lan.clone()) {
        addrs.push(lan);
    }
    addrs.iter().map(|addr| gateway_entry_for(addr)).collect()
}

/// Maximum resolved public gateway addresses kept before the LAN fallback.
/// freenet connects to at most 3 gateways per bootstrap round from the front
/// of the list, so `2 resolved + LAN = 3` keeps both the public address and
/// the LAN gateway inside the first round.
const GATEWAY_RESOLVED_MAX: usize = 2;

/// Resolve the public gateway host to its IPv4 socket addresses (order kept,
/// duplicates dropped). Empty on DNS failure so the LAN fallback still works.
fn resolve_gateway_ipv4(host_port: &str) -> Vec<SocketAddr> {
    use std::net::ToSocketAddrs;
    let mut addrs: Vec<SocketAddr> = Vec::new();
    if let Ok(iter) = host_port.to_socket_addrs() {
        for addr in iter {
            if addr.is_ipv4() && !addrs.contains(&addr) {
                addrs.push(addr);
            }
        }
    }
    addrs
}

/// Bound on the public-gateway DNS resolver attempt at node start. The LAN
/// entry is always present regardless of the DNS result, so the node start
/// waits at most this long for the public name before proceeding.
const GATEWAY_DNS_TIMEOUT: Duration = Duration::from_millis(1500);
/// Number of resolver attempts per node start (1 attempt × 1.5 s = 1.5 s max).
const GATEWAY_DNS_ATTEMPTS: u8 = 1;

/// Resolve the public gateway host on the blocking pool before falling back to
/// the LAN entry. The single attempt is bounded by [`GATEWAY_DNS_TIMEOUT`].
/// Empty on timeout/failure so the LAN fallback still works. Never cached:
/// every node (re)start resolves the current public IP.
async fn resolve_gateway_ipv4_async(host_port: &str) -> Vec<SocketAddr> {
    for _ in 0..GATEWAY_DNS_ATTEMPTS {
        let host = host_port.to_string();
        let task = tokio::task::spawn_blocking(move || resolve_gateway_ipv4(&host));
        if let Ok(Ok(addrs)) = tokio::time::timeout(GATEWAY_DNS_TIMEOUT, task).await {
            if !addrs.is_empty() {
                return addrs;
            }
        }
    }
    Vec::new()
}

/// Built-in kasou gateway entries for a node start: public DNS name resolved
/// first, LAN fallback last.
async fn gateway_entries() -> Vec<String> {
    gateway_entries_from(&resolve_gateway_ipv4_async(GATEWAY_ADDRESS).await)
}

/// Supabase project URL.
const SUPABASE_URL: &str = "https://ushjtekmysswkumzqvwn.supabase.co";

/// Publishable Supabase anon key. It is a public client credential by design
/// (RLS grants anon SELECT/INSERT/UPDATE on `public.gateways`, never DELETE),
/// so it is committed here rather than treated as a secret.
const SUPABASE_ANON_KEY: &str = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InVzaGp0ZWtteXNzd2t1bXpxdnduIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTgxNjE1OTAsImV4cCI6MjExMzczNzU5MH0.WN4JPXwbnqe0aTbR0WCcdG3Ank4E5eZt0MdUSTFAxFU";

/// `public.gateways` collection under the PostgREST base.
const SUPABASE_GATEWAYS_COLLECTION: &str = "gateways";

/// `Prefer` header for the announce upsert: conflict on the `pubkey` primary
/// key resolves to UPDATE, and no representation is returned.
const SUPABASE_ANNOUNCE_PREFER: &str = "resolution=merge-duplicates,return=minimal";

/// How many rows the directory fetch asks Supabase for (`limit=50`). Every
/// row is verified client-side (signature, fresh `ts`, `last_seen` matching
/// `ts`) and only the first [`DIRECTORY_FETCH_LIMIT`] survivors are adopted,
/// so attacker-written rows cannot fill the four slots just by being newest.
const SUPABASE_FETCH_LIMIT: usize = 50;

/// Verified directory entries adopted per fetch. With kasou appended last
/// the `--gateway` list stays at most [`GATEWAY_LIST_MAX`] entries.
const DIRECTORY_FETCH_LIMIT: usize = 4;

/// Maximum age of a directory row's signed `ts` (24h): older rows are stale
/// screenshots/replays and are dropped.
const GATEWAY_TS_MAX_AGE_MS: u64 = 24 * 60 * 60 * 1000;

/// Allowed future skew for a row's signed `ts` (5 min), so a slightly fast
/// announcer clock still verifies while a far-future timestamp is rejected.
const GATEWAY_TS_MAX_FUTURE_MS: u64 = 5 * 60 * 1000;

/// Allowed difference between a row's `ts` and its `last_seen` (2s). The
/// announce writes `last_seen` from the same millisecond as `ts`, so a row
/// whose `last_seen` was pushed away from `ts` (e.g. by an anon UPDATE to
/// bury someone else's entry) is rejected.
const GATEWAY_LAST_SEEN_TOLERANCE_MS: u64 = 2_000;

/// Name of the L0 gateway-directory cache file under `app_data_dir`.
const GATEWAY_CACHE_FILE: &str = "freenet-gateway-cache.json";

/// How long a persisted/in-process gateway directory result is served
/// without touching the network (24h).
const GATEWAY_CACHE_TTL_MS: u64 = 24 * 60 * 60 * 1000;

/// Environment variable that disables the gateway directory when set to
/// `off` or empty (privacy: kasou only, no fetched/announced directory).
const GATEWAY_DIRECTORY_ENABLED_ENV: &str = "ENTEI_GATEWAY_DIRECTORY";

/// Upper bound on one directory round trip (discovery or announce). The node
/// startup must not wait long on a directory that is down or slow; on
/// timeout/failure the node starts with kasou alone.
const GATEWAY_DIRECTORY_TIMEOUT: Duration = Duration::from_millis(800);

/// Maximum number of gateways passed to freenet's `gateway` list, kasou
/// included (at most [`DIRECTORY_FETCH_LIMIT`] directory entries + kasou).
/// Kept well below freenet's `MAX_TRACKED_GATEWAYS` (64) so the list stays
/// small and every entry is a real candidate.
const GATEWAY_LIST_MAX: usize = 5;

/// Upper bound on the `GET /gateways` response body (64 KiB).
const GATEWAY_LIST_MAX_BYTES: usize = 64 * 1024;

/// Interval between online-status heartbeats (`POST /announce`).
const HEARTBEAT_SECS: u64 = 300;

/// While the node is not online yet (no peers), how often the heartbeat
/// retries the online check instead of waiting [`HEARTBEAT_SECS`]. Local-only
/// probe: no directory request is made while offline.
const HEARTBEAT_OFFLINE_RETRY_SECS: u64 = 15;

/// Whether the gateway directory (discovery + announce) is enabled: absent →
/// enabled, `off`/empty → disabled (kasou only).
fn parse_directory_enabled(value: Option<&str>) -> bool {
    match value {
        None => true,
        Some(raw) => {
            let trimmed = raw.trim();
            !(trimmed.is_empty() || trimmed.eq_ignore_ascii_case("off"))
        }
    }
}

/// Whether the gateway directory (discovery + announce) is enabled, honouring
/// [`GATEWAY_DIRECTORY_ENABLED_ENV`].
fn gateway_directory_enabled() -> bool {
    parse_directory_enabled(std::env::var(GATEWAY_DIRECTORY_ENABLED_ENV).ok().as_deref())
}

/// `host:port` with an IPv4 or DNS hostname and a port in 1..=65535.
///
/// A directory response can never inject an entry that freenet's `--gateway`
/// parser would reject.
fn valid_gateway_addr(addr: &str) -> bool {
    if addr.len() < 3 || addr.len() > 300 {
        return false;
    }
    let Some((host, port_text)) = addr.rsplit_once(':') else {
        return false;
    };
    if host.is_empty() || host.len() > 253 {
        return false;
    }
    if port_text.is_empty() || port_text.len() > 5 || !port_text.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let Ok(port) = port_text.parse::<u32>() else {
        return false;
    };
    if !(1..=65535).contains(&port) {
        return false;
    }
    if host.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        let parts: Vec<&str> = host.split('.').collect();
        return parts.len() == 4
            && parts.iter().all(|p| {
                !p.is_empty()
                    && p.len() <= 3
                    && p.bytes().all(|b| b.is_ascii_digit())
                    && p.parse::<u16>().map(|v| v <= 255).unwrap_or(false)
            });
    }
    host.split('.').all(|label| {
        let bytes = label.as_bytes();
        !bytes.is_empty()
            && bytes.len() <= 63
            && bytes[0].is_ascii_alphanumeric()
            && bytes[bytes.len() - 1].is_ascii_alphanumeric()
            && bytes.iter().all(|b| b.is_ascii_alphanumeric() || *b == b'-')
    })
}

/// A 32-byte transport public key as 64 lowercase hex chars (same rule as
/// the Supabase row parser: uppercase hex is rejected, not normalised).
fn valid_gateway_pubkey_hex(pubkey: &str) -> bool {
    is_lowercase_hex(pubkey, 64)
}

/// One verified directory entry: `addr`, the gateway's raw Ed25519 public
/// key (`pubkeyHex`), the announce timestamp (epoch ms) and the Ed25519
/// signature over `pubkey|addr|ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct GatewayEntry {
    addr: String,
    #[serde(rename = "pubkeyHex")]
    pubkey_hex: String,
    #[serde(default)]
    ts: u64,
    #[serde(default)]
    sig: String,
}

impl GatewayEntry {
    /// Shape + Ed25519 signature over `pubkey|addr|ts`. Cache entries must
    /// pass this on read, so a tampered local cache file is discarded.
    fn is_verified(&self) -> bool {
        valid_gateway_addr(&self.addr)
            && is_lowercase_hex(&self.pubkey_hex, 64)
            && is_lowercase_hex(&self.sig, 128)
            && self.ts > 0
            && crate::freenet_identity::verify_gateway_announcement(
                &self.pubkey_hex,
                announce_payload(&self.pubkey_hex, Some(&self.addr), self.ts).as_bytes(),
                &self.sig,
            )
    }
}

/// `ts` is within [now - 24h, now + 5min].
fn gateway_ts_is_fresh(ts: u64, now_ms: u64) -> bool {
    if ts > now_ms {
        ts - now_ms <= GATEWAY_TS_MAX_FUTURE_MS
    } else {
        now_ms - ts <= GATEWAY_TS_MAX_AGE_MS
    }
}

/// Merge discovered gateways with the built-in kasou gateway entries.
///
/// Layout: the built-in kasou entries FIRST (resolved public address(es),
/// then the LAN address), then any verified directory entries. freenet's
/// `maintenance_gateway_bootstrap` connects to at most
/// `BASE_CONCURRENT_CONNECTIONS` (3) gateways per round from the front of
/// this list, so keeping both the public address and the LAN gateway at the
/// front guarantees a same-LAN device handshakes with kasou in the first
/// round instead of being pushed behind directory rows (kasou's own announce
/// is the only trusted directory key today). A discovered entry matching a
/// kasou address is dropped in favour of kasou, duplicates by address are
/// removed, invalid entries are skipped, and the result is capped at
/// [`GATEWAY_LIST_MAX`] (primary included). Entries are
/// `ip:port,pubkeyHex` (freenet's `--gateway` format).
///
/// Only entries whose public key is in [`TRUSTED_GATEWAY_PUBKEYS`] survive:
/// the directory rows are self-signed, so an untrusted key is an untrusted
/// gateway no matter how valid its signature or how fresh its timestamp.
fn merge_gateway_entries(primary: &[String], discovered: &[(String, String)]) -> Vec<String> {
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut valid: Vec<String> = Vec::new();

    // Built-in entries occupy the front of the list (trimmed to the cap).
    let mut merged: Vec<String> = Vec::new();
    for entry in primary {
        if merged.len() >= GATEWAY_LIST_MAX {
            break;
        }
        if let Some((addr, _)) = entry.split_once(',') {
            seen.insert(addr.trim().to_ascii_lowercase());
        }
        merged.push(entry.clone());
    }
    for (addr, pubkey) in discovered {
        if !valid_gateway_addr(addr)
            || !valid_gateway_pubkey_hex(pubkey)
            || !is_trusted_gateway_pubkey(pubkey)
        {
            continue;
        }
        let key = addr.trim().to_ascii_lowercase();
        if !seen.insert(key) {
            continue;
        }
        valid.push(format!("{},{}", addr.trim(), pubkey));
    }

    // Cap the TOTAL at [`GATEWAY_LIST_MAX`]: discovered entries take only what
    // primary leaves.
    let room = GATEWAY_LIST_MAX.saturating_sub(merged.len());
    valid.truncate(room);
    merged.extend(valid);
    merged
}

/// Unix epoch milliseconds now.
fn now_unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Format Unix epoch milliseconds as an RFC 3339 UTC timestamp with
/// millisecond precision (`2024-10-27T03:33:20.000Z`), which is the string
/// form PostgREST accepts for the `timestamptz` column `last_seen`.
fn format_rfc3339_ms(ms: u64) -> String {
    let secs = (ms / 1000) as i64;
    let millis = ms % 1000;
    let days = secs.div_euclid(86_400);
    let secs_of_day = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Days since 1970-01-01 to `(year, month, day)` (Howard Hinnant's
/// civil-from-days algorithm; no calendar crate needed).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m as u32, d as u32)
}

/// `(year, month, day)` to days since 1970-01-01 (inverse of
/// [`civil_from_days`]).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let mp = if month > 2 { month - 3 } else { month + 9 } as u64;
    let doy = (153 * mp + 2) / 5 + day as u64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

/// Parse an RFC 3339 timestamp (`2024-10-27T03:33:20.123Z` or the PostgREST
/// `timestamptz` form `2024-10-27T03:33:20.123+00:00`) into Unix epoch ms.
/// Returns `None` on any shape it does not recognise.
fn parse_rfc3339_ms(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    if bytes.len() < 20
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || (bytes[10] != b'T' && bytes[10] != b't' && bytes[10] != b' ')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let number = |start: usize, end: usize| -> Option<i64> {
        let slice = text.get(start..end)?;
        if !slice.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        slice.parse::<i64>().ok()
    };
    let year = number(0, 4)?;
    let month = number(5, 7)? as u32;
    let day = number(8, 10)? as u32;
    let hour = number(11, 13)?;
    let minute = number(14, 16)?;
    let second = number(17, 19)?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }
    let mut index = 19;
    let mut millis = 0i64;
    if bytes.get(index) == Some(&b'.') {
        index += 1;
        let start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        let fraction = &text[start..index];
        if fraction.is_empty() || fraction.len() > 9 {
            return None;
        }
        let mut ms_text: String = fraction.chars().take(3).collect();
        while ms_text.len() < 3 {
            ms_text.push('0');
        }
        millis = ms_text.parse::<i64>().ok()?;
    }
    let offset_secs: i64 = match bytes.get(index) {
        Some(&b'Z') | Some(&b'z') => {
            index += 1;
            0
        }
        Some(&b'+') | Some(&b'-') => {
            let sign = if bytes[index] == b'+' { 1 } else { -1 };
            index += 1;
            let offset_hour = number(index, index + 2)?;
            if bytes.get(index + 2) != Some(&b':') {
                return None;
            }
            let offset_minute = number(index + 3, index + 5)?;
            index += 5;
            sign * (offset_hour * 3600 + offset_minute * 60)
        }
        _ => return None,
    };
    if index != bytes.len() {
        return None;
    }
    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + hour * 3600 + minute * 60 + second - offset_secs;
    Some(secs * 1000 + millis)
}

fn supabase_rest_base_url() -> String {
    format!("{SUPABASE_URL}/rest/v1")
}

fn supabase_gateways_collection_url(rest_base: &str) -> String {
    format!("{rest_base}/{SUPABASE_GATEWAYS_COLLECTION}")
}

/// `GET {rest_base}/gateways?select=pubkey,addr,ts,sig,last_seen&order=last_seen.desc&limit=50`.
fn supabase_gateways_url(rest_base: &str) -> String {
    format!(
        "{}?select=pubkey,addr,ts,sig,last_seen&order=last_seen.desc&limit={SUPABASE_FETCH_LIMIT}",
        supabase_gateways_collection_url(rest_base)
    )
}

/// Supabase headers: anon `apikey` + `Authorization: Bearer <anon>` and an
/// explicit `Accept-Encoding: gzip` (reqwest's `gzip` feature decompresses).
fn supabase_headers() -> reqwest::header::HeaderMap {
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(
        "apikey",
        reqwest::header::HeaderValue::from_static(SUPABASE_ANON_KEY),
    );
    let bearer = format!("Bearer {SUPABASE_ANON_KEY}");
    headers.insert(
        reqwest::header::AUTHORIZATION,
        reqwest::header::HeaderValue::from_str(&bearer)
            .expect("anon key is a valid header value"),
    );
    headers.insert(
        reqwest::header::ACCEPT_ENCODING,
        reqwest::header::HeaderValue::from_static("gzip"),
    );
    headers
}

/// Row written by the heartbeat for one reachable gateway. `pubkey` is the
/// node's raw Ed25519 public key hex64, `ts` epoch ms, `sig` the signed
/// `pubkey|addr|ts` framing, `last_seen` the matching `timestamptz` string.
fn supabase_announce_row(
    node_id: &str,
    addr: Option<&str>,
    ts_ms: u64,
    sig: &str,
) -> serde_json::Value {
    serde_json::json!({
        "pubkey": node_id,
        "addr": addr,
        "ts": ts_ms,
        "sig": sig,
        "last_seen": format_rfc3339_ms(ts_ms),
    })
}

fn is_lowercase_hex(text: &str, len: usize) -> bool {
    text.len() == len && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Parse a PostgREST `GET /gateways` JSON array, keeping only entries that
/// pass the client-side trust boundary: lowercase hex shape, `ts` within the
/// 24h freshness window (5 min future skew), `last_seen` consistent with `ts`
/// (2s tolerance) and an Ed25519 signature verifying over `pubkey|addr|ts`.
/// Supabase accepts writes with a public anon key and does not verify
/// signatures server-side, so the client is the trust boundary: unsigned,
/// stale, forged or tampered rows are skipped. Only the first
/// [`DIRECTORY_FETCH_LIMIT`] survivors are adopted.
///
/// `trusted` is the gateway public-key allowlist ([`TRUSTED_GATEWAY_PUBKEYS`]
/// in production). Filtering happens BEFORE the [`DIRECTORY_FETCH_LIMIT`] cap
/// so untrusted rows can never crowd a trusted entry out of the four slots.
fn parse_supabase_gateway_list_with_allowlist(
    body: &str,
    now_ms: u64,
    trusted: &[&str],
) -> Vec<GatewayEntry> {
    let Ok(serde_json::Value::Array(entries)) = serde_json::from_str::<serde_json::Value>(body)
    else {
        return Vec::new();
    };
    entries
        .iter()
        .filter_map(|entry| {
            let pubkey = entry.get("pubkey")?.as_str()?;
            let addr = entry.get("addr")?.as_str()?;
            let ts = entry.get("ts")?.as_u64()?;
            let sig = entry.get("sig")?.as_str()?;
            let last_seen = entry.get("last_seen")?.as_str()?;
            if !valid_gateway_addr(addr)
                || !is_lowercase_hex(pubkey, 64)
                || !is_lowercase_hex(sig, 128)
                || !gateway_ts_is_fresh(ts, now_ms)
            {
                return None;
            }
            let last_seen_ms = parse_rfc3339_ms(last_seen)?;
            if (last_seen_ms - ts as i64).unsigned_abs() > GATEWAY_LAST_SEEN_TOLERANCE_MS {
                return None;
            }
            let payload = announce_payload(pubkey, Some(addr), ts);
            if !crate::freenet_identity::verify_gateway_announcement(
                pubkey,
                payload.as_bytes(),
                sig,
            ) {
                return None;
            }
            Some(GatewayEntry {
                addr: addr.to_string(),
                pubkey_hex: pubkey.to_string(),
                ts,
                sig: sig.to_string(),
            })
        })
        .filter(|entry: &GatewayEntry| is_in_allowlist(&entry.pubkey_hex, trusted))
        .take(DIRECTORY_FETCH_LIMIT)
        .collect()
}

/// [`parse_supabase_gateway_list_with_allowlist`] with the built-in trusted
/// gateway allowlist ([`TRUSTED_GATEWAY_PUBKEYS`]).
fn parse_supabase_gateway_list(body: &str, now_ms: u64) -> Vec<GatewayEntry> {
    parse_supabase_gateway_list_with_allowlist(body, now_ms, TRUSTED_GATEWAY_PUBKEYS)
}

/// Shared HTTP client for directory calls (one connection pool for the
/// process instead of a fresh client per heartbeat/attempt).
fn directory_client() -> Option<&'static reqwest::Client> {
    static CLIENT: OnceLock<Option<reqwest::Client>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .timeout(GATEWAY_DIRECTORY_TIMEOUT)
                .build()
                .ok()
        })
        .as_ref()
}

/// Read a response body with a hard byte cap. With reqwest's `gzip` feature
/// the response is already decompressed, so the cap applies to the decoded
/// bytes.
async fn read_bounded_body(
    mut response: reqwest::Response,
    max_bytes: usize,
) -> Result<String, String> {
    if let Some(len) = response.content_length() {
        if len as usize > max_bytes {
            return Err(format!("response too large ({len} bytes)"));
        }
    }
    let mut body: Vec<u8> = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
        if body.len() + chunk.len() > max_bytes {
            return Err("response too large".to_string());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8_lossy(&body).into_owned())
}

/// Fetch the primary Supabase directory (`L1`) once, bounded by
/// [`GATEWAY_DIRECTORY_TIMEOUT`] and [`GATEWAY_LIST_MAX_BYTES`]. Rows that
/// fail client-side signature verification are dropped by
/// [`parse_supabase_gateway_list`].
async fn fetch_supabase_gateways(rest_base: &str) -> Result<Vec<GatewayEntry>, String> {
    let client = directory_client().ok_or_else(|| "http client unavailable".to_string())?;
    let url = supabase_gateways_url(rest_base);
    let response = client
        .get(&url)
        .headers(supabase_headers())
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!("supabase returned {}", response.status()));
    }
    let body = read_bounded_body(response, GATEWAY_LIST_MAX_BYTES).await?;
    Ok(parse_supabase_gateway_list(&body, now_unix_ms()))
}

/// L0 local cache of the last successful directory fetch (24h TTL). Entries
/// carry `ts`/`sig` so every read re-verifies the Ed25519 signature.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct GatewayCache {
    /// Unix ms when the fetch that produced this list succeeded.
    fetched_at: u64,
    gateways: Vec<GatewayEntry>,
}

impl GatewayCache {
    fn new(fetched_at: u64, gateways: Vec<GatewayEntry>) -> Self {
        Self {
            fetched_at,
            gateways,
        }
    }

    fn entries(&self) -> Vec<(String, String)> {
        self.gateways
            .iter()
            .map(|gateway| (gateway.addr.clone(), gateway.pubkey_hex.clone()))
            .collect()
    }
}

/// Fresh means `0 <= now - fetched_at < TTL`. A clock that moved backwards
/// (`now < fetched_at`) is NOT fresh, so the stale cache cannot pin an old
/// list forever after a rollback.
fn gateway_cache_is_fresh(fetched_at: u64, now_ms: u64) -> bool {
    now_ms >= fetched_at && now_ms - fetched_at < GATEWAY_CACHE_TTL_MS
}

fn gateway_cache_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join(GATEWAY_CACHE_FILE))
}

/// Read the persisted cache. Corrupt/unreadable files and entries whose
/// `host:port` / pubkey shape OR Ed25519 signature (`ts`/`sig`) does not
/// verify are dropped (a tampered cache file is equivalent to "no cache", so
/// the next fetch runs).
fn read_gateway_cache(path: &Path) -> Option<GatewayCache> {
    let bytes = std::fs::read(path).ok()?;
    let mut cache: GatewayCache = serde_json::from_slice(&bytes).ok()?;
    cache.gateways.retain(|gateway| gateway.is_verified());
    if cache.gateways.is_empty() {
        return None;
    }
    Some(cache)
}

/// Write the cache atomically (temp file in the same directory, then rename)
/// so a crash mid-write cannot leave a truncated JSON file. Only entries that
/// pass signature verification are persisted; when none qualify no cache file
/// is written.
fn write_gateway_cache(path: &Path, cache: &GatewayCache) -> Result<(), String> {
    let mut persisted = cache.clone();
    persisted.gateways.retain(|gateway| gateway.is_verified());
    if persisted.gateways.is_empty() {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let bytes = serde_json::to_vec_pretty(&persisted).map_err(|error| error.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, bytes).map_err(|error| error.to_string())?;
    std::fs::rename(&tmp, path).map_err(|error| error.to_string())?;
    Ok(())
}

/// In-process copy of the L0 cache (avoids even the disk read while the same
/// process keeps a fresh result).
static MEMORY_GATEWAY_CACHE: std::sync::Mutex<Option<GatewayCache>> =
    std::sync::Mutex::new(None);

fn cached_memory_gateways() -> Option<GatewayCache> {
    MEMORY_GATEWAY_CACHE.lock().ok().and_then(|guard| guard.clone())
}

fn store_memory_gateways(cache: &GatewayCache) {
    if let Ok(mut guard) = MEMORY_GATEWAY_CACHE.lock() {
        *guard = Some(cache.clone());
    }
}

/// Outcome of the L0 → L1 → stale-cache resolution.
enum ResolvedGateways {
    Fetched {
        cache: GatewayCache,
        source: &'static str,
    },
    /// The persisted cache was still within its 24h TTL: no network call.
    FreshCache(GatewayCache),
    /// Supabase failed; the stale cache is the last resort before kasou.
    StaleCache(GatewayCache),
    /// Supabase failed and there is no cache: kasou only, and the failure is
    /// NOT cached so the next retry fetches again.
    Failed(String),
}

/// Resolution order: L0 fresh cache (no fetch) → L1 Supabase → stale cache →
/// failure (kasou only).
async fn resolve_gateways<FS, FutS>(
    now_ms: u64,
    cached: Option<GatewayCache>,
    fetch_supabase: FS,
) -> ResolvedGateways
where
    FS: FnOnce() -> FutS,
    FutS: std::future::Future<Output = Result<Vec<GatewayEntry>, String>>,
{
    if let Some(cache) = &cached {
        if gateway_cache_is_fresh(cache.fetched_at, now_ms) {
            return ResolvedGateways::FreshCache(cache.clone());
        }
    }
    let error = match fetch_supabase().await {
        Ok(list) if !list.is_empty() => {
            return ResolvedGateways::Fetched {
                cache: GatewayCache::new(now_ms, list),
                source: "supabase",
            };
        }
        Ok(_) => "supabase returned no gateways".to_string(),
        Err(error) => format!("supabase: {error}"),
    };
    if let Some(cache) = cached {
        return ResolvedGateways::StaleCache(cache);
    }
    ResolvedGateways::Failed(error)
}

/// Outcome of the synchronous L0 lookup that runs on the node start path.
enum StartupGatewayPlan {
    /// A fresh (< 24h) cache is available: use it now, no network this start.
    Fresh(GatewayCache),
    /// Cache is missing or expired: use `fallback` (stale cache, else empty)
    /// for this start and refresh in the background for the next connection.
    Refresh {
        fallback: Vec<(String, String)>,
    },
}

/// Pure L0 startup decision (memory fresh → disk fresh → stale fallback).
fn plan_startup_gateways(
    now_ms: u64,
    memory: Option<GatewayCache>,
    disk: Option<GatewayCache>,
) -> StartupGatewayPlan {
    if let Some(cache) = memory
        .as_ref()
        .filter(|cache| gateway_cache_is_fresh(cache.fetched_at, now_ms))
        .or_else(|| {
            disk.as_ref()
                .filter(|cache| gateway_cache_is_fresh(cache.fetched_at, now_ms))
        })
    {
        return StartupGatewayPlan::Fresh(cache.clone());
    }
    let fallback = disk
        .or(memory)
        .map(|cache| cache.entries())
        .unwrap_or_default();
    StartupGatewayPlan::Refresh { fallback }
}

/// Guards against stacking background refreshes when the node restarts quickly.
static GATEWAY_REFRESH_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

struct GatewayRefreshGuard;

impl Drop for GatewayRefreshGuard {
    fn drop(&mut self) {
        GATEWAY_REFRESH_IN_FLIGHT.store(false, Ordering::SeqCst);
    }
}

/// Non-blocking startup lookup for the entry-point directory (L0 only).
///
/// - Fresh cache (memory or disk, < 24h): return immediately, no network.
/// - Missing/expired cache: return the stale cache (if any) for this start
///   and spawn one background refresh (L1 Supabase 800ms → persist to disk).
///   The refreshed list is used from the next connection, so a slow or down
///   directory can never delay node startup.
/// `ENTEI_GATEWAY_DIRECTORY=off` disables the directory entirely: no fetch,
/// kasou only.
fn startup_discovered_gateways(app: &AppHandle) -> Vec<(String, String)> {
    if !gateway_directory_enabled() {
        return Vec::new();
    }
    let now_ms = now_unix_ms();
    let cache_path = gateway_cache_path(app);
    let memory = cached_memory_gateways();
    let disk = cache_path.as_deref().and_then(read_gateway_cache);

    match plan_startup_gateways(now_ms, memory, disk) {
        StartupGatewayPlan::Fresh(cache) => {
            store_memory_gateways(&cache);
            report(
                app,
                "gateway_directory_cache_hit",
                serde_json::json!({ "count": cache.gateways.len() }),
            );
            cache.entries()
        }
        StartupGatewayPlan::Refresh { fallback } => {
            spawn_gateway_directory_refresh(app.clone(), cache_path, now_ms);
            fallback
        }
    }
}

/// Background refresh: L1 Supabase → stale cache → failure.
/// Writes the result to the L0 disk/memory cache for the next connection.
fn spawn_gateway_directory_refresh(
    app: AppHandle,
    cache_path: Option<PathBuf>,
    now_ms: u64,
) {
    if GATEWAY_REFRESH_IN_FLIGHT.swap(true, Ordering::SeqCst) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let _guard = GatewayRefreshGuard;
        let disk_cache = cache_path.as_deref().and_then(read_gateway_cache);
        let rest_base = supabase_rest_base_url();
        let resolved = resolve_gateways(now_ms, disk_cache, || fetch_supabase_gateways(&rest_base)).await;
        match resolved {
            ResolvedGateways::Fetched { cache, source } => {
                if let Some(path) = &cache_path {
                    if let Err(error) = write_gateway_cache(path, &cache) {
                        report(
                            &app,
                            "gateway_directory_cache_write_failed",
                            serde_json::json!({ "error": error }),
                        );
                    }
                }
                store_memory_gateways(&cache);
                report(
                    &app,
                    "gateway_directory_fetched",
                    serde_json::json!({ "source": source, "count": cache.gateways.len() }),
                );
            }
            ResolvedGateways::FreshCache(cache) => {
                store_memory_gateways(&cache);
            }
            ResolvedGateways::StaleCache(cache) => {
                report(
                    &app,
                    "gateway_directory_failed",
                    serde_json::json!({ "fallback": "cache", "count": cache.gateways.len() }),
                );
            }
            ResolvedGateways::Failed(error) => {
                // Never cached: the next startup/retry fetches again.
                report(
                    &app,
                    "gateway_directory_failed",
                    serde_json::json!({ "error": error }),
                );
            }
        }
    });
}

/// The canonical string an announce signature covers:
/// `"<nodeId>|<addr or empty>|<ts>"` (`addr` is empty for liveness).
fn announce_payload(node_id: &str, addr: Option<&str>, ts_ms: u64) -> String {
    format!("{node_id}|{}|{ts_ms}", addr.unwrap_or(""))
}

/// A publicly dialable IPv4 address: not loopback, private (RFC 1918),
/// CGNAT (100.64.0.0/10), link-local, unspecified, broadcast or multicast.
fn is_public_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    let cgnat = octets[0] == 100 && (octets[1] & 0xc0) == 64;
    !(ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || cgnat
        || octets[0] == 0)
}

/// The `addr` this node announces as an entry point ("always declare while
/// online"): if the node learned its own externally observed IPv4 address
/// (the runtime's observed address, surfaced as `listening_address` in node
/// diagnostics), that exact `ip:port` — it already carries the NAT-mapped
/// port. `None` when it is not a public IPv4 (private, loopback, IPv6):
/// nothing is announced that tick.
fn announce_addr(listening: Option<SocketAddr>) -> Option<String> {
    let listening = listening?;
    let port = listening.port();
    match listening.ip() {
        std::net::IpAddr::V4(ip) if is_public_ipv4(ip) => Some(format!("{ip}:{port}")),
        _ => None,
    }
}

/// What the local node reports over its loopback client API.
struct NodeStatus {
    peers: usize,
    listening: Option<SocketAddr>,
    uptime_seconds: Option<u64>,
}

/// Ask the client API for node diagnostics (node_info + network_info):
/// connected peer count and the address the node currently advertises for
/// itself (observed external address once learned, else the listener
/// fallback with the real listen port). `None` when the node is not serving
/// or does not answer in time.
async fn query_node_status(url: &str) -> Option<NodeStatus> {
    use freenet_stdlib::client_api::{
        ClientRequest, HostResponse, NodeDiagnosticsConfig, NodeQuery, QueryResponse, WebApi,
    };

    let connect = tokio_tungstenite::connect_async(url);
    let Ok(Ok((stream, _))) = tokio::time::timeout(PEER_QUERY_TIMEOUT, connect).await else {
        return None;
    };
    let mut api = WebApi::start(stream);
    let config = NodeDiagnosticsConfig {
        include_node_info: true,
        include_network_info: true,
        include_subscriptions: false,
        contract_keys: Vec::new(),
        include_system_metrics: false,
        include_detailed_peer_info: false,
        include_subscriber_peer_ids: false,
    };
    if api
        .send(ClientRequest::NodeQueries(NodeQuery::NodeDiagnostics { config }))
        .await
        .is_err()
    {
        close_web_api(&mut api).await;
        return None;
    }
    let response = tokio::time::timeout(PEER_QUERY_TIMEOUT, api.recv()).await;
    // Always send the graceful `Disconnect` before dropping the socket.
    // Dropping `WebApi` alone closes the TCP connection without a WebSocket
    // close frame, which the node logs as "Connection reset without closing
    // handshake" on every probe (the 15 s / 30 s log storm).
    close_web_api(&mut api).await;
    match response {
        Ok(Ok(HostResponse::QueryResponse(QueryResponse::NodeDiagnostics(diag)))) => {
            let peers = diag
                .network_info
                .as_ref()
                .map(|info| info.active_connections)
                .unwrap_or(0);
            let listening = diag
                .node_info
                .as_ref()
                .and_then(|info| info.listening_address.as_deref())
                .and_then(|text| text.parse::<SocketAddr>().ok());
            let uptime_seconds = diag.node_info.as_ref().map(|info| info.uptime_seconds);
            Some(NodeStatus {
                peers,
                listening,
                uptime_seconds,
            })
        }
        _ => None,
    }
}

/// Send `ClientRequest::Disconnect` so the node closes the WebSocket with a
/// close frame (graceful) instead of logging a protocol reset.
async fn close_web_api(api: &mut freenet_stdlib::client_api::WebApi) {
    use freenet_stdlib::client_api::ClientRequest;
    let _ = tokio::time::timeout(
        PEER_QUERY_TIMEOUT,
        api.send(ClientRequest::Disconnect { cause: None }),
    )
    .await;
}

/// Last reported announce outcome (0 = none yet, 1 = ok, 2 = failed). The
/// trace journal records transitions only, not one line every 5 minutes.
static ANNOUNCE_STATE: AtomicU8 = AtomicU8::new(0);

/// Result of one heartbeat tick.
enum AnnounceTick {
    /// A `reachable: true` announce was sent and accepted.
    Announced,
    /// Nothing was sent: directory disabled, no identity, or the node is not
    /// online (not serving, or no connected peers).
    Skipped,
    /// The announce could not be made.
    Failed,
}

/// Sign one announce (`node_id|addr|ts` under the directory domain) and
/// return the signature hex; errors when the identity is locked or mismatched.
fn sign_announcement(node_id: &str, addr: Option<&str>, ts_ms: u64) -> Result<String, String> {
    let payload = announce_payload(node_id, addr, ts_ms);
    let Some((pubkey_hex, sig)) =
        crate::freenet_identity::sign_gateway_announcement(payload.as_bytes())
    else {
        return Err("identity locked".to_string());
    };
    if pubkey_hex != node_id {
        return Err("identity mismatch".to_string());
    }
    Ok(sig)
}

/// POST one signed announce to the Supabase directory: upsert into
/// `public.gateways` keyed by the `pubkey` primary key (`Prefer:
/// resolution=merge-duplicates,return=minimal`).
async fn post_supabase_announce(
    client: &reqwest::Client,
    rest_base: &str,
    node_id: &str,
    addr: &str,
) -> Result<(), String> {
    let ts_ms = now_unix_ms();
    let sig = sign_announcement(node_id, Some(addr), ts_ms)?;
    let body = supabase_announce_row(node_id, Some(addr), ts_ms, &sig);
    let response = client
        .post(supabase_gateways_collection_url(rest_base))
        .headers(supabase_headers())
        .header("Prefer", SUPABASE_ANNOUNCE_PREFER)
        .json(&body)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!("supabase returned {}", response.status()));
    }
    Ok(())
}

/// Send one heartbeat while the node is online.
///
/// "Always declare while online": every online app node announces itself as
/// a `reachable: true` entry point (docs/FREENET_SOCIAL_TIMELINE.md §11.8).
/// Offline (node not serving, or no connected peers yet) or without an
/// identity, nothing is sent. Failures are silent (a trace line on state
/// change, never UI).
async fn announce_once(app: &AppHandle) -> AnnounceTick {
    if !gateway_directory_enabled() {
        return AnnounceTick::Skipped;
    }
    let Some(node_id) = crate::freenet_identity::ed25519_pubkey_hex_from_disk(app) else {
        // No identity yet: nothing to announce, and creating one is the web
        // layer's job. The next tick picks it up.
        return AnnounceTick::Skipped;
    };
    let Some(client) = directory_client() else {
        return AnnounceTick::Failed;
    };
    // Identity locked (signing key not in memory): skip this tick silently,
    // like the unlocked-identity case above.
    if crate::freenet_identity::sign_gateway_announcement(b"").is_none() {
        return AnnounceTick::Skipped;
    }
    // Online = the node answers on its loopback API and has at least one peer
    // (joined the ring). Not serving yet / not joined: skip this tick.
    let Some(status) = query_node_status(&node_ws_native_url()).await else {
        return AnnounceTick::Skipped;
    };
    if status.peers == 0 {
        return AnnounceTick::Skipped;
    }

    let rest_base = supabase_rest_base_url();
    let result: Result<String, String> = async {
        let addr = announce_addr(status.listening)
            .ok_or_else(|| "no public IPv4 address to announce".to_string())?;
        post_supabase_announce(&client, &rest_base, &node_id, &addr).await?;
        Ok(addr)
    }
    .await;

    let state = if result.is_ok() { 1u8 } else { 2u8 };
    let previous = ANNOUNCE_STATE.swap(state, Ordering::SeqCst);
    if previous != state {
        match &result {
            Ok(addr) => report(
                app,
                "gateway_announce_ok",
                serde_json::json!({ "reachable": true, "addr": addr }),
            ),
            Err(error) => report(
                app,
                "gateway_announce_failed",
                serde_json::json!({ "error": error }),
            ),
        }
    }
    if result.is_ok() {
        AnnounceTick::Announced
    } else {
        AnnounceTick::Failed
    }
}

/// Start the heartbeat task: announce right away while online, then every
/// [`HEARTBEAT_SECS`]; while offline (node not up / no peers) re-check on
/// [`HEARTBEAT_OFFLINE_RETRY_SECS`] so the first announce lands soon after
/// the node joins. Lives for the whole app; failures never surface.
fn spawn_heartbeat(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            let delay_secs = match announce_once(&app).await {
                AnnounceTick::Skipped => HEARTBEAT_OFFLINE_RETRY_SECS,
                AnnounceTick::Announced | AnnounceTick::Failed => HEARTBEAT_SECS,
            };
            tokio::time::sleep(Duration::from_secs(delay_secs)).await;
        }
    });
}

/// Join gate generation and passphrase this build presents to its peers
/// (`crates/freenet-core` fork, `docs/FREENET_SOCIAL_TIMELINE.md` §11).
///
/// The generation is bumped per stable release together with the allow lists
/// (kasou's `join-gate` and every app node's own `join-gate`): the new
/// generation goes first there, the old one stays for the grace period and
/// is then dropped. A client whose generation was dropped is refused with
/// `JOIN_REFUSED`.
///
/// The key is the *client's* copy, which every Entei install carries (and
/// which is treated as leakable by design, §11.5: rotating the generation is
/// the remedy). The same value is also set as this node's own `join-gate`
/// allow list at start-up (see `network_config_args`), and freenet rewrites
/// that list into the node's `config.toml`; kasou's gateway config carries
/// its own copy. The value is committed here because every Entei build must
/// present and accept it; the allow lists are not a separate secret.
/// Generation 1 is set for the current test setup. The pair is kept in one
/// constant so the generation and its key cannot drift apart.
const JOIN_GATE: (u16, [u8; 32]) = (
    1,
    [
        0x80, 0xbf, 0x0a, 0xb4, 0x64, 0x6b, 0x00, 0xe7, 0x63, 0xfa, 0x19, 0xc3, 0xb7, 0x0a,
        0x9a, 0x92, 0xc3, 0x06, 0xe8, 0xfc, 0x34, 0xc2, 0xac, 0x44, 0x81, 0xa5, 0xda, 0x64,
        0xa6, 0xd2, 0x90, 0xe4,
    ],
);

/// The `join-gate-credential` value the node presents to its gateway:
/// `"v<generation>:<base64 of the 32-byte key>"` (the format the fork's
/// `join_gate` config parser reads).
fn join_gate_credential() -> String {
    use base64::Engine as _;
    format!(
        "v{}:{}",
        JOIN_GATE.0,
        base64::engine::general_purpose::STANDARD.encode(JOIN_GATE.1)
    )
}

/// How often the peer-count probe runs (seconds). The trace records the count
/// only when it changes, so an idle node writes nothing after the first one.
const PEER_POLL_SECS: u64 = 30;

/// Fast peer-count probe interval used right after node start. The node is
/// started once and asks the real question only a few seconds later, so a
/// 30 s first interval hid an already-connected peer behind the poll and made
/// `node_peers: 1` look 28 s late. First [`PEER_POLL_FAST_WINDOW_SECS`] poll
/// every 2 s, then fall back to [`PEER_POLL_SECS`] for power saving.
const PEER_POLL_FAST_SECS: u64 = 2;
const PEER_POLL_FAST_WINDOW_SECS: u64 = 30;

/// Interval until the next peer-count probe, given how long the node has been
/// running since `peer_telemetry` started. Pure so the fast-startup window is
/// unit-testable without sleeping.
fn peer_poll_interval(elapsed_since_start: Duration) -> Duration {
    if elapsed_since_start < Duration::from_secs(PEER_POLL_FAST_WINDOW_SECS) {
        Duration::from_secs(PEER_POLL_FAST_SECS)
    } else {
        Duration::from_secs(PEER_POLL_SECS)
    }
}

/// Upper bound on one peer-count round trip (connect + query + answer).
const PEER_QUERY_TIMEOUT: Duration = Duration::from_secs(5);

/// The store directories whose path is mode-split inside the node's data dir.
///
/// `ConfigPaths::{contracts,delegates,secrets,db}_dir` append `/local` in
/// Local mode and use the store root itself in Network mode. Everything the
/// app hosted in Local mode therefore sits under `<store>/local` and must be
/// moved up before a Network-mode node opens the same data dir.
const MODE_SPLIT_STORES: [&str; 4] = ["contracts", "delegates", "secrets", "db"];

/// Retired timeline contract instances KEPT (read-only) in the local node
/// store as migration sources. The timeline is a grow-set (state can only be
/// unioned), so a rotation replaces the instance — but the old instance is NOT
/// deleted at startup: the web layer can only read a retired contract after
/// the node is up, so a boot-time purge would make migration impossible. Only
/// an explicit `freenet_retired_contract_purge` request after a successful
/// migration removes one (applied on the next node start, when the store is
/// free). Every retired key stays here: the v0/pre-signature ids (`E9wbp…`,
/// `2CPEv…`), v1 (`97mr…`, debug probe post), v2 (`CLjr…`, pre-reply /
/// pre-like wire format), the pre-`comments_enabled` v3 generation
/// (`DYJf…` / `GT7n…` / `2cwE…`), the intermediate `CW7m…` / `2FxS…` /
/// `Eype…` build and the `AA18…` / `7f5j…` / `5kK1…` build all stay here as
/// read-only migration sources, together with the earlier `35ZF…` / `HLpt…`
/// builds and `E6Zh…` (v3), plus EVERY newer EB2 / v4 generation rotation
/// through the pre-immutable-id v4 builds (`AhPk…` etc.).
///
/// SINGLE SOURCE OF TRUTH: this list is exposed to the web layer by
/// `freenet_retired_timeline_contract_ids` — the web migration reads EVERY id
/// here (no hardcoded copy), so a future rotation only appends its new
/// retired id to this list and the migration carries its records forward
/// automatically. Entries are NEVER removed: a fresh install / new device
/// must still be able to migrate from any older generation.
///
/// The single pinned timeline contract of the pre-chunk generation
/// (`GhEZ…`, default shard) is retired too: `docs/FREENET_DAILY_TIMELINE.md`
/// §5 migrates its posts into the per-day chunk contracts by `created_at`
/// (UTC date). The chunk contracts now take a `YYYY-MM-DD HH:MM:SS.MS`
/// parameter, so they cannot share the old id; the day→chunk index is the
/// per-day Board contract.
const RETIRED_TIMELINE_CONTRACT_IDS: &[&str] = &[
    // v4 initial EB2 generation (code hash `ec46d971…`): old
    // `2026-12-26 00:00:00.000` / `...001` / `2026-12-27 00:00:00.000`.
    "9CuQuBYan5reLycoUwtyGPH8qV4yGMrMvJocn125GWae",
    "6BcKxCLSPnLiQ7ouGiWe8ZvSokJN2Cwd3hTiZjz3pinu",
    "4mtZALbmindBfpEF4vpNZdbrM3bmBuQrfL9kQLEpnZY8",
    // v4 before immutable logical ids / strict label validation (code hash
    // `0bf8c045…`): old `2026-12-26 00:00:00.000` / `...001` / `...000`.
    "AhPkw5wQaYcmpdS7TDv6YN68VcdmfFf2ZfPZkeXDw8Z7",
    "64FaFRXQAL1kxPFhZdTpLNAL26bEKTxgzCUey9BJ88dV",
    "3Hx5zi9gUpmDYEqLcHEac7oT8NEqVaEJP69Pic7S8XY9",
    // Chunk contract generation before the `purge` record kind (code hash
    // `bbca6ea2…`): the old `"2026-12-26 00:00:00.000"` / `"...001"` /
    // `"2026-12-27 00:00:00.000"` instances. Read-only migration sources.
    "E28QDNsZJdkT6q86YCHMHrqngJDHHdbMd11bYhaSTJa8",
    "Hjo17JwTuHsuidqK9ump3yWNMSSLPxwoFMi9jnxnj2hm",
    "HgRqCAkAV3iXC1QJyq9PuJ16dDWCTtzzwNjd5ppFe8jy",
    // Earlier retired pinned builds (pre-chunk generations) that must stay
    // migration sources too.
    "35ZFQWLV5xKncXm8SZwg4Y88n1zdtTfHCSjCFaUoUYeC",
    "HLptwVeoccCEcVEsQRpv6yuZkPzLRH7rvnBK36xwBvT1",
    "E6ZhdbNVqbiRHgV77hxgo8jS49WNNB7SCQ147P9mXyoJ",
    // EB2-block generation before the delete-semantics / shared-budget review
    // fixes (code hash `97305d16…`): the old
    // `"2026-12-26 00:00:00.000"` / `"...001"` / `"2026-12-27 00:00:00.000"`.
    "88xruWehbXSEKAPik5zBNk8dmyrvP9DNyyPD5GQ3uR1Q",
    "Gn4oaGnZFPCb12neRJHXqGmgDAKp16BjeBLZ4D94urd",
    "FJCCaZ1jkYXGuJPh3t1wcRhX7fbwS8gminHqiqwunp6X",
    // EB1-compressed chunk contract generation (before EB2 blocks; code hash
    // `7b7d8bab…`): the old `"2026-12-26 00:00:00.000"` / `"...001"` /
    // `"2026-12-27 00:00:00.000"` instances.
    "CUUoN4cYQSFrSUdsLEHFfvEqD91BWT3ogY76Y3FwAmrx",
    "2vKH9kmjTow6ae8KvRyQmzkRnfX17fSZuVF8y3nfjM3R",
    "4GaWG4fhN5ppvx6reyF4Gobd4Kzwm3iPCtxWkBkiDavb",
    // First EB1-compressed chunk generation (code hash `4279d244…`; the
    // last example uses the old `T`-separated label).
    "22zeSHBjX8ssMApfuhKyuKcwnmHHa2W7XTWLMfc2roK7",
    "FLtoUhZVy82BGUpdMPXhaLvcnXhrk39FiEyZqwvZ1q2q",
    "AtscK9Wi9ELMpnYGobsjuqqrTjWRP9EiGwByYRCsBC5C",
    // Chunk-label generation before EB1 compression (code hash `a2ef5595…`).
    "DdzgryQCyjpT4pyZFEVQEvrNWQfCvhE1CeP2GPcZJKdm",
    "6xTZ957icjpLXJXcMYR3jJRpFVfw35MwNKQ9piGzJSDo",
    "54pmHYAe2ssBWtAX5SapMQm7wjuS23MZQ5Uui3eTEfn5",
    // Pre-chunk date `"YYYYMMDD"` generation (code hash `939ba870…`).
    "Fx8CB3oE9fudSKwgVrGpb6wEekBf34a8XQu2nFKnQ78G",
    "Hgju6KYARDrxbgGMFweTguBFuWogS841sQd1wHmRXMxr",
    "B6JpU7DcTvhvEcVrZ4K4nJZUM9ADoV7yxfMaQM1m5YpE",
    // Pre-chunk pinned timeline / shards and older generations.
    "GhEZUH46iFuRVC1qMXrUr9MWaJX33bucazcq9coqoU8j",
    "E9wbp7DrGjqxeGpz1VkkWxbe6C6etdTUqAxiCYeQ9mHu",
    "2CPEvAEPAWFLcwFEyFynbLZB741qSPnUUugjghXbQLby",
    "97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C",
    "CLjrNoEsQjCZTwnxDVk8iArfBhCCxxP4yXW9ydUEQbPi",
    // v3 without `comments_enabled`: default shard, shard "0", shard "1".
    "DYJfGQ7sronPMfHedpuiZxMqUAZ7cMU8pXL3oRSiDNPk",
    "GT7nQ346HtYWmco6G6wGXbHt6d6t4jhBtusn8LnicqJG",
    "2cwE99ySSsdKpGc3WYVFwe3LtVBRH3CDZ4rmMCEnrrmZ",
    // Intermediate `comments_enabled` generation: default, shard "0", shard "1".
    "CW7mD8X23a9LiVLJXBrS2eT7Qd65ASE9HWxTJYgnQkVo",
    "2FxSfNkzEdbLsHhWBzPwM71hoxNBmvW9Wb64N85FarUH",
    "Eype2zDXb1EaTs1fcNjeqV9aisaC6qRnVJJrSswE8d3U",
    // `AA18…` generation (post-digest/size hardening): default, shard "0", "1".
    "AA18pHL1JrKqnX33t1ttrv8ZKUHgW3CdmJE5iaBjxiN6",
    "7f5jZExqDLhX3NLRfKrMxaUaqMLWbyehWFKV86qBShYM",
    "5kK13c5U2Lhp2nqAsREe5zJuENQdkVmzwjuaTWcw3yUX",
];

/// Retired timeline CHUNK contract code hashes (hex, 32 bytes each), the
/// structural counterpart to [`RETIRED_TIMELINE_CONTRACT_IDS`]. The fixed
/// instance list can only name the days that existed at rotation time; this
/// list lets `freenet_timeline_retired_ids_for_labels` derive the retired
/// instance ids for ANY past-day chunk label (`base58(BLAKE3(code_hash ‖
/// parameters))`) so a new day or branch label can never be missed by a
/// hand-maintained instance list. Current code hash is deliberately absent.
const RETIRED_TIMELINE_CODE_HASHES: &[&str] = &[
    // v4 initial EB2 generation.
    "ec46d97107b7f325ece96eedd07a9001cfe0f966bf358c5035ae182350fe2cad",
    // v4 before immutable logical ids / strict label validation.
    "0bf8c045377480667ae0772afce3f16ed2f03639275a0b81b62d2b2ea0938e2d",
    // Before the `purge` record kind.
    "bbca6ea2dd895ce440baec12e089370f2297b3c9cef19d24a12c0492d42df3ba",
    // Before delete semantics / shared-budget fixes.
    "97305d168639acaf89c6c61c5355dfdc9bf2e83374a073b6d685eb32162d98b8",
    // Before EB1 blocks.
    "7b7d8bab09c1c84628830479212a35400ecde7d7e847922482815eda5df6e8f7",
    // EB1 timeline chunk generation from 12/27 17:22 (base58
    // `GViZJJi5zEvGX4dnK6YoBKLnqAHTHc6RVpboUeqo9BP6`).
    "e63a8e17c6b0656f4586b52136c2f9e43dd228ce93ff3f7de3eab90c112e0149",
    // First EB1-compressed generation.
    "4279d244c4b17599e9b79e1d22be2b3439b0e5ea0e1008e23d0e17e270352032",
    // Chunk-label generation before EB1 compression.
    "a2ef55950eeaded865018cdb6b3762828650fb348f7127053bc8920d4e30a23f",
    // Pre-chunk `"YYYYMMDD"` generation.
    "939ba87054a17476f97f1ef669ca5e285b3d016b641875da538d35289a04478c",
];

/// Retired profile contract code hashes (hex, 32 bytes each). Used by
/// `freenet_profile_retired_instance_ids` to derive every old profile
/// instance id for an author (`base58(BLAKE3(code_hash ‖ identity_id))`) so
/// Wave 2 profile auto-migration does not depend on handcopied instance ids.
/// The current code hash is deliberately absent.
const RETIRED_PROFILE_CODE_HASHES: &[&str] = &[
    // Wave 1C直前 (history + presence integrated; base58
    // `8WYBAF7sqnj3UxoL6uhd1UBPVVWH12WLcFJKAVUUGqLU`).
    "6f92e6dd5bfdc8e4b440218f116b04309ce4db9553840306fbe3412b1f3ca591",
    // Earlier decompressed cap 512 MiB generation (base58
    // `BP9LjQ1HFc8Xms9HjabPP4SUGpphJVoaySgSNkhAi4jw`).
    "9a4113cce58426552452bf7e6b9e76a48fb7733b23a3bd778665c443328e845e",
];

/// Decode a 64-char **lowercase** hex code hash (`0-9a-f`) into its 32 bytes.
/// Uppercase hex and any other character are refused fail-closed.
fn decode_code_hash_hex(text: &str) -> Option<[u8; 32]> {
    if text.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    let bytes = text.as_bytes();
    for i in 0..32 {
        let hi = match bytes[i * 2] {
            b'0'..=b'9' => bytes[i * 2] - b'0',
            b'a'..=b'f' => bytes[i * 2] - b'a' + 10,
            _ => return None,
        };
        let lo = match bytes[i * 2 + 1] {
            b'0'..=b'9' => bytes[i * 2 + 1] - b'0',
            b'a'..=b'f' => bytes[i * 2 + 1] - b'a' + 10,
            _ => return None,
        };
        out[i] = (hi << 4) | lo;
    }
    Some(out)
}

/// `base58(BLAKE3(code_hash ‖ parameters))` — the Freenet contract instance
/// id derivation, used for retired code hashes whose WASM is no longer bundled.
fn derive_instance_id_from_code_hash(code_hash: &[u8; 32], parameters: &[u8]) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(code_hash);
    hasher.update(parameters);
    entei_freenet_contract::base58_encode(hasher.finalize().as_bytes())
}

/// Retired instance ids / code ids of the OTHER Freenet contracts from the
/// 2026-12 decompressed-cap rotation (512 MiB -> 128 MiB, directory -> 256 KiB)
/// plus the later Board / Profile / Directory rotations. Kept as an explicit,
/// documented record (each crate's `wasm/README.md` and
/// `docs/FREENET_SOCIAL_TIMELINE.md` list the same values). Pinned by
/// `retired_non_timeline_contract_ids_are_recorded` (documentation record).
#[allow(dead_code)]
const RETIRED_NON_TIMELINE_CONTRACT_IDS: &[&str] = &[
    // board: old code hash 4469b7… / base58 5c4Dnk… / example day instance,
    // then the pre-CRDT generation bc41b5… / base58 Dfsm74… / D2GM7g….
    "T2AYVvJVj136wHGhcpyaDVJtewnKEHEUZgsNpyHVLkT",
    "5c4Dnk8zhY39jUTB2D4vWc5HwrEFS2hMMxNPs7eLiESs",
    "D2GM7g32H7iNpv35pt8mEGusaUozJ9AW4nqSPSWJGCzy",
    "Dfsm74qyW5cp2Bx5fvsF842nGshBML89hnSEr27izZMY",
    // directory: old base58 hash AhXM1Y… / old root instance, then v1
    // (schema_version 1) code hash HfufJGR… / root instance 2HfCAjJ….
    "4TNBWeZ6uujxjfUbXGPM7KpMkBneZvQHG9hNv3hWDx1G",
    "AhXM1YEahWhsD5QciwW1zKFGs3BiCpap1H45wNZ9v5Bu",
    "2HfCAjJJEQmSoF8wuG5qzdBkfcrxWHC4HncC9y8xJzS2",
    "HfufJGR81xT26nHqbxuXywt3tCpCZ6GXLS9DkBvSMhyG",
    // profile: old base58 hash BP9LjQ… / old test-author + 0x00..1f instances,
    // then Wave 1C直前 8WYBAF7… / 29W7r7a… / DpDv8W….
    "Cz5t5Pt4BnAaCtBRSoEMc35NJ2xYxtmZi6aZ6Xb2kTTC",
    "GU5MujsfWHc7DWJMTsfKAta5qKYQ2JRqzAQSkjKJKgwK",
    "BP9LjQ1HFc8Xms9HjabPP4SUGpphJVoaySgSNkhAi4jw",
    "29W7r7aRM3yc5UvSNDQkSUZaJ8H6FMVdWDkAacPyMLfK",
    "DpDv8WSNrLWD4kKRmZKnmPt5ZThtEmMQ53sGbZhP5bud",
    "8WYBAF7sqnj3UxoL6uhd1UBPVVWH12WLcFJKAVUUGqLU",
    // person: old base58 hash AUYZpp… / old 0x00..1f + 0x33*32 instances.
    "45vLbwtC3MrVg1576iS26JQquxQNgWkRtCeTn2wUqTpm",
    "8hJS6cPgCnSWgHmsj9m3i2To8UgypkRtm1Aknb5yhuuZ",
    "AUYZpp7SSoE1UBg3mU54BTs4u7ffHh8mmXc2hFDBcZov",
    // handle: old "yosiakefas" instance.
    "DYzwu5xFW7oRAfFJJmzRB3ZWhYcZyn6CpELnsmtuN9jJ",
    // identity backup: old "80351110224678912" instance.
    "CzD9pUQS2kKxsSuC3B87AwSwXKMmKfuBQf968ETyvTnP",
];

/// The timeline chunk contract's initial state: empty bytes / `null` both mean
/// "this chunk has never been published to yet". The v4 EB2 contract accepts
/// empty bytes and trimmed `null` as the initial empty state and rejects the
/// legacy plain JSON initial state (rebuilds are new contract instances), so
/// this MUST be `null`/empty rather than a JSON object.
const TIMELINE_INITIAL_STATE: &[u8] = b"null";

/// The bundled timeline (chunk) contract WASM. `build.rs` copies it to
/// `OUT_DIR` and sets the cfg when the artifact is committed; without it the
/// app still runs (the timeline falls back to local-only) and the reason
/// reaches the trace journal.
#[cfg(entei_freenet_contract_wasm)]
const TIMELINE_CONTRACT_WASM: &[u8] =
    include_bytes!(concat!(env!("OUT_DIR"), "/entei_freenet_contract.wasm"));

/// The bundled profile contract WASM (docs §10.5). Unlike the timeline, this
/// contract has ONE INSTANCE PER IDENTITY: `parameters` is the owner's 32-byte
/// identity id, so the instance id is derived per user rather than pinned.
#[cfg(entei_profile_contract_wasm)]
const PROFILE_CONTRACT_WASM: &[u8] =
    include_bytes!(concat!(env!("OUT_DIR"), "/entei_profile_contract.wasm"));

/// Initial state of a profile instance: `null` = "this identity has not
/// published a profile yet", which the contract reads as an empty state (and
/// therefore accepts as valid).
const PROFILE_INITIAL_STATE: &[u8] = b"null";

/// The bundled timeline Board contract WASM (`docs/FREENET_DAILY_TIMELINE.md`
/// §1). ONE INSTANCE PER UTC DAY: `parameters` is `"YYYY-MM-DD"` (10 ASCII
/// bytes), so the instance id is per day rather than pinned. The Board holds
/// the ordered list of chunk labels for that day.
#[cfg(entei_timeline_board_contract_wasm)]
const TIMELINE_BOARD_CONTRACT_WASM: &[u8] =
    include_bytes!(concat!(env!("OUT_DIR"), "/entei_timeline_board_contract.wasm"));

/// Initial state of a Board instance: `null` = "no chunk has been indexed for
/// this day yet", which the contract reads as an empty board.
const TIMELINE_BOARD_INITIAL_STATE: &[u8] = b"null";

/// The bundled handle contract WASM (docs §10.13). One instance PER HANDLE:
/// `parameters` is the canonical handle slug (`yosiakefas`), so the instance id
/// is `base58(BLAKE3(code_hash ‖ parameters))` and the parameters are the
/// uniqueness key. The web layer claims/releases through the node's WebSocket
/// API; this binary only derives the instance id and supplies the code.
#[cfg(entei_handle_contract_wasm)]
const HANDLE_CONTRACT_WASM: &[u8] =
    include_bytes!(concat!(env!("OUT_DIR"), "/entei_handle_contract.wasm"));

/// Initial state of a handle instance: `null` = "nobody has claimed this
/// handle yet", which the contract reads as an empty state.
///
/// The PUT itself is sent by the web layer (`freenet-handle.ts`), so this
/// constant is only read by the tests that pin the same value.
#[cfg(test)]
const HANDLE_INITIAL_STATE: &[u8] = b"null";

/// The bundled identity backup contract WASM. One instance PER DISCORD USER ID:
/// `parameters` is the normalized Discord user id (ASCII digits), so the
/// instance id is `base58(BLAKE3(code_hash ‖ parameters))` and the parameters
/// are the lookup key. The web layer publishes/fetches through the node's
/// WebSocket API; this binary only derives the instance id and supplies the code.
#[cfg(entei_identity_backup_contract_wasm)]
const IDENTITY_BACKUP_CONTRACT_WASM: &[u8] =
    include_bytes!(concat!(env!("OUT_DIR"), "/entei_identity_backup_contract.wasm"));

/// Initial state of an identity backup instance: `null` = "no backup has been
/// published yet", which the contract reads as an empty state.
#[cfg(test)]
const IDENTITY_BACKUP_INITIAL_STATE: &[u8] = b"null";

/// The bundled person bundle contract WASM (docs §10.16). ONE INSTANCE PER
/// IDENTITY: `parameters` is the owner's 32-byte identity id, so the instance
/// id is `base58(BLAKE3(code_hash ‖ parameters))` — the same per-identity shape
/// as the profile, not a pinned key.
#[cfg(entei_person_contract_wasm)]
const PERSON_CONTRACT_WASM: &[u8] =
    include_bytes!(concat!(env!("OUT_DIR"), "/entei_person_contract.wasm"));

/// Initial state of a person box instance: `null` = "this identity has not
/// published a person box yet", which the contract reads as an empty state.
const PERSON_INITIAL_STATE: &[u8] = b"null";

/// The bundled directory contract WASM.
#[cfg(entei_directory_contract_wasm)]
const DIRECTORY_CONTRACT_WASM: &[u8] =
    include_bytes!(concat!(env!("OUT_DIR"), "/entei_directory_contract.wasm"));

/// Initial state of the directory instance: `null` = "never published yet",
/// which the contract reads as a valid (empty) state.
const DIRECTORY_INITIAL_STATE: &[u8] = b"null";

/// The directory (案内板) contract instance this app hosts. ONE fixed instance
/// with EMPTY parameters (`crates/entei-freenet-directory-contract/wasm/README.md`).
/// v2 root instance (`code hash F1zMCSKa…`, schema_version 2).
const DIRECTORY_CONTRACT_ID: &str = "AZrTqkUeo3Kk1JqWB4fPDRtCpSYCKNA521a6B4m85UEJ";

/// The identity id length: `parameters` of a profile instance.
const IDENTITY_ID_LEN: usize = 32;

/// Directory (under `app_data_dir`) that holds the node's contracts, delegates,
/// secrets, database and wasmtime compile cache.
const NODE_DIR_NAME: &str = "freenet-node";

/// KV key holding the Freenet share size (percent of free storage).
///
/// The web Settings page writes localStorage key `entei.freenet.share-pct.v1`
/// and the hybrid settings store mirrors it to SQLite as `settings:<key>` —
/// this constant is the exact key the node reads at startup.
const SHARE_PCT_KV_KEY: &str = "settings:entei.freenet.share-pct.v1";

/// Default share of free storage, in percent (matches
/// `FREENET_SHARE_PCT_DEFAULT` in `freenet-share-prefs.ts`).
const SHARE_PCT_DEFAULT: f64 = 0.25;

/// Lowest allowed share; values below clamp up so Freenet is never locked out
/// of storage entirely.
const SHARE_PCT_MIN: f64 = 0.1;

/// Highest allowed share, in percent.
const SHARE_PCT_MAX: f64 = 100.0;

/// First retry delay; doubles per consecutive failure (1, 2, 4, 8, …).
const BASE_BACKOFF_SECS: u64 = 1;

/// Ceiling for the exponential retry delay. A permanently broken node settles
/// at one attempt every 30 minutes rather than spinning.
const MAX_BACKOFF_SECS: u64 = 1800;

/// Re-probe interval while another process owns the port.
///
/// Deliberately short: a port that frees up is a node the timeline can use, so
/// noticing within a minute is worth one failed bind attempt per minute on
/// another process's port. The exponential ceiling above is NOT used here — a
/// busy port is not this node's failure and must not inflate its ladder.
const PORT_BUSY_REPROBE_SECS: u64 = 60;

/// A node that ran at least this long counts as a healthy start, so its next
/// failure starts the backoff over at 1s instead of continuing the old ladder.
/// Without this, a node that ran for hours and then hit a transient fault would
/// wait the full 30 minutes the previous (long-forgotten) failure ladder had
/// reached.
const HEALTHY_RUN: Duration = Duration::from_secs(60);

/// Guards against a second node for the same process (setup runs once, but the
/// guard makes that a property of this module rather than of the caller).
static STARTED: AtomicBool = AtomicBool::new(false);

/// Local client-API token for this process: 32 random bytes from the OS RNG as
/// 64 lowercase hex chars, generated once and kept in memory only. The node
/// refuses any client-API WebSocket that does not present it as `nodeToken`, so
/// other local processes cannot drive the node's write/subscribe API. Never
/// logged, traced, or written to disk.
static NODE_AUTH_TOKEN: OnceLock<Option<String>> = OnceLock::new();

fn node_auth_token() -> Option<&'static str> {
    NODE_AUTH_TOKEN
        .get_or_init(|| {
            let mut bytes = [0u8; 32];
            getrandom::fill(&mut bytes).ok()?;
            let mut token = String::with_capacity(64);
            for byte in bytes {
                use std::fmt::Write as _;
                let _ = write!(token, "{byte:02x}");
            }
            Some(token)
        })
        .as_deref()
}

/// The three paths the node needs, all under one app-owned root.
struct NodeDirs {
    config: PathBuf,
    data: PathBuf,
    log: PathBuf,
}

impl NodeDirs {
    fn under(root: &Path) -> Self {
        Self {
            config: root.join("config"),
            data: root.join("data"),
            log: root.join("logs"),
        }
    }
}

/// Move every entry of `from` into `to`, leaving existing destinations alone.
///
/// Returns how many entries were moved. Entries already present in `to` are
/// left untouched in `from` (a network-mode store that already has data wins),
/// and `from` is only removed when it ended up empty, so this can never delete
/// a contract. Running it again moves nothing.
fn move_dir_contents(from: &Path, to: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(from) else {
        return 0;
    };
    if std::fs::create_dir_all(to).is_err() {
        return 0;
    }
    let mut moved = 0;
    for entry in entries.flatten() {
        let target = to.join(entry.file_name());
        if target.exists() {
            continue;
        }
        if std::fs::rename(entry.path(), &target).is_ok() {
            moved += 1;
        }
    }
    // `remove_dir` only succeeds on an empty directory, so any entry that was
    // skipped above keeps the directory (and its data) alive.
    let _ = std::fs::remove_dir(from);
    moved
}

/// Move the Local-mode store subdirectories into the Network-mode layout.
///
/// Local mode keeps contracts/delegates/secrets/db under `<store>/local` while
/// network mode uses `<store>` itself (see [`MODE_SPLIT_STORES`]). Without this
/// a network node would open empty stores and the timeline/profile/handle/
/// identity-backup contracts this device already holds would disappear.
///
/// The config directory is deliberately not moved: everything the app passes to
/// the node is set explicitly on each start (WS address, budgets, paths), and a
/// stale `config/local/config.toml` cannot affect a network start.
///
/// Returns the number of entries moved.
fn migrate_local_stores(dirs: &NodeDirs) -> usize {
    MODE_SPLIT_STORES
        .iter()
        .map(|store| {
            let root = dirs.data.join(store);
            move_dir_contents(&root.join("local"), &root)
        })
        .sum()
}

/// Build the `ConfigArgs` for a Network-mode node.
///
/// Kept free of `AppHandle` and of async so the shape is unit-testable. The
/// caller still runs `args.build()` inside the node's runtime.
fn network_config_args(
    dirs: &NodeDirs,
    share_pct: f64,
    hosting_budget: u64,
    gateways: &[String],
) -> freenet::config::ConfigArgs {
    use freenet::config::ConfigArgs;
    use freenet::local_node::OperationMode;

    // Isolated to GoRakuDo's own ring: `skip_load_from_network = true` stops
    // the node fetching the public gateway index (and its compiled-in public
    // fallbacks), and an explicit `gateway` entry ignores any on-disk
    // gateways.toml cache (freenet's #3980 strict additive `--gateway` rule).
    // The bus therefore carries only our own gateway (kasou) and the devices
    // paired to it — no third-party contracts.
    let mut args = ConfigArgs::default();
    args.mode = Some(OperationMode::Network);
    args.network_api.skip_load_from_network = true;
    args.network_api.is_gateway = false;
    // Directory entries first, kasou last (from `merge_gateway_entries`);
    // an empty list means discovery never ran (e.g. in tests) and falls back to
    // the built-in LAN kasou entry (no DNS lookup on this test-only path).
    args.network_api.gateway = Some(if gateways.is_empty() {
        gateway_entries_from(&[])
    } else {
        gateways.to_vec()
    });
    // The join gate passphrase: every Entei node (kasou's gateway and the
    // app nodes alike) only lets in connections that prove possession of an
    // allowed generation, and presents its own credential to whatever peer it
    // connects to (docs/FREENET_SOCIAL_TIMELINE.md §11). Passed on every
    // start. `join-gate-credential` is `serde(skip)` in the fork and is never
    // persisted; `join-gate` (the allow list) is NOT skipped, so freenet's
    // config persistence rewrites it into this node's `config.toml` (the file
    // is treated as user-private; 0600 on Unix).
    let gate_credential = join_gate_credential();
    args.network_api.join_gate = Some(vec![gate_credential.clone()]);
    args.network_api.join_gate_credential = Some(gate_credential);
    // Loopback only, and no companion `::1` listener: the pre-bound listener
    // makes freenet skip the companion bind, which is what we want — the web
    // layer dials the literal `127.0.0.1` and a busy `::1:7509` must not be able
    // to fail the whole node.
    args.ws_api.address = Some(std::net::IpAddr::V4(Ipv4Addr::LOCALHOST));
    args.ws_api.ws_api_port = Some(NODE_PORT);
    args.config_paths.config_dir = Some(dirs.config.clone());
    args.config_paths.data_dir = Some(dirs.data.clone());
    args.config_paths.log_dir = Some(dirs.log.clone());
    // Freenet share size (% of free storage): the Settings page saves it in the
    // KV store; turn it into the node's disk-budget knobs. `max_hosting_disk`
    // caps contract state + WASM code + compile cache together, and
    // `hosting_disk_pct` is the node's own fraction of reachable disk — passing
    // both makes the budget exactly `share_pct` % of the free space measured
    // here. They are passed explicitly on every start so a stale value persisted
    // in config.toml from an earlier run cannot pin an old budget.
    if hosting_budget > 0 {
        args.hosting_disk_pct = Some(clamp_share_pct(share_pct) / 100.0);
        args.max_hosting_disk = Some(hosting_budget);
    }
    args
}

/// Clamp a raw share percentage into [`SHARE_PCT_MIN`]..=[`SHARE_PCT_MAX`].
///
/// Non-finite input falls back to the default, matching the web store.
fn clamp_share_pct(value: f64) -> f64 {
    if !value.is_finite() {
        return SHARE_PCT_DEFAULT;
    }
    value.clamp(SHARE_PCT_MIN, SHARE_PCT_MAX)
}

/// Parse the stored percentage string (the web stores a plain number).
///
/// Absent / empty / unparseable values fall back to the default and
/// out-of-range values clamp, so a stale or hand-edited KV row can never
/// produce a negative or zero budget.
fn parse_share_pct(raw: Option<&str>) -> f64 {
    match raw {
        Some(text) => match text.trim().parse::<f64>() {
            Ok(parsed) => clamp_share_pct(parsed),
            Err(_) => SHARE_PCT_DEFAULT,
        },
        None => SHARE_PCT_DEFAULT,
    }
}

/// Bytes of the free space on `available_bytes` that are handed to Freenet.
///
/// `0` means "could not measure / no budget": the caller then leaves the node
/// on its own defaults rather than pinning a zero cap.
fn hosting_budget_bytes(available_bytes: u64, share_pct: f64) -> u64 {
    if available_bytes == 0 {
        return 0;
    }
    let pct = clamp_share_pct(share_pct);
    let raw = available_bytes as f64 * (pct / 100.0);
    if !raw.is_finite() || raw <= 0.0 {
        return 0;
    }
    if raw >= u64::MAX as f64 {
        u64::MAX
    } else {
        raw as u64
    }
}

/// Read the saved share percentage from the embedded KV store.
///
/// The database plugin's state is registered before the app setup runs; if it
/// is missing (a host without the plugin, or a read failure) the default
/// applies — the node must never fail to start over a setting.
fn read_share_pct(app: &AppHandle) -> f64 {
    let Some(state) = app.try_state::<tauri_plugin_database::DbState>() else {
        return SHARE_PCT_DEFAULT;
    };
    match state.kv_get(SHARE_PCT_KV_KEY) {
        Ok(raw) => parse_share_pct(raw.as_deref()),
        Err(error) => {
            report(
                app,
                "share_pct_unreadable",
                serde_json::json!({ "error": error }),
            );
            SHARE_PCT_DEFAULT
        }
    }
}

/// Bytes the volume holding `path` still has available, or 0 when the platform
/// cannot be asked.
///
/// `std` has no stable free-space call, so each platform's own one is used (a
/// few lines of FFI rather than a crate for one number). Same implementation
/// as the dictionary storage meter in `tauri-plugin-modules/src/yomitan.rs`.
fn available_disk_bytes(path: &Path) -> u64 {
    #[cfg(windows)]
    {
        windows_available_bytes(path)
    }
    #[cfg(unix)]
    {
        unix_available_bytes(path).unwrap_or(0)
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = path;
        0
    }
}

/// `GetDiskFreeSpaceExW`'s caller-available byte count for `path`.
#[cfg(windows)]
fn windows_available_bytes(path: &Path) -> u64 {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetDiskFreeSpaceExW(
            directory: *const u16,
            free_bytes_available_to_caller: *mut u64,
            total_bytes: *mut u64,
            total_free_bytes: *mut u64,
        ) -> i32;
    }

    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    wide.push(0);
    let mut available: u64 = 0;
    // SAFETY: `wide` is NUL-terminated and outlives the call; the first out
    // pointer writes a real `u64`, and the two this function does not need are
    // documented as optional (null is allowed).
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut available,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        0
    } else {
        available
    }
}

/// `statvfs`'s caller-available byte count for `path` (Linux, Android, macOS).
#[cfg(unix)]
fn unix_available_bytes(path: &Path) -> Option<u64> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: `c_path` is NUL-terminated, and `statvfs` only writes into the
    // zeroed struct this function owns.
    let mut stats: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c_path.as_ptr(), &mut stats) } != 0 {
        return None;
    }
    let block = if stats.f_frsize > 0 {
        stats.f_frsize
    } else {
        stats.f_bsize
    };
    Some(u64::from(stats.f_bavail) * u64::from(block))
}

/// Delay before the next start attempt after `failures` consecutive failures.
///
/// 1s, 2s, 4s, 8s … doubling, then pinned at [`MAX_BACKOFF_SECS`] (30 min)
/// forever.
/// Pure so the ladder is testable without waiting on a clock.
fn backoff_secs(failures: u32) -> u64 {
    // failures == 0 is the pre-first-failure case; treat it as one failure so
    // the caller can pass "just failed" without thinking about the offset.
    let step = failures.max(1) - 1;
    // Clamp the shift before it can overflow `1u64 << step` (any step past 62
    // is far beyond the ceiling anyway).
    let factor = 1u64 << step.min(62);
    BASE_BACKOFF_SECS.saturating_mul(factor).min(MAX_BACKOFF_SECS)
}

/// Why one start attempt did not leave a node running.
enum Attempt {
    /// `run_local_node` returned Ok — the client loop closed (only reachable on
    /// a shutdown path, so it still warrants a restart).
    Ended,
    /// Config/executor construction or serving failed.
    Failed(String),
    /// `127.0.0.1:7509` is already taken. Deliberately NOT an error: another
    /// node (the developer's own `freenet local`, or ours from an earlier run)
    /// is serving the port, which is exactly the state the timeline wants.
    PortBusy(String),
}

/// Start the node's supervisor thread. Returns immediately: the caller (Tauri's
/// `setup`) must not block on the node, which serves for the life of the app.
pub fn start(app: &AppHandle) {
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }

    let root = match app.path().app_data_dir() {
        Ok(dir) => dir.join(NODE_DIR_NAME),
        Err(error) => {
            // Nothing to retry against: without an app data dir the node has
            // nowhere to keep its stores. Reported once; the app runs offline.
            report(
                app,
                "node_unavailable",
                serde_json::json!({ "error": error.to_string() }),
            );
            return;
        }
    };

    let app = app.clone();
    // Online heartbeat (`POST /announce`, every 5 min) runs beside the node so
    // the directory knows this device is alive while the app is open. It needs
    // no identity at spawn time: each tick re-reads the identity from disk.
    spawn_heartbeat(app.clone());
    // A dedicated OS thread, not an async task: it owns a blocking retry loop
    // and a node run that lasts for the app's whole life, so parking it on the
    // shared async workers could starve the app's own IPC. Blocking this thread
    // during a backoff wait is deliberate and costs nothing else anything.
    std::thread::spawn(move || {
        // The thread lives exactly as long as the app: on quit the process
        // exits and the OS reclaims this thread with everything else.
        supervise(app, root);
    });
}

/// Keep a node running: start it, and whenever it stops or fails to start,
/// wait out the backoff and try again — forever.
fn supervise(app: AppHandle, root: PathBuf) {
    let mut failures: u32 = 0;

    loop {
        let started_at = Instant::now();
        let outcome = attempt(&app, &root);

        // A node that served for a while and then died is a fresh incident, so
        // its retry starts at 1s rather than at whatever rung the previous
        // incident reached.
        if started_at.elapsed() >= HEALTHY_RUN {
            failures = 0;
        }

        let delay_secs = match outcome {
            Attempt::Ended => {
                failures = failures.saturating_add(1);
                report(&app, "node_stopped", serde_json::json!({}));
                backoff_secs(failures)
            }
            Attempt::Failed(error) => {
                failures = failures.saturating_add(1);
                report(
                    &app,
                    "node_failed",
                    serde_json::json!({ "error": error, "failures": failures }),
                );
                backoff_secs(failures)
            }
            Attempt::PortBusy(error) => {
                // Someone else serves 7509, so there is nothing to run and
                // nothing to escalate: re-probe on a fixed short interval so a
                // node that releases the port is picked up within a minute,
                // without the 1s rung of the failure ladder (a bind attempt every
                // second would be noise on another process's port). `failures` is
                // left untouched: a busy port is not this node's failure, so it
                // must not inflate the ladder a real failure would climb later.
                report(&app, "node_port_busy", port_busy_trace_fields(NODE_PORT, &error));
                PORT_BUSY_REPROBE_SECS
            }
        };

        report(
            &app,
            "node_retry_scheduled",
            serde_json::json!({ "in_secs": delay_secs }),
        );
        std::thread::sleep(Duration::from_secs(delay_secs));
    }
}

/// Trace payload for `node_port_busy`: states explicitly that another process
/// holds the loopback client-API port, so the journal reader does not have to
/// decode the OS bind error. Never includes any credential/token (the bind
/// error is an OS string about `127.0.0.1:<port>` only).
fn port_busy_trace_fields(port: u16, error: &str) -> serde_json::Value {
    serde_json::json!({
        "port": port,
        "cause": "port_occupied_by_other_process",
        "detail": "127.0.0.1 client API port is already bound by another process; re-probing instead of starting a second node",
        "error": error,
    })
}

/// One start attempt. Returns only once the node has stopped serving (or never
/// started), so attempts are inherently serial — there is never a second node.
fn attempt(app: &AppHandle, root: &Path) -> Attempt {
    let dirs = NodeDirs::under(root);
    for dir in [root, &dirs.config, &dirs.data, &dirs.log] {
        if let Err(error) = std::fs::create_dir_all(dir) {
            return Attempt::Failed(format!(
                "{}: {error}",
                dir.display()
            ));
        }
    }

    // Bind first: this is both the "is a node already there?" probe and the
    // hand-off that keeps the port ours (see the module docs).
    let listener = match std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, NODE_PORT)) {
        Ok(listener) => listener,
        Err(error) => return Attempt::PortBusy(error.to_string()),
    };

    report(
        app,
        "node_starting",
        serde_json::json!({
            "port": NODE_PORT,
            "mode": "network",
            "data_dir": dirs.data.display().to_string(),
            "skip_load_from_network": true,
            "gateway": GATEWAY_ADDRESS,
            "gateway_lan_fallback": GATEWAY_LAN_ADDRESS,
        }),
    );

    // The node owns a tokio runtime for its whole life, so it is driven to
    // completion here; this thread does nothing else until it stops.
    match tauri::async_runtime::block_on(run(app, listener, dirs)) {
        Ok(()) => Attempt::Ended,
        Err(error) => Attempt::Failed(format!("{error:#}")),
    }
}

/// Build the network-mode config, host the bundled contracts into its stores,
/// and serve the node until it stops.
async fn run(
    app: &AppHandle,
    listener: std::net::TcpListener,
    dirs: NodeDirs,
) -> anyhow::Result<()> {
    // A fresh node run has no subscriptions yet. Clear the registry on entry
    // and on every exit path (Ok/Err) so a contract is always re-asserted
    // against the current node.
    reset_subscribed_instances();
    let _subscription_reset_guard = SubscriptionResetGuard;
    let share_pct = read_share_pct(app);
    let available_bytes = available_disk_bytes(&dirs.data);
    let hosting_budget = hosting_budget_bytes(available_bytes, share_pct);
    report(
        app,
        "node_hosting_budget",
        serde_json::json!({
            "share_pct": share_pct,
            "available_bytes": available_bytes,
            "hosting_budget_bytes": hosting_budget,
        }),
    );

    // Local-mode stores live under `<store>/local`; a network node opens
    // `<store>` itself. Move what is there before anything opens the stores so
    // the contracts this device already hosted are not lost.
    let migrated = migrate_local_stores(&dirs);
    if migrated > 0 {
        report(
            app,
            "node_store_migrated",
            serde_json::json!({ "entries": migrated }),
        );
    }

    // Entry-point discovery (L0 local cache first, non-blocking): a fresh
    // (< 24h) memory/disk cache is used immediately; otherwise the stale cache
    // (if any) is used for this start and one background refresh runs L1
    // Supabase (800 ms) → persist, so a slow or down directory never delays
    // node startup and its result is picked up on the next connection.
    // Failures are never cached (next start fetches again).
    // With no cache at all, kasou is the only gateway for this attempt.
    let discovered = startup_discovered_gateways(app);
    let gateways = merge_gateway_entries(&gateway_entries().await, &discovered);

    let args = network_config_args(&dirs, share_pct, hosting_budget, &gateways);
    let config = args.build().await?;
    let socket = config.ws_api.clone();

    // Install freenet's own log subscriber, pointed at the app-owned log dir.
    //
    // Without a subscriber every `tracing::error!`/`warn!` inside the node —
    // contract validation failures, wasmtime problems, client-API rejections —
    // is DROPPED: `tracing` events go nowhere until someone installs one, and
    // the node is a library here, so nothing else does. The app's trace journal
    // cannot see inside the node, so this file log is the only way a node-side
    // failure stays diagnosable after the fact.
    //
    // freenet's own `set_logger` is used rather than a subscriber of our own: it
    // is already a dependency (no new crate), it rate-limits and rotates the
    // files, and it writes `freenet.log` / `freenet.error.*` where the
    // operator-facing tooling looks. It is process-global and idempotent (it
    // no-ops after the first call) and it PANICS on failure, so the call is
    // caught here — a logging problem must not take the node down with it.
    let log_dir = dirs.log.clone();
    // The node defaults to DEBUG in debug builds, which writes thousands of
    // tower_http lines per minute. Warn-and-above keeps freenet.log useful
    // without the disk churn; an explicit RUST_LOG from the operator wins.
    if std::env::var_os("RUST_LOG").is_none() {
        std::env::set_var("RUST_LOG", "warn");
    }
    let logging = std::panic::catch_unwind(move || {
        freenet::config::set_logger(None, None, Some(log_dir.as_path()));
    });
    if logging.is_err() {
        report(
            app,
            "node_logging_failed",
            serde_json::json!({ "log_dir": dirs.log.display().to_string() }),
        );
    }

    let Some(node_token) = node_auth_token() else {
        anyhow::bail!("os random unavailable for the node auth token");
    };

    // Start the loopback client-API server FIRST, before hosting contracts.
    // The listener is already bound (see `attempt`), so serving it early makes
    // the web layer's first WebSocket connection succeed immediately instead
    // of connecting to a silent socket and timing out (5s per attempt, which
    // escalates its reconnect backoff up to 150s). Requests that arrive while
    // the contracts are still being hosted wait in the client channel and are
    // answered once the node starts; nothing is processed against the store
    // until `run_network_node` runs. The local token gates every client-API
    // WebSocket: only this app (which knows the token) can update/put/subscribe.
    let clients = freenet::server::serve_client_api_with_listener_and_token(
        socket,
        listener,
        node_token.to_string(),
    )
    .await?;
    report(
        app,
        "node_listening",
        serde_json::json!({ "port": NODE_PORT, "mode": "network" }),
    );

    // Seed the contracts this app hosts into the store the network node is
    // about to open. `Executor::from_config_local` only sets the executor's own
    // operation mode (local handling, no ring); its stores are resolved from
    // `config.mode` (Network), so this GET/PUT lands in the network-mode
    // contracts dir and redb that `NodeConfig::build` opens next. Doing it
    // before the node starts preserves the old invariant: no client ever sees
    // a node that lacks the timeline contract it dials.
    {
        let mut executor =
            freenet::local_node::Executor::from_config_local(std::sync::Arc::new(config.clone()))
                .await
                .map_err(|error| anyhow::anyhow!("node executor: {error}"))?;

        // Retired timeline instances are NOT purged here: they stay in the
        // store as read-only migration sources for the web layer (which can
        // only read them after the node is up). Only ids the web layer
        // explicitly queued via `freenet_retired_contract_purge` after a
        // successful migration are removed — this is the one moment the local
        // store is free for a local executor.
        retire_contracts_at_startup(app, &mut executor, &dirs).await;
        // The timeline is no longer one pinned instance: each day has its own
        // Board ("YYYY-MM-DD") and chunk ("YYYY-MM-DD HH:MM:SS.MS") contracts,
        // so the web layer PUTs the one it needs over the running node
        // (`freenet_timeline_board_contract_put` / `freenet_timeline_contract_put`).
        // The directory is one fixed-key instance with empty parameters; host
        // it alongside the timeline so a cold node always has it locally.
        host_directory_contract(app, &mut executor).await;
        // The profile instance belongs to this device's identity, so it can only be
        // hosted once an identity exists; a fresh install simply skips it and the
        // next start (or the first profile save) picks it up.
        host_profile_contract(app, &mut executor).await;
        // The person box is per identity as well (parameters = the 32-byte
        // identity id), so it follows the same rule: host it once an identity
        // file exists, skip on a fresh install.
        host_person_contract(app, &mut executor).await;
    }

    let node_config = freenet::local_node::NodeConfig::new(config)
        .await
        .map_err(|error| anyhow::anyhow!("node config: {error}"))?;
    let node = node_config
        .build(clients)
        .await
        .map_err(|error| anyhow::anyhow!("node build: {error}"))?;

    report(
        app,
        "node_started",
        serde_json::json!({ "port": NODE_PORT, "mode": "network" }),
    );

    // Peer count is only observable through the node's own client API (the
    // library exposes no status getter), so poll it over loopback and record
    // it when it changes.
    let peers = tokio::spawn(peer_telemetry(app.clone()));
    let result = freenet::run_network_node(node).await;
    peers.abort();
    result
}

/// URL of the node's loopback client API — the same endpoint the web layer dials.
fn node_ws_url() -> String {
    format!("ws://127.0.0.1:{NODE_PORT}/v1/contract/command")
}

/// Loopback client API URL for the Rust `WebApi`, which speaks `native`
/// (bincode). The node defaults to `flatbuffers` when the query parameter is
/// absent, so a probe without it sends bytes the server cannot decode: the
/// request gets no answer, times out after 5 s, and the dropped socket is
/// logged as `Connection reset without closing handshake`. That is why peer
/// telemetry never reported and the gateway heartbeat retried every 15 s
/// forever (missing `node_peers` trace + 15 s/30 s WS reset storm).
///
/// It also carries the process's `nodeToken`: every Rust-side probe is the
/// same app and must pass the same gate the web layer does.
fn node_ws_native_url() -> String {
    let base = format!("{}?encodingProtocol=native", node_ws_url());
    match node_auth_token() {
        Some(token) => format!("{base}&nodeToken={token}"),
        None => base,
    }
}

/// Report the node's connected-peer count whenever it changes.
///
/// Runs only while the node is alive (the caller aborts it when the node
/// stops). Probe failures are reported once per transition so a broken query
/// is visible in the trace journal instead of being silently retried.
async fn peer_telemetry(app: AppHandle) {
    let url = node_ws_native_url();
    let started = Instant::now();
    let mut last: Option<usize> = None;
    let mut probe_ok: Option<bool> = None;
    loop {
        let status = query_node_status(&url).await;
        let ok = status.is_some();
        if probe_ok != Some(ok) {
            if !ok {
                report(&app, "node_probe_failed", serde_json::json!({}));
            }
            probe_ok = Some(ok);
        }
        if let Some(peers) = status.map(|value| value.peers) {
            if last != Some(peers) {
                report(&app, "node_peers", serde_json::json!({ "peers": peers }));
                last = Some(peers);
            }
        }
        tokio::time::sleep(peer_poll_interval(started.elapsed())).await;
    }
}

/// Settings/debug view of the local node: online (joined the ring = has at
/// least one peer), peer count, listening address and uptime. Uses the same
/// native-encoding query the telemetry uses, so it reports the truth instead
/// of the flatbuffers timeout. Never throws: a probe failure is returned as
/// `online: false` with `error` set.
#[tauri::command]
pub async fn freenet_node_status() -> serde_json::Value {
    match query_node_status(&node_ws_native_url()).await {
        Some(status) => serde_json::json!({
            "online": status.peers > 0,
            "peers": status.peers,
            "listening": status.listening.map(|addr| addr.to_string()),
            "uptime_seconds": status.uptime_seconds,
            "error": serde_json::Value::Null,
        }),
        None => serde_json::json!({
            "online": false,
            "peers": 0,
            "listening": serde_json::Value::Null,
            "uptime_seconds": serde_json::Value::Null,
            "error": "node did not answer diagnostics",
        }),
    }
}

/// The local client-API token the web layer appends to its node WebSocket URLs
/// (`nodeToken=<token>`). Called through the raw `invoke`, never
/// `tracedInvoke`: the token is a credential and must not reach the trace
/// journal.
#[tauri::command]
pub fn freenet_node_ws_token() -> Result<String, String> {
    node_auth_token()
        .map(str::to_string)
        .ok_or_else(|| "node auth token unavailable".to_string())
}

/// PUT the bundled directory contract into the node unless it is already
/// hosted. Fixed key, empty parameters, `null` initial state.
async fn host_directory_contract(app: &AppHandle, executor: &mut freenet::local_node::Executor) {
    #[cfg(not(entei_directory_contract_wasm))]
    {
        let _ = executor;
        report(
            app,
            "directory_contract_not_bundled",
            serde_json::json!({
                "contract_id": DIRECTORY_CONTRACT_ID,
                "reason": "entei_directory_contract.wasm was absent at build time; see crates/entei-freenet-directory-contract/wasm/README.md",
            }),
        );
    }

    #[cfg(entei_directory_contract_wasm)]
    {
        match host_directory_contract_on(executor).await {
            HostOutcome::AlreadyHosted => report(
                app,
                "directory_contract_present",
                serde_json::json!({ "contract_id": DIRECTORY_CONTRACT_ID }),
            ),
            HostOutcome::Put { hosted, wasm_bytes } => {
                report(
                    app,
                    "directory_contract_put",
                    serde_json::json!({
                        "contract_id": hosted,
                        "expected": DIRECTORY_CONTRACT_ID,
                        "wasm_bytes": wasm_bytes,
                    }),
                );
                if hosted != DIRECTORY_CONTRACT_ID {
                    report(
                        app,
                        "directory_contract_key_mismatch",
                        serde_json::json!({
                            "hosted": hosted,
                            "expected": DIRECTORY_CONTRACT_ID,
                            "hint": "rebuild crates/entei-freenet-directory-contract/wasm/entei_directory_contract.wasm (see its README)",
                        }),
                    );
                }
            }
            HostOutcome::Failed(error) => report(
                app,
                "directory_contract_put_failed",
                serde_json::json!({
                    "contract_id": DIRECTORY_CONTRACT_ID,
                    "error": error,
                    "wasm_bytes": DIRECTORY_CONTRACT_WASM.len(),
                }),
            ),
            HostOutcome::IdInvalid(error) => report(
                app,
                "directory_contract_id_invalid",
                serde_json::json!({ "contract_id": DIRECTORY_CONTRACT_ID, "error": error }),
            ),
        }
    }
}

/// The hosting decision for the directory contract (same shape as
/// [`host_timeline_contract_on`]): fixed id, empty parameters, `null` initial
/// state.
#[cfg(entei_directory_contract_wasm)]
async fn host_directory_contract_on(executor: &mut freenet::local_node::Executor) -> HostOutcome {
    // Guard against WASM/pin drift before touching the store: the bundled bytes
    // must derive the pinned fixed key.
    match directory_contract_id() {
        Some(derived) if derived == DIRECTORY_CONTRACT_ID => {}
        Some(derived) => {
            return HostOutcome::IdInvalid(format!(
                "bundled directory WASM derives {derived}, expected {DIRECTORY_CONTRACT_ID}"
            ))
        }
        None => return HostOutcome::IdInvalid("directory WASM not bundled".to_string()),
    }
    match freenet::local_node::contract_is_hosted(executor, DIRECTORY_CONTRACT_ID).await {
        Ok(true) => return HostOutcome::AlreadyHosted,
        Ok(false) => {}
        Err(error) => return HostOutcome::IdInvalid(error),
    }

    match freenet::local_node::put_contract(
        executor,
        DIRECTORY_CONTRACT_WASM.to_vec(),
        DIRECTORY_INITIAL_STATE.to_vec(),
    )
    .await
    {
        Ok(key) => HostOutcome::Put {
            hosted: key.id().to_string(),
            wasm_bytes: DIRECTORY_CONTRACT_WASM.len(),
        },
        Err(error) => HostOutcome::Failed(error),
    }
}

/// Marker file under the node's config dir listing contract ids the web layer
/// has explicitly asked to purge after a successful migration. Applied on the
/// next node start (before the network node opens the store, which is the one
/// moment a local executor can safely open the same store).
const PENDING_RETIRED_PURGE_FILE: &str = "retired-contract-purge-pending.json";

/// Trace event for the no-op startup path: retired contracts stay in the
/// store as read-only migration sources.
const RETIRED_CONTRACTS_KEPT_EVENT: &str = "retired_contracts_kept";

fn pending_purge_path(dirs: &NodeDirs) -> PathBuf {
    dirs.config.join(PENDING_RETIRED_PURGE_FILE)
}

/// Serializes every read-modify-write of the purge queue file inside this
/// module (the client-API command and the startup hook can overlap).
static PURGE_QUEUE_LOCK: Mutex<()> = Mutex::new(());

/// Makes temp/quarantine file names unique even within one millisecond.
static PURGE_TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn purge_queue_guard() -> std::sync::MutexGuard<'static, ()> {
    PURGE_QUEUE_LOCK
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
}

fn unique_purge_suffix() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let counter = PURGE_TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{}-{}-{}", std::process::id(), nanos, counter)
}

/// Result of reading the purge queue file.
#[derive(Debug, Default)]
struct PendingPurges {
    ids: Vec<String>,
    /// A CORRUPT queue file was moved aside to this path and reading restarted
    /// from empty (the file is never silently deleted or ignored).
    corrupt_backup: Option<PathBuf>,
}

/// The queued purge requests: a JSON array of contract ids.
///
/// A MISSING file is `Ok(PendingPurges::default())` (nothing queued). An
/// unparseable file is QUARANTINED: renamed aside to
/// `<file>.corrupt-<pid>-<nanos>-<n>` and read as empty, with the backup path
/// returned so the caller can report it. An I/O failure that prevents even
/// the quarantine rename is an `Err` (never silently treated as empty).
fn read_pending_purges(dirs: &NodeDirs) -> Result<PendingPurges, String> {
    let path = pending_purge_path(dirs);
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(PendingPurges::default())
        }
        Err(error) => return Err(format!("read pending purge file: {error}")),
    };
    match serde_json::from_str::<Vec<String>>(&raw) {
        Ok(ids) => Ok(PendingPurges {
            ids,
            corrupt_backup: None,
        }),
        Err(error) => {
            let backup = dirs.config.join(format!(
                "{PENDING_RETIRED_PURGE_FILE}.corrupt-{}",
                unique_purge_suffix()
            ));
            std::fs::rename(&path, &backup).map_err(|rename_error| {
                format!(
                    "parse pending purge file: {error}; quarantine rename failed: {rename_error}"
                )
            })?;
            Ok(PendingPurges {
                ids: Vec::new(),
                corrupt_backup: Some(backup),
            })
        }
    }
}

/// Replace the queued list atomically: write a uniquely named temp file in the
/// same directory, then rename it over the target (rename is atomic on the
/// same volume, so a crash never leaves a half-written queue). An empty list
/// removes the file. Callers serialize through [`purge_queue_guard`].
fn write_pending_purges(dirs: &NodeDirs, pending: &[String]) -> Result<(), String> {
    let path = pending_purge_path(dirs);
    if pending.is_empty() {
        if path.exists() {
            std::fs::remove_file(&path).map_err(|error| error.to_string())?;
        }
        return Ok(());
    }
    std::fs::create_dir_all(&dirs.config).map_err(|error| error.to_string())?;
    let encoded = serde_json::to_string(pending).map_err(|error| error.to_string())?;
    let tmp = dirs.config.join(format!(
        "{PENDING_RETIRED_PURGE_FILE}.{}.tmp",
        unique_purge_suffix()
    ));
    std::fs::write(&tmp, encoded).map_err(|error| error.to_string())?;
    if let Err(error) = std::fs::rename(&tmp, &path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(error.to_string());
    }
    Ok(())
}

/// Compute the queue to persist after a startup purge pass: every FAILED id
/// plus any id enqueued while the pass was running — present in `current` but
/// NOT in the startup `snapshot` — in order, deduplicated. This is
/// `failed ∪ (current \ snapshot)`; ids from the snapshot are dropped because
/// they were already processed by this pass.
fn remaining_purge_ids(
    failed: &[String],
    snapshot: &[String],
    current: &[String],
) -> Vec<String> {
    let mut out = failed.to_vec();
    for id in current {
        if snapshot.iter().any(|seen| seen == id) {
            continue;
        }
        if !out.iter().any(|existing| existing == id) {
            out.push(id.clone());
        }
    }
    out
}

/// Queue an explicit purge request (deduplicated) under the module mutex, so
/// concurrent callers cannot lose each other's read-modify-write. Returns the
/// full queued list and the quarantine path when a corrupt file was moved
/// aside (the caller reports it).
fn queue_pending_purge_on(
    dirs: &NodeDirs,
    contract_id: &str,
) -> Result<(Vec<String>, Option<PathBuf>), String> {
    let _guard = purge_queue_guard();
    let PendingPurges {
        mut ids,
        corrupt_backup,
    } = read_pending_purges(dirs)?;
    if !ids.iter().any(|id| id == contract_id) {
        ids.push(contract_id.to_string());
    }
    write_pending_purges(dirs, &ids)?;
    Ok((ids, corrupt_backup))
}

/// What the startup hook did with retired contract instances.
#[derive(Debug, Default, PartialEq, Eq)]
struct RetiredStartupOutcome {
    /// Retired ids left in the store as migration sources (not purged).
    kept: Vec<String>,
    /// Explicitly requested purges that ran, with the executor's `removed`.
    purged: Vec<(String, bool)>,
    /// Explicitly requested purges that were rejected or failed.
    failed: Vec<(String, String)>,
}

/// The startup decision, free of `AppHandle` so it is testable against a real
/// executor. Retired ids are KEPT by default; only ids in `pending` that are
/// also in `allowed` (the retired list) are removed. Anything else in
/// `pending` — including the current contract id — is rejected, never purged.
async fn apply_retired_contracts_at_startup_on(
    executor: &mut freenet::local_node::Executor,
    pending: &[String],
    allowed: &[&str],
) -> RetiredStartupOutcome {
    let mut outcome = RetiredStartupOutcome {
        kept: allowed
            .iter()
            .filter(|id| !pending.iter().any(|p| p == *id))
            .map(|id| id.to_string())
            .collect(),
        ..Default::default()
    };
    for contract_id in pending {
        if !allowed.iter().any(|id| id == contract_id) {
            outcome.failed.push((
                contract_id.clone(),
                "not a retired timeline contract".to_string(),
            ));
            continue;
        }
        match freenet::local_node::remove_retired_contract(executor, contract_id).await {
            Ok(removed) => outcome.purged.push((contract_id.clone(), removed)),
            Err(error) => outcome.failed.push((contract_id.clone(), error)),
        }
    }
    outcome
}

/// Startup hook: keep retired contracts, apply only explicitly queued purges,
/// and rewrite the queue to the requests that failed (so they retry next
/// start). Emits `retired_contracts_kept` when nothing was purged.
async fn retire_contracts_at_startup(
    app: &AppHandle,
    executor: &mut freenet::local_node::Executor,
    dirs: &NodeDirs,
) {
    let pending = {
        let _guard = purge_queue_guard();
        match read_pending_purges(dirs) {
            Ok(queue) => {
                if queue.corrupt_backup.is_some() {
                    report(
                        app,
                        "retired_contract_purge_quarantined",
                        serde_json::json!({}),
                    );
                }
                queue.ids
            }
            Err(error) => {
                // Never silently treat an unreadable queue as empty: report it
                // and purge nothing this start.
                report(
                    app,
                    "retired_contract_purge_read_failed",
                    serde_json::json!({ "error": error }),
                );
                Vec::new()
            }
        }
    };
    let outcome =
        apply_retired_contracts_at_startup_on(executor, &pending, RETIRED_TIMELINE_CONTRACT_IDS)
            .await;

    if outcome.purged.is_empty() && outcome.failed.is_empty() {
        report(
            app,
            RETIRED_CONTRACTS_KEPT_EVENT,
            serde_json::json!({ "contract_ids": outcome.kept }),
        );
        return;
    }
    for (contract_id, removed) in &outcome.purged {
        report(
            app,
            "retired_contract_purged",
            serde_json::json!({ "contract_id": contract_id, "removed": removed }),
        );
    }
    for (contract_id, error) in &outcome.failed {
        report(
            app,
            "retired_contract_purge_failed",
            serde_json::json!({ "contract_id": contract_id, "error": error }),
        );
    }
    let remaining: Vec<String> = outcome.failed.iter().map(|(id, _)| id.clone()).collect();
    {
        let _guard = purge_queue_guard();
        // Re-read the queue under the lock so ids enqueued AFTER our snapshot
        // (during the awaits above) are NOT overwritten and lost.
        let merged = match read_pending_purges(dirs) {
            Ok(queue) => {
                if queue.corrupt_backup.is_some() {
                    report(
                        app,
                        "retired_contract_purge_quarantined",
                        serde_json::json!({}),
                    );
                }
                Some(remaining_purge_ids(&remaining, &pending, &queue.ids))
            }
            Err(error) => {
                // Cannot read the current queue: do NOT clobber it with a
                // partial result; report and leave the file untouched.
                report(
                    app,
                    "retired_contract_purge_queue_read_failed",
                    serde_json::json!({ "error": error }),
                );
                None
            }
        };
        if let Some(merged) = merged {
            if let Err(error) = write_pending_purges(dirs, &merged) {
                report(
                    app,
                    "retired_contract_purge_queue_failed",
                    serde_json::json!({ "error": error }),
                );
            }
        }
    }
}

/// Explicitly request removal of a retired timeline contract instance from the
/// local node store (web calls this after a successful migration). The request
/// is queued and applied on the next node start, when the local store is free
/// for a local executor; a running node holds the store open.
///
/// Only ids in [`RETIRED_TIMELINE_CONTRACT_IDS`] are accepted — the current
/// contract and any other id are refused, so a bad call can never delete data
/// that is still in use. Returns the full queued list on success.
#[tauri::command]
pub fn freenet_retired_contract_purge(
    app: AppHandle,
    contract_id: String,
    verified_migrated: Option<bool>,
) -> Result<serde_json::Value, String> {
    ensure_purge_verified_migrated(verified_migrated)?;
    ensure_retireable_contract(&contract_id)?;
    let root = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join(NODE_DIR_NAME);
    let dirs = NodeDirs::under(&root);
    let (pending, corrupt_backup) = queue_pending_purge_on(&dirs, &contract_id)?;
    if corrupt_backup.is_some() {
        report(
            &app,
            "retired_contract_purge_quarantined",
            serde_json::json!({}),
        );
    }
    report(
        &app,
        "retired_contract_purge_queued",
        serde_json::json!({ "contract_id": contract_id, "pending": pending }),
    );
    Ok(serde_json::json!({
        "ok": true,
        "queued": true,
        "contract_id": contract_id,
        "pending": pending,
    }))
}

/// Command-level guard for `freenet_retired_contract_purge`: refuse unless the
/// caller explicitly confirmed a verified migration. This is fail-closed for
/// omitted/false values so an unmigrated instance can never be queued for
/// deletion by accident.
fn ensure_purge_verified_migrated(verified_migrated: Option<bool>) -> Result<(), String> {
    if verified_migrated == Some(true) {
        Ok(())
    } else {
        Err(
            "refusing to purge a retired contract without verified_migrated=true (migration not confirmed)"
                .to_string(),
        )
    }
}

/// Command-level guard for `freenet_retired_contract_purge`: accepts only ids
/// in [`RETIRED_TIMELINE_CONTRACT_IDS`], refusing the current contract and any
/// unknown id before anything is written.
fn ensure_retireable_contract(contract_id: &str) -> Result<(), String> {
    if RETIRED_TIMELINE_CONTRACT_IDS.contains(&contract_id) {
        Ok(())
    } else {
        Err(format!(
            "contract {contract_id} is not a retired timeline contract"
        ))
    }
}

/// What [`host_directory_contract_on`] did, kept free of `AppHandle` so the
/// whole decision is testable against a real executor (see the
/// `hosts_the_bundled…` test, which PUTs the committed WASM into a real node
/// store).
#[cfg(entei_directory_contract_wasm)]
#[derive(Debug)]
enum HostOutcome {
    /// A GET answered: the node already holds this contract.
    AlreadyHosted,
    /// The PUT succeeded; `hosted` is the key the node derived from the bytes.
    Put { hosted: String, wasm_bytes: usize },
    /// The PUT itself failed, with the executor's own reason.
    Failed(String),
    /// The pinned id does not parse as a contract id (a typo, not a cold node).
    IdInvalid(String),
}


/// What [`freenet_timeline_contract_put`] did, kept free of `AppHandle` so it
/// is testable.
#[cfg(entei_freenet_contract_wasm)]
#[derive(Debug, PartialEq, Eq)]
enum TimelineNetworkPutOutcome {
    /// A full network PUT (WASM + state + `subscribe: true`) ran.
    Put {
        contract_id: String,
        wasm_bytes: usize,
        skipped: bool,
    },
}

/// PUT one timeline **chunk** contract into the RUNNING node over its loopback
/// client API (native encoding) so it reaches the FREENET RING.
///
/// `label` is the chunk's `parameters` (`"YYYY-MM-DD HH:MM:SS.MS"`, 23 ASCII
/// bytes, e.g. `"2026-12-26 00:00:00.000"`). The instance id is
/// `base58(BLAKE3(code_hash ‖ parameters))`: one contract per chunk start
/// time. The per-day Board that lists these labels is addressed separately
/// (`freenet_timeline_board_contract_put`).
///
/// A PUT over the running node's client API is a real network PUT: the node
/// distributes the contract (and code) to the ring and — with
/// `subscribe: true` — registers a node-level subscription so later publishes
/// have targets. First call for an instance in this process → full
/// `subscribe: true` PUT (carries the WASM). Later calls (record writes /
/// reconnects in the SAME process) → lightweight `ContractRequest::Subscribe`
/// only and the reply reports `skipped: true, wasm_bytes: 0`. After a restart
/// the process-local record is empty, so the first call sends the full PUT
/// again (re-establishing ring distribution + subscription). A failed attempt
/// is never recorded. Never throws: a failure is logged to the trace journal
/// and returned in the reply's `error` field so the UI is never blocked.
#[tauri::command]
pub async fn freenet_timeline_contract_put(app: AppHandle, label: String) -> serde_json::Value {
    // `label` is the chunk label (`YYYY-MM-DD HH:MM:SS.MS`): its ASCII bytes go
    // on the wire as the contract `parameters`.
    let parameters = match timeline_chunk_parameters(&label) {
        Ok(parameters) => parameters,
        Err(error) => {
            report(
                &app,
                "timeline_contract_put_invalid_label",
                serde_json::json!({ "error": error }),
            );
            return serde_json::json!({
                "ok": false,
                "skipped": false,
                "contract_id": serde_json::Value::Null,
                "wasm_bytes": 0,
                "error": error,
            });
        }
    };
    #[cfg(not(entei_freenet_contract_wasm))]
    {
        let _ = parameters;
        let reason =
            "entei_freenet_contract.wasm was absent at build time; see crates/entei-freenet-contract/wasm/README.md";
        report(
            &app,
            "timeline_contract_not_bundled",
            serde_json::json!({ "label": label, "reason": reason }),
        );
        serde_json::json!({
            "ok": false,
            "skipped": false,
            "contract_id": serde_json::Value::Null,
            "wasm_bytes": 0,
            "error": reason,
        })
    }

    #[cfg(entei_freenet_contract_wasm)]
    {
        let contract_id = match timeline_contract_id(&parameters) {
            Some(contract_id) => contract_id,
            None => {
                // Unreachable with the bundled WASM: derivation always yields an id.
                let reason = "timeline contract id unavailable".to_string();
                report(
                    &app,
                    "timeline_contract_not_bundled",
                    serde_json::json!({ "label": label, "reason": reason }),
                );
                return serde_json::json!({
                    "ok": false,
                    "skipped": false,
                    "contract_id": serde_json::Value::Null,
                    "wasm_bytes": 0,
                    "error": reason,
                });
            }
        };
        match timeline_contract_put_over_ws(parameters, &contract_id).await {
            Ok(TimelineNetworkPutOutcome::Put {
                contract_id,
                wasm_bytes,
                skipped,
            }) => {
                report(
                    &app,
                    if skipped {
                        "timeline_contract_already_subscribed"
                    } else {
                        "timeline_contract_network_put"
                    },
                    serde_json::json!({ "contract_id": contract_id, "wasm_bytes": wasm_bytes }),
                );
                serde_json::json!({
                    "ok": true,
                    "skipped": skipped,
                    "contract_id": contract_id,
                    "wasm_bytes": wasm_bytes,
                    "error": serde_json::Value::Null,
                })
            }
            Err(error) => {
                report(
                    &app,
                    "timeline_contract_network_put_failed",
                    serde_json::json!({
                        "contract_id": contract_id,
                        "error": error,
                        "wasm_bytes": TIMELINE_CONTRACT_WASM.len(),
                    }),
                );
                serde_json::json!({
                    "ok": false,
                    "skipped": false,
                    "contract_id": contract_id,
                    "wasm_bytes": TIMELINE_CONTRACT_WASM.len(),
                    "error": error,
                })
            }
        }
    }
}

/// The directory contract instance id for empty parameters, or `None` when the
/// directory WASM was not bundled at build time. Fixed key: the instance id is
/// `base58(BLAKE3(code_hash ‖ ""))` and must equal [`DIRECTORY_CONTRACT_ID`].
pub(crate) fn directory_contract_id() -> Option<String> {
    #[cfg(entei_directory_contract_wasm)]
    {
        use freenet_stdlib::prelude::ContractCode;
        let code = ContractCode::from(DIRECTORY_CONTRACT_WASM.to_vec());
        let hash: [u8; IDENTITY_ID_LEN] = **code.hash();
        Some(entei_freenet_directory_contract::directory_instance_id(
            &hash, &[],
        ))
    }
    #[cfg(not(entei_directory_contract_wasm))]
    {
        None
    }
}

/// Canonical signing payload for a directory state, shared with the contract.
///
/// Deliberately a plain `pub` function and NOT a Tauri command: the app holds
/// NO directory signing key. An external signing tool signs this payload with
/// an admin identity key; only the public state ever reaches the app.
#[allow(clippy::too_many_arguments)]
pub fn directory_signing_payload(
    admins: &[String],
    timeline_board_code: &str,
    timeline_chunk_code: &str,
    profile_code: &str,
    identity_backup_code: &str,
    retired_timeline_codes: &[String],
    retired_board_codes: &[String],
    retired_timeline_instances: &[String],
    retired_profile_codes: &[String],
    version: u64,
    updated_at: i64,
) -> Vec<u8> {
    entei_freenet_directory_contract::directory_signing_payload(
        admins,
        timeline_board_code,
        timeline_chunk_code,
        profile_code,
        identity_backup_code,
        retired_timeline_codes,
        retired_board_codes,
        retired_timeline_instances,
        retired_profile_codes,
        version,
        updated_at,
    )
}

/// Reply of [`freenet_directory_get`]: the directory contract id and its
/// VERIFIED state.
///
/// `state: None` means the contract has never been published to (`null`/empty
/// state, which is valid); an unreadable node or an invalid/untrusted state is
/// an `Err` — never a silently-returned `None`. Validation happens here with
/// `directory_is_valid`; JS never re-validates.
#[derive(Debug, Serialize)]
pub struct DirectoryGetReply {
    pub contract_id: String,
    pub state: Option<entei_freenet_directory_contract::DirectoryState>,
}

/// Decode and verify directory state bytes.
///
/// `Ok(None)` = not published yet (`null`/empty); `Ok(Some)` = valid and
/// authentic; `Err` = undecodable or failing `directory_is_valid`.
fn validate_directory_state(
    bytes: &[u8],
) -> Result<Option<entei_freenet_directory_contract::DirectoryState>, String> {
    let parsed = entei_freenet_directory_contract::parse_directory(bytes)
        .map_err(|error| format!("directory state could not be decoded: {error}"))?;
    match parsed {
        None => Ok(None),
        Some(state) if entei_freenet_directory_contract::directory_is_valid(&state) => Ok(Some(state)),
        Some(_) => Err("directory state failed validation".to_string()),
    }
}

/// GET one contract instance's state bytes over the client API at `url`.
/// `Ok(None)` = node answered `NotFound` (instance unknown).
async fn get_contract_state_over_ws_at(
    url: &str,
    instance_id: &str,
) -> Result<Option<Vec<u8>>, String> {
    use freenet_stdlib::client_api::{
        ClientRequest, ContractRequest, ContractResponse, HostResponse, WebApi,
    };
    use freenet_stdlib::prelude::ContractInstanceId;

    let id: ContractInstanceId = instance_id
        .parse()
        .map_err(|error| format!("invalid instance id: {error}"))?;
    let connect = tokio_tungstenite::connect_async(url);
    let Ok(Ok((stream, _))) = tokio::time::timeout(HOST_PROBE_TIMEOUT, connect).await else {
        return Err("node did not answer".to_string());
    };
    let mut api = WebApi::start(stream);
    let request = ClientRequest::ContractOp(ContractRequest::Get {
        key: id,
        return_contract_code: false,
        subscribe: false,
        blocking_subscribe: false,
    });
    if api.send(request).await.is_err() {
        close_web_api(&mut api).await;
        return Err("node did not accept the request".to_string());
    }
    let response = tokio::time::timeout(HOST_PUT_TIMEOUT, api.recv()).await;
    close_web_api(&mut api).await;
    match response {
        Ok(Ok(HostResponse::ContractResponse(ContractResponse::GetResponse {
            state, ..
        }))) => Ok(Some(state.as_ref().to_vec())),
        Ok(Ok(HostResponse::ContractResponse(ContractResponse::NotFound { .. }))) => Ok(None),
        Ok(Err(error)) => {
            // The local-mode executor reports an unknown instance as the
            // explicit `MissingContract` error (`missing contract: <id>`)
            // instead of the `NotFound` variant. Treat ONLY that exact
            // instance-specific message as "not present"; every other error
            // (timeout, transport, state failure) stays an Err so the GET-first
            // guard fails closed and never sends an initial-state PUT.
            let message = format!("{error}");
            if message.ends_with(&format!("missing contract: {instance_id}")) {
                Ok(None)
            } else {
                Err(format!("node answered with an error: {error}"))
            }
        }
        Ok(Ok(other)) => Err(format!("unexpected node response: {other:?}")),
        Err(_) => Err("node did not answer in time".to_string()),
    }
}

/// GET one contract instance's state bytes over the loopback client API
/// (native encoding). `Ok(None)` = node answered `NotFound` (instance unknown).
async fn get_contract_state_over_ws(instance_id: &str) -> Result<Option<Vec<u8>>, String> {
    get_contract_state_over_ws_at(&node_ws_native_url(), instance_id).await
}

/// Read the directory contract's state through the local node and return it
/// ONLY after `directory_is_valid` accepts it.
///
/// The two "no state" cases are kept distinct on purpose:
/// - `Ok(DirectoryGetReply { state: None })` = the contract answered with a
///   VALID empty state (`null`/empty bytes: never published yet);
/// - `Err` = the node answered `NotFound` (the contract itself is unknown to
///   the node), a transport/protocol failure, or a state that failed
///   `directory_is_valid`. Callers never mistake an unverified record for an
///   unpublished directory.
#[tauri::command]
pub async fn freenet_directory_get() -> Result<DirectoryGetReply, String> {
    let bytes = match get_contract_state_over_ws(DIRECTORY_CONTRACT_ID).await? {
        Some(bytes) => bytes,
        None => return Err("directory contract not found in node".to_string()),
    };
    let state = validate_directory_state(&bytes)?;
    Ok(DirectoryGetReply {
        contract_id: DIRECTORY_CONTRACT_ID.to_string(),
        state,
    })
}

/// PUT the bundled directory contract into the RUNNING node over its loopback
/// client API (network PUT, same shape as `freenet_timeline_contract_put`).
/// First call per instance in this node run → full `subscribe: true` PUT;
/// later calls within the TTL → skipped (`skipped: true`, `wasm_bytes: 0`).
/// Fixed key, empty parameters.
#[tauri::command]
pub async fn freenet_directory_contract_put(app: AppHandle) -> serde_json::Value {
    #[cfg(not(entei_directory_contract_wasm))]
    {
        let reason = "entei_directory_contract.wasm was absent at build time; see crates/entei-freenet-directory-contract/wasm/README.md";
        report(
            &app,
            "directory_contract_not_bundled",
            serde_json::json!({ "contract_id": DIRECTORY_CONTRACT_ID, "reason": reason }),
        );
        serde_json::json!({
            "ok": false,
            "skipped": false,
            "contract_id": DIRECTORY_CONTRACT_ID,
            "wasm_bytes": 0,
            "error": reason,
        })
    }

    #[cfg(entei_directory_contract_wasm)]
    {
        let outcome = ensure_network_present(
            DIRECTORY_CONTRACT_WASM.to_vec(),
            Vec::new(),
            DIRECTORY_INITIAL_STATE.to_vec(),
            DIRECTORY_CONTRACT_ID,
        )
        .await;
        match outcome {
            Ok(full) => {
                let skipped = !full;
                let wasm_bytes = if full {
                    DIRECTORY_CONTRACT_WASM.len()
                } else {
                    0
                };
                report(
                    &app,
                    if skipped {
                        "directory_contract_already_subscribed"
                    } else {
                        "directory_contract_network_put"
                    },
                    serde_json::json!({ "contract_id": DIRECTORY_CONTRACT_ID }),
                );
                serde_json::json!({
                    "ok": true,
                    "skipped": skipped,
                    "contract_id": DIRECTORY_CONTRACT_ID,
                    "wasm_bytes": wasm_bytes,
                    "error": serde_json::Value::Null,
                })
            }
            Err(error) => {
                report(
                    &app,
                    "directory_contract_network_put_failed",
                    serde_json::json!({
                        "contract_id": DIRECTORY_CONTRACT_ID,
                        "error": error,
                        "wasm_bytes": DIRECTORY_CONTRACT_WASM.len(),
                    }),
                );
                serde_json::json!({
                    "ok": false,
                    "skipped": false,
                    "contract_id": DIRECTORY_CONTRACT_ID,
                    "wasm_bytes": DIRECTORY_CONTRACT_WASM.len(),
                    "error": error,
                })
            }
        }
    }
}

/// The chunk-label `parameters` for a timeline chunk contract:
/// `"YYYY-MM-DD HH:MM:SS.MS"` (23 ASCII bytes, e.g. `"2026-12-26 00:00:00.000"`).
///
/// Validation is the contract crate's own `is_valid_chunk_label` — the same
/// shape check `validate_state` / `update_state` apply — so a label accepted
/// here is one the contract accepts. Malformed labels are refused with `Err`
/// rather than truncated or normalized.
fn timeline_chunk_parameters(label: &str) -> Result<Vec<u8>, String> {
    if !entei_freenet_contract::is_valid_chunk_label(label.as_bytes()) {
        return Err("chunk label must be \"YYYY-MM-DD HH:MM:SS.MS\" (23 ASCII bytes)".to_string());
    }
    Ok(label.as_bytes().to_vec())
}

/// The timeline chunk contract instance id for chunk `parameters`
/// (`base58(BLAKE3(code_hash ‖ parameters))` via the node's own key type), or
/// `None` when the timeline WASM was not bundled at build time.
pub(crate) fn timeline_contract_id(parameters: &[u8]) -> Option<String> {
    #[cfg(entei_freenet_contract_wasm)]
    {
        use freenet_stdlib::prelude::{ContractCode, ContractInstanceId, Parameters};
        let code = ContractCode::from(TIMELINE_CONTRACT_WASM.to_vec());
        let id = ContractInstanceId::from_params_and_code(
            Parameters::from(parameters.to_vec()),
            code,
        );
        Some(id.to_string())
    }
    #[cfg(not(entei_freenet_contract_wasm))]
    {
        let _ = parameters;
        None
    }
}

/// The chunk contract instance id for a chunk label
/// (`"YYYY-MM-DD HH:MM:SS.MS"`).
///
/// Exists because JavaScript has no BLAKE3 nor the code hash of the WASM this
/// binary embeds: the web layer derives the chunk it publishes into by asking
/// this command. An invalid label or a missing WASM artifact is `Err`.
#[tauri::command]
pub fn freenet_timeline_chunk_contract_id(label: String) -> Result<String, String> {
    let parameters = timeline_chunk_parameters(&label)?;
    timeline_contract_id(&parameters)
        .ok_or_else(|| "timeline contract WASM was absent at build time".to_string())
}

/// True when `value` is a forward-compatible schema version: a JSON integer
/// `>= 1` within the JS safe-integer range (`<= 2^53 - 1`, the exact rule the
/// web parser's `isForwardCompatibleSchemaVersion` applies). `0`, negative,
/// fractional, non-number and missing values stay fail-closed.
///
/// Used ONLY by the host-side READ decoders ([`freenet_timeline_state_decode`],
/// [`freenet_timeline_board_state_decode`]). The contract WASM keeps its
/// write/validate rule `schema_version == 1` untouched (no rebuild, no contract
/// key rotation), while a rolled-back old client can still read a chunk/board
/// written by a newer generation (`schema_version: 2`, ...).
fn forward_compatible_schema_version(value: &serde_json::Value) -> bool {
    const JS_MAX_SAFE_INTEGER: i128 = 9_007_199_254_740_991;
    match value {
        serde_json::Value::Number(number) => {
            if let Some(unsigned) = number.as_u64() {
                unsigned >= 1 && i128::from(unsigned) <= JS_MAX_SAFE_INTEGER
            } else if let Some(signed) = number.as_i64() {
                signed >= 1 && i128::from(signed) <= JS_MAX_SAFE_INTEGER
            } else if let Some(float) = number.as_f64() {
                float.is_finite()
                    && float.fract() == 0.0
                    && (1.0..=JS_MAX_SAFE_INTEGER as f64).contains(&float)
            } else {
                false
            }
        }
        _ => false,
    }
}

/// False-closed error mapping for [`freenet_timeline_state_decode`]: keep the
/// structured `CHUNK_CAPACITY_EXCEEDED` marker intact so the web layer can
/// distinguish capacity overflow from malformed state.
fn timeline_state_decode_error(error: impl std::fmt::Display) -> String {
    let message = error.to_string();
    if message.contains(entei_freenet_contract::CAPACITY_EXCEEDED_CODE) {
        message
    } else {
        format!("timeline state could not be decoded: {message}")
    }
}

/// One decoded `EB2` block on the forward-compatible READ path: the raw
/// encoded block bytes (`tag ‖ u32be len ‖ payload`, for the canonical-order
/// guard) plus its validated records.
struct ForwardCompatibleBlock {
    bytes: Vec<u8>,
    records: Vec<entei_freenet_contract::TimelineRecord>,
}

/// Forward-compatible READ decoder for the chunk contract: accepts a future
/// `schema_version >= 1` while keeping every safety rule of the current
/// contract's `decode_state_canonical` / `stored_state_is_valid`.
///
/// The contract's own `decode_state_canonical` rejects any
/// `schema_version != 1`, so a rolled-back old client could not read a chunk
/// written by a newer generation (`schema_version: 2`, ...) — the bytes were
/// rejected here before the web parser (which already reads `>= 1`
/// forward-compatibly) ever saw them. This fallback never relaxes:
/// - stored cap 10 MiB, shared decompressed cap 128 MiB (bounded brotli);
/// - `EB2` framing only (same truncation / trailing-byte / block-count checks)
///   and `tag = 1` brotli blocks only (legacy `EB1`, plain JSON and `tag = 0`
///   stay rejected, exactly like the current generation contract);
/// - each block's `schema_version` must be a forward-compatible integer `>= 1`
///   (missing reads as `1` like serde's contract default, but an explicit
///   `"schema_version": null` is present and rejected); `records` must be an
///   array; every record must pass `record_is_valid` (canonical id, author
///   binding, Ed25519 signature); duplicate ids inside one block are rejected;
/// - the four `stored_state_is_valid` invariants are enforced by
///   [`validate_forward_compatible_blocks`] (see its guard/contract table);
/// - cross-block same-id records fold deterministically via the contract's own
///   `normalize_state`, which also applies the delete/purge pass, drops empty
///   parents and returns newest-first order at canonical `schema_version: 1`.
fn decode_state_forward_compatible(
    state: &[u8],
) -> Result<entei_freenet_contract::TimelineState, String> {
    use entei_freenet_contract as contract;
    let bad = |msg: &str| format!("timeline state could not be decoded: {msg}");
    if state.len() > contract::MAX_STATE_BYTES {
        return Err(format!(
            "{}: stored state exceeds MAX_STATE_BYTES (10 MiB)",
            contract::CAPACITY_EXCEEDED_CODE
        ));
    }
    if !state.starts_with(contract::STATE_MAGIC) {
        return Err(bad(
            "unrecognized state encoding (this contract accepts EB2 brotli blocks only)",
        ));
    }
    if state.len() < 7 {
        return Err(bad("EB2 state header is truncated"));
    }
    let count = u32::from_be_bytes([state[3], state[4], state[5], state[6]]) as usize;
    if count > (state.len() - 7) / 5 {
        return Err(bad("EB2 block count exceeds payload"));
    }
    let mut budget = contract::MAX_DECOMPRESSED_BYTES;
    let mut offset = 7usize;
    let mut blocks: Vec<ForwardCompatibleBlock> = Vec::with_capacity(count);
    for _ in 0..count {
        if offset + 5 > state.len() {
            return Err(bad("truncated EB2 block header"));
        }
        let block_start = offset;
        let tag = state[offset];
        let len = u32::from_be_bytes([
            state[offset + 1],
            state[offset + 2],
            state[offset + 3],
            state[offset + 4],
        ]) as usize;
        offset += 5;
        if len > state.len() - offset {
            return Err(bad("truncated EB2 block payload"));
        }
        let payload = &state[offset..offset + len];
        offset += len;
        if tag != contract::BLOCK_TAG_BROTLI {
            return Err(bad("unknown state block tag or RAW block"));
        }
        let json =
            entei_freenet_timeline_board_contract::brotli_decompress_bounded(payload, budget)
                .map_err(|error| {
                    let message = error.to_string();
                    if message.contains("MAX_DECOMPRESSED_BYTES") {
                        format!(
                            "{}: decompressed state exceeds MAX_DECOMPRESSED_BYTES (128 MiB)",
                            contract::CAPACITY_EXCEEDED_CODE
                        )
                    } else {
                        bad(&format!("brotli decompression failed: {message}"))
                    }
                })?;
        budget -= json.len();
        let records = parse_forward_compatible_block(&json)?;
        blocks.push(ForwardCompatibleBlock {
            bytes: state[block_start..offset].to_vec(),
            records,
        });
    }
    if offset != state.len() {
        return Err(bad("trailing bytes after EB2 blocks"));
    }
    validate_forward_compatible_blocks(&blocks)
}

/// The four `stored_state_is_valid` invariants on already-decoded blocks.
///
/// Guard ↔ contract correspondence table (`crates/entei-freenet-contract/src/lib.rs`
/// — the contract crate / WASM is NOT changed, the contract key does NOT
/// rotate):
///
/// | guard | contract (`stored_state_is_valid`, lib.rs:1645-1726) |
/// |---|---|
/// | 1. canonical block order: `blake3(encoded block bytes)` strictly ascending, encoded bytes as tie-break (identical blocks are NOT `Less` → rejected) | lib.rs:1688-1698 (`EB2 blocks are not in canonical order`) |
/// | 2. duplicate slot budget: `total_slots - unique <= unique.max(MAX_DUPLICATE_RECORD_SLOTS)` | lib.rs:1700-1703 (`excessive duplicate record slots in state`) |
/// | 3. every block keeps at least one RETAINED winning record (dead block rejected); winner order key = `record_signing_payload ‖ u32be(pubkey.len) ‖ pubkey` (content only, not sig bytes) | lib.rs:1704-1725 (`EB2 block has no retained winning record left (must be dropped)`, winner keys via `record_order_key` lib.rs:875-884) |
/// | 4. pending delete/purge marker cap: markers whose `parent` is absent `<= MAX_PENDING_MARKERS` | lib.rs:1673 + `check_pending_marker_cap` lib.rs:1781-1796 |
///
/// The retained / dropped / tombstoned sets are the same pure delete/purge
/// pass as `apply_deletes_detailed` (lib.rs:1140-1207), recomputed from the
/// public `delete_is_authorized` rule. Record validity and duplicate ids
/// inside one block were already enforced per block (lib.rs:1655-1672).
fn validate_forward_compatible_blocks(
    blocks: &[ForwardCompatibleBlock],
) -> Result<entei_freenet_contract::TimelineState, String> {
    use entei_freenet_contract as contract;
    let bad = |msg: &str| format!("timeline state could not be decoded: {msg}");

    // Guard 1 — canonical block order (contract lib.rs:1690-1698).
    for pair in blocks.windows(2) {
        let order = blake3::hash(&pair[0].bytes)
            .as_bytes()
            .cmp(blake3::hash(&pair[1].bytes).as_bytes())
            .then_with(|| pair[0].bytes.cmp(&pair[1].bytes));
        if order != std::cmp::Ordering::Less {
            return Err(bad("EB2 blocks are not in canonical order"));
        }
    }

    // Fold same-id records across blocks with the contract's own
    // `record_wins` (contract `fold_record`, lib.rs:1531-1539).
    let mut by_id: std::collections::BTreeMap<String, contract::TimelineRecord> =
        std::collections::BTreeMap::new();
    let mut total_slots: usize = 0;
    for block in blocks {
        for record in &block.records {
            total_slots += 1;
            match by_id.get(&record.id) {
                Some(existing) if !contract::record_wins(record, existing) => {}
                _ => {
                    by_id.insert(record.id.clone(), record.clone());
                }
            }
        }
    }

    // Guard 2 — duplicate slot redundancy budget (contract lib.rs:1700-1703).
    let duplicates = total_slots.saturating_sub(by_id.len());
    if duplicates > by_id.len().max(contract::MAX_DUPLICATE_RECORD_SLOTS) {
        return Err(bad("excessive duplicate record slots in state"));
    }

    // Guard 4 — pending delete/purge marker cap (contract lib.rs:1673 + 1781).
    let pending = by_id
        .values()
        .filter(|record| {
            matches!(
                record.kind,
                contract::RecordKind::Delete | contract::RecordKind::Purge
            ) && record
                .parent
                .as_deref()
                .map_or(true, |parent| !by_id.contains_key(parent))
        })
        .count();
    if pending > contract::MAX_PENDING_MARKERS {
        return Err(bad("too many pending delete/purge markers"));
    }

    // Guard 3 — every block keeps a RETAINED winning record. `retained` = ids
    // that are neither dropped (malicious marker) nor tombstoned (authorized
    // delete target), i.e. the `retained` set of `apply_deletes_detailed`
    // (contract lib.rs:1140-1207).
    let mut dropped: HashSet<String> = HashSet::new();
    let mut tombstoned: HashSet<String> = HashSet::new();
    for record in by_id.values() {
        if record.kind != contract::RecordKind::Delete {
            continue;
        }
        let Some(parent) = record.parent.as_deref() else {
            continue;
        };
        if let Some(target) = by_id.get(parent) {
            if !contract::delete_is_authorized(&target.author, record.author.as_str()) {
                dropped.insert(record.id.clone());
            } else if target.kind != contract::RecordKind::Delete {
                tombstoned.insert(parent.to_string());
            }
        }
    }
    for record in by_id.values() {
        if record.kind != contract::RecordKind::Purge {
            continue;
        }
        if dropped.contains(&record.id) || tombstoned.contains(&record.id) {
            continue;
        }
        let Some(parent) = record.parent.as_deref() else {
            continue;
        };
        match by_id.get(parent) {
            None => {}
            Some(target) if target.kind != contract::RecordKind::Delete => {
                dropped.insert(record.id.clone());
            }
            Some(target) => {
                if !contract::delete_is_authorized(&target.author, record.author.as_str()) {
                    dropped.insert(record.id.clone());
                }
            }
        }
    }
    let retained: HashSet<String> = by_id
        .keys()
        .filter(|id| !dropped.contains(*id) && !tombstoned.contains(*id))
        .cloned()
        .collect();
    // Winner order key = signing_payload ‖ u32be(pubkey.len) ‖ pubkey (contract
    // `record_order_key`, lib.rs:875-884; `push_len_prefixed` lib.rs:683-686).
    let order_key = |record: &contract::TimelineRecord| -> Vec<u8> {
        let mut buf = contract::record_signing_payload(record);
        let pubkey = record.pubkey.as_bytes();
        buf.extend_from_slice(&(pubkey.len() as u32).to_be_bytes());
        buf.extend_from_slice(pubkey);
        buf
    };
    let winner_keys: HashMap<String, Vec<u8>> = by_id
        .iter()
        .map(|(id, record)| (id.clone(), order_key(record)))
        .collect();
    for block in blocks {
        let has_winner = block.records.iter().any(|record| {
            retained.contains(&record.id)
                && winner_keys
                    .get(&record.id)
                    .map(|winner| winner == &order_key(record))
                    .unwrap_or(false)
        });
        if !has_winner {
            return Err(bad(
                "EB2 block has no retained winning record left (must be dropped)",
            ));
        }
    }

    contract::normalize_state(contract::TimelineState {
        schema_version: contract::SCHEMA_VERSION,
        records: by_id.into_values().collect(),
    })
    .map_err(timeline_state_decode_error)
}

/// Parse one `EB2` block's JSON envelope for the forward-compatible read path:
/// validates its `schema_version >= 1` (a missing key reads as `1`, an explicit
/// `"schema_version": null` is present and rejected), requires a `records`
/// array, rejects a duplicate id inside the block (like `stored_state_is_valid`)
/// and requires every record to pass `record_is_valid`. An empty `parent` is
/// normalized to `None` like the contract.
fn parse_forward_compatible_block(
    json: &[u8],
) -> Result<Vec<entei_freenet_contract::TimelineRecord>, String> {
    use entei_freenet_contract as contract;
    let bad = |msg: &str| format!("timeline state could not be decoded: {msg}");
    let mut map: serde_json::Map<String, serde_json::Value> =
        serde_json::from_slice(json).map_err(|error| bad(&format!("block JSON: {error}")))?;
    // Key-presence check: a missing key reads as the contract default (1), but
    // an explicit `null` is a present, invalid value and fails closed.
    if let Some(version) = map.get("schema_version") {
        if !forward_compatible_schema_version(version) {
            return Err(bad("unsupported schema_version in state block"));
        }
    }
    let records_value = map
        .remove("records")
        .ok_or_else(|| bad("state block has no records array"))?;
    let block_records: Vec<contract::TimelineRecord> = serde_json::from_value(records_value)
        .map_err(|error| bad(&format!("block JSON: {error}")))?;
    let mut seen_in_block: HashSet<String> = HashSet::with_capacity(block_records.len());
    let mut out: Vec<contract::TimelineRecord> = Vec::with_capacity(block_records.len());
    for mut record in block_records {
        if matches!(record.parent.as_deref(), Some("")) {
            record.parent = None;
        }
        if !seen_in_block.insert(record.id.clone()) {
            return Err(bad("duplicate record id inside one block"));
        }
        if !contract::record_is_valid(&record) {
            return Err(bad("invalid record in state"));
        }
        out.push(record);
    }
    Ok(out)
}

/// Decode a timeline chunk contract's stored state bytes to its JSON text.
///
/// The chunk contract stores `EB2` blocks (magic + brotli-compressed JSON
/// blocks) and browsers have no brotli decoder — so the web layer hands the raw
/// state bytes here (`{ state: number[] }`) and receives the decoded JSON
/// string. Decoding enforces the same fail-closed validation as the contract's
/// own `validate_state` (bounded decode — 10 MiB stored / 128 MiB decompressed
/// — schema_version >= 1 (forward-compatible READ), every record valid, no
/// duplicate ids inside a block, canonical block order, duplicate slot budget,
/// pending marker cap and no fully-dead block), then returns the canonical live
/// state (delete semantics applied: tombstoned targets and unauthorized delete
/// markers removed, empty parent → `None`, newest-first order) as
/// `TimelineState` JSON. Empty bytes / legacy `null` (never published) decode
/// to the empty timeline.
///
/// Forward compatibility: the current contract WASM stays `schema_version == 1`
/// for writes/validation (no rebuild, no key rotation); a state whose ONLY
/// canonical failure is a future `schema_version >= 1` is retried through
/// [`decode_state_forward_compatible`] with the same caps, record validation
/// and invariants, so a rolled-back old client never loses records written by a
/// newer generation. Every other canonical failure (corrupt EB2, non-canonical
/// block order, dead block, duplicate slot overflow, pending marker overflow,
/// invalid record, duplicate id, capacity overflow) returns the canonical
/// error untouched. `schema_version: 0`, `null`, negative, fractional,
/// non-integer, non-array `records`, invalid records and duplicate ids inside
/// one block stay fail-closed. Legacy `EB1` / plain JSON stay rejected (current
/// generation format).
///
/// NOTE: this is the CHUNK contract format (`{schema_version, records}`). The
/// Board's `{chunks}` state has its own command,
/// [`freenet_timeline_board_state_decode`] — feeding a Board state here fails
/// validation (no `records` field).
#[tauri::command]
pub fn freenet_timeline_state_decode(state: Vec<u8>) -> Result<String, String> {
    let normalized = match entei_freenet_contract::decode_state_canonical(&state) {
        Ok(normalized) => normalized,
        Err(error) => {
            let original = error.to_string();
            // Only a future-schema rejection may take the forward-compatible
            // path. Everything else (including capacity overflow) keeps the
            // contract's own error and its structured marker.
            if !original.contains("unsupported schema_version") {
                return Err(timeline_state_decode_error(error));
            }
            match decode_state_forward_compatible(&state) {
                Ok(normalized) => normalized,
                Err(forward_error) => {
                    return Err(format!(
                        "{forward_error} (decode_state_canonical: {original})"
                    ));
                }
            }
        }
    };
    serde_json::to_string(&normalized)
        .map_err(|error| format!("timeline state encode failed: {error}"))
}

/// Every RETIRED timeline contract instance id (migration sources), in one
/// place. The web migration reads this list instead of keeping its own copy,
/// so a future rotation only appends its new retired id to
/// [`RETIRED_TIMELINE_CONTRACT_IDS`] and the migration carries its records
/// forward automatically. Ids are never removed from the list: a fresh install
/// / new device must still be able to migrate from any older generation.
#[tauri::command]
pub fn freenet_retired_timeline_contract_ids() -> Vec<String> {
    RETIRED_TIMELINE_CONTRACT_IDS
        .iter()
        .map(|id| id.to_string())
        .collect()
}

/// Retired timeline CHUNK contract code hash whose `parameters` used the old
/// `T` date/time separator (`YYYY-MM-DDTHH:MM:SS.MS`) instead of a space.
const TIMELINE_CODE_HASH_T_SEPARATED: &str =
    "4279d244c4b17599e9b79e1d22be2b3439b0e5ea0e1008e23d0e17e270352032";
/// Retired timeline CHUNK contract code hash whose `parameters` was the bare
/// `YYYYMMDD` date (no hyphens, no time).
const TIMELINE_CODE_HASH_YYYYMMDD: &str =
    "939ba87054a17476f97f1ef669ca5e285b3d016b641875da538d35289a04478c";
/// Safety cap on the number of labels accepted by
/// `freenet_timeline_retired_ids_for_labels` (an oversized input is refused
/// fail-closed with an empty result).
const MAX_RETIRED_LABEL_QUERY: usize = 1024;

/// Derive the retired chunk contract instance ids for any set of past-day
/// labels from [`RETIRED_TIMELINE_CODE_HASHES`].
///
/// Every label is validated with the current chunk-label rules (invalid labels
/// are ignored fail-closed); inputs over [`MAX_RETIRED_LABEL_QUERY`] are
/// refused fail-closed. All nine retired generations are covered:
/// - seven space-separated generations use the label as-is;
/// - the old `T`-separated generation receives the label with the space at
///   index 10 replaced by `T`;
/// - the old `YYYYMMDD` generation receives the leading date with hyphens
///   removed.
/// Duplicate labels and duplicate derived ids are removed while preserving
/// first-seen order.
#[tauri::command]
pub fn freenet_timeline_retired_ids_for_labels(labels: Vec<String>) -> Vec<String> {
    if labels.len() > MAX_RETIRED_LABEL_QUERY {
        return Vec::new();
    }
    let mut seen_labels: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut seen_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut out = Vec::new();
    for label in labels {
        if !entei_freenet_contract::is_valid_chunk_label(label.as_bytes()) {
            continue;
        }
        if !seen_labels.insert(label.clone()) {
            continue;
        }
        let label_bytes = label.as_bytes();
        let t_separated: Vec<u8> = {
            let mut bytes = label_bytes.to_vec();
            if bytes.len() > 10 && bytes[10] == b' ' {
                bytes[10] = b'T';
            }
            bytes
        };
        let yyyymmdd: Vec<u8> = label_bytes
            .iter()
            .enumerate()
            .filter(|(i, _)| *i != 4 && *i != 7)
            .take(8)
            .map(|(_, b)| *b)
            .collect();
        for hash_hex in RETIRED_TIMELINE_CODE_HASHES {
            let Some(code_hash) = decode_code_hash_hex(hash_hex) else {
                continue;
            };
            let parameters: &[u8] = match *hash_hex {
                TIMELINE_CODE_HASH_T_SEPARATED => &t_separated,
                TIMELINE_CODE_HASH_YYYYMMDD => &yyyymmdd,
                _ => label_bytes,
            };
            let id = derive_instance_id_from_code_hash(&code_hash, parameters);
            if seen_ids.insert(id.clone()) {
                out.push(id);
            }
        }
    }
    out
}

/// Derive every retired profile contract instance id for `author_id` from
/// [`RETIRED_PROFILE_CODE_HASHES`].
///
/// `author_id` must decode to a 32-byte identity id; anything else yields an
/// empty list (fail-closed). Duplicate derived ids are removed while
/// preserving first-seen order.
#[tauri::command]
pub fn freenet_profile_retired_instance_ids(author_id: String) -> Vec<String> {
    let Some(parameters) = entei_freenet_profile_contract::base58_decode(&author_id) else {
        return Vec::new();
    };
    if parameters.len() != IDENTITY_ID_LEN {
        return Vec::new();
    }
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut out = Vec::new();
    for hash_hex in RETIRED_PROFILE_CODE_HASHES {
        let Some(code_hash) = decode_code_hash_hex(hash_hex) else {
            continue;
        };
        let id = derive_instance_id_from_code_hash(&code_hash, &parameters);
        if seen.insert(id.clone()) {
            out.push(id);
        }
    }
    out
}

/// Lenient decode of a RETIRED timeline contract's stored state bytes to its
/// `{schema_version: 1, records: [...]}` JSON text (retired-contract migration
/// only).
///
/// Unlike [`freenet_timeline_state_decode`] (which runs the CURRENT
/// generation's fail-closed `record_is_valid` on every record), this accepts a
/// retired generation's records: the signing domain and canonical id derivation
/// changed across generations, so an old generation's records would be
/// rejected by the current rules. Decode bounds stay fail-closed (stored ≤
/// 10 MiB, decompressed ≤ 128 MiB), delete/purge markers are KEPT (so a post
/// deleted in the retired state stays deleted after migration), and records
/// are deduplicated by id, newest-first.
#[tauri::command]
pub fn freenet_retired_timeline_state_records(state: Vec<u8>) -> Result<String, String> {
    let records = entei_freenet_contract::decode_retired_state_records(&state)
        .map_err(|error| format!("retired timeline state could not be decoded: {error}"))?;
    serde_json::to_string(&serde_json::json!({
        "schema_version": 1,
        "records": records,
    }))
    .map_err(|error| format!("retired timeline state encode failed: {error}"))
}

/// Whether one timeline record is valid under the CURRENT contract rules
/// (shape, canonical id, author derivation and the current signing domain) —
/// the single authority for the migration's "republish verbatim" test.
#[tauri::command]
pub fn freenet_timeline_record_is_valid(
    record: entei_freenet_contract::TimelineRecord,
) -> bool {
    entei_freenet_contract::record_is_valid(&record)
}

/// Encode timeline chunk records as an `EB2` delta payload (a block list of
/// brotli q5 blocks, records split into ~200 KB JSON chunks and compressed in
/// parallel on all cores by the native contract crate). The contract never
/// compresses: it decompresses the blocks only to validate them and appends
/// them verbatim, so building the delta here keeps the contract WASM small and
/// fast. Records that fail to serialize are refused fail-closed.
#[tauri::command]
pub fn freenet_timeline_delta_encode(
    records: Vec<entei_freenet_contract::TimelineRecord>,
) -> Result<Vec<u8>, String> {
    entei_freenet_contract::build_delta_bytes(&records).map_err(|error| {
        if entei_freenet_contract::is_capacity_exceeded_error(&error) {
            let message = error.to_string();
            if message.contains(entei_freenet_contract::CAPACITY_EXCEEDED_CODE) {
                message
            } else {
                format!(
                    "{}: {message}",
                    entei_freenet_contract::CAPACITY_EXCEEDED_CODE
                )
            }
        } else {
            format!("timeline delta encode failed: {error}")
        }
    })
}

/// Forward-compatible READ decoder for the Board contract: same bounds and
/// format rules as `parse_board` (stored cap checked by the caller, `EB1` +
/// bounded brotli JSON or legacy plain JSON accepted, `null` = unpublished),
/// except a present `schema_version` must be a forward-compatible integer
/// `>= 1` (a missing key reads as `1` like the contract's serde default; an
/// explicit `"schema_version": null` is present and rejected). `0`, negative,
/// fractional and non-number versions stay fail-closed.
///
/// `chunks` is validated strictly here (the old `parse_board` relied on the
/// web layer for this): every label must match the strict chunk-label format
/// (`YYYY-MM-DD HH:MM:SS.mmm` or `-<N>` branch, via the chunk contract's
/// `is_valid_chunk_label`), duplicates are rejected, and all labels must lie
/// on the same day (first 10 bytes `YYYY-MM-DD` equal — `board_is_valid`'s
/// date match needs the day `parameters`, which this IPC does not take, so
/// the self-consistency of the list is the strongest check available here).
/// The canonical output is always `schema_version: 1` (`BoardState::new`).
fn parse_board_forward_compatible(
    state: &[u8],
) -> Result<Option<entei_freenet_timeline_board_contract::BoardState>, String> {
    use entei_freenet_timeline_board_contract as board_contract;
    let bad = |msg: &str| format!("timeline board state could not be decoded: {msg}");
    if state.is_empty() {
        return Ok(None);
    }
    let json: std::borrow::Cow<'_, [u8]> = if state.starts_with(board_contract::COMPRESSED_MAGIC) {
        std::borrow::Cow::Owned(
            board_contract::brotli_decompress_bounded(
                &state[board_contract::COMPRESSED_MAGIC.len()..],
                board_contract::MAX_DECOMPRESSED_BYTES,
            )
            .map_err(|error| bad(&error.to_string()))?,
        )
    } else {
        std::borrow::Cow::Borrowed(state)
    };
    if json.len() > board_contract::MAX_DECOMPRESSED_BYTES {
        return Err(bad("state exceeds MAX_DECOMPRESSED_BYTES"));
    }
    let parsed: Option<serde_json::Map<String, serde_json::Value>> =
        serde_json::from_slice(&json).map_err(|error| bad(&error.to_string()))?;
    let Some(mut map) = parsed else {
        return Ok(None);
    };
    // Key-presence check: a missing key reads as the contract default (1), but
    // an explicit `null` is a present, invalid value and fails closed.
    if let Some(version) = map.get("schema_version") {
        if !forward_compatible_schema_version(version) {
            return Err(bad("unsupported schema_version"));
        }
    }
    let chunks_value = map.remove("chunks").ok_or_else(|| bad("missing chunks"))?;
    let chunks: Vec<String> = serde_json::from_value(chunks_value)
        .map_err(|error| bad(&error.to_string()))?;
    let mut seen: HashSet<&str> = HashSet::with_capacity(chunks.len());
    let mut day: Option<&str> = None;
    for label in &chunks {
        // Strict label format + real calendar date/time/branch (the same rule
        // the chunk contract applies to its parameters).
        if !entei_freenet_contract::is_valid_chunk_label(label.as_bytes()) {
            return Err(bad("invalid chunk label"));
        }
        let label_day = &label[..10];
        match day {
            None => day = Some(label_day),
            Some(existing) if existing != label_day => {
                return Err(bad("chunk labels span more than one day"));
            }
            _ => {}
        }
        if !seen.insert(label.as_str()) {
            return Err(bad("duplicate chunk label"));
        }
    }
    Ok(Some(board_contract::BoardState::new(chunks)))
}

/// Decode a Board contract's stored state bytes to its JSON text.
///
/// Same problem as the chunk state: the Board stores `b"EB1"` + brotli JSON
/// (legacy plain JSON accepted too) and browsers have no brotli decoder. The
/// web layer hands the raw board state bytes here (`{ state: number[] }`) and
/// receives `{"chunks":[...]}` (or `null` when the board was never published).
/// Enforced bounds: the stored bytes are rejected BEFORE parsing when they
/// exceed the board contract's own [`MAX_STATE_BYTES`] (10 MiB) — the same cap
/// `read_state` applies — and parsing bounds the decompressed JSON to
/// `MAX_DECOMPRESSED_BYTES` (128 MiB), failing closed on any undecodable
/// payload. (`read_state`'s `board_is_valid` needs the date `parameters`,
/// which this command does not take, so it is not run here.)
///
/// Forward compatibility: the contract WASM stays `schema_version == 1` for
/// writes/validation (no rebuild, no key rotation). Only a `parse_board`
/// failure caused by `unsupported schema_version` is retried through
/// [`parse_board_forward_compatible`], so a rolled-back old client never drops
/// a newer generation's chunks; every other failure keeps the original
/// `parse_board` error (and a failed forward retry concatenates both errors so
/// the original `parse_board` cause is never lost). `schema_version: 0` /
/// `null` / negative / fractional / non-integer stays fail-closed.
///
/// [`MAX_STATE_BYTES`]: entei_freenet_timeline_board_contract::MAX_STATE_BYTES
#[tauri::command]
pub fn freenet_timeline_board_state_decode(state: Vec<u8>) -> Result<String, String> {
    if state.len() > entei_freenet_timeline_board_contract::MAX_STATE_BYTES {
        return Err(format!(
            "timeline board state could not be decoded: stored state exceeds MAX_STATE_BYTES ({} MiB)",
            entei_freenet_timeline_board_contract::MAX_STATE_BYTES / (1024 * 1024)
        ));
    }
    let board = match entei_freenet_timeline_board_contract::parse_board(&state) {
        Ok(board) => board,
        Err(error) => {
            let original = error.to_string();
            // Only a schema-version rejection may take the forward-compatible
            // path; anything else keeps the original `parse_board` error.
            if !original.contains("unsupported schema_version") {
                return Err(format!(
                    "timeline board state could not be decoded: {original}"
                ));
            }
            match parse_board_forward_compatible(&state) {
                Ok(board) => board,
                Err(forward_error) => {
                    return Err(format!(
                        "{forward_error} (parse_board: {original})"
                    ));
                }
            }
        }
    };
    serde_json::to_string(&board)
        .map_err(|error| format!("timeline board state encode failed: {error}"))
}

/// Decode a profile contract's stored state bytes to its JSON text.
///
/// The profile stores `b"EB1"` + brotli JSON (legacy uncompressed JSON is
/// accepted too) and browsers have no brotli decoder. Enforced bounds: the raw
/// stored bytes must fit the contract's own [`MAX_STATE_BYTES`] (50 MiB) and
/// the decompressed JSON its [`MAX_DECOMPRESSED_BYTES`] (128 MiB), both checked
/// inside `parse_profile`/`decode_and_validate_profile_state`. Empty / `null`
/// decode to `null` (unpublished).
///
/// When `author_id` is given (Wave 2B call shape: `{ bytes, authorId }`), the
/// bytes are validated with the contract's own
/// `decode_and_validate_profile_state`, which runs the EXACT contract rules
/// (caps, pubkey→parameters binding, strict avatar base64/MIME checks and the
/// Ed25519 signature) before returning the state. The legacy call shape
/// `{ state }` (without `author_id`) keeps the previous parse-only behaviour so
/// the existing web caller continues to work until it switches.
/// Decode a 64/128-char hex string (either case) for the legacy profile
/// compatibility check. Canonical form is re-checked with the contract's own
/// lowercase `hex_encode`.
fn legacy_hex_decode(text: &str) -> Option<Vec<u8>> {
    if !text.is_ascii() || text.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(text.len() / 2);
    let bytes = text.as_bytes();
    for pair in bytes.chunks_exact(2) {
        let value = |b: u8| -> Option<u8> {
            match b {
                b'0'..=b'9' => Some(b - b'0'),
                b'a'..=b'f' => Some(b - b'a' + 10),
                b'A'..=b'F' => Some(b - b'A' + 10),
                _ => None,
            }
        };
        out.push((value(pair[0])? << 4) | value(pair[1])?);
    }
    Some(out)
}

/// Host-side compatibility decode for a RETIRED profile generation's state.
///
/// Only tried after the strict `decode_and_validate_profile_state` rejects the
/// bytes. The older profile contract generations (see
/// `RETIRED_PROFILE_CODE_HASHES`) predate the strict avatar/MIME pair rule:
/// they allowed `avatar: null` with a non-empty `avatar_mime` and stored
/// avatar MIME types outside today's `ALLOWED_AVATAR_MIMES`. Those states are
/// authentic owner-signed profiles and must stay readable so the web migration
/// can re-publish them to the current contract (without rotating any WASM).
///
/// Only the legacy avatar/MIME allowlist rule is relaxed here. Everything else
/// stays fail-closed: bytes must parse (EB1 / raw JSON / empty→`null`),
/// `history` must pass `history_is_valid`, the whole state must fit
/// `state_size_is_valid`, `avatar: Some(_)` requires a non-empty
/// `avatar_mime`, the `pubkey` must decode canonically and hash to
/// `parameters`, and the Ed25519 `SignatureSet` must verify EXACTLY over
/// [`entei_freenet_profile_contract::profile_state_payload`] under
/// `PROFILE_DOMAIN` / `REQUIRED_ALGS`. Forged, tampered or foreign-key data
/// still fails here, exactly like the strict validator.
fn legacy_profile_state_decode(
    data: &[u8],
    parameters: &[u8],
) -> Result<Option<entei_freenet_profile_contract::ProfileState>, String> {
    use entei_freenet_profile_contract as profile;
    use freenet_crypto::{SignatureSet, VerifyingKeySet};

    let Some(state) = profile::parse_profile(data)
        .map_err(|error| format!("profile state could not be decoded: {error}"))?
    else {
        return Ok(None);
    };
    if parameters.len() != profile::PARAMETERS_LEN {
        return Err("invalid parameters length".to_string());
    }
    if state.version == 0 {
        return Err("version must be >= 1".to_string());
    }
    if state.handle.trim().is_empty() || state.handle.len() > profile::MAX_HANDLE_BYTES {
        return Err("handle out of bounds".to_string());
    }
    if state.display_name.len() > profile::MAX_DISPLAY_NAME_BYTES {
        return Err("display_name out of bounds".to_string());
    }
    if state.bio.len() > profile::MAX_BIO_BYTES {
        return Err("bio out of bounds".to_string());
    }
    if !profile::history_is_valid(&state.history) {
        return Err("history is invalid".to_string());
    }
    if !profile::state_size_is_valid(&state) {
        return Err("state exceeds the size budget".to_string());
    }
    if state.avatar_mime.len() > profile::MAX_AVATAR_MIME_BYTES {
        return Err("avatar_mime out of bounds".to_string());
    }
    if state.avatar.is_some() && state.avatar_mime.is_empty() {
        return Err("avatar requires a non-empty avatar_mime".to_string());
    }
    if let Some(text) = state.avatar.as_deref() {
        if text.is_empty() || text.len() > profile::MAX_AVATAR_B64_BYTES {
            return Err("avatar out of bounds".to_string());
        }
        let Some(bytes) = profile::base64_decode(text) else {
            return Err("avatar base64 is not canonical".to_string());
        };
        if bytes.is_empty() || bytes.len() > profile::MAX_AVATAR_BYTES {
            return Err("avatar decoded size out of bounds".to_string());
        }
    }
    if state.pubkey.is_empty() || state.pubkey.len() > profile::MAX_PUBKEY_HEX_BYTES {
        return Err("pubkey out of bounds".to_string());
    }
    if state.sig.is_empty() || state.sig.len() > profile::MAX_SIG_HEX_BYTES {
        return Err("sig out of bounds".to_string());
    }
    let Some(pubkey_bytes) = legacy_hex_decode(&state.pubkey) else {
        return Err("pubkey is not hex".to_string());
    };
    let keys = VerifyingKeySet::from_bytes(&pubkey_bytes)
        .map_err(|_| "pubkey is not a valid key set".to_string())?;
    if profile::hex_encode(&keys.to_bytes()) != state.pubkey {
        return Err("pubkey is not canonical".to_string());
    }
    if !matches!(profile::identity_id_for_keys(&keys), Some(id) if &id[..] == parameters) {
        return Err("pubkey does not match author parameters".to_string());
    }
    let Some(sig_bytes) = legacy_hex_decode(&state.sig) else {
        return Err("sig is not hex".to_string());
    };
    let sigs = SignatureSet::from_bytes(&sig_bytes)
        .map_err(|_| "sig is not a valid signature set".to_string())?;
    if profile::hex_encode(&sigs.to_bytes()) != state.sig {
        return Err("sig is not canonical".to_string());
    }
    keys.verify_exact(
        profile::REQUIRED_ALGS,
        profile::PROFILE_DOMAIN,
        &profile::profile_state_payload(&state),
        &sigs,
    )
    .map_err(|error| format!("signature verification failed: {error}"))?;
    Ok(Some(state))
}

#[tauri::command]
pub fn freenet_profile_state_decode(
    bytes: Option<Vec<u8>>,
    author_id: Option<String>,
    state: Option<Vec<u8>>,
) -> Result<String, String> {
    if bytes.is_some() && state.is_some() {
        return Err(
            "profile state decode takes either `bytes` or legacy `state`, not both"
                .to_string(),
        );
    }
    let data = bytes.or(state).unwrap_or_default();
    if data.len() > entei_freenet_profile_contract::MAX_STATE_BYTES {
        return Err("profile state could not be decoded: stored state exceeds MAX_STATE_BYTES".to_string());
    }
    if let Some(author_id) = author_id {
        let parameters = entei_freenet_profile_contract::base58_decode(&author_id)
            .filter(|decoded| decoded.len() == IDENTITY_ID_LEN)
            .ok_or_else(|| {
                "profile state author_id must be a base58 32-byte identity id".to_string()
            })?;
        match entei_freenet_profile_contract::decode_and_validate_profile_state(&data, &parameters) {
            Ok(validated) => {
                return match validated {
                    None => Ok("null".to_string()),
                    Some(profile) => serde_json::to_string(&profile.state)
                        .map_err(|error| format!("profile state encode failed: {error}")),
                };
            }
            Err(strict_error) => {
                // Old profile generations are authentic but predate today's
                // strict avatar/MIME rules. The legacy path keeps the full
                // signature + pubkey→parameters + size checks and only relaxes
                // those legacy formatting rules; tampered/forged data still
                // fails closed.
                return match legacy_profile_state_decode(&data, &parameters) {
                    Ok(None) => Ok("null".to_string()),
                    Ok(Some(profile)) => serde_json::to_string(&profile)
                        .map_err(|error| format!("profile state encode failed: {error}")),
                    Err(legacy_error) => Err(format!(
                        "profile state failed validation: {strict_error}; legacy decode: {legacy_error}"
                    )),
                };
            }
        }
    }
    let parsed = entei_freenet_profile_contract::parse_profile(&data)
        .map_err(|error| format!("profile state could not be decoded: {error}"))?;
    serde_json::to_string(&parsed)
        .map_err(|error| format!("profile state encode failed: {error}"))
}

/// Decode a person bundle contract's stored state bytes to its JSON text.
/// Same EB1/brotli reason and bounds as [`freenet_profile_state_decode`].
#[tauri::command]
pub fn freenet_person_state_decode(state: Vec<u8>) -> Result<String, String> {
    if state.len() > entei_freenet_person_contract::MAX_STATE_BYTES {
        return Err("person state could not be decoded: stored state exceeds MAX_STATE_BYTES".to_string());
    }
    let parsed = entei_freenet_person_contract::parse_person_bundle(&state)
        .map_err(|error| format!("person state could not be decoded: {error}"))?;
    serde_json::to_string(&parsed)
        .map_err(|error| format!("person state encode failed: {error}"))
}

/// Decode a handle contract's stored state bytes to its JSON text.
/// Same EB1/brotli reason and bounds as [`freenet_profile_state_decode`].
#[tauri::command]
pub fn freenet_handle_state_decode(state: Vec<u8>) -> Result<String, String> {
    if state.len() > entei_freenet_handle_contract::MAX_STATE_BYTES {
        return Err("handle state could not be decoded: stored state exceeds MAX_STATE_BYTES".to_string());
    }
    let parsed = entei_freenet_handle_contract::parse_handle(&state)
        .map_err(|error| format!("handle state could not be decoded: {error}"))?;
    serde_json::to_string(&parsed)
        .map_err(|error| format!("handle state encode failed: {error}"))
}

/// Decode an identity backup contract's stored state bytes to its JSON text.
/// Same EB1/brotli reason and bounds as [`freenet_profile_state_decode`].
#[tauri::command]
pub fn freenet_identity_backup_state_decode(state: Vec<u8>) -> Result<String, String> {
    if state.len() > entei_freenet_identity_backup_contract::MAX_STATE_BYTES {
        return Err("identity backup state could not be decoded: stored state exceeds MAX_STATE_BYTES".to_string());
    }
    let parsed = entei_freenet_identity_backup_contract::parse_identity_backup(&state)
        .map_err(|error| format!("identity backup state could not be decoded: {error}"))?;
    serde_json::to_string(&parsed)
        .map_err(|error| format!("identity backup state encode failed: {error}"))
}

/// The network PUT for the timeline contract over the loopback client API.
/// First call per instance in this node run → full `subscribe: true` PUT;
/// later calls within the TTL → skipped (`skipped: true`, `wasm_bytes: 0`).
/// A new node run starts empty, so after a restart the full PUT is sent again.
#[cfg(entei_freenet_contract_wasm)]
async fn timeline_contract_put_over_ws(
    parameters: Vec<u8>,
    contract_id: &str,
) -> Result<TimelineNetworkPutOutcome, String> {
    let wasm_bytes = TIMELINE_CONTRACT_WASM.len();
    let full = ensure_network_present(
        TIMELINE_CONTRACT_WASM.to_vec(),
        parameters,
        TIMELINE_INITIAL_STATE.to_vec(),
        contract_id,
    )
    .await?;
    Ok(TimelineNetworkPutOutcome::Put {
        contract_id: contract_id.to_string(),
        wasm_bytes: if full { wasm_bytes } else { 0 },
        skipped: !full,
    })
}

/// The timeline Board contract instance id for a date's `parameters`
/// (`"YYYY-MM-DD"`), or `None` when the Board WASM was not bundled at build
/// time. Same per-parameters derivation as the profile/person instance ids:
/// `base58(BLAKE3(code_hash ‖ parameters))`.
pub(crate) fn timeline_board_contract_id(parameters: &[u8]) -> Option<String> {
    #[cfg(entei_timeline_board_contract_wasm)]
    {
        use freenet_stdlib::prelude::ContractCode;
        let code = ContractCode::from(TIMELINE_BOARD_CONTRACT_WASM.to_vec());
        let hash: [u8; IDENTITY_ID_LEN] = **code.hash();
        Some(entei_freenet_timeline_board_contract::board_instance_id(
            &hash, parameters,
        ))
    }
    #[cfg(not(entei_timeline_board_contract_wasm))]
    {
        let _ = parameters;
        None
    }
}

/// The Board contract `parameters` for a UTC date label (`"YYYY-MM-DD"`, 10
/// ASCII bytes, a real calendar date). Validation is the board contract
/// crate's own `parameters_are_valid`, so a date accepted here is one the
/// contract accepts.
fn timeline_board_parameters(date: &str) -> Result<Vec<u8>, String> {
    if !entei_freenet_timeline_board_contract::parameters_are_valid(date.as_bytes()) {
        return Err("date must be a UTC date \"YYYY-MM-DD\"".to_string());
    }
    Ok(date.as_bytes().to_vec())
}

/// The Board contract instance id for a UTC date label (`"YYYY-MM-DD"`).
///
/// Exists because JavaScript has no BLAKE3 nor the code hash of the WASM this
/// binary embeds: the web layer asks this to dial the right day's Board.
/// An invalid date or a missing WASM artifact is `Err`.
#[tauri::command]
pub fn freenet_timeline_board_contract_id(date: String) -> Result<String, String> {
    let parameters = timeline_board_parameters(&date)?;
    timeline_board_contract_id(&parameters)
        .ok_or_else(|| "timeline board contract WASM was absent at build time".to_string())
}

/// PUT one day's Board contract into the RUNNING node over its loopback client
/// API (network PUT, the same `ensure_network_present` path as the chunk and
/// directory contracts): first call per instance per node run → full
/// `subscribe: true` PUT; later calls within the TTL → skipped (`skipped: true`).
/// Returns the same JSON shape as `freenet_timeline_contract_put`.
#[tauri::command]
pub async fn freenet_timeline_board_contract_put(
    app: AppHandle,
    date: String,
) -> serde_json::Value {
    let parameters = match timeline_board_parameters(&date) {
        Ok(parameters) => parameters,
        Err(error) => {
            report(
                &app,
                "timeline_board_contract_put_invalid_date",
                serde_json::json!({ "error": error }),
            );
            return serde_json::json!({
                "ok": false,
                "skipped": false,
                "contract_id": serde_json::Value::Null,
                "wasm_bytes": 0,
                "error": error,
            });
        }
    };
    #[cfg(not(entei_timeline_board_contract_wasm))]
    {
        let _ = parameters;
        let reason = "entei_timeline_board_contract.wasm was absent at build time; see crates/entei-freenet-timeline-board-contract/wasm/README.md";
        report(
            &app,
            "timeline_board_contract_not_bundled",
            serde_json::json!({ "date": date, "reason": reason }),
        );
        serde_json::json!({
            "ok": false,
            "skipped": false,
            "contract_id": serde_json::Value::Null,
            "wasm_bytes": 0,
            "error": reason,
        })
    }

    #[cfg(entei_timeline_board_contract_wasm)]
    {
        let contract_id = match timeline_board_contract_id(&parameters) {
            Some(contract_id) => contract_id,
            None => {
                let reason = "timeline board contract id unavailable".to_string();
                report(
                    &app,
                    "timeline_board_contract_not_bundled",
                    serde_json::json!({ "date": date, "reason": reason }),
                );
                return serde_json::json!({
                    "ok": false,
                    "skipped": false,
                    "contract_id": serde_json::Value::Null,
                    "wasm_bytes": 0,
                    "error": reason,
                });
            }
        };
        match ensure_network_present(
            TIMELINE_BOARD_CONTRACT_WASM.to_vec(),
            parameters,
            TIMELINE_BOARD_INITIAL_STATE.to_vec(),
            &contract_id,
        )
        .await
        {
            Ok(full) => {
                let skipped = !full;
                let wasm_bytes = if full {
                    TIMELINE_BOARD_CONTRACT_WASM.len()
                } else {
                    0
                };
                report(
                    &app,
                    if skipped {
                        "timeline_board_contract_already_subscribed"
                    } else {
                        "timeline_board_contract_network_put"
                    },
                    serde_json::json!({ "contract_id": contract_id }),
                );
                serde_json::json!({
                    "ok": true,
                    "skipped": skipped,
                    "contract_id": contract_id,
                    "wasm_bytes": wasm_bytes,
                    "error": serde_json::Value::Null,
                })
            }
            Err(error) => {
                report(
                    &app,
                    "timeline_board_contract_network_put_failed",
                    serde_json::json!({
                        "contract_id": contract_id,
                        "error": error,
                        "wasm_bytes": TIMELINE_BOARD_CONTRACT_WASM.len(),
                    }),
                );
                serde_json::json!({
                    "ok": false,
                    "skipped": false,
                    "contract_id": contract_id,
                    "wasm_bytes": TIMELINE_BOARD_CONTRACT_WASM.len(),
                    "error": error,
                })
            }
        }
    }
}

/// Send one `ContractRequest::Update` (`Delta` carrying `payload`) for
/// `instance_id` over the loopback client API and wait for `UpdateResponse`.
/// The contract key is rebuilt from the bundled `wasm` + `parameters` and must
/// match `instance_id`, so an update can never be sent to a mismatched key.
/// Returns the node's state summary length.
async fn update_contract_delta_over_ws(
    wasm: &[u8],
    instance_id: &str,
    parameters: Vec<u8>,
    payload: &[u8],
) -> Result<usize, String> {
    use freenet_stdlib::client_api::{
        ClientRequest, ContractRequest, ContractResponse, HostResponse, WebApi,
    };
    use freenet_stdlib::prelude::{
        ContractCode, ContractKey, Parameters, StateDelta, UpdateData,
    };

    let code = ContractCode::from(wasm.to_vec());
    let key = ContractKey::from_params_and_code(Parameters::from(parameters), code);
    if key.id().to_string() != instance_id {
        return Err(format!(
            "contract key {} does not match instance id {instance_id}",
            key.id()
        ));
    }
    let connect = tokio_tungstenite::connect_async(node_ws_native_url());
    let Ok(Ok((stream, _))) = tokio::time::timeout(HOST_PROBE_TIMEOUT, connect).await else {
        return Err("node did not answer".to_string());
    };
    let mut api = WebApi::start(stream);
    let request = ClientRequest::ContractOp(ContractRequest::Update {
        key,
        data: UpdateData::Delta(StateDelta::from(payload.to_vec())),
    });
    if api.send(request).await.is_err() {
        close_web_api(&mut api).await;
        return Err("node did not accept the update".to_string());
    }
    let response = tokio::time::timeout(HOST_PUT_TIMEOUT, api.recv()).await;
    close_web_api(&mut api).await;
    match response {
        Ok(Ok(HostResponse::ContractResponse(
            ContractResponse::UpdateResponse { summary, .. },
        ))) => Ok(summary.as_ref().len()),
        Ok(Ok(other)) => Err(format!("unexpected node response to update: {other:?}")),
        Ok(Err(error)) => Err(format!("node answered with an error: {error}")),
        Err(_) => Err("node did not confirm the update".to_string()),
    }
}

/// Append chunk labels to one day's Board (a network `Update` delta).
///
/// `chunks` is the candidate list to add to the Board's set-union CRDT. It is
/// validated with the board contract's own `board_is_valid` BEFORE anything is
/// sent: every label must be a `YYYY-MM-DD HH:MM:SS.MS` on `date`, unique (any
/// order), and under the 10 MiB state cap.
/// The contract merges a `UpdateData::Delta` as an additive label-set union
/// (existing labels are never deleted, so concurrent appends converge without
/// the ordering dependency of a whole-state payload).
/// The Board is ensured present + subscribed first (full `subscribe: true` PUT
/// on the first call in this node run; later calls within the TTL skip it).
/// Returns the same JSON shape as the other network commands; never throws.
#[tauri::command]
pub async fn freenet_timeline_board_append_chunks(
    app: AppHandle,
    date: String,
    chunks: Vec<String>,
) -> serde_json::Value {
    let parameters = match timeline_board_parameters(&date) {
        Ok(parameters) => parameters,
        Err(error) => {
            report(
                &app,
                "timeline_board_append_invalid_date",
                serde_json::json!({ "error": error }),
            );
            return serde_json::json!({
                "ok": false,
                "contract_id": serde_json::Value::Null,
                "chunks": 0,
                "error": error,
            });
        }
    };
    let board = entei_freenet_timeline_board_contract::BoardState::new(chunks.clone());
    if !entei_freenet_timeline_board_contract::board_is_valid(&board, &parameters) {
        let error = format!(
            "chunks must be unique \"YYYY-MM-DD HH:MM:SS.MS\" labels on {date} within the state cap"
        );
        report(
            &app,
            "timeline_board_append_invalid_chunks",
            serde_json::json!({ "date": date, "error": error }),
        );
        return serde_json::json!({
            "ok": false,
            "contract_id": serde_json::Value::Null,
            "chunks": chunks.len(),
            "error": error,
        });
    }
    #[cfg(not(entei_timeline_board_contract_wasm))]
    {
        let reason = "entei_timeline_board_contract.wasm was absent at build time; see crates/entei-freenet-timeline-board-contract/wasm/README.md";
        report(
            &app,
            "timeline_board_contract_not_bundled",
            serde_json::json!({ "date": date, "reason": reason }),
        );
        serde_json::json!({
            "ok": false,
            "contract_id": serde_json::Value::Null,
            "chunks": chunks.len(),
            "error": reason,
        })
    }

    #[cfg(entei_timeline_board_contract_wasm)]
    {
        let contract_id = match timeline_board_contract_id(&parameters) {
            Some(contract_id) => contract_id,
            None => {
                let error = "timeline board contract id unavailable".to_string();
                report(
                    &app,
                    "timeline_board_contract_not_bundled",
                    serde_json::json!({ "date": date, "error": error }),
                );
                return serde_json::json!({
                    "ok": false,
                    "contract_id": serde_json::Value::Null,
                    "chunks": chunks.len(),
                    "error": error,
                });
            }
        };
        // Ensure the Board is hosted + subscribed before the update; the first
        // call in this node run carries the WASM (`subscribe: true`).
        let ensure_started = Instant::now();
        if let Err(error) = ensure_network_present(
            TIMELINE_BOARD_CONTRACT_WASM.to_vec(),
            parameters.clone(),
            TIMELINE_BOARD_INITIAL_STATE.to_vec(),
            &contract_id,
        )
        .await
        {
            let ensure_ms = ensure_started.elapsed().as_millis() as u64;
            report(
                &app,
                "timeline_board_contract_network_put_failed",
                serde_json::json!({
                    "contract_id": contract_id,
                    "error": error,
                    "ensure_ms": ensure_ms,
                    "wasm_bytes": TIMELINE_BOARD_CONTRACT_WASM.len(),
                }),
            );
            return serde_json::json!({
                "ok": false,
                "contract_id": contract_id,
                "chunks": chunks.len(),
                "error": error,
            });
        }
        let ensure_ms = ensure_started.elapsed().as_millis() as u64;
        // A delta payload is plain JSON (the contract's `parse_candidates` reads
        // candidate boards as JSON, not EB1); only the stored state is EB1.
        let payload = match serde_json::to_vec(&board) {
            Ok(payload) => payload,
            Err(error) => {
                let error = format!("board state encode failed: {error}");
                report(
                    &app,
                    "timeline_board_append_encode_failed",
                    serde_json::json!({ "contract_id": contract_id, "error": error }),
                );
                return serde_json::json!({
                    "ok": false,
                    "contract_id": contract_id,
                    "chunks": chunks.len(),
                    "error": error,
                });
            }
        };
        let update_started = Instant::now();
        match update_contract_delta_over_ws(
            TIMELINE_BOARD_CONTRACT_WASM,
            &contract_id,
            parameters,
            &payload,
        )
        .await
        {
            Ok(summary_bytes) => {
                let update_ms = update_started.elapsed().as_millis() as u64;
                report(
                    &app,
                    "timeline_board_chunks_appended",
                    serde_json::json!({
                        "contract_id": contract_id,
                        "chunks": chunks.len(),
                        "summary_bytes": summary_bytes,
                        "ensure_ms": ensure_ms,
                        "update_ms": update_ms,
                    }),
                );
                serde_json::json!({
                    "ok": true,
                    "contract_id": contract_id,
                    "chunks": chunks.len(),
                    "summary_bytes": summary_bytes,
                    "error": serde_json::Value::Null,
                })
            }
            Err(error) => {
                let update_ms = update_started.elapsed().as_millis() as u64;
                // A failed update may mean the node dropped the contract or
                // its subscription: forget the record so the next call
                // re-asserts presence through the GET-guarded path.
                forget_subscribed_instance(&contract_id);
                report(
                    &app,
                    "timeline_board_append_failed",
                    serde_json::json!({
                        "contract_id": contract_id,
                        "error": error,
                        "ensure_ms": ensure_ms,
                        "update_ms": update_ms,
                    }),
                );
                serde_json::json!({
                    "ok": false,
                    "contract_id": contract_id,
                    "chunks": chunks.len(),
                    "error": error,
                })
            }
        }
    }
}

/// Build the container + initial state for a contract PUT, refusing a key that
/// does not match the caller's expected instance id (a WASM/parameters mismatch
/// would host a contract nobody dials).
fn contract_put_parts(
    wasm: Vec<u8>,
    parameters: Vec<u8>,
    initial_state: Vec<u8>,
    instance_id: &str,
) -> Result<
    (
        freenet_stdlib::prelude::ContractContainer,
        freenet_stdlib::prelude::WrappedState,
    ),
    String,
> {
    use freenet_stdlib::prelude::{
        ContractCode, ContractContainer, ContractWasmAPIVersion, Parameters, WrappedContract,
        WrappedState,
    };

    let code = ContractCode::from(wasm);
    let container = ContractContainer::from(ContractWasmAPIVersion::V1(WrappedContract::new(
        std::sync::Arc::new(code),
        Parameters::from(parameters),
    )));
    let key = container.key().id().to_string();
    if key != instance_id {
        return Err(format!(
            "contract key {key} does not match instance id {instance_id}"
        ));
    }
    Ok((container, WrappedState::new(initial_state)))
}

/// The one PUT request shape every loopback network PUT in this module uses:
/// `subscribe: true` (the node registers a node-level subscription so the
/// contract stays on the ring and later publishes have a broadcast target),
/// never a blocking subscribe (the PUT reply must not wait on the subscription
/// op). Factored out so a test can pin those two flags.
fn contract_put_request(
    container: freenet_stdlib::prelude::ContractContainer,
    state: freenet_stdlib::prelude::WrappedState,
) -> freenet_stdlib::client_api::ClientRequest<'static> {
    use freenet_stdlib::client_api::{ClientRequest, ContractRequest};
    ClientRequest::ContractOp(ContractRequest::Put {
        contract: container,
        state,
        related_contracts: Default::default(),
        subscribe: true,
        blocking_subscribe: false,
    })
}

/// The profile contract instance id for a set of identity-id parameters, or
/// `None` when the profile WASM was not bundled at build time.
///
/// The instance id is `base58(BLAKE3(code_hash ‖ parameters))` — the derivation
/// the node performs in `ContractInstanceId::from_params_and_code`. It lives here
/// (not in the web layer) because JavaScript would need a blake3 dependency to
/// compute it, and because the code hash comes from the WASM this binary embeds.
pub(crate) fn profile_contract_id(parameters: &[u8]) -> Option<String> {
    #[cfg(entei_profile_contract_wasm)]
    {
        use freenet_stdlib::prelude::ContractCode;
        let code = ContractCode::from(PROFILE_CONTRACT_WASM.to_vec());
        // `CodeHash` derefs to `[u8; 32]`, so this copies the hash itself rather
        // than re-hashing anything.
        let hash: [u8; IDENTITY_ID_LEN] = **code.hash();
        Some(entei_freenet_profile_contract::profile_instance_id(
            &hash, parameters,
        ))
    }
    #[cfg(not(entei_profile_contract_wasm))]
    {
        let _ = parameters;
        None
    }
}

/// The person bundle contract instance id for a set of identity-id parameters,
/// or `None` when the person WASM was not bundled at build time.
///
/// Same per-identity derivation as [`profile_contract_id`]: the instance id is
/// `base58(BLAKE3(code_hash ‖ parameters))` with the owner's 32-byte identity id
/// as `parameters`. It lives here because JavaScript has neither blake3 nor the
/// code hash of the WASM this binary embeds.
pub(crate) fn person_contract_id(parameters: &[u8]) -> Option<String> {
    #[cfg(entei_person_contract_wasm)]
    {
        use freenet_stdlib::prelude::ContractCode;
        let code = ContractCode::from(PERSON_CONTRACT_WASM.to_vec());
        let hash: [u8; IDENTITY_ID_LEN] = **code.hash();
        Some(entei_freenet_person_contract::person_instance_id(
            &hash, parameters,
        ))
    }
    #[cfg(not(entei_person_contract_wasm))]
    {
        let _ = parameters;
        None
    }
}


/// The handle contract instance id for a canonical handle slug (`yosiakefas`),
/// or `None` when the handle WASM was not bundled at build time.
///
/// Same derivation as [`profile_contract_id`], but the parameters are the
/// handle bytes rather than an identity id — that is what makes the handle the
/// uniqueness key: one handle can only ever have one instance.
///
/// A non-canonical handle (`@x`, `Yosi`, `x_`) has no instance id: the contract
/// refuses those parameters in `validate_state`, so returning `None` keeps the
/// caller from dialing an instance that can never hold a valid state.
pub(crate) fn handle_contract_id(handle: &str) -> Option<String> {
    if !entei_freenet_handle_contract::handle_is_canonical(handle) {
        return None;
    }
    #[cfg(entei_handle_contract_wasm)]
    {
        use freenet_stdlib::prelude::ContractCode;
        let code = ContractCode::from(HANDLE_CONTRACT_WASM.to_vec());
        let hash: [u8; 32] = **code.hash();
        Some(entei_freenet_handle_contract::handle_instance_id(
            &hash,
            handle.as_bytes(),
        ))
    }
    #[cfg(not(entei_handle_contract_wasm))]
    {
        None
    }
}

/// The bundled handle contract WASM bytes, or `None` when it was not embedded
/// at build time.
///
/// The web layer needs the code to PUT a fresh handle instance (a PUT carries
/// the contract code, not just its hash). It never travels as a hash alone.
pub(crate) fn handle_contract_wasm() -> Option<&'static [u8]> {
    #[cfg(entei_handle_contract_wasm)]
    {
        Some(HANDLE_CONTRACT_WASM)
    }
    #[cfg(not(entei_handle_contract_wasm))]
    {
        None
    }
}

/// The identity backup contract instance id for a normalized Discord user id,
/// or `None` when the backup WASM was not bundled at build time.
///
/// Same derivation as [`handle_contract_id`], but the parameters are the Discord
/// id bytes: one Discord account = one backup instance. A non-canonical id
/// (empty, leading zero, non-digits, over 32 bytes) has no instance id — the
/// contract refuses those parameters in `validate_state`.
pub(crate) fn identity_backup_contract_id(discord_id: &str) -> Option<String> {
    if !entei_freenet_identity_backup_contract::discord_id_is_canonical(discord_id) {
        return None;
    }
    #[cfg(entei_identity_backup_contract_wasm)]
    {
        use freenet_stdlib::prelude::ContractCode;
        let code = ContractCode::from(IDENTITY_BACKUP_CONTRACT_WASM.to_vec());
        let hash: [u8; 32] = **code.hash();
        Some(entei_freenet_identity_backup_contract::identity_backup_instance_id(
            &hash,
            discord_id.as_bytes(),
        ))
    }
    #[cfg(not(entei_identity_backup_contract_wasm))]
    {
        None
    }
}

/// The bundled identity backup contract WASM bytes, or `None` when it was not
/// embedded at build time. The web layer needs the code to PUT a fresh backup
/// instance.
pub(crate) fn identity_backup_contract_wasm() -> Option<&'static [u8]> {
    #[cfg(entei_identity_backup_contract_wasm)]
    {
        Some(IDENTITY_BACKUP_CONTRACT_WASM)
    }
    #[cfg(not(entei_identity_backup_contract_wasm))]
    {
        None
    }
}

/// PUT this device's profile contract into the node unless it is already hosted.
///
/// Unlike the timeline, the profile instance id depends on `parameters` (the
/// owner's identity id), so it is derived here instead of pinned — and it can
/// only be derived once an identity file exists. The initial state is `null`
/// ("nothing published yet"); the first signed update replaces it.
async fn host_profile_contract(app: &AppHandle, executor: &mut freenet::local_node::Executor) {
    #[cfg(not(entei_profile_contract_wasm))]
    {
        let _ = executor;
        report(
            app,
            "profile_contract_not_bundled",
            serde_json::json!({
                "reason": "entei_profile_contract.wasm was absent at build time; see crates/entei-freenet-profile-contract/wasm/README.md",
            }),
        );
    }

    #[cfg(entei_profile_contract_wasm)]
    {
        let Some(author_id) = crate::freenet_identity::author_id_from_disk(app) else {
            // No identity yet (fresh install, or a corrupt/unreadable file):
            // there is nothing to host, and this is not a failure.
            report(
                app,
                "profile_contract_no_identity",
                serde_json::json!({}),
            );
            return;
        };
        let parameters = match entei_freenet_profile_contract::base58_decode(&author_id) {
            Some(bytes) if bytes.len() == IDENTITY_ID_LEN => bytes,
            _ => {
                report(
                    app,
                    "profile_contract_author_id_invalid",
                    serde_json::json!({ "author_id": author_id }),
                );
                return;
            }
        };
        let Some(instance_id) = profile_contract_id(&parameters) else {
            report(
                app,
                "profile_contract_not_bundled",
                serde_json::json!({}),
            );
            return;
        };

        match freenet::local_node::contract_is_hosted(executor, &instance_id).await {
            Ok(true) => report(
                app,
                "profile_contract_present",
                serde_json::json!({ "contract_id": instance_id }),
            ),
            Ok(false) => {
                match freenet::local_node::put_contract_with_params(
                    executor,
                    PROFILE_CONTRACT_WASM.to_vec(),
                    parameters,
                    PROFILE_INITIAL_STATE.to_vec(),
                )
                .await
                {
                    Ok(key) => {
                        let hosted = key.id().to_string();
                        report(
                            app,
                            "profile_contract_put",
                            serde_json::json!({
                                "contract_id": hosted,
                                "expected": instance_id,
                                "wasm_bytes": PROFILE_CONTRACT_WASM.len(),
                            }),
                        );
                        if hosted != instance_id {
                            report(
                                app,
                                "profile_contract_key_mismatch",
                                serde_json::json!({
                                    "hosted": hosted,
                                    "expected": instance_id,
                                    "hint": "rebuild crates/entei-freenet-profile-contract/wasm/entei_profile_contract.wasm",
                                }),
                            );
                        }
                    }
                    Err(error) => report(
                        app,
                        "profile_contract_put_failed",
                        serde_json::json!({
                            "contract_id": instance_id,
                            "error": error,
                            "wasm_bytes": PROFILE_CONTRACT_WASM.len(),
                        }),
                    ),
                }
            }
            Err(error) => report(
                app,
                "profile_contract_probe_failed",
                serde_json::json!({ "contract_id": instance_id, "error": error }),
            ),
        }
    }
}

/// PUT this device's person bundle contract into the node unless it is already
/// hosted.
///
/// Mirrors [`host_profile_contract`]: the instance id depends on `parameters`
/// (the owner's 32-byte identity id), so it can only be derived once an
/// identity file exists. The initial state is `null` ("nothing published
/// yet"); the first signed whole-box update replaces it.
async fn host_person_contract(app: &AppHandle, executor: &mut freenet::local_node::Executor) {
    #[cfg(not(entei_person_contract_wasm))]
    {
        let _ = executor;
        report(
            app,
            "person_contract_not_bundled",
            serde_json::json!({
                "reason": "entei_person_contract.wasm was absent at build time; see crates/entei-freenet-person-contract/wasm/README.md",
            }),
        );
    }

    #[cfg(entei_person_contract_wasm)]
    {
        let Some(author_id) = crate::freenet_identity::author_id_from_disk(app) else {
            // No identity yet (fresh install, or a corrupt/unreadable file):
            // there is nothing to host, and this is not a failure.
            report(app, "person_contract_no_identity", serde_json::json!({}));
            return;
        };
        let parameters = match entei_freenet_person_contract::base58_decode(&author_id) {
            Some(bytes) if bytes.len() == IDENTITY_ID_LEN => bytes,
            _ => {
                report(
                    app,
                    "person_contract_author_id_invalid",
                    serde_json::json!({ "author_id": author_id }),
                );
                return;
            }
        };
        let Some(instance_id) = person_contract_id(&parameters) else {
            report(app, "person_contract_not_bundled", serde_json::json!({}));
            return;
        };

        match freenet::local_node::contract_is_hosted(executor, &instance_id).await {
            Ok(true) => report(
                app,
                "person_contract_present",
                serde_json::json!({ "contract_id": instance_id }),
            ),
            Ok(false) => {
                match freenet::local_node::put_contract_with_params(
                    executor,
                    PERSON_CONTRACT_WASM.to_vec(),
                    parameters,
                    PERSON_INITIAL_STATE.to_vec(),
                )
                .await
                {
                    Ok(key) => {
                        let hosted = key.id().to_string();
                        report(
                            app,
                            "person_contract_put",
                            serde_json::json!({
                                "contract_id": hosted,
                                "expected": instance_id,
                                "wasm_bytes": PERSON_CONTRACT_WASM.len(),
                            }),
                        );
                        if hosted != instance_id {
                            report(
                                app,
                                "person_contract_key_mismatch",
                                serde_json::json!({
                                    "hosted": hosted,
                                    "expected": instance_id,
                                    "hint": "rebuild crates/entei-freenet-person-contract/wasm/entei_person_contract.wasm",
                                }),
                            );
                        }
                    }
                    Err(error) => report(
                        app,
                        "person_contract_put_failed",
                        serde_json::json!({
                            "contract_id": instance_id,
                            "error": error,
                            "wasm_bytes": PERSON_CONTRACT_WASM.len(),
                        }),
                    ),
                }
            }
            Err(error) => report(
                app,
                "person_contract_probe_failed",
                serde_json::json!({ "contract_id": instance_id, "error": error }),
            ),
        }
    }
}

/// One per-identity contract instance this device hosts in its own node.
struct IdentityContractPlan {
    /// `"profile"` or `"person"` — names the instance in the command reply.
    kind: &'static str,
    instance_id: String,
    wasm: &'static [u8],
    parameters: Vec<u8>,
    initial_state: &'static [u8],
}

/// Plan for hosting the per-identity contracts (profile + person box) of the
/// device identity `author_id`: both are keyed by the same 32-byte identity id
/// as `parameters`, and both start from `null` ("nothing published yet").
fn identity_contract_plan(author_id: &str) -> Result<Vec<IdentityContractPlan>, String> {
    let parameters = entei_freenet_person_contract::base58_decode(author_id)
        .filter(|bytes| bytes.len() == IDENTITY_ID_LEN)
        .ok_or_else(|| "author id is not a 32-byte base58 identity id".to_string())?;
    let mut plan = Vec::new();
    #[cfg(entei_profile_contract_wasm)]
    {
        let instance_id = profile_contract_id(&parameters)
            .ok_or_else(|| "profile contract id unavailable".to_string())?;
        plan.push(IdentityContractPlan {
            kind: "profile",
            instance_id,
            wasm: PROFILE_CONTRACT_WASM,
            parameters: parameters.clone(),
            initial_state: PROFILE_INITIAL_STATE,
        });
    }
    #[cfg(entei_person_contract_wasm)]
    {
        let instance_id = person_contract_id(&parameters)
            .ok_or_else(|| "person contract id unavailable".to_string())?;
        plan.push(IdentityContractPlan {
            kind: "person",
            instance_id,
            wasm: PERSON_CONTRACT_WASM,
            parameters: parameters.clone(),
            initial_state: PERSON_INITIAL_STATE,
        });
    }
    #[cfg(not(all(entei_profile_contract_wasm, entei_person_contract_wasm)))]
    {
        let _ = &parameters;
    }
    Ok(plan)
}

/// How long one PUT over the loopback client API may take before the fallback
/// GET probe decides whether the node stored the contract anyway.
const HOST_PUT_TIMEOUT: Duration = Duration::from_secs(30);
/// Connect + single request/response bound for the hosting probes.
const HOST_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// Whether the running node at `url` already hosts `instance_id` (a GET probe).
async fn node_instance_is_hosted_at(url: &str, instance_id: &str) -> Result<bool, String> {
    match get_contract_state_over_ws_at(url, instance_id).await? {
        Some(_) => Ok(true),
        None => Ok(false),
    }
}

/// PUT one contract instance into the RUNNING node over its loopback client API
/// (the same WebSocket path the web layer uses for the handle/backup PUTs).
///
/// On the network node this is a real NETWORK PUT: the node distributes the
/// contract and its code to the ring, not just into its own store. The PUT
/// carries `subscribe: true` so the node also registers a node-level
/// subscription to the contract — that is what keeps the instance on the ring
/// and gives later publishes a broadcast target. Failure reasons are the
/// caller's to report; this only knows the wire.
async fn put_contract_over_ws_at(
    url: &str,
    wasm: Vec<u8>,
    parameters: Vec<u8>,
    initial_state: Vec<u8>,
    instance_id: &str,
) -> Result<(), String> {
    use freenet_stdlib::client_api::{ContractResponse, HostResponse, WebApi};

    let (container, state) = contract_put_parts(wasm, parameters, initial_state, instance_id)?;
    let connect = tokio_tungstenite::connect_async(url);
    let Ok(Ok((stream, _))) = tokio::time::timeout(HOST_PROBE_TIMEOUT, connect).await else {
        return Err("node did not answer".to_string());
    };
    let mut api = WebApi::start(stream);
    let request = contract_put_request(container, state);
    if api.send(request).await.is_err() {
        close_web_api(&mut api).await;
        return Err("node did not accept the PUT".to_string());
    }
    let response = tokio::time::timeout(HOST_PUT_TIMEOUT, api.recv()).await;
    close_web_api(&mut api).await;
    if let Ok(Ok(HostResponse::ContractResponse(ContractResponse::PutResponse { .. }))) = response {
        return Ok(());
    }
    // The node may store the contract yet answer after the timeout (measured by
    // the web layer's handle PUT). Confirm with a GET before reporting failure.
    match node_instance_is_hosted_at(url, instance_id).await {
        Ok(true) => Ok(()),
        _ => Err("node did not confirm the PUT".to_string()),
    }
}

/// The per-identity network host path used to have its own name; the shared
/// [`ensure_network_present`] now handles GET-guarded PUT for all kinds.

/// How long a recorded subscription is trusted without re-checking. Within
/// the TTL consecutive calls skip the network round trip (0 ms); after it the
/// instance is re-asserted through the GET-guarded path, so a long-lived node
/// that lost a subscription still self-heals (and a board-append failure
/// forgets the entry immediately).
const SUBSCRIBED_INSTANCE_TTL: Duration = Duration::from_secs(300);

/// Instances this NODE RUN has already PUT/subscribed on the running node
/// (with the time it was confirmed). Cleared on node-run entry AND exit (via
/// [`SubscriptionResetGuard`]) and entries expire after
/// [`SUBSCRIBED_INSTANCE_TTL`].
fn subscribed_instances() -> &'static Mutex<HashMap<String, Instant>> {
    static SUBSCRIBED: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    SUBSCRIBED.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Whether a recorded confirmation is still within the TTL.
fn subscription_is_fresh(recorded_at: Instant, now: Instant) -> bool {
    now.saturating_duration_since(recorded_at) < SUBSCRIBED_INSTANCE_TTL
}

/// `true` when this node run has not confirmed a subscription for
/// `instance_id` within the TTL (so the next call must run the GET-guarded
/// path). An expired record is dropped so the next call re-asserts presence.
fn needs_full_network_put(instance_id: &str) -> bool {
    let now = Instant::now();
    let mut guard = subscribed_instances()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    match guard.get(instance_id).copied() {
        Some(recorded_at) if subscription_is_fresh(recorded_at, now) => false,
        Some(_) => {
            guard.remove(instance_id);
            true
        }
        None => true,
    }
}

/// Record a confirmed subscription for `instance_id` at `recorded_at`.
fn mark_network_put_subscribed_at(instance_id: &str, recorded_at: Instant) {
    subscribed_instances()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .insert(instance_id.to_string(), recorded_at);
}

/// Record a confirmed subscription for `instance_id` now.
fn mark_network_put_subscribed(instance_id: &str) {
    mark_network_put_subscribed_at(instance_id, Instant::now());
}

fn forget_subscribed_instance(instance_id: &str) {
    subscribed_instances()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .remove(instance_id);
}

/// Clear every recorded subscription (a new node run starts unsubscribed).
fn reset_subscribed_instances() {
    subscribed_instances()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .clear();
}

/// Clears the subscription registry on every exit path (Ok/Err) of [`run`],
/// so the window right after a node stops never leaves stale records behind.
struct SubscriptionResetGuard;

impl Drop for SubscriptionResetGuard {
    fn drop(&mut self) {
        reset_subscribed_instances();
    }
}

/// Per-instance locks serializing `ensure_network_present` for the SAME
/// contract id, without letting a 30 s timeout on one contract block PUTs or
/// subscribes for other contracts. The map itself is only held briefly to
/// look up/insert the `Arc<tokio::sync::Mutex<()>>`; the async lock is taken
/// after the std mutex is released.
fn network_host_locks() -> &'static Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn network_host_lock_for(instance_id: &str) -> Arc<tokio::sync::Mutex<()>> {
    let mut map = network_host_locks()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    if let Some(lock) = map.get(instance_id) {
        return Arc::clone(lock);
    }
    // Prune entries no caller holds any more. A caller that is currently
    // awaiting or holding the async mutex keeps its own `Arc`, so its entry has
    // strong_count > 1 and is never removed (same-key mutual exclusion stays
    // intact). The map lock is held for this whole check+insert, so no other
    // thread can race the prune.
    map.retain(|_, lock| Arc::strong_count(lock) > 1);
    let lock = Arc::new(tokio::sync::Mutex::new(()));
    map.insert(instance_id.to_string(), Arc::clone(&lock));
    lock
}

/// Record the outcome of a full PUT attempt: ONLY success records the instance;
/// a failed PUT never does (so the next call retries the full PUT).
fn record_full_put_result(instance_id: &str, succeeded: bool) {
    if succeeded {
        mark_network_put_subscribed(instance_id);
    } else {
        forget_subscribed_instance(instance_id);
    }
}

/// The client-API request used when a GET finds an already-hosted contract:
/// it re-registers the node-level subscription WITHOUT transferring the WASM
/// bytes.
fn contract_subscribe_request(
    key: freenet_stdlib::prelude::ContractInstanceId,
) -> freenet_stdlib::client_api::ClientRequest<'static> {
    use freenet_stdlib::client_api::{ClientRequest, ContractRequest};
    ClientRequest::ContractOp(ContractRequest::Subscribe {
        key,
        summary: None,
    })
}

/// Send a lightweight `ContractRequest::Subscribe` for `instance_id` over the
/// client API at `url` (no WASM bytes). Returns `Ok(())` only when the node
/// answers `SubscribeResponse { subscribed: true }`.
async fn subscribe_contract_over_ws_at(url: &str, instance_id: &str) -> Result<(), String> {
    use freenet_stdlib::client_api::{ContractResponse, HostResponse, WebApi};
    use freenet_stdlib::prelude::ContractInstanceId;

    let id: ContractInstanceId = instance_id
        .parse()
        .map_err(|error| format!("invalid instance id: {error}"))?;
    let connect = tokio_tungstenite::connect_async(url);
    let Ok(Ok((stream, _))) = tokio::time::timeout(HOST_PROBE_TIMEOUT, connect).await else {
        return Err("node did not answer".to_string());
    };
    let mut api = WebApi::start(stream);
    if api
        .send(contract_subscribe_request(id))
        .await
        .is_err()
    {
        close_web_api(&mut api).await;
        return Err("node did not accept the subscribe".to_string());
    }
    let response = tokio::time::timeout(HOST_PUT_TIMEOUT, api.recv()).await;
    close_web_api(&mut api).await;
    match response {
        Ok(Ok(HostResponse::ContractResponse(
            ContractResponse::SubscribeResponse {
                subscribed: true, ..
            },
        ))) => Ok(()),
        Ok(Ok(other)) => Err(format!("unexpected node response to subscribe: {other:?}")),
        Ok(Err(error)) => Err(format!("node answered with an error: {error}")),
        Err(_) => Err("node did not confirm the subscribe".to_string()),
    }
}

/// Ensure `instance_id` is distributed + subscribed on the running node.
///
/// First call for an instance in this node run → check via GET whether the
/// contract ALREADY exists. ONLY an explicit `NotFound` sends the initial-state
/// `subscribe: true` PUT (carrying the WASM bytes). If GET returns an existing
/// state or any transport/timeout error, the initial PUT is NEVER sent: the
/// existing state is protected from being overwritten by a cold initial state,
/// and the caller gets a subscribe retry or an error instead. Later calls in
/// the same node run → no extra network round trip: the node already holds the
/// subscription (the registry is cleared when a new node run starts).
/// Calls for the SAME instance id are serialized by its per-instance lock so
/// concurrent callers cannot double-PUT, while different instances proceed in
/// parallel. Returns `Ok(true)` when a full PUT ran, `Ok(false)` when the
/// instance was already present/subscribed.
async fn ensure_network_present(
    wasm: Vec<u8>,
    parameters: Vec<u8>,
    initial_state: Vec<u8>,
    instance_id: &str,
) -> Result<bool, String> {
    ensure_network_present_at(
        &node_ws_native_url(),
        wasm,
        parameters,
        initial_state,
        instance_id,
    )
    .await
}

/// [`ensure_network_present`] against an explicit client-API URL (used by the
/// real-local-node E2E test to bind an ephemeral port without touching the
/// process-global loopback URL).
///
/// NOTE: the GET→PUT presence check is not atomic with respect to an external
/// WebSocket client that writes the same contract concurrently: the node has no
/// conditional (compare-and-put) PUT, so that TOCTOU window remains. Initial
/// publishes should therefore also go through the Rust path (or coordinate),
/// and this guard is the last line of defense against a cold initial-state PUT
/// overwriting an existing state.
async fn ensure_network_present_at(
    url: &str,
    wasm: Vec<u8>,
    parameters: Vec<u8>,
    initial_state: Vec<u8>,
    instance_id: &str,
) -> Result<bool, String> {
    let host_lock = network_host_lock_for(instance_id);
    let _host_guard = host_lock.lock().await;
    if !needs_full_network_put(instance_id) {
        // Already confirmed hosted + subscribed on THIS node run (the full
        // `subscribe: true` PUT or the GET-guarded subscribe ran earlier).
        // A `ContractRequest::Subscribe` drives a full network SUBSCRIBE op
        // (round trips, retries, body fetch) before SubscribeResponse, so
        // re-sending it on every append/put added multi-second latency for a
        // subscription the node already holds. The registry is cleared when a
        // new node starts, so a restarted node still re-asserts every contract.
        return Ok(false);
    }
    ensure_network_present_get_guarded_at(
        url,
        wasm,
        parameters,
        initial_state,
        instance_id,
    )
    .await
}

/// Decision for the GET-first presence guard: ONLY `Ok(None)` (explicit
/// `NotFound`) may send the initial-state PUT; an existing state subscribes
/// only; any transport/error result fails closed.
#[derive(Debug, PartialEq, Eq)]
enum PresenceGuardAction {
    PutInitial,
    SubscribeOnly,
    FailClosed,
}

fn presence_guard_action(get_result: &Result<Option<Vec<u8>>, String>) -> PresenceGuardAction {
    match get_result {
        Ok(Some(_)) => PresenceGuardAction::SubscribeOnly,
        Ok(None) => PresenceGuardAction::PutInitial,
        Err(_) => PresenceGuardAction::FailClosed,
    }
}

/// GET-first presence check before any initial-state PUT. `Ok(None)` means the
/// node explicitly answered `NotFound` (safe to send the cold initial state);
/// `Ok(Some(_))` means the contract exists and must be subscribed without
/// touching its state; `Err` is a transport/timeout/error and fails closed.
async fn ensure_network_present_get_guarded_at(
    url: &str,
    wasm: Vec<u8>,
    parameters: Vec<u8>,
    initial_state: Vec<u8>,
    instance_id: &str,
) -> Result<bool, String> {
    let get_result = get_contract_state_over_ws_at(url, instance_id).await;
    match presence_guard_action(&get_result) {
        PresenceGuardAction::SubscribeOnly => {
            match subscribe_contract_over_ws_at(url, instance_id).await {
                Ok(()) => {
                    mark_network_put_subscribed(instance_id);
                    Ok(false)
                }
                Err(error) => Err(format!(
                    "contract exists but subscribe failed (initial state PUT suppressed): {error}"
                )),
            }
        }
        PresenceGuardAction::PutInitial => {
            let result = put_contract_over_ws_at(
                url,
                wasm,
                parameters,
                initial_state,
                instance_id,
            )
            .await;
            record_full_put_result(instance_id, result.is_ok());
            result?;
            Ok(true)
        }
        PresenceGuardAction::FailClosed => {
            let detail = get_result
                .err()
                .unwrap_or_else(|| "unknown node error".to_string());
            Err(format!(
                "contract presence check failed (initial state PUT suppressed): {detail}"
            ))
        }
    }
}

/// Reply of [`freenet_identity_host_contracts`]: the per-identity instances the
/// running node now hosts for this device's identity.
#[derive(Debug, Serialize)]
pub struct HostedIdentityContracts {
    pub author_id: String,
    pub profile_instance_id: String,
    pub person_instance_id: String,
    pub profile_hosted: bool,
    pub person_hosted: bool,
}

/// Host this device identity's per-identity contract instances (profile and
/// person box) in the RUNNING local node.
///
/// The startup hosting ([`host_profile_contract`] / [`host_person_contract`])
/// runs before the node opens and therefore only sees an identity file that
/// already existed. A session that creates or unlocks an identity AFTER startup
/// has no hosted instance yet, and the first publish would fail. The web layer
/// calls this command after create/unlock; it hosts over the running node's
/// loopback client API. First call per instance in this process → full
/// `subscribe: true` PUT; later calls within the TTL are skipped. Fails
/// with `"no identity"` when there is no identity file yet.
#[tauri::command]
pub async fn freenet_identity_host_contracts(
    app: AppHandle,
) -> Result<HostedIdentityContracts, String> {
    let author_id = crate::freenet_identity::author_id_from_disk(&app)
        .ok_or_else(|| "no identity".to_string())?;
    let plan = identity_contract_plan(&author_id)?;
    let mut reply = HostedIdentityContracts {
        author_id: author_id.clone(),
        profile_instance_id: String::new(),
        person_instance_id: String::new(),
        profile_hosted: false,
        person_hosted: false,
    };
    for item in plan {
        let hosted = match ensure_network_present(
            item.wasm.to_vec(),
            item.parameters.clone(),
            item.initial_state.to_vec(),
            &item.instance_id,
        )
        .await
        {
            Ok(_) => true,
            Err(error) => {
                report(
                    &app,
                    "identity_contract_host_failed",
                    serde_json::json!({
                        "kind": item.kind,
                        "contract_id": item.instance_id,
                        "error": error,
                    }),
                );
                return Err(error);
            }
        };
        match item.kind {
            "profile" => {
                reply.profile_instance_id = item.instance_id;
                reply.profile_hosted = hosted;
            }
            _ => {
                reply.person_instance_id = item.instance_id;
                reply.person_hosted = hosted;
            }
        }
    }
    report(
        &app,
        "identity_contracts_hosted",
        serde_json::json!({
            "author_id": author_id,
            "profile_hosted": reply.profile_hosted,
            "person_hosted": reply.person_hosted,
        }),
    );
    Ok(reply)
}

/// Write a node lifecycle entry to the app's trace journal.
///
/// The journal is the only logging surface shared by desktop (file) and Android
/// (logcat via `android_logger`), so a startup failure here stays diagnosable on
/// both without adding a second logging stack to the app.
fn report(app: &AppHandle, event: &str, data: serde_json::Value) {
    crate::trace::log_event(app, "freenet", event, Some(data));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn share_pct_defaults_to_a_quarter_percent() {
        assert_eq!(SHARE_PCT_DEFAULT, 0.25);
        assert_eq!(SHARE_PCT_MIN, 0.1);
        assert_eq!(parse_share_pct(None), 0.25);
        assert_eq!(parse_share_pct(Some("")), 0.25);
        assert_eq!(parse_share_pct(Some("not-a-number")), 0.25);
        assert_eq!(parse_share_pct(Some("0.25")), 0.25);
    }

    #[test]
    fn share_pct_below_the_minimum_clamps_up_and_above_the_max_clamps_down() {
        assert_eq!(clamp_share_pct(0.1), 0.1);
        assert_eq!(clamp_share_pct(0.09), 0.1);
        assert_eq!(clamp_share_pct(0.0), 0.1);
        assert_eq!(clamp_share_pct(-5.0), 0.1);
        assert_eq!(clamp_share_pct(100.0), 100.0);
        assert_eq!(clamp_share_pct(250.0), 100.0);
        assert_eq!(clamp_share_pct(f64::NAN), SHARE_PCT_DEFAULT);
        assert_eq!(clamp_share_pct(f64::INFINITY), SHARE_PCT_DEFAULT);
        // A stored value below the floor reads back at the floor, not the default.
        assert_eq!(parse_share_pct(Some("0.05")), 0.1);
        assert_eq!(parse_share_pct(Some("0.5")), 0.5);
    }

    #[test]
    fn hosting_budget_is_the_share_of_free_space() {
        // 1 TB free at the default 0.25 % = 2.5 GB.
        assert_eq!(hosting_budget_bytes(1_000_000_000_000, 0.25), 2_500_000_000);
        // The 0.1 % floor also binds the computed budget.
        assert_eq!(hosting_budget_bytes(1_000_000_000_000, 0.01), 1_000_000_000);
        // An unreadable free-space probe leaves the node on its own defaults.
        assert_eq!(hosting_budget_bytes(0, 0.25), 0);
    }

    #[test]
    fn share_pct_kv_key_matches_the_web_store() {
        // `apps/web/src/features/settings/freenet-share-prefs.ts` writes
        // localStorage `entei.freenet.share-pct.v1`; settings-store mirrors it
        // to SQLite with the `settings:` prefix.
        assert_eq!(SHARE_PCT_KV_KEY, "settings:entei.freenet.share-pct.v1");
    }

    #[test]
    fn node_dirs_all_live_under_the_app_owned_root() {
        // The node writes contracts, secrets and logs; every one of those must
        // stay inside the app's data dir (Android has no writable home).
        let root = Path::new("app-data").join("freenet-node");
        let dirs = NodeDirs::under(&root);
        assert_eq!(dirs.config, root.join("config"));
        assert_eq!(dirs.data, root.join("data"));
        assert_eq!(dirs.log, root.join("logs"));
    }

    #[test]
    fn port_matches_the_url_the_web_timeline_dials() {
        // `apps/web/src/features/timeline/freenet-timeline.ts` hard-codes this
        // port in `FREENET_TIMELINE_DEFAULT_WS_URL`; a change here without one
        // there silently disconnects the Home feed.
        assert_eq!(NODE_PORT, 7509);
        assert_eq!(
            node_ws_url(),
            "ws://127.0.0.1:7509/v1/contract/command"
        );
    }

    #[test]
    fn rust_node_probes_use_the_native_encoding_protocol() {
        // `freenet_stdlib::client_api::WebApi` serializes with bincode (native).
        // The node defaults to flatbuffers when `encodingProtocol` is absent, so
        // every probe used to time out after 5 s and drop the socket (the 15 s /
        // 30 s "Connection reset without closing handshake" storm). The probe
        // also carries the process's nodeToken, since the node refuses any
        // client-API WebSocket that does not present it.
        let url = node_ws_native_url();
        let prefix =
            "ws://127.0.0.1:7509/v1/contract/command?encodingProtocol=native&nodeToken=";
        assert!(
            url.starts_with(prefix),
            "probe URL keeps native encoding and carries the node token"
        );
        let token = node_auth_token().expect("node auth token");
        assert_eq!(url.len(), prefix.len() + token.len());
        assert!(
            token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit()),
            "node token is 64 hex chars"
        );
        // The web layer resolves its own URL without these parameters.
        assert!(!node_ws_url().contains("encodingProtocol"));
        assert!(!node_ws_url().contains("nodeToken"));
    }

    /// Deterministic built-in kasou entries for tests: one fixed "public"
    /// resolved address first, the LAN fallback last (no DNS lookup in tests).
    fn test_kasou_entries() -> Vec<String> {
        gateway_entries_from(&["203.0.113.10:33702".parse().unwrap()])
    }

    #[test]
    fn builtin_gateway_entries_put_resolved_public_address_before_lan_fallback() {
        let lan: SocketAddr = GATEWAY_LAN_ADDRESS.parse().unwrap();
        let public: SocketAddr = "203.0.113.10:33702".parse().unwrap();

        // Configured gateway addresses are valid host:port shapes: the public
        // DNS name first and the LAN fallback it forwards to.
        assert_eq!(GATEWAY_ADDRESS, "entei-fn.gorakudo.org:33702");
        assert_eq!(GATEWAY_LAN_ADDRESS, "192.168.100.46:33702");
        assert!(valid_gateway_addr(GATEWAY_ADDRESS));
        assert!(valid_gateway_addr(GATEWAY_LAN_ADDRESS));

        // Resolved public address(es) first, LAN fallback last; duplicates of
        // a resolved address are dropped.
        assert_eq!(
            gateway_entries_from(&[public, public]),
            vec![
                gateway_entry_for("203.0.113.10:33702"),
                gateway_entry_for(GATEWAY_LAN_ADDRESS),
            ]
        );
        // A split-horizon router resolving the public name to the LAN address
        // must not dial the same gateway twice.
        assert_eq!(
            gateway_entries_from(&[lan]),
            vec![gateway_entry_for(GATEWAY_LAN_ADDRESS)]
        );
        // DNS failure/offline (empty resolution) still leaves the LAN fallback.
        assert_eq!(
            gateway_entries_from(&[]),
            vec![gateway_entry_for(GATEWAY_LAN_ADDRESS)]
        );
    }

    #[test]
    fn network_args_join_the_ring_with_a_loopback_api_and_the_hosting_budget() {
        use freenet::local_node::OperationMode;

        let root = Path::new("app-data").join("freenet-node");
        let dirs = NodeDirs::under(&root);
        let args = network_config_args(&dirs, 0.5, 1_000, &[]);

        // Network mode, isolated to our own gateway: the public gateway index
        // is never loaded and kasou is the only gateway dialed.
        assert_eq!(args.mode, Some(OperationMode::Network));
        assert!(args.network_api.skip_load_from_network);
        assert!(!args.network_api.is_gateway);
        assert_eq!(
            args.network_api.gateway,
            Some(vec![gateway_entry_for(GATEWAY_LAN_ADDRESS)])
        );
        assert_eq!(
            args.network_api.gateway.as_ref().unwrap()[0],
            format!("{GATEWAY_LAN_ADDRESS},{GATEWAY_PUBLIC_KEY}")
        );
        // The join gate passphrase rides along both as this node's allowed
        // list (it verifies every inbound connection, not only the gateway)
        // and as the joiner credential it presents, in the fork's `vN:<base64>`
        // form.
        assert_eq!(
            args.network_api.join_gate,
            Some(vec![join_gate_credential()])
        );
        assert_eq!(
            args.network_api.join_gate_credential.as_deref(),
            Some(join_gate_credential().as_str())
        );

        // The client API stays loopback-only on the port the web layer dials.
        assert_eq!(
            args.ws_api.address,
            Some(std::net::IpAddr::V4(Ipv4Addr::LOCALHOST))
        );
        assert_eq!(args.ws_api.ws_api_port, Some(NODE_PORT));

        // All three node dirs stay under the app-owned root.
        assert_eq!(args.config_paths.config_dir, Some(dirs.config.clone()));
        assert_eq!(args.config_paths.data_dir, Some(dirs.data.clone()));
        assert_eq!(args.config_paths.log_dir, Some(dirs.log.clone()));

        // Freenet share size still bounds the node's disk budget.
        assert_eq!(args.hosting_disk_pct, Some(0.005));
        assert_eq!(args.max_hosting_disk, Some(1_000));

        // A zero budget leaves the node on its own defaults (as before).
        let unbounded = network_config_args(&dirs, 0.25, 0, &[]);
        assert_eq!(unbounded.hosting_disk_pct, None);
        assert_eq!(unbounded.max_hosting_disk, None);
    }

    #[test]
    fn gateway_list_puts_builtin_kasou_first_and_keeps_lan_in_top_three() {
        let kasou = test_kasou_entries();
        let pubkey = GATEWAY_PUBLIC_KEY.to_string();

        // No discovered gateways → kasou entries alone, public first.
        assert_eq!(merge_gateway_entries(&kasou, &[]), kasou.clone());

        // Built-in kasou (resolved public + LAN) always occupies the front of
        // the list; discovered entries follow within the total cap.
        let three: Vec<(String, String)> = (0..3)
            .map(|i| (format!("10.0.0.{}:33702", i + 2), pubkey.clone()))
            .collect();
        let merged = merge_gateway_entries(&kasou, &three);
        assert_eq!(
            merged,
            vec![
                kasou[0].clone(),
                kasou[1].clone(),
                format!("10.0.0.2:33702,{pubkey}"),
                format!("10.0.0.3:33702,{pubkey}"),
                format!("10.0.0.4:33702,{pubkey}"),
            ]
        );
        assert_eq!(&merged[..kasou.len()], kasou.as_slice());
        // Both the public address and the LAN gateway stay in freenet's
        // first-3 concurrent bootstrap slots.
        assert!(merged[..3].iter().any(|entry| entry.starts_with(GATEWAY_LAN_ADDRESS)));
        assert!(merged[..3].iter().any(|entry| entry.starts_with("203.0.113.10:33702,")));

        // Multiple resolved DNS addresses are capped at 2 public entries so the
        // LAN gateway still lands inside the first 3 slots.
        let resolved: Vec<SocketAddr> = vec![
            "203.0.113.10:33702".parse().unwrap(),
            "203.0.113.11:33702".parse().unwrap(),
            "203.0.113.12:33702".parse().unwrap(),
        ];
        let entries = gateway_entries_from(&resolved);
        assert_eq!(entries.len(), 3);
        assert!(entries[2].starts_with(GATEWAY_LAN_ADDRESS));
    }

    #[test]
    fn gateway_list_is_deduplicated_validated_and_capped() {
        let kasou = test_kasou_entries();
        let pubkey = GATEWAY_PUBLIC_KEY.to_string();

        let discovered: Vec<(String, String)> = vec![
            // Duplicate of kasou's resolved address is dropped in favour of
            // kasou (the pubkey is trusted, so only the address dedupe can drop
            // this row).
            ("203.0.113.10:33702".to_string(), pubkey.clone()),
            // Valid directory gateway.
            ("entei-fn2.gorakudo.org:33702".to_string(), pubkey.clone()),
            // Duplicate by address (host case differs) is dropped; the pubkey is
            // trusted, so this only proves case-insensitive address dedupe.
            ("ENTEI-FN2.gorakudo.org:33702".to_string(), pubkey.clone()),
            // Invalid entries are skipped, not fatal.
            ("not-a-host".to_string(), pubkey.clone()),
            ("10.0.0.2:33702".to_string(), "abc".to_string()),
            ("300.0.0.1:33702".to_string(), pubkey.clone()),
            // A valid IPv4 entry is kept.
            ("10.0.0.3:33702".to_string(), pubkey.clone()),
            // Uppercase hex pubkey is invalid (lowercase-only rule).
            ("10.0.0.4:33702".to_string(), pubkey.to_uppercase()),
        ];
        let merged = merge_gateway_entries(&kasou, &discovered);
        assert_eq!(
            merged,
            vec![
                kasou[0].clone(),
                kasou[1].clone(),
                format!("entei-fn2.gorakudo.org:33702,{pubkey}"),
                format!("10.0.0.3:33702,{pubkey}"),
            ]
        );
        // The duplicate rows used a trusted pubkey, so their absence is real
        // address dedupe (including the case-insensitive host match), not the
        // allowlist dropping them: each duplicated address appears exactly once.
        assert_eq!(
            merged
                .iter()
                .filter(|entry| entry.starts_with("203.0.113.10:33702,"))
                .count(),
            1
        );
        assert_eq!(
            merged
                .iter()
                .filter(|entry| entry
                    .to_ascii_lowercase()
                    .starts_with("entei-fn2.gorakudo.org"))
                .count(),
            1
        );

        // Cap: kasou entries first, then discovered entries up to GATEWAY_LIST_MAX.
        let many: Vec<(String, String)> = (0..150)
            .map(|i| (format!("10.{}.{}.{}:33702", i / 250, i % 250, (i % 250) + 1), pubkey.clone()))
            .collect();
        let capped = merge_gateway_entries(&kasou, &many);
        assert_eq!(GATEWAY_LIST_MAX, 5);
        assert_eq!(capped.len(), GATEWAY_LIST_MAX);
        assert_eq!(&capped[..kasou.len()], kasou.as_slice());
        assert_eq!(
            capped[GATEWAY_LIST_MAX - 1],
            format!("10.0.2.3:33702,{pubkey}")
        );
    }

    #[test]
    fn configured_gateway_list_reaches_network_args_with_kasou_first() {
        let root = Path::new("app-data").join("freenet-node");
        let dirs = NodeDirs::under(&root);
        let kasou = test_kasou_entries();
        let discovered = vec![(
            "entei-fn2.gorakudo.org:33702".to_string(),
            GATEWAY_PUBLIC_KEY.to_string(),
        )];
        let gateways = merge_gateway_entries(&kasou, &discovered);
        let args = network_config_args(&dirs, 0.25, 0, &gateways);
        let configured = args.network_api.gateway.expect("gateway list must be set");
        assert_eq!(configured.len(), 3);
        assert_eq!(configured[0], kasou[0]);
        assert_eq!(configured[1], kasou[1]);
        assert_eq!(
            configured[2],
            format!("entei-fn2.gorakudo.org:33702,{GATEWAY_PUBLIC_KEY}")
        );
    }

    #[test]
    fn announce_addr_uses_only_observed_public_ipv4_plus_listen_port() {
        let observed: SocketAddr = "203.0.113.9:51234".parse().unwrap();
        assert_eq!(
            announce_addr(Some(observed)).as_deref(),
            Some("203.0.113.9:51234")
        );
        // Non-public observed addresses (loopback / private / IPv6) yield None:
        // nothing is announced that tick (kasou remains the entry point).
        assert_eq!(announce_addr(Some("127.0.0.1:31337".parse().unwrap())), None);
        assert_eq!(announce_addr(Some("10.1.2.3:31337".parse().unwrap())), None);
        assert_eq!(announce_addr(Some("[::1]:31337".parse().unwrap())), None);
        assert_eq!(
            announce_addr(Some("[2001:db8::1]:51234".parse().unwrap())),
            None
        );
        assert_eq!(announce_addr(None), None);
    }

    #[test]
    fn public_ipv4_filter_rejects_private_and_special_ranges() {
        assert!(is_public_ipv4("203.0.113.9".parse().unwrap()));
        for private in ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.1.1", "100.64.0.1", "0.0.0.0", "224.0.0.1"] {
            assert!(!is_public_ipv4(private.parse().unwrap()), "{private}");
        }
    }

    #[test]
    fn announce_payload_is_node_id_pipe_addr_pipe_ts() {
        assert_eq!(
            announce_payload("abc", None, 1_730_000_000_000),
            "abc||1730000000000"
        );
        assert_eq!(
            announce_payload("abc", Some("1.2.3.4:80"), 7),
            "abc|1.2.3.4:80|7"
        );
    }

    #[test]
    fn directory_enabled_defaults_on_and_can_be_disabled() {
        assert!(parse_directory_enabled(None));
        assert!(parse_directory_enabled(Some("on")));
        assert!(!parse_directory_enabled(Some("")));
        assert!(!parse_directory_enabled(Some("  ")));
        assert!(!parse_directory_enabled(Some("off")));
        assert!(!parse_directory_enabled(Some("OFF")));
    }

    #[test]
    fn gateway_announce_signature_is_deterministic_and_verifiable() {
        // Pinned Ed25519 vector for the announce payload framing
        // `pubkey|addr|ts` under the `entei-gateway-directory:v1` domain: if
        // freenet-crypto's framing or the domain ever drifts, this fails.
        let seed = [7u8; 32];
        let payload = announce_payload("x", Some("10.0.0.2:33702"), 1_730_000_000_000);
        let (pubkey_hex, sig_hex) =
            crate::freenet_identity::sign_gateway_announcement_with_seed(&seed, payload.as_bytes())
                .expect("ed25519 signing works");
        assert_eq!(
            pubkey_hex,
            "50682ea921df075e8d392a6d5a7197ca8cfcde639da2ac4d20969e8bd45fa1e4"
        );
        assert_eq!(
            sig_hex,
            "e1b574142af5d933af90071783b2709546414ee60e25282927e9a4b2f036e7822e483c69ea0dc44ecdcdca1fd9e0bd2c59f1bf41fde45f537404223664312400"
        );
    }

    /// Sign one gateway entry as the real identity signer does and return
    /// `(pubkeyHex, Supabase row JSON)`.
    fn signed_supabase_row(seed: &[u8; 32], addr: &str, ts: u64) -> (String, serde_json::Value) {
        let (pubkey, _) =
            crate::freenet_identity::sign_gateway_announcement_with_seed(seed, b"")
                .expect("ed25519 pubkey derivation works");
        let payload = announce_payload(&pubkey, Some(addr), ts);
        let (pubkey_again, sig) = crate::freenet_identity::
            sign_gateway_announcement_with_seed(seed, payload.as_bytes())
            .expect("ed25519 signing works");
        assert_eq!(pubkey, pubkey_again);
        (
            pubkey.clone(),
            serde_json::json!({
                "pubkey": pubkey,
                "addr": addr,
                "ts": ts,
                "sig": sig,
                "last_seen": format_rfc3339_ms(ts),
            }),
        )
    }

    /// Build an unsigned entry for flow tests (resolve/plan/merge): those
    /// paths do not verify signatures (only parse/fetch and cache read do).
    fn test_gateway(addr: &str, pubkey: &str) -> GatewayEntry {
        GatewayEntry {
            addr: addr.to_string(),
            pubkey_hex: pubkey.to_string(),
            ts: 0,
            sig: String::new(),
        }
    }

    fn tuples(list: &[GatewayEntry]) -> Vec<(String, String)> {
        list.iter()
            .map(|gateway| (gateway.addr.clone(), gateway.pubkey_hex.clone()))
            .collect()
    }

    struct TempFileGuard(PathBuf);

    impl Drop for TempFileGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
            let _ = std::fs::remove_file(self.0.with_extension("json.tmp"));
        }
    }

    #[test]
    fn rfc3339_formatter_handles_epoch_and_a_known_instant() {
        assert_eq!(format_rfc3339_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(format_rfc3339_ms(1_730_000_000_000), "2024-10-27T03:33:20.000Z");
        assert_eq!(format_rfc3339_ms(1_730_000_000_123), "2024-10-27T03:33:20.123Z");
        // Leap day: 2024-02-29T12:00:00Z = 1_709_208_000_000 ms.
        assert_eq!(format_rfc3339_ms(1_709_208_000_000), "2024-02-29T12:00:00.000Z");
    }

    #[test]
    fn supabase_announce_row_url_and_headers_match_the_postgrest_contract() {
        let node_id = "5aSeededAuthorId";
        let sig = "ab".repeat(64);
        let row = supabase_announce_row(node_id, Some("203.0.113.9:33702"), 1_730_000_000_000, &sig);
        assert_eq!(row["pubkey"], node_id);
        assert_eq!(row["addr"], "203.0.113.9:33702");
        assert_eq!(row["ts"], 1_730_000_000_000u64);
        assert_eq!(row["sig"], sig);
        assert_eq!(row["last_seen"], "2024-10-27T03:33:20.000Z");
        // Exactly the five public columns, never the join-gate credential.
        let object = row.as_object().unwrap();
        let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, vec!["addr", "last_seen", "pubkey", "sig", "ts"]);
        let serialized = row.to_string();
        assert!(!serialized.contains(&join_gate_credential()));

        let rest_base = "https://example.supabase.co/rest/v1";
        let request = reqwest::Client::new()
            .post(supabase_gateways_collection_url(rest_base))
            .headers(supabase_headers())
            .header("Prefer", SUPABASE_ANNOUNCE_PREFER)
            .json(&row)
            .build()
            .expect("request builds");
        assert_eq!(request.method(), reqwest::Method::POST);
        assert_eq!(request.url().as_str(), "https://example.supabase.co/rest/v1/gateways");
        assert_eq!(request.headers().get("apikey").unwrap(), SUPABASE_ANON_KEY);
        assert_eq!(
            request.headers().get("authorization").unwrap(),
            &format!("Bearer {SUPABASE_ANON_KEY}")
        );
        assert_eq!(request.headers().get("content-type").unwrap(), "application/json");
        assert_eq!(
            request.headers().get("prefer").unwrap(),
            "resolution=merge-duplicates,return=minimal"
        );
        assert_eq!(
            request.headers().get("accept-encoding").unwrap(),
            "gzip"
        );
    }

    #[test]
    fn supabase_get_url_asks_for_fifty_recent_rows_and_sends_headers() {
        let rest_base = supabase_rest_base_url();
        assert_eq!(rest_base, format!("{SUPABASE_URL}/rest/v1"));
        let request = reqwest::Client::new()
            .get(supabase_gateways_url(&rest_base))
            .headers(supabase_headers())
            .build()
            .expect("request builds");
        assert_eq!(request.method(), reqwest::Method::GET);
        assert_eq!(
            request.url().as_str(),
            "https://ushjtekmysswkumzqvwn.supabase.co/rest/v1/gateways?select=pubkey,addr,ts,sig,last_seen&order=last_seen.desc&limit=50"
        );
        assert_eq!(request.headers().get("apikey").unwrap(), SUPABASE_ANON_KEY);
        assert_eq!(
            request.headers().get("authorization").unwrap(),
            &format!("Bearer {SUPABASE_ANON_KEY}")
        );
        assert_eq!(
            request.headers().get("accept-encoding").unwrap(),
            "gzip"
        );
    }

    #[test]
    fn supabase_gateway_list_accepts_only_verified_entries() {
        let seed = [9u8; 32];
        let addr = "203.0.113.9:33702";
        let ts = 1_730_000_000_000u64;
        let (pubkey, valid) = signed_supabase_row(&seed, addr, ts);

        // Direct signature verification: valid passes, tampered payload or
        // signature fails.
        let payload = announce_payload(&pubkey, Some(addr), ts);
        let sig = valid["sig"].as_str().unwrap();
        assert!(crate::freenet_identity::verify_gateway_announcement(
            &pubkey,
            payload.as_bytes(),
            sig
        ));
        assert!(!crate::freenet_identity::verify_gateway_announcement(
            &pubkey,
            announce_payload(&pubkey, Some("203.0.113.10:33702"), ts).as_bytes(),
            sig
        ));
        assert!(!crate::freenet_identity::verify_gateway_announcement(
            &pubkey,
            announce_payload(&pubkey, Some(addr), ts + 1).as_bytes(),
            sig
        ));
        let other_pubkey = signed_supabase_row(&[11u8; 32], addr, ts).0;
        assert!(!crate::freenet_identity::verify_gateway_announcement(
            &other_pubkey,
            payload.as_bytes(),
            sig
        ));

        // A row tampered after signing, a row signed by another key, a bad
        // signature hex (shorter, non-hex, uppercase) and invalid addr/shape
        // are all skipped; only the genuine entry survives.
        let mut tampered_addr = valid.clone();
        tampered_addr["addr"] = serde_json::json!("203.0.113.10:33702");
        let mut tampered_ts = valid.clone();
        tampered_ts["ts"] = serde_json::json!(ts + 1);
        let mut wrong_sig = valid.clone();
        wrong_sig["sig"] = serde_json::json!("00".repeat(64));
        let mut uppercase_sig = valid.clone();
        let upper = sig.to_ascii_uppercase();
        uppercase_sig["sig"] = serde_json::json!(upper);
        let mut foreign_sig = valid.clone();
        foreign_sig["pubkey"] = serde_json::json!(other_pubkey);
        let mut bad_addr = valid.clone();
        bad_addr["addr"] = serde_json::json!("not a host:port");
        let mut short_sig = valid.clone();
        short_sig["sig"] = serde_json::json!("ab");

        let body = serde_json::Value::Array(vec![
            valid.clone(),
            tampered_addr,
            tampered_ts,
            wrong_sig,
            uppercase_sig,
            foreign_sig,
            bad_addr,
            short_sig,
        ])
        .to_string();
        let now_ms = ts + 1_000;
        // Parse with the row's key in the allowlist so only the signature/shape
        // checks are exercised here; the allowlist itself is tested separately.
        let parsed = parse_supabase_gateway_list_with_allowlist(
            &body,
            now_ms,
            &[pubkey.as_str()],
        );
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].addr, addr);
        assert_eq!(parsed[0].pubkey_hex, pubkey);
        assert_eq!(parsed[0].ts, ts);
        assert!(parsed[0].is_verified());
        // Garbage / error objects never panic and yield nothing.
        assert!(parse_supabase_gateway_list("not json", now_ms).is_empty());
        assert!(parse_supabase_gateway_list("{\"message\":\"boom\"}", now_ms).is_empty());
    }

    #[test]
    fn supabase_gateway_list_rejects_stale_mismatched_last_seen_and_caps_at_four() {
        let seed = [9u8; 32];
        let addr = "203.0.113.9:33702";
        let ts = 1_730_000_000_000u64;
        let (pubkey, valid) = signed_supabase_row(&seed, addr, ts);
        let trusted = [pubkey.as_str()];
        let now_ms = ts + 1_000;

        // last_seen pushed away from ts (anon UPDATE burying the row): dropped.
        let mut shifted_last_seen = valid.clone();
        shifted_last_seen["last_seen"] = serde_json::json!(format_rfc3339_ms(
            ts + GATEWAY_LAST_SEEN_TOLERANCE_MS + 1
        ));
        let mut missing_last_seen = valid.clone();
        missing_last_seen["last_seen"] = serde_json::json!("yesterday");
        let body = serde_json::Value::Array(vec![shifted_last_seen, missing_last_seen]).to_string();
        assert!(parse_supabase_gateway_list_with_allowlist(&body, now_ms, &trusted).is_empty());

        // ts freshness window: 24h old (or older) and >5min in the future are dropped.
        let stale_ts = ts - GATEWAY_TS_MAX_AGE_MS - 1;
        assert!(parse_supabase_gateway_list_with_allowlist(
            &serde_json::Value::Array(vec![signed_supabase_row(&seed, addr, stale_ts).1])
                .to_string(),
            ts,
            &trusted,
        )
        .is_empty());
        assert!(parse_supabase_gateway_list_with_allowlist(
            &serde_json::Value::Array(vec![valid.clone()]).to_string(),
            ts + GATEWAY_TS_MAX_AGE_MS + 1,
            &trusted,
        )
        .is_empty());
        let future_ts = ts + GATEWAY_TS_MAX_FUTURE_MS + 1;
        assert!(parse_supabase_gateway_list_with_allowlist(
            &serde_json::Value::Array(vec![signed_supabase_row(&seed, addr, future_ts).1])
                .to_string(),
            ts,
            &trusted,
        )
        .is_empty());

        // A flood of attacker rows ahead of the genuine ones cannot fill the
        // four slots: the genuine row still survives within the first four
        // verified entries and the adopted list is capped at 4.
        let mut rows: Vec<serde_json::Value> = (0..8)
            .map(|i| {
                let fake = signed_supabase_row(
                    &[9u8; 32],
                    &format!("203.0.113.{}:33702", 20 + i),
                    ts,
                )
                .1;
                let mut garbage = fake;
                garbage["sig"] = serde_json::json!("00".repeat(64));
                garbage
            })
            .collect();
        rows.push(valid.clone());
        let parsed = parse_supabase_gateway_list_with_allowlist(
            &serde_json::Value::Array(rows).to_string(),
            now_ms,
            &trusted,
        );
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].addr, addr);

        // Six verified rows → only the first four are adopted.
        let verified: Vec<serde_json::Value> = (0..6)
            .map(|i| signed_supabase_row(&seed, &format!("203.0.113.{}:33702", i + 1), ts).1)
            .collect();
        let parsed = parse_supabase_gateway_list_with_allowlist(
            &serde_json::Value::Array(verified).to_string(),
            now_ms,
            &trusted,
        );
        assert_eq!(parsed.len(), DIRECTORY_FETCH_LIMIT);
        assert_eq!(parsed[0].addr, "203.0.113.1:33702");
        assert_eq!(parsed[3].addr, "203.0.113.4:33702");
    }

    #[test]
    fn untrusted_self_signed_rows_are_dropped_before_the_slot_cap_and_merge() {
        // A forger can insert rows signed by their own key with a fresh ts and
        // matching last_seen. The trust boundary is the gateway allowlist: those
        // rows are dropped before `.take(4)`, so they cannot crowd out a
        // trusted gateway, and the merge never passes them to freenet.
        let attacker_seed = [21u8; 32];
        let trusted_seed = [9u8; 32];
        let ts = 1_730_000_000_000u64;
        let (trusted_pubkey, trusted_row) =
            signed_supabase_row(&trusted_seed, "203.0.113.50:33702", ts);
        let mut rows: Vec<serde_json::Value> = (0..6)
            .map(|i| {
                signed_supabase_row(
                    &attacker_seed,
                    &format!("198.51.100.{}:33702", i + 1),
                    ts,
                )
                .1
            })
            .collect();
        rows.push(trusted_row);
        let body = serde_json::Value::Array(rows).to_string();
        let now_ms = ts + 1_000;

        // Built-in allowlist: only kasou's key is trusted, so the attacker rows
        // (and the seeded "trusted" row, which is not on the list) are dropped.
        assert!(is_trusted_gateway_pubkey(GATEWAY_PUBLIC_KEY));
        assert!(!is_trusted_gateway_pubkey(&trusted_pubkey));
        assert!(parse_supabase_gateway_list(&body, now_ms).is_empty());

        // With the trusted key allowlisted, the six attacker rows ahead of it
        // do not consume the four slots: the trusted entry is adopted.
        let parsed = parse_supabase_gateway_list_with_allowlist(
            &body,
            now_ms,
            &[trusted_pubkey.as_str()],
        );
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].addr, "203.0.113.50:33702");
        assert_eq!(parsed[0].pubkey_hex, trusted_pubkey);

        // Merge is the final boundary: untrusted keys never reach --gateway.
        let attacker_pubkey = signed_supabase_row(&attacker_seed, "198.51.100.1:33702", ts).0;
        let discovered = vec![
            ("198.51.100.1:33702".to_string(), attacker_pubkey),
            ("10.0.0.2:33702".to_string(), GATEWAY_PUBLIC_KEY.to_string()),
        ];
        let kasou = gateway_entries_from(&[]);
        assert_eq!(
            merge_gateway_entries(&kasou, &discovered),
            vec![
                kasou[0].clone(),
                format!("10.0.0.2:33702,{GATEWAY_PUBLIC_KEY}"),
            ]
        );
    }

    #[test]
    fn port_busy_trace_names_the_other_process_cause() {
        let fields = port_busy_trace_fields(7509, "Address already in use");
        assert_eq!(fields["port"], 7509);
        assert_eq!(fields["cause"], "port_occupied_by_other_process");
        assert!(fields["detail"].as_str().unwrap().contains("another process"));
        assert_eq!(fields["error"], "Address already in use");
        // The busy-port trace must never leak the client-API token or the join
        // gate: the real payload carries only the OS bind error string
        // (`TcpListener::bind` on 127.0.0.1:7509), which has no secret path.
        let serialized = fields.to_string();
        if let Some(token) = node_auth_token() {
            assert!(!serialized.contains(token));
        }
        assert!(!serialized.contains(&join_gate_credential()));
    }

    #[test]
    fn gateway_cache_roundtrips_on_disk_and_is_fresh_for_24h() {
        let path = std::env::temp_dir().join(format!(
            "entei-gw-cache-test-{}-{}.json",
            std::process::id(),
            now_unix_ms()
        ));
        let _guard = TempFileGuard(path.clone());
        let seed = [9u8; 32];
        let addr = "10.0.0.2:33702";
        let ts = 1_730_000_000_000u64;
        let (pubkey, row) = signed_supabase_row(&seed, addr, ts);
        let entry = GatewayEntry {
            addr: addr.to_string(),
            pubkey_hex: pubkey.clone(),
            ts,
            sig: row["sig"].as_str().unwrap().to_string(),
        };
        let listed = vec![entry.clone()];
        let cache = GatewayCache::new(1_000, listed.clone());
        write_gateway_cache(&path, &cache).unwrap();
        let read = read_gateway_cache(&path).expect("cache file reads back");
        assert_eq!(read.fetched_at, 1_000);
        assert_eq!(read.entries(), tuples(&listed));

        // A tampered cache file (addr, sig or ts changed after write) is rejected.
        let mut tampered_addr = entry.clone();
        tampered_addr.addr = "10.0.0.9:33702".to_string();
        let mut tampered_sig = entry.clone();
        tampered_sig.sig = "00".repeat(64);
        let mut tampered_ts = entry.clone();
        tampered_ts.ts = ts + 1;
        let unsigned = test_gateway("10.0.0.2:33702", &pubkey);
        let dirty_cache = GatewayCache::new(
            1_000,
            vec![tampered_addr, tampered_sig, tampered_ts, unsigned],
        );
        // write_gateway_cache refuses to persist unsigned entries at all.
        std::fs::remove_file(&path).unwrap();
        write_gateway_cache(&path, &dirty_cache).unwrap();
        assert!(read_gateway_cache(&path).is_none());
        // Even a hand-edited file containing a bad entry fails verification.
        std::fs::write(
            &path,
            serde_json::to_vec(&GatewayCache::new(
                1_000,
                vec![GatewayEntry {
                    addr: "10.0.0.2:33702".to_string(),
                    pubkey_hex: pubkey.clone(),
                    ts,
                    sig: "00".repeat(64),
                }],
            ))
            .unwrap(),
        )
        .unwrap();
        assert!(read_gateway_cache(&path).is_none());

        // Fresh until just under 24h; at exactly 24h it is expired.
        assert!(gateway_cache_is_fresh(1_000, 1_000 + GATEWAY_CACHE_TTL_MS - 1));
        assert!(!gateway_cache_is_fresh(1_000, 1_000 + GATEWAY_CACHE_TTL_MS));
        assert!(!gateway_cache_is_fresh(1_000, 1_000 + GATEWAY_CACHE_TTL_MS + 1));
        // A clock that moved backwards is not fresh (no pinned stale cache).
        assert!(!gateway_cache_is_fresh(1_000, 999));

        // Corrupt JSON is equivalent to no cache (next fetch runs).
        std::fs::write(&path, "not json").unwrap();
        assert!(read_gateway_cache(&path).is_none());

        // Entries with an invalid shape are dropped; an all-invalid cache is None.
        let dirty = serde_json::json!({
            "fetched_at": 1_000,
            "gateways": [
                { "addr": "not a host", "pubkeyHex": "a".repeat(64) },
                { "addr": "10.0.0.2:33702", "pubkeyHex": "short" }
            ]
        });
        std::fs::write(&path, dirty.to_string()).unwrap();
        assert!(read_gateway_cache(&path).is_none());

        let mixed = serde_json::json!({
            "fetched_at": 1_000,
            "gateways": [
                { "addr": "not a host", "pubkeyHex": "a".repeat(64) },
                entry
            ]
        });
        std::fs::write(&path, mixed.to_string()).unwrap();
        let read = read_gateway_cache(&path).expect("valid entry survives");
        assert_eq!(read.entries(), vec![(addr.to_string(), pubkey)]);
    }

    #[test]
    fn fresh_cache_within_24h_skips_fetch_and_expired_cache_fetches() {
        use std::sync::atomic::AtomicUsize;
        let now_ms = 10_000_000_000u64;
        let cached_list = vec![test_gateway("10.0.0.2:33702", &"a".repeat(64))];
        let fresh_list = vec![test_gateway("10.0.0.9:33702", &"b".repeat(64))];

        // Fresh cache: L1 Supabase does not run.
        let supabase_calls = AtomicUsize::new(0);
        let fresh = GatewayCache::new(now_ms - GATEWAY_CACHE_TTL_MS + 1, cached_list.clone());
        let resolved = tauri::async_runtime::block_on(resolve_gateways(
            now_ms,
            Some(fresh),
            || async {
                supabase_calls.fetch_add(1, Ordering::SeqCst);
                Ok(Vec::new())
            },
        ));
        match resolved {
            ResolvedGateways::FreshCache(cache) => {
                assert_eq!(cache.entries(), tuples(&cached_list))
            }
            _ => panic!("a fresh cache must not fetch"),
        }
        assert_eq!(supabase_calls.load(Ordering::SeqCst), 0);

        // Exactly 24h old: expired, so L1 Supabase is fetched.
        let expired = GatewayCache::new(now_ms - GATEWAY_CACHE_TTL_MS, cached_list.clone());
        let supabase_calls = AtomicUsize::new(0);
        let resolved = tauri::async_runtime::block_on(resolve_gateways(
            now_ms,
            Some(expired),
            || async {
                supabase_calls.fetch_add(1, Ordering::SeqCst);
                Ok(fresh_list.clone())
            },
        ));
        match resolved {
            ResolvedGateways::Fetched { cache, source } => {
                assert_eq!(source, "supabase");
                assert_eq!(cache.fetched_at, now_ms);
                assert_eq!(cache.entries(), tuples(&fresh_list));
            }
            _ => panic!("an expired cache must fetch"),
        }
        assert_eq!(supabase_calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn supabase_failure_falls_back_to_stale_cache_then_kasou() {
        let now_ms = 10_000_000_000u64;
        let supabase_list = vec![test_gateway("10.0.0.2:33702", &"a".repeat(64))];
        let stale_list = vec![test_gateway("10.0.0.4:33702", &"c".repeat(64))];
        let stale = GatewayCache::new(now_ms - GATEWAY_CACHE_TTL_MS - 1, stale_list.clone());

        // Supabase success replaces the stale cache.
        let resolved = tauri::async_runtime::block_on(resolve_gateways(
            now_ms,
            Some(stale.clone()),
            || async { Ok::<_, String>(supabase_list.clone()) },
        ));
        match resolved {
            ResolvedGateways::Fetched { cache, source } => {
                assert_eq!(source, "supabase");
                assert_eq!(cache.entries(), tuples(&supabase_list));
            }
            _ => panic!("Supabase success must win"),
        }

        // Supabase returned an empty list (every row failed verification) →
        // treated as failure, so the stale cache is served.
        let resolved = tauri::async_runtime::block_on(resolve_gateways(
            now_ms,
            Some(stale.clone()),
            || async { Ok::<Vec<GatewayEntry>, String>(Vec::new()) },
        ));
        match resolved {
            ResolvedGateways::StaleCache(cache) => {
                assert_eq!(cache.entries(), tuples(&stale_list))
            }
            _ => panic!("an empty Supabase list must fall back to the stale cache"),
        }

        // Supabase error → stale cache before kasou.
        let resolved = tauri::async_runtime::block_on(resolve_gateways(
            now_ms,
            Some(stale.clone()),
            || async { Err::<Vec<GatewayEntry>, String>("supabase down".to_string()) },
        ));
        match resolved {
            ResolvedGateways::StaleCache(cache) => {
                assert_eq!(cache.entries(), tuples(&stale_list))
            }
            _ => panic!("a Supabase failure must fall back to the stale cache"),
        }

        // Supabase fails and no cache → Failed (kasou only), and the failure is
        // not cached: the next attempt fetches again and can succeed.
        let resolved = tauri::async_runtime::block_on(resolve_gateways(
            now_ms,
            None,
            || async { Err::<Vec<GatewayEntry>, String>("supabase down".to_string()) },
        ));
        assert!(matches!(resolved, ResolvedGateways::Failed(_)));
        let resolved = tauri::async_runtime::block_on(resolve_gateways(
            now_ms,
            None,
            || async { Ok::<_, String>(supabase_list.clone()) },
        ));
        assert!(matches!(resolved, ResolvedGateways::Fetched { .. }));
    }

    #[test]
    fn plan_startup_gateways_prefers_fresh_cache_and_never_blocks_on_network() {
        let now_ms = 10_000_000_000u64;
        let list = vec![test_gateway("10.0.0.2:33702", &"a".repeat(64))];
        let expected = tuples(&list);
        let fresh = GatewayCache::new(now_ms - 1_000, list.clone());
        let stale = GatewayCache::new(now_ms - GATEWAY_CACHE_TTL_MS - 1, list.clone());

        // Fresh memory cache wins outright: Ready, no background refresh.
        match plan_startup_gateways(now_ms, Some(fresh.clone()), None) {
            StartupGatewayPlan::Fresh(cache) => assert_eq!(cache.entries(), expected),
            _ => panic!("fresh memory cache must be served immediately"),
        }
        // Fresh disk cache (memory absent/expired) is also Ready.
        match plan_startup_gateways(now_ms, None, Some(fresh.clone())) {
            StartupGatewayPlan::Fresh(cache) => assert_eq!(cache.entries(), expected),
            _ => panic!("fresh disk cache must be served immediately"),
        }
        match plan_startup_gateways(now_ms, Some(stale.clone()), Some(fresh)) {
            StartupGatewayPlan::Fresh(cache) => assert_eq!(cache.entries(), expected),
            _ => panic!("fresh disk cache must beat an expired memory cache"),
        }
        // Expired cache: the stale list is served for this start while a
        // background refresh is requested (the caller never awaits it).
        match plan_startup_gateways(now_ms, None, Some(stale.clone())) {
            StartupGatewayPlan::Refresh { fallback } => assert_eq!(fallback, expected),
            _ => panic!("expired cache must refresh in the background"),
        }
        // No cache at all: kasou only for this start, refresh in background.
        match plan_startup_gateways(now_ms, None, None) {
            StartupGatewayPlan::Refresh { fallback } => assert!(fallback.is_empty()),
            _ => panic!("no cache must refresh in the background"),
        }
    }

    #[test]
    fn supabase_entries_keep_order_after_builtin_kasou_and_total_at_most_five() {
        let seed = [9u8; 32];
        let ts = 1_730_000_000_000u64;
        // More than the limit: the merge keeps at most 4 entries + kasou = 5.
        let rows: Vec<serde_json::Value> = (0..6)
            .map(|i| signed_supabase_row(&seed, &format!("203.0.113.{}:33702", i + 1), ts).1)
            .collect();
        let body = serde_json::Value::Array(rows).to_string();
        // Allowlist the seed key so the parse/ordering/cap path is exercised
        // with rows that are trusted by that list.
        let seed_pubkey = signed_supabase_row(&seed, "203.0.113.1:33702", ts).0;
        let discovered = parse_supabase_gateway_list_with_allowlist(
            &body,
            ts + 1_000,
            &[seed_pubkey.as_str()],
        );
        // Only the first 4 verified rows are adopted; the merge then caps the
        // discovered list at 4 + kasou = 5.
        assert_eq!(discovered.len(), DIRECTORY_FETCH_LIMIT);
        // The built-in allowlist rejects these rows (the key is not on it).
        assert!(parse_supabase_gateway_list(&body, ts + 1_000).is_empty());
        // Merge enforces the same allowlist; use the trusted pubkey to check
        // the ordering/cap behaviour itself.
        let discovered_tuples: Vec<(String, String)> = discovered
            .iter()
            .map(|gateway| (gateway.addr.clone(), GATEWAY_PUBLIC_KEY.to_string()))
            .collect();
        let kasou = test_kasou_entries();
        let merged = merge_gateway_entries(&kasou, &discovered_tuples);
        assert_eq!(merged.len(), 5);
        assert_eq!(&merged[..kasou.len()], kasou.as_slice());
        let kept = GATEWAY_LIST_MAX - kasou.len();
        let expected_tail: Vec<String> = (0..kept)
            .map(|i| {
                let addr = format!("203.0.113.{}:33702", i + 1);
                format!("{addr},{GATEWAY_PUBLIC_KEY}")
            })
            .collect();
        assert_eq!(&merged[kasou.len()..], expected_tail.as_slice());
    }

    #[test]
    fn supabase_fetch_failure_is_an_err_so_the_caller_falls_back_to_kasou_alone() {
        // Port 1 on loopback refuses immediately — no external network, no 2s wait.
        let result = tauri::async_runtime::block_on(fetch_supabase_gateways(
            "http://127.0.0.1:1",
        ));
        assert!(result.is_err());
        // Which leaves kasou as the only gateway (the merge fallback).
        let kasou = gateway_entries_from(&[]);
        assert_eq!(merge_gateway_entries(&kasou, &[]), kasou);
    }

    #[test]
    fn the_join_gate_credential_is_vn_base64_of_a_32_byte_key() {
        let credential = join_gate_credential();
        assert!(
            credential.starts_with(&format!("v{}:", JOIN_GATE.0)),
            "the credential must carry the generation from JOIN_GATE: {credential}"
        );
        let (generation, encoded) = credential.split_once(':').expect("vN:<base64>");
        // 世代を上げたときはここも更新する（テストの固定値は意図的なピン）。
        assert_eq!(generation, "v1");
        use base64::Engine as _;
        let key = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .expect("standard base64");
        assert_eq!(key.len(), 32);
        assert_eq!(key.as_slice(), &JOIN_GATE.1[..]);
    }

    #[test]
    fn migrating_local_stores_moves_them_into_the_network_layout_without_overwriting() {
        let root = std::env::temp_dir().join(format!(
            "entei-freenet-migrate-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let dirs = NodeDirs::under(&root);

        // Local-mode layout: contracts/db/secrets under `<store>/local`.
        let contracts_local = dirs.data.join("contracts").join("local");
        let db_local = dirs.data.join("db").join("local");
        std::fs::create_dir_all(&contracts_local).unwrap();
        std::fs::create_dir_all(&db_local).unwrap();
        std::fs::write(contracts_local.join("timeline.wasm"), b"wasm").unwrap();
        std::fs::write(db_local.join("db"), b"redb").unwrap();
        // A network-mode store that already holds an entry: its file must win
        // and the colliding local file must stay where it is.
        let contracts_root = dirs.data.join("contracts");
        std::fs::write(contracts_root.join("existing.wasm"), b"keep").unwrap();
        std::fs::write(contracts_local.join("existing.wasm"), b"local").unwrap();

        let moved = migrate_local_stores(&dirs);
        assert_eq!(moved, 2);
        // Moved entries are in the network-mode root.
        assert_eq!(std::fs::read(contracts_root.join("timeline.wasm")).unwrap(), b"wasm");
        assert_eq!(std::fs::read(dirs.data.join("db").join("db")).unwrap(), b"redb");
        // Existing destination was not overwritten; the colliding source stays.
        assert_eq!(std::fs::read(contracts_root.join("existing.wasm")).unwrap(), b"keep");
        assert_eq!(std::fs::read(contracts_local.join("existing.wasm")).unwrap(), b"local");
        // The emptied db/local dir is gone; contracts/local kept its skipped file.
        assert!(!db_local.exists());
        assert!(contracts_local.exists());

        // Idempotent: a second run finds nothing new to move.
        assert_eq!(migrate_local_stores(&dirs), 0);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn backoff_doubles_each_failure_then_pins_at_the_ceiling() {
        let ladder: Vec<u64> = (1..=14).map(backoff_secs).collect();
        assert_eq!(
            ladder,
            vec![1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 1800, 1800, 1800]
        );
    }

    #[test]
    fn backoff_ceiling_is_thirty_minutes() {
        // 1s → 2s → 4s … capped at 1800s.
        assert_eq!(MAX_BACKOFF_SECS, 1800);
        // A step whose doubled value overshoots the ceiling is clamped, not
        // rounded up or dropped: 1024s is used, then 1800s forever.
        assert_eq!(backoff_secs(11), 1024);
        assert_eq!(backoff_secs(12), MAX_BACKOFF_SECS);
    }

    #[test]
    fn backoff_starts_at_one_second_and_never_exceeds_the_ceiling() {
        // `0` is the "failed, first attempt" case the supervisor can pass.
        assert_eq!(backoff_secs(0), BASE_BACKOFF_SECS);
        assert_eq!(backoff_secs(1), BASE_BACKOFF_SECS);
        // u32::MAX must not overflow the shift or the multiply.
        assert_eq!(backoff_secs(u32::MAX), MAX_BACKOFF_SECS);
        for failures in 0..=64 {
            let secs = backoff_secs(failures);
            assert!(
                (BASE_BACKOFF_SECS..=MAX_BACKOFF_SECS).contains(&secs),
                "backoff({failures}) = {secs}s is outside {BASE_BACKOFF_SECS}..={MAX_BACKOFF_SECS}"
            );
        }
    }

    #[test]
    fn backoff_is_monotonic() {
        // A retry must never come sooner than the one before it.
        let mut previous = 0;
        for failures in 0..=32 {
            let secs = backoff_secs(failures);
            assert!(secs >= previous, "backoff went down at {failures}");
            previous = secs;
        }
    }

    #[test]
    fn a_busy_port_waits_a_long_interval_never_the_first_rung() {
        // Requirement: never hammer another process's port. The supervisor uses
        // the fixed re-probe interval (not the 1s rung) for `Attempt::PortBusy`.
        assert!(PORT_BUSY_REPROBE_SECS >= 60);
        assert!(backoff_secs(1) < PORT_BUSY_REPROBE_SECS);
        // It is still far below the failure ceiling: a port that frees up must be
        // picked up in about a minute, not in 30.
        assert!(PORT_BUSY_REPROBE_SECS < MAX_BACKOFF_SECS);
    }

    #[test]
    fn the_chunk_label_is_the_23_byte_start_time_format() {
        // Chunk contract `parameters` is `YYYY-MM-DD HH:MM:SS.MS` (23 ASCII
        // bytes, single SPACE separator only); the shape check is the contract
        // crate's own `is_valid_chunk_label`.
        assert_eq!(
            timeline_chunk_parameters("2026-12-26 00:00:00.000").unwrap(),
            b"2026-12-26 00:00:00.000"
        );
        // Old/invalid shapes are refused before anything goes on the wire.
        for bad in [
            "",
            "20261226",
            "2026-12-26",
            "2026-12-26T00:00:00.000",
            "2026-12-26 00:00:00",
            "2026-12-26 00:00:00.00",
            "2026-12-26_00:00:00.000",
            "日本語",
        ] {
            assert!(timeline_chunk_parameters(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn the_initial_state_is_an_empty_timeline() {
        // The v4 EB2 contract accepts empty bytes / trimmed `null` as the
        // initial (never-published) empty state; legacy plain JSON is rejected.
        assert_eq!(TIMELINE_INITIAL_STATE, b"null");
        assert!(entei_freenet_contract::parse_state(TIMELINE_INITIAL_STATE)
            .expect("null must parse")
            .records
            .is_empty());
    }

    #[test]
    fn the_state_decode_command_returns_json_for_eb2_and_rejects_legacy_eb1_and_json() {
        // EB2 (block list): the browser has no brotli decoder, so the web layer
        // hands the raw bytes to this command and gets JSON text.
        let empty = entei_freenet_contract::TimelineState::default();
        let eb2 = entei_freenet_contract::encode_state(&empty).expect("encode");
        assert!(eb2.starts_with(b"EB2"), "encode_state must produce EB2");
        let decoded = freenet_timeline_state_decode(eb2.clone()).expect("EB2 must decode");
        let value: serde_json::Value = serde_json::from_str(&decoded).expect("JSON text");
        assert_eq!(value["schema_version"], 1);
        assert_eq!(value["records"].as_array().map(Vec::len), Some(0));
        use entei_freenet_contract::{
            canonical_record_id, author_id_for_keys, hex_encode, record_signing_payload,
            RecordKind, TimelineRecord, RECORD_DOMAIN, REQUIRED_ALGS,
        };
        let keys = freenet_crypto::SigningKeySet::from_seed(&[0x11u8; 32], REQUIRED_ALGS)
            .expect("fixed seed must derive a key set");
        let author = author_id_for_keys(&keys.verifying_keys()).expect("author id");
        let id = canonical_record_id(
            RecordKind::Post,
            &author,
            "hello",
            100,
            "",
        );
        let mut record = TimelineRecord {
            id,
            kind: RecordKind::Post,
            author,
            name: "Yosia".to_string(),
            handle: "@yosia".to_string(),
            message: "hello".to_string(),
            created_at: 100,
            parent: None,
            reply_to_copy: None,
            comments_enabled: None,
            extra: None,
            pubkey: hex_encode(&keys.verifying_keys().to_bytes()),
            sig: String::new(),
        };
        let payload = record_signing_payload(&record);
        let sig = keys.sign(RECORD_DOMAIN, &payload).expect("signing");
        record.sig = hex_encode(&sig.to_bytes());
        let one = entei_freenet_contract::TimelineState {
            schema_version: entei_freenet_contract::SCHEMA_VERSION,
            records: vec![record.clone()],
        };
        let eb2_one = entei_freenet_contract::encode_state(&one).expect("encode");
        assert!(eb2_one.starts_with(b"EB2"));
        // Legacy EB1 (`b"EB1"` + one brotli stream of the whole state) is
        // REJECTED by the current EB2-only contract; only retired migration
        // decoding accepts it.
        let block_len =
            u32::from_be_bytes([eb2_one[8], eb2_one[9], eb2_one[10], eb2_one[11]]) as usize;
        let mut eb1 = b"EB1".to_vec();
        eb1.extend_from_slice(&eb2_one[12..12 + block_len]);
        assert!(
            freenet_timeline_state_decode(eb1).is_err(),
            "legacy EB1 must be rejected by the current contract decoder"
        );
        // Legacy plain JSON is rejected too (empty/null is the initial state).
        let null = freenet_timeline_state_decode(TIMELINE_INITIAL_STATE.to_vec())
            .expect("null initial state must decode as empty");
        let value: serde_json::Value = serde_json::from_str(&null).expect("JSON text");
        assert_eq!(value["schema_version"], 1);
        assert_eq!(value["records"].as_array().map(Vec::len), Some(0));
        let old_json = br#"{"schema_version":1,"records":[]}"#.to_vec();
        assert!(
            freenet_timeline_state_decode(old_json).is_err(),
            "legacy plain JSON must be rejected"
        );
        // Empty bytes are the never-published empty state, not an error.
        let empty = freenet_timeline_state_decode(Vec::new()).expect("empty must decode");
        assert!(empty.contains("\"records\":[]"));
        // Unrecognized bytes fail closed (the web layer treats null as invalid,
        // never as an empty timeline).
        assert!(freenet_timeline_state_decode(b"not a state".to_vec()).is_err());
        // Capacity overflow keeps the structured `CHUNK_CAPACITY_EXCEEDED` marker.
        let over = vec![0u8; entei_freenet_contract::MAX_STATE_BYTES + 1];
        let error = freenet_timeline_state_decode(over).unwrap_err();
        assert!(
            error.contains(entei_freenet_contract::CAPACITY_EXCEEDED_CODE),
            "{error}"
        );
    }

    #[test]
    fn the_board_state_decode_command_returns_chunks_json_for_eb1_and_legacy_json() {
        use entei_freenet_timeline_board_contract::{encode_state, BoardState};

        let board = BoardState::new(vec![
            "2026-12-26 00:00:00.000".to_string(),
            "2026-12-26 13:45:01.123".to_string(),
        ]);
        // EB1 (`b"EB1"` + brotli JSON): the real Board GET answer path.
        let eb1 = encode_state(&board).expect("encode");
        assert!(eb1.starts_with(b"EB1"));
        let decoded = freenet_timeline_board_state_decode(eb1).expect("EB1 board must decode");
        let value: serde_json::Value = serde_json::from_str(&decoded).expect("JSON text");
        assert_eq!(
            value["chunks"].as_array().map(Vec::len),
            Some(2),
            "the board JSON must carry the chunks list, got {decoded}"
        );
        assert_eq!(value["chunks"][0], "2026-12-26 00:00:00.000");
        // Legacy plain JSON is accepted too.
        let legacy = freenet_timeline_board_state_decode(
            br#"{"chunks":["2026-12-26 00:00:00.000"]}"#.to_vec(),
        )
        .expect("legacy board JSON must decode");
        let value: serde_json::Value = serde_json::from_str(&legacy).expect("JSON text");
        assert_eq!(value["chunks"].as_array().map(Vec::len), Some(1));
        // An unpublished board (`null` / empty) decodes to JSON `null`, not an error.
        let null = freenet_timeline_board_state_decode(b"null".to_vec()).expect("null must decode");
        assert_eq!(null, "null");
        let empty = freenet_timeline_board_state_decode(Vec::new()).expect("empty must decode");
        assert_eq!(empty, "null");
        // A CHUNK state (`{schema_version, records}`) is NOT a board and must
        // fail closed here (this was the real bug: feeding it to the wrong
        // decoder dropped the board).
        assert!(
            freenet_timeline_board_state_decode(
                br#"{"schema_version":1,"records":[]}"#.to_vec()
            )
            .is_err(),
            "a chunk state must not decode as a board"
        );
        assert!(freenet_timeline_board_state_decode(b"not a state".to_vec()).is_err());
    }

    #[test]
    fn the_profile_person_handle_backup_decode_commands_return_json_for_eb1_and_legacy() {
        // Every non-timeline contract now stores `b"EB1"` + brotli JSON. The
        // web layer hands the raw bytes to these commands; legacy raw JSON
        // still parses, and `null`/empty decode to JSON `null`.
        let profile = entei_freenet_profile_contract::ProfileState {
            version: 1,
            handle: "@yosia".to_string(),
            display_name: "Yosia".to_string(),
            bio: String::new(),
            avatar: None,
            avatar_mime: String::new(),
            updated_at: 0,
            history: Vec::new(),
            pubkey: String::new(),
            sig: String::new(),
        };
        let eb1 = entei_freenet_profile_contract::encode_state(&profile).expect("encode");
        assert!(eb1.starts_with(b"EB1"));
        let decoded = freenet_profile_state_decode(Some(eb1), None, None).expect("profile EB1 must decode");
        let parsed: serde_json::Value = serde_json::from_str(&decoded).expect("JSON text");
        assert_eq!(parsed["handle"], "@yosia");
        let legacy = serde_json::to_vec(&profile).expect("legacy JSON");
        let decoded = freenet_profile_state_decode(Some(legacy), None, None).expect("profile legacy must decode");
        assert!(decoded.contains("@yosia"));
        assert_eq!(
            freenet_profile_state_decode(Some(b"null".to_vec()), None, None).expect("null must decode"),
            "null"
        );
        assert_eq!(
            freenet_profile_state_decode(Some(Vec::new()), None, None).expect("empty must decode"),
            "null"
        );
        assert!(freenet_profile_state_decode(Some(b"not a state".to_vec()), None, None).is_err());

        let handle: entei_freenet_handle_contract::HandleState =
            serde_json::from_value(serde_json::json!({
                "handle": "yosiakefas",
                "owner": "owner",
                "pubkey": "",
                "sig": "",
                "claimed_at": 0,
                "released": false
            }))
            .expect("handle fixture");
        let eb1 = entei_freenet_handle_contract::encode_state(&handle).expect("encode");
        let decoded = freenet_handle_state_decode(eb1).expect("handle EB1 must decode");
        assert!(decoded.contains("yosiakefas"));
        let legacy = serde_json::to_vec(&handle).expect("legacy JSON");
        assert!(freenet_handle_state_decode(legacy)
            .expect("handle legacy must decode")
            .contains("yosiakefas"));
        assert_eq!(
            freenet_handle_state_decode(b"null".to_vec()).expect("null must decode"),
            "null"
        );

        let backup: entei_freenet_identity_backup_contract::IdentityBackupState =
            serde_json::from_value(serde_json::json!({
                "owner": "owner",
                "pubkey": "",
                "sig": "",
                "blob": "aGVsbG8=",
                "version": 1,
                "updated_at": 0
            }))
            .expect("backup fixture");
        let eb1 =
            entei_freenet_identity_backup_contract::encode_state(&backup).expect("encode");
        let decoded =
            freenet_identity_backup_state_decode(eb1).expect("backup EB1 must decode");
        assert!(decoded.contains("aGVsbG8="));
        let legacy = serde_json::to_vec(&backup).expect("legacy JSON");
        assert!(freenet_identity_backup_state_decode(legacy)
            .expect("backup legacy must decode")
            .contains("aGVsbG8="));
        assert_eq!(
            freenet_identity_backup_state_decode(b"null".to_vec()).expect("null must decode"),
            "null"
        );

        let person: entei_freenet_person_contract::PersonBundleState =
            serde_json::from_value(serde_json::json!({
                "bundle_version": 1,
                "updated_at": 0,
                "handle": "@yosia",
                "discord_id": "",
                "identity_backup": null,
                "profile": {
                    "display_name": "Yosia",
                    "bio": "",
                    "avatar": null,
                    "avatar_mime": ""
                },
                "likes": { "liked_post_ids": [] },
                "posts": [],
                "pubkey": "",
                "sig": ""
            }))
            .expect("person fixture");
        let eb1 = entei_freenet_person_contract::encode_state(&person).expect("encode");
        let decoded = freenet_person_state_decode(eb1).expect("person EB1 must decode");
        assert!(decoded.contains("@yosia"));
        let legacy = serde_json::to_vec(&person).expect("legacy JSON");
        assert!(freenet_person_state_decode(legacy)
            .expect("person legacy must decode")
            .contains("@yosia"));
        assert_eq!(
            freenet_person_state_decode(b"null".to_vec()).expect("null must decode"),
            "null"
        );
    }

    #[test]
    fn the_board_state_decode_command_rejects_state_over_the_stored_cap() {
        let cap = entei_freenet_timeline_board_contract::MAX_STATE_BYTES;
        // One byte past the board contract's 10 MiB stored cap is rejected
        // BEFORE parsing (the same cap `read_state` enforces).
        let oversized = vec![b' '; cap + 1];
        let error = freenet_timeline_board_state_decode(oversized)
            .expect_err("over-cap board state must be rejected");
        assert!(error.contains("MAX_STATE_BYTES"), "{error}");
    }

    #[test]
    fn the_state_decode_command_rejects_bad_schema_and_duplicate_ids() {
        // Two valid signed records sharing one id are rejected (identical
        // duplicates are NOT silently collapsed, matching `validate_state`).
        use entei_freenet_contract::{
            author_id_for_keys, canonical_record_id, encode_state_with_threads, hex_encode,
            record_signing_payload, RecordKind, TimelineRecord, TimelineState, RECORD_DOMAIN,
            REQUIRED_ALGS,
        };
        let keys = freenet_crypto::SigningKeySet::from_seed(&[0x11u8; 32], REQUIRED_ALGS)
            .expect("fixed seed must derive a key set");
        let author = author_id_for_keys(&keys.verifying_keys()).expect("author id");
        let id = canonical_record_id(RecordKind::Post, &author, "hello", 100, "");
        let mut record = TimelineRecord {
            id,
            kind: RecordKind::Post,
            author,
            name: "Yosia".to_string(),
            handle: "@yosia".to_string(),
            message: "hello".to_string(),
            created_at: 100,
            parent: None,
            reply_to_copy: None,
            comments_enabled: None,
            extra: None,
            pubkey: hex_encode(&keys.verifying_keys().to_bytes()),
            sig: String::new(),
        };
        let payload = record_signing_payload(&record);
        let sig = keys.sign(RECORD_DOMAIN, &payload).expect("signing");
        record.sig = hex_encode(&sig.to_bytes());

        // schema_version 0 fails closed (forward-compatible reads accept >= 1
        // only; see `the_state_decode_command_reads_future_schema_versions_forward_compatibly`).
        // A record is included so the encoder actually emits a block envelope
        // carrying the schema_version (an empty record list emits no block).
        let wrong_schema = encode_state_with_threads(
            &TimelineState {
                schema_version: 0,
                records: vec![record.clone()],
            },
            1,
        )
        .expect("encode schema v0");
        let error = freenet_timeline_state_decode(wrong_schema)
            .expect_err("schema_version 0 must be rejected");
        assert!(error.contains("unsupported schema_version"), "{error}");

        let state = TimelineState {
            schema_version: entei_freenet_contract::SCHEMA_VERSION,
            records: vec![record.clone(), record],
        };
        let bytes = encode_state_with_threads(&state, 1).expect("encode EB2");
        let error = freenet_timeline_state_decode(bytes)
            .expect_err("duplicate record ids must be rejected");
        assert!(error.contains("duplicate record id inside one block"), "{error}");
    }

    #[test]
    fn the_state_decode_command_reads_future_schema_versions_forward_compatibly() {
        // Rollback safety: the contract WASM stays `schema_version == 1` (no
        // rebuild, no key rotation), but the host READ decoder accepts a future
        // `schema_version >= 1` so a rolled-back old client keeps the records
        // written by a newer generation — with every safety rule intact.
        use entei_freenet_contract::{
            author_id_for_keys, canonical_record_id, encode_state_with_threads, hex_encode,
            record_signing_payload, RecordKind, TimelineRecord, TimelineState, RECORD_DOMAIN,
            REQUIRED_ALGS,
        };
        let keys = freenet_crypto::SigningKeySet::from_seed(&[0x11u8; 32], REQUIRED_ALGS)
            .expect("fixed seed must derive a key set");
        let author = author_id_for_keys(&keys.verifying_keys()).expect("author id");
        let sign = |mut record: TimelineRecord| -> TimelineRecord {
            let payload = record_signing_payload(&record);
            let sig = keys.sign(RECORD_DOMAIN, &payload).expect("signing");
            record.sig = hex_encode(&sig.to_bytes());
            record
        };
        let post_id = canonical_record_id(RecordKind::Post, &author, "hello", 100, "");
        let post = sign(TimelineRecord {
            id: post_id.clone(),
            kind: RecordKind::Post,
            author: author.clone(),
            name: "Yosia".to_string(),
            handle: "@yosia".to_string(),
            message: "hello".to_string(),
            created_at: 100,
            parent: None,
            reply_to_copy: None,
            comments_enabled: None,
            extra: None,
            pubkey: hex_encode(&keys.verifying_keys().to_bytes()),
            sig: String::new(),
        });
        let delete_id = canonical_record_id(RecordKind::Delete, &author, "delete", 200, &post_id);
        let delete = sign(TimelineRecord {
            id: delete_id.clone(),
            kind: RecordKind::Delete,
            author: author.clone(),
            name: "Yosia".to_string(),
            handle: "@yosia".to_string(),
            message: "delete".to_string(),
            created_at: 200,
            parent: Some(post_id.clone()),
            reply_to_copy: None,
            comments_enabled: None,
            extra: None,
            pubkey: hex_encode(&keys.verifying_keys().to_bytes()),
            sig: String::new(),
        });

        // schema_version 2 EB2: decoded with the delete pass applied (post
        // tombstoned, authorized delete marker live) as canonical v1 JSON.
        let future = encode_state_with_threads(
            &TimelineState {
                schema_version: 2,
                records: vec![post.clone(), delete],
            },
            1,
        )
        .expect("encode schema v2");
        assert!(future.starts_with(b"EB2"));
        let decoded = freenet_timeline_state_decode(future).expect("schema v2 EB2 must decode");
        let value: serde_json::Value = serde_json::from_str(&decoded).expect("JSON text");
        assert_eq!(value["schema_version"], 1);
        let ids: Vec<&str> = value["records"]
            .as_array()
            .expect("records array")
            .iter()
            .map(|record| record["id"].as_str().expect("record id"))
            .collect();
        assert_eq!(
            ids,
            vec![delete_id.as_str()],
            "the post must be tombstoned and only the delete marker live"
        );

        // An invalid (forged) record inside a schema_version 2 block stays
        // rejected (signed over a message that does not match its canonical id).
        let mut forged = post.clone();
        forged.message = "tampered".to_string();
        let forged = sign(forged);
        let invalid_future = encode_state_with_threads(
            &TimelineState {
                schema_version: 2,
                records: vec![forged],
            },
            1,
        )
        .expect("encode forged schema v2");
        let error = freenet_timeline_state_decode(invalid_future)
            .expect_err("an invalid record in schema v2 must be rejected");
        assert!(error.contains("invalid record in state"), "{error}");

        // Duplicate ids inside one schema_version 2 block stay rejected.
        let duplicate_future = encode_state_with_threads(
            &TimelineState {
                schema_version: 2,
                records: vec![post.clone(), post],
            },
            1,
        )
        .expect("encode duplicate schema v2");
        let error = freenet_timeline_state_decode(duplicate_future)
            .expect_err("duplicate ids inside one block must be rejected");
        assert!(error.contains("duplicate record id inside one block"), "{error}");
    }

    #[test]
    fn the_board_state_decode_command_reads_future_schema_versions_forward_compatibly() {
        use entei_freenet_timeline_board_contract::{encode_state, BoardState};
        let chunks = vec!["2026-12-26 00:00:00.000".to_string()];
        // schema_version 2 (future generation) decodes forward-compatibly to the
        // canonical `schema_version: 1` board JSON.
        let future = serde_json::to_vec(&serde_json::json!({
            "schema_version": 2,
            "chunks": chunks,
        }))
        .expect("board JSON");
        let decoded =
            freenet_timeline_board_state_decode(future).expect("schema v2 board must decode");
        let value: serde_json::Value = serde_json::from_str(&decoded).expect("JSON text");
        assert_eq!(value["schema_version"], 1);
        assert_eq!(value["chunks"][0], "2026-12-26 00:00:00.000");

        // The EB1 (brotli) branch of the forward-compatible reader decodes the
        // contract's EB1 bytes identically.
        let eb1 = encode_state(&BoardState::new(chunks.clone())).expect("encode EB1");
        assert!(eb1.starts_with(b"EB1"));
        let parsed = parse_board_forward_compatible(&eb1)
            .expect("EB1 must decode forward-compatibly")
            .expect("board present");
        assert_eq!(parsed.schema_version, 1);
        assert_eq!(parsed.chunks, chunks);

        // schema_version 0 / negative / fractional / non-number fail closed.
        for bad in [
            serde_json::json!({ "schema_version": 0, "chunks": chunks }),
            serde_json::json!({ "schema_version": -1, "chunks": chunks }),
            serde_json::json!({ "schema_version": 1.5, "chunks": chunks }),
            serde_json::json!({ "schema_version": "2", "chunks": chunks }),
        ] {
            let bytes = serde_json::to_vec(&bad).expect("JSON");
            let error = freenet_timeline_board_state_decode(bytes)
                .expect_err("non-forward-compatible schema must be rejected");
            assert!(
                error.contains("timeline board state could not be decoded"),
                "{error}"
            );
        }
        // schema_version 0 triggers the forward-compatible fallback (parse_board
        // rejects it as `unsupported schema_version`) and is rejected there too.
        let zero = serde_json::to_vec(&serde_json::json!({
            "schema_version": 0,
            "chunks": chunks,
        }))
        .expect("JSON");
        let error = freenet_timeline_board_state_decode(zero)
            .expect_err("schema_version 0 must be rejected");
        assert!(error.contains("unsupported schema_version"), "{error}");
    }

    /// Splits an `EB2` byte stream into its individual encoded block slices
    /// (`tag ‖ u32be len ‖ payload`).
    fn eb2_blocks(bytes: &[u8]) -> Vec<Vec<u8>> {
        assert!(bytes.starts_with(b"EB2"));
        let count = u32::from_be_bytes([bytes[3], bytes[4], bytes[5], bytes[6]]) as usize;
        let mut offset = 7usize;
        let mut out = Vec::with_capacity(count);
        for _ in 0..count {
            let len = u32::from_be_bytes([
                bytes[offset + 1],
                bytes[offset + 2],
                bytes[offset + 3],
                bytes[offset + 4],
            ]) as usize;
            let end = offset + 5 + len;
            out.push(bytes[offset..end].to_vec());
            offset = end;
        }
        assert_eq!(offset, bytes.len());
        out
    }

    /// Rebuilds an `EB2` stream from encoded block slices (caller orders them).
    fn eb2_from_blocks(blocks: &[Vec<u8>]) -> Vec<u8> {
        let mut out = b"EB2".to_vec();
        out.extend_from_slice(&(blocks.len() as u32).to_be_bytes());
        for block in blocks {
            out.extend_from_slice(block);
        }
        out
    }

    /// Sorts blocks by the contract's canonical order (blake3 asc, bytes tie).
    fn eb2_canonical_from_blocks(mut blocks: Vec<Vec<u8>>) -> Vec<u8> {
        blocks.sort_by(|a, b| {
            blake3::hash(a)
                .as_bytes()
                .cmp(blake3::hash(b).as_bytes())
                .then_with(|| a.cmp(b))
        });
        eb2_from_blocks(&blocks)
    }

    #[test]
    fn the_state_decode_command_rejects_broken_v1_and_v2_state_invariants() {
        // The forward-compatible path must enforce the same four invariants as
        // the contract's `stored_state_is_valid` — both for current v1 states
        // (rejected by `decode_state_canonical` before any fallback) and for
        // future v2 states (rejected by the fallback guards).
        use entei_freenet_contract::{
            author_id_for_keys, canonical_record_id, encode_state_with_threads, hex_encode,
            record_signing_payload, RecordKind, TimelineRecord, TimelineState, RECORD_DOMAIN,
            REQUIRED_ALGS,
        };
        let keys = freenet_crypto::SigningKeySet::from_seed(&[0x22u8; 32], REQUIRED_ALGS)
            .expect("fixed seed must derive a key set");
        let author = author_id_for_keys(&keys.verifying_keys()).expect("author id");
        let pubkey = hex_encode(&keys.verifying_keys().to_bytes());
        let sign = |mut record: TimelineRecord| -> TimelineRecord {
            let payload = record_signing_payload(&record);
            let sig = keys.sign(RECORD_DOMAIN, &payload).expect("signing");
            record.sig = hex_encode(&sig.to_bytes());
            record
        };
        let post = |created_at: u64, name: &str, extra_len: usize| -> TimelineRecord {
            let id = canonical_record_id(RecordKind::Post, &author, "hello", created_at, "");
            let extra = if extra_len == 0 {
                None
            } else {
                let mut map = serde_json::Map::new();
                map.insert(
                    "x".to_string(),
                    serde_json::Value::String("a".repeat(extra_len)),
                );
                Some(map)
            };
            sign(TimelineRecord {
                id,
                kind: RecordKind::Post,
                author: author.clone(),
                name: name.to_string(),
                handle: "@yosia".to_string(),
                message: "hello".to_string(),
                created_at,
                parent: None,
                reply_to_copy: None,
                comments_enabled: None,
                extra,
                pubkey: pubkey.clone(),
                sig: String::new(),
            })
        };
        let encode = |schema_version: u32, records: &[TimelineRecord]| -> Vec<u8> {
            encode_state_with_threads(
                &TimelineState {
                    schema_version,
                    records: records.to_vec(),
                },
                1,
            )
            .expect("encode")
        };

        // Invariant 1 — non-canonical block order (two blocks, reversed).
        let a = post(100, "a", 0);
        let b = post(200, "b", 0);
        for schema_version in [1u32, 2] {
            let mut blocks = eb2_blocks(&encode(schema_version, std::slice::from_ref(&a)));
            blocks.extend(eb2_blocks(&encode(schema_version, std::slice::from_ref(&b))));
            assert_eq!(blocks.len(), 2);
            blocks.sort_by(|x, y| {
                blake3::hash(x)
                    .as_bytes()
                    .cmp(blake3::hash(y).as_bytes())
                    .then_with(|| x.cmp(y))
            });
            blocks.reverse();
            let error = freenet_timeline_state_decode(eb2_from_blocks(&blocks))
                .expect_err("non-canonical block order must be rejected");
            assert!(
                error.contains("EB2 blocks are not in canonical order"),
                "v{schema_version}: {error}"
            );
        }

        // Invariant 3 — dead block: 50 large posts (all deleted by authorized
        // markers with older `created_at`) fill the first block(s) entirely;
        // that block has no retained winning record left.
        let mut dead_records = Vec::new();
        let mut markers = Vec::new();
        for i in 0..50u64 {
            let post = post(1000 + i, "Yosia", 4000);
            let delete_created = 1 + i;
            let delete_id = canonical_record_id(
                RecordKind::Delete,
                &author,
                "delete",
                delete_created,
                &post.id,
            );
            let marker = sign(TimelineRecord {
                id: delete_id,
                kind: RecordKind::Delete,
                author: author.clone(),
                name: "Yosia".to_string(),
                handle: "@yosia".to_string(),
                message: "delete".to_string(),
                created_at: delete_created,
                parent: Some(post.id.clone()),
                reply_to_copy: None,
                comments_enabled: None,
                extra: None,
                pubkey: pubkey.clone(),
                sig: String::new(),
            });
            dead_records.push(post);
            markers.push(marker);
        }
        dead_records.extend(markers);
        for schema_version in [1u32, 2] {
            let bytes = encode(schema_version, &dead_records);
            assert!(
                eb2_blocks(&bytes).len() >= 2,
                "fixture must spill into >= 2 blocks"
            );
            let error = freenet_timeline_state_decode(bytes)
                .expect_err("dead block must be rejected");
            assert!(
                error.contains("EB2 block has no retained winning record left"),
                "v{schema_version}: {error}"
            );
        }

        // Invariant 2 — duplicate slot redundancy budget: 1026 blocks each with
        // one valid record sharing the SAME id but a different signed `name`
        // (mutable, excluded from the canonical id) → 1025 duplicate slots >
        // max(1 unique, MAX_DUPLICATE_RECORD_SLOTS = 1024).
        let mut variants = Vec::with_capacity(1026);
        for i in 0..1026u64 {
            variants.push(post(100, &format!("user{i}"), 0));
        }
        for schema_version in [1u32, 2] {
            let mut blocks = Vec::with_capacity(variants.len());
            for record in &variants {
                let mut parts =
                    eb2_blocks(&encode(schema_version, std::slice::from_ref(record)));
                assert_eq!(parts.len(), 1);
                blocks.push(parts.remove(0));
            }
            let error = freenet_timeline_state_decode(eb2_canonical_from_blocks(blocks))
                .expect_err("duplicate slot overflow must be rejected");
            assert!(
                error.contains("excessive duplicate record slots in state"),
                "v{schema_version}: {error}"
            );
        }

        // Invariant 4 — pending delete/purge marker cap: 4097 valid delete
        // markers whose parent id is absent (> MAX_PENDING_MARKERS = 4096).
        let mut pending = Vec::with_capacity(4097);
        for i in 0..4097u64 {
            let created_at = 20_000 + i;
            let parent = format!("{:064x}", 0xdead_0000_0000u64 + i);
            let id = canonical_record_id(
                RecordKind::Delete,
                &author,
                "delete",
                created_at,
                &parent,
            );
            pending.push(sign(TimelineRecord {
                id,
                kind: RecordKind::Delete,
                author: author.clone(),
                name: "Yosia".to_string(),
                handle: "@yosia".to_string(),
                message: "delete".to_string(),
                created_at,
                parent: Some(parent),
                reply_to_copy: None,
                comments_enabled: None,
                extra: None,
                pubkey: pubkey.clone(),
                sig: String::new(),
            }));
        }
        for schema_version in [1u32, 2] {
            let bytes = encode(schema_version, &pending);
            let error = freenet_timeline_state_decode(bytes)
                .expect_err("pending marker overflow must be rejected");
            assert!(
                error.contains("too many pending delete/purge markers"),
                "v{schema_version}: {error}"
            );
        }
    }

    #[test]
    fn the_state_decode_forward_paths_reject_explicit_null_schema_version() {
        // An explicit `"schema_version": null` is a PRESENT invalid value and
        // fails closed; a missing key still reads as the contract default (1).
        let error = parse_forward_compatible_block(br#"{"schema_version":null,"records":[]}"#)
            .expect_err("explicit null schema_version must be rejected");
        assert!(error.contains("unsupported schema_version"), "{error}");
        assert!(
            parse_forward_compatible_block(br#"{"records":[]}"#)
                .expect("missing schema_version reads as 1")
                .is_empty()
        );
        // Board: the command rejects explicit null fail-closed, and the
        // forward-compatible helper rejects it with the schema-version error.
        assert!(freenet_timeline_board_state_decode(
            br#"{"schema_version":null,"chunks":[]}"#.to_vec()
        )
        .is_err());
        let error = parse_board_forward_compatible(
            br#"{"schema_version":null,"chunks":[]}"#.as_slice(),
        )
        .expect_err("explicit null schema_version must be rejected");
        assert!(error.contains("unsupported schema_version"), "{error}");
    }

    #[test]
    fn the_board_state_decode_forward_path_rejects_bad_duplicate_or_cross_day_labels() {
        let board = |chunks: Vec<&str>| -> Vec<u8> {
            serde_json::to_vec(&serde_json::json!({
                "schema_version": 2,
                "chunks": chunks,
            }))
            .expect("board JSON")
        };
        // Invalid label format (hour 25).
        let error = freenet_timeline_board_state_decode(board(vec!["2026-12-26 25:00:00.000"]))
            .expect_err("invalid chunk label must be rejected");
        assert!(error.contains("invalid chunk label"), "{error}");
        // Non-date label.
        let error = freenet_timeline_board_state_decode(board(vec!["2026-13-01 00:00:00.000"]))
            .expect_err("invalid calendar date label must be rejected");
        assert!(error.contains("invalid chunk label"), "{error}");
        // Duplicate label.
        let error = freenet_timeline_board_state_decode(board(vec![
            "2026-12-26 00:00:00.000",
            "2026-12-26 00:00:00.000",
        ]))
        .expect_err("duplicate chunk label must be rejected");
        assert!(error.contains("duplicate chunk label"), "{error}");
        // Cross-day labels (must all be on the same day).
        let error = freenet_timeline_board_state_decode(board(vec![
            "2026-12-26 00:00:00.000",
            "2026-12-27 00:00:00.000",
        ]))
        .expect_err("cross-day chunk labels must be rejected");
        assert!(error.contains("chunk labels span more than one day"), "{error}");
        // Same-day branch-suffix labels are accepted (canonical order kept).
        let decoded = freenet_timeline_board_state_decode(board(vec![
            "2026-12-26 00:00:00.000-2",
            "2026-12-26 00:00:00.000",
        ]))
        .expect("same-day branch labels must decode");
        let value: serde_json::Value = serde_json::from_str(&decoded).expect("JSON text");
        assert_eq!(value["schema_version"], 1);
        assert_eq!(value["chunks"].as_array().map(Vec::len), Some(2));
    }

    #[test]
    fn retired_non_timeline_contract_ids_are_recorded() {
        // The 2026-12 cap rotation's previous ids stay listed explicitly (see
        // each crate's wasm/README.md + docs/FREENET_SOCIAL_TIMELINE.md).
        assert!(RETIRED_NON_TIMELINE_CONTRACT_IDS
            .contains(&"4TNBWeZ6uujxjfUbXGPM7KpMkBneZvQHG9hNv3hWDx1G"));
        assert!(RETIRED_NON_TIMELINE_CONTRACT_IDS
            .contains(&"Cz5t5Pt4BnAaCtBRSoEMc35NJ2xYxtmZi6aZ6Xb2kTTC"));
        assert!(RETIRED_NON_TIMELINE_CONTRACT_IDS
            .contains(&"T2AYVvJVj136wHGhcpyaDVJtewnKEHEUZgsNpyHVLkT"));
        assert!(RETIRED_NON_TIMELINE_CONTRACT_IDS
            .contains(&"DYzwu5xFW7oRAfFJJmzRB3ZWhYcZyn6CpELnsmtuN9jJ"));
        assert!(RETIRED_NON_TIMELINE_CONTRACT_IDS
            .contains(&"CzD9pUQS2kKxsSuC3B87AwSwXKMmKfuBQf968ETyvTnP"));
        assert!(RETIRED_NON_TIMELINE_CONTRACT_IDS
            .contains(&"45vLbwtC3MrVg1576iS26JQquxQNgWkRtCeTn2wUqTpm"));
        // None of them is the current directory instance.
        assert!(!RETIRED_NON_TIMELINE_CONTRACT_IDS.contains(&DIRECTORY_CONTRACT_ID));
    }

    #[test]
    fn the_chunk_and_board_ids_match_the_contract_pins() {
        // Current pins (Wave 1: v4 chunk code hash `1bf56d44…`, CRDT Board code
        // hash `8a4e0e29…`). Both are derived from the WASM this binary embeds —
        // a rebuilt artifact changes them and this pin is the reminder that the
        // web layer must follow.
        #[cfg(entei_freenet_contract_wasm)]
        assert_eq!(
            freenet_timeline_chunk_contract_id("2026-12-26 00:00:00.000".to_string()).unwrap(),
            "C3SnLm9ZiJHDp5S4XkRezFEmTYHVdM86oFGDZ5pZzxP8"
        );
        #[cfg(entei_timeline_board_contract_wasm)]
        assert_eq!(
            freenet_timeline_board_contract_id("2026-12-26".to_string()).unwrap(),
            "FAyJgfEdrmogMcCA1DPxLPK9Q9LMN9NwePf7uG9GvF3z"
        );
        // Both ids must parse as the node's own key type.
        for id in [
            #[cfg(entei_freenet_contract_wasm)]
            freenet_timeline_chunk_contract_id("2026-12-26 00:00:00.000".to_string()).unwrap(),
            #[cfg(entei_timeline_board_contract_wasm)]
            freenet_timeline_board_contract_id("2026-12-26".to_string()).unwrap(),
        ] {
            let parsed: freenet_stdlib::prelude::ContractInstanceId = id
                .parse()
                .expect("contract id must parse");
            assert_eq!(parsed.to_string(), id);
        }
        // A different chunk start time / different day is a different instance.
        #[cfg(entei_freenet_contract_wasm)]
        assert_ne!(
            freenet_timeline_chunk_contract_id("2026-12-26 00:00:00.000".to_string()).unwrap(),
            freenet_timeline_chunk_contract_id("2026-12-27 00:00:00.000".to_string()).unwrap()
        );
        #[cfg(entei_timeline_board_contract_wasm)]
        assert_ne!(
            freenet_timeline_board_contract_id("2026-12-26".to_string()).unwrap(),
            freenet_timeline_board_contract_id("2026-12-27".to_string()).unwrap()
        );
        // Invalid date labels are refused.
        assert!(freenet_timeline_board_contract_id("".to_string()).is_err());
        assert!(freenet_timeline_board_contract_id("20261226".to_string()).is_err());
        assert!(freenet_timeline_board_contract_id("2026-13-01".to_string()).is_err());
    }

    #[cfg(entei_freenet_contract_wasm)]
    #[test]
    fn the_embedded_wasm_derives_the_chunk_instance_id_from_a_label() {
        // The one check that catches the real failure mode: a contract source
        // change without rebuilding/replacing the committed WASM. The chunk
        // instance id is derived from code hash + the label parameters.
        use freenet_stdlib::prelude::{ContractCode, ContractInstanceId, Parameters};

        let parameters = timeline_chunk_parameters("2026-12-26 00:00:00.000").unwrap();
        let code = ContractCode::from(TIMELINE_CONTRACT_WASM.to_vec());
        let derived = ContractInstanceId::from_params_and_code(
            Parameters::from(parameters.clone()),
            code,
        );
        assert_eq!(
            derived.to_string(),
            "C3SnLm9ZiJHDp5S4XkRezFEmTYHVdM86oFGDZ5pZzxP8",
            "crates/entei-freenet-contract/wasm/entei_freenet_contract.wasm does not match \
             the pinned code hash — rebuild it (see that directory's README)"
        );
        assert_eq!(
            timeline_contract_id(&parameters).unwrap(),
            derived.to_string()
        );
    }

    #[cfg(entei_freenet_contract_wasm)]
    #[test]
    fn the_embedded_wasm_is_a_wasm_module_not_the_fdev_package_header() {
        // `fdev build` writes an 8-byte version + 32-byte hash header before the
        // WASM magic. Handing that to wasmtime fails with an opaque error, so the
        // committed artifact must be the raw module (what
        // `cargo build --target wasm32-unknown-unknown` emits).
        assert!(
            TIMELINE_CONTRACT_WASM.starts_with(b"\0asm"),
            "the bundled contract must start with the WASM magic"
        );
    }

    #[cfg(entei_profile_contract_wasm)]
    #[test]
    fn the_profile_wasm_is_a_raw_module_too() {
        assert!(
            PROFILE_CONTRACT_WASM.starts_with(b"\0asm"),
            "the bundled profile contract must start with the WASM magic"
        );
        // `null` is what the contract reads as "nothing published yet".
        assert_eq!(PROFILE_INITIAL_STATE, b"null");
    }

    /// The app derives every identity's profile instance id itself (the web layer
    /// has no blake3), so this is the one place where that derivation is checked
    /// against the NODE's own: `ContractInstanceId::from_params_and_code` is what
    /// `put_contract_with_params` and the client API key off.
    #[cfg(entei_profile_contract_wasm)]
    #[test]
    fn the_profile_instance_id_matches_the_nodes_own_derivation() {
        use freenet_stdlib::prelude::{ContractCode, ContractInstanceId, Parameters};

        let parameters: Vec<u8> = (0u8..32).collect();
        let derived = profile_contract_id(&parameters).expect("the profile WASM is bundled");

        let code = ContractCode::from(PROFILE_CONTRACT_WASM.to_vec());
        let expected = ContractInstanceId::from_params_and_code(
            Parameters::from(parameters.clone()),
            code,
        );
        assert_eq!(
            derived,
            expected.to_string(),
            "the app derives a different profile instance id than the node"
        );
        // Frozen value: `base58(BLAKE3(code_hash ‖ parameters))` over the
        // committed WASM. It changes only when the profile WASM is rebuilt, and
        // then this pin is the reminder that every profile instance id moved.
        assert_eq!(derived, "CiyZMqEdRw88wrBSs8Hvc6UPf7dEoGA1ZzaJq9LwKWR2");

        // A different identity is a different instance: that is what makes the
        // contract single-writer per user.
        let other = profile_contract_id(&[0x33u8; IDENTITY_ID_LEN]).expect("bundled");
        assert_ne!(derived, other);
        // Empty parameters are the TIMELINE's instance shape, never a profile's.
        let empty = profile_contract_id(&[]).expect("bundled");
        assert_ne!(derived, empty);
        assert_ne!(other, empty);
    }

    /// The end-to-end proof for the chunk contract: a REAL local-mode executor
    /// over a temp dir, the committed chunk WASM with a `YYYY-MM-DD HH:MM:SS.MS`
    /// label as `parameters`, and the node's own answer afterwards.
    ///
    /// This is deliberately not mocked. The two things it can catch that no pure
    /// test can are (a) the committed WASM being rejected by wasmtime/the
    /// contract's `validate_state` — a `fdev build` artifact with its header
    /// would pass every hash test above and still fail here — and (b) the probe
    /// and the PUT disagreeing about "hosted", which would make the app re-PUT
    /// (or skip) on every launch.
    #[cfg(entei_freenet_contract_wasm)]
    #[test]
    fn puts_a_chunk_contract_with_label_parameters_into_a_real_local_node() {
        use freenet::config::ConfigArgs;
        use freenet::local_node::OperationMode;

        let root = std::env::temp_dir().join(format!(
            "entei-freenet-put-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let dirs = NodeDirs::under(&root);
        for dir in [&dirs.config, &dirs.data, &dirs.log] {
            std::fs::create_dir_all(dir).expect("node dirs must be creatable");
        }

        let parameters = timeline_chunk_parameters("2026-12-26 00:00:00.000").unwrap();
        let expected_id = timeline_contract_id(&parameters).expect("bundled");

        let outcome = tauri::async_runtime::block_on(async {
            let mut args = ConfigArgs::default();
            args.mode = Some(OperationMode::Local);
            args.ws_api.address = Some(std::net::IpAddr::V4(Ipv4Addr::LOCALHOST));
            args.ws_api.ws_api_port = Some(NODE_PORT);
            args.config_paths.config_dir = Some(dirs.config.clone());
            args.config_paths.data_dir = Some(dirs.data.clone());
            args.config_paths.log_dir = Some(dirs.log.clone());
            let config = args.build().await.expect("local config must build offline");
            let mut executor =
                freenet::local_node::Executor::from_config_local(std::sync::Arc::new(config))
                    .await
                    .expect("local executor must build");

            let put = freenet::local_node::put_contract_with_params(
                &mut executor,
                TIMELINE_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                TIMELINE_INITIAL_STATE.to_vec(),
            )
            .await;
            let hosted = freenet::local_node::contract_is_hosted(&mut executor, &expected_id).await;
            (put, hosted)
        });

        let _ = std::fs::remove_dir_all(&root);

        let key = outcome.0.expect("the chunk PUT must succeed");
        assert_eq!(key.id().to_string(), expected_id, "the node derived a different key from the bundled WASM + label");
        assert_eq!(outcome.1, Ok(true), "the chunk must be hosted after the PUT");
    }

    /// The chunk PUT must send exactly the bundled WASM with the LABEL bytes as
    /// `parameters` and the empty-timeline initial state, hashed to the derived
    /// instance id — otherwise the ring would host a key no UI dials.
    #[cfg(entei_freenet_contract_wasm)]
    #[test]
    fn the_timeline_chunk_put_parts_carry_the_label_parameters_and_initial_state() {
        let parameters = timeline_chunk_parameters("2026-12-26 00:00:00.000").unwrap();
        let chunk_id = timeline_contract_id(&parameters).expect("bundled");
        let (container, state) = contract_put_parts(
            TIMELINE_CONTRACT_WASM.to_vec(),
            parameters.clone(),
            TIMELINE_INITIAL_STATE.to_vec(),
            &chunk_id,
        )
        .expect("the bundled WASM + label parameters must derive the chunk id");

        assert_eq!(container.key().id().to_string(), chunk_id);
        assert_eq!(container.params().as_ref(), parameters.as_slice());
        assert_eq!(state.as_ref(), TIMELINE_INITIAL_STATE);

        // A mismatched expected id is refused before anything goes on the wire.
        let wrong = contract_put_parts(
            TIMELINE_CONTRACT_WASM.to_vec(),
            parameters,
            TIMELINE_INITIAL_STATE.to_vec(),
            "E9wbp7DrGjqxeGpz1VkkWxbe6C6etdTUqAxiCYeQ9mHu",
        );
        assert!(wrong.is_err());
    }

    /// Chunk labels map to distinct instance ids computed from the bundled
    /// WASM's code hash + `parameters` (no known map).
    #[cfg(entei_freenet_contract_wasm)]
    #[test]
    fn timeline_chunk_ids_are_distinct_per_label_and_match_the_nodes_derivation() {
        use freenet_stdlib::prelude::{ContractCode, ContractInstanceId, Parameters};

        let labels = [
            "2026-12-26 00:00:00.000",
            "2026-12-26 13:45:01.123",
            "2026-12-27 00:00:00.000",
        ];
        let mut ids = Vec::new();
        for label in labels {
            let parameters = timeline_chunk_parameters(label).unwrap();
            let derived = timeline_contract_id(&parameters).expect("bundled");
            // The command returns the exact same id the web layer will dial.
            assert_eq!(
                freenet_timeline_chunk_contract_id(label.to_string()).unwrap(),
                derived
            );
            // Cross-check against the node's own key derivation.
            let code = ContractCode::from(TIMELINE_CONTRACT_WASM.to_vec());
            let node_id = ContractInstanceId::from_params_and_code(
                Parameters::from(parameters),
                code,
            );
            assert_eq!(node_id.to_string(), derived, "label {label}");
            ids.push(derived);
        }
        assert_eq!(ids[0], "C3SnLm9ZiJHDp5S4XkRezFEmTYHVdM86oFGDZ5pZzxP8");
        // Every distinct start time is a distinct contract.
        assert_ne!(ids[0], ids[1]);
        assert_ne!(ids[0], ids[2]);
        assert_ne!(ids[1], ids[2]);
        // Invalid labels are refused by the command.
        assert!(freenet_timeline_chunk_contract_id("20261226".to_string()).is_err());
        assert!(freenet_timeline_chunk_contract_id("日本語".to_string()).is_err());
    }

    /// A chunk PUT carries the label bytes as `parameters`, derives the chunk
    /// instance id, subscribes, and refuses a mismatched expected id.
    #[cfg(entei_freenet_contract_wasm)]
    #[test]
    fn the_timeline_chunk_put_carries_the_label_parameters_and_instance_id() {
        use freenet_stdlib::client_api::{ClientRequest, ContractRequest};

        let parameters = timeline_chunk_parameters("2026-12-26 13:45:01.123").unwrap();
        let chunk_id = timeline_contract_id(&parameters).expect("bundled");

        let (container, state) = contract_put_parts(
            TIMELINE_CONTRACT_WASM.to_vec(),
            parameters.clone(),
            TIMELINE_INITIAL_STATE.to_vec(),
            &chunk_id,
        )
        .expect("chunk parts must build");
        assert_eq!(container.key().id().to_string(), chunk_id);
        assert_eq!(container.params().as_ref(), b"2026-12-26 13:45:01.123");
        assert_eq!(state.as_ref(), TIMELINE_INITIAL_STATE);

        match contract_put_request(container, state) {
            ClientRequest::ContractOp(ContractRequest::Put {
                contract,
                subscribe,
                blocking_subscribe,
                ..
            }) => {
                assert_eq!(contract.key().id().to_string(), chunk_id);
                assert_eq!(contract.params().as_ref(), b"2026-12-26 13:45:01.123");
                assert!(subscribe);
                assert!(!blocking_subscribe);
            }
            other => panic!("expected a Put request, got {other:?}"),
        }

        // A label whose derived id is a different chunk must match its own id.
        assert!(contract_put_parts(
            TIMELINE_CONTRACT_WASM.to_vec(),
            parameters,
            TIMELINE_INITIAL_STATE.to_vec(),
            "AhPkw5wQaYcmpdS7TDv6YN68VcdmfFf2ZfPZkeXDw8Z7",
        )
        .is_err());
    }

    /// The Board PUT must carry the `YYYY-MM-DD` date bytes as `parameters` and
    /// the `null` initial state, hashed to the board's own derived id.
    #[cfg(entei_timeline_board_contract_wasm)]
    #[test]
    fn the_board_put_parts_carry_the_date_parameters_and_null_initial_state() {
        let parameters = timeline_board_parameters("2026-12-26").unwrap();
        let board_id = timeline_board_contract_id(&parameters).expect("bundled");
        assert_eq!(board_id, "FAyJgfEdrmogMcCA1DPxLPK9Q9LMN9NwePf7uG9GvF3z");

        let (container, state) = contract_put_parts(
            TIMELINE_BOARD_CONTRACT_WASM.to_vec(),
            parameters.clone(),
            TIMELINE_BOARD_INITIAL_STATE.to_vec(),
            &board_id,
        )
        .expect("board parts must build");
        assert_eq!(container.key().id().to_string(), board_id);
        assert_eq!(container.params().as_ref(), b"2026-12-26");
        assert_eq!(state.as_ref(), b"null");

        // A mismatched expected id is refused before anything goes on the wire.
        assert!(contract_put_parts(
            TIMELINE_BOARD_CONTRACT_WASM.to_vec(),
            parameters,
            TIMELINE_BOARD_INITIAL_STATE.to_vec(),
            "AhPkw5wQaYcmpdS7TDv6YN68VcdmfFf2ZfPZkeXDw8Z7",
        )
        .is_err());
    }

    /// End-to-end Board proof against a REAL local-mode executor and the
    /// committed Board WASM: `null` → chunks appended → a second append is
    /// accepted → a shrinking candidate sent as Delta is additive and can not
    /// delete an existing label (state stays unchanged).
    #[cfg(entei_timeline_board_contract_wasm)]
    #[test]
    fn puts_a_board_instance_then_accepts_only_appending_chunks() {
        use entei_freenet_timeline_board_contract::BoardState;
        use freenet::config::ConfigArgs;
        use freenet::local_node::OperationMode;

        let parameters = timeline_board_parameters("2026-12-26").unwrap();
        let instance_id = timeline_board_contract_id(&parameters).expect("bundled");
        let first = BoardState::new(vec!["2026-12-26 00:00:00.000".to_string()]);
        let second = BoardState::new(vec![
            "2026-12-26 00:00:00.000".to_string(),
            "2026-12-26 13:45:01.123".to_string(),
        ]);
        let shrinking = BoardState::new(vec!["2026-12-26 00:00:00.000".to_string()]);
        let first_bytes = serde_json::to_vec(&first).expect("encode");
        let second_bytes = serde_json::to_vec(&second).expect("encode");
        let shrinking_bytes = serde_json::to_vec(&shrinking).expect("encode");

        let root = std::env::temp_dir().join(format!(
            "entei-board-e2e-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let dirs = NodeDirs::under(&root);
        for dir in [&dirs.config, &dirs.data, &dirs.log] {
            std::fs::create_dir_all(dir).expect("node dirs must be creatable");
        }

        let outcome = tauri::async_runtime::block_on(async {
            use freenet::local_node::{
                contract_is_hosted, get_contract_state, put_contract_with_params, update_contract,
            };

            let mut args = ConfigArgs::default();
            args.mode = Some(OperationMode::Local);
            args.ws_api.address = Some(std::net::IpAddr::V4(Ipv4Addr::LOCALHOST));
            args.ws_api.ws_api_port = Some(NODE_PORT);
            args.config_paths.config_dir = Some(dirs.config.clone());
            args.config_paths.data_dir = Some(dirs.data.clone());
            args.config_paths.log_dir = Some(dirs.log.clone());
            let config = args.build().await.expect("local config must build offline");
            let mut executor =
                freenet::local_node::Executor::from_config_local(std::sync::Arc::new(config))
                    .await
                    .expect("local executor must build");

            let put = put_contract_with_params(
                &mut executor,
                TIMELINE_BOARD_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                TIMELINE_BOARD_INITIAL_STATE.to_vec(),
            )
            .await;
            let hosted = contract_is_hosted(&mut executor, &instance_id).await;
            let empty = get_contract_state(&mut executor, &instance_id).await;
            let first_update = update_contract(
                &mut executor,
                TIMELINE_BOARD_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                first_bytes.clone(),
            )
            .await;
            let after_first = get_contract_state(&mut executor, &instance_id).await;
            let second_update = update_contract(
                &mut executor,
                TIMELINE_BOARD_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                second_bytes.clone(),
            )
            .await;
            let after_second = get_contract_state(&mut executor, &instance_id).await;
            let shrink_update = update_contract(
                &mut executor,
                TIMELINE_BOARD_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                shrinking_bytes,
            )
            .await;
            let after_shrink = get_contract_state(&mut executor, &instance_id).await;
            (
                put,
                hosted,
                empty,
                first_update,
                after_first,
                second_update,
                after_second,
                shrink_update,
                after_shrink,
            )
        });

        let _ = std::fs::remove_dir_all(&root);

        let (
            put,
            hosted,
            empty,
            first_update,
            after_first,
            second_update,
            after_second,
            shrink_update,
            after_shrink,
        ) = outcome;

        assert_eq!(
            put.expect("the board PUT must succeed").id().to_string(),
            instance_id
        );
        assert_eq!(hosted, Ok(true));
        let empty = empty.expect("GET must succeed");
        assert_eq!(
            entei_freenet_timeline_board_contract::parse_board(&empty).expect("decode"),
            None,
            "an unpublished board must read back as empty, got {empty:?}"
        );
        first_update.expect("the first chunk append must be accepted");
        let stored_first = entei_freenet_timeline_board_contract::parse_board(
            &after_first.expect("GET must succeed"),
        )
        .expect("decode")
        .expect("a board must be stored");
        assert_eq!(stored_first.chunks, vec!["2026-12-26 00:00:00.000".to_string()]);
        second_update.expect("an appending update must be accepted");
        let stored_second = entei_freenet_timeline_board_contract::parse_board(
            &after_second.expect("GET must succeed"),
        )
        .expect("decode")
        .expect("a board must be stored");
        assert_eq!(stored_second.chunks.len(), 2);
        // Board updates use UpdateData::Delta (additive set-union CRDT), so a
        // candidate omitting an existing label cannot delete it; the state
        // stays identical instead of shrinking.
        shrink_update.expect("an additive delta that omits a label is a no-op");
        let after_shrink = entei_freenet_timeline_board_contract::parse_board(
            &after_shrink.expect("GET must succeed"),
        )
        .expect("decode")
        .expect("a board must be stored");
        assert_eq!(after_shrink, stored_second);
    }

    /// Real local-node E2E for the GET-first guard: an existing Board state is
    /// seeded over the client API, then `ensure_network_present_at` is called
    /// with a different initial state (`null`) and must only subscribe — the
    /// stored state must remain byte-for-byte unchanged.
    #[cfg(entei_timeline_board_contract_wasm)]
    #[test]
    fn ensure_network_present_preserves_existing_state_in_real_local_node() {
        use entei_freenet_timeline_board_contract::{encode_state, parse_board, BoardState};
        use freenet::config::ConfigArgs;
        use freenet::local_node::OperationMode;
        use std::net::TcpListener;

        let parameters = timeline_board_parameters("2026-12-26").unwrap();
        let instance_id = timeline_board_contract_id(&parameters).expect("bundled");
        let existing = encode_state(&BoardState::new(vec![
            "2026-12-26 00:00:00.000".to_string(),
        ]))
        .expect("encode existing board");

        let root = std::env::temp_dir().join(format!(
            "entei-get-guard-e2e-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let dirs = NodeDirs::under(&root);
        for dir in [&dirs.config, &dirs.data, &dirs.log] {
            std::fs::create_dir_all(dir).expect("node dirs must be creatable");
        }

        let (returned, stored) = tauri::async_runtime::block_on(async {
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
                .expect("ephemeral loopback listener must bind");
            let port = listener
                .local_addr()
                .expect("listener addr")
                .port();
            let mut args = ConfigArgs::default();
            args.mode = Some(OperationMode::Local);
            args.ws_api.address = Some(std::net::IpAddr::V4(Ipv4Addr::LOCALHOST));
            args.ws_api.ws_api_port = Some(port);
            args.config_paths.config_dir = Some(dirs.config.clone());
            args.config_paths.data_dir = Some(dirs.data.clone());
            args.config_paths.log_dir = Some(dirs.log.clone());
            let config = args.build().await.expect("local config must build offline");
            let socket = config.ws_api.clone();
            let executor = freenet::local_node::Executor::from_config_local(
                std::sync::Arc::new(config),
            )
            .await
            .expect("local executor must build");
            let server = tokio::spawn(async move {
                let _ = freenet::run_local_node_with_listener(
                    executor, socket, listener,
                )
                .await;
            });
            let url = format!(
                "ws://127.0.0.1:{port}/v1/contract/command?encodingProtocol=native"
            );
            // Wait for the client API to accept requests.
            let mut ready = false;
            let mut last = String::new();
            for _ in 0..100 {
                match get_contract_state_over_ws_at(&url, &instance_id).await {
                    Ok(None) => {
                        ready = true;
                        break;
                    }
                    other => last = format!("{other:?}"),
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            assert!(ready, "local node client API did not become ready: {last}");

            // Seed an existing valid Board state.
            put_contract_over_ws_at(
                &url,
                TIMELINE_BOARD_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                existing.clone(),
                &instance_id,
            )
            .await
            .expect("seed existing state must succeed");
            // Force the full GET-first path for this instance.
            forget_subscribed_instance(&instance_id);
            let returned = ensure_network_present_at(
                &url,
                TIMELINE_BOARD_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                TIMELINE_BOARD_INITIAL_STATE.to_vec(),
                &instance_id,
            )
            .await;
            let stored = get_contract_state_over_ws_at(&url, &instance_id).await;
            server.abort();
            let _ = server.await;
            (returned, stored)
        });

        let _ = std::fs::remove_dir_all(&root);

        assert_eq!(
            returned,
            Ok(false),
            "an existing contract must only subscribe, never PUT the initial state"
        );
        let stored = stored
            .expect("GET must succeed")
            .expect("existing state must remain present");
        assert_eq!(
            stored, existing,
            "existing state must be preserved byte-for-byte (no initial-state overwrite)"
        );
        let board = parse_board(&stored)
            .expect("stored state must decode")
            .expect("board must be present");
        assert_eq!(
            board.chunks,
            vec!["2026-12-26 00:00:00.000".to_string()]
        );
    }

    /// The per-identity PUTs (profile / person) must carry the identity id as
    /// parameters and derive the same instance ids the app computes.
    #[cfg(all(entei_profile_contract_wasm, entei_person_contract_wasm))]
    #[test]
    fn the_identity_put_parts_use_the_identity_parameters_and_match_the_derived_ids() {
        let parameters: Vec<u8> = (0u8..32).collect();
        let profile_id = profile_contract_id(&parameters).expect("bundled");
        let person_id = person_contract_id(&parameters).expect("bundled");

        let (profile, profile_state) = contract_put_parts(
            PROFILE_CONTRACT_WASM.to_vec(),
            parameters.clone(),
            PROFILE_INITIAL_STATE.to_vec(),
            &profile_id,
        )
        .expect("profile parts must build");
        let (person, person_state) = contract_put_parts(
            PERSON_CONTRACT_WASM.to_vec(),
            parameters.clone(),
            PERSON_INITIAL_STATE.to_vec(),
            &person_id,
        )
        .expect("person parts must build");

        assert_eq!(profile.key().id().to_string(), profile_id);
        assert_eq!(profile.params().as_ref(), parameters.as_slice());
        assert_eq!(profile_state.as_ref(), PROFILE_INITIAL_STATE);
        assert_eq!(person.key().id().to_string(), person_id);
        assert_eq!(person.params().as_ref(), parameters.as_slice());
        assert_eq!(person_state.as_ref(), PERSON_INITIAL_STATE);
        assert_ne!(profile_id, person_id);
    }

    /// Every loopback PUT must carry `subscribe: true` so the running node also
    /// registers a node-level subscription (a re-PUT without it would reach the
    /// ring but leave later publishes without a broadcast target).
    #[cfg(entei_freenet_contract_wasm)]
    #[test]
    fn the_loopback_put_request_subscribes_and_does_not_block_on_the_subscription() {
        use freenet_stdlib::client_api::{ClientRequest, ContractRequest};

        let parameters = timeline_chunk_parameters("2026-12-26 00:00:00.000").unwrap();
        let chunk_id = timeline_contract_id(&parameters).expect("bundled");
        let (container, state) = contract_put_parts(
            TIMELINE_CONTRACT_WASM.to_vec(),
            parameters,
            TIMELINE_INITIAL_STATE.to_vec(),
            &chunk_id,
        )
        .expect("parts");
        match contract_put_request(container, state) {
            ClientRequest::ContractOp(ContractRequest::Put {
                contract,
                subscribe,
                blocking_subscribe,
                ..
            }) => {
                assert_eq!(contract.key().id().to_string(), chunk_id);
                assert!(subscribe, "the network PUT must subscribe");
                assert!(
                    !blocking_subscribe,
                    "the PUT reply must not wait on the subscription op"
                );
            }
            other => panic!("expected a Put request, got {other:?}"),
        }
    }

    /// The test identity's 32-byte identity id (the `parameters` of a person /
    /// profile instance).
    #[cfg(entei_person_contract_wasm)]
    fn test_identity_parameters() -> Vec<u8> {
        use entei_freenet_person_contract::{identity_id_for_keys, REQUIRED_ALGS};
        use freenet_crypto::SigningKeySet;
        let keys = SigningKeySet::from_seed(&[0x11u8; 32], REQUIRED_ALGS).unwrap();
        identity_id_for_keys(&keys.verifying_keys())
            .expect("identity id must derive")
            .to_vec()
    }

    /// The pre-fix bug: a local GET reported a locally seeded contract as
    /// "hosted", so the network PUT was skipped and the ring never got the
    /// contract or the node-level subscription. The full network PUT (first
    /// call per instance per process) issues `subscribe: true`; this pins the
    /// request shape for every hosted contract kind (chunk / board / directory /
    /// person). Later calls use the lightweight `Subscribe` request instead.
    #[test]
    fn network_put_requests_always_subscribe_and_never_block() {
        use freenet_stdlib::client_api::{ClientRequest, ContractRequest};

        let check = |container: freenet_stdlib::prelude::ContractContainer,
                     state: freenet_stdlib::prelude::WrappedState,
                     expected_id: &str| match contract_put_request(container, state) {
            ClientRequest::ContractOp(ContractRequest::Put {
                subscribe,
                blocking_subscribe,
                ..
            }) => {
                assert!(subscribe, "{expected_id} PUT must subscribe");
                assert!(
                    !blocking_subscribe,
                    "{expected_id} PUT reply must not wait on the subscription op"
                );
            }
            other => panic!("expected a Put request, got {other:?}"),
        };

        #[cfg(entei_freenet_contract_wasm)]
        {
            let parameters = timeline_chunk_parameters("2026-12-26 00:00:00.000").unwrap();
            let id = timeline_contract_id(&parameters).expect("bundled");
            let (container, state) = contract_put_parts(
                TIMELINE_CONTRACT_WASM.to_vec(),
                parameters,
                TIMELINE_INITIAL_STATE.to_vec(),
                &id,
            )
            .expect("chunk parts");
            check(container, state, &id);
        }
        #[cfg(entei_timeline_board_contract_wasm)]
        {
            let parameters = timeline_board_parameters("2026-12-26").unwrap();
            let id = timeline_board_contract_id(&parameters).expect("bundled");
            let (container, state) = contract_put_parts(
                TIMELINE_BOARD_CONTRACT_WASM.to_vec(),
                parameters,
                TIMELINE_BOARD_INITIAL_STATE.to_vec(),
                &id,
            )
            .expect("board parts");
            check(container, state, &id);
        }
        #[cfg(entei_directory_contract_wasm)]
        {
            let (container, state) = contract_put_parts(
                DIRECTORY_CONTRACT_WASM.to_vec(),
                Vec::new(),
                DIRECTORY_INITIAL_STATE.to_vec(),
                DIRECTORY_CONTRACT_ID,
            )
            .expect("directory parts");
            check(container, state, DIRECTORY_CONTRACT_ID);
        }
        #[cfg(entei_person_contract_wasm)]
        {
            let parameters = test_identity_parameters();
            let id = person_contract_id(&parameters).expect("bundled");
            let (container, state) = contract_put_parts(
                PERSON_CONTRACT_WASM.to_vec(),
                parameters,
                PERSON_INITIAL_STATE.to_vec(),
                &id,
            )
            .expect("person parts");
            check(container, state, &id);
        }
    }

    /// The current chunk contract instance used by the retired/purge tests: the
    /// chunk contract for label `2026-12-26 00:00:00.000`, derived from the
    /// bundled WASM. There is no pinned timeline contract id any more — every
    /// chunk is its own instance keyed by its label.
    #[cfg(entei_freenet_contract_wasm)]
    fn test_chunk_parameters() -> Vec<u8> {
        timeline_chunk_parameters("2026-12-26 00:00:00.000").unwrap()
    }

    #[cfg(entei_freenet_contract_wasm)]
    fn test_chunk_instance_id() -> String {
        timeline_contract_id(&test_chunk_parameters()).expect("bundled")
    }

    /// A hosted timeline chunk instance is purged from a real local-node store:
    /// state, params, hosting metadata, index row and its WASM blob are gone,
    /// and a second purge is a no-op.
    #[cfg(entei_freenet_contract_wasm)]
    #[test]
    fn retired_contract_is_purged_from_a_real_local_node_store() {
        use freenet::config::ConfigArgs;
        use freenet::local_node::OperationMode;

        let root = std::env::temp_dir().join(format!(
            "entei-freenet-retire-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let dirs = NodeDirs::under(&root);
        for dir in [&dirs.config, &dirs.data, &dirs.log] {
            std::fs::create_dir_all(dir).expect("node dirs must be creatable");
        }

        let parameters = test_chunk_parameters();
        let instance_id = test_chunk_instance_id();

        let (hosted_after_put, removed_first, removed_second, hosted_after_purge) =
            tauri::async_runtime::block_on(async {
                let mut args = ConfigArgs::default();
                args.mode = Some(OperationMode::Local);
                args.ws_api.address = Some(std::net::IpAddr::V4(Ipv4Addr::LOCALHOST));
                args.ws_api.ws_api_port = Some(NODE_PORT);
                args.config_paths.config_dir = Some(dirs.config.clone());
                args.config_paths.data_dir = Some(dirs.data.clone());
                args.config_paths.log_dir = Some(dirs.log.clone());
                let config = args
                    .build()
                    .await
                    .expect("local config must build offline");
                let mut executor =
                    freenet::local_node::Executor::from_config_local(std::sync::Arc::new(config))
                        .await
                        .expect("local executor must build");

                let put = freenet::local_node::put_contract_with_params(
                    &mut executor,
                    TIMELINE_CONTRACT_WASM.to_vec(),
                    parameters.clone(),
                    TIMELINE_INITIAL_STATE.to_vec(),
                )
                .await;
                let hosted_after_put = put.is_ok();
                let removed_first = freenet::local_node::remove_retired_contract(
                    &mut executor,
                    &instance_id,
                )
                .await
                .expect("purge must not error");
                let removed_second = freenet::local_node::remove_retired_contract(
                    &mut executor,
                    &instance_id,
                )
                .await
                .expect("a second purge must be a no-op");
                let hosted_after_purge = freenet::local_node::contract_is_hosted(
                    &mut executor,
                    &instance_id,
                )
                .await
                .expect("hosted probe must answer");
                (
                    hosted_after_put,
                    removed_first,
                    removed_second,
                    hosted_after_purge,
                )
            });

        // No old-key data is left behind: the state row is gone, so the wasm
        // blob cannot still be referenced from the store.
        let contracts_dir = dirs.data.join("contracts");
        let leftover_blobs: Vec<String> = std::fs::read_dir(&contracts_dir)
            .map(|entries| {
                entries
                    .flatten()
                    .map(|entry| entry.file_name().to_string_lossy().to_string())
                    .filter(|name| name.ends_with(".wasm"))
                    .collect()
            })
            .unwrap_or_default();
        let _ = std::fs::remove_dir_all(&root);

        assert!(hosted_after_put, "a cold node must be PUT to");
        assert!(removed_first, "the hosted instance must be purged");
        assert!(!removed_second, "a second purge must be idempotent (no-op)");
        assert!(
            !hosted_after_purge,
            "the contract must no longer be hosted after the purge"
        );
        assert!(
            leftover_blobs.is_empty(),
            "the retired instance's WASM blob must be removed, found {leftover_blobs:?}"
        );
    }

    /// The retired contract list is a migration-source list, never a purge
    /// list: it keeps the pre-chunk pinned generation (`GhEZ…`) and every old
    /// id parses as the node's own contract id type.
    #[test]
    fn retired_list_is_a_migration_source_list_not_a_purge_list() {
        assert!(!RETIRED_TIMELINE_CONTRACT_IDS.is_empty());
        assert!(
            RETIRED_TIMELINE_CONTRACT_IDS
                .contains(&"GhEZUH46iFuRVC1qMXrUr9MWaJX33bucazcq9coqoU8j"),
            "the pre-chunk pinned timeline contract must stay a migration source"
        );
        for id in RETIRED_TIMELINE_CONTRACT_IDS {
            let parsed: freenet_stdlib::prelude::ContractInstanceId =
                id.parse().unwrap_or_else(|_| panic!("retired id {id} must parse"));
            assert_eq!(&parsed.to_string(), id);
        }
        assert_eq!(RETIRED_CONTRACTS_KEPT_EVENT, "retired_contracts_kept");
    }

    /// Rotation guard: the web migration must read the retired list from Rust
    /// (single source of truth) and every entry must be a unique migration
    /// source — so a rotation cannot ship a list the migration does not cover.
    #[test]
    fn retired_ids_are_exposed_to_web_and_never_repeat() {
        let exposed = freenet_retired_timeline_contract_ids();
        assert_eq!(
            exposed,
            RETIRED_TIMELINE_CONTRACT_IDS
                .iter()
                .map(|id| id.to_string())
                .collect::<Vec<_>>(),
            "the command must expose the full retired list verbatim"
        );
        assert!(
            exposed.len() >= 26,
            "the list must keep every retired generation, found {}",
            exposed.len()
        );
        let mut unique = exposed.clone();
        unique.sort();
        unique.dedup();
        assert_eq!(unique.len(), exposed.len(), "retired ids must not repeat");
        // The chunk-generation ids (the immediately-previous keys) are covered.
        for id in [
            "E28QDNsZJdkT6q86YCHMHrqngJDHHdbMd11bYhaSTJa8",
            "Hjo17JwTuHsuidqK9ump3yWNMSSLPxwoFMi9jnxnj2hm",
            "HgRqCAkAV3iXC1QJyq9PuJ16dDWCTtzzwNjd5ppFe8jy",
            "88xruWehbXSEKAPik5zBNk8dmyrvP9DNyyPD5GQ3uR1Q",
            "CUUoN4cYQSFrSUdsLEHFfvEqD91BWT3ogY76Y3FwAmrx",
        ] {
            assert!(exposed.iter().any(|x| x == id), "{id}");
        }
    }

    /// Startup keeps a hosted contract's state: with nothing queued, the local
    /// executor's state survives untouched and no `retired_contract_purged`
    /// decision happens (only the `retired_contracts_kept` trace path).
    #[cfg(entei_freenet_contract_wasm)]
    #[test]
    fn startup_keeps_retired_contracts_in_a_real_local_node_store() {
        use freenet::config::ConfigArgs;
        use freenet::local_node::OperationMode;

        let root = std::env::temp_dir().join(format!(
            "entei-freenet-keep-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let dirs = NodeDirs::under(&root);
        for dir in [&dirs.config, &dirs.data, &dirs.log] {
            std::fs::create_dir_all(dir).expect("node dirs must be creatable");
        }

        let parameters = test_chunk_parameters();
        let instance_id = test_chunk_instance_id();

        let outcome = tauri::async_runtime::block_on(async {
            let mut args = ConfigArgs::default();
            args.mode = Some(OperationMode::Local);
            args.ws_api.address = Some(std::net::IpAddr::V4(Ipv4Addr::LOCALHOST));
            args.ws_api.ws_api_port = Some(NODE_PORT);
            args.config_paths.config_dir = Some(dirs.config.clone());
            args.config_paths.data_dir = Some(dirs.data.clone());
            args.config_paths.log_dir = Some(dirs.log.clone());
            let config = args.build().await.expect("local config must build offline");
            let mut executor =
                freenet::local_node::Executor::from_config_local(std::sync::Arc::new(config))
                    .await
                    .expect("local executor must build");

            let put = freenet::local_node::put_contract_with_params(
                &mut executor,
                TIMELINE_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                TIMELINE_INITIAL_STATE.to_vec(),
            )
            .await;
            assert!(put.is_ok(), "cold node must be PUT to");

            // Startup with nothing queued: nothing may be removed.
            let kept = apply_retired_contracts_at_startup_on(
                &mut executor,
                &[],
                RETIRED_TIMELINE_CONTRACT_IDS,
            )
            .await;
            let state_after = freenet::local_node::get_contract_state(
                &mut executor,
                &instance_id,
            )
            .await;
            let still_hosted =
                freenet::local_node::contract_is_hosted(&mut executor, &instance_id).await;

            // A queued id OUTSIDE the retired list (the live chunk contract) is
            // rejected and its state stays intact.
            let rejected = apply_retired_contracts_at_startup_on(
                &mut executor,
                std::slice::from_ref(&instance_id),
                RETIRED_TIMELINE_CONTRACT_IDS,
            )
            .await;
            let still_hosted_after_reject =
                freenet::local_node::contract_is_hosted(&mut executor, &instance_id).await;

            (kept, state_after, still_hosted, rejected, still_hosted_after_reject)
        });

        let _ = std::fs::remove_dir_all(&root);

        let (kept, state_after, still_hosted, rejected, still_hosted_after_reject) = outcome;
        assert!(kept.purged.is_empty(), "nothing may be purged by default");
        assert!(kept.failed.is_empty());
        assert_eq!(
            kept.kept,
            RETIRED_TIMELINE_CONTRACT_IDS
                .iter()
                .map(|id| id.to_string())
                .collect::<Vec<_>>(),
            "every retired id must stay in the store as a migration source"
        );
        assert_eq!(
            state_after.expect("the kept state must still read back"),
            TIMELINE_INITIAL_STATE,
            "the hosted timeline state must survive startup"
        );
        assert_eq!(still_hosted, Ok(true));

        assert!(rejected.purged.is_empty());
        assert_eq!(rejected.failed.len(), 1);
        assert_eq!(rejected.failed[0].0, instance_id);
        assert_eq!(still_hosted_after_reject, Ok(true));
    }

    /// An explicitly queued purge for a retired id is applied against a real
    /// local executor, and the pending-queue file round-trips (default empty,
    /// deduplicated, cleared when empty).
    #[cfg(entei_freenet_contract_wasm)]
    #[test]
    fn queued_purge_file_roundtrips_and_only_retired_ids_are_purged() {
        use freenet::config::ConfigArgs;
        use freenet::local_node::OperationMode;

        let root = std::env::temp_dir().join(format!(
            "entei-freenet-queue-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let dirs = NodeDirs::under(&root);
        for dir in [&dirs.config, &dirs.data, &dirs.log] {
            std::fs::create_dir_all(dir).expect("node dirs must be creatable");
        }

        // Queue file: absent = empty; queued twice = one entry; cleared = file gone.
        assert!(read_pending_purges(&dirs).unwrap().ids.is_empty());
        let (queued, backup) = queue_pending_purge_on(&dirs, "CLjrNoEsQjCZTwnxDVk8iArfBhCCxxP4yXW9ydUEQbPi")
            .expect("queueing must write the marker file");
        assert!(backup.is_none());
        let (queued_again, _) = queue_pending_purge_on(&dirs, "CLjrNoEsQjCZTwnxDVk8iArfBhCCxxP4yXW9ydUEQbPi")
            .expect("queueing twice must be idempotent");
        assert_eq!(queued, queued_again);
        assert_eq!(read_pending_purges(&dirs).unwrap().ids.len(), 1);
        // No temp file is left behind by the atomic write.
        let stray_tmp = std::fs::read_dir(&dirs.config)
            .expect("config dir readable")
            .filter_map(|entry| entry.ok())
            .any(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .ends_with(".tmp")
            });
        assert!(!stray_tmp, "the atomic write must not leave a .tmp file behind");
        write_pending_purges(&dirs, &[]).expect("clearing must succeed");
        assert!(!pending_purge_path(&dirs).exists());

        // A corrupt queue file is quarantined (renamed aside, never deleted and
        // never silently treated as empty), and reading restarts from empty.
        std::fs::write(pending_purge_path(&dirs), b"not json").expect("write corrupt queue");
        let read = read_pending_purges(&dirs).expect("corrupt file must be quarantined, not errored");
        assert!(read.ids.is_empty());
        let quarantined = read.corrupt_backup.expect("quarantine path must be reported");
        assert!(quarantined.exists());
        assert_eq!(std::fs::read(&quarantined).unwrap(), b"not json");
        assert!(!pending_purge_path(&dirs).exists(), "the corrupt queue must be moved aside");

        // Queueing on top of another corrupt file also quarantines it and
        // succeeds with the new id instead of losing the request.
        std::fs::write(pending_purge_path(&dirs), b"not json").expect("write corrupt queue");
        let (ids_after_corrupt, backup2) =
            queue_pending_purge_on(&dirs, "CLjrNoEsQjCZTwnxDVk8iArfBhCCxxP4yXW9ydUEQbPi")
                .expect("queueing must recover from a corrupt file");
        assert!(backup2.is_some());
        assert_eq!(ids_after_corrupt.len(), 1);
        write_pending_purges(&dirs, &[]).expect("clearing must succeed");

        // Real executor: a queued purge (test-injected allow list containing the
        // hosted chunk id) removes the instance; a non-allowed id is rejected.
        let parameters = test_chunk_parameters();
        let instance_id = test_chunk_instance_id();
        let (outcome, hosted_after) = tauri::async_runtime::block_on(async {
            let mut args = ConfigArgs::default();
            args.mode = Some(OperationMode::Local);
            args.ws_api.address = Some(std::net::IpAddr::V4(Ipv4Addr::LOCALHOST));
            args.ws_api.ws_api_port = Some(NODE_PORT);
            args.config_paths.config_dir = Some(dirs.config.clone());
            args.config_paths.data_dir = Some(dirs.data.clone());
            args.config_paths.log_dir = Some(dirs.log.clone());
            let config = args.build().await.expect("local config must build offline");
            let mut executor =
                freenet::local_node::Executor::from_config_local(std::sync::Arc::new(config))
                    .await
                    .expect("local executor must build");

            let put = freenet::local_node::put_contract_with_params(
                &mut executor,
                TIMELINE_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                TIMELINE_INITIAL_STATE.to_vec(),
            )
            .await;
            assert!(put.is_ok(), "cold node must be PUT to");

            let outcome = apply_retired_contracts_at_startup_on(
                &mut executor,
                &[
                    instance_id.to_string(),
                    RETIRED_TIMELINE_CONTRACT_IDS[0].to_string(),
                ],
                &[instance_id.as_str()],
            )
            .await;
            let hosted_after =
                freenet::local_node::contract_is_hosted(&mut executor, &instance_id).await;
            (outcome, hosted_after)
        });

        let _ = std::fs::remove_dir_all(&root);

        assert_eq!(outcome.purged, vec![(instance_id.to_string(), true)]);
        assert_eq!(outcome.failed.len(), 1);
        assert_eq!(outcome.failed[0].0, RETIRED_TIMELINE_CONTRACT_IDS[0]);
        assert_eq!(hosted_after, Ok(false));
    }
    /// The end-to-end proof for the profile contract (docs §10.5 完了条件):
    /// parameters 付き PUT → GET → version 2 の更新が反映 → version 1 の replay
    /// が拒否される。A REAL local-mode executor over a temp dir, the committed
    /// WASM, and the node's own wasmtime validation — no mocks.
    #[cfg(entei_profile_contract_wasm)]
    #[test]
    fn puts_a_profile_instance_with_parameters_then_updates_it_and_rejects_a_replay() {
        use freenet::config::ConfigArgs;
        use freenet::local_node::OperationMode;
        use entei_freenet_profile_contract::identity_id_for_keys;

        const SEED: [u8; 32] = [0x5a; 32];
        let keys = freenet_crypto::SigningKeySet::from_seed(
            &SEED,
            entei_freenet_contract::REQUIRED_ALGS,
        )
        .expect("fixed seed must derive a key set");
        let parameters = identity_id_for_keys(&keys.verifying_keys())
            .expect("identity id must derive")
            .to_vec();
        let instance_id = profile_contract_id(&parameters).expect("the profile WASM is bundled");

        let v1 = crate::freenet_identity::sign_profile_with_seed(
            &SEED,
            1,
            "@yosia",
            "Yosia",
            "first",
            None,
            "",
            1_730_000_000_001,
            &["a".repeat(64)],
        )
        .expect("v1 must sign");
        let v2 = crate::freenet_identity::sign_profile_with_seed(
            &SEED,
            2,
            "@yosia",
            "Yosia Renamed",
            "second",
            None,
            "",
            1_730_000_000_002,
            &["a".repeat(64), "b".repeat(64)],
        )
        .expect("v2 must sign");
        let v1_bytes = serde_json::to_vec(&v1).expect("v1 must encode");
        let v2_bytes = serde_json::to_vec(&v2).expect("v2 must encode");

        let root = std::env::temp_dir().join(format!(
            "entei-profile-e2e-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let dirs = NodeDirs::under(&root);
        for dir in [&dirs.config, &dirs.data, &dirs.log] {
            std::fs::create_dir_all(dir).expect("node dirs must be creatable");
        }

        let outcome = tauri::async_runtime::block_on(async {
            use freenet::local_node::{
                contract_is_hosted, get_contract_state, put_contract_with_params, update_contract,
            };

            let mut args = ConfigArgs::default();
            args.mode = Some(OperationMode::Local);
            args.ws_api.address = Some(std::net::IpAddr::V4(Ipv4Addr::LOCALHOST));
            args.ws_api.ws_api_port = Some(NODE_PORT);
            args.config_paths.config_dir = Some(dirs.config.clone());
            args.config_paths.data_dir = Some(dirs.data.clone());
            args.config_paths.log_dir = Some(dirs.log.clone());
            let config = args.build().await.expect("local config must build offline");
            let mut executor =
                freenet::local_node::Executor::from_config_local(std::sync::Arc::new(config))
                    .await
                    .expect("local executor must build");

            // 1. PUT with parameters (an empty-parameter PUT would create a
            //    DIFFERENT instance that no client dials).
            let put = put_contract_with_params(
                &mut executor,
                PROFILE_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                PROFILE_INITIAL_STATE.to_vec(),
            )
            .await;
            let hosted = contract_is_hosted(&mut executor, &instance_id).await;
            let empty = get_contract_state(&mut executor, &instance_id).await;

            // 2. The first signed publish.
            let first = update_contract(
                &mut executor,
                PROFILE_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                v1_bytes.clone(),
            )
            .await;
            let after_v1 = get_contract_state(&mut executor, &instance_id).await;

            // 3. A strictly newer version replaces it.
            let second = update_contract(
                &mut executor,
                PROFILE_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                v2_bytes,
            )
            .await;
            let after_v2 = get_contract_state(&mut executor, &instance_id).await;

            // 4. Replaying version 1 must be refused and change nothing.
            let replay = update_contract(
                &mut executor,
                PROFILE_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                v1_bytes,
            )
            .await;
            let after_replay = get_contract_state(&mut executor, &instance_id).await;

            (put, hosted, empty, first, after_v1, second, after_v2, replay, after_replay)
        });

        let _ = std::fs::remove_dir_all(&root);

        let (put, hosted, empty, first, after_v1, second, after_v2, replay, after_replay) = outcome;

        let key = put.expect("the parameterised PUT must succeed");
        // The instance id the app derives IS the key the node derived: this is
        // the whole reason `put_contract_with_params` exists.
        assert_eq!(key.id().to_string(), instance_id);
        assert_eq!(hosted, Ok(true));
        // An unwritten profile instance holds the `null` initial state, which
        // the contract reads as "nothing published yet".
        let empty = empty.expect("GET must succeed");
        assert_eq!(
            entei_freenet_profile_contract::parse_profile(&empty).expect("state must decode"),
            None,
            "an unpublished profile instance must read back as empty, got {empty:?}"
        );

        first.expect("the first signed publish must be accepted");
        let stored_v1 = entei_freenet_profile_contract::parse_profile(
            &after_v1.expect("GET must succeed"),
        )
        .expect("v1 must decode")
        .expect("v1 must be present");
        assert_eq!(stored_v1.version, 1);
        assert_eq!(stored_v1.display_name, "Yosia");

        second.expect("a newer version must be accepted");
        let stored_v2 = entei_freenet_profile_contract::parse_profile(
            &after_v2.expect("GET must succeed"),
        )
        .expect("v2 must decode")
        .expect("v2 must be present");
        assert_eq!(stored_v2.version, 2);
        assert_eq!(stored_v2.display_name, "Yosia Renamed");

        // The replay is rejected by the contract's own monotonicity rule…
        assert!(
            replay.is_err(),
            "a version 1 replay must be refused, got {replay:?}"
        );
        // …and the stored state is still version 2.
        let after_replay = entei_freenet_profile_contract::parse_profile(
            &after_replay.expect("GET must succeed"),
        )
        .expect("state must decode")
        .expect("state must be present");
        assert_eq!(after_replay, v2);
    }

    #[cfg(entei_handle_contract_wasm)]
    #[test]
    fn the_handle_wasm_is_a_raw_module_with_a_null_initial_state() {
        assert!(
            HANDLE_CONTRACT_WASM.starts_with(b"\0asm"),
            "the bundled handle contract must start with the WASM magic"
        );
        // `null` is what the contract reads as "nobody has claimed this yet".
        assert_eq!(HANDLE_INITIAL_STATE, b"null");
    }

    /// The app derives the handle instance id itself (the web layer has no
    /// blake3), so this checks it against the NODE's own derivation:
    /// `base58(BLAKE3(code_hash ‖ handle))`. The frozen pin also catches a
    /// committed WASM that drifted from its source.
    #[cfg(entei_handle_contract_wasm)]
    #[test]
    fn the_handle_instance_id_matches_the_nodes_own_derivation() {
        use freenet_stdlib::prelude::{ContractCode, ContractInstanceId, Parameters};

        let handle = "yosiakefas";
        let derived = handle_contract_id(handle).expect("the handle WASM is bundled");

        let code = ContractCode::from(HANDLE_CONTRACT_WASM.to_vec());
        let expected = ContractInstanceId::from_params_and_code(
            Parameters::from(handle.as_bytes().to_vec()),
            code,
        );
        assert_eq!(
            derived,
            expected.to_string(),
            "the app derives a different handle instance id than the node"
        );
        // Frozen value over the committed WASM: it changes only when the handle
        // WASM is rebuilt, and then every handle's instance id moved.
        assert_eq!(derived, "6fS1U4Xqd8g1dmGMTYsST81aDxrKRka8aYzte8pocax5");

        // A different handle is a different instance (that is the uniqueness
        // key), and a non-canonical handle has no instance at all.
        let other = handle_contract_id("someoneelse").expect("bundled");
        assert_ne!(derived, other);
        assert!(handle_contract_id("@yosiakefas").is_none());
        assert!(handle_contract_id("Yosiakefas").is_none());
        assert!(handle_contract_id("").is_none());
    }

    /// End-to-end proof for the handle contract (docs §10.13): a REAL local-mode
    /// executor over a temp dir, the committed WASM and the contract's own
    /// wasmtime validation — no mocks.
    ///
    /// claim(A) → 別 owner(B) の claim 拒否 → A の release → B が claim 可。
    /// Uniqueness is enforced by the contract itself, not by any web-layer
    /// check, which is exactly what this test has to prove.
    #[cfg(entei_handle_contract_wasm)]
    #[test]
    fn puts_a_handle_instance_then_rejects_a_second_owner_and_allows_a_claim_after_release() {
        use entei_freenet_handle_contract::HandleState;
        use freenet::config::ConfigArgs;
        use freenet::local_node::OperationMode;

        const SEED_A: [u8; 32] = [0x5a; 32];
        const SEED_B: [u8; 32] = [0x6b; 32];
        let handle = "yosiakefas";
        let parameters = handle.as_bytes().to_vec();
        let instance_id = handle_contract_id(handle).expect("the handle WASM is bundled");

        let claim_a = crate::freenet_identity::sign_handle_claim_with_seed(
            &SEED_A, handle, 1_730_000_000_001,
        )
        .expect("A must sign");
        let claim_b = crate::freenet_identity::sign_handle_claim_with_seed(
            &SEED_B, handle, 1_730_000_000_002,
        )
        .expect("B must sign");
        let release_a = crate::freenet_identity::sign_handle_release_with_seed(
            &SEED_A, handle, 1_730_000_000_003,
        )
        .expect("A must sign the release");
        let claim_b_after = crate::freenet_identity::sign_handle_claim_with_seed(
            &SEED_B, handle, 1_730_000_000_004,
        )
        .expect("B must sign again");

        let root = std::env::temp_dir().join(format!(
            "entei-handle-e2e-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let dirs = NodeDirs::under(&root);
        for dir in [&dirs.config, &dirs.data, &dirs.log] {
            std::fs::create_dir_all(dir).expect("node dirs must be creatable");
        }

        let outcome = tauri::async_runtime::block_on(async {
            use freenet::local_node::{
                get_contract_state, put_contract_with_params, update_contract,
            };

            let mut args = ConfigArgs::default();
            args.mode = Some(OperationMode::Local);
            args.ws_api.address = Some(std::net::IpAddr::V4(Ipv4Addr::LOCALHOST));
            args.ws_api.ws_api_port = Some(NODE_PORT);
            args.config_paths.config_dir = Some(dirs.config.clone());
            args.config_paths.data_dir = Some(dirs.data.clone());
            args.config_paths.log_dir = Some(dirs.log.clone());
            let config = args.build().await.expect("local config must build offline");
            let mut executor =
                freenet::local_node::Executor::from_config_local(std::sync::Arc::new(config))
                    .await
                    .expect("local executor must build");

            // 1. PUT the handle instance with the handle as parameters.
            let put = put_contract_with_params(
                &mut executor,
                HANDLE_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                HANDLE_INITIAL_STATE.to_vec(),
            )
            .await;
            let empty = get_contract_state(&mut executor, &instance_id).await;

            let encode = |state: &HandleState| serde_json::to_vec(state).expect("encodes");

            // 2. The first claim (A).
            let first = update_contract(
                &mut executor,
                HANDLE_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                encode(&claim_a),
            )
            .await;
            let after_first = get_contract_state(&mut executor, &instance_id).await;

            // 3. Someone else (B) cannot take it.
            let intruder = update_contract(
                &mut executor,
                HANDLE_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                encode(&claim_b),
            )
            .await;
            let after_intruder = get_contract_state(&mut executor, &instance_id).await;

            // 4. The owner releases it.
            let released = update_contract(
                &mut executor,
                HANDLE_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                encode(&release_a),
            )
            .await;
            let after_release = get_contract_state(&mut executor, &instance_id).await;

            // 5. A second release (by anyone) is refused: there is no owner.
            let second_release = update_contract(
                &mut executor,
                HANDLE_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                encode(&release_a),
            )
            .await;

            // 6. B may now claim the released handle.
            let second_claim = update_contract(
                &mut executor,
                HANDLE_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                encode(&claim_b_after),
            )
            .await;
            let after_second_claim = get_contract_state(&mut executor, &instance_id).await;

            (
                put,
                empty,
                first,
                after_first,
                intruder,
                after_intruder,
                released,
                after_release,
                second_release,
                second_claim,
                after_second_claim,
            )
        });

        let _ = std::fs::remove_dir_all(&root);

        let (
            put,
            empty,
            first,
            after_first,
            intruder,
            after_intruder,
            released,
            after_release,
            second_release,
            second_claim,
            after_second_claim,
        ) = outcome;

        let decode = |bytes: Vec<u8>| -> Option<HandleState> {
            entei_freenet_handle_contract::parse_handle(&bytes).expect("state must decode")
        };

        let key = put.expect("the parameterised PUT must succeed");
        assert_eq!(key.id().to_string(), instance_id);
        assert_eq!(
            decode(empty.expect("GET must succeed")),
            None,
            "an unclaimed handle instance must read back as empty"
        );

        first.expect("the first claim must be accepted");
        assert_eq!(
            decode(after_first.expect("GET must succeed")),
            Some(claim_a.clone())
        );

        assert!(
            intruder.is_err(),
            "a different owner must not be able to claim a taken handle"
        );
        assert_eq!(
            decode(after_intruder.expect("GET must succeed")),
            Some(claim_a.clone()),
            "the stored owner must be untouched after the refused claim"
        );

        released.expect("the owner's release must be accepted");
        let stored = decode(after_release.expect("GET must succeed")).expect("state present");
        assert!(stored.released);
        assert_eq!(stored.owner, claim_a.owner);

        assert!(
            second_release.is_err(),
            "a released handle must not be releasable again"
        );

        second_claim.expect("a released handle must be claimable by another identity");
        let stolen = decode(after_second_claim.expect("GET must succeed")).expect("state");
        assert_eq!(stolen, claim_b_after);
        assert_ne!(stolen.owner, claim_a.owner);
    }

    #[cfg(entei_identity_backup_contract_wasm)]
    #[test]
    fn the_identity_backup_wasm_is_a_raw_module_with_a_null_initial_state() {
        assert!(
            IDENTITY_BACKUP_CONTRACT_WASM.starts_with(b"\0asm"),
            "the bundled identity backup contract must start with the WASM magic"
        );
        // `null` is what the contract reads as "no backup published yet".
        assert_eq!(IDENTITY_BACKUP_INITIAL_STATE, b"null");
    }

    /// The app derives the identity backup instance id itself (the web layer has
    /// no blake3), so this checks it against the NODE's own derivation:
    /// `base58(BLAKE3(code_hash ‖ discord_id))`. The frozen pin also catches a
    /// committed WASM that drifted from its source.
    #[cfg(entei_identity_backup_contract_wasm)]
    #[test]
    fn the_identity_backup_instance_id_matches_the_nodes_own_derivation() {
        use freenet_stdlib::prelude::{ContractCode, ContractInstanceId, Parameters};

        let discord_id = "80351110224678912";
        let derived =
            identity_backup_contract_id(discord_id).expect("the backup WASM is bundled");

        let code = ContractCode::from(IDENTITY_BACKUP_CONTRACT_WASM.to_vec());
        let expected = ContractInstanceId::from_params_and_code(
            Parameters::from(discord_id.as_bytes().to_vec()),
            code,
        );
        assert_eq!(
            derived,
            expected.to_string(),
            "the app derives a different identity backup instance id than the node"
        );
        // Frozen value over the committed WASM: it changes only when the backup
        // WASM is rebuilt, and then every Discord id's instance id moved.
        assert_eq!(derived, "7kJL9RxdN2AzJc7W5aLFT2aErk13FAEEAXu1iyMPchz");

        // A different Discord id is a different instance, and a non-canonical
        // one has no instance at all.
        let other = identity_backup_contract_id("80351110224678913").expect("bundled");
        assert_ne!(derived, other);
        assert!(identity_backup_contract_id("080351110224678912").is_none());
        assert!(identity_backup_contract_id("").is_none());
        assert!(identity_backup_contract_id("not-a-snowflake").is_none());
    }

    /// End-to-end proof for the identity backup contract: a REAL local-mode
    /// executor over a temp dir, the committed WASM and the contract's own
    /// wasmtime validation — no mocks.
    ///
    /// publish(A) → 別 owner(B) の上書き拒否 → A の version 2 更新 → A の version 1
    /// replay 拒否。Overwrite protection is enforced by the contract itself.
    #[cfg(entei_identity_backup_contract_wasm)]
    #[test]
    fn puts_an_identity_backup_instance_then_rejects_a_foreign_owner_and_a_replay() {
        use entei_freenet_identity_backup_contract::IdentityBackupState;
        use freenet::config::ConfigArgs;
        use freenet::local_node::OperationMode;

        const SEED_A: [u8; 32] = [0x5a; 32];
        const SEED_B: [u8; 32] = [0x6b; 32];
        const DISCORD: &str = "80351110224678912";
        const BLOB_V1: &str = "aGVsbG8gd29ybGQ=";
        const BLOB_V2: &str = "c2Vjb25kIGJsb2I=";
        let parameters = DISCORD.as_bytes().to_vec();
        let instance_id =
            identity_backup_contract_id(DISCORD).expect("the backup WASM is bundled");

        let v1_a = crate::freenet_identity::sign_identity_backup_with_seed(
            &SEED_A, DISCORD, BLOB_V1, 1, 1_730_000_000_001,
        )
        .expect("A must sign v1");
        let v2_a = crate::freenet_identity::sign_identity_backup_with_seed(
            &SEED_A, DISCORD, BLOB_V2, 2, 1_730_000_000_002,
        )
        .expect("A must sign v2");
        let v2_b = crate::freenet_identity::sign_identity_backup_with_seed(
            &SEED_B, DISCORD, BLOB_V2, 2, 1_730_000_000_003,
        )
        .expect("B must sign");

        let root = std::env::temp_dir().join(format!(
            "entei-backup-e2e-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let dirs = NodeDirs::under(&root);
        for dir in [&dirs.config, &dirs.data, &dirs.log] {
            std::fs::create_dir_all(dir).expect("node dirs must be creatable");
        }

        let outcome = tauri::async_runtime::block_on(async {
            use freenet::local_node::{
                get_contract_state, put_contract_with_params, update_contract,
            };

            let mut args = ConfigArgs::default();
            args.mode = Some(OperationMode::Local);
            args.ws_api.address = Some(std::net::IpAddr::V4(Ipv4Addr::LOCALHOST));
            args.ws_api.ws_api_port = Some(NODE_PORT);
            args.config_paths.config_dir = Some(dirs.config.clone());
            args.config_paths.data_dir = Some(dirs.data.clone());
            args.config_paths.log_dir = Some(dirs.log.clone());
            let config = args.build().await.expect("local config must build offline");
            let mut executor =
                freenet::local_node::Executor::from_config_local(std::sync::Arc::new(config))
                    .await
                    .expect("local executor must build");

            let put = put_contract_with_params(
                &mut executor,
                IDENTITY_BACKUP_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                IDENTITY_BACKUP_INITIAL_STATE.to_vec(),
            )
            .await;
            let empty = get_contract_state(&mut executor, &instance_id).await;

            let encode =
                |state: &IdentityBackupState| serde_json::to_vec(state).expect("encodes");

            let first = update_contract(
                &mut executor,
                IDENTITY_BACKUP_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                encode(&v1_a),
            )
            .await;
            let after_first = get_contract_state(&mut executor, &instance_id).await;

            // Another identity cannot overwrite the backup.
            let intruder = update_contract(
                &mut executor,
                IDENTITY_BACKUP_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                encode(&v2_b),
            )
            .await;
            let after_intruder = get_contract_state(&mut executor, &instance_id).await;

            // The owner updates to version 2.
            let second = update_contract(
                &mut executor,
                IDENTITY_BACKUP_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                encode(&v2_a),
            )
            .await;
            let after_second = get_contract_state(&mut executor, &instance_id).await;

            // A version 1 replay is refused.
            let replay = update_contract(
                &mut executor,
                IDENTITY_BACKUP_CONTRACT_WASM.to_vec(),
                parameters.clone(),
                encode(&v1_a),
            )
            .await;
            let after_replay = get_contract_state(&mut executor, &instance_id).await;

            (
                put,
                empty,
                first,
                after_first,
                intruder,
                after_intruder,
                second,
                after_second,
                replay,
                after_replay,
            )
        });

        let _ = std::fs::remove_dir_all(&root);

        let (
            put,
            empty,
            first,
            after_first,
            intruder,
            after_intruder,
            second,
            after_second,
            replay,
            after_replay,
        ) = outcome;

        let decode = |bytes: Vec<u8>| -> Option<IdentityBackupState> {
            entei_freenet_identity_backup_contract::parse_identity_backup(&bytes)
                .expect("state must decode")
        };

        let key = put.expect("the parameterised PUT must succeed");
        assert_eq!(key.id().to_string(), instance_id);
        assert_eq!(
            decode(empty.expect("GET must succeed")),
            None,
            "an unpublished backup instance must read back as empty"
        );

        first.expect("the first publish must be accepted");
        assert_eq!(
            decode(after_first.expect("GET must succeed")),
            Some(v1_a.clone())
        );

        assert!(
            intruder.is_err(),
            "a different owner must not be able to overwrite a backup"
        );
        assert_eq!(
            decode(after_intruder.expect("GET must succeed")),
            Some(v1_a.clone()),
            "the stored backup must be untouched after the refused overwrite"
        );

        second.expect("the owner's newer version must be accepted");
        assert_eq!(
            decode(after_second.expect("GET must succeed")),
            Some(v2_a.clone())
        );

        assert!(
            replay.is_err(),
            "a version 1 replay must be refused, got {replay:?}"
        );
        assert_eq!(
            decode(after_replay.expect("GET must succeed")),
            Some(v2_a),
            "the stored backup must stay at version 2"
        );
    }

    #[cfg(entei_person_contract_wasm)]
    #[test]
    fn the_person_wasm_is_a_raw_module_with_a_null_initial_state() {
        assert!(
            PERSON_CONTRACT_WASM.starts_with(b"\0asm"),
            "the bundled person contract must start with the WASM magic"
        );
        // `null` is what the contract reads as "this identity has not published
        // a person box yet".
        assert_eq!(PERSON_INITIAL_STATE, b"null");
    }

    /// The app derives the person instance id itself (the web layer has no
    /// blake3), so this checks it against the NODE's own derivation:
    /// `base58(BLAKE3(code_hash ‖ identity_id))`. The frozen pins also catch a
    /// committed WASM that drifted from its source.
    #[cfg(entei_person_contract_wasm)]
    #[test]
    fn the_person_instance_id_matches_the_nodes_own_derivation() {
        use freenet_stdlib::prelude::{ContractCode, ContractInstanceId, Parameters};

        let parameters: Vec<u8> = (0u8..32).collect();
        let derived = person_contract_id(&parameters).expect("the person WASM is bundled");

        let code = ContractCode::from(PERSON_CONTRACT_WASM.to_vec());
        let expected = ContractInstanceId::from_params_and_code(
            Parameters::from(parameters.clone()),
            code,
        );
        assert_eq!(
            derived,
            expected.to_string(),
            "the app derives a different person instance id than the node"
        );
        // Frozen values over the committed WASM (wasm/README.md): they change
        // only when the person WASM is rebuilt, and then every identity's box
        // instance id moved.
        assert_eq!(derived, "4PbSceXCUThwECdcyxaHPdNJfoxSLHD5F8XNyJwp9J1E");
        let other = person_contract_id(&[0x33u8; IDENTITY_ID_LEN]).expect("bundled");
        assert_eq!(other, "vgoonTeUkppk23rJBcHXTJTu86grq21VU1aV6dRcPh4");
        assert_ne!(derived, other);
    }

    /// The post-startup hosting plan (used by `freenet_identity_host_contracts`
    /// after create/unlock) covers BOTH per-identity contracts with the same
    /// 32-byte identity id as parameters, the embedded WASM, and `null` as the
    /// initial state — the exact inputs `put_contract_with_params` takes.
    #[cfg(all(entei_profile_contract_wasm, entei_person_contract_wasm))]
    #[test]
    fn the_identity_host_plan_covers_profile_and_person_with_identity_parameters() {
        let parameters: Vec<u8> = (0u8..32).collect();
        let author_id = entei_freenet_person_contract::base58_encode(&parameters);
        let plan = identity_contract_plan(&author_id).expect("plan must build");
        assert_eq!(plan.len(), 2);
        let profile = plan.iter().find(|p| p.kind == "profile").expect("profile");
        let person = plan.iter().find(|p| p.kind == "person").expect("person");
        assert_eq!(profile.parameters, parameters);
        assert_eq!(person.parameters, parameters);
        assert_eq!(profile.instance_id, profile_contract_id(&parameters).unwrap());
        assert_eq!(person.instance_id, person_contract_id(&parameters).unwrap());
        assert_ne!(profile.instance_id, person.instance_id);
        assert!(profile.wasm.starts_with(b"\0asm"));
        assert!(person.wasm.starts_with(b"\0asm"));
        assert_eq!(profile.initial_state, b"null");
        assert_eq!(person.initial_state, b"null");
        // Malformed or non-32-byte author ids never produce a plan.
        for bad in ["", "1", "not base58!!"] {
            assert!(identity_contract_plan(bad).is_err(), "{bad:?}");
        }
        let short = entei_freenet_person_contract::base58_encode(&[0x11u8; 31]);
        assert!(identity_contract_plan(&short).is_err());
    }

    /// End-to-end proof for the person bundle contract (docs §10.16): a REAL
    /// local-mode executor over a temp dir, the committed WASM and the
    /// contract's own wasmtime validation — no mocks.
    ///
    /// publish(A, v1) → 別 identity(B) の上書き拒否 → A の v2 更新 → A の v1 replay
    /// 拒否。One box per identity (parameters = identity id) is enforced by the
    /// contract itself.
    #[cfg(entei_person_contract_wasm)]
    #[test]
    fn puts_a_person_bundle_instance_then_rejects_a_foreign_identity_and_a_replay() {
        use entei_freenet_person_contract::{identity_id_for_keys, PersonLikes, PersonProfile};
        use freenet::config::ConfigArgs;
        use freenet::local_node::OperationMode;

        const SEED_A: [u8; 32] = [0x5a; 32];
        const SEED_B: [u8; 32] = [0x6b; 32];
        let parameters_a = identity_id_for_keys(
            &freenet_crypto::SigningKeySet::from_seed(
                &SEED_A,
                entei_freenet_person_contract::REQUIRED_ALGS,
            )
            .expect("seed A must derive")
            .verifying_keys(),
        )
        .expect("identity id must derive")
        .to_vec();
        let instance_id = person_contract_id(&parameters_a).expect("the person WASM is bundled");

        let profile = |name: &str| PersonProfile {
            display_name: name.to_string(),
            bio: String::new(),
            avatar: None,
            avatar_mime: String::new(),
        };
        let no_likes = || PersonLikes {
            liked_post_ids: Vec::new(),
        };

        let v1_a = crate::freenet_identity::sign_person_bundle_with_seed(
            &SEED_A,
            "@yosiakefas",
            "80351110224678912",
            None,
            profile("Yosia"),
            no_likes(),
            Vec::new(),
            1,
            1_730_000_000_001,
        )
        .expect("A must sign v1");
        let v2_a = crate::freenet_identity::sign_person_bundle_with_seed(
            &SEED_A,
            "@yosiakefas",
            "80351110224678912",
            None,
            profile("Yosia Renamed"),
            no_likes(),
            Vec::new(),
            2,
            1_730_000_000_002,
        )
        .expect("A must sign v2");
        let v2_b = crate::freenet_identity::sign_person_bundle_with_seed(
            &SEED_B,
            "@intruder",
            "",
            None,
            profile("Intruder"),
            no_likes(),
            Vec::new(),
            2,
            1_730_000_000_003,
        )
        .expect("B must sign");

        let root = std::env::temp_dir().join(format!(
            "entei-person-e2e-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let dirs = NodeDirs::under(&root);
        for dir in [&dirs.config, &dirs.data, &dirs.log] {
            std::fs::create_dir_all(dir).expect("node dirs must be creatable");
        }

        let outcome = tauri::async_runtime::block_on(async {
            use freenet::local_node::{
                get_contract_state, put_contract_with_params, update_contract,
            };

            let mut args = ConfigArgs::default();
            args.mode = Some(OperationMode::Local);
            args.ws_api.address = Some(std::net::IpAddr::V4(Ipv4Addr::LOCALHOST));
            args.ws_api.ws_api_port = Some(NODE_PORT);
            args.config_paths.config_dir = Some(dirs.config.clone());
            args.config_paths.data_dir = Some(dirs.data.clone());
            args.config_paths.log_dir = Some(dirs.log.clone());
            let config = args.build().await.expect("local config must build offline");
            let mut executor =
                freenet::local_node::Executor::from_config_local(std::sync::Arc::new(config))
                    .await
                    .expect("local executor must build");

            let put = put_contract_with_params(
                &mut executor,
                PERSON_CONTRACT_WASM.to_vec(),
                parameters_a.clone(),
                PERSON_INITIAL_STATE.to_vec(),
            )
            .await;
            let empty = get_contract_state(&mut executor, &instance_id).await;

            let encode = |state: &entei_freenet_person_contract::PersonBundleState| {
                serde_json::to_vec(state).expect("encodes")
            };

            let first = update_contract(
                &mut executor,
                PERSON_CONTRACT_WASM.to_vec(),
                parameters_a.clone(),
                encode(&v1_a),
            )
            .await;
            let after_first = get_contract_state(&mut executor, &instance_id).await;

            // Another identity cannot write into A's box: its signed pubkey
            // does not derive parameters_a's identity id.
            let intruder = update_contract(
                &mut executor,
                PERSON_CONTRACT_WASM.to_vec(),
                parameters_a.clone(),
                encode(&v2_b),
            )
            .await;
            let after_intruder = get_contract_state(&mut executor, &instance_id).await;

            let second = update_contract(
                &mut executor,
                PERSON_CONTRACT_WASM.to_vec(),
                parameters_a.clone(),
                encode(&v2_a),
            )
            .await;
            let after_second = get_contract_state(&mut executor, &instance_id).await;

            let replay = update_contract(
                &mut executor,
                PERSON_CONTRACT_WASM.to_vec(),
                parameters_a.clone(),
                encode(&v1_a),
            )
            .await;
            let after_replay = get_contract_state(&mut executor, &instance_id).await;

            (
                put,
                empty,
                first,
                after_first,
                intruder,
                after_intruder,
                second,
                after_second,
                replay,
                after_replay,
            )
        });

        let _ = std::fs::remove_dir_all(&root);

        let (
            put,
            empty,
            first,
            after_first,
            intruder,
            after_intruder,
            second,
            after_second,
            replay,
            after_replay,
        ) = outcome;

        let decode = |bytes: Vec<u8>| -> Option<entei_freenet_person_contract::PersonBundleState> {
            entei_freenet_person_contract::parse_person_bundle(&bytes).expect("state must decode")
        };

        let key = put.expect("the parameterised PUT must succeed");
        assert_eq!(key.id().to_string(), instance_id);
        assert_eq!(
            decode(empty.expect("GET must succeed")),
            None,
            "an unpublished person box must read back as empty"
        );

        first.expect("the first publish must be accepted");
        assert_eq!(
            decode(after_first.expect("GET must succeed")),
            Some(v1_a.clone())
        );

        assert!(
            intruder.is_err(),
            "a different identity must not be able to write into this person box"
        );
        assert_eq!(
            decode(after_intruder.expect("GET must succeed")),
            Some(v1_a.clone()),
            "the stored bundle must be untouched after the refused overwrite"
        );

        second.expect("the owner's newer bundle_version must be accepted");
        assert_eq!(
            decode(after_second.expect("GET must succeed")),
            Some(v2_a.clone())
        );

        assert!(
            replay.is_err(),
            "a bundle_version 1 replay must be refused, got {replay:?}"
        );
        assert_eq!(
            decode(after_replay.expect("GET must succeed")),
            Some(v2_a),
            "the stored bundle must stay at version 2"
        );
    }

    /// The pre-`comments_enabled` timeline generation (default + shards "0"
    /// and "1") must stay readable as migration sources: listed in the retired
    /// set, and never equal to the current default key.
    #[test]
    fn retired_timeline_ids_include_the_pre_comments_enabled_generation() {
        for id in [
            "DYJfGQ7sronPMfHedpuiZxMqUAZ7cMU8pXL3oRSiDNPk",
            "GT7nQ346HtYWmco6G6wGXbHt6d6t4jhBtusn8LnicqJG",
            "2cwE99ySSsdKpGc3WYVFwe3LtVBRH3CDZ4rmMCEnrrmZ",
            "CW7mD8X23a9LiVLJXBrS2eT7Qd65ASE9HWxTJYgnQkVo",
            "2FxSfNkzEdbLsHhWBzPwM71hoxNBmvW9Wb64N85FarUH",
            "Eype2zDXb1EaTs1fcNjeqV9aisaC6qRnVJJrSswE8d3U",
            "AA18pHL1JrKqnX33t1ttrv8ZKUHgW3CdmJE5iaBjxiN6",
            "7f5jZExqDLhX3NLRfKrMxaUaqMLWbyehWFKV86qBShYM",
            "5kK13c5U2Lhp2nqAsREe5zJuENQdkVmzwjuaTWcw3yUX",
            // The pre-chunk pinned default (now a migration source).
            "GhEZUH46iFuRVC1qMXrUr9MWaJX33bucazcq9coqoU8j",
        ] {
            assert!(RETIRED_TIMELINE_CONTRACT_IDS.contains(&id), "{id}");
        }
    }

    /// Serializes tests that touch the shared subscription registry so their
    /// `forget`/`reset` calls cannot interleave with each other.
    fn subscription_registry_test_lock() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: Mutex<()> = Mutex::new(());
        LOCK.lock().unwrap_or_else(|poison| poison.into_inner())
    }

    /// Process-local PUT registry: the first call per instance in a node run
    /// needs the GET-guarded path; afterwards within the TTL it is skipped.
    #[test]
    fn network_put_is_full_once_per_run_then_skipped_within_ttl() {
        let _guard = subscription_registry_test_lock();
        let id = "entei-test-instance-subscribe-registry-1";
        forget_subscribed_instance(id);
        assert!(needs_full_network_put(id));
        mark_network_put_subscribed(id);
        assert!(!needs_full_network_put(id));
        // A different instance is unaffected.
        assert!(needs_full_network_put("entei-test-instance-subscribe-registry-2"));
        // TTL boundaries: fresh inside, expired at/after 300 s.
        let t0 = Instant::now();
        assert!(subscription_is_fresh(t0, t0));
        assert!(subscription_is_fresh(t0, t0 + Duration::from_secs(299)));
        assert!(!subscription_is_fresh(t0, t0 + Duration::from_secs(300)));
        assert!(!subscription_is_fresh(t0, t0 + Duration::from_secs(301)));
        // An expired record is treated as absent and pruned.
        let expired = "entei-test-instance-subscribe-registry-expired";
        mark_network_put_subscribed_at(
            expired,
            Instant::now() - (SUBSCRIBED_INSTANCE_TTL + Duration::from_secs(1)),
        );
        assert!(needs_full_network_put(expired));
        // Forget forces re-check immediately (used on board-append failure).
        forget_subscribed_instance(id);
        assert!(needs_full_network_put(id));
        forget_subscribed_instance(expired);
    }

    /// The existing-contract subscribe carries NO WASM: it is a
    /// `ContractRequest::Subscribe` for the instance id with `summary: None`.
    #[test]
    fn the_resubscribe_request_is_a_lightweight_subscribe() {
        use freenet_stdlib::client_api::{ClientRequest, ContractRequest};
        let id: freenet_stdlib::prelude::ContractInstanceId = DIRECTORY_CONTRACT_ID
            .parse()
            .expect("contract id parses");
        match contract_subscribe_request(id) {
            ClientRequest::ContractOp(ContractRequest::Subscribe { key, summary }) => {
                assert_eq!(key.to_string(), DIRECTORY_CONTRACT_ID);
                assert!(summary.is_none());
            }
            other => panic!("expected a Subscribe request, got {other:?}"),
        }
    }

    /// Registry transitions: a FAILED full PUT stays unrecorded (next call
    /// retries the full GET-guarded path); a successful record is skipped
    /// within the TTL; a new node run clears the whole registry (entry and
    /// exit guard) so every contract is re-asserted.
    #[test]
    fn network_put_failures_are_not_recorded_and_new_node_run_clears_registry() {
        let _guard = subscription_registry_test_lock();
        let id = "entei-test-instance-put-failure-1";
        forget_subscribed_instance(id);

        // Full PUT failed → still needs the GET-guarded path.
        record_full_put_result(id, false);
        assert!(needs_full_network_put(id));

        // Full PUT succeeded → recorded (later calls within the TTL skip).
        record_full_put_result(id, true);
        assert!(!needs_full_network_put(id));

        // A new node run starts with an empty registry; the exit guard clears
        // the same way.
        reset_subscribed_instances();
        assert!(needs_full_network_put(id));
        mark_network_put_subscribed(id);
        drop(SubscriptionResetGuard);
        assert!(needs_full_network_put(id));

        forget_subscribed_instance(id);
    }

    /// Startup purge queue write must not lose ids enqueued while the pass was
    /// awaiting: persisted = failed ∪ (current \ snapshot).
    #[test]
    fn startup_purge_write_unions_failed_with_ids_enqueued_during_the_pass() {
        let a = "retired-a".to_string();
        let b = "retired-b".to_string();
        let new_id = "newly-enqueued".to_string();

        // Nothing failed, but a new id arrived during the pass → kept.
        assert_eq!(
            remaining_purge_ids(&[], &[a.clone(), b.clone()], &[a.clone(), b.clone(), new_id.clone()]),
            vec![new_id.clone()]
        );
        // A failed id plus a new id → both kept (failed first).
        assert_eq!(
            remaining_purge_ids(&[b.clone()], &[a.clone(), b.clone()], &[a.clone(), b.clone(), new_id.clone()]),
            vec![b.clone(), new_id.clone()]
        );
        // Snapshot ids are dropped once processed; no new id → only failed.
        assert_eq!(
            remaining_purge_ids(&[b.clone()], &[a.clone(), b.clone()], &[a.clone(), b.clone()]),
            vec![b.clone()]
        );
        // Deduplicated when a new id is also in failed.
        assert_eq!(
            remaining_purge_ids(&[new_id.clone()], &[a.clone()], &[a.clone(), new_id.clone()]),
            vec![new_id.clone()]
        );
        // Empty everything → empty queue (file is removed).
        assert!(remaining_purge_ids(&[], &[a.clone()], &[a]).is_empty());
    }

    /// Command-level purge guard: only retired ids are accepted; unknown ids
    /// (including any live chunk contract id) are refused before any queue file
    /// is written.
    #[test]
    fn ensure_retireable_contract_refuses_current_and_unknown_ids() {
        assert!(ensure_retireable_contract("").is_err());
        assert!(ensure_retireable_contract("not-a-retired-id").is_err());
        assert!(ensure_retireable_contract("E9wbp7DrGjqxeGpz1VkkWxbe6C6etdTUqAxiCYeQ9mHu").is_ok());
        for id in RETIRED_TIMELINE_CONTRACT_IDS {
            assert!(ensure_retireable_contract(id).is_ok(), "{id}");
        }
        // A live chunk contract (keyed by its label) is never retireable.
        #[cfg(entei_freenet_contract_wasm)]
        assert!(ensure_retireable_contract(&test_chunk_instance_id()).is_err());
    }

    /// The purge guard is fail-closed unless the caller explicitly confirms a
    /// verified migration (omitted / false are both refused).
    #[test]
    fn purge_refuses_unless_verified_migrated_is_explicitly_true() {
        assert!(ensure_purge_verified_migrated(None).is_err());
        assert!(ensure_purge_verified_migrated(Some(false)).is_err());
        assert!(ensure_purge_verified_migrated(Some(true)).is_ok());
    }

    /// Dynamic retired chunk ids are derived for ANY valid label from the
    /// retired code-hash list, validating labels strictly and deduplicating both
    /// repeated labels and repeated derived ids. All nine retired generations
    /// (including the old T-separated and YYYYMMDD parameter formats) match the
    /// README example ids exactly.
    #[test]
    fn retired_timeline_ids_for_labels_derives_all_nine_generations_from_code_hashes() {
        let label = "2026-12-26 00:00:00.000".to_string();
        let ids = freenet_timeline_retired_ids_for_labels(vec![label.clone()]);
        assert_eq!(ids.len(), RETIRED_TIMELINE_CODE_HASHES.len());
        let mut actual = ids.clone();
        actual.sort();
        let mut expected: Vec<String> = [
            // ec46d971 (v4 initial EB2)
            "9CuQuBYan5reLycoUwtyGPH8qV4yGMrMvJocn125GWae",
            // 0bf8c045 (v4 pre-immutable-id)
            "AhPkw5wQaYcmpdS7TDv6YN68VcdmfFf2ZfPZkeXDw8Z7",
            // bbca6ea2 (pre-purge)
            "E28QDNsZJdkT6q86YCHMHrqngJDHHdbMd11bYhaSTJa8",
            // 97305d16 (pre-delete-semantics)
            "88xruWehbXSEKAPik5zBNk8dmyrvP9DNyyPD5GQ3uR1Q",
            // 7b7d8bab (pre-EB1-blocks)
            "CUUoN4cYQSFrSUdsLEHFfvEqD91BWT3ogY76Y3FwAmrx",
            // e63a8e17 (EB1 chunk generation 12/27 17:22)
            "5oysbxG9rbU6PFToze3ZTHC7SpfZwsGCNdLcBvr4JT8F",
            // 4279d244 (old T-separated label)
            "AtscK9Wi9ELMpnYGobsjuqqrTjWRP9EiGwByYRCsBC5C",
            // a2ef5595 (pre-EB1 chunk label)
            "DdzgryQCyjpT4pyZFEVQEvrNWQfCvhE1CeP2GPcZJKdm",
            // 939ba870 (old YYYYMMDD date)
            "Fx8CB3oE9fudSKwgVrGpb6wEekBf34a8XQu2nFKnQ78G",
        ]
        .into_iter()
        .map(str::to_string)
        .collect();
        expected.sort();
        assert_eq!(actual, expected, "all nine README example ids must match");
        // The kasou 12/27 17:22 EB1 chunk generation and the other space-
        // separated generations derive for an older day label too.
        let old_day = freenet_timeline_retired_ids_for_labels(vec![
            "2026-12-23 00:00:00.000".to_string(),
        ]);
        assert_eq!(old_day.len(), RETIRED_TIMELINE_CODE_HASHES.len());
        for must in [
            // 0bf8c045 (base58 code hash ojUvL9…)
            "G9tpUPGLhjaKGWFnVpWPGdfuY1KeMzzcLXfMz6U2kNKq",
            // bbca6ea2 (base58 code hash De4GkQ…)
            "A9t6s58rtiz4Q6Kn1PEYq4aAMwvRnGKx61RcALgVRyZt",
            // e63a8e17 (base58 code hash GViZJJi5…)
            "Dszt6W2dHnYBTH6dMe4zDDJQ66HvffAhW4DiGgGEPMYW",
        ] {
            assert!(old_day.contains(&must.to_string()), "missing {must}");
        }
        // Duplicate labels and invalid labels never add or change output.
        let same = freenet_timeline_retired_ids_for_labels(vec![
            label.clone(),
            label.clone(),
            "not-a-label".to_string(),
            "2026-12-26".to_string(),
        ]);
        assert_eq!(same, ids);
        // Invalid input list yields empty (fail-closed).
        assert!(freenet_timeline_retired_ids_for_labels(vec!["bad".to_string()]).is_empty());
        // Safety guard: more than 1024 labels is refused fail-closed.
        let at_limit = vec![label.clone(); MAX_RETIRED_LABEL_QUERY];
        assert_eq!(
            freenet_timeline_retired_ids_for_labels(at_limit).len(),
            RETIRED_TIMELINE_CODE_HASHES.len()
        );
        let over_limit = vec![label; MAX_RETIRED_LABEL_QUERY + 1];
        assert!(freenet_timeline_retired_ids_for_labels(over_limit).is_empty());
    }

    /// Dynamic retired profile ids derive the documented old profile instances
    /// for any author identity and fail closed on malformed authors.
    #[test]
    fn profile_retired_instance_ids_derive_from_code_hashes() {
        // SEED_A identity id from the profile contract README.
        let author_id = "54xxZoR6F27WvmkYbrUfBnMLFstptYYfwkieB3eQCtN4".to_string();
        let ids = freenet_profile_retired_instance_ids(author_id);
        assert_eq!(ids.len(), RETIRED_PROFILE_CODE_HASHES.len());
        assert!(ids.contains(&"DpDv8WSNrLWD4kKRmZKnmPt5ZThtEmMQ53sGbZhP5bud".to_string()));
        assert!(ids.contains(&"GU5MujsfWHc7DWJMTsfKAta5qKYQ2JRqzAQSkjKJKgwK".to_string()));
        assert!(freenet_profile_retired_instance_ids("bad".to_string()).is_empty());
        assert!(freenet_profile_retired_instance_ids(String::new()).is_empty());
    }

    /// Same-instance calls share one lock; different contract ids do not, and
    /// unused entries are pruned once no caller holds them.
    #[test]
    fn network_host_locks_are_per_instance_key() {
        let a1 = network_host_lock_for("instance-a");
        let a2 = network_host_lock_for("instance-a");
        let b = network_host_lock_for("instance-b");
        assert!(Arc::ptr_eq(&a1, &a2));
        assert!(!Arc::ptr_eq(&a1, &b));
        drop(a1);
        drop(a2);
        drop(b);
        // Inserting a new key prunes the now-unheld entries.
        let c = network_host_lock_for("instance-c");
        {
            let map = network_host_locks()
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            assert!(
                map.contains_key("instance-c")
                    && !map.contains_key("instance-a")
                    && !map.contains_key("instance-b"),
                "unused per-key locks must be pruned"
            );
        }
        // A key with an outstanding caller Arc is never pruned.
        let d = network_host_lock_for("instance-d");
        let c_again = network_host_lock_for("instance-c");
        assert!(Arc::ptr_eq(&c, &c_again));
        drop(c);
        drop(c_again);
        drop(d);
    }

    /// `decode_code_hash_hex` accepts strictly lowercase hex only.
    #[test]
    fn decode_code_hash_hex_accepts_lowercase_only() {
        assert_eq!(decode_code_hash_hex(&"0".repeat(64)), Some([0u8; 32]));
        assert_eq!(
            decode_code_hash_hex(&"ff".repeat(32)),
            Some([0xffu8; 32])
        );
        assert!(decode_code_hash_hex(&"A".repeat(64)).is_none());
        assert!(decode_code_hash_hex(&"g".repeat(64)).is_none());
        assert!(decode_code_hash_hex(&"0".repeat(63)).is_none());
    }

    /// GET-first guard: initial-state PUT is allowed ONLY for explicit NotFound;
    /// existing state and any transport error never overwrite state.
    #[test]
    fn presence_guard_only_puts_initial_state_on_explicit_not_found() {
        assert_eq!(
            presence_guard_action(&Ok(None)),
            PresenceGuardAction::PutInitial
        );
        assert_eq!(
            presence_guard_action(&Ok(Some(b"existing".to_vec()))),
            PresenceGuardAction::SubscribeOnly
        );
        assert_eq!(
            presence_guard_action(&Err("timeout".to_string())),
            PresenceGuardAction::FailClosed
        );
    }

    /// The strict `freenet_profile_state_decode` (with `author_id`) runs the
    /// contract's own validator + avatar checks; the legacy parse-only shape
    /// still works when `author_id` is omitted.
    #[test]
    fn profile_state_decode_with_author_id_validates_signature_and_avatar() {
        const SEED: [u8; 32] = [0x5a; 32];
        let keys = freenet_crypto::SigningKeySet::from_seed(
            &SEED,
            entei_freenet_profile_contract::REQUIRED_ALGS,
        )
        .unwrap();
        let author = entei_freenet_profile_contract::identity_id_for_keys(&keys.verifying_keys())
            .expect("identity id");
        let author_id = entei_freenet_profile_contract::base58_encode(&author);
        let state = crate::freenet_identity::sign_profile_with_seed(
            &SEED,
            1,
            "@yosia",
            "Yosia",
            "",
            None,
            "",
            1,
            &[],
        )
        .expect("profile must sign with empty history");
        let eb1 = entei_freenet_profile_contract::encode_state(&state).expect("encode");
        let decoded = freenet_profile_state_decode(Some(eb1.clone()), Some(author_id.clone()), None)
            .expect("valid signed profile must decode");
        let parsed: serde_json::Value = serde_json::from_str(&decoded).expect("JSON");
        assert_eq!(parsed["handle"], "@yosia");
        // Legacy call shape (no author_id) still parses.
        assert!(freenet_profile_state_decode(None, None, Some(eb1.clone())).is_ok());
        // Supplying BOTH `bytes` and legacy `state` is an explicit error.
        assert!(freenet_profile_state_decode(Some(eb1.clone()), None, Some(eb1.clone())).is_err());
        // Wrong author binding is refused by the contract validator.
        let other = entei_freenet_profile_contract::base58_encode(&[0x22u8; 32]);
        assert!(freenet_profile_state_decode(Some(eb1), Some(other), None).is_err());
        // Avatar/MIME contradiction is refused by strict avatar validation even
        // though the JSON parses and the signature is intact.
        let mut bad_avatar = state.clone();
        bad_avatar.avatar_mime = "image/png".to_string();
        let bad_bytes = entei_freenet_profile_contract::encode_state(&bad_avatar).expect("encode");
        assert!(freenet_profile_state_decode(Some(bad_bytes), Some(author_id), None).is_err());
        assert!(freenet_profile_state_decode(Some(Vec::new()), Some("bad".to_string()), None).is_err());
    }

    /// Old-generation profile states signed under legacy avatar/MIME rules
    /// decode through the host compatibility path (EB1, raw JSON, missing
    /// optional fields), while tampered or foreign-signed bytes stay refused.
    #[test]
    fn legacy_profile_state_decodes_old_generations_and_stays_fail_closed() {
        const SEED: [u8; 32] = [0x5b; 32];
        let keys = freenet_crypto::SigningKeySet::from_seed(
            &SEED,
            entei_freenet_profile_contract::REQUIRED_ALGS,
        )
        .unwrap();
        let author = entei_freenet_profile_contract::identity_id_for_keys(&keys.verifying_keys())
            .expect("identity id");
        let author_id = entei_freenet_profile_contract::base58_encode(&author);

        // Legacy rule: avatar None with a non-empty avatar_mime used to be
        // accepted by older generations; the current strict validator rejects
        // it, but the owner-signed record must still be readable for
        // migration. Sign it directly (the current signer enforces the strict
        // rules before signing).
        let legacy_state = |updated_at: u64| -> entei_freenet_profile_contract::ProfileState {
            entei_freenet_profile_contract::ProfileState {
                version: 2,
                handle: "@legacy".to_string(),
                display_name: "Legacy".to_string(),
                bio: String::new(),
                avatar: None,
                avatar_mime: "image/png".to_string(),
                updated_at,
                history: Vec::new(),
                pubkey: String::new(),
                sig: String::new(),
            }
        };
        let sign_state = |mut state: entei_freenet_profile_contract::ProfileState| {
            state.pubkey = entei_freenet_profile_contract::hex_encode(
                &keys.verifying_keys().to_bytes(),
            );
            let payload = entei_freenet_profile_contract::profile_state_payload(&state);
            let signature = keys
                .sign(entei_freenet_profile_contract::PROFILE_DOMAIN, &payload)
                .expect("legacy signature");
            state.sig = entei_freenet_profile_contract::hex_encode(&signature.to_bytes());
            state
        };
        let sign_legacy = |updated_at: u64| sign_state(legacy_state(updated_at));
        let legacy = sign_legacy(1_700_000_000_000);
        let legacy_raw = serde_json::to_vec(&legacy).expect("raw JSON");
        // Model the older generation whose JSON lacked `updated_at` and
        // `history`: `serde(default)` restores them as 0 / empty, which are the
        // exact values the signature covers when those fields were absent.
        let legacy_old = sign_legacy(0);
        let mut legacy_json: serde_json::Value =
            serde_json::from_slice(&serde_json::to_vec(&legacy_old).expect("old JSON"))
                .expect("JSON value");
        let object = legacy_json.as_object_mut().expect("object");
        object.remove("updated_at");
        object.remove("history");
        let legacy_min = serde_json::to_vec(&legacy_json).expect("stripped JSON");
        let decoded = freenet_profile_state_decode(
            Some(legacy_raw.clone()),
            Some(author_id.clone()),
            None,
        )
        .expect("legacy profile must decode");
        let parsed: serde_json::Value = serde_json::from_str(&decoded).expect("JSON");
        assert_eq!(parsed["handle"], "@legacy");
        assert_eq!(parsed["updated_at"], 1_700_000_000_000u64);
        let decoded_old = freenet_profile_state_decode(
            Some(legacy_min),
            Some(author_id.clone()),
            None,
        )
        .expect("old-generation profile without updated_at/history must decode");
        let parsed_old: serde_json::Value = serde_json::from_str(&decoded_old).expect("JSON");
        assert_eq!(parsed_old["handle"], "@legacy");
        assert_eq!(parsed_old["updated_at"], 0);
        assert_eq!(parsed_old["history"].as_array().map(Vec::len), Some(0));
        // EB1 compressed legacy state decodes too.
        let legacy_eb1 = entei_freenet_profile_contract::encode_state(&legacy).expect("encode");
        assert!(freenet_profile_state_decode(Some(legacy_eb1), Some(author_id.clone()), None).is_ok());

        // Tampered body (handle changed, signature kept) fails closed.
        let mut tampered = legacy_json.clone();
        tampered["handle"] = serde_json::json!("@attacker");
        let tampered_bytes = serde_json::to_vec(&tampered).expect("tampered JSON");
        assert!(
            freenet_profile_state_decode(Some(tampered_bytes), Some(author_id.clone()), None)
                .is_err()
        );
        // Foreign author binding fails closed.
        let other = entei_freenet_profile_contract::base58_encode(&[0x33u8; 32]);
        assert!(
            freenet_profile_state_decode(Some(legacy_raw), Some(other), None).is_err()
        );
        // Legacy path still refuses avatar Some with an empty avatar_mime.
        let mut empty_mime = legacy_state(1);
        empty_mime.avatar = Some("aGVsbG8=".to_string());
        empty_mime.avatar_mime = String::new();
        let empty_mime = sign_state(empty_mime);
        assert!(
            freenet_profile_state_decode(
                Some(serde_json::to_vec(&empty_mime).expect("JSON")),
                Some(author_id.clone()),
                None,
            )
            .is_err()
        );
        // Legacy path also rejects an invalid history (duplicate entries)
        // even though the signature verifies over it.
        let mut bad_history = legacy_state(1);
        bad_history.history = vec!["dup".to_string(), "dup".to_string()];
        let bad_history = sign_state(bad_history);
        assert!(
            freenet_profile_state_decode(
                Some(serde_json::to_vec(&bad_history).expect("JSON")),
                Some(author_id.clone()),
                None,
            )
            .is_err()
        );
        // Unpublished `null` / empty still decode to JSON null.
        assert_eq!(
            freenet_profile_state_decode(Some(b"null".to_vec()), Some(author_id.clone()), None)
                .expect("null must decode"),
            "null"
        );
        assert_eq!(
            freenet_profile_state_decode(Some(Vec::new()), Some(author_id), None)
                .expect("empty must decode"),
            "null"
        );
    }

    #[test]
    fn peer_poll_runs_fast_for_the_first_30s_then_falls_back_to_30s() {
        assert_eq!(
            peer_poll_interval(Duration::from_secs(0)),
            Duration::from_secs(PEER_POLL_FAST_SECS)
        );
        assert_eq!(
            peer_poll_interval(Duration::from_secs(29)),
            Duration::from_secs(PEER_POLL_FAST_SECS)
        );
        assert_eq!(
            peer_poll_interval(Duration::from_secs(30)),
            Duration::from_secs(PEER_POLL_SECS)
        );
        assert_eq!(
            peer_poll_interval(Duration::from_secs(300)),
            Duration::from_secs(PEER_POLL_SECS)
        );
    }

    /// `merge_gateway_entries` caps the TOTAL at [`GATEWAY_LIST_MAX`] even when
    /// the primary list alone exceeds it (the old code let primary overflow the
    /// cap).
    #[test]
    fn merge_gateway_entries_caps_the_total_even_when_primary_is_over_the_cap() {
        let primary: Vec<String> = (0..8)
            .map(|i| format!("192.0.2.{}:33702,{}", i + 1, GATEWAY_PUBLIC_KEY))
            .collect();
        let discovered = vec![(
            "203.0.113.10:33702".to_string(),
            GATEWAY_PUBLIC_KEY.to_string(),
        )];
        let merged = merge_gateway_entries(&primary, &discovered);
        assert_eq!(merged.len(), GATEWAY_LIST_MAX);
        assert_eq!(merged, primary[..GATEWAY_LIST_MAX].to_vec());
    }

    /* -------------------------------------------------------------------- */
    /* Directory (案内板) contract wiring                                    */
    /* -------------------------------------------------------------------- */

    /// A structurally valid, correctly signed directory state built with the
    /// test admin key (`[0x11; 32]`). TEST-ONLY: the app itself never signs
    /// directory updates.
    fn signed_directory_state() -> entei_freenet_directory_contract::DirectoryState {
        use entei_freenet_directory_contract::{
            directory_state_payload, hex_encode, identity_id_for_keys,
            DirectoryState, DIRECTORY_DOMAIN, REQUIRED_ALGS, ROOT_ADMIN_ID,
            SCHEMA_VERSION,
        };
        use freenet_crypto::SigningKeySet;
        let keys = SigningKeySet::from_seed(&[0x11u8; 32], REQUIRED_ALGS).unwrap();
        let admin = entei_freenet_directory_contract::base58_encode(
            &identity_id_for_keys(&keys.verifying_keys()).unwrap(),
        );
        let identity_backup_code = {
            #[cfg(entei_identity_backup_contract_wasm)]
            {
                use freenet_stdlib::prelude::ContractCode;
                let code = ContractCode::from(IDENTITY_BACKUP_CONTRACT_WASM.to_vec());
                let hash: [u8; IDENTITY_ID_LEN] = **code.hash();
                entei_freenet_directory_contract::base58_encode(&hash)
            }
            #[cfg(not(entei_identity_backup_contract_wasm))]
            {
                "BP9LjQ1HFc8Xms9HjabPP4SUGpphJVoaySgSNkhAi4jw".to_string()
            }
        };
        let mut state = DirectoryState {
            schema_version: SCHEMA_VERSION,
            version: 1,
            // ROOT_ADMIN_ID is mandatory in every valid directory state; the
            // test identity signs as an ordinary co-admin (never the root key).
            admins: vec![ROOT_ADMIN_ID.to_string(), admin],
            timeline_board_code: "AJtJ6m3WR42qAPwrJVySUSHHRRbEtAmqxsSykP4rU7Gi".to_string(),
            timeline_chunk_code: "2t94kCewguTTJW67iVjKWoKC27NHudpMUriN8TF6nxbV".to_string(),
            profile_code: "hXnGfoLPtZrThBgGURWatVFGz7Xpahpjk11J3Xv1Q96".to_string(),
            identity_backup_code,
            retired_timeline_codes: vec![],
            retired_board_codes: vec![],
            retired_timeline_instances: vec![
                "AA18pHL1JrKqnX33t1ttrv8ZKUHgW3CdmJE5iaBjxiN6".to_string(),
            ],
            retired_profile_codes: vec![],
            updated_at: 1_790_000_000_000,
            pubkey: hex_encode(&keys.verifying_keys().to_bytes()),
            sig: String::new(),
        };
        let payload = directory_state_payload(&state);
        state.sig = hex_encode(&keys.sign(DIRECTORY_DOMAIN, &payload).unwrap().to_bytes());
        state
    }

    #[cfg(entei_directory_contract_wasm)]
    #[test]
    fn the_directory_wasm_derives_the_pinned_root_id_and_put_parts() {
        use freenet_stdlib::prelude::ContractCode;

        let code = ContractCode::from(DIRECTORY_CONTRACT_WASM.to_vec());
        let hash: [u8; IDENTITY_ID_LEN] = **code.hash();
        assert_eq!(
            entei_freenet_directory_contract::base58_encode(&hash),
            "F1zMCSKaDi1QYcRrEwJTAp9svivNBYYhz1A38yMgN9zw"
        );
        assert_eq!(
            DIRECTORY_CONTRACT_ID,
            "AZrTqkUeo3Kk1JqWB4fPDRtCpSYCKNA521a6B4m85UEJ"
        );
        assert_eq!(
            directory_contract_id().as_deref(),
            Some(DIRECTORY_CONTRACT_ID)
        );
        let parsed: freenet_stdlib::prelude::ContractInstanceId = DIRECTORY_CONTRACT_ID
            .parse()
            .expect("directory contract id must parse");
        assert_eq!(parsed.to_string(), DIRECTORY_CONTRACT_ID);

        let (container, state) = contract_put_parts(
            DIRECTORY_CONTRACT_WASM.to_vec(),
            Vec::new(),
            DIRECTORY_INITIAL_STATE.to_vec(),
            DIRECTORY_CONTRACT_ID,
        )
        .expect("directory parts must build");
        assert_eq!(container.key().id().to_string(), DIRECTORY_CONTRACT_ID);
        assert!(
            container.params().as_ref().is_empty(),
            "the directory contract has no parameters"
        );
        assert_eq!(state.as_ref(), b"null");
    }

    /// `freenet_directory_get` returns a state ONLY when `directory_is_valid`
    /// accepts it: empty state → `Ok(None)`, valid signed → `Ok(Some)`, any
    /// structural/signature tampering or garbage → `Err` (never `None`).
    #[test]
    fn directory_state_reads_are_validated_before_being_returned() {
        // Empty / null = never published, a valid empty state.
        assert_eq!(validate_directory_state(b"").unwrap(), None);
        assert_eq!(validate_directory_state(b"null").unwrap(), None);

        let valid = signed_directory_state();
        assert!(entei_freenet_directory_contract::directory_is_valid(&valid));
        let bytes = serde_json::to_vec(&valid).expect("encodes");
        assert_eq!(
            validate_directory_state(&bytes).unwrap(),
            Some(valid.clone())
        );

        // A tampered field breaks the signature → Err (not None).
        let mut tampered = valid.clone();
        tampered.version += 1;
        let bytes = serde_json::to_vec(&tampered).expect("encodes");
        assert!(validate_directory_state(&bytes).is_err());

        // A structurally broken or undecodable record is an error too.
        let mut no_root = valid;
        no_root.admins.retain(|id| {
            id != entei_freenet_directory_contract::ROOT_ADMIN_ID
        });
        let bytes = serde_json::to_vec(&no_root).expect("encodes");
        assert!(
            validate_directory_state(&bytes).is_err(),
            "a state without ROOT_ADMIN_ID must be rejected"
        );
        assert!(validate_directory_state(b"not json").is_err());
    }

    /// The full network PUT for the directory carries the fixed key with
    /// empty parameters and `subscribe: true` (first call per process; later
    /// calls only send the lightweight `Subscribe`).
    #[cfg(entei_directory_contract_wasm)]
    #[test]
    fn the_directory_put_always_sends_empty_parameters_with_subscribe() {
        use freenet_stdlib::client_api::{ClientRequest, ContractRequest};

        let (container, state) = contract_put_parts(
            DIRECTORY_CONTRACT_WASM.to_vec(),
            Vec::new(),
            DIRECTORY_INITIAL_STATE.to_vec(),
            DIRECTORY_CONTRACT_ID,
        )
        .expect("directory parts");
        assert_eq!(container.key().id().to_string(), DIRECTORY_CONTRACT_ID);
        assert!(container.params().as_ref().is_empty());
        match contract_put_request(container, state) {
            ClientRequest::ContractOp(ContractRequest::Put {
                contract,
                subscribe,
                blocking_subscribe,
                ..
            }) => {
                assert_eq!(contract.key().id().to_string(), DIRECTORY_CONTRACT_ID);
                assert!(contract.params().as_ref().is_empty());
                assert!(subscribe);
                assert!(!blocking_subscribe);
            }
            other => panic!("expected a Put request, got {other:?}"),
        }
    }

    /// End-to-end directory proof against a REAL local-mode executor: the
    /// committed v2 WASM accepts `null`, the fixed instance is reported hosted,
    /// and a non-root first-publish update is refused fail-closed (v2 requires
    /// the pinned ROOT_ADMIN_ID signature for the first publish). The signed
    /// co-admin state itself already passed `directory_state_reads_are_validated`
    /// via `validate_directory_state`.
    #[cfg(entei_directory_contract_wasm)]
    #[test]
    fn puts_the_directory_contract_into_a_real_local_node_and_enforces_root_first_publish() {
        use freenet::config::ConfigArgs;
        use freenet::local_node::{get_contract_state, put_contract, update_contract};
        use freenet::local_node::OperationMode;

        let valid = signed_directory_state();
        let root = std::env::temp_dir().join(format!(
            "entei-directory-e2e-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let dirs = NodeDirs::under(&root);
        for dir in [&dirs.config, &dirs.data, &dirs.log] {
            std::fs::create_dir_all(dir).expect("node dirs must be creatable");
        }

        let outcome = tauri::async_runtime::block_on(async {
            let mut args = ConfigArgs::default();
            args.mode = Some(OperationMode::Local);
            args.ws_api.address = Some(std::net::IpAddr::V4(Ipv4Addr::LOCALHOST));
            args.ws_api.ws_api_port = Some(NODE_PORT);
            args.config_paths.config_dir = Some(dirs.config.clone());
            args.config_paths.data_dir = Some(dirs.data.clone());
            args.config_paths.log_dir = Some(dirs.log.clone());
            let config = args.build().await.expect("local config must build offline");
            let mut executor =
                freenet::local_node::Executor::from_config_local(std::sync::Arc::new(config))
                    .await
                    .expect("local executor must build");

            let put = put_contract(
                &mut executor,
                DIRECTORY_CONTRACT_WASM.to_vec(),
                DIRECTORY_INITIAL_STATE.to_vec(),
            )
            .await;
            let empty = get_contract_state(&mut executor, DIRECTORY_CONTRACT_ID).await;
            let host_outcome = host_directory_contract_on(&mut executor).await;

            let update = update_contract(
                &mut executor,
                DIRECTORY_CONTRACT_WASM.to_vec(),
                Vec::new(),
                serde_json::to_vec(&valid).expect("encodes"),
            )
            .await;
            let stored = get_contract_state(&mut executor, DIRECTORY_CONTRACT_ID).await;
            (put, empty, host_outcome, update, stored)
        });

        let _ = std::fs::remove_dir_all(&root);

        let (put, empty, host_outcome, update, stored) = outcome;
        let key = put.expect("the directory PUT must succeed");
        assert_eq!(key.id().to_string(), DIRECTORY_CONTRACT_ID);
        assert_eq!(
            validate_directory_state(&empty.expect("GET must succeed")).unwrap(),
            None,
            "an unpublished directory must read back as valid empty"
        );
        assert!(
            matches!(host_outcome, HostOutcome::AlreadyHosted),
            "the fixed directory instance must be reported hosted after the PUT, got {host_outcome:?}"
        );
        // First publish (null -> state) requires the pinned ROOT_ADMIN_ID
        // signature; a co-admin-signed state must be refused fail-closed.
        assert!(
            update.is_err(),
            "v2 must refuse a non-root first publish, got {update:?}"
        );
        let stored = stored.expect("GET must succeed");
        assert_eq!(
            validate_directory_state(&stored).unwrap(),
            None,
            "the refused first publish must leave the directory empty"
        );
    }
}
