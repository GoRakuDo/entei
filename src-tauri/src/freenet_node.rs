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
//! - **Local mode only.** The node never joins the ring: no transport, no
//!   gateways, no peers. It is a local contract store + client API.
//! - **Quietly self-healing.** A start or run failure restarts the node with
//!   exponential backoff, for as long as the app lives (see
//!   [`backoff_secs`] and [`supervise`]). Nothing reaches the UI: the only
//!   trace is the journal.
//! ---------------------------------------------------------------------------

use std::{
    net::Ipv4Addr,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

use tauri::{AppHandle, Manager};

/// Port the web layer dials. Kept as one constant so it cannot drift from
/// `FREENET_TIMELINE_DEFAULT_WS_URL` (which hard-codes 7509).
const NODE_PORT: u16 = 7509;

/// The timeline contract instance this app hosts (see
/// `apps/web/src/features/timeline/freenet-timeline.ts`, which pins the same id).
const TIMELINE_CONTRACT_ID: &str = "97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C";

/// The contract's initial state: an empty timeline (`[]`), matching
/// `crates/entei-freenet-contract/initial_state.json`.
const TIMELINE_INITIAL_STATE: &[u8] = b"[]";

/// The bundled contract WASM. `build.rs` copies it to `OUT_DIR` and sets the cfg
/// when the artifact is committed; without it the app still runs (the timeline
/// falls back to local-only) and the reason reaches the trace journal.
#[cfg(entei_freenet_contract_wasm)]
const TIMELINE_CONTRACT_WASM: &[u8] =
    include_bytes!(concat!(env!("OUT_DIR"), "/entei_freenet_contract.wasm"));

/// Directory (under `app_data_dir`) that holds the node's contracts, delegates,
/// secrets, database and wasmtime compile cache.
const NODE_DIR_NAME: &str = "freenet-node";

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
                report(
                    &app,
                    "node_port_busy",
                    serde_json::json!({ "port": NODE_PORT, "error": error }),
                );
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
        serde_json::json!({ "port": NODE_PORT, "data_dir": dirs.data.display().to_string() }),
    );

    // The node owns a tokio runtime for its whole life, so it is driven to
    // completion here; this thread does nothing else until it stops.
    match tauri::async_runtime::block_on(run(app, listener, dirs)) {
        Ok(()) => Attempt::Ended,
        Err(error) => Attempt::Failed(format!("{error:#}")),
    }
}

/// Build the local-mode config and serve the client API until the node stops.
async fn run(
    app: &AppHandle,
    listener: std::net::TcpListener,
    dirs: NodeDirs,
) -> anyhow::Result<()> {
    use freenet::config::ConfigArgs;
    use freenet::local_node::OperationMode;

    // `ConfigArgs::default()` is the "operator said nothing" state; everything
    // below is what `freenet local --config-dir … --data-dir …` resolves to.
    let mut args = ConfigArgs::default();
    args.mode = Some(OperationMode::Local);
    // Loopback only, and no companion `::1` listener: the pre-bound listener
    // makes freenet skip the companion bind, which is what we want — the web
    // layer dials the literal `127.0.0.1` and a busy `::1:7509` must not be able
    // to fail the whole node.
    args.ws_api.address = Some(std::net::IpAddr::V4(Ipv4Addr::LOCALHOST));
    args.ws_api.ws_api_port = Some(NODE_PORT);
    args.config_paths.config_dir = Some(dirs.config);
    args.config_paths.data_dir = Some(dirs.data);
    args.config_paths.log_dir = Some(dirs.log.clone());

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

    let mut executor =
        freenet::local_node::Executor::from_config_local(std::sync::Arc::new(config))
            .await
            .map_err(|error| anyhow::anyhow!("node executor: {error}"))?;

    // Host the timeline contract BEFORE the client API starts serving, so the
    // app's own UI never observes a node that lacks the contract it dials.
    host_timeline_contract(app, &mut executor).await;

    freenet::run_local_node_with_listener(executor, socket, listener).await
}

/// PUT the bundled timeline contract into the node unless it is already hosted.
///
/// "Already hosted" is answered by a GET on the same executor the node will
/// serve from, so it cannot disagree with what clients see. A re-PUT would also
/// be safe (the contract merges an `[]` delta to a no-op) but it re-validates the
/// whole stored state through wasmtime on every launch, which is exactly the
/// work that GET just did.
async fn host_timeline_contract(app: &AppHandle, executor: &mut freenet::local_node::Executor) {
    #[cfg(not(entei_freenet_contract_wasm))]
    {
        // No artifact at build time; `build.rs` printed the path it looked for.
        let _ = executor;
        report(
            app,
            "contract_not_bundled",
            serde_json::json!({
                "contract_id": TIMELINE_CONTRACT_ID,
                "reason": "entei_freenet_contract.wasm was absent at build time; see crates/entei-freenet-contract/wasm/README.md",
            }),
        );
    }

    #[cfg(entei_freenet_contract_wasm)]
    {
        match host_timeline_contract_on(executor).await {
            HostOutcome::AlreadyHosted => report(
                app,
                "contract_present",
                serde_json::json!({ "contract_id": TIMELINE_CONTRACT_ID }),
            ),
            HostOutcome::Put { hosted, wasm_bytes } => {
                report(
                    app,
                    "contract_put",
                    serde_json::json!({
                        "contract_id": hosted,
                        "expected": TIMELINE_CONTRACT_ID,
                        "wasm_bytes": wasm_bytes,
                    }),
                );
                // The key is derived from the WASM bytes, so a mismatch means the
                // committed artifact and the pinned id disagree: the node now hosts
                // a contract no UI dials, and the timeline stays empty with no
                // error anywhere. `cargo test --lib freenet_node` catches this at
                // build time; this line catches a build whose artifact was swapped
                // after the fact.
                if hosted != TIMELINE_CONTRACT_ID {
                    report(
                        app,
                        "contract_key_mismatch",
                        serde_json::json!({
                            "hosted": hosted,
                            "expected": TIMELINE_CONTRACT_ID,
                            "hint": "rebuild crates/entei-freenet-contract/wasm/entei_freenet_contract.wasm (see its README)",
                        }),
                    );
                }
            }
            HostOutcome::Failed(error) => report(
                app,
                "contract_put_failed",
                serde_json::json!({
                    "contract_id": TIMELINE_CONTRACT_ID,
                    "error": error,
                    "wasm_bytes": TIMELINE_CONTRACT_WASM.len(),
                }),
            ),
            HostOutcome::IdInvalid(error) => report(
                app,
                "contract_id_invalid",
                serde_json::json!({ "contract_id": TIMELINE_CONTRACT_ID, "error": error }),
            ),
        }
    }
}

/// What [`host_timeline_contract_on`] did, kept free of `AppHandle` so the whole
/// decision is testable against a real executor (see the `hosts_the_bundled…`
/// test, which PUTs the committed WASM into a real node store).
#[cfg(entei_freenet_contract_wasm)]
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

/// The hosting decision, independent of the app handle and of the log sink.
#[cfg(entei_freenet_contract_wasm)]
async fn host_timeline_contract_on(executor: &mut freenet::local_node::Executor) -> HostOutcome {
    match freenet::local_node::contract_is_hosted(executor, TIMELINE_CONTRACT_ID).await {
        Ok(true) => return HostOutcome::AlreadyHosted,
        Ok(false) => {}
        Err(error) => return HostOutcome::IdInvalid(error),
    }

    match freenet::local_node::put_contract(
        executor,
        TIMELINE_CONTRACT_WASM.to_vec(),
        TIMELINE_INITIAL_STATE.to_vec(),
    )
    .await
    {
        Ok(key) => HostOutcome::Put {
            hosted: key.id().to_string(),
            wasm_bytes: TIMELINE_CONTRACT_WASM.len(),
        },
        Err(error) => HostOutcome::Failed(error),
    }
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
    fn the_pinned_contract_id_is_valid_base58_and_matches_the_web_layer() {
        // `apps/web/src/features/timeline/freenet-timeline.ts` pins the same id in
        // `FREENET_TIMELINE_CONTRACT_ID`. A drift here means the app hosts one
        // contract while its UI dials another, and the timeline silently stays
        // empty.
        assert_eq!(
            TIMELINE_CONTRACT_ID,
            "97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C"
        );
        // The id must parse as the node's own key type: a typo would otherwise
        // only surface as a probe failure at runtime.
        let parsed: freenet_stdlib::prelude::ContractInstanceId = TIMELINE_CONTRACT_ID
            .parse()
            .expect("contract id must parse");
        assert_eq!(parsed.to_string(), TIMELINE_CONTRACT_ID);
    }

    #[test]
    fn the_initial_state_is_an_empty_timeline() {
        // `crates/entei-freenet-contract/initial_state.json` is `[]`; the contract
        // parses an empty array as "no posts" and treats empty bytes the same way.
        assert_eq!(TIMELINE_INITIAL_STATE, b"[]");
    }

    #[cfg(entei_freenet_contract_wasm)]
    #[test]
    fn the_embedded_wasm_hashes_to_the_pinned_contract_id() {
        // The one check that catches the real failure mode: a contract source
        // change without rebuilding/replacing the committed WASM. The app would
        // then host a DIFFERENT key than the one the web layer dials, with no
        // error anywhere — just an empty timeline forever.
        use freenet_stdlib::prelude::{ContractCode, ContractInstanceId, Parameters};

        let code = ContractCode::from(TIMELINE_CONTRACT_WASM.to_vec());
        let derived = ContractInstanceId::from_params_and_code(Parameters::from(Vec::new()), code);
        assert_eq!(
            derived.to_string(),
            TIMELINE_CONTRACT_ID,
            "crates/entei-freenet-contract/wasm/entei_freenet_contract.wasm does not match \
             TIMELINE_CONTRACT_ID — rebuild it (see that directory's README) and update the id \
             in both this file and apps/web/src/features/timeline/freenet-timeline.ts"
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

    /// The end-to-end proof for the startup PUT: a REAL local-mode executor over a
    /// temp dir, the same decision the app runs at startup, and the node's own
    /// answer afterwards.
    ///
    /// This is deliberately not mocked. The two things it can catch that no pure
    /// test can are (a) the committed WASM being rejected by wasmtime/the
    /// contract's `validate_state` — a `fdev build` artifact with its header
    /// would pass every hash test above and still fail here — and (b) the probe
    /// and the PUT disagreeing about "hosted", which would make the app re-PUT
    /// (or skip) on every launch.
    #[cfg(entei_freenet_contract_wasm)]
    #[test]
    fn puts_the_bundled_contract_into_a_real_local_node_and_then_finds_it_hosted() {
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

            let first = host_timeline_contract_on(&mut executor).await;
            let second = host_timeline_contract_on(&mut executor).await;
            (first, second)
        });

        let _ = std::fs::remove_dir_all(&root);

        match outcome.0 {
            HostOutcome::Put { hosted, wasm_bytes } => {
                assert_eq!(
                    hosted, TIMELINE_CONTRACT_ID,
                    "the node derived a different key from the bundled WASM"
                );
                assert_eq!(wasm_bytes, TIMELINE_CONTRACT_WASM.len());
            }
            other => panic!("a cold node must be PUT to, got {other:?}"),
        }
        assert!(
            matches!(outcome.1, HostOutcome::AlreadyHosted),
            "after the PUT the probe must report the contract hosted, got {:?}",
            outcome.1
        );
    }
}
