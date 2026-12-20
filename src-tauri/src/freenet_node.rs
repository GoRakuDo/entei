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
//! ---------------------------------------------------------------------------

use std::{
    net::Ipv4Addr,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};

use tauri::{AppHandle, Manager};

/// Port the web layer dials. Kept as one constant so it cannot drift from
/// `FREENET_TIMELINE_DEFAULT_WS_URL` (which hard-codes 7509).
const NODE_PORT: u16 = 7509;

/// Directory (under `app_data_dir`) that holds the node's contracts, delegates,
/// secrets, database and wasmtime compile cache.
const NODE_DIR_NAME: &str = "freenet-node";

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

/// Start the node in the background. Returns immediately: the caller (Tauri's
/// `setup`) must not block on the node, which serves for the life of the app.
pub fn start(app: &AppHandle) {
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }

    let root = match app.path().app_data_dir() {
        Ok(dir) => dir.join(NODE_DIR_NAME),
        Err(error) => {
            // Nothing to fall back to: without an app data dir the node has
            // nowhere to keep its stores, so report and let the app run offline.
            report(app, "node_unavailable", serde_json::json!({ "error": error.to_string() }));
            return;
        }
    };

    let dirs = NodeDirs::under(&root);
    for dir in [&root, &dirs.config, &dirs.data, &dirs.log] {
        if let Err(error) = std::fs::create_dir_all(dir) {
            report(
                app,
                "node_unavailable",
                serde_json::json!({ "error": error.to_string(), "path": dir.display().to_string() }),
            );
            return;
        }
    }

    // Bind first: this is both the "is a node already there?" probe and the
    // hand-off that keeps the port ours (see the module docs).
    let listener = match std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, NODE_PORT)) {
        Ok(listener) => listener,
        Err(error) => {
            // A node — ours from a previous run, or the developer's — already
            // owns the port. Reusing it is the correct outcome, so this is an
            // informational event, not a failure.
            report(
                app,
                "node_port_busy",
                serde_json::json!({ "port": NODE_PORT, "error": error.to_string() }),
            );
            return;
        }
    };

    report(
        app,
        "node_starting",
        serde_json::json!({ "port": NODE_PORT, "data_dir": dirs.data.display().to_string() }),
    );

    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        match run(listener, dirs).await {
            Ok(()) => report(&handle, "node_stopped", serde_json::json!({})),
            Err(error) => report(
                &handle,
                "node_failed",
                serde_json::json!({ "error": format!("{error:#}") }),
            ),
        }
    });
}

/// Build the local-mode config and serve the client API until the app exits.
async fn run(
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
    // layer dials the literal `127.0.0.1` and a busy `::1:7509` must not be
    // able to fail the whole node.
    args.ws_api.address = Some(std::net::IpAddr::V4(Ipv4Addr::LOCALHOST));
    args.ws_api.ws_api_port = Some(NODE_PORT);
    args.config_paths.config_dir = Some(dirs.config);
    args.config_paths.data_dir = Some(dirs.data);
    args.config_paths.log_dir = Some(dirs.log);

    let config = args.build().await?;
    let socket = config.ws_api.clone();

    let executor = freenet::local_node::Executor::from_config_local(std::sync::Arc::new(config))
        .await
        .map_err(|error| anyhow::anyhow!("node executor: {error}"))?;

    freenet::run_local_node_with_listener(executor, socket, listener).await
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
        let dirs = NodeDirs::under(Path::new("/data/app/org.gorakudo.entei"));
        assert_eq!(dirs.config, Path::new("/data/app/org.gorakudo.entei/config"));
        assert_eq!(dirs.data, Path::new("/data/app/org.gorakudo.entei/data"));
        assert_eq!(dirs.log, Path::new("/data/app/org.gorakudo.entei/logs"));
    }

    #[test]
    fn port_matches_the_url_the_web_timeline_dials() {
        // `apps/web/src/features/timeline/freenet-timeline.ts` hard-codes this
        // port in `FREENET_TIMELINE_DEFAULT_WS_URL`; a change here without one
        // there silently disconnects the Home feed.
        assert_eq!(NODE_PORT, 7509);
    }
}
