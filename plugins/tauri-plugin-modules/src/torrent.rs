//! `torrent` module inside `tauri-plugin-modules`.
//!
//! Decoupled BitTorrent bridge for Entei, backed by an in-process
//! [`librqbit::Session`]. Five commands are exposed:
//!
//! - `add_torrent(magnet_uri)` -> validates the magnet URI, starts resolving the
//!   metadata with `list_only` and returns the plugin torrent id plus the file
//!   list. **Nothing is written to disk and nothing is downloaded** except the
//!   info dictionary itself (a few KB): the torrent is never added to the
//!   session at this point, so a 67 GB multi-file torrent costs only its
//!   metadata while the user browses the file table.
//! - `get_torrent_status(id)` -> progress, download speed, peer count and a
//!   `playable` flag.
//! - `select_torrent_files(id, video_index, subtitle_index)` -> starts the
//!   download for the selected files and returns loopback relay URLs.
//! - `inspect_torrent_tracks(id, file_index)` -> re-reads the container header
//!   on demand and returns the Matroska track report.
//! - `cancel_torrent(id)` -> removes the torrent from the session and deletes
//!   the files it wrote.

pub mod mkv;
mod relay;
pub mod tentacle;
pub mod warmup;

pub use mkv::{MkvTrackInfo, MkvTrackReport};

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use bytes::Bytes;
use librqbit::api::TorrentIdOrHash;
use librqbit::storage::StorageFactoryExt;
use librqbit::limits::LimitsConfig;
use librqbit::{
    AddTorrent, AddTorrentOptions, AddTorrentResponse, ByteBufOwned, Session, TorrentStatsState,
    ValidatedTorrentMetaV1Info,
};
use serde::{Deserialize, Serialize};
use std::num::NonZeroU32;
use tauri::{Manager, Runtime};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::sync::{watch, Mutex};
use tokio_util::sync::CancellationToken;

use tentacle::{AdaptiveShield, RamPieceRegistry, SelectedFileRange};
use warmup::WarmupGuard;
#[cfg(test)]
use tentacle::RamPieceStore;

/// Bytes at the tail the tail-prefetch stream actually pulls (the Matroska
/// Cues / SeekHead / Tags window). This is a FRACTION of the old 2 MiB
/// `TAIL_DEMAND_READAHEAD_BYTES`: a Cues element is a flat array of
/// `(time, cluster-offset)` pairs and Tags is small, so even a 30 GB file's
/// Cues fits well inside 128 KiB. The old 2 MiB window queued readahead nobody
/// consumed on a slow swarm and stole bandwidth from the first-`Cluster` pull
/// that decides first-frame latency.
const TAIL_CUES_TARGET_BYTES: u64 = 128 * 1024;

/// The tail stream's `Demand` priority window, clamped to the Cues target so it
/// never queues more bandwidth than the player needs for seeking.
const TAIL_DEMAND_READAHEAD_BYTES: u64 = TAIL_CUES_TARGET_BYTES;

/// Upper bound on one magnet's metadata resolution (peer discovery + info
/// dictionary fetch), enforced inside the background task.
const METADATA_TIMEOUT: Duration = Duration::from_secs(120);

/// Upload rate ceiling (bytes/sec) while a torrent is downloading.
///
/// Deliberately tiny (32 KiB/s): enough to clear the swarm's tit-for-tat
/// "this peer reciprocates" bar so other leechers keep sending to us at a
/// normal priority (a hard `disable_upload` got us ranked as a dead leech and
/// fed last, one cause of the ~130 KB/s ceiling), while capping our upstream
/// spend on metered mobile links. Enforced by librqbit's governor-based
/// `session.ratelimits` limiter, checked per uploaded chunk in the live
/// state's upload scheduler.
const UPLOAD_RATE_LIMIT_BYTES_PER_SEC: u32 = 32 * 1024;

/// Per-peer request window in 16 KiB chunks (= in-flight bytes / 16 KiB).
///
/// 64 chunks = 1 MiB in flight per peer, four-fold over the old 16-chunk
/// (256 KiB) cap. A peer's throughput ceiling is roughly in-flight / RTT, so
/// the old cap alone pinned a single peer to ~130 KB/s on a high-RTT path;
/// 1 MiB in flight lifts that ceiling 4x while still bounding how far a seek
/// can run ahead (the `FileStream` readahead windows are clamped separately).
const UPLOAD_REQUEST_WINDOW_CHUNKS: usize = 64;

/// How long `add_torrent` itself waits for the info dictionary before replying.
const METADATA_INITIAL_WAIT: Duration = Duration::from_secs(20);

/// Wall-clock budget for one header inspection in `inspect_torrent_tracks`.
/// (The old up-front track scan in `select_torrent_files` — which blocked the
/// URL handoff for up to 20s — was removed; see that command.)
const HEADER_READ_LIMIT: usize = 2 * 1024 * 1024;

/// Read granularity while pulling the header.
const HEADER_READ_CHUNK: usize = 64 * 1024;

/// Upper bound on the whole header inspection.
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);

/// Bytes of the tail a background prefetch stream pulls before it exits.
///
/// interleaves with the head stream (`iter_next_pieces` round-robins every open
/// stream), so the Cues land on disk within seconds. The read itself only needs
/// the tail `PROBE_DEMAND_MAX_BYTES` (2 MiB, the Cues / SeekHead window), well
/// under this 8 MiB cap, so the `Demand` window the stream opens is clamped to
/// that bound (see `TAIL_DEMAND_READAHEAD_BYTES` below).
///
/// Kept for tests only: since the `Demand` window is now clamped straight to
/// `TAIL_DEMAND_READAHEAD_BYTES`, this cap no longer enters any production
/// arithmetic — it survives as the documented upper bound the clamp is checked
/// against.
#[cfg(test)]
const TAIL_PREFETCH_BYTES: u64 = 8 * 1024 * 1024;

/// Bytes of the head a background bootstrap stream pulls before it exits.
///
/// Normally `mpv`'s own first Range GET (via the relay) drives the head stream
/// and librqbit priority-queues whatever that stream reads. But the player only
/// issues that GET once `wait_streamable` sees data flowing, and on a cold,
/// peer-starved swarm there may be no head stream at all in the first seconds —
/// leaving nothing to pull the Matroska EBML header and the first playback
/// cluster. This stream
/// starts at byte 0 and stays alive for the whole playback, so the head is
/// always being requested from peers alongside the tail and any player-driven
/// reads, regardless of what `mpv` does.
const HEAD_WINDOW_BYTES: u64 = 4 * 1024 * 1024;

/// Bytes past the void's end (the first playback `Cluster`) that a dedicated
/// `Demand` task pulls the moment the void verdict lands.
///
/// After the header probe skips the embedded-font `Attachments` block, `mpv`'s
/// very next read is at `void.end` — the first `Cluster`. Nothing used to warm
/// that region ahead of time, so the player stalled again until those pieces
/// arrived from the swarm. This small `Demand` window (the read pass itself is
/// clamped to [`FIRST_CLUSTER_PREFETCH_BYTES`]) races ahead of the player so the
/// first playback bytes are already in RAM the instant the header is consumed.
const FIRST_CLUSTER_PREFETCH_BYTES: u64 = 2 * 1024 * 1024;

/// Wall-clock budget for the first-`Cluster` prefetch task spawned after the
/// void verdict. This bounds both the stream open and the read pass; the read
/// pass is additionally bounded by `read_forward`'s own per-read deadline.
///
/// Deliberately generous (2 min, not 30 s): this task supplies the FIRST
/// `Cluster` mpv needs to begin playback, so it is playback-start-critical and
/// must run to completion even on a slow swarm. The old 30 s budget let a
/// low-bandwidth torrent hit `stall_risk` and give up at a few KiB, stalling
/// startup a second time. The task still releases its peer slot the instant
/// the window lands, so the longer budget costs nothing once playback starts.
const FIRST_CLUSTER_PREFETCH_TIMEOUT: Duration = Duration::from_secs(120);

/// Leading bytes the head bootstrap reads before deciding whether the file
/// carries a huge embedded `Attachments` block. A Matroska header + a couple of
/// top-level element headers fits well inside 128 KiB (see
/// [`mkv::detect_large_attachments`]), and the probe is bounded to ~2 reads.
const HEADER_PROBE_BYTES: usize = 128 * 1024;

/// Wall-clock budget for the head bootstrap's leading-header probe.
///
/// The relay no longer parks a GET on this probe: the FIRST main-playback GET
/// judges the leading header itself, inline in its body reader (see
/// `relay::VoidAwareReader`). This bound is kept so the background bootstrap
/// cannot grind forever on its own independent verdict — whoever decides first
/// (bootstrap or relay) publishes to the session's void watch channel and wins.
const HEADER_PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// Wall-clock budget for one head bootstrap.
///
/// This bounds ONLY the background warm-up read pass that runs after the void
/// probe has already been resolved (see `spawn_head_bootstrap`): the relay's
/// first GET never waits on it, so it may stay generous.
const HEAD_BOOTSTRAP_TIMEOUT: Duration = Duration::from_secs(60);

/// Wall-clock budget for the stream-OPEN half of a head bootstrap only.
///
/// This bounds the `wait_until_initialized` + peer-slot acquire inside
/// `stream_with_options`. The relay no longer waits on this bootstrap (its
/// first GET judges inline), so this bound exists purely so a cold swarm cannot
/// hang the background task forever before it even starts its own header probe.
/// A non-decisive exit (open timeout, `NeedMore`, error) publishes nothing: the
/// relay's inline judgment remains authoritative and waits for real bytes.
const HEAD_BOOTSTRAP_OPEN_TIMEOUT: Duration = Duration::from_secs(5);

/// Files at or below this size are already covered by the head stream's 32 MiB
/// lookahead, so a tail stream would be pure overhead.
const TAIL_PREFETCH_MIN_FILE_LEN: u64 = 64 * 1024;

/// Wall-clock budget for one tail prefetch.
const TAIL_PREFETCH_TIMEOUT: Duration = Duration::from_secs(60);

/// How often the parked head-bootstrap hold re-checks the streamer's stall-risk
/// mirror (design §3.3). Once the risk is raised the hold is dropped and the
/// task exits; the monitor's own 1 s tick keeps the mirror current, so this
/// poll only needs to be at least as fast as the monitor's cadence.
const STALL_RISK_POLL: Duration = Duration::from_secs(1);

/// Wall-clock budget the head bootstrap waits for mpv's first frame before it
/// starts the 4 MiB warm-up read pass. On a slow swarm the first frame can take
/// a while (96 s at 21 KiB/s); waiting keeps the swarm's bandwidth focused on
/// the first-`Cluster` pull (playback-start-critical) instead of splitting it
/// with a readahead nobody can decode yet. Once the budget elapses the warm-up
/// runs anyway so the priority window is not pinned forever.
const WARMUP_FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(30);

/// How often the head bootstrap polls the first-frame latch while waiting to
/// start its warm-up pass. Well inside the 1 s monitor cadence.
const WARMUP_FIRST_FRAME_POLL: Duration = Duration::from_millis(500);

/// Read granularity while pulling the tail.
const TAIL_PREFETCH_CHUNK: usize = 64 * 1024;

/// Warmup head window (design §3.6): the leading Matroska header + first
/// playback cluster (4 MiB). Pulled through a Verified-only `FileStream` the
/// moment a file is checked, so the playback's first GET is served from RAM.
const WARMUP_HEAD_BYTES: u64 = 4 * 1024 * 1024;

/// Warmup tail window (design §3.6): the last 4 MiB carrying the Matroska Cues /
/// SeekHead so the player's early tail probe is answered instantly.
const WARMUP_TAIL_BYTES: u64 = 4 * 1024 * 1024;

/// Read granularity of one warmup pull pass.
const WARMUP_CHUNK: usize = 64 * 1024;

/// Wall-clock budget for one warmup pull (head + tail). Bounded so a cold swarm
/// cannot hold the task forever; the shared RAM store keeps whatever landed.
const WARMUP_PULL_TIMEOUT: Duration = Duration::from_secs(45);

/// Readahead window handed to every background prefetch stream (head bootstrap
/// and tail prefetch).
///
/// These streams exist to pull specific regions (the Matroska header + first
/// cluster at the head, the Cues / SeekHead at the tail), not to queue the whole
/// file. The old 32 MiB (`PER_STREAM_BUF_DEFAULT`) window made each one register
/// a huge priority range in `iter_next_pieces`, so two background streams plus
/// the player's own stream could jointly queue hundreds of MB — exactly the
/// bandwidth starvation the empty `only_files` set was meant to avoid. 8 MiB is
/// enough to cover the head window (`HEAD_WINDOW_BYTES`) and the tail window
/// (`TAIL_PREFETCH_BYTES`) in one pass while leaving the scheduler focused.
const PREFETCH_STREAM_READAHEAD_BYTES: u64 = 8 * 1024 * 1024;

/// How often the background sweeper runs an LRU / stranded-partial pass.
///
/// Between sweeps, reclamation happens lazily: a completed piece that pushes the
/// process over budget wakes the sweeper through [`RamPieceRegistry::
/// sweep_requested`], so an active playback never waits a full interval to get
/// its memory back. The interval is a safety net for slow leaks the wake-based
/// path cannot see (e.g. a piece whose last unit was written by a peer that then
/// vanished without completing it).
const SWEEP_INTERVAL: Duration = Duration::from_secs(5);

/// `librqbit` does not re-export its `ManagedTorrentHandle` alias, so the same
/// `Arc<ManagedTorrent>` is spelled out here.
type TorrentHandle = Arc<librqbit::ManagedTorrent>;

/// Readahead window for the *player-driven* relay stream, derived from the
/// process RAM budget.
///
/// The player's own `FileStream` is the one that must never stall on a seek, so
/// it gets a generous window (budget / 4, clamped to 4-32 MiB). This is on top
/// of the head + tail prefetch streams (each `PREFETCH_STREAM_READAHEAD_BYTES`),
/// and together the three fit comfortably inside the budget: on Android
/// (64 MiB) they sum to 4 + 8 + 16 = 28 MiB, under half the budget; on desktop
/// (256 MiB) the player alone gets the 32 MiB ceiling.
fn player_stream_readahead_bytes(budget: usize) -> u64 {
    ((budget / 4) as u64).clamp(4 * 1024 * 1024, 32 * 1024 * 1024)
}

#[derive(Debug, thiserror::Error)]
pub enum TorrentError {
    #[error("invalid magnet uri: {0}")]
    InvalidMagnet(String),
    #[error("torrent session unavailable: {0}")]
    Session(String),
    #[error("unknown torrent id: {0}")]
    UnknownTorrent(String),
    #[error("torrent operation failed: {0}")]
    Operation(String),
}

impl TorrentError {
    fn message(&self) -> String {
        self.to_string()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TorrentFile {
    /// Index inside the torrent; this is what `only_files` expects.
    pub index: usize,
    /// Path relative to the torrent root.
    pub path: String,
    pub length: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AddTorrentResult {
    /// Plugin-level handle used by `get_torrent_status` / `cancel_torrent`.
    pub id: String,
    pub info_hash: String,
    pub name: String,
    /// Empty while the metadata is still resolving; `get_torrent_status` then
    /// carries the file list as soon as the info dictionary arrives.
    pub files: Vec<TorrentFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TorrentStatus {
    pub id: String,
    pub info_hash: String,
    pub name: String,
    /// `metadata` | `initializing` | `live` | `paused` | `error`.
    pub state: String,
    pub progress_bytes: u64,
    pub total_bytes: u64,
    /// 0.0 - 100.0. `0.0` while total size is unknown.
    pub progress_percent: f64,
    /// MiB/s reported by librqbit.
    pub download_speed_mbps: f64,
    pub peers_live: usize,
    pub finished: bool,
    pub playable: bool,
    pub error: Option<String>,
    pub files: Vec<TorrentFile>,
}

/// Result of `select_torrent_files`: the loopback URLs the player can mount.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SelectedTorrentFiles {
    /// `http://127.0.0.1:<port>/stream/<session>` for the selected video.
    pub video_url: String,
    /// Basename of the selected video (display name, never a full path).
    pub video_name: String,
    pub video_length: u64,
    /// Loopback URL for the selected subtitle file, when one was chosen.
    pub subtitle_url: Option<String>,
    pub subtitle_name: Option<String>,
    /// Matroska track list of the selected video. Always `None` from
    /// `select_torrent_files` (which returns immediately and leaves track
    /// selection to `mpv`'s native `alang` / `sid` handling); the on-demand
    /// `inspect_torrent_tracks` command fills it in.
    pub mkv_tracks: Option<Vec<MkvTrackInfo>>,
    /// Japanese audio track number chosen by the `--alang=ja,jpn` rule.
    /// Always `None` from `select_torrent_files` — `mpv` applies the rule itself.
    pub selected_audio_track: Option<u32>,
    /// Japanese subtitle track number chosen by the `--slang=ja,jpn` rule.
    /// Always `None` from `select_torrent_files` — `mpv` applies the rule itself.
    pub selected_subtitle_track: Option<u32>,
}

/// Metadata resolved with `list_only`: nothing was written to disk yet.
#[derive(Clone)]
struct PendingTorrent {
    info_hash: String,
    name: String,
    files: Vec<TorrentFile>,
    /// The `.torrent` bytes rebuilt from the resolved info dictionary.
    torrent_bytes: Bytes,
    /// Peers the `list_only` resolution already talked to (DHT + trackers).
    /// Handed to the real `add_torrent` as `initial_peers` so re-selection does
    /// not repeat the multi-second/minute peer discovery from scratch.
    seen_peers: Vec<std::net::SocketAddr>,
}

/// Resolution state of one magnet's info dictionary.
#[derive(Clone)]
enum Metadata {
    /// Peer discovery / info dictionary fetch is still running.
    Resolving,
    /// Info dictionary resolved; nothing is scheduled for download yet.
    Ready(PendingTorrent),
    /// Resolution gave up (timeout or engine error).
    Failed(String),
}

/// The single background prefetch task (head bootstrap or tail prefetch),
/// wrapped so only the *last* owner aborts it.
/// `tauri::async_runtime::JoinHandle` is neither `Clone` nor `Drop`-aware, so it
/// lives behind an `Arc` here and aborts in its `Drop` — which only runs once
/// the final `Arc` (and therefore the final guard) is gone.
struct PrefetchTask(tauri::async_runtime::JoinHandle<()>);

impl Drop for PrefetchTask {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// An owned handle to the background tail-prefetch task.
///
/// `tauri::async_runtime::JoinHandle` is not `Clone`, but [`Entry`] is, so the
/// join handle lives behind an `Arc` ([`PrefetchTask`]) and is aborted when the
/// *last* reference drops. That makes the prefetch self-cleaning:
/// re-selecting a file, switching torrents, `cancel_torrent` and app teardown
/// all drop the old `Entry` and the stale `FileStream` is aborted even without
/// an explicit [`TailPrefetchGuard::abort`] call. Cloning a guard (as reading
/// the entry does) never aborts the task — only dropping the last reference or
/// an explicit `abort()` does.
#[derive(Clone)]
struct TailPrefetchGuard(Arc<PrefetchTask>);

impl TailPrefetchGuard {
    /// Abort the background task now, regardless of how many guards remain.
    fn abort(&self) {
        self.0.0.abort();
    }
}

/// An owned handle to the background head-bootstrap task.
///
/// Same self-cleaning contract as [`TailPrefetchGuard`]: the join handle lives
/// behind an `Arc` ([`PrefetchTask`]) and is aborted when the last
/// reference drops, so re-selecting a file, switching torrents,
/// `cancel_torrent` and app teardown all stop the stale stream without an
/// explicit `abort()`. The struct is a distinct type (rather than a
/// `TailPrefetchGuard` alias) so the two guards cannot be mixed up when an
/// `Entry` holds both.
#[derive(Clone)]
struct HeadBootstrapGuard(Arc<PrefetchTask>);

impl HeadBootstrapGuard {
    /// Abort the background task now, regardless of how many guards remain.
    fn abort(&self) {
        self.0.0.abort();
    }
}

/// An owned handle to the background first-`Cluster` prefetch task.
///
/// Same self-cleaning contract as [`TailPrefetchGuard`] / [`HeadBootstrapGuard`]:
/// the join handle lives behind an `Arc` ([`PrefetchTask`]) and is aborted when
/// the last reference drops, so re-selecting a file, switching torrents,
/// `cancel_torrent` and app teardown all stop the stale stream without an
/// explicit `abort()`. The struct is a distinct type so the three guards cannot
/// be mixed up when an `Entry` holds several.
#[derive(Clone)]
struct FirstClusterPrefetchGuard(Arc<PrefetchTask>);

impl FirstClusterPrefetchGuard {
    /// Abort the background task now, regardless of how many guards remain.
    fn abort(&self) {
        self.0.0.abort();
    }
}

/// A cloneable handle onto the torrent registry that can install (and abort any
/// previous) first-`Cluster` prefetch guard.
///
/// The head bootstrap's task is `'static`, so it cannot borrow the whole
/// [`TorrentState`]; it holds one of these instead and installs the guard the
/// moment its void verdict lands, putting the first-`Cluster` prefetch on the
/// same abort paths as the head / tail streams.
#[derive(Clone)]
struct FirstClusterRegistry(Arc<StdMutex<HashMap<String, Entry>>>);

/// Background 1 s poll that flips a torrent's librqbit `disable_upload` to
/// `true` the moment every selected piece has landed (`stats.finished`).
///
/// The low-rate upload is only wanted WHILE we are still downloading — it earns
/// tit-for-tat priority from other leechers. Once the selected files are fully
/// in hand we are no longer a leech, so continuing to send (even at 32 KiB/s)
/// is pure upstream waste on a metered mobile link; this monitor shuts the
/// upload off for good on that torrent.
///
/// It polls `handle.stats()` rather than watching a completion Notify because
/// the torrent is added with `only_files: Some(vec![])` — the normal download
/// queue is empty, so librqbit's "finished" Notify never fires on its own; the
/// player-driven `FileStream` reads fill pieces opportunistically and `finished`
/// only turns true once all SELECTED pieces are present. A 1 s poll is plenty
/// (the upload being stopped a second late costs at most 32 KiB).
///
/// Aborted on drop like [`TailPrefetchGuard`] / [`HeadBootstrapGuard`] /
/// [`FirstClusterPrefetchGuard`]: `cancel_torrent`, re-selection, teardown all
/// drop the owning `Entry`, so the monitor never outlives its torrent.
#[derive(Clone)]
struct UploadStopGuard(Arc<PrefetchTask>);

impl UploadStopGuard {
    /// Abort the monitor now, regardless of how many guards remain.
    fn abort(&self) {
        self.0.0.abort();
    }
}

/// An owned handle to the 1 s peer-metrics trace-logger task.
///
/// Same self-cleaning contract as [`UploadStopGuard`]: the join handle lives
/// behind an `Arc` ([`PrefetchTask`]) and is aborted when the last reference
/// drops, so `cancel_torrent`, re-selection and app teardown stop the logger
/// instead of leaving it polling a deleted handle forever.
#[derive(Clone)]
struct PeerMetricsGuard(Arc<PrefetchTask>);

impl PeerMetricsGuard {
    /// Abort the logger now, regardless of how many guards remain.
    fn abort(&self) {
        self.0.0.abort();
    }
}

/// Flip a torrent's upload off permanently and log the reason.
///
/// Idempotent: `disable_upload` is a plain bool, so an already-disabled torrent
/// is a no-op write. Safe to call from the monitor AND from `cancel_torrent` —
/// whichever runs first wins, the other is free.
fn stop_torrent_upload(handle: &TorrentHandle, reason: &str) {
    handle.set_disable_upload(true);
    log::trace!(
        target: "EnteiTrace",
        "torrent_upload_stopped reason={reason}"
    );
}

/// Spawn the upload-stop monitor for a live torrent (see [`UploadStopGuard`]).
fn spawn_upload_stop_monitor(handle: TorrentHandle) -> UploadStopGuard {
    let task = tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            if handle.stats().finished {
                stop_torrent_upload(&handle, "all_pieces_complete");
                return;
            }
        }
    });
    UploadStopGuard(Arc::new(PrefetchTask(task)))
}

/// Emit the 1 s peer-metrics line to `EnteiTrace`.
///
/// This is the evidence line that turns the "why is throughput only 130 KB/s"
/// question from a guess into a fact: it prints the LIVE peer count, the raw
/// receive rate, and the session-wide peer total every second. `unchoked_us`
/// and `churn_killed` are emitted as `0` because librqbit does not expose
/// per-peer choke state or a churn counter through its public `stats()` API —
/// the `0` is the documented "not available", not a measurement.
fn log_peer_metrics_line(handle: &TorrentHandle) {
    let stats = handle.stats();
    let Some(live) = stats.live else {
        // Not live (still initializing, paused, or error): nothing to measure.
        return;
    };
    let peer_stats = live.snapshot.peer_stats;
    // `LiveStats.download_speed` is already in MiB/s; convert back to raw
    // bytes/s for the trace line (0 when the estimator has no samples yet).
    let down_bytes_per_s = (live.download_speed.mbps * 1024.0 * 1024.0).round() as u64;
    log::trace!(
        target: "EnteiTrace",
        "torrent_peer_metrics live={} unchoked_us={} down_bytes_per_s={} churn_killed={} peers_total={}",
        peer_stats.live,
        0u32,
        down_bytes_per_s,
        0u32,
        peer_stats.seen,
    );
}

/// Spawn the 1 s peer-metrics trace logger (design §2).
fn spawn_peer_metrics_logger(handle: TorrentHandle) -> PeerMetricsGuard {
    let task = tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            log_peer_metrics_line(&handle);
        }
    });
    PeerMetricsGuard(Arc::new(PrefetchTask(task)))
}

impl FirstClusterRegistry {
    /// Install (replacing and aborting any previous) the first-`Cluster`
    /// prefetch of the entry `id`. A `None` aborts any running one.
    fn install(&self, id: &str, prefetch: Option<FirstClusterPrefetchGuard>) {
        let Ok(mut entries) = self.0.lock() else {
            // Poisoned registry: drop the fresh guard so its task is aborted
            // instead of leaking.
            drop(prefetch);
            return;
        };
        let Some(Entry::Active { first_cluster_prefetch, .. }) = entries.get_mut(id) else {
            // The entry is gone or no longer active (re-selection, cancel,
            // teardown raced this verdict): drop the fresh guard so its task is
            // aborted instead of leaking a stale stream.
            drop(prefetch);
            return;
        };
        abort_first_cluster_prefetch(first_cluster_prefetch);
        *first_cluster_prefetch = prefetch;
    }
}

/// What the plugin knows about one `add_torrent` call.
#[derive(Clone)]
enum Entry {
    /// Metadata only: the torrent was never added to the session.
    Metadata {
        info_hash: String,
        state: watch::Receiver<Metadata>,
    },
    /// Added to the session and restricted to the files the user selected.
    Active {
        torrent_id: usize,
        handle: TorrentHandle,
        /// The FAST↔STRICT gate for this torrent's responsive streaming. Shared
        /// with the relay session(s) and the `on_corruption` callback, so one
        /// shield instance drives the whole torrent.
        shield: Arc<AdaptiveShield>,
        /// Background tail-prefetch stream spawned for the selected video.
        /// Aborted (via [`TailPrefetchGuard`]'s drop) on re-selection,
        /// `cancel_torrent` and session teardown so no stale `FileStream`
        /// outlives its session.
        tail_prefetch: Option<TailPrefetchGuard>,
        /// Background head-bootstrap stream (byte 0 .. [`HEAD_WINDOW_BYTES`])
        /// kept alive for the whole playback so the Matroska header and Cluster
        /// 0 are always being requested, even before `mpv` issues its first
        /// Range GET. Aborted through [`HeadBootstrapGuard`]'s drop like the
        /// tail stream.
        head_bootstrap: Option<HeadBootstrapGuard>,
        /// Background first-`Cluster` prefetch spawned once the void verdict
        /// lands (from the head bootstrap OR the relay's inline probe). Aborted
        /// through [`FirstClusterPrefetchGuard`]'s drop like the tail stream.
        first_cluster_prefetch: Option<FirstClusterPrefetchGuard>,
        /// Background 1 s poll that flips librqbit's `disable_upload` to `true`
        /// once every selected piece has landed. Aborted (via
        /// [`UploadStopGuard`]'s drop) on re-selection, `cancel_torrent` and
        /// teardown — but the flip it already made is NOT undone by an abort:
        /// once a torrent stops uploading it stays stopped for the process.
        upload_stop: Option<UploadStopGuard>,
        /// Selecting-one-file warmup pull (design §3.6) started while the user
        /// had this file checked in the modal. Aborted (via
        /// [`WarmupGuard`]'s drop) when a different file is checked, playback
        /// begins, `cancel_torrent_warmup` fires, or the torrent is torn down,
        /// so at most one warmed file is ever kept. The warmed pieces live in
        /// the shared `RamPieceStore`, which playback reuses for a
        /// no-network-wait first GET.
        warmup: Option<WarmupGuard>,
        /// Background 1 s peer-metrics trace logger. Aborted (via
        /// [`PeerMetricsGuard`]'s drop) on re-selection, `cancel_torrent` and
        /// teardown like the other guards.
        peer_metrics: Option<PeerMetricsGuard>,
    },
    /// A warmup was requested before the torrent was ever added to the session
    /// (`list_only` state): the pull first promotes the torrent to a live
    /// handle (session-add ONLY, `only_files` empty so nothing is queued), then
    /// warms from that handle. No relay URL is registered, so this state keeps
    /// downloading at 0 bytes while still priming the shared RAM store for the
    /// later `select_torrent_files`. Only the live handle / shield / infohash
    /// are carried (the video length is re-read per call in
    /// `warmup_torrent_file`, so switching which file is checked needs no state).
    WarmupPending {
        torrent_id: usize,
        handle: TorrentHandle,
        shield: Arc<AdaptiveShield>,
        info_hash: String,
        warmup: Option<WarmupGuard>,
    },
}

pub struct TorrentState {
    download_dir: PathBuf,
    /// Root of the selecting-one-file Warmup Cache (`<app_cache>/warmup`,
    /// design §3.6). Outside `download_dir` on purpose: `purge_download_dir`
    /// clears the torrent folder, and the warm cache lives a directory above
    /// it so a startup / teardown sweep ([`warmup::purge_root`]) can drop every
    /// warmed file without touching anything else.
    warmup_root: PathBuf,
    session: Mutex<Option<Arc<Session>>>,
    /// The torrent registry, behind an `Arc` so background tasks that are
    /// `'static` (the head bootstrap) can hold a clone and install a spawned
    /// first-`Cluster` prefetch guard onto the right `Entry` the moment its void
    /// verdict lands, instead of handing the guard back to the caller.
    entries: Arc<StdMutex<HashMap<String, Entry>>>,
    /// Monotonic plugin-level id source.
    next_id: AtomicU64,
    /// Process-wide RAM budget owner. Every store the session opens registers
    /// itself here (through the factory), and the background sweeper reclaims
    /// bytes from evicted / stranded pieces across all torrents.
    ram_registry: Arc<RamPieceRegistry>,
    /// Cancels the background sweeper task on teardown.
    sweeper_cancel: CancellationToken,
    /// Guarantees the background sweeper is spawned at most once per process.
    /// `session()` spawns the sweeper only after `Session::new_with_opts`
    /// succeeds, and it is retried after a failure, so a second `session()`
    /// call would otherwise spawn a duplicate sweeper; the `compare_exchange`
    /// in `start_sweeper` makes every call after the first a no-op.
    sweeper_started: AtomicBool,
}

impl TorrentState {
    fn new(download_dir: PathBuf) -> Self {
        let warmup_root = download_dir
            .parent()
            .unwrap_or(&download_dir)
            .join("warmup");
        Self {
            download_dir,
            warmup_root,
            session: Mutex::new(None),
            entries: Arc::new(StdMutex::new(HashMap::new())),
            next_id: AtomicU64::new(0),
            ram_registry: RamPieceRegistry::new(),
            sweeper_cancel: CancellationToken::new(),
            sweeper_started: AtomicBool::new(false),
        }
    }

    fn next_id(&self) -> String {
        format!("torrent-{}", self.next_id.fetch_add(1, Ordering::Relaxed))
    }

    /// The selecting-one-file Warmup Cache root (`<app_cache>/warmup`).
    pub(crate) fn warmup_root(&self) -> &PathBuf {
        &self.warmup_root
    }

    /// Current session handle, if the session was already started.
    async fn session_opt(&self) -> Option<Arc<Session>> {
        self.session.lock().await.clone()
    }

    /// Lazily start the shared librqbit session.
    async fn session(&self) -> Result<Arc<Session>, TorrentError> {
        let mut guard = self.session.lock().await;
        if let Some(session) = guard.as_ref() {
            return Ok(session.clone());
        }
        // `Session::new` uses `SessionOptions::default()`, whose DHT persistence
        // resolves `dht.json` through the OS home directory. Android has no
        // `%APPDATA%`/XDG home, so `ProjectDirs` returns `None` and session
        // creation dies with "cannot determine project directory". Point the
        // DHT state file at the app cache dir (the download dir's parent) so it
        // is writable everywhere. It lives outside `download_dir` on purpose:
        // `purge_download_dir` clears that folder on startup and exit.
        let mut opts = librqbit::SessionOptions::default();
        if let Some(dht) = opts.dht.as_mut() {
            let dht_dir = self
                .download_dir
                .parent()
                .unwrap_or(&self.download_dir)
                .to_path_buf();
            let _ = std::fs::create_dir_all(&dht_dir);
            dht.persistence = Some(librqbit::dht::DhtPersistenceConfig {
                config_filename: Some(dht_dir.join("dht.json")),
                dump_interval: None,
            });
        }
        // Enable inbound peer listeners on **both** TCP and uTP. The librqbit
        // default is `TcpOnly`, but on Android Wi-Fi many seeders only speak
        // uTP, so enabling it roughly multiplies the connectable-peer pool
        // (2-3x). uTP binds its own UDP socket for the peer protocol (separate
        // from the DHT's socket). UPnP port forwarding is left off: on mobile
        // there is no controllable router, so it would only add latency and
        // multicast noise with zero benefit.
        opts.listen = Some(librqbit::ListenerOptions {
            mode: librqbit::ListenerMode::TcpAndUtp,
            ..Default::default()
        });
        // Tighter per-peer connection knobs. The default request window is 128
        // outstanding chunks (128 * 16 KiB = 2 MiB); a piece needed at a
        // stream's read position after a seek is only requested once that
        // window drains, so seeks stall for seconds. Capping it at 64 chunks
        // (64 * 16 KiB = 1 MiB in flight) keeps a newly needed piece firing
        // fast while lifting the per-peer throughput ceiling four-fold over the
        // old 16-chunk cap (256 KiB / RTT -> 1 MiB / RTT): on a high-RTT path
        // the old cap alone pinned a peer to ~130 KB/s. The shorter connect /
        // read timeouts drop dead peers faster instead of holding their slot.
        opts.connect = Some(librqbit::ConnectionOptions {
            peer_opts: Some(librqbit::PeerConnectionOptions {
                max_request_window: Some(UPLOAD_REQUEST_WINDOW_CHUNKS),
                connect_timeout: Some(Duration::from_secs(5)),
                read_write_timeout: Some(Duration::from_secs(15)),
                ..Default::default()
            }),
            ..Default::default()
        });
        // Upload ENABLED at a deliberately tiny rate (design: "超低速度で返す").
        // A client that never uploads is ranked as a dead leech by the swarm's
        // tit-for-tat and gets fed at the lowest priority — one cause of the
        // ~130 KB/s ceiling. Letting a trickle out (32 KiB/s) earns back real
        // download priority while still capping our upstream spend on mobile.
        // The limiter lives in `session.ratelimits` (governor-based, per-chunk
        // `prepare_for_upload` in the live state's upload scheduler); it can be
        // re-tightened / released at runtime through `set_upload_bps`. Full
        // upload SHUTOFF on playback end / completion is a separate, coarser
        // gate (`disable_upload`, flipped by the upload-stop monitor) because
        // the governor quota is `NonZeroU32` and cannot express "zero".
        opts.disable_upload = false;
        opts.ratelimits = LimitsConfig {
            upload_bps: NonZeroU32::new(UPLOAD_RATE_LIMIT_BYTES_PER_SEC),
            download_bps: None,
        };
        // DHT ルーティング表 `dht.json` のみキャッシュ保存（設計 §3.1）:
        // Torrent データのディスク書き込みは 0 バイト。`dht.json` はピア発見を
        // 高速化するための極小ルーティングキャッシュで、Torrent ペイロードは一切
        // 書かない。RAM-only の原則はピースデータに対するもの。
        // Depends on `plugins/tauri-plugin-modules/Cargo.toml` enabling
        // librqbit's `disable-upload` feature (guarded in Cargo.toml; compile
        // error if the feature is dropped).
        opts.persistence = None;
        opts.default_storage_factory = Some(self.ram_registry.factory().boxed());
        let session = Session::new_with_opts(self.download_dir.clone(), opts)
            .await
            .map_err(|err| TorrentError::Session(format!("{err:#}")))?;
        log::trace!(
            target: "EnteiTrace",
            "torrent_session_policy upload_enabled=true upload_limit_bps={} request_window={}",
            UPLOAD_RATE_LIMIT_BYTES_PER_SEC,
            UPLOAD_REQUEST_WINDOW_CHUNKS
        );
        *guard = Some(session.clone());
        // Spawn the sweeper only AFTER the session exists, so a failed
        // `Session::new_with_opts` (retried later) cannot leave a sweeper running
        // against a registry with no session. `compare_exchange` inside still
        // guarantees at most one sweeper across every retry.
        self.start_sweeper();
        Ok(session)
    }

    /// Promote a `Metadata`-only entry to [`Entry::WarmupPending`] after a
    /// warmup call added the torrent to the session. The new entry REPLACES the
    /// metadata one and carries the pull's guard, so a later
    /// [`Self::select_torrent_files`] reuses the same handle (warmed RAM) via
    /// [`SelectionSource::WarmupPending`]. `video_index` is the file being warmed;
    /// its [`SelectedFileRange`] is handed to the RAM registry so the warmed
    /// head/tail pieces stay pinned and cannot be evicted by the LRU before
    /// playback begins.
    fn promote_warmup_pending(
        &self,
        id: &str,
        new_torrent_id: usize,
        handle: TorrentHandle,
        shield: Arc<AdaptiveShield>,
        pending: &PendingTorrent,
        video_index: usize,
    ) -> Result<(), TorrentError> {
        {
            let mut entries = self.entries_lock()?;
            // Abort the prefetch of any sibling entry of the same torrent so
            // only one live handle survives the promotion.
            entries.retain(|_, entry| {
                let same_torrent = match entry {
                    Entry::Active { torrent_id, .. } | Entry::WarmupPending { torrent_id, .. } => {
                        *torrent_id == new_torrent_id
                    }
                    Entry::Metadata { .. } => false,
                };
                if same_torrent {
                    TorrentState::abort_entry_tail_prefetch(entry);
                    false
                } else {
                    true
                }
            });
            entries.insert(
                id.to_string(),
                Entry::WarmupPending {
                    torrent_id: new_torrent_id,
                    handle: handle.clone(),
                    shield,
                    info_hash: pending.info_hash.clone(),
                    warmup: None,
                },
            );
        }
        // Hand the RAM registry the live handle plus the warmed file's range so
        // the sweeper protects exactly the pieces the warmup pull lands (head +
        // tail) and they survive LRU eviction until playback starts. The store
        // itself was already registered by the factory's `create()`.
        let selected = handle.with_metadata(|m| {
            m.file_infos.get(video_index).map(|fi| SelectedFileRange {
                file_id: video_index,
                offset_in_torrent: fi.offset_in_torrent,
                len: fi.len,
                void_end: None,
            })
        })
        .ok()
        .flatten();
        self.ram_registry.attach_handle_and_selected(new_torrent_id, &handle, selected);
        Ok(())
    }

    /// Start the background sweeper task once. Called from `session()` after the
    /// session is created, under the session mutex, so at most one task is ever
    /// spawned (a retried `session()` re-enters here and the `compare_exchange`
    /// makes the second call a no-op); teardown cancels it through
    /// [`Self::sweeper_cancel`].
    fn start_sweeper(&self) {
        if self.sweeper_cancel.is_cancelled() {
            return;
        }
        // Guard against double-spawn across session() retries: only the first
        // caller flips `sweeper_started` and spawns; later calls return early.
        if self
            .sweeper_started
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let registry = self.ram_registry.clone();
        let cancel = self.sweeper_cancel.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    _ = tokio::time::sleep(SWEEP_INTERVAL) => registry.run_sweep(),
                    _ = registry.sweep_requested() => {
                        // Debounce: a burst of completed pieces fires the notify
                        // many times; coalesce them into a single pass so we do
                        // not spin the LRU scan hot under load.
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        registry.run_sweep();
                    }
                }
            }
        });
    }

    fn entries_lock(
        &self,
    ) -> Result<std::sync::MutexGuard<'_, HashMap<String, Entry>>, TorrentError> {
        self.entries
            .lock()
            .map_err(|_| TorrentError::Operation("torrent registry poisoned".into()))
    }

    /// A cloneable handle onto the torrent registry, so a `'static` background
    /// task (the head bootstrap) can install a first-`Cluster` prefetch guard
    /// onto the right `Entry` without borrowing the whole [`TorrentState`].
    fn first_cluster_registry(&self) -> FirstClusterRegistry {
        FirstClusterRegistry(Arc::clone(&self.entries))
    }

    /// Snapshot of one entry (both variants are cheap to clone).
    fn entry(&self, id: &str) -> Result<Entry, TorrentError> {
        self.entries_lock()?
            .get(id)
            .cloned()
            .ok_or_else(|| TorrentError::UnknownTorrent(id.to_string()))
    }

    /// Remove one entry, returning what it was.
    fn take_entry(&self, id: &str) -> Result<Entry, TorrentError> {
        self.entries_lock()?
            .remove(id)
            .ok_or_else(|| TorrentError::UnknownTorrent(id.to_string()))
    }

    /// Register a metadata entry before its fetch task starts.
    fn insert_metadata(
        &self,
        id: String,
        info_hash: String,
        state: watch::Receiver<Metadata>,
    ) -> Result<(), TorrentError> {
        self.entries_lock()?
            .insert(id, Entry::Metadata { info_hash, state });
        Ok(())
    }

    /// Promote a metadata-only entry to a live one after the download started.
    ///
    /// Aborts any tail prefetch a previous selection of the same torrent left
    /// running before installing the fresh handle. A `WarmupPending` entry's
    /// selecting-one-file pull is NOT aborted: it is carried over into the new
    /// `Active` entry so the warmed head/tail windows keep landing while the
    /// user plays instead of being thrown away and re-fetched from zero.
    fn set_active(
        &self,
        id: &str,
        torrent_id: usize,
        handle: TorrentHandle,
        shield: Arc<AdaptiveShield>,
    ) -> Result<(), TorrentError> {
        let mut entries = self.entries_lock()?;
        entries.retain(|other_id, entry| {
            if other_id == id {
                return true;
            }
            if let Entry::Active { torrent_id: other, tail_prefetch, head_bootstrap, first_cluster_prefetch, warmup, upload_stop, peer_metrics, .. } = entry {
                if *other == torrent_id {
                    abort_tail_prefetch(tail_prefetch);
                    abort_head_bootstrap(head_bootstrap);
                    abort_first_cluster_prefetch(first_cluster_prefetch);
                    abort_warmup(warmup);
                    abort_upload_stop(upload_stop);
                    abort_peer_metrics(peer_metrics);
                    return false;
                }
            }
            true
        });
        // The warmup pull to carry over into the fresh `Active` entry, if any.
        // Only a `WarmupPending` -> `Active` promotion keeps it alive; a live
        // `Active` re-selection aborts its own pull below, because the user is
        // starting a NEW selection and the old warmed file is stale.
        let mut adopted_warmup: Option<WarmupGuard> = None;
        if let Some(entry) = entries.get_mut(id) {
            match entry {
                Entry::Active { tail_prefetch, head_bootstrap, first_cluster_prefetch, warmup, upload_stop, peer_metrics, .. } => {
                    abort_tail_prefetch(tail_prefetch);
                    abort_head_bootstrap(head_bootstrap);
                    abort_first_cluster_prefetch(first_cluster_prefetch);
                    abort_warmup(warmup);
                    abort_upload_stop(upload_stop);
                    abort_peer_metrics(peer_metrics);
                }
                Entry::WarmupPending { warmup, .. } => {
                    // Keep the pull running: `take` it out of the doomed
                    // `WarmupPending` entry and move it into the new `Active`
                    // one below, so the guard is not dropped (which would
                    // cancel the pull and delete the warmed cache dir) and the
                    // already-landed progress is not thrown away. `cancel_
                    // torrent_warmup` / teardown still reach it through
                    // `Entry::Active`'s `abort_warmup` path.
                    adopted_warmup = warmup.take();
                }
                Entry::Metadata { .. } => {}
            }
        }
        if let Some(guard) = adopted_warmup.as_ref() {
            log::trace!(
                target: "EnteiTrace",
                "torrent_warmup_adopted_into_active cancelled={} guard_alive=true",
                guard.is_cancelled()
            );
        }
        entries.insert(
            id.to_string(),
            Entry::Active {
                torrent_id,
                handle,
                shield,
                tail_prefetch: None,
                head_bootstrap: None,
                first_cluster_prefetch: None,
                upload_stop: None,
                warmup: adopted_warmup,
                peer_metrics: None,
            },
        );
        Ok(())
    }

    /// Install (replacing and aborting any previous) the head-bootstrap task
    /// for an already-active torrent.
    fn set_head_bootstrap(
        &self,
        id: &str,
        bootstrap: Option<HeadBootstrapGuard>,
    ) -> Result<(), TorrentError> {
        let mut entries = self.entries_lock()?;
        let Some(Entry::Active { head_bootstrap, .. }) = entries.get_mut(id) else {
            // The entry can only be Metadata here; drop the fresh guard so it
            // aborts the just-spawned task instead of leaking it.
            drop(bootstrap);
            return Ok(());
        };
        abort_head_bootstrap(head_bootstrap);
        *head_bootstrap = bootstrap;
        Ok(())
    }

    /// Install (replacing and aborting any previous) the tail prefetch task for
    /// an already-active torrent.
    fn set_tail_prefetch(
        &self,
        id: &str,
        prefetch: Option<TailPrefetchGuard>,
    ) -> Result<(), TorrentError> {
        let mut entries = self.entries_lock()?;
        let Some(Entry::Active { tail_prefetch, .. }) = entries.get_mut(id) else {
            // The entry can only be Metadata here; drop the fresh prefetch so
            // its guard aborts the just-spawned task instead of leaking it.
            drop(prefetch);
            return Ok(());
        };
        abort_tail_prefetch(tail_prefetch);
        *tail_prefetch = prefetch;
        Ok(())
    }

    /// Install (replacing and aborting any previous) the selecting-one-file
    /// warmup pull of an entry.
    ///
    /// Replacing a guard for a *different* `video_index` aborts the old pull
    /// and deletes the old warmed-file directory in the same call, keeping at
    /// most one warmed file on disk (design §3.6).
    fn set_warmup(&self, id: &str, warmup: Option<WarmupGuard>) -> Result<(), TorrentError> {
        let mut entries = self.entries_lock()?;
        let Some(entry) = entries.get_mut(id) else {
            drop(warmup);
            return Ok(());
        };
        match entry {
            Entry::Active { warmup: slot, .. } | Entry::WarmupPending { warmup: slot, .. } => {
                abort_warmup(slot);
                *slot = warmup;
                Ok(())
            }
            // Metadata: the torrent was never added, so there is nothing to
            // hang a warmup on; abort the fresh pull and report the caller
            // should promote first.
            Entry::Metadata { .. } => {
                drop(warmup);
                Err(TorrentError::Operation(
                    "cannot warm up before the torrent is added".into(),
                ))
            }
        }
    }

    /// Abort every background prefetch (tail + head + first-cluster) of an entry
    /// that is being torn down.
    ///
    /// Dropping the `Entry` alone already aborts them all through their guards, so
    /// this is only an explicit belt-and-braces call on the paths that replace
    /// or discard an active entry.
    fn abort_entry_tail_prefetch(entry: &mut Entry) {
        match entry {
            Entry::Active {
                tail_prefetch,
                head_bootstrap,
                first_cluster_prefetch,
                warmup,
                upload_stop,
                peer_metrics,
                ..
            } => {
                abort_tail_prefetch(tail_prefetch);
                abort_head_bootstrap(head_bootstrap);
                abort_first_cluster_prefetch(first_cluster_prefetch);
                abort_warmup(warmup);
                abort_upload_stop(upload_stop);
                abort_peer_metrics(peer_metrics);
            }
            Entry::WarmupPending { warmup, .. } => abort_warmup(warmup),
            Entry::Metadata { .. } => {}
        }
    }

    /// Install (replacing and aborting any previous) the upload-stop monitor of
    /// an already-active torrent.
    fn set_upload_stop(&self, id: &str, monitor: Option<UploadStopGuard>) -> Result<(), TorrentError> {
        let mut entries = self.entries_lock()?;
        let Some(Entry::Active { upload_stop, .. }) = entries.get_mut(id) else {
            // The entry can only be Metadata here; drop the fresh monitor so
            // its task is aborted instead of leaking it.
            drop(monitor);
            return Ok(());
        };
        abort_upload_stop(upload_stop);
        *upload_stop = monitor;
        Ok(())
    }

    /// Install (replacing and aborting any previous) the peer-metrics trace
    /// logger of an already-active torrent.
    fn set_peer_metrics(
        &self,
        id: &str,
        logger: Option<PeerMetricsGuard>,
    ) -> Result<(), TorrentError> {
        let mut entries = self.entries_lock()?;
        let Some(Entry::Active { peer_metrics, .. }) = entries.get_mut(id) else {
            // The entry can only be Metadata here; drop the fresh logger so it
            // aborts the just-spawned task instead of leaking it.
            drop(logger);
            return Ok(());
        };
        abort_peer_metrics(peer_metrics);
        *peer_metrics = logger;
        Ok(())
    }
}

/// Infohash carried by the magnet URI itself.
fn magnet_info_hash(uri: &str) -> String {
    uri.split(['?', '&'])
        .find_map(|part| part.strip_prefix("xt=urn:btih:"))
        .unwrap_or_default()
        .to_ascii_lowercase()
}

fn validate_magnet(uri: &str) -> Result<&str, TorrentError> {
    let trimmed = uri.trim();
    if trimmed.is_empty() {
        return Err(TorrentError::InvalidMagnet("empty uri".into()));
    }
    if !trimmed.starts_with("magnet:?") {
        return Err(TorrentError::InvalidMagnet(trimmed.to_string()));
    }
    if !trimmed.contains("xt=urn:btih:") {
        return Err(TorrentError::InvalidMagnet(
            "missing xt=urn:btih infohash".into(),
        ));
    }
    Ok(trimmed)
}

fn collect_files(handle: &TorrentHandle) -> Vec<TorrentFile> {
    let loaded = handle.metadata.load();
    let Some(metadata) = loaded.as_ref() else {
        return Vec::new();
    };
    metadata
        .file_infos
        .iter()
        .enumerate()
        .map(|(index, file)| TorrentFile {
            index,
            path: file.relative_filename.to_string_lossy().into_owned(),
            length: file.len,
        })
        .collect()
}

/// Flatten a resolved info dictionary into the file list the UI shows.
fn files_from_info(info: &ValidatedTorrentMetaV1Info<ByteBufOwned>) -> Vec<TorrentFile> {
    let mut files = Vec::new();
    for (index, detail) in info.iter_file_details().enumerate() {
        let path = detail.filename.to_vec().join("/");
        files.push(TorrentFile {
            index,
            path,
            length: detail.len,
        });
    }
    files
}

/// Display name of a resolved torrent (never a full path).
fn name_from_info(info: &ValidatedTorrentMetaV1Info<ByteBufOwned>) -> String {
    info.name().map(|name| name.into_owned()).unwrap_or_default()
}

/// Look up one file by its metadata index.
fn find_file(files: &[TorrentFile], index: usize) -> Result<TorrentFile, TorrentError> {
    files
        .iter()
        .find(|file| file.index == index)
        .cloned()
        .ok_or_else(|| TorrentError::Operation("unknown file index".into()))
}

/// Status of a torrent that has not started downloading.
fn metadata_status(id: &str, magnet_info_hash: &str, metadata: &Metadata) -> TorrentStatus {
    let (info_hash, state, name, files, error) = match metadata {
        Metadata::Resolving => (
            magnet_info_hash.to_string(),
            "metadata",
            String::new(),
            Vec::new(),
            None,
        ),
        Metadata::Ready(pending) => (
            pending.info_hash.clone(),
            "metadata",
            pending.name.clone(),
            pending.files.clone(),
            None,
        ),
        Metadata::Failed(message) => (
            magnet_info_hash.to_string(),
            "error",
            String::new(),
            Vec::new(),
            Some(message.clone()),
        ),
    };

    TorrentStatus {
        id: id.to_string(),
        info_hash,
        name,
        state: state.to_string(),
        progress_bytes: 0,
        total_bytes: 0,
        progress_percent: 0.0,
        download_speed_mbps: 0.0,
        peers_live: 0,
        finished: false,
        playable: false,
        error,
        files,
    }
}

/// Last path segment of a torrent file path (display name only).
fn file_basename(path: &str) -> String {
    path.rsplit(['/', '\\']).next().unwrap_or(path).to_string()
}

/// Content type for the relay response, derived from the file extension.
fn mime_for_path(path: &str) -> &'static str {
    let extension = match path.rsplit_once('.') {
        Some((_, extension)) => extension.to_ascii_lowercase(),
        None => return "application/octet-stream",
    };
    match extension.as_str() {
        "mkv" => "video/x-matroska",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "ts" | "m2ts" => "video/mp2t",
        "mov" => "video/quicktime",
        "avi" => "video/x-msvideo",
        "ogv" => "video/ogg",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "flac" => "audio/flac",
        "ogg" | "opus" => "audio/ogg",
        "wav" => "audio/wav",
        "vtt" => "text/vtt; charset=utf-8",
        "srt" | "ass" | "ssa" | "sub" | "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Time left before `deadline` (zero once it has passed).
fn remaining(deadline: tokio::time::Instant) -> Duration {
    deadline.saturating_duration_since(tokio::time::Instant::now())
}

/// Read a stream forward from its current position until `target` bytes have
/// been pulled, EOF, an error, or `budget` elapses — whichever comes first.
/// Returns the number of bytes actually read. Only the individual
/// `stream.read()` await is bounded by the remaining budget, so the total wall
/// clock never exceeds `budget` (plus one in-flight read).
async fn read_forward<S>(stream: &mut S, target: u64, budget: Duration) -> u64
where
    S: tokio::io::AsyncRead + Unpin,
{
    use tokio::io::AsyncReadExt;
    let mut pulled = 0u64;
    let mut chunk = vec![0u8; TAIL_PREFETCH_CHUNK];
    let deadline = tokio::time::Instant::now() + budget;
    while pulled < target {
        let left = remaining(deadline);
        if left.is_zero() {
            break;
        }
        let read = match tokio::time::timeout(left, stream.read(&mut chunk)).await {
            Ok(Ok(read)) => read,
            _ => break,
        };
        if read == 0 {
            break;
        }
        pulled += read as u64;
    }
    pulled
}

/// Offset a tail-prefetch stream should start at, or `None` when the file is
/// small enough that the head stream already covers the tail.
fn tail_prefetch_offset(file_len: u64) -> Option<u64> {
    if file_len <= TAIL_PREFETCH_MIN_FILE_LEN {
        return None;
    }
    Some(file_len.saturating_sub(TAIL_DEMAND_READAHEAD_BYTES))
}

/// Abort a still-running tail prefetch, if any.
///
/// Prefer dropping the `Entry` (which aborts through the guard), but keep this
/// for explicit teardown where the entry is about to be replaced.
fn abort_tail_prefetch(handle: &mut Option<TailPrefetchGuard>) {
    if let Some(guard) = handle.take() {
        guard.abort();
    }
}

/// Abort a still-running head bootstrap, if any.
fn abort_head_bootstrap(handle: &mut Option<HeadBootstrapGuard>) {
    if let Some(guard) = handle.take() {
        guard.abort();
    }
}

/// Abort a still-running first-`Cluster` prefetch, if any.
fn abort_first_cluster_prefetch(handle: &mut Option<FirstClusterPrefetchGuard>) {
    if let Some(guard) = handle.take() {
        guard.abort();
    }
}

/// Abort a still-running upload-stop monitor, if any.
fn abort_upload_stop(handle: &mut Option<UploadStopGuard>) {
    if let Some(guard) = handle.take() {
        guard.abort();
    }
}

/// Abort a still-running warmup pull and delete its warmed-file cache (if any).
fn abort_warmup(handle: &mut Option<WarmupGuard>) {
    if let Some(guard) = handle.take() {
        guard.abort();
    }
}

/// Abort the peer-metrics trace logger, if any.
fn abort_peer_metrics(handle: &mut Option<PeerMetricsGuard>) {
    if let Some(guard) = handle.take() {
        guard.abort();
    }
}

/// Park a background `FileStream` at the file's tail so the container's
/// end-of-file metadata is fetched alongside the head.
///
/// The stream seeks to [`tail_prefetch_offset`] and reads forward until it has
/// pulled [`TAIL_PREFETCH_BYTES`] or hit EOF, then drops itself — it never holds
/// the stream (and its peer slot) for longer than the one read pass.
fn spawn_tail_prefetch(
    handle: TorrentHandle,
    video_index: usize,
    torrent_id: String,
    file_len: u64,
) -> Option<TailPrefetchGuard> {
    let tail_offset = tail_prefetch_offset(file_len)?;
    let task = tauri::async_runtime::spawn(async move {
        // Bound only the *setup* (`stream()` initialization await, which may
        // never return on a no-peer torrent) with a timeout, so the task can
        // never park forever waiting for a stream that will not open. The read
        // pass is bounded separately by `read_forward`'s own budget.
        let opened = tokio::time::timeout(TAIL_PREFETCH_TIMEOUT, async {
            handle
                .clone()
                .stream_with_options(
                    video_index,
                    // Deliberately NOT responsive: the tail prefetch must pull
                    // the very last piece all the way through SHA-1 (the Cues /
                    // SeekHead the player seeks to). Serving it early from
                    // unverified bytes would defeat the point of the prefetch.
                    // `Demand` outranks the player's live `Stream`-tier playback
                    // stream only long enough to pull the Cues / SeekHead; the
                    // window itself is clamped to `TAIL_DEMAND_READAHEAD_BYTES`
                    // (2 MiB) so it never queues bandwidth the player needs.
                    librqbit::StreamOptions::with_kind(
                        TAIL_DEMAND_READAHEAD_BYTES,
                        librqbit::StreamKind::Demand,
                    ),
                )
                .await
                .ok()
                .filter(|stream| stream.len() > 0)
        })
        .await
        .ok()
        .flatten();
        let Some(mut stream) = opened else {
            log::info!(
                target: "EnteiTrace",
                "torrent_tail_prefetch file_len={} tail_offset={} done=false",
                file_len,
                tail_offset
            );
            return;
        };
        use tokio::io::AsyncSeekExt;
        let ok = if stream.seek(std::io::SeekFrom::Start(tail_offset)).await.is_err() {
            false
        } else {
            // The tail stream only exists to land the Cues / SeekHead (the last
            // `PROBE_DEMAND_MAX_BYTES` of the file). Clamp the pass to that
            // window instead of the full `TAIL_PREFETCH_BYTES` cap: pulling
            // further back would queue readahead nobody consumes and steal
            // bandwidth from the player's live `Stream`-tier playback.
            let target = TAIL_DEMAND_READAHEAD_BYTES
                .min(stream.len().saturating_sub(tail_offset));
            debug_assert_eq!(tail_offset + target, stream.len());
            // Read forward with the same per-read deadline `read_forward` uses,
            // but poll the streamer's shared stall-risk mirror (design §3.3)
            // between reads: while the risk is raised the whole swarm's
            // bandwidth belongs to the player's live stream, so this task
            // demotes itself to `Prefetch` (dropping to the lowest tier and
            // losing its pin) and stops requesting. The mirror is refreshed by
            // the monitor's own 1 s tick, so polling it once per read keeps the
            // reaction time well inside the read budget.
            let mut pulled = 0u64;
            {
                let deadline = tokio::time::Instant::now() + TAIL_PREFETCH_TIMEOUT;
                let mut chunk = vec![0u8; TAIL_PREFETCH_CHUNK];
                let streamer = || {
                    relay::existing()
                        .and_then(|r| r.streamer_for(&torrent_id, video_index))
                };
                loop {
                    let left = remaining(deadline);
                    if left.is_zero() || pulled >= target {
                        break;
                    }
                    // Playback-start-critical gate: the stall risk only pauses
                    // the Cues pull once mpv has drawn its first frame
                    // (`first_frame_drawn`). The playhead mirror is the relay's
                    // served-byte cursor, not mpv's playback position — it
                    // flips `> 0` on a 15 KiB header read, so it must not gate
                    // here (it starved the first cluster on a slow swarm).
                    let paused = streamer().is_some_and(|s| {
                        s.prefetch_paused() && s.first_frame_drawn()
                    });
                    if paused {
                        // Real stall risk mid-playback: the whole swarm's
                        // bandwidth belongs to the player's live stream, so
                        // demote to `Prefetch` and give the risk time to clear
                        // (the monitor's 1 s tick refreshes the mirror) before
                        // giving up. Resuming lets a short hiccup cost seconds
                        // instead of the Cues.
                        stream.set_kind(librqbit::StreamKind::Prefetch);
                        loop {
                            let left = remaining(deadline);
                            if left.is_zero() {
                                break;
                            }
                            let wait = left.min(STALL_RISK_POLL);
                            tokio::time::sleep(wait).await;
                            match streamer() {
                                Some(s) => {
                                    if !s.prefetch_paused() {
                                        // Risk cleared: reclaim the `Demand`
                                        // window and keep pulling.
                                        stream.set_kind(
                                            librqbit::StreamKind::Demand,
                                        );
                                        break;
                                    }
                                    if !s.first_frame_drawn() {
                                        // The player is still on the pre-first-
                                        // frame startup path (a seek reset the
                                        // clock): the Cues are critical again,
                                        // stop contending for bandwidth.
                                        stream.set_kind(
                                            librqbit::StreamKind::Demand,
                                        );
                                        break;
                                    }
                                }
                                None => break,
                            }
                        }
                        let still_paused = streamer().is_some_and(|s| {
                            s.prefetch_paused() && s.first_frame_drawn()
                        });
                        if still_paused {
                            log::info!(
                                target: "EnteiTrace",
                                "torrent_tail_prefetch stall_risk=on pulled={pulled} target={target}"
                            );
                            break;
                        }
                        continue;
                    }
                    let read = match tokio::time::timeout(left, stream.read(&mut chunk)).await {
                        Ok(Ok(read)) => read,
                        _ => break,
                    };
                    if read == 0 {
                        break;
                    }
                    pulled += read as u64;
                }
            }
            // The tail stream is dropped here on purpose: once the Cues /
            // SeekHead have landed it has no further job, so release the peer
            // slot instead of holding it for the rest of the playback.
            drop(stream);
            pulled >= target
        };
        log::info!(
            target: "EnteiTrace",
            "torrent_tail_prefetch file_len={} tail_offset={} done={}",
            file_len,
            tail_offset,
            ok
        );
    });
    Some(TailPrefetchGuard(Arc::new(PrefetchTask(task))))
}

/// Warms the first playback `Cluster` (the bytes starting at `void.end`) into
/// RAM the moment the void verdict lands.
///
/// After the header probe skips the embedded-font `Attachments` block, `mpv`'s
/// very next read is at `void.end` — but nothing used to request that region
/// until the player actually got there, so playback stalled a second time while
/// those pieces arrived from the swarm. This small `Demand` window races ahead
/// of the player so the first playback bytes are already resident.
///
/// Modeled on [`spawn_tail_prefetch`]: a short, bounded read pass that releases
/// its peer slot as soon as the window lands (or the budget expires). Returns a
/// [`FirstClusterPrefetchGuard`] so the caller hangs it on the `Entry`: the task
/// self-terminates after the one read pass, but re-selection, `cancel_torrent`
/// and teardown must still be able to abort it mid-flight (the guard's `Drop`
/// does exactly that), so it is never detached.
fn spawn_first_cluster_prefetch(
    handle: TorrentHandle,
    video_index: usize,
    torrent_id: String,
    cluster_start: u64,
) -> Option<FirstClusterPrefetchGuard> {
    let task = tauri::async_runtime::spawn(async move {
        // Bound only the *setup* (`stream()` initialization await) with a
        // timeout so the task can never park forever on a no-peer torrent. The
        // read pass is bounded separately below (and by `read_forward`'s own
        // per-read deadline).
        let opened = tokio::time::timeout(
            FIRST_CLUSTER_PREFETCH_TIMEOUT,
            async {
                handle
                    .clone()
                    .stream_with_options(
                        video_index,
                        // `Demand` outranks the live `Stream`-tier playback long
                        // enough to land the first cluster; the window is clamped
                        // to [`FIRST_CLUSTER_PREFETCH_BYTES`] so it never queues
                        // bandwidth the player needs elsewhere.
                        librqbit::StreamOptions::with_kind(
                            FIRST_CLUSTER_PREFETCH_BYTES,
                            librqbit::StreamKind::Demand,
                        ),
                    )
                    .await
                    .ok()
                    .filter(|stream| stream.len() > 0)
            },
        )
        .await
        .ok()
        .flatten();
        let Some(mut stream) = opened else {
            log::info!(
                target: "EnteiTrace",
                "torrent_first_cluster_prefetch cluster_start={} done=false",
                cluster_start
            );
            return;
        };
        use tokio::io::AsyncSeekExt;
        let target = FIRST_CLUSTER_PREFETCH_BYTES
            .min(stream.len().saturating_sub(cluster_start));
        // One overall budget shared by every retry attempt. The read pass is
        // additionally bounded by `read_forward`'s own per-read deadline.
        let deadline = tokio::time::Instant::now() + FIRST_CLUSTER_PREFETCH_TIMEOUT;
        let streamer = || {
            relay::existing()
                .and_then(|r| r.streamer_for(&torrent_id, video_index))
        };
        let mut pulled = 0u64;
        let mut chunk = vec![0u8; TAIL_PREFETCH_CHUNK];
        if stream.seek(std::io::SeekFrom::Start(cluster_start)).await.is_err() {
            drop(stream);
            log::info!(
                target: "EnteiTrace",
                "torrent_first_cluster_prefetch seek_failed cluster_start={cluster_start}"
            );
            return;
        }
        // Read forward, but do NOT demote or abandon when the shared stall-risk
        // mirror is raised. This window feeds the FIRST `Cluster` mpv needs to
        // start decoding, so it is playback-start-critical: on a slow swarm the
        // old "demote to Prefetch + stop requesting" behaviour let the pull
        // stall at a few KiB forever (the second startup stall). Instead:
        //
        // * While mpv is mid-stall on LIVE playback (first frame already
        //   drawn) we simply YIELD a short sleep and resume — it keeps the
        //   swarm, we come back.
        // * Before the first frame is drawn we NEVER yield. The playhead
        //   mirror is the relay's served-byte cursor, not mpv's playback
        //   position: it flips `> 0` on a 15 KiB header read, which used to
        //   latch the yield ON and starve this pull for the whole startup (96 s
        //   for the first 2 MiB cluster). `first_frame_drawn` is the real
        //   "mpv is consuming" signal.
        // * A read that times out (or errors) before `target` is RETRIED from
        //   the current offset rather than giving up; only the overall budget
        //   (or reaching `target`) ends the pull.
        loop {
            let left = remaining(deadline);
            if left.is_zero() || pulled >= target {
                break;
            }
            let risk_on = streamer().is_some_and(|s| {
                s.prefetch_paused() && s.first_frame_drawn()
            });
            if risk_on {
                tokio::time::sleep(left.min(STALL_RISK_POLL)).await;
                continue;
            }
            match tokio::time::timeout(left, stream.read(&mut chunk)).await {
                Ok(Ok(read)) if read > 0 => {
                    pulled += read as u64;
                }
                // EOF (`read == 0`) is terminal; a timeout or transport error
                // is retried on the next turn while budget remains.
                Ok(Ok(_)) => break,
                Ok(Err(_)) | Err(_) => continue,
            }
        }
        // Drop the stream on purpose: once the first cluster has landed it
        // has no further job, so release the peer slot instead of holding it
        // for the rest of the playback.
        drop(stream);
        let ok = pulled >= target;
        if !ok {
            log::info!(
                target: "EnteiTrace",
                "torrent_first_cluster_prefetch incomplete cluster_start={cluster_start} pulled={pulled} target={target}"
            );
        }
        log::info!(
            target: "EnteiTrace",
            "torrent_first_cluster_prefetch cluster_start={} done={}",
            cluster_start,
            ok
        );
    });
    Some(FirstClusterPrefetchGuard(Arc::new(PrefetchTask(task))))
}

/// Hold a background `FileStream` open on the file's head so the Matroska
/// header and the first playback cluster are pulled and kept requested for the
/// whole playback.
///
/// Returns the guard for the background task plus any huge `Attachments`
/// element detected in the leading header (see [`mkv::detect_large_attachments`]).
/// The caller registers that range with the relay so the block is served as a
/// virtual `Void`, and the bootstrap itself seeks straight to the first byte
/// after that element (the next top-level element: Chapters, Cluster, …) so no
/// font byte is ever requested from peers.
///
/// While the stream's read position is inside that window, librqbit treats those
/// pieces as priority pieces (`iter_next_pieces`), interleaving them with the
/// tail stream and the player's own stream. The task first reads through the
/// window (so the bytes land on disk even if the player never issues an early
/// GET), then parks while holding the stream — keeping the priority window —
/// until the guard's `abort()` drops it. This is the long-lived counterpart to
/// [`spawn_tail_prefetch`] and guarantees the head is requested from peers
/// immediately on selection, not only once `mpv`'s first Range GET arrives.
fn spawn_head_bootstrap(
    handle: TorrentHandle,
    video_index: usize,
    torrent_id: String,
    entry_id: String,
    file_len: u64,
    ram_registry: Arc<RamPieceRegistry>,
    first_cluster_registry: FirstClusterRegistry,
) -> Option<HeadBootstrapGuard> {
    if file_len == 0 {
        return None;
    }
    let task = tauri::async_runtime::spawn(async move {
        // A decisive verdict (probe hit / probe miss) funnels through ONE
        // `publish_void_verdict` call, so the relay's first GET gets a bounded,
        // correct answer instead of waiting on a probe that never reports. A
        // NON-decisive exit (stream-open timeout, `NeedMore`, error) publishes
        // NOTHING: it leaves the relay's void probe unresolved so the relay's
        // own bounded [`VOID_PROBE_WAIT`] degrades safely (one `Some(None)` per
        // session, published by the relay on timeout) instead of a premature
        // "fonts absent" that would stream the whole embedded-font block.
        //
        // Bound only the *setup* (the `stream()` initialization await, which may
        // never return on a no-peer torrent) with a timeout. The header probe is
        // bounded by `HEADER_PROBE_TIMEOUT`, and — critically — the void verdict
        // is PUBLISHED the moment it is decided, long before the 4 MiB warm-up
        // read pass below. The warm-up is bounded by `read_forward`'s own budget
        // and runs purely in the background: the relay's first GET is never
        // blocked behind it. The hold phase that follows is intentionally
        // unbounded: this stream stays alive for the whole playback, keeping its
        // priority window until the guard's `abort()` cancels the task and drops
        // the stream.
        //
        // `publish_void_verdict` is the single completion point: it anchors the
        // RAM registry's head edge zone at `void.end` (so once a huge
        // `Attachments` block is skipped the sweeper stops protecting the
        // embedded-font pieces and reclaims them for the player) and resolves
        // every relay session parked on this file's `void_probe`. Passing
        // `video_index` scopes the update to the file this bootstrap was spawned
        // for, so a stale bootstrap cannot clobber a newer selection's range.
        let publish_void_verdict = |detected: Option<mkv::VirtualVoidRange>| {
            ram_registry.set_void_end(handle.id(), video_index, detected.map(|range| range.end));
            let mut resolved = false;
            if let Some(relay) = relay::existing() {
                resolved =
                    relay.resolve_void_range_by_torrent(&torrent_id, video_index, detected);
            }
            match detected {
                Some(range) => log::info!(
                    target: "EnteiTrace",
                    "torrent_skip_attachments start={} end={} skipped_bytes={} relay_resolved={}",
                    range.start,
                    range.end,
                    range.end - range.start,
                    resolved
                ),
                None => log::info!(
                    target: "EnteiTrace",
                    "torrent_skip_attachments none relay_resolved={}",
                    resolved
                ),
            }
        };
        let opened = tokio::time::timeout(HEAD_BOOTSTRAP_OPEN_TIMEOUT, async {
            handle
                .clone()
                .stream_with_options(
                    video_index,
                    // `responsive = true` (design §3.2 fast path): the bootstrap must
                    // pull the leading header within `HEADER_PROBE_TIMEOUT` so
                    // the void verdict reaches the relay before the player's
                    // first GET gives up waiting. On a cold swarm the strict
                    // (verified-only) path could not land even one header piece
                    // in that window, so the probe would time out and the player
                    // would start downloading the whole embedded-font
                    // `Attachments` block. Corruption on this throwaway header
                    // read is bounded: the verdict only ever ZERO-VOIDS a block,
                    // and the AdaptiveShield still gates the real playback
                    // stream, which is what actually feeds `mpv`.
                    // `Demand` guarantees the head (EBML header / Tracks) is
                    // requested from peers immediately on selection, before the
                    // player's first Range GET. Once the void verdict is published the stream
                    // is demoted to `Prefetch` (right after the verdict, before
                    // the 4 MiB warm-up read pass below) so the 4 MiB window
                    // never stays pinned ahead of the live playback on
                    // Android's 64 MiB RAM budget.
                    librqbit::StreamOptions::with_options(
                        // The head stream's priority window is clamped to the
                        // head window (4 MiB) rather than the wide 8 MiB
                        // `PREFETCH_STREAM_READAHEAD_BYTES`: a tighter window
                        // keeps `iter_next_pieces` concentrated on the bytes the
                        // player needs first instead of spreading the priority
                        // across a wider span on a cold swarm.
                        HEAD_WINDOW_BYTES,
                        librqbit::StreamKind::Demand,
                        true,
                    ),
                )
                .await
                .ok()
                .filter(|stream| stream.len() > 0)
        })
        .await
        .ok()
        .flatten();

        // Probe the leading header (small, cheap read) to see whether a huge
        // `Attachments` element sits between the header and the first playback
        // cluster. The probe is budgeted so a cold swarm cannot stall it forever.
        //
        // The block yields both the verdict and the still-open stream to park;
        // the park happens only AFTER the resolve below so a probe resolution is
        // never delayed by (or blocked behind) the hold.
        let (_detected, hold_stream) = if let Some(mut stream) = opened {
            // The probe now works with a THREE-valued verdict
            // ([`mkv::AttachmentsVerdict`]): `Found` (skip the block),
            // `DefinitelyNone` (the header chain provably reaches the first
            // `Cluster` or ends with no voidable `Attachments`, so no fonts
            // exist), or `NeedMore` (the chain is cut off before any verdict is
            // possible — a font block could still follow).
            //
            // This is what retires the old structural defect: the previous
            // two-valued `Option` collapsed "not yet judgeable" and "certainly
            // font-less" into the same `None`, so a slow swarm that never
            // delivered the `Attachments` header before the timeout published
            // `None`, which the relay read as "no fonts" and let `mpv` stream
            // the whole 71 MiB block. `NeedMore` is now distinct and — critically
            // — is NOT published as a verdict: on timeout with `NeedMore` we
            // simply leave the relay's void probe unresolved, so its own bounded
            // `VOID_PROBE_WAIT` degrades to the correct (just slower)
            // no-void path instead of a premature "fonts absent" that triggers
            // a full font download.
            let mut probe = vec![0u8; HEADER_PROBE_BYTES];
            let mut probe_len = 0usize;
            // Decided verdict: `Some(range)` = skip the block, `None` = certain
            // no block. `false` while the verdict is still `NeedMore`.
            let mut decided = false;
            let mut found: Option<mkv::VirtualVoidRange> = None;
            {
                let deadline = tokio::time::Instant::now() + HEADER_PROBE_TIMEOUT;
                while probe_len < probe.len() {
                    let left = remaining(deadline);
                    if left.is_zero() {
                        break;
                    }
                    let read =
                        match tokio::time::timeout(left, stream.read(&mut probe[probe_len..])).await
                        {
                            Ok(Ok(0)) => break,
                            Ok(Ok(n)) => n,
                            _ => break,
                        };
                    probe_len += read;
                    // Per-chunk early verdict: `detect_large_attachments` only
                    // needs the leading element chain up to the `Attachments`
                    // header (ID + size VINT) — or to the first `Cluster` to
                    // prove there are no fonts — so the first 16-32 KiB chunk
                    // is usually enough. K-On! style files declare `Attachments`
                    // at ~15 KiB, meaning the verdict lands on the very first
                    // piece instead of after the full 128 KiB buffer fills.
                    match mkv::detect_large_attachments(&probe[..probe_len], file_len) {
                        mkv::AttachmentsVerdict::Found(range) => {
                            // Seek past the block; a failed seek means the
                            // stream cannot skip, so do NOT publish a verdict
                            // at all — a false "no void" here would make the
                            // player ignore a font block we know exists. Leave
                            // `decided = false` so the unresolved probe falls
                            // back to the relay's bounded wait.
                            found = None;
                            if stream.seek(std::io::SeekFrom::Start(range.end)).await.is_ok() {
                                decided = true;
                                found = Some(range);
                            }
                            break;
                        }
                        mkv::AttachmentsVerdict::DefinitelyNone => {
                            decided = true;
                            found = None;
                            break;
                        }
                        // Chain cut off before any verdict is possible — keep
                        // reading. This is the path that used to fall through
                        // to a false `None` on timeout.
                        mkv::AttachmentsVerdict::NeedMore => {}
                    }
                }
            }
            if !decided {
                // Final pass over whatever arrived (timeout, EOF, or a header
                // that only completes at the tail of the prefix): the per-chunk
                // checks already covered every intermediate length.
                match mkv::detect_large_attachments(&probe[..probe_len], file_len) {
                    mkv::AttachmentsVerdict::Found(range) => {
                        // Same as the per-chunk path: a failed seek must not
                        // publish a false "no fonts" verdict.
                        found = None;
                        if stream.seek(std::io::SeekFrom::Start(range.end)).await.is_ok() {
                            decided = true;
                            found = Some(range);
                        }
                    }
                    mkv::AttachmentsVerdict::DefinitelyNone => {
                        decided = true;
                        found = None;
                    }
                    // Still `NeedMore` after the whole probe budget: the swarm
                    // never delivered enough of the header to judge. Deliberately
                    // do NOT publish a false "no fonts" here — leave the relay's
                    // void probe unresolved so its bounded `VOID_PROBE_WAIT`
                    // handles the degradation (see the block comment above).
                    mkv::AttachmentsVerdict::NeedMore => {
                        decided = false;
                        log::warn!(
                            target: "EnteiTrace",
                            "torrent_head_bootstrap verdict=need_more pulled={} parking_unresolved=true",
                            probe_len
                        );
                    }
                }
            }

            // Resolve the void probe RIGHT HERE, before any warm-up read — but
            // only when a decisive verdict was reached. On a `NeedMore` timeout
            // we skip this entirely: no false "fonts absent" is published, and
            // the relay's own `VOID_PROBE_WAIT` degrades safely instead.
            if decided {
                publish_void_verdict(found);
            }

            // Stage 2 (background warm-up) begins: demote from `Demand` to
            // `Prefetch` BEFORE the 4 MiB warm-up read pass. The header verdict is
            // already published above, so the stream no longer needs top priority:
            // keeping it on `Demand` through the full 4 MiB pass used to pin a
            // 2-4 piece window ahead of the live playback on Android's 64 MiB RAM
            // budget. This runs regardless of whether the void verdict was
            // decisive — a `NeedMore` bootstrap must also give up its priority
            // window once it has pulled what it could.
            stream.set_kind(librqbit::StreamKind::Prefetch);

            // The 4 MiB warm-up read pass waits for mpv's first frame. Until a
            // frame is drawn the swarm's bandwidth belongs to the header probe
            // (already done) and the first-`Cluster` prefetch, so running the
            // full 4 MiB pass right now would split bandwidth away from the
            // startup-critical reads and slow down first-frame latency. Poll
            // the streamer's first-frame latch (the web layer raises it once
            // mpv reports a real `time-pos`); the header probe and the
            // first-cluster pull are NOT gated on it and run regardless.
            {
                let deadline = tokio::time::Instant::now() + WARMUP_FIRST_FRAME_TIMEOUT;
                loop {
                    if relay::existing()
                        .and_then(|r| r.streamer_for(&torrent_id, video_index))
                        .is_some_and(|s| s.first_frame_drawn())
                    {
                        break;
                    }
                    let left = deadline.saturating_duration_since(tokio::time::Instant::now());
                    if left.is_zero() {
                        // mpv never drew a frame within budget (a slow swarm
                        // still buffering, or a no-video-track file): proceed
                        // with the warm-up anyway so the priority window is
                        // not pinned forever.
                        break;
                    }
                    tokio::time::sleep(left.min(WARMUP_FIRST_FRAME_POLL)).await;
                }
            }

            // First-`Cluster` prefetch: once the void is known, `mpv`'s very next
            // read lands at `void.end`. Warm that region ahead of the player with
            // a small dedicated `Demand` task so the first playback bytes are
            // already in RAM when the header is consumed (see
            // [`FIRST_CLUSTER_PREFETCH_BYTES`]). Only spawned on a decisive
            // `Found` — the `DefinitelyNone` case already has the first cluster
            // inside the head window that the warm-up pass below covers.
            if let Some(range) = found {
                // Install the guard straight onto the `Entry` through the
                // shared registry (an `Arc`, so the `'static` task can hold it).
                // This puts the first-`Cluster` prefetch on the same abort
                // paths as the head / tail streams (re-selection,
                // `cancel_torrent`, teardown).
                if let Some(prefetch) = spawn_first_cluster_prefetch(
                    handle.clone(),
                    video_index,
                    torrent_id.clone(),
                    range.end,
                ) {
                    first_cluster_registry.install(&entry_id, Some(prefetch));
                }
            }

            // Read forward through the head window (clamped to file length) to
            // pull the Matroska header and early clusters onto disk. When we
            // skipped the attachments we are already parked at the first
            // post-Attachments element (Chapters, Cluster, …), so this pass warms
            // the first playback bytes. Bounded by HEAD_BOOTSTRAP_TIMEOUT via
            // `read_forward`'s per-read deadline. The stream was demoted to
            // `Prefetch` above, so this runs in the background without competing
            // with the live playback for bandwidth.
            let target = HEAD_WINDOW_BYTES.min(stream.len());
            let pulled = read_forward(&mut stream, target, HEAD_BOOTSTRAP_TIMEOUT).await;
            log::info!(
                target: "EnteiTrace",
                "torrent_head_bootstrap file_len={} window={} pulled={} skipped={} parked=true",
                file_len,
                HEAD_WINDOW_BYTES,
                pulled,
                found.map(|v| v.end - v.start).unwrap_or(0)
            );
            (found, Some(stream))
        } else {
            // Either `stream()` never returned inside the budget or the file is
            // empty. There is no stream to park, and — critically — we do NOT
            // publish a "nothing to void" verdict here: an `opened == None`
            // (usually the open timeout on a cold swarm) tells us nothing about
            // whether the container carries fonts, so collapsing it to a
            // decisive `Some(None)` would let `mpv` stream the whole embedded
            // `Attachments` block. Leave the relay's void probe unresolved and
            // let its own bounded [`VOID_PROBE_WAIT`] handle the degradation
            // (one `Some(None)` per session, published by the relay on timeout),
            // so a late-resolving swarm can still win the skip.
            log::info!(
                target: "EnteiTrace",
                "torrent_head_bootstrap file_len={} window={} pulled=0 parked=false verdict=unresolved",
                file_len,
                HEAD_WINDOW_BYTES
            );
            (None, None)
        };

        // NOTE: the void verdict was already published above, immediately after
        // the header probe decided it — before the 4 MiB warm-up read pass and
        // long before this park. Nothing is left to resolve here; a GET that
        // arrives at any point from now on is answered at once.

        // Now park, holding the stream so its priority window stays alive for
        // the rest of the playback. The stall risk (design §3.3) NEVER tears
        // this hold down: `head_bootstrap` is the sole path that serves the
        // leading header of the very first `bytes=0-` GET, so dropping it on a
        // raised risk starves the player of the bytes it needs to even begin
        // (the `head_bootstrap stall_risk=on hold_dropped=true` deadlock).
        // Aborting the guard still cancels this future outright, releasing the
        // peer slot at teardown.
        //
        // The stream was already demoted from `Demand` to `Prefetch` right after
        // the void verdict (before the warm-up read pass), so nothing is left to
        // demote here.
        if let Some(hold) = hold_stream {
            // Keep the held stream (and its peer slot / priority window) alive
            // for the guard's whole lifetime.
            let _keep_alive = &hold;
            // The hold must outlive the guard: park until the guard aborts. The
            // mirror is not polled here on purpose — a raised risk is ignored
            // for the head window (see above). Log the fact once so a raised
            // risk during startup is still visible in the trace.
            if relay::existing()
                .and_then(|r| r.streamer_for(&torrent_id, video_index))
                .is_some_and(|s| s.prefetch_paused())
            {
                log::info!(
                    target: "EnteiTrace",
                    "torrent_head_bootstrap stall_risk_ignored=true hold_kept=true"
                );
            }
            std::future::pending::<()>().await;
        }
    });
    Some(HeadBootstrapGuard(Arc::new(PrefetchTask(task))))
}

/// Is this path a Matroska-family container whose header we can inspect?
fn is_matroska_path(path: &str) -> bool {
    let extension = match path.rsplit_once('.') {
        Some((_, extension)) => extension.to_ascii_lowercase(),
        None => return false,
    };
    matches!(extension.as_str(), "mkv" | "mk3d" | "webm" | "mka" | "mks")
}

/// Read just enough of the file header to list its tracks.
async fn read_mkv_track_report(
    handle: &TorrentHandle,
    file_id: usize,
    path: &str,
    deadline: tokio::time::Instant,
) -> Option<MkvTrackReport> {
    if !is_matroska_path(path) {
        return None;
    }
    let mut stream = handle
        .clone()
        .stream_with_options(
            file_id,
            librqbit::StreamOptions::new(HEADER_READ_LIMIT as u64),
        )
        .await
        .ok()?;
    if stream.len() == 0 {
        return None;
    }

    let deadline = deadline.min(tokio::time::Instant::now() + HEADER_READ_TIMEOUT);
    let mut buffer: Vec<u8> = Vec::with_capacity(HEADER_READ_CHUNK);
    let mut chunk = vec![0u8; HEADER_READ_CHUNK];

    while buffer.len() < HEADER_READ_LIMIT {
        let budget = remaining(deadline);
        if budget.is_zero() {
            break;
        }
        let read = match tokio::time::timeout(budget, stream.read(&mut chunk)).await {
            Ok(Ok(read)) => read,
            _ => break,
        };
        if read == 0 {
            break;
        }
        buffer.extend_from_slice(&chunk[..read]);

        if let Ok(tracks) = mkv::parse_tracks(&buffer) {
            if !tracks.is_empty() {
                return Some(MkvTrackReport::from_tracks(tracks));
            }
        }
    }

    None
}

fn state_label(state: &TorrentStatsState) -> String {
    match state {
        TorrentStatsState::Initializing { .. } => "initializing",
        TorrentStatsState::Live => "live",
        TorrentStatsState::Paused => "paused",
        TorrentStatsState::Error => "error",
    }
    .to_string()
}

fn status_of(id: &str, handle: &TorrentHandle) -> TorrentStatus {
    let stats = handle.stats();
    let live = stats.live.as_ref();
    let download_speed_mbps = live.map(|l| l.download_speed.mbps).unwrap_or(0.0);
    let peers_live = live
        .map(|l| l.snapshot.peer_stats.live as usize)
        .unwrap_or(0);
    let progress_percent = if stats.total_bytes == 0 {
        0.0
    } else {
        stats.progress_bytes as f64 / stats.total_bytes as f64 * 100.0
    };
    let live_state = matches!(
        stats.state,
        TorrentStatsState::Live | TorrentStatsState::Paused
    );
    let playable = stats.finished || (live_state && stats.progress_bytes > 0);

    TorrentStatus {
        id: id.to_string(),
        info_hash: handle.info_hash().as_string(),
        name: handle.name().unwrap_or_default(),
        state: state_label(&stats.state),
        progress_bytes: stats.progress_bytes,
        total_bytes: stats.total_bytes,
        progress_percent,
        download_speed_mbps,
        peers_live,
        finished: stats.finished,
        playable,
        error: stats.error.clone(),
        files: collect_files(handle),
    }
}

#[tauri::command]
pub async fn add_torrent(
    state: tauri::State<'_, TorrentState>,
    magnet_uri: String,
) -> Result<AddTorrentResult, String> {
    let uri = validate_magnet(&magnet_uri).map_err(|err| err.message())?;
    let session = state.session().await.map_err(|err| err.message())?;

    let id = state.next_id();
    let info_hash = magnet_info_hash(uri);
    let (sender, receiver) = watch::channel(Metadata::Resolving);
    state
        .insert_metadata(id.clone(), info_hash.clone(), receiver.clone())
        .map_err(|err| err.message())?;

    let uri_owned = uri.to_string();
    tauri::async_runtime::spawn(async move {
        let outcome = resolve_metadata(&session, &uri_owned).await;
        let _ = sender.send(outcome);
    });

    let mut receiver = receiver;
    let _ = tokio::time::timeout(METADATA_INITIAL_WAIT, async {
        loop {
            let resolved = !matches!(&*receiver.borrow(), Metadata::Resolving);
            if resolved {
                break;
            }
            if receiver.changed().await.is_err() {
                break;
            }
        }
    })
    .await;

    let outcome = receiver.borrow().clone();
    match outcome {
        Metadata::Ready(pending) => Ok(AddTorrentResult {
            id,
            info_hash: pending.info_hash,
            name: pending.name,
            files: pending.files,
        }),
        Metadata::Failed(error) => {
            let _ = state.take_entry(&id);
            Err(TorrentError::Operation(error).message())
        }
        Metadata::Resolving => Ok(AddTorrentResult {
            id,
            info_hash,
            name: String::new(),
            files: Vec::new(),
        }),
    }
}

/// Resolve one magnet's info dictionary without starting a download.
async fn resolve_metadata(session: &Arc<Session>, uri: &str) -> Metadata {
    let response = tokio::time::timeout(
        METADATA_TIMEOUT,
        session.add_torrent(
            AddTorrent::from_url(uri.to_string()),
            Some(AddTorrentOptions {
                list_only: true,
                ..Default::default()
            }),
        ),
    )
    .await;

    let listed = match response {
        Err(_) => {
            return Metadata::Failed(format!(
                "metadata resolution timed out after {}s",
                METADATA_TIMEOUT.as_secs()
            ))
        }
        Ok(Err(err)) => return Metadata::Failed(format!("{err:#}")),
        Ok(Ok(AddTorrentResponse::ListOnly(listed))) => listed,
        Ok(Ok(AddTorrentResponse::Added(_, _) | AddTorrentResponse::AlreadyManaged(_, _))) => {
            return Metadata::Failed("torrent was started instead of listed".into())
        }
    };

    Metadata::Ready(PendingTorrent {
        info_hash: listed.info_hash.as_string(),
        name: name_from_info(&listed.info),
        files: files_from_info(&listed.info),
        torrent_bytes: listed.torrent_bytes,
        seen_peers: listed.seen_peers,
    })
}

#[tauri::command]
pub async fn get_torrent_status(
    state: tauri::State<'_, TorrentState>,
    id: String,
) -> Result<TorrentStatus, String> {
    let entry = state.entry(&id).map_err(|err| err.message())?;
    Ok(match &entry {
        Entry::Metadata {
            info_hash,
            state: metadata,
        } => metadata_status(&id, info_hash, &metadata.borrow()),
        Entry::Active { handle, .. } | Entry::WarmupPending { handle, .. } => status_of(&id, handle),
    })
}

/// Latch the first-frame-drawn flag for one torrent session's streamer.
///
/// The web layer calls this the moment mpv reports a real `time-pos` for the
/// relay stream (`nativePictureReady` evidence). The playback-critical prefetch
/// gate (head bootstrap / first cluster / tail Cues) reads this latch instead of
/// the playhead mirror, which is the relay's served-byte cursor — a 15 KiB
/// header read flips it `> 0` long before mpv decodes a frame, which used to
/// latch the stall-risk gate ON during startup and starve the first cluster
/// (the 96 s / 21 KiB/s deadlock). Idempotent and safe to call repeatedly: the
/// 200 ms poll loop re-raises it until the media is torn down.
#[tauri::command]
pub async fn notify_torrent_first_frame(
    id: String,
    video_index: usize,
) -> Result<(), String> {
    if let Some(relay) = relay::existing() {
        if let Some(streamer) = relay.streamer_for(&id, video_index) {
            streamer.set_first_frame_drawn();
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn cancel_torrent(state: tauri::State<'_, TorrentState>, id: String) -> Result<(), String> {
    // The relay is unregistered first; the returned `Entry` (and any
    // `TailPrefetchGuard` it holds) aborts its background stream on drop.
    let entry = state.take_entry(&id).map_err(|err| err.message())?;

    if let Some(relay) = relay::existing() {
        relay.unregister_torrent(&id);
    }

    // Decompose whichever live variant we hold (`Active` or a `WarmupPending`
    // that promoted the torrent before playback) so BOTH tear down the same way:
    // pause -> `session.delete` -> `detach_torrent`. Skipping the live
    // `WarmupPending` here used to early-return and leak the session entry (the
    // torrent kept seeding/reading 0-byte-listed files) and its RAM registry
    // bytes. A `Metadata`-only entry never wrote a byte, so it is a true no-op.
    let (torrent_id, handle) = match entry {
        Entry::Active { torrent_id, handle, .. } | Entry::WarmupPending { torrent_id, handle, .. } => {
            (torrent_id, handle)
        }
        Entry::Metadata { .. } => return Ok(()),
    };

    let Some(session) = state.session_opt().await else {
        return Ok(());
    };

    // Pause first so no new pieces are written while the torrent is removed.
    // Also stop the upload immediately (playback-end stop path): the low-rate
    // upload was only for earning tit-for-tat priority WHILE downloading, and
    // `only_files` is empty so "all pieces complete" may never fire — leaving
    // the teardown as the reliable place to cut the upload for good.
    stop_torrent_upload(&handle, "playback_ended");
    let _ = session.pause(&handle).await;
    session
        .delete(TorrentIdOrHash::Id(torrent_id), true)
        .await
        .map_err(|err| TorrentError::Operation(format!("{err:#}")).message())?;
    // Drop the RAM registry's entry (and every still-resident chunk) now that
    // the torrent is gone; doing it after `delete` keeps the store alive for the
    // whole teardown and releases its bytes exactly once.
    state.ram_registry.detach_torrent(torrent_id);

    Ok(())
}

/// Warm up ONE video's head + tail windows before playback starts (design §3.6).
///
/// Called the moment the user checks a video in the modal's file list. Exactly
/// one file is warmed at a time: checking a different file aborts the previous
/// pull and deletes its warmed cache in the same call, so at most one warmed
/// file is ever kept. While the modal is only listing (`list_only`), this is the
/// only thing that has primed any bytes; the download stays at 0 bytes until a
/// file is checked.
///
/// The pulled pieces land in the process-wide [`RamPieceRegistry`] (the SAME
/// store the playback stream reads), so when `select_torrent_files` later mounts
/// this very file its first GET is served from RAM with no network wait. A small
/// `head.bin` / `tail.bin` mirror is written under `warmup/<info_hash>/<index>/`
/// as the deletable artifact the switching / cancel paths can drop in one call.
#[tauri::command]
pub async fn warmup_torrent_file(
    state: tauri::State<'_, TorrentState>,
    id: String,
    video_index: usize,
) -> Result<(), String> {
    let entry = state.entry(&id).map_err(|err| err.message())?;
    // Resolve the warm target from whichever state the torrent is in. A warmup
    // before the torrent was ever added promotes it to a live handle here (an
    // empty `only_files`, so nothing is queued and the 0-byte-listing contract
    // holds); a re-warmup of an already-live torrent reuses its handle and
    // simply replaces the pull.
    let (handle, _shield, _info_hash, video_len, cache_dir) = match entry {
        Entry::Metadata { info_hash: _, state: metadata } => {
            let pending = match metadata.borrow().clone() {
                Metadata::Ready(pending) => pending,
                Metadata::Resolving => {
                    return Err(TorrentError::Operation(
                        "metadata is still resolving".into(),
                    )
                    .message())
                }
                Metadata::Failed(error) => return Err(TorrentError::Operation(error).message()),
            };
            let video = find_file(&pending.files, video_index).map_err(|err| err.message())?;
            let session = state.session().await.map_err(|err| err.message())?;
            let shield = AdaptiveShield::new(true);
            let response = session
                .add_torrent(
                    AddTorrent::TorrentFileBytes(pending.torrent_bytes.clone()),
                    Some(AddTorrentOptions {
                        overwrite: true,
                        // Warmup pulls ONLY through a FileStream; the normal
                        // download queue must stay empty so the torrent keeps
                        // downloading 0 bytes until playback begins.
                        only_files: Some(Vec::new()),
                        initial_peers: Some(pending.seen_peers.clone()),
                        on_corruption: {
                            let s = Arc::clone(&shield);
                            Some(Arc::new(move |piece_index: u32| {
                                s.on_corruption(piece_index);
                            }))
                        },
                        ..Default::default()
                    }),
                )
                .await
                .map_err(|err| TorrentError::Operation(format!("{err:#}")).message())?;
            let handle = response.into_handle().ok_or_else(|| {
                TorrentError::Operation("torrent was only listed, not started".into()).message()
            })?;
            // Keep the responsive latch in step with the shield exactly like
            // `select_torrent_files` does, so a shield flip during warmup is
            // already reflected when playback starts.
            let weak_handle = Arc::downgrade(&handle);
            shield.set_on_mode_change(move |allowed| {
                if let Some(h) = weak_handle.upgrade() {
                    h.set_responsive_allowed(allowed);
                }
            });
            let dir = warmup::cache_dir(state.warmup_root(), &pending.info_hash, video_index);
            state
                .promote_warmup_pending(
                    &id,
                    handle.id(),
                    handle.clone(),
                    Arc::clone(&shield),
                    &pending,
                    video_index,
                )
                .map_err(|err| err.message())?;
            (handle, shield, pending.info_hash, video.length, dir)
        }
        Entry::WarmupPending { handle, shield, info_hash, .. } => {
            // Re-checking a file (same or different) in an already-warming
            // torrent: reuse the live handle and just replace the pull. The
            // old pull + cache dir are dropped in `set_warmup`, so switching
            // videos keeps at most one warmed file on disk. The length is read
            // fresh because the newly-checked file may differ from the one the
            // pull was originally started for.
            let video_len = handle
                .with_metadata(|m| {
                    m.file_infos
                        .get(video_index)
                        .map(|fi| fi.len)
                })
                .unwrap_or(None)
                .unwrap_or(0);
            let dir = warmup::cache_dir(state.warmup_root(), &info_hash, video_index);
            // A re-warmup of an already-live torrent may target a DIFFERENT
            // file than the pull originally started for. Re-point the RAM
            // registry's protected window at the newly-checked file so its
            // head/tail pieces stay pinned (the store + handle are already
            // wired; only the selected range needs to move).
            let selected = handle.with_metadata(|m| {
                m.file_infos.get(video_index).map(|fi| SelectedFileRange {
                    file_id: video_index,
                    offset_in_torrent: fi.offset_in_torrent,
                    len: fi.len,
                    void_end: None,
                })
            })
            .ok()
            .flatten();
            state
                .ram_registry
                .update_selected(handle.id(), selected);
            (handle, shield, info_hash, video_len, dir)
        }
        // Playback has already begun, so the modal is gone and there is
        // nothing to warm for: refuse instead of churning a pull nobody will
        // consume.
        Entry::Active { .. } => {
            return Err(TorrentError::Operation(
                "torrent is already playing; nothing to warm up".into(),
            )
            .message())
        }
    };

    if video_len == 0 {
        return Err(TorrentError::Operation("cannot warm up an empty file".into()).message());
    }

    // Install the new pull BEFORE spawning so a concurrent caller cannot race
    // a stale guard in; `set_warmup` aborts + deletes whatever it replaces.
    // The directory is created lazily by the pull's first write, so a pull that
    // never lands a byte leaves no directory behind. The token lets the pull
    // bail out before writing the mirror if it is torn down mid-flight, so the
    // deleted cache dir cannot be re-created by a late write.
    let cancel = CancellationToken::new();
    let guard_slot = WarmupGuard::new(
        spawn_warmup_pull(
            handle,
            video_index,
            video_len,
            cache_dir.clone(),
            state.ram_registry.clone(),
            cancel.clone(),
        ),
        cancel,
        cache_dir,
    );
    state.set_warmup(&id, Some(guard_slot)).map_err(|err| err.message())?;

    Ok(())
}

/// Pull ONE video's head + tail windows through a Verified-only `FileStream`.
///
/// `responsive = false` (the `with_kind` default): the warm cache must only ever
/// hold SHA-1-`Verified` bytes, since the point of the warmup is to serve the
/// real playback's first GET from trustworthy data. Every read lands in the
/// shared [`RamPieceRegistry`] (the store playback reuses), so the disk mirror
/// is a convenience copy, not the primary store.
fn spawn_warmup_pull(
    handle: TorrentHandle,
    video_index: usize,
    video_len: u64,
    cache_dir: PathBuf,
    ram_registry: Arc<RamPieceRegistry>,
    cancel: CancellationToken,
) -> tauri::async_runtime::JoinHandle<()> {
    tauri::async_runtime::spawn(async move {
        log::info!(
            target: "EnteiTrace",
            "torrent_warmup kind=demand video_index={video_index} file_len={video_len}"
        );
        let opened = tokio::time::timeout(WARMUP_PULL_TIMEOUT, async {
            handle
                .clone()
                .stream_with_options(
                    video_index,
                    // `Demand` (not `Prefetch`): the user explicitly checked
                    // this file, which is the strongest intent in the whole
                    // modal, so its head/tail windows must outrank every
                    // competing stream for peer bandwidth. `Prefetch` is the
                    // LOWEST tier (`Demand` > `Stream` > `Prefetch`), so a
                    // warmup running there can be starved to ~zero by any
                    // concurrent stream and lands almost nothing before the
                    // user hits play. The cost of `Demand` is that its 8 MiB
                    // readahead stays pin-protected in the RAM store until the
                    // guard is dropped, which is bounded and acceptable: the
                    // guard lives for exactly one warmed file and is torn down
                    // on re-check / play / cancel / teardown.
                    librqbit::StreamOptions::with_kind(
                        PREFETCH_STREAM_READAHEAD_BYTES,
                        librqbit::StreamKind::Demand,
                    ),
                )
                .await
                .ok()
                .filter(|stream| stream.len() > 0)
        })
        .await
        .ok()
        .flatten();

        let Some(mut stream) = opened else {
            log::info!(
                target: "EnteiTrace",
                "torrent_warmup video_index={video_index} file_len={video_len} opened=false"
            );
            return;
        };

        let head_target = WARMUP_HEAD_BYTES.min(stream.len());
        let tail_offset = stream.len().saturating_sub(WARMUP_TAIL_BYTES);
        let mut head_bytes: Vec<u8> = Vec::with_capacity(head_target as usize);
        let mut tail_bytes: Vec<u8> = Vec::new();

        use tokio::io::AsyncSeekExt;
        // Head pass: byte 0 ..= head_target.
        if stream.seek(std::io::SeekFrom::Start(0)).await.is_ok() {
            let mut scratch = vec![0u8; WARMUP_CHUNK];
            let mut got = 0u64;
            let deadline = tokio::time::Instant::now() + WARMUP_PULL_TIMEOUT;
            while got < head_target {
                let left = remaining(deadline);
                if left.is_zero() {
                    break;
                }
                let want = (head_target - got).min(scratch.len() as u64) as usize;
                let read = match tokio::time::timeout(left, stream.read(&mut scratch[..want])).await {
                    Ok(Ok(read)) => read,
                    _ => break,
                };
                if read == 0 {
                    break;
                }
                head_bytes.extend_from_slice(&scratch[..read]);
                got += read as u64;
            }
        }

        // Tail pass: the last `WARMUP_TAIL_BYTES` (Matroska Cues / SeekHead).
        // Start the pass at whichever is farther from 0 — the tail window's own
        // offset or where the head pass stopped — so a file in the 4..8 MiB band
        // (or exactly 8 MiB, where `tail_offset == head_target`) still warms its
        // uncovered tail instead of being skipped by a strict `>` comparison.
        // For a file smaller than `head_target` the head pass already covered
        // everything and `tail_start == stream.len()` makes this a no-op.
        let tail_start = tail_offset.max(head_target);
        if tail_start < stream.len()
            && stream.seek(std::io::SeekFrom::Start(tail_start)).await.is_ok()
        {
            let target = stream.len() - tail_start;
            let mut scratch = vec![0u8; WARMUP_CHUNK];
            let mut got = 0u64;
            let deadline = tokio::time::Instant::now() + WARMUP_PULL_TIMEOUT;
            while got < target {
                let left = remaining(deadline);
                if left.is_zero() {
                    break;
                }
                let want = (target - got).min(scratch.len() as u64) as usize;
                let read = match tokio::time::timeout(left, stream.read(&mut scratch[..want])).await {
                    Ok(Ok(read)) => read,
                    _ => break,
                };
                if read == 0 {
                    break;
                }
                tail_bytes.extend_from_slice(&scratch[..read]);
                got += read as u64;
            }
        }

        // Persist the mirror. Only the deletable artifact lives here; the RAM
        // pieces are already in the shared store. Bail out if the guard was
        // dropped (replaced / cancelled / torn down) while the pulls ran: the
        // teardown already deleted the cache dir, and a late write here would
        // re-create it, breaking "at most one warmed file on disk".
        if cancel.is_cancelled() {
            log::info!(
                target: "EnteiTrace",
                "torrent_warmup video_index={video_index} cancelled_before_mirror"
            );
            return;
        }
        let wrote = write_warmup_mirror(&cache_dir, &head_bytes, &tail_bytes);
        let landed = ram_registry.readable_run(handle.id(), video_index, 0).unwrap_or(0);
        log::info!(
            target: "EnteiTrace",
            "torrent_warmup video_index={video_index} file_len={video_len} head={} tail={} readable_run={landed} mirror={wrote}",
            head_bytes.len(),
            tail_bytes.len()
        );
    })
}

/// Write the warmed head + tail windows to `cache_dir` as a deletable mirror.
fn write_warmup_mirror(cache_dir: &Path, head: &[u8], tail: &[u8]) -> bool {
    if std::fs::create_dir_all(cache_dir).is_err() {
        return false;
    }
    let ok_head = std::fs::write(cache_dir.join("head.bin"), head).is_ok();
    let ok_tail = std::fs::write(cache_dir.join("tail.bin"), tail).is_ok();
    ok_head && ok_tail
}

/// Cancel one torrent's selecting-one-file warmup (design §3.6): abort the pull
/// and delete the warmed cache directory immediately. A warmup requested before
/// the torrent was ever played (`WarmupPending`) also aborts its pull and drops
/// its cache dir, but KEEPS the live entry so the torrent can be re-checked or
/// played right after without hitting `UnknownTorrent`. A no-op when the torrent
/// never started a warmup.
#[tauri::command]
pub async fn cancel_torrent_warmup(
    state: tauri::State<'_, TorrentState>,
    id: String,
) -> Result<(), String> {
    cancel_warmup_inner(&state, &id).map_err(|err| err.message())
}

/// Shared body of [`cancel_torrent_warmup`], taking a plain [`TorrentState`] so
/// it is callable from the unit tests (which have no Tauri app/state wrapper).
fn cancel_warmup_inner(state: &TorrentState, id: &str) -> Result<(), TorrentError> {
    let entry = {
        let Ok(entries) = state.entries_lock() else {
            return Err(TorrentError::Operation("torrent registry poisoned".into()));
        };
        entries.get(id).cloned()
    };
    let Some(entry) = entry else {
        return Ok(());
    };
    match entry {
        // A warmup pull on a torrent the user is about to play: abort the pull
        // and drop its cache dir, keeping the live handle for the imminent
        // `select_torrent_files` (which reuses the warmed RAM).
        Entry::Active { .. } => state.set_warmup(id, None)?,
        // A warmup that promoted the torrent to a live handle before playback:
        // abort + delete the cache ONLY. The entry itself must stay so a
        // re-check or an immediate `select_torrent_files` can reuse the same
        // handle — removing it (the old `take_entry`) left the torrent in a
        // dead-end where any later use failed with `UnknownTorrent`. The pull
        // ran against an empty `only_files`, so nothing but the aborted pull
        // and the deleted cache dir ever occupied disk (0-byte contract holds).
        Entry::WarmupPending { .. } => state.set_warmup(id, None)?,
        Entry::Metadata { .. } => {}
    }
    Ok(())
}

/// What one entry can offer for a file selection: resolved metadata (nothing on
/// disk yet) or a live handle. The `Active` variant carries the entry's shield
/// alongside the handle so a re-selection reuses the EXISTING corruption history
/// instead of falling back to a fresh shield (which would forgive a hostile
/// swarm), removing the unreachable `unwrap_or_else` fallback.
enum SelectionSource {
    Metadata(PendingTorrent),
    Active(TorrentHandle, Arc<AdaptiveShield>),
    /// A warmup pull already promoted this torrent to a live handle (session
    /// add with an empty `only_files`), so `select_torrent_files` reuses that
    /// handle instead of adding a second copy. That is what hands the warmed
    /// RAM pieces straight to playback (design §3.6).
    WarmupPending(TorrentHandle, Arc<AdaptiveShield>),
}

/// Read the entry as a selection source.
fn selection_source(entry: &Entry) -> Result<SelectionSource, TorrentError> {
    match entry {
        Entry::Metadata { state, .. } => match state.borrow().clone() {
            Metadata::Ready(pending) => Ok(SelectionSource::Metadata(pending)),
            Metadata::Resolving => Err(TorrentError::Operation(
                "metadata is still resolving".into(),
            )),
            Metadata::Failed(error) => Err(TorrentError::Operation(error)),
        },
        Entry::Active { handle, shield, .. } => {
            Ok(SelectionSource::Active(handle.clone(), Arc::clone(shield)))
        }
        Entry::WarmupPending { handle, shield, .. } => Ok(SelectionSource::WarmupPending(
            handle.clone(),
            Arc::clone(shield),
        )),
    }
}

/// Start downloading the chosen files and hand back loopback URLs.
#[tauri::command]
pub async fn select_torrent_files(
    state: tauri::State<'_, TorrentState>,
    id: String,
    video_index: usize,
    subtitle_index: Option<usize>,
) -> Result<SelectedTorrentFiles, String> {
    let entry = state.entry(&id).map_err(|err| err.message())?;

    let source = selection_source(&entry).map_err(|err| err.message())?;
    let files = match &source {
        SelectionSource::Metadata(pending) => pending.files.clone(),
        SelectionSource::Active(handle, _) | SelectionSource::WarmupPending(handle, _) => {
            collect_files(handle)
        }
    };

    let video = find_file(&files, video_index).map_err(|err| err.message())?;
    let subtitle = match subtitle_index {
        Some(index) => Some(find_file(&files, index).map_err(|err| err.message())?),
        None => None,
    };

    // `only_files` is deliberately left EMPTY (`Some(vec![])`). Passing the
    // selected file indices here would add their pieces — hundreds of MB to >1
    // GB — to librqbit's normal download queue (`iter_queued_pieces`), making
    // every peer pull the whole file in the background and starving the
    // playback-critical head/tail pieces of bandwidth. An empty set queues
    // nothing, while `FileStream` (used by the relay for both video and
    // subtitle) is independent of `only_files`: whatever a stream reads becomes
    // a priority piece in `acquire_piece`, which is tried before the queue.
    // The `initial_peers` carried over from the `list_only` resolution keep
    // peer discovery fast. The chosen video/subtitle indices therefore do not
    // need to be recorded anywhere — the head + tail streams spawned below (and
    // the player's own reads) fetch exactly the pieces that are needed.
    let only_files: Vec<usize> = Vec::new();

    let session = state.session().await.map_err(|err| err.message())?;
    // The FAST↔STRICT gate lives for the whole torrent. It is created here (not
    // inside `set_active`) because it must be wired into `on_corruption` and
    // `set_on_mode_change` (which need the handle) *before* the entry is
    // installed, and it is then shared with every relay session below. A fresh
    // torrent (`Metadata`) gets a new shield; re-selecting a file in an already-
    // live torrent (`Active`) reuses the EXISTING shield carried in
    // `SelectionSource`, so the corruption history and STRICT escalation survive
    // a re-selection (a new file does not forgive a hostile swarm), exactly like
    // a seek keeps the ladder.
    let (handle, shield) = match &source {
        SelectionSource::Metadata(pending) => {
            let shield = AdaptiveShield::new(true);
            let response = session
                .add_torrent(
                    AddTorrent::TorrentFileBytes(pending.torrent_bytes.clone()),
                    Some(AddTorrentOptions {
                        overwrite: true,
                        only_files: Some(only_files),
                        // Carry over the peers discovered during `list_only` so
                        // the real add skips the (slow) peer re-discovery.
                        initial_peers: Some(pending.seen_peers.clone()),
                        // Feed every SHA-1 failure into the shield so repeated
                        // corruption flips the relay into STRICT (design §3.2).
                        on_corruption: {
                            let s = Arc::clone(&shield);
                            Some(Arc::new(move |piece_index: u32| {
                                s.on_corruption(piece_index);
                            }))
                        },
                        ..Default::default()
                    }),
                )
                .await
                .map_err(|err| TorrentError::Operation(format!("{err:#}")).message())?;
            let handle = response.into_handle().ok_or_else(|| {
                TorrentError::Operation("torrent was only listed, not started".into()).message()
            })?;
            // Keep the `ManagedTorrent`'s responsive latch in lock-step with the
            // shield: the relay opens the VIDEO session's streams with
            // `responsive = true` (the SUBTITLE session is registered with
            // `responsive = false` and always waits for `Verified` pieces), and
            // the video stream consults this latch per piece. A shield flip to
            // STRICT must therefore reach the latch immediately.
            // `TorrentHandle` is `Arc<ManagedTorrent>`, so it downgrades directly.
            let weak_handle = Arc::downgrade(&handle);
            shield.set_on_mode_change(move |allowed| {
                if let Some(h) = weak_handle.upgrade() {
                    h.set_responsive_allowed(allowed);
                }
            });
            state
                .set_active(&id, handle.id(), handle.clone(), Arc::clone(&shield))
                .map_err(|err| err.message())?;
            (handle, shield)
        }
        SelectionSource::Active(handle, shield) | SelectionSource::WarmupPending(handle, shield) => {
            // Re-selecting a file in an already-live torrent: deliberately do
            // NOT call `update_only_files` here. Pushing the newly chosen
            // indices would re-fill the normal download queue with the whole
            // file and reintroduce the bandwidth starvation this change
            // removes; the FileStream-driven priority pieces (head + tail
            // streams spawned below) already cover on-demand fetching for any
            // file the player reads.
            //
            // The `shield` carried in the source (recovered from the live
            // entry) keeps the corruption history and STRICT escalation alive
            // across a re-selection; the `on_corruption` callback wired at
            // first selection is still live. No fresh-shield fallback exists:
            // an `Active` entry always has a shield by construction.
            (handle.clone(), Arc::clone(shield))
        }
    };

    // A warmup pull promoted this torrent to a live handle; install the
    // entry as `Active` now that playback really begins. Dropping the
    // `WarmupPending` variant aborts the warmup pull and deletes its warmed
    // cache directory, while the pieces it already landed stay in the SHARED
    // `RamPieceStore`, so the relay's first GET is served from RAM with no
    // network wait (design §3.6 sub-second start).
    if matches!(source, SelectionSource::WarmupPending(_, _)) {
        state
            .set_active(&id, handle.id(), handle.clone(), Arc::clone(&shield))
            .map_err(|err| err.message())?;
    }

    let relay = relay::ensure().await?;
    relay.unregister_torrent(&id);
    // Only a non-empty Matroska video can carry the huge embedded `Attachments`
    // block worth probing for; a zero-length file can never be voided, and this
    // keeps `spawn_head_bootstrap`'s `file_len == 0` early-return from leaving
    // the probe unresolved (which would stall the relay's first GET for a full
    // VOID_PROBE_WAIT). Everything else (subtitle, non-MKV) is pre-resolved to
    // "no void" at register time and never waits.
    let video_may_have_attachments = video.length > 0 && is_matroska_path(&video.path);
    // When the RELAY's inline void probe wins the race and lands a `Found`
    // verdict, fire the first-`Cluster` prefetch from here too. The inline probe
    // is the primary path — it judges from the bytes the player's own first GET
    // is already pulling — so without this the prefetch would only ever start on
    // the slower background-bootstrap path. The callback carries a clone of the
    // shared registry so it can install the guard onto the `Entry` from a
    // `'static` context (see [`FirstClusterRegistry`]). Subtitle sessions pass
    // no callback: they are pre-resolved to "no void" and never judge.
    let void_found: relay::VoidFoundCallback = {
        let handle = handle.clone();
        let video_index = video.index;
        let torrent_id = id.clone();
        let entry_id = id.clone();
        let registry = state.first_cluster_registry();
        let ram_registry = Arc::clone(&state.ram_registry);
        Arc::new(move |range| {
            // Anchor the RAM registry's head edge zone at `void.end` here too.
            // The background head bootstrap does this via its own
            // `publish_void_verdict`, but when THIS relay's inline probe wins
            // the void race (the primary path) that bootstrap's verdict either
            // lands late or not at all — leaving `SelectedFileRange.void_end`
            // as `None`, which drops `compute_protected_windows`' head anchor
            // back to `offset_in_torrent` (= 0) so the first-`Cluster` pieces
            // at `void.end` fall OUTSIDE the protected window and get swept by
            // `sweep_stranded_partials` mid-pull. Mirror the bootstrap's
            // `set_void_end` so the inline path anchors identically.
            ram_registry.set_void_end(handle.id(), video_index, Some(range.end));
            log::info!(
                target: "EnteiTrace",
                "torrent_void_end_anchored void_end={} source=relay_inline",
                range.end
            );
            if let Some(prefetch) = spawn_first_cluster_prefetch(
                handle.clone(),
                video_index,
                torrent_id.clone(),
                range.end,
            ) {
                registry.install(&entry_id, Some(prefetch));
            }
        })
    };
    let video_url = relay.register(
        &id,
        handle.clone(),
        Arc::clone(&shield),
        video.index,
        mime_for_path(&video.path),
        video_may_have_attachments,
        // Video uses the responsive (unverified-byte) fast path, gated per piece
        // by the shield: under FAST the player gets bytes the moment they land.
        true,
        state.ram_registry.clone(),
        Some(void_found),
    );
    let subtitle_url = subtitle.as_ref().map(|file| {
        relay.register(
            &id,
            handle.clone(),
            Arc::clone(&shield),
            file.index,
            mime_for_path(&file.path),
            false,
            // A subtitle is decoded/persisted verbatim, so one corrupt byte
            // would be baked into the rendered text forever. It must only ever
            // receive SHA-1-`Verified` bytes, so `responsive = false` even while
            // the shield is FAST (Risks #2).
            false,
            state.ram_registry.clone(),
            None,
        )
    });

    // The `Initializing` handle (from the `Metadata` branch above) already has
    // `only_files` set from `add_torrent`, so no `update_only_files` call is
    // needed (and it would fail outright while still initializing); the `Active`
    // branch already updated the live torrent's file set above.
    if handle.is_paused() {
        let _ = session.unpause(&handle).await;
    }

    // Hand the relay its player-stream readahead, derived from the current RAM
    // budget, so the stream it opens for `mpv` gets a seek-friendly window that
    // fits alongside the head + tail prefetch streams.
    relay.set_player_readahead(player_stream_readahead_bytes(
        state.ram_registry.global().budget(),
    ));

    // Register the live handle and the selected video's range with the RAM
    // registry so the sweeper protects exactly the pieces the player is streaming
    // (and, once the relay resolves the Matroska `void`, anchors the head edge
    // zone past the embedded `Attachments` block). The store itself was already
    // registered by the factory's `create()`; this only wires the handle + range.
    let selected_range = handle.with_metadata(|m| {
        m.file_infos
            .get(video.index)
            .map(|fi| SelectedFileRange {
                file_id: video.index,
                offset_in_torrent: fi.offset_in_torrent,
                len: fi.len,
                void_end: None,
            })
    })
    .ok()
    .flatten();
    state.ram_registry.attach_handle_and_selected(handle.id(), &handle, selected_range);

    // Kick off BOTH prefetch streams right away so head and tail pieces are
    // requested from peers immediately, before the player has even received the
    // URL. With the normal download queue left empty (`only_files = Some(vec![])
    //`), these two `FileStream`s are the ONLY thing pulling pieces — each
    // stream's read window becomes a priority piece in `acquire_piece`, which is
    // tried before the (now-empty) queue. The tail stream (8 MiB) fetches the
    // Matroska Cues / SeekHead so `mpv`'s tail Range GET is served instantly;
    // the head stream (4 MiB) keeps the EBML header and the first playback
    // cluster warm so
    // playback can start the moment `mpv` sends its first GET.
    let tail_prefetch = spawn_tail_prefetch(
        handle.clone(),
        video.index,
        id.clone(),
        video.length,
    );
    state
        .set_tail_prefetch(&id, tail_prefetch)
        .map_err(|err| err.message())?;
    let head_bootstrap = spawn_head_bootstrap(
        handle.clone(),
        video.index,
        id.clone(),
        id.clone(),
        video.length,
        state.ram_registry.clone(),
        state.first_cluster_registry(),
    );
    state
        .set_head_bootstrap(&id, head_bootstrap)
        .map_err(|err| err.message())?;

    // Arm the upload-stop monitor: while we are leeching we upload at the tiny
    // `UPLOAD_RATE_LIMIT_BYTES_PER_SEC` to earn tit-for-tat priority, and this
    // 1 s poll flips librqbit's `disable_upload` to `true` the moment every
    // SELECTED piece has landed (`stats.finished`). With `only_files` empty the
    // normal download queue never completes on its own, so playback-end is the
    // realistic stop path — `cancel_torrent` (below) stops the upload
    // immediately and independently of this monitor.
    state
        .set_upload_stop(&id, Some(spawn_upload_stop_monitor(handle.clone())))
        .map_err(|err| err.message())?;

    // 1 s peer-metrics trace logger (design §2): the evidence line that turns
    // "why is throughput only 130 KB/s" into a fact. Scoped to this torrent's
    // session lifetime (aborted with the rest of the guards on teardown), so it
    // never outlives the handle it polls.
    state
        .set_peer_metrics(&id, Some(spawn_peer_metrics_logger(handle.clone())))
        .map_err(|err| err.message())?;

    // Hand the URL to the player immediately. The relay's `wait_streamable`
    // already blocks `mpv`'s first Range GET until data is flowing, so waiting
    // for the first byte / the Matroska header here (previously up to 20s of a
    // synchronous block) was a pure double-wait that delayed the URL handoff.
    // `mpv` applies its own `alang=ja,jpn` / `sid=no` rules natively, so no
    // track scan or track selection is needed up front either;
    // `inspect_torrent_tracks` still offers the on-demand scan.
    Ok(SelectedTorrentFiles {
        video_url,
        video_name: file_basename(&video.path),
        video_length: video.length,
        subtitle_url,
        subtitle_name: subtitle.as_ref().map(|file| file_basename(&file.path)),
        mkv_tracks: None,
        selected_audio_track: None,
        selected_subtitle_track: None,
    })
}

/// List the Matroska tracks of a torrent file and the auto-selected Japanese
/// audio/subtitle track numbers.
#[tauri::command]
pub async fn inspect_torrent_tracks(
    state: tauri::State<'_, TorrentState>,
    id: String,
    file_index: usize,
) -> Result<MkvTrackReport, String> {
    let entry = state.entry(&id).map_err(|err| err.message())?;
    let (files, handle) = match &entry {
        Entry::Metadata { state, .. } => match state.borrow().clone() {
            Metadata::Ready(pending) => (pending.files.clone(), None),
            Metadata::Resolving | Metadata::Failed(_) => return Ok(MkvTrackReport::default()),
        },
        Entry::Active { handle, .. } | Entry::WarmupPending { handle, .. } => {
            (collect_files(handle), Some(handle.clone()))
        }
    };
    let file = find_file(&files, file_index).map_err(|err| err.message())?;

    let Some(handle) = handle else {
        return Ok(MkvTrackReport::default());
    };

    Ok(read_mkv_track_report(
        &handle,
        file.index,
        &file.path,
        tokio::time::Instant::now() + HEADER_READ_TIMEOUT,
    )
    .await
    .unwrap_or_default())
}

/// Resolve the on-disk directory torrents are written to.
fn resolve_download_dir<R: Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<PathBuf, Box<dyn std::error::Error>> {
    if let Ok(dir) = app.path().app_cache_dir() {
        return Ok(dir.join("torrent"));
    }

    if let Ok(dir) = app.path().app_local_data_dir() {
        return Ok(dir.join("torrent"));
    }

    if cfg!(windows) {
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            let root = PathBuf::from(local_app_data);
            if !root.as_os_str().is_empty() {
                return Ok(root.join("GoRakuDo").join("Entei").join("torrent"));
            }
        }
    }

    Err(TorrentError::Session(
        "could not resolve a writable download directory (cache and local data dirs failed)"
            .into(),
    )
    .into())
}

/// Delete everything inside the plugin's own download folder, keeping the
/// folder itself.
fn purge_download_dir(dir: &std::path::Path) -> std::io::Result<()> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    for entry in entries {
        let entry = entry?;
        let path = entry.path();
        let is_dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
        let removed = if is_dir {
            std::fs::remove_dir_all(&path)
        } else {
            std::fs::remove_file(&path)
        };
        let _ = removed;
    }
    Ok(())
}

pub(crate) fn setup<R: Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<(), Box<dyn std::error::Error>> {
    let download_dir = resolve_download_dir(app)?;
    std::fs::create_dir_all(&download_dir)?;
    let _ = purge_download_dir(&download_dir);
    if let Ok(legacy_root) = app.path().app_local_data_dir() {
        let legacy_dir = legacy_root.join("torrent");
        if legacy_dir != download_dir {
            let _ = purge_download_dir(&legacy_dir);
        }
    }
    // The warmup root lives one directory ABOVE `download_dir` (`<app_cache>/
    // warmup`), so the `purge_download_dir` sweep above cannot reach it; drop
    // every leftover warmed file here so no restart inherits a stale cache
    // (design §3.6: cleanup on exit / next launch).
    let warmup_root = download_dir
        .parent()
        .unwrap_or(&download_dir)
        .join("warmup");
    let _ = warmup::purge_root(&warmup_root);
    app.manage(TorrentState::new(download_dir));
    Ok(())
}

pub(crate) fn on_exit<R: Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(state) = app.try_state::<TorrentState>() {
        if let Ok(mut entries) = state.entries_lock() {
            for entry in entries.values_mut() {
                TorrentState::abort_entry_tail_prefetch(entry);
            }
        }
        // Stop the background sweeper before purging so it cannot race the
        // teardown for bytes that are about to be freed anyway.
        state.sweeper_cancel.cancel();
        state.ram_registry.purge_all();
        let _ = purge_download_dir(&state.download_dir);
        // Drop every warmed file (the guard drops above already aborted the
        // pulls and removed their per-file dirs; this catches anything that
        // survived an abort race).
        let _ = warmup::purge_root(&state.warmup_root);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::torrent::tentacle::{IDLE_TIMEOUT_FAST, IDLE_TIMEOUT_STRICT};
    use librqbit::storage::TorrentStorage;
    use librqbit::TorrentMetaV1Info;

    #[test]
    fn playback_critical_prefetch_never_pauses_before_first_frame() {
        // The startup deadlock: with an empty player buffer the stall risk is
        // raised (buffered-ahead = 0). The gate used to key on `playhead > 0`,
        // but that mirror is the RELAY's served-byte cursor — it flips `> 0`
        // the moment mpv reads the EBML header (or seeks), long before the
        // first `Cluster` decodes, which latched the gate ON and starved the
        // startup reads. It must key on `first_frame_drawn` instead: mpv has
        // reported a real `time-pos`, proving a frame decoded.
        let stalled_at_start = tentacle::StreamerSnapshot {
            consume_rate: 0.0,
            consume_idle: true,
            runway_secs: Some(0.0),
            risk_on: true,
            goodput_samples: 0,
            playhead_offset: 15 * 1024, // the 15 KiB EBML header was served
            first_frame_drawn: false,
            buffered_ahead_bytes: 0,
        };
        assert!(stalled_at_start.prefetch_paused(), "raw risk is ON");
        assert!(
            !stalled_at_start.playback_critical_paused(),
            "a raised risk before the first frame drawn must NOT pause \
             playback-critical prefetch — even with playhead > 0 (a header read)"
        );

        // Once mpv has drawn a frame, the risk gate applies again: that is a
        // genuine mid-playback stall and the bandwidth belongs to the live
        // stream. This is the explicit verification-gate assertion.
        let stalled_after_first_frame = tentacle::StreamerSnapshot {
            first_frame_drawn: true,
            ..stalled_at_start
        };
        assert!(stalled_after_first_frame.first_frame_drawn);
        assert!(stalled_after_first_frame.prefetch_paused());
        assert!(
            stalled_after_first_frame.playback_critical_paused(),
            "prefetch_paused && first_frame_drawn must pause \
             playback-critical prefetch"
        );

        // No risk -> never paused, regardless of the frame state.
        let healthy = tentacle::StreamerSnapshot {
            risk_on: false,
            first_frame_drawn: true,
            ..stalled_at_start
        };
        assert!(!healthy.playback_critical_paused());
    }

    #[test]
    fn rejects_invalid_magnets() {
        assert!(validate_magnet("").is_err());
        assert!(validate_magnet("https://example.com/a.torrent").is_err());
        assert!(validate_magnet("magnet:?dn=no-infohash").is_err());
        assert!(
            validate_magnet("magnet:?xt=urn:btih:cab507494d02ebb1178b38f2e9d7be299c86b862").is_ok()
        );
    }

    #[test]
    fn recognizes_matroska_paths() {
        assert!(is_matroska_path("Show/Episode 01.mkv"));
        assert!(is_matroska_path("EP01.MKV"));
        assert!(is_matroska_path("clip.webm"));
        assert!(!is_matroska_path("Episode 01.mp4"));
        assert!(!is_matroska_path("Episode 01.srt"));
        assert!(!is_matroska_path("mkv"));
    }

    #[test]
    fn maps_states_to_labels() {
        assert_eq!(
            state_label(&TorrentStatsState::Initializing { paused: false }),
            "initializing"
        );
        assert_eq!(state_label(&TorrentStatsState::Live), "live");
        assert_eq!(state_label(&TorrentStatsState::Paused), "paused");
        assert_eq!(state_label(&TorrentStatsState::Error), "error");
    }

    fn byte_buf(value: &'static [u8]) -> ByteBufOwned {
        ByteBufOwned(Bytes::from_static(value))
    }

    /// The info dictionary librqbit hands back from `list_only` is already
    /// validated, so the tests build it the same way.
    fn multi_file_info() -> ValidatedTorrentMetaV1Info<ByteBufOwned> {
        TorrentMetaV1Info {
            name: Some(byte_buf(b"Show")),
            pieces: byte_buf(&[0u8; 20]),
            piece_length: 16384,
            files: Some(vec![
                librqbit::TorrentMetaV1File {
                    length: 1024,
                    path: vec![byte_buf(b"Show"), byte_buf(b"Episode 01.mkv")],
                    attr: None,
                    sha1: None,
                    symlink_path: None,
                },
                librqbit::TorrentMetaV1File {
                    length: 2048,
                    path: vec![byte_buf(b"Show"), byte_buf(b"Episode 01.srt")],
                    attr: None,
                    sha1: None,
                    symlink_path: None,
                },
            ]),
            ..Default::default()
        }
        .validate()
        .expect("validated info")
    }

    #[test]
    fn lists_metadata_files_with_librqbit_indices() {
        let info = multi_file_info();
        let files = files_from_info(&info);
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].index, 0);
        assert_eq!(files[0].path, "Show/Episode 01.mkv");
        assert_eq!(files[0].length, 1024);
        assert_eq!(files[1].index, 1);
        assert_eq!(files[1].path, "Show/Episode 01.srt");
        assert_eq!(name_from_info(&info), "Show");
    }

    #[test]
    fn finds_files_by_index_only() {
        let files = files_from_info(&multi_file_info());
        assert_eq!(find_file(&files, 1).expect("index 1").path, "Show/Episode 01.srt");
        assert!(find_file(&files, 2).is_err());
    }

    #[test]
    fn pending_status_reports_no_download() {
        let pending = PendingTorrent {
            info_hash: "abc".into(),
            name: "Show".into(),
            files: files_from_info(&multi_file_info()),
            torrent_bytes: Bytes::new(),
            seen_peers: Vec::new(),
        };
        let status = metadata_status("torrent-0", "magnet-hash", &Metadata::Ready(pending));
        assert_eq!(status.state, "metadata");
        assert_eq!(status.info_hash, "abc");
        assert_eq!(status.progress_bytes, 0);
        assert_eq!(status.total_bytes, 0);
        assert_eq!(status.download_speed_mbps, 0.0);
        assert!(!status.playable);
        assert!(!status.finished);
        assert!(status.error.is_none());
        assert_eq!(status.files.len(), 2);
    }

    #[test]
    fn resolving_status_has_no_files_and_no_error() {
        let status = metadata_status("torrent-1", "abcdef", &Metadata::Resolving);
        assert_eq!(status.state, "metadata");
        assert_eq!(status.info_hash, "abcdef");
        assert!(status.files.is_empty());
        assert!(status.error.is_none());
    }

    #[test]
    fn failed_resolution_reports_the_reason() {
        let status = metadata_status(
            "torrent-2",
            "abcdef",
            &Metadata::Failed("metadata resolution timed out after 120s".into()),
        );
        assert_eq!(status.state, "error");
        assert_eq!(
            status.error.as_deref(),
            Some("metadata resolution timed out after 120s")
        );
        assert!(status.files.is_empty());
    }

    #[test]
    fn reads_the_infohash_from_the_magnet() {
        assert_eq!(
            magnet_info_hash("magnet:?xt=urn:btih:CAB507494D02EBB1178B38F2E9D7BE299C86B862&dn=x"),
            "cab507494d02ebb1178b38f2e9d7be299c86b862"
        );
        assert_eq!(
            magnet_info_hash("magnet:?dn=x&xt=urn:btih:abc123&tr=udp%3A%2F%2Fy"),
            "abc123"
        );
    }

    #[test]
    fn selection_requires_resolved_metadata() {
        let (_sender, receiver) = watch::channel(Metadata::Resolving);
        let entry = Entry::Metadata {
            info_hash: "abc".into(),
            state: receiver,
        };
        assert!(matches!(
            selection_source(&entry),
            Err(TorrentError::Operation(_))
        ));
    }

    #[test]
    fn player_stream_readahead_scales_with_budget() {
        const MIB: usize = 1024 * 1024;
        // Android (64 MiB budget) -> 16 MiB player window; with head + tail
        // (8 MiB each) the three streams fit in half the budget.
        assert_eq!(player_stream_readahead_bytes(64 * MIB), 16 * MIB as u64);
        // Desktop (256 MiB budget) -> the 32 MiB ceiling.
        assert_eq!(player_stream_readahead_bytes(256 * MIB), 32 * MIB as u64);
        // Tiny / huge budgets clamp to the 4-32 MiB band.
        assert_eq!(player_stream_readahead_bytes(4 * MIB), 4 * MIB as u64);
        assert_eq!(player_stream_readahead_bytes(0), 4 * MIB as u64);
        assert_eq!(player_stream_readahead_bytes(1024 * MIB), 32 * MIB as u64);
    }

    #[test]
    fn computes_tail_prefetch_offsets() {
        assert_eq!(tail_prefetch_offset(0), None);
        assert_eq!(tail_prefetch_offset(TAIL_PREFETCH_MIN_FILE_LEN), None);
        // Between the small-file floor (64 KiB) and the window size (128 KiB)
        // the offset clamps to the start of the file (the tail stream simply
        // reads from byte 0). Once the file exceeds the window the offset backs
        // off from EOF by exactly the window, so a 1 MiB file tails the last
        // 128 KiB, not the whole file.
        assert_eq!(tail_prefetch_offset(TAIL_PREFETCH_MIN_FILE_LEN + 1), Some(0));
        assert_eq!(tail_prefetch_offset(1024 * 1024), Some(1024 * 1024 - TAIL_DEMAND_READAHEAD_BYTES));
        assert_eq!(
            tail_prefetch_offset(350 * 1024 * 1024),
            Some(350 * 1024 * 1024 - TAIL_DEMAND_READAHEAD_BYTES)
        );
    }

    #[test]
    fn tail_prefetch_covers_the_configured_window() {
        let file_len = 350 * 1024 * 1024;
        let offset = tail_prefetch_offset(file_len).expect("large file prefetches");
        assert_eq!(offset, file_len - TAIL_DEMAND_READAHEAD_BYTES);
        // The offset + the clamped read pass must reach EOF, otherwise the Cues
        // at the very end of the file are never requested.
        let target = TAIL_DEMAND_READAHEAD_BYTES.min(file_len - offset);
        assert!(offset + target >= file_len);
    }

    /// The `Demand` window the tail stream opens is clamped to the Cues /
    /// SeekHead window (`TAIL_CUES_TARGET_BYTES`, 128 KiB), never the full 8 MiB
    /// `TAIL_PREFETCH_BYTES` cap: the stream only needs the Cues / SeekHead, and
    /// anything wider would queue bandwidth the live playback needs. The stream
    /// itself seeks to the *start* of that window
    /// (`file_len - TAIL_DEMAND_READAHEAD_BYTES`), so `offset + target` always
    /// lands on EOF — the Cues at the very end of the file are covered.
    #[test]
    fn tail_demand_readahead_is_clamped_to_probe_window() {
        const _: () = assert!(TAIL_DEMAND_READAHEAD_BYTES < TAIL_PREFETCH_BYTES);
        assert_eq!(TAIL_DEMAND_READAHEAD_BYTES, TAIL_CUES_TARGET_BYTES);
        for file_len in [
            TAIL_PREFETCH_MIN_FILE_LEN + 1,
            1024 * 1024,
            350 * 1024 * 1024,
        ] {
            let Some(offset) = tail_prefetch_offset(file_len) else {
                continue;
            };
            let target = TAIL_DEMAND_READAHEAD_BYTES
                .min(TAIL_PREFETCH_BYTES)
                .min(file_len - offset);
            assert_eq!(offset + target, file_len);
        }
        let file_len = 350 * 1024 * 1024;
        let offset = tail_prefetch_offset(file_len).expect("large file prefetches");
        assert_eq!(offset, file_len - TAIL_DEMAND_READAHEAD_BYTES);
        let target = TAIL_DEMAND_READAHEAD_BYTES
            .min(TAIL_PREFETCH_BYTES)
            .min(file_len - offset);
        assert_eq!(target, TAIL_CUES_TARGET_BYTES);
        assert_eq!(offset + target, file_len);
    }

    /// Dropping a clone of a `TailPrefetchGuard` must NOT abort the underlying
    /// task — only the last reference (or an explicit `abort()`) may. This is
    /// what lets `entry()` clone the guard for inspection without killing a
    /// still-running prefetch. The task parks on a long sleep and only marks
    /// itself complete if it is *never* aborted; since abort is the only way a
    /// parked task leaves its sleep, "handle finished" after an explicit
    /// `abort()` proves the abort landed, while "not finished" after dropping a
    /// clone proves the clone's drop left the task running.
    #[tokio::test]
    async fn dropping_a_clone_does_not_abort_the_task() {
        use tokio::time::{sleep, Duration};
        let task = tauri::async_runtime::spawn(async {
            // Park until aborted; a healthy prefetch would exit on its own.
            sleep(Duration::from_secs(3600)).await;
        });
        let guard = TailPrefetchGuard(Arc::new(PrefetchTask(task)));

        // Clone, then drop the clone: the task must still be parked (running),
        // because the surviving guard keeps a reference alive.
        let clone = guard.clone();
        drop(clone);
        tokio::task::yield_now().await;
        assert!(
            !guard.0.0.inner().is_finished(),
            "dropping a clone must not abort the task"
        );

        // An explicit abort stops it regardless of the surviving guards.
        guard.abort();
        for _ in 0..50 {
            if guard.0.0.inner().is_finished() {
                break;
            }
            sleep(Duration::from_millis(10)).await;
        }
        assert!(
            guard.0.0.inner().is_finished(),
            "explicit abort() must stop the task"
        );
    }

    #[test]
    fn purges_cache_contents_and_keeps_the_directory() {
        let root = std::env::temp_dir().join(format!(
            "entei-torrent-purge-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let nested = root.join("Show").join("Season 1");
        std::fs::create_dir_all(&nested).expect("nested dirs");
        std::fs::write(nested.join("Episode 01.mkv"), b"partial").expect("nested file");
        std::fs::write(root.join("stray.part"), b"x").expect("root file");

        purge_download_dir(&root).expect("purge");

        assert!(root.is_dir(), "the cache directory itself must survive");
        assert_eq!(
            std::fs::read_dir(&root).expect("read dir").count(),
            0,
            "every leftover entry must be gone"
        );

        let _ = std::fs::remove_dir_all(&root);
        assert!(purge_download_dir(&root).is_ok());
    }
    // === AdaptiveShield + RamPieceStore end-to-end (design §3.2 / §3.3) ======
    //
    // The full `select_torrent_files` wiring needs a live `ManagedTorrent` (it
    // only exists inside a running librqbit session), so this exercises the
    // exact tentacle data path the relay opens instead: one shield instance is
    // wired to BOTH the `on_corruption` and the mode-change latch, and the RAM
    // store's `pread_available` / `on_piece_hash_failed` respond to it.

    /// Build a real single-file `TorrentMetadata` (same reactor requirement as
    /// the piece_store tests: `create_torrent` parks blocking threads through a
    /// `BlockingSpawner`, so a runtime must be entered for the whole call).
    fn integration_metadata(len: u64, piece_len: u32) -> (Arc<librqbit::TorrentMetadata>, Vec<u8>, tempfile::TempDir) {
        let dir = tempfile::TempDir::new().unwrap();
        let file_path = dir.path().join("video.bin");
        let content: Vec<u8> = (0..len as usize).map(|i| (i.wrapping_mul(31) % 251) as u8).collect();
        std::fs::write(&file_path, &content).unwrap();
        let rt = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .unwrap();
        let _guard = rt.enter();
        let spawner = librqbit::spawn_utils::BlockingSpawner::new(1);
        let result = rt.block_on(async {
            librqbit::create_torrent(
                dir.path(),
                librqbit::CreateTorrentOptions {
                    name: Some("video"),
                    piece_length: Some(piece_len),
                    ..Default::default()
                },
                &spawner,
            )
            .await
        })
        .unwrap();
        let torrent_bytes = result.as_bytes().unwrap().to_vec();
        let info: librqbit::TorrentMetaV1Info<_> = result.as_info().info.data.clone();
        let info = info.validate().unwrap();
        let file_infos: Vec<librqbit::file_info::FileInfo> = info
            .iter_file_details_ext()
            .map(|fd| librqbit::file_info::FileInfo {
                relative_filename: fd.details.filename.to_pathbuf(),
                offset_in_torrent: fd.offset,
                piece_range: fd.pieces,
                len: fd.details.len,
                attrs: fd.details.attrs(),
            })
            .collect();
        let meta = Arc::new(librqbit::TorrentMetadata {
            info,
            torrent_bytes: torrent_bytes.clone().into(),
            info_bytes: torrent_bytes.into(),
            file_infos,
        });
        (meta, content, dir)
    }

    /// The `on_corruption` hook the `select_torrent_files` Metadata branch wires
    /// into `AddTorrentOptions`, extracted so the test drives the same closure.
    fn on_corruption_hook(shield: &Arc<AdaptiveShield>) -> Arc<dyn Fn(u32) + Send + Sync> {
        let s = Arc::clone(shield);
        Arc::new(move |piece_index: u32| {
            s.on_corruption(piece_index);
        })
    }

    #[test]
    fn shield_store_and_hooks_end_to_end() {
        let registry = RamPieceRegistry::with_budget(64 * 1024 * 1024);
        let (meta, content, _dir) = integration_metadata(2 * 1024 * 1024, 256 * 1024);
        let shield = AdaptiveShield::new(true);

        // 1) FAST after the first corruption; the store still serves what it has.
        let hook = on_corruption_hook(&shield);
        hook(0);
        assert!(shield.is_responsive(), "1st corruption keeps FAST");
        assert_eq!(shield.current_idle_timeout(), IDLE_TIMEOUT_FAST);

        // Write piece 0 and let a `pread_available` (the relay's responsive read)
        // copy it back while it is still unverified.
        let mut store = RamPieceStore::new_test(registry.clone(), 0);
        store.init_for_test(&meta).unwrap();
        let lengths = *meta.lengths();
        let piece_len = lengths.piece_length(lengths.validate_piece_index(0).unwrap()) as usize;
        store.pwrite_all(0, 0, &content[..piece_len]).unwrap();
        let mut scratch = vec![0u8; piece_len];
        let got = store.pread_available(0, 0, &mut scratch).unwrap().unwrap();
        assert_eq!(got, piece_len, "unverified bytes are served while FAST");
        assert_eq!(&scratch[..got], &content[..piece_len]);

        // 2) A second corruption flips STRICT and the mode-change latch follows.
        let latch = Arc::new(std::sync::atomic::AtomicBool::new(true));
        {
            let l = Arc::clone(&latch);
            shield.set_on_mode_change(move |allowed| l.store(allowed, std::sync::atomic::Ordering::SeqCst));
        }
        hook(0);
        assert!(!shield.is_responsive(), "2nd corruption enters STRICT");
        assert!(!latch.load(std::sync::atomic::Ordering::SeqCst), "set_responsive_allowed(false) fired");
        assert_eq!(shield.current_idle_timeout(), IDLE_TIMEOUT_STRICT);
        // `on_piece_hash_failed` drops the unverified bytes the moment the piece
        // fails SHA-1, freeing the RAM budget exactly.
        let filled_before = registry.global().filled();
        store.on_piece_hash_failed(lengths.validate_piece_index(0).unwrap()).unwrap();
        assert!(registry.global().filled() < filled_before, "hash-failed piece freed RAM");
        assert_eq!(store.readable_run(0, 0), Some(0), "failed piece reads nothing");
        assert_eq!(
            store.pread_available(0, 0, &mut [0u8; 16]).unwrap(),
            Some(0),
            "failed piece serves nothing"
        );

        // 3) A seek `reset()` returns FAST while preserving the cycle.
        assert_eq!(shield.snapshot().cycle, 1);
        shield.reset();
        assert!(shield.is_responsive(), "seek reset returns FAST");
        assert!(latch.load(std::sync::atomic::Ordering::SeqCst), "set_responsive_allowed(true) fired");
        assert_eq!(shield.snapshot().cycle, 1, "reset preserves the ladder");
        assert_eq!(shield.current_idle_timeout(), IDLE_TIMEOUT_FAST);
    }

    /// Build a real librqbit session + a live handle over a single-file torrent
    /// and install it as a `WarmupPending` entry, so the check-ON -> OFF ->
    /// (re-ON | play) sequence can be driven through `cancel_warmup_inner`.
    async fn warmup_pending_fixture() -> (TorrentState, String, tempfile::TempDir) {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let content = vec![0u8; 2 * 1024 * 1024];
        std::fs::write(dir.path().join("video.bin"), &content).unwrap();
        let download_dir = dir.path().join("download");
        std::fs::create_dir_all(&download_dir).expect("download dir");

        let state = TorrentState::new(download_dir);
        let session = state.session().await.expect("session");

        let spawner = librqbit::spawn_utils::BlockingSpawner::new(1);
        let result = librqbit::create_torrent(
            dir.path(),
            librqbit::CreateTorrentOptions {
                name: Some("video"),
                piece_length: Some(256 * 1024),
                ..Default::default()
            },
            &spawner,
        )
        .await
        .unwrap();
        let torrent_bytes = result.as_bytes().unwrap().to_vec();
        let response = session
            .add_torrent(
                AddTorrent::TorrentFileBytes(torrent_bytes.into()),
                Some(AddTorrentOptions {
                    only_files: Some(Vec::new()),
                    overwrite: true,
                    ..Default::default()
                }),
            )
            .await
            .unwrap();
        let handle = response.into_handle().expect("live handle");

        let id = state.next_id();
        {
            let mut entries = state.entries_lock().unwrap();
            entries.insert(
                id.clone(),
                Entry::WarmupPending {
                    torrent_id: handle.id(),
                    handle,
                    shield: AdaptiveShield::new(true),
                    info_hash: "abcdef0123456789abcd".to_string(),
                    warmup: None,
                },
            );
        }
        (state, id, dir)
    }

    #[tokio::test]
    async fn set_active_adopts_the_warmup_guard_instead_of_aborting_it() {
        // Reproduce the Stream Now discard: the user checks a file (warmup pull
        // starts), then hits play, and `select_torrent_files` promotes the
        // `WarmupPending` entry to `Active`. The promotion used to `abort_
        // warmup` the pull and delete its cache dir, so the 0.7 s of warmed
        // head/tail was thrown away and `head_bootstrap` / `tail_prefetch` had
        // to re-fetch the same bytes from zero.
        let (state, id, dir) = warmup_pending_fixture().await;

        // Give the entry a REAL guard whose pull is already running, plus a
        // warmed cache dir on disk, exactly like a user's check-ON leaves the
        // world (the fixture installs `warmup: None`).
        let (handle, info_hash) = match state.entry(&id).unwrap() {
            Entry::WarmupPending { handle, info_hash, .. } => (handle, info_hash),
            _other => panic!("expected WarmupPending, got a different Entry variant"),
        };
        let video_len = handle
            .with_metadata(|m| m.file_infos.first().map(|fi| fi.len))
            .unwrap_or(None)
            .unwrap_or(0);
        assert!(video_len > 0, "fixture handle is live");
        let video_index = 0;
        let cache_dir = warmup::cache_dir(state.warmup_root(), &info_hash, video_index);
        std::fs::create_dir_all(&cache_dir).expect("create warmed cache dir");
        std::fs::write(cache_dir.join("head.bin"), b"head").expect("write head");
        let cancel = CancellationToken::new();
        let guard = WarmupGuard::new(
            spawn_warmup_pull(
                handle.clone(),
                video_index,
                video_len,
                cache_dir.clone(),
                state.ram_registry.clone(),
                cancel.clone(),
            ),
            cancel.clone(),
            cache_dir.clone(),
        );
        if let Entry::WarmupPending { warmup, .. } = state.entries_lock().unwrap().get_mut(&id).unwrap() {
            *warmup = Some(guard);
        }

        // Stream Now: promote the entry to `Active`.
        state
            .set_active(&id, handle.id(), handle.clone(), AdaptiveShield::new(true))
            .expect("set_active succeeds");

        // The pull must still be alive (its token NOT cancelled) and the warmed
        // cache dir must still be on disk: nothing was thrown away.
        let entry = state.entry(&id).expect("entry survives");
        let Entry::Active { warmup, .. } = &entry else {
            panic!("entry is Active after set_active");
        };
        let adopted = warmup.as_ref().expect("the warmup guard was carried over");
        assert!(
            !adopted.is_cancelled(),
            "the adopted warmup pull is still running (token not cancelled)"
        );
        assert!(
            cache_dir.join("head.bin").exists(),
            "the warmed cache dir survived the promotion"
        );

        // Teardown still reaches the adopted guard through `Entry::Active`'s
        // `abort_warmup` path: cancelling now aborts the pull (its token is
        // cancelled by the guard's teardown) and deletes the warmed dir, so no
        // warmed file outlives the torrent. The entry keeps living as `Active`
        // with the guard slot cleared.
        cancel_warmup_inner(&state, &id).expect("cancel succeeds");
        assert!(!cache_dir.exists(), "cancel deleted the warmed cache dir");
        let entry = state.entry(&id).expect("entry survives cancel");
        assert!(
            matches!(entry, Entry::Active { .. }),
            "cancel keeps the Active entry"
        );
        drop(dir);
    }

    #[tokio::test]
    async fn cancel_warmup_keeps_the_entry_for_recheck_and_playback() {
        let (state, id, _dir) = warmup_pending_fixture().await;

        // Check ON -> OFF: the cancel must NOT remove the entry.
        cancel_warmup_inner(&state, &id).expect("cancel succeeds");
        let entry_after_cancel = state.entry(&id).expect("entry survives cancel");
        assert!(
            matches!(entry_after_cancel, Entry::WarmupPending { .. }),
            "cancel keeps the WarmupPending entry (re-check / play stays reachable)"
        );

        // Check ON -> OFF -> re-ON: a second warmup still reads a live length
        // through the SAME handle (proving it was not torn down).
        let entry = state.entry(&id).unwrap();
        if let Entry::WarmupPending { handle, .. } = entry {
            let video_len = handle
                .with_metadata(|m| m.file_infos.first().map(|fi| fi.len))
                .unwrap_or(None)
                .unwrap_or(0);
            assert!(video_len > 0, "the handle is still usable after cancel");
        }

        // Check ON -> OFF -> play: `select_torrent_files`'s source resolution
        // succeeds (no `UnknownTorrent` dead-end) because the entry is live.
        let entry = state.entry(&id).unwrap();
        let source = selection_source(&entry).expect("source resolves");
        assert!(
            matches!(source, SelectionSource::WarmupPending(_, _)),
            "the entry still offers a WarmupPending selection source"
        );
    }
}
