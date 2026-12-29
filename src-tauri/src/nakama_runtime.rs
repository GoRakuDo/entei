//! Entei → `tauri-plugin-entei-nakama` runtime wiring.
//!
//! Owns the one running [`EnteiNakamaService`] for this device:
//!
//! - **Startup**: [`bootstrap`] runs once from `lib.rs` `.setup`. When the local
//!   identity (`freenet_identity`) is already unlocked (auto-unlock from the OS
//!   credential store), the service starts with that 32-byte seed. Otherwise it
//!   starts with a throwaway **ephemeral** seed so onboarding can call
//!   `nakama_backup_fetch` / `nakama_sync_now` (read-only peer sync) right
//!   after the Discord sign-in, before any identity exists on this device.
//!   The ephemeral service is installed **read-only**: every write command
//!   fails closed until a real identity unlocks.
//! - **Identity unlocked / locked**: `freenet_identity` awaits
//!   [`sync_identity_unlocked`] / [`sync_identity_locked`], so by the time the
//!   IPC command resolves the service is already switched and writable (or
//!   read-only again after a lock). Every request advances a monotonic
//!   `generation` in `DESIRED` synchronously; `apply_desired` only executes the
//!   newest generation, so a burst like unlock → lock or
//!   bootstrap(ephemeral) → unlock always converges on the latest intent.
//! - **Storage budget**: reads the existing settings KV
//!   (`settings:entei.freenet.share-pct.v1`, default 0.25 %, clamped to
//!   0.1 %..=100 %), multiplies the free space of the app-data volume, and
//!   passes that byte budget plus the 30-day inactivity decay to
//!   `EnteiServiceConfig`. A failed free-space probe falls back to a safe
//!   128 MiB budget instead of an unbounded / zero value.
//!
//! Everything lives under `<app_data_dir>/nakama/` (Windows and Android share
//! the same layout; no `dirs` dependency).

use std::net::{SocketAddr, ToSocketAddrs};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use base64::Engine as _;
use iroh::{EndpointAddr, EndpointId, RelayMode};
use nakama::node::NodeRole;
use nakama::protocol::JoinGateConfig;
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_entei_nakama::{
    clear_service, compute_share_budget_bytes, install_service_with_mode, EnteiNakamaService,
    EnteiServiceConfig, DEFAULT_INACTIVE_DECAY_MS, DEFAULT_SHARE_BUDGET_PERCENT,
    MIN_SHARE_BUDGET_PERCENT,
};
use zeroize::Zeroizing;

/* ------------------------------------------------------------------------ */
/* NAKAMA NETWORK CONFIG BLOCK — the single place to update after kasou     */
/* deployment. Nothing else in this file carries network-wide settings.     */
/* ------------------------------------------------------------------------ */

/// Application network id shared by every Entei peer and the kasou Master.
pub const NAKAMA_NETWORK_ID: &str = "gorakudo-entei-v1";
/// Owner root author id (signs `MasterControl` drop orders).
pub const NAKAMA_OWNER_ROOT_AUTHOR_ID: &str = "63iTh6HKfjp9i2XFbmKauPLzU2wyFEQuEGYb4EDvygyr";
/// Direct host:port candidates for the kasou Master. Resolved once per process
/// on the blocking pool with a 2-second cap and cached (`MASTER_ADDR_CACHE`),
/// so later identity switches never wait on DNS again.
pub const NAKAMA_MASTER_DIRECT_ADDRS: &[&str] = &[
    "entei-nakama.gorakudo.org:33702",
    "192.168.100.46:33702",
];
/// iroh `EndpointId` of the kasou Master.
pub const NAKAMA_MASTER_ENDPOINT_ID: Option<&str> =
    Some("8c9100b943d83360b2e4a6440579b14e881684159ebde0f534f65b82c501f34d");
/// Join Gate v1 shared key (32 raw bytes, decoded from kasou's `v1:<base64>`
/// deploy value). This is a **shipped-in-client public network gate** (a
/// network-membership boundary against arbitrary joiners), NOT a secret
/// boundary: it is compiled into every Entei build. Never log, Debug-print or
/// persist the value; `None` keeps the safe placeholder for a network without
/// a Join Gate.
const NAKAMA_JOIN_GATE_V1_KEY: Option<[u8; 32]> = Some([0xef, 0xb7, 0xbb, 0xab, 0xd1, 0x06, 0xac, 0x5c, 0xc2, 0xd1, 0xf8, 0x35, 0xe3, 0xf4, 0x1c, 0x0d, 0x83, 0xd9, 0xc3, 0x4a, 0xe2, 0x36, 0x98, 0xa3, 0x38, 0x3f, 0x12, 0xec, 0xe2, 0x07, 0xc2, 0x3e]);

/// Environment override for [`NAKAMA_MASTER_ENDPOINT_ID`] (takes precedence).
pub const ENV_MASTER_ENDPOINT_ID: &str = "ENTEI_NAKAMA_MASTER_ID";
/// Environment override for [`NAKAMA_JOIN_GATE_V1_KEY`] (takes precedence).
pub const ENV_JOIN_GATE_V1_KEY: &str = "ENTEI_NAKAMA_JOIN_GATE_V1";

/// Join Gate generation number carried by the v1 key.
const JOIN_GATE_GENERATION: u16 = 1;

/* ---- Storage budget ---- */

/// Existing settings KV key the web settings store mirrors for
/// "Settings > Umum Freenet share size".
const SHARE_PCT_KEY: &str = "settings:entei.freenet.share-pct.v1";
/// Highest share the user may pick (sharing more than free space is meaningless).
const SHARE_PCT_MAX: f64 = 100.0;
/// Safe byte budget used when free space cannot be probed.
const FALLBACK_STORAGE_BUDGET_BYTES: u64 = 128 * 1024 * 1024;
/// Upper bound for the Master direct-address DNS lookup.
const MASTER_DNS_TIMEOUT: Duration = Duration::from_secs(2);
/// Upper bound for the clean node shutdown at process exit.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);
/// App-data subdirectory owned by Nakama.
const NAKAMA_DIR: &str = "nakama";

/* ---- Failure kinds (value-free: no local paths, no secrets in logs) ---- */

const KIND_APP_DATA_DIR: &str = "app_data_dir unavailable";
const KIND_DATA_DIR: &str = "nakama data dir not creatable";
const KIND_PREPARE_TASK: &str = "runtime preparation task failed";
const KIND_RANDOM: &str = "os random unavailable";
const KIND_SPAWN: &str = "service spawn failed";
const KIND_INSTALL: &str = "plugin state not ready";

/* ------------------------------------------------------------------------ */
/* Pure configuration helpers (unit-tested)                                  */
/* ------------------------------------------------------------------------ */

/// Clamp a raw share percentage into `0.1..=100`, defaulting non-finite input
/// to 0.25 % (same bounds as `apps/web/src/features/settings/freenet-share-prefs.ts`).
fn clamp_share_percent(value: f64) -> f64 {
    if !value.is_finite() {
        return DEFAULT_SHARE_BUDGET_PERCENT;
    }
    value.clamp(MIN_SHARE_BUDGET_PERCENT, SHARE_PCT_MAX)
}

/// Parse the KV string for the share percentage; missing/blank/garbage falls
/// back to the 0.25 % default, out-of-range values clamp.
fn parse_share_percent(raw: Option<&str>) -> f64 {
    let Some(raw) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return DEFAULT_SHARE_BUDGET_PERCENT;
    };
    match raw.parse::<f64>() {
        Ok(value) => clamp_share_percent(value),
        Err(_) => DEFAULT_SHARE_BUDGET_PERCENT,
    }
}

/// Storage budget in bytes: free space × clamped share percent, or a safe
/// 128 MiB fallback when free space is unavailable.
fn compute_storage_budget_bytes(free_bytes: Option<u64>, percent: f64) -> u64 {
    match free_bytes {
        Some(base) => compute_share_budget_bytes(base, clamp_share_percent(percent)),
        None => FALLBACK_STORAGE_BUDGET_BYTES,
    }
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Decode a 32-byte Join Gate key from 64 hex characters. Never logs input.
fn parse_join_gate_key_hex(raw: &str) -> Option<[u8; 32]> {
    let bytes = raw.trim().as_bytes();
    if bytes.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (index, pair) in bytes.chunks_exact(2).enumerate() {
        let hi = hex_nibble(pair[0])?;
        let lo = hex_nibble(pair[1])?;
        out[index] = (hi << 4) | lo;
    }
    Some(out)
}

/// Decode a 32-byte Join Gate key from the environment override. Accepts the
/// deploy format `v1:<base64>` (or bare padded base64) and 64 hex chars.
/// Never logs input.
fn parse_join_gate_env(raw: &str) -> Option<[u8; 32]> {
    let raw = raw.trim();
    let body = raw.strip_prefix("v1:").unwrap_or(raw).trim();
    if body.len() == 64 && body.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return parse_join_gate_key_hex(body);
    }
    let decoded = base64::engine::general_purpose::STANDARD.decode(body).ok()?;
    decoded.as_slice().try_into().ok()
}

/// Resolve the Join Gate config from the env override and the compile-time
/// 32-byte key. Returns `(config, invalid_env_value)`:
/// - no env override + no built-in key -> open gate (local + direct peers work)
/// - valid env override -> that key (generation 1)
/// - malformed env override -> falls back to the built-in key (or open when
///   absent) and flags the caller to log a value-free warning
fn parse_join_gate(
    env_raw: Option<&str>,
    builtin_key: Option<[u8; 32]>,
) -> (JoinGateConfig, bool) {
    let mut invalid = false;
    if let Some(raw) = env_raw
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        match parse_join_gate_env(raw) {
            Some(key) => {
                return (
                    JoinGateConfig::with_keys(vec![(JOIN_GATE_GENERATION, key)]),
                    false,
                )
            }
            None => invalid = true,
        }
    }
    let gate = match builtin_key {
        Some(key) => JoinGateConfig::with_keys(vec![(JOIN_GATE_GENERATION, key)]),
        None => JoinGateConfig::open(),
    };
    (gate, invalid)
}

/// Parse an iroh `EndpointId` (hex or base32 public key).
fn parse_master_endpoint_id(raw: &str) -> Option<EndpointId> {
    raw.trim().parse::<EndpointId>().ok()
}

/// Build the Master's [`EndpointAddr`] from its parsed id and direct IPv4
/// addresses (an id-only address is still valid and dials via address lookup).
fn build_master_peer(id: EndpointId, addrs: Vec<SocketAddr>) -> EndpointAddr {
    let mut peer = EndpointAddr::new(id);
    for addr in addrs {
        peer = peer.with_ip_addr(addr);
    }
    peer
}

/// Resolve host:port candidates to deduplicated IPv4 `SocketAddr`s, capped at
/// `timeout`. Runs the lookup on a detached thread and waits on a channel so
/// callers never block past the timeout even if a resolver stalls.
fn resolve_master_direct_addrs(targets: &[&str], timeout: Duration) -> Vec<SocketAddr> {
    if targets.is_empty() {
        return Vec::new();
    }
    let owned: Vec<String> = targets.iter().map(|target| (*target).to_string()).collect();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut resolved: Vec<SocketAddr> = Vec::new();
        for target in owned {
            if let Ok(addrs) = target.to_socket_addrs() {
                for addr in addrs {
                    if addr.is_ipv4() && !resolved.contains(&addr) {
                        resolved.push(addr);
                    }
                }
            }
        }
        let _ = tx.send(resolved);
    });
    rx.recv_timeout(timeout).unwrap_or_default()
}

/// Process-wide cache for the Master direct-address DNS resolution: the first
/// switch resolves once (2 s cap), every later switch is instant and no extra
/// detached lookup threads are spawned.
static MASTER_ADDR_CACHE: OnceLock<Vec<SocketAddr>> = OnceLock::new();

fn master_direct_addrs_cached() -> &'static [SocketAddr] {
    MASTER_ADDR_CACHE.get_or_init(|| {
        resolve_master_direct_addrs(NAKAMA_MASTER_DIRECT_ADDRS, MASTER_DNS_TIMEOUT)
    })
}

/* ------------------------------------------------------------------------ */
/* Platform free-space probe                                                 */
/* ------------------------------------------------------------------------ */

#[cfg(target_os = "windows")]
fn free_disk_bytes(path: &std::path::Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;

    unsafe extern "system" {
        fn GetDiskFreeSpaceExW(
            lpDirectoryName: *const u16,
            lpFreeBytesAvailableToCaller: *mut u64,
            lpTotalNumberOfBytes: *mut u64,
            lpTotalNumberOfFreeBytes: *mut u64,
        ) -> i32;
    }

    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut available: u64 = 0;
    let mut total: u64 = 0;
    let mut total_free: u64 = 0;
    // SAFETY: `wide` is a NUL-terminated UTF-16 path that outlives the call and
    // all three out-pointers are valid for writes.
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut available,
            &mut total,
            &mut total_free,
        )
    };
    if ok != 0 {
        Some(available)
    } else {
        None
    }
}

#[cfg(unix)]
fn free_disk_bytes(path: &std::path::Path) -> Option<u64> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: `statvfs` is a POD struct; zeroed is a valid initial state and
    // `statvfs` fills it, with `c_path` a valid NUL-terminated path.
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
    if rc != 0 {
        return None;
    }
    // Some platforms use a signed block counter; cast through i64 so a
    // negative availability means "unknown" and takes the safe fallback.
    let available_blocks = stat.f_bavail as i64;
    if available_blocks < 0 {
        return None;
    }
    let block_size = if stat.f_frsize > 0 {
        stat.f_frsize as u64
    } else {
        stat.f_bsize as u64
    };
    (available_blocks as u64).checked_mul(block_size)
}

#[cfg(not(any(target_os = "windows", unix)))]
fn free_disk_bytes(_path: &std::path::Path) -> Option<u64> {
    None
}

/* ------------------------------------------------------------------------ */
/* Prepared runtime + service config                                         */
/* ------------------------------------------------------------------------ */

/// Everything a service spawn needs that does not depend on the seed.
struct PreparedRuntime {
    data_dir: PathBuf,
    storage_budget_bytes: u64,
    join_gate: JoinGateConfig,
    master_peers: Vec<EndpointAddr>,
}

fn env_non_empty(key: &str) -> Option<Zeroizing<String>> {
    std::env::var(key)
        .ok()
        .map(|value| Zeroizing::new(value.trim().to_string()))
        .filter(|value| !value.is_empty())
}

fn configured_join_gate() -> JoinGateConfig {
    let env_raw = env_non_empty(ENV_JOIN_GATE_V1_KEY);
    let env_str = env_raw.as_deref().map(String::as_str);
    let (gate, invalid) = parse_join_gate(env_str, NAKAMA_JOIN_GATE_V1_KEY);
    if invalid {
        // Value-free warning: never print the raw key material.
        eprintln!(
            "entei-nakama: {ENV_JOIN_GATE_V1_KEY} is not a valid v1:<base64> or 64-hex Join Gate key; using the built-in gate key"
        );
    }
    gate
}

fn configured_master_peers() -> Vec<EndpointAddr> {
    let env_raw = env_non_empty(ENV_MASTER_ENDPOINT_ID);
    let raw = env_raw
        .as_deref()
        .map(String::as_str)
        .or(NAKAMA_MASTER_ENDPOINT_ID);
    let Some(raw) = raw else {
        return Vec::new();
    };
    let Some(id) = parse_master_endpoint_id(raw) else {
        eprintln!(
            "entei-nakama: master endpoint id is not a valid iroh EndpointId; starting without master peers"
        );
        return Vec::new();
    };
    vec![build_master_peer(id, master_direct_addrs_cached().to_vec())]
}

fn read_share_percent<R: Runtime>(app: &AppHandle<R>) -> f64 {
    let raw = app
        .try_state::<tauri_plugin_database::DbState>()
        .and_then(|db| db.kv_get(SHARE_PCT_KEY).ok().flatten());
    parse_share_percent(raw.as_deref())
}

/// Resolve everything the service needs from the app handle. Blocking I/O
/// (directory creation, free-space probe, first-time DNS) — always called via
/// `spawn_blocking`. Errors are kinds only, never local paths.
fn prepare_for<R: Runtime>(app: &AppHandle<R>) -> Result<PreparedRuntime, &'static str> {
    let root = app
        .path()
        .app_data_dir()
        .map_err(|_| KIND_APP_DATA_DIR)?;
    let data_dir = root.join(NAKAMA_DIR);
    std::fs::create_dir_all(&data_dir).map_err(|_| KIND_DATA_DIR)?;
    let share_percent = read_share_percent(app);
    let storage_budget_bytes = compute_storage_budget_bytes(free_disk_bytes(&root), share_percent);
    Ok(PreparedRuntime {
        data_dir,
        storage_budget_bytes,
        join_gate: configured_join_gate(),
        master_peers: configured_master_peers(),
    })
}

fn build_service_config_with(
    prepared: PreparedRuntime,
    seed: &[u8; 32],
    relay_mode: RelayMode,
) -> EnteiServiceConfig {
    let signing_key = crate::freenet_identity::signing_key_from_seed(seed);
    EnteiServiceConfig::new(
        prepared.data_dir,
        NAKAMA_NETWORK_ID,
        NodeRole::Peer,
        signing_key,
        NAKAMA_OWNER_ROOT_AUTHOR_ID,
    )
    .with_join_gate(prepared.join_gate)
    .with_master_peers(prepared.master_peers)
    .with_relay_mode(relay_mode)
    .with_storage_budget(Some(prepared.storage_budget_bytes))
    .with_inactive_decay_ms(DEFAULT_INACTIVE_DECAY_MS)
}

fn random_seed() -> Result<Zeroizing<[u8; 32]>, &'static str> {
    let mut seed = Zeroizing::new([0u8; 32]);
    getrandom::fill(&mut seed[..]).map_err(|_| KIND_RANDOM)?;
    Ok(seed)
}

/* ------------------------------------------------------------------------ */
/* Desired intent (monotonic generation) + running-service slot              */
/* ------------------------------------------------------------------------ */

/// Which seed the running service was spawned with. Ephemeral is the read-only
/// pre-identity service; Identity is the real unlocked seed (writable).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SeedKind {
    Ephemeral,
    Identity,
}

enum DesiredMode {
    Ephemeral,
    Identity(Zeroizing<[u8; 32]>),
}

impl DesiredMode {
    fn kind(&self) -> SeedKind {
        match self {
            DesiredMode::Ephemeral => SeedKind::Ephemeral,
            DesiredMode::Identity(_) => SeedKind::Identity,
        }
    }
}

struct DesiredState {
    generation: u64,
    mode: DesiredMode,
}

/// The newest requested service state. Every public entry point advances the
/// generation **synchronously** before any async work so the latest intent is
/// always known to `apply_desired`, regardless of task scheduling order.
static DESIRED: Mutex<Option<DesiredState>> = Mutex::new(None);

fn advance_desired(current: &mut Option<DesiredState>, mode: DesiredMode) -> u64 {
    let generation = current
        .as_ref()
        .map(|desired| desired.generation.saturating_add(1))
        .unwrap_or(1);
    *current = Some(DesiredState { generation, mode });
    generation
}

fn set_desired(mode: DesiredMode) -> u64 {
    let mut guard = DESIRED.lock().unwrap_or_else(|p| p.into_inner());
    advance_desired(&mut guard, mode)
}

fn is_current_generation(desired: &Option<DesiredState>, requested_gen: u64) -> bool {
    desired
        .as_ref()
        .map(|desired| desired.generation == requested_gen)
        .unwrap_or(false)
}

fn desired_is_current(requested_gen: u64) -> bool {
    let guard = DESIRED.lock().unwrap_or_else(|p| p.into_inner());
    is_current_generation(&guard, requested_gen)
}

struct ActiveService {
    kind: SeedKind,
    verifying_key: [u8; 32],
    service: Arc<EnteiNakamaService>,
}

/// Single lock guarding both the running service and every spawn/replace so
/// two switches can never run concurrently or open the SQLite storage twice.
static RUNTIME: tauri::async_runtime::Mutex<Option<ActiveService>> =
    tauri::async_runtime::Mutex::const_new(None);

/// Last failure kind, recorded so the next entry point knows a retry is needed
/// (a failed switch leaves the slot empty instead of latching a dead state).
static LAST_ERROR: Mutex<Option<&'static str>> = Mutex::new(None);

fn record_failure(kind: &'static str) {
    *LAST_ERROR.lock().unwrap_or_else(|p| p.into_inner()) = Some(kind);
    // Kind only: never a local path or key material.
    eprintln!("entei-nakama: service start failed ({kind})");
}

fn clear_failure() {
    *LAST_ERROR.lock().unwrap_or_else(|p| p.into_inner()) = None;
}

#[derive(Debug, PartialEq, Eq)]
enum ApplyDecision {
    /// A newer intent exists (`requested_gen` is stale): do nothing.
    Superseded,
    /// The running service already satisfies the latest intent: do nothing.
    UpToDate,
    /// Start/replace the service for this kind.
    Run(SeedKind),
}

fn signing_pubkey(seed: &[u8; 32]) -> [u8; 32] {
    crate::freenet_identity::signing_key_from_seed(seed)
        .verifying_key()
        .to_bytes()
}

/// Decide what to do for a task that carries `requested_gen`.
///
/// - Any generation older than the newest `DESIRED` entry is `Superseded`.
/// - `Ephemeral -> Ephemeral` (and `Identity` with the same key) is `UpToDate`
///   when a service is already running, so a duplicate `bootstrap` cannot
///   replace the service twice.
/// - With no running service (startup or after a failed spawn) the latest
///   intent is retried (`Run`).
fn decide_apply(
    desired: Option<(u64, SeedKind)>,
    requested_gen: u64,
    active: Option<(SeedKind, [u8; 32])>,
    desired_identity_pubkey: Option<[u8; 32]>,
) -> ApplyDecision {
    let Some((desired_gen, kind)) = desired else {
        return ApplyDecision::Superseded;
    };
    if desired_gen != requested_gen {
        return ApplyDecision::Superseded;
    }
    if let Some((active_kind, active_key)) = active {
        match kind {
            SeedKind::Ephemeral if active_kind == SeedKind::Ephemeral => {
                return ApplyDecision::UpToDate;
            }
            SeedKind::Identity if active_kind == SeedKind::Identity => {
                if desired_identity_pubkey == Some(active_key) {
                    return ApplyDecision::UpToDate;
                }
            }
            _ => {}
        }
    }
    ApplyDecision::Run(kind)
}

async fn apply_desired<R: Runtime>(app: AppHandle<R>, requested_gen: u64) {
    let mut slot = RUNTIME.lock().await;

    // Snapshot the newest desired intent. A stale task returns without
    // touching the running service, so the newest generation always wins.
    let snapshot = {
        let guard = DESIRED.lock().unwrap_or_else(|p| p.into_inner());
        guard.as_ref().map(|desired| {
            let identity_seed = match &desired.mode {
                DesiredMode::Identity(seed) => Some(Zeroizing::new(**seed)),
                DesiredMode::Ephemeral => None,
            };
            (desired.generation, desired.mode.kind(), identity_seed)
        })
    };
    let Some((desired_gen, kind, identity_seed)) = snapshot else {
        return;
    };
    let desired_key = identity_seed.as_ref().map(|seed| signing_pubkey(seed));
    let active_summary = slot
        .as_ref()
        .map(|active| (active.kind, active.verifying_key));
    match decide_apply(
        Some((desired_gen, kind)),
        requested_gen,
        active_summary,
        desired_key,
    ) {
        ApplyDecision::Superseded | ApplyDecision::UpToDate => return,
        ApplyDecision::Run(_) => {}
    }

    // Exclude every IPC command from the old node BEFORE shutting it down so
    // nobody can grab a stopping service.
    clear_service(&app);
    if let Some(previous) = slot.take() {
        previous.service.node().shutdown().await;
        drop(previous);
    }

    // Ephemeral mode mints a fresh throwaway seed; identity mode uses the
    // unlocked 32-byte seed.
    let seed = match identity_seed {
        Some(seed) => seed,
        None => match random_seed() {
            Ok(seed) => seed,
            Err(kind) => {
                record_failure(kind);
                return;
            }
        },
    };

    let app_for_prep = app.clone();
    let prepared =
        match tauri::async_runtime::spawn_blocking(move || prepare_for(&app_for_prep)).await {
            Ok(Ok(prepared)) => prepared,
            Ok(Err(kind)) => {
                record_failure(kind);
                return;
            }
            Err(_) => {
                record_failure(KIND_PREPARE_TASK);
                return;
            }
        };

    let verifying_key = signing_pubkey(&seed);
    let config = build_service_config_with(prepared, &seed, RelayMode::Default);
    let service = match EnteiNakamaService::spawn(config).await {
        Ok(service) => service,
        Err(_) => {
            record_failure(KIND_SPAWN);
            return;
        }
    };

    // A newer intent arrived while this spawn was in flight: abandon the
    // now-stale service (plugin state stays cleared) and let the newer task
    // apply. The newest generation always wins.
    if !desired_is_current(requested_gen) {
        service.node().shutdown().await;
        return;
    }

    let writable = kind == SeedKind::Identity;
    if install_service_with_mode(&app, service.clone(), writable).is_err() {
        record_failure(KIND_INSTALL);
        service.node().shutdown().await;
        return;
    }
    *slot = Some(ActiveService {
        kind,
        verifying_key,
        service,
    });
    clear_failure();
}

/* ------------------------------------------------------------------------ */
/* Public entry points (called from `lib.rs` and `freenet_identity.rs`)      */
/* ------------------------------------------------------------------------ */

/// Start the Nakama service in the background. Uses the unlocked identity
/// seed when present (auto-unlock succeeded); otherwise starts the ephemeral
/// read-only service so onboarding can fetch Discord backups before the local
/// identity exists.
pub fn bootstrap<R: Runtime>(app: &AppHandle<R>) {
    let mode = match crate::freenet_identity::unlocked_seed_copy() {
        Some(seed) => DesiredMode::Identity(seed),
        None => DesiredMode::Ephemeral,
    };
    let generation = set_desired(mode);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        apply_desired(app, generation).await;
    });
}

/// Switch to the identity-backed (writable) service and wait until it is
/// installed. Called by `freenet_identity_create` / `unlock` /
/// `import_backup` before returning, so the very next IPC write command sees
/// the real identity.
pub async fn sync_identity_unlocked<R: Runtime>(app: &AppHandle<R>, seed: &[u8; 32]) {
    let generation = set_desired(DesiredMode::Identity(Zeroizing::new(*seed)));
    apply_desired(app.clone(), generation).await;
}

/// Switch to a fresh ephemeral read-only service and wait until it is
/// installed, so the wiped seed is no longer held by the P2P node after an
/// explicit lock.
pub async fn sync_identity_locked<R: Runtime>(app: &AppHandle<R>) {
    let generation = set_desired(DesiredMode::Ephemeral);
    apply_desired(app.clone(), generation).await;
}

/// Best-effort clean node shutdown at process exit: clears the installed
/// service immediately and waits up to [`SHUTDOWN_TIMEOUT`] for
/// `NakamaNode::shutdown().await`.
pub fn shutdown_blocking<R: Runtime>(app: &AppHandle<R>) {
    clear_service(app);
    let service = match RUNTIME.try_lock() {
        Ok(mut slot) => slot.take().map(|active| active.service),
        Err(_) => None,
    };
    let Some(service) = service else {
        return;
    };
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    tauri::async_runtime::spawn(async move {
        service.node().shutdown().await;
        let _ = tx.send(());
    });
    let _ = rx.recv_timeout(SHUTDOWN_TIMEOUT);
}

/* ------------------------------------------------------------------------ */
/* Tests                                                                     */
/* ------------------------------------------------------------------------ */

#[cfg(test)]
mod tests {
    use super::*;
    use nakama::author_id_for_signing_key;
    use std::path::Path;
    use tauri_plugin_entei_nakama::ENTEI_AUTHOR_DOMAIN;

    const GIB: u64 = 1024 * 1024 * 1024;
    const VALID_ENDPOINT_ID: &str =
        "ae58ff8833241ac82d6ff7611046ed67b5072d142c588d0063e942d9a75502b6";

    fn test_prepared(data_dir: &Path) -> PreparedRuntime {
        PreparedRuntime {
            data_dir: data_dir.to_path_buf(),
            storage_budget_bytes: 16 * 1024 * 1024,
            join_gate: JoinGateConfig::open(),
            master_peers: Vec::new(),
        }
    }

    fn desired_summary(desired: &Option<DesiredState>) -> Option<(u64, SeedKind)> {
        desired
            .as_ref()
            .map(|state| (state.generation, state.mode.kind()))
    }

    #[test]
    fn share_percent_defaults_and_clamps() {
        assert_eq!(parse_share_percent(None), 0.25);
        assert_eq!(parse_share_percent(Some("")), 0.25);
        assert_eq!(parse_share_percent(Some("   ")), 0.25);
        assert_eq!(parse_share_percent(Some("abc")), 0.25);
        assert_eq!(parse_share_percent(Some("NaN")), 0.25);
        assert_eq!(parse_share_percent(Some("inf")), 0.25);
        assert_eq!(parse_share_percent(Some("0.5")), 0.5);
        assert_eq!(parse_share_percent(Some(" 2.5 ")), 2.5);
    }

    #[test]
    fn storage_budget_multiplies_free_space_and_clamps_percent() {
        // 100 GiB free at the 0.25% default = 256 MiB.
        assert_eq!(
            compute_storage_budget_bytes(Some(100 * GIB), 0.25),
            256 * 1024 * 1024
        );
        // Below the 0.1% floor clamps up to exactly 0.1% of free space.
        let base = 1000 * GIB;
        let floored = ((base as f64) * MIN_SHARE_BUDGET_PERCENT / 100.0).floor() as u64;
        assert_eq!(compute_storage_budget_bytes(Some(base), 0.01), floored);
        assert_eq!(
            compute_storage_budget_bytes(Some(base), 0.01),
            compute_share_budget_bytes(base, MIN_SHARE_BUDGET_PERCENT)
        );
        assert!(
            compute_storage_budget_bytes(Some(base), 0.01) > base / 10_000,
            "0.1% floor must raise a 0.01% request above 0.01%"
        );
        // Above 100% clamps down to 100% of free space.
        assert_eq!(compute_storage_budget_bytes(Some(50 * GIB), 250.0), 50 * GIB);
        // Non-finite percent falls back to the 0.25% default.
        assert_eq!(
            compute_storage_budget_bytes(Some(100 * GIB), f64::NAN),
            256 * 1024 * 1024
        );
        // Free-space probe failure -> safe 128 MiB fallback.
        assert_eq!(
            compute_storage_budget_bytes(None, 0.25),
            128 * 1024 * 1024
        );
        assert_eq!(
            compute_storage_budget_bytes(None, 100.0),
            128 * 1024 * 1024
        );
    }

    #[test]
    fn join_gate_key_parses_and_never_exposes_the_secret_in_debug() {
        let key = [0xabu8; 32];
        let b64 = base64::engine::general_purpose::STANDARD.encode(key);
        let v1 = format!("v1:{b64}");
        let (gate, invalid) = parse_join_gate(Some(&v1), None);
        assert!(!invalid);
        assert!(!gate.is_open());
        assert_eq!(gate.current(), Some((JOIN_GATE_GENERATION, key)));

        let debug = format!("{gate:?}");
        assert!(!debug.contains(&v1), "v1 string leaked into Debug: {debug}");
        assert!(!debug.contains(&b64), "base64 leaked into Debug: {debug}");
        assert!(!debug.contains("abababab"), "key bytes leaked into Debug: {debug}");
        assert!(debug.contains("generations"));

        // Bare base64 and 64-char hex are both accepted from the env override.
        let (bare, invalid) = parse_join_gate(Some(&b64), None);
        assert!(!invalid);
        assert_eq!(bare.current(), Some((JOIN_GATE_GENERATION, key)));
        let hex = "ab".repeat(32);
        let (from_hex, invalid) = parse_join_gate(Some(&hex), None);
        assert!(!invalid);
        assert_eq!(from_hex.current(), Some((JOIN_GATE_GENERATION, key)));

        // Compile-time key is used when the env override is absent.
        let builtin = [0xcdu8; 32];
        let (gate, invalid) = parse_join_gate(None, Some(builtin));
        assert!(!invalid);
        assert_eq!(gate.current(), Some((JOIN_GATE_GENERATION, builtin)));

        // Env override wins over the compile-time key.
        let (gate, _) = parse_join_gate(Some(&v1), Some(builtin));
        assert_eq!(gate.current(), Some((JOIN_GATE_GENERATION, key)));

        // Absent -> open gate (fail-safe local/direct peers).
        let (gate, invalid) = parse_join_gate(None, None);
        assert!(gate.is_open());
        assert!(!invalid);

        // Malformed env override -> flagged, and falls back to the built-in
        // key rather than silently opening the gate.
        let (gate, invalid) = parse_join_gate(Some("not-a-hex-key"), Some(builtin));
        assert!(invalid);
        assert_eq!(gate.current(), Some((JOIN_GATE_GENERATION, builtin)));
        let (gate, invalid) = parse_join_gate(Some("not-a-hex-key"), None);
        assert!(invalid);
        assert!(gate.is_open());
        let short = "ab".repeat(31);
        let (_, invalid) = parse_join_gate(Some(&short), None);
        assert!(invalid);
    }

    #[test]
    fn master_endpoint_id_parsing_and_direct_addr_resolution() {
        assert!(parse_master_endpoint_id("").is_none());
        assert!(parse_master_endpoint_id("not-a-valid-endpoint-id").is_none());

        let id = parse_master_endpoint_id(VALID_ENDPOINT_ID).expect("valid key must parse");
        let literal: SocketAddr = "127.0.0.1:33702".parse().unwrap();
        let addrs = resolve_master_direct_addrs(&["127.0.0.1:33702"], Duration::from_millis(500));
        assert_eq!(addrs, vec![literal]);

        let peer = build_master_peer(id, addrs);
        assert_eq!(peer.id, id);
        assert!(peer.ip_addrs().any(|addr| *addr == literal));
    }

    #[test]
    fn free_disk_space_is_reported_for_an_existing_directory() {
        let free = free_disk_bytes(&std::env::temp_dir());
        assert!(
            matches!(free, Some(bytes) if bytes > 0),
            "expected free space for temp dir, got {free:?}"
        );
    }

    /// `unlock → lock` race: the tasks carry generations 1 and 2; the stale
    /// unlock task is superseded and the lock (ephemeral) intent wins.
    #[test]
    fn unlock_then_lock_race_keeps_the_latest_lock_intent() {
        let identity = [0x5au8; 32];
        let mut desired: Option<DesiredState> = None;
        let unlock_gen = advance_desired(&mut desired, DesiredMode::Identity(Zeroizing::new(identity)));
        let lock_gen = advance_desired(&mut desired, DesiredMode::Ephemeral);
        assert_eq!((unlock_gen, lock_gen), (1, 2));

        let identity_key = signing_pubkey(&identity);
        // Stale unlock task (gen 1) must be superseded even with no service.
        assert_eq!(
            decide_apply(desired_summary(&desired), unlock_gen, None, Some(identity_key)),
            ApplyDecision::Superseded
        );
        // Latest lock task (gen 2) runs ephemeral.
        assert_eq!(
            decide_apply(desired_summary(&desired), lock_gen, None, None),
            ApplyDecision::Run(SeedKind::Ephemeral)
        );
        // Mid-spawn re-check: after gen 2 exists, gen 1 is no longer current.
        assert!(!is_current_generation(&desired, unlock_gen));
        assert!(is_current_generation(&desired, lock_gen));
        // Once ephemeral is installed, a duplicate ephemeral apply is a no-op.
        let active_key = signing_pubkey(&[0x11u8; 32]);
        assert_eq!(
            decide_apply(
                desired_summary(&desired),
                lock_gen,
                Some((SeedKind::Ephemeral, active_key)),
                None
            ),
            ApplyDecision::UpToDate
        );
    }

    /// `bootstrap(ephemeral) → unlock` race: the stale ephemeral task loses and
    /// the identity intent wins; a retry after a failed spawn still runs.
    #[test]
    fn bootstrap_ephemeral_then_unlock_race_keeps_the_latest_identity_intent() {
        let identity = [0x5au8; 32];
        let identity_key = signing_pubkey(&identity);
        let ephemeral_key = signing_pubkey(&[0x11u8; 32]);
        let mut desired: Option<DesiredState> = None;
        let boot_gen = advance_desired(&mut desired, DesiredMode::Ephemeral);
        let unlock_gen = advance_desired(&mut desired, DesiredMode::Identity(Zeroizing::new(identity)));
        assert_eq!((boot_gen, unlock_gen), (1, 2));

        // Stale bootstrap task is superseded.
        assert_eq!(
            decide_apply(desired_summary(&desired), boot_gen, None, None),
            ApplyDecision::Superseded
        );
        // Unlock runs the identity service, even if ephemeral was already active.
        assert_eq!(
            decide_apply(
                desired_summary(&desired),
                unlock_gen,
                Some((SeedKind::Ephemeral, ephemeral_key)),
                Some(identity_key)
            ),
            ApplyDecision::Run(SeedKind::Identity)
        );
        // Same identity already running -> no restart.
        assert_eq!(
            decide_apply(
                desired_summary(&desired),
                unlock_gen,
                Some((SeedKind::Identity, identity_key)),
                Some(identity_key)
            ),
            ApplyDecision::UpToDate
        );
        // A failed spawn leaves no active service -> the same intent retries.
        assert_eq!(
            decide_apply(desired_summary(&desired), unlock_gen, None, Some(identity_key)),
            ApplyDecision::Run(SeedKind::Identity)
        );
        // Duplicate bootstrap(ephemeral) later must not replace an ephemeral
        // service that is already running.
        let mut duplicate: Option<DesiredState> = None;
        let g1 = advance_desired(&mut duplicate, DesiredMode::Ephemeral);
        let g2 = advance_desired(&mut duplicate, DesiredMode::Ephemeral);
        assert_eq!(
            decide_apply(
                desired_summary(&duplicate),
                g1,
                Some((SeedKind::Ephemeral, ephemeral_key)),
                None
            ),
            ApplyDecision::Superseded
        );
        assert_eq!(
            decide_apply(
                desired_summary(&duplicate),
                g2,
                Some((SeedKind::Ephemeral, ephemeral_key)),
                None
            ),
            ApplyDecision::UpToDate
        );
    }

    #[test]
    fn service_config_uses_network_constants_budget_and_decay() {
        let seed = [0x5au8; 32];
        let prepared = PreparedRuntime {
            data_dir: PathBuf::from("test-data"),
            storage_budget_bytes: 42,
            join_gate: JoinGateConfig::open(),
            master_peers: Vec::new(),
        };
        let config = build_service_config_with(prepared, &seed, RelayMode::Disabled);
        assert_eq!(config.network_id, NAKAMA_NETWORK_ID);
        assert_eq!(config.owner_root_author_id, NAKAMA_OWNER_ROOT_AUTHOR_ID);
        assert_eq!(config.role, NodeRole::Peer);
        assert_eq!(config.storage_budget_bytes, Some(42));
        assert_eq!(config.inactive_decay_ms, DEFAULT_INACTIVE_DECAY_MS);
        assert_eq!(config.relay_mode, RelayMode::Disabled);
        assert!(config.join_gate.is_open());
        assert_eq!(
            config.signing_key.verifying_key().to_bytes(),
            crate::freenet_identity::signing_key_from_seed(&seed)
                .verifying_key()
                .to_bytes()
        );
        assert_eq!(
            config.author_id_domain,
            ENTEI_AUTHOR_DOMAIN.to_vec(),
            "Nakama must use Entei's author-id domain"
        );
    }

    /// Real service swap: the ephemeral service shuts down cleanly, and the
    /// identity-backed service then opens the same data directory and reports
    /// the identity's derived author id. `RelayMode::Disabled` keeps the test
    /// fully local and fast.
    #[test]
    fn ephemeral_service_shuts_down_and_identity_service_reuses_data_dir() {
        let dir = std::env::temp_dir().join(format!(
            "entei-nakama-runtime-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let ephemeral = [0x11u8; 32];
        let identity = [0x5au8; 32];

        tauri::async_runtime::block_on(async {
            let ephemeral_service = EnteiNakamaService::spawn(build_service_config_with(
                test_prepared(&dir),
                &ephemeral,
                RelayMode::Disabled,
            ))
            .await
            .expect("ephemeral service must start");
            let ephemeral_author = ephemeral_service.author_id().to_string();
            assert!(ephemeral_service.status().is_ok());
            ephemeral_service.node().shutdown().await;

            let identity_service = EnteiNakamaService::spawn(build_service_config_with(
                test_prepared(&dir),
                &identity,
                RelayMode::Disabled,
            ))
            .await
            .expect("identity service must start after the previous shutdown");
            let expected = author_id_for_signing_key(
                &crate::freenet_identity::signing_key_from_seed(&identity),
                ENTEI_AUTHOR_DOMAIN,
            );
            assert_eq!(identity_service.author_id(), expected);
            assert_ne!(ephemeral_author, expected);
            let status = identity_service.status().expect("status after swap");
            assert_eq!(status.author_id, expected);
            assert_eq!(status.network_id, NAKAMA_NETWORK_ID);
            assert_eq!(status.owner_root_author_id, NAKAMA_OWNER_ROOT_AUTHOR_ID);
            identity_service.node().shutdown().await;
        });

        let _ = std::fs::remove_dir_all(&dir);
    }
}
