// The MSVC linker prints "Creating library … .dll.lib and … .dll.exp" for the
// cdylib contract dependencies; Rust surfaces stdout as a warning by default.
#![allow(linker_messages)]

mod discord_oauth;
mod freenet_identity;
mod freenet_node;
mod trace;

/// Canonical signing payload for a directory (案内板) state, shared with the
/// directory contract. Re-exported for an EXTERNAL signing tool — the app holds
/// no directory signing key and deliberately exposes no signing command.
pub use freenet_node::directory_signing_payload;

use std::sync::atomic::{AtomicBool, Ordering};

/// True once the main window has actually been put on screen — because a
/// `show()` call we made succeeded, because we observed `is_visible() == true`,
/// or because the frontend reported its own successful `show()` through the
/// `mark_window_shown` command.
///
/// The startup watchdog needs this to tell "the reveal never landed" apart from
/// "the window is hidden because the USER hid it", which look identical to
/// `is_visible()`. Without it the watchdog re-shows a window the user hid
/// within its 3s window.
static WINDOW_EVER_SHOWN: AtomicBool = AtomicBool::new(false);

/// Watchdog decision, factored out so it can be unit-tested: show ONLY while the
/// window has never been shown. This stays fail-closed in the intended
/// direction — a window that was never revealed is still forced on screen —
/// while never overriding a deliberate hide.
fn watchdog_should_show(ever_shown: bool) -> bool {
    !ever_shown
}

/// Record that the main window is (or just became) visible.
///
/// Also exposed as the `mark_window_shown` app command: the frontend's own
/// `show()` (`reveal-window.ts`) is a `core:window:allow-show` PLUGIN call, so
/// Rust never learns that it succeeded. Without this report a startup whose
/// page-load `show()` failed, but whose frontend reveal worked, left the flag
/// `false` — and a user who hid the window inside the watchdog's 3s window got
/// it re-shown at 3s. The frontend ignores the reply, so a failure here can
/// never break the reveal itself (the watchdog still falls back to observing
/// `is_visible()`); the body is a single atomic store either way.
#[tauri::command]
fn mark_window_shown() {
    WINDOW_EVER_SHOWN.store(true, Ordering::SeqCst);
}

// Native Windows caption controls for the borderless main window. The builder
// extension applies `decorations(false)` + the Win32 child-window controls
// (minimize / maximize / close + Snap Layout) at `on_page_load`.
use tauri_plugin_window_controls::WindowControlsBuilderExt;

/// Dynamically toggle the webview background between opaque (default) and
/// fully transparent (only while libmpv's child HWND paints native video).
/// Windows WebView2 honours alpha 0; anything else is forced opaque by wry.
#[tauri::command]
fn set_webview_transparent(
    window: tauri::WebviewWindow,
    transparent: bool,
) -> Result<(), String> {
    let color = if transparent {
        Some(tauri::utils::config::Color(0, 0, 0, 0))
    } else {
        // Restore the page background (`--entei-bg`, a near-black). Alpha 255
        // keeps WebView2 an opaque compositor layer again.
        Some(tauri::utils::config::Color(0, 0, 0, 255))
    };
    window.set_background_color(color).map_err(|e| e.to_string())
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    if url.starts_with("http://") || url.starts_with("https://") {
        open::that(&url).map_err(|e| e.to_string())
    } else {
        Err("invalid url scheme".to_string())
    }
}

#[cfg(windows)]
fn install_console_ctrl_handler() {
    unsafe {
        #[link(name = "kernel32")]
        extern "system" {
            fn SetConsoleCtrlHandler(
                handler_routine: Option<unsafe extern "system" fn(u32) -> i32>,
                add: i32,
            ) -> i32;
        }
        unsafe extern "system" fn ctrl_handler(ctrl_type: u32) -> i32 {
            // CTRL_C_EVENT = 0, CTRL_BREAK_EVENT = 1, CTRL_CLOSE_EVENT = 2
            if ctrl_type <= 2 {
                std::process::exit(0);
            }
            0
        }
        let _ = SetConsoleCtrlHandler(Some(ctrl_handler), 1);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(windows)]
    install_console_ctrl_handler();

    // Android only: route the Rust `log` facade to logcat. After this, every
    // `log::error!`/`log::info!` in the app and its plugins reaches `adb
    // logcat`, and the trace journal is mirrored live under the `EnteiTrace`
    // tag (see `trace::emit_to_logcat`). Without it a Release APK's internal
    // errors and panics are invisible — `run-as` is unavailable there, so the
    // on-disk trace file cannot be pulled over `adb` either.
    // `Trace`-level noise from dependencies stays suppressed; the `EnteiTrace`
    // target is opened up to Info so the full journal (emitted at Info) flows.
    #[cfg(target_os = "android")]
    {
        use log::LevelFilter;
        android_logger::init_once(
            android_logger::Config::default()
                .with_max_level(LevelFilter::Info)
                .with_tag("EnteiTrace")
                // Default everything to Warn, but let the trace journal's
                // "EnteiTrace" target through at Info so the full journal
                // streams while dependency noise stays suppressed.
                .with_filter(
                    android_logger::FilterBuilder::new()
                        .parse("warn,EnteiTrace=info")
                        .build(),
                ),
        );
    }

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_mpv::init())
        // Native subtitle parsing / media filename parsing / LazySync offset
        // estimation. The commands run their CPU-bound work on the blocking
        // thread pool, so the webview never waits for a 3 000-cue parse.
        .plugin(tauri_plugin_subtitles::init())
        // Unified native external modules: yt-dlp, torrent, Jimaku, Nadeshiko,
        // and Yomitan dictionary engine.
        .plugin(tauri_plugin_modules::init())
        // Native AnkiConnect transport: outside the webview PNA/CORS boundary.
        .plugin(tauri_plugin_anki::init())
        // Embedded SQLite (`entei.db`): single source of truth for user data.
        .plugin(tauri_plugin_database::init())
        // Native file dialog: the only way to obtain an absolute path for a
        // "choose media" click, because WebView2 never exposes `File.path`.
        .plugin(tauri_plugin_dialog::init())
        // Native Windows caption controls: with the main window built
        // borderless below, this draws the OS minimize / maximize / close
        // buttons (with Windows 11 Snap Layout support) above the WebView2.
        // No frontend integration — no JS, no capability.
        .plugin(tauri_plugin_window_controls::init())
        // External link guard: intercept any navigation to an external HTTP(S)
        // URL and open it in the user's default system browser, keeping the
        // internal WebView2 shell strictly inside the Entei app.
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("external-link-guard")
                .on_navigation(|_webview, url| {
                    let scheme = url.scheme();
                    if scheme == "http" || scheme == "https" {
                        let host = url.host_str().unwrap_or("");
                        if host != "tauri.localhost"
                            && host != "localhost"
                            && host != "127.0.0.1"
                            && host != "ipc.localhost"
                        {
                            let _ = open::that(url.as_str());
                            return false; // prevent navigating the app webview away
                        }
                    }
                    true
                })
                .build(),
        )
        // Trace log: the web layer's only way to write the action journal.
        // `trace_log` appends a batch, `trace_dir_path` reports where the
        // files live. Both are app commands (no plugin capability needed).
        .invoke_handler(tauri::generate_handler![
            trace::trace_log,
            trace::trace_dir_path,
            open_external_url,
            set_webview_transparent,
            // Discord OAuth2 (Authorization Code + PKCE) for onboarding. App
            // command like the ones above: no capability entry — this crate
            // declares no app ACL manifest, so `generate_handler!` commands are
            // callable as-is (`webview/mod.rs` only consults the ACL for
            // `plugin:` commands, for a remote origin, or when the app HAS a
            // permission manifest).
            discord_oauth::discord_oauth_start,
        // Android callback delivery: Kotlin forwards the App Link / deep-link
        // URL here after `onNewIntent`; never traced (the URL carries the
        // short-lived authorization code).
        discord_oauth::discord_oauth_callback,
            // Latest locally saved Discord avatar (one-time startup migration).
            // No arguments and no trace entry: the returned local path never
            // reaches the log file.
            discord_oauth::discord_latest_avatar_path,
            // Freenet identity (docs/FREENET_SOCIAL_TIMELINE.md §10.4): the
            // local signing key used by the timeline. `create`/`unlock` take a
            // password, so the web layer calls them through the RAW `invoke`
            // (never `tracedInvoke`) and these commands never journal args.
            //
            // No capability entry today (this crate declares no app ACL
            // manifest). REVISIT IF THAT EVER CHANGES: an app permission
            // manifest would make these ACL-gated, and a missing entry would
            // break signing silently — check every command below against
            // `capabilities/*.json` at that point.
            freenet_identity::freenet_identity_status,
            freenet_identity::freenet_identity_create,
            freenet_identity::freenet_identity_unlock,
            freenet_identity::freenet_identity_lock,
            freenet_identity::freenet_timeline_sign_post,
            freenet_identity::freenet_timeline_sign_like,
            freenet_identity::freenet_timeline_sign_delete,
            // Profile contract (docs §10.5): the instance id for any identity
            // (JS has no blake3) and the signer for this device's own profile.
            // `freenet_profile_publish` SIGNS ONLY — the web layer sends the
            // result over its profile WebSocket client.
            freenet_identity::freenet_profile_contract_id,
            freenet_identity::freenet_profile_publish,
            // Handle contract (docs §10.13): one signed claim per handle. Same
            // split as the profile — `sign_claim` / `sign_release` SIGN ONLY,
            // the web layer PUTs/UPDATEs/GETs over its one WebSocket client,
            // and the instance id + bundled WASM come from this binary because
            // JavaScript has neither blake3 nor the contract code.
            freenet_identity::freenet_handle_instance_id,
            freenet_identity::freenet_handle_contract_wasm,
            freenet_identity::freenet_handle_sign_claim,
            freenet_identity::freenet_handle_sign_release,
            // Identity backup contract (Discord-keyed encrypted identity blob):
            // same split — instance id + bundled WASM + signer here, the web
            // layer GETs/PUTs/UPDATEs over its one WebSocket client.
            // `freenet_identity_export_backup` / `freenet_identity_import_backup`
            // carry the encrypted identity file; `import` takes the password and
            // is therefore called through the RAW `invoke` (never traced).
            freenet_identity::freenet_identity_backup_instance_id,
            freenet_identity::freenet_identity_backup_contract_wasm,
            freenet_identity::freenet_identity_backup_sign,
            freenet_identity::freenet_identity_export_backup,
            freenet_identity::freenet_identity_import_backup,
            // Person bundle contract (docs §10.16): one signed whole-person
            // record per identity (backup + profile + likes + posts). Same
            // split — instance id + signer here, the web layer sends the whole
            // signed state over its one WebSocket client.
            freenet_identity::freenet_person_instance_id,
            freenet_identity::freenet_person_sign_bundle,
            // Presence no longer has its own contract (docs
            // FREENET_DAILY_TIMELINE.md §0): presence is the profile's
            // `updated_at`, so nothing is hosted or signed for it here.
            // Directory (案内板) contract (docs FREENET_ACTIVITY_AND_DECAY.md §0):
            // one fixed-key bulletin board. `freenet_directory_get` returns its
            // state ONLY after `directory_is_valid` accepts it (JS never
            // validates); `freenet_directory_contract_put` does the network
            // host (first call per process: full PUT; later: lightweight
            // re-subscribe). The app holds NO directory signing key — there is
            // deliberately no signing command.
            freenet_node::freenet_directory_get,
            freenet_node::freenet_directory_contract_put,
            // Network PUT of one timeline CHUNK contract over the running
            // node's loopback client API. The chunk is addressed by its
            // `YYYY-MM-DD HH:MM:SS.MS` label (parameters). Idempotent (first
            // call per process: full PUT; later: lightweight re-subscribe),
            // fail-soft (trace + `error` field, never blocks the UI).
            freenet_node::freenet_timeline_contract_put,
            // Timeline chunk instance id for a chunk label
            // (`base58(BLAKE3(code_hash ‖ parameters))`); JS has no blake3.
            freenet_node::freenet_timeline_chunk_contract_id,
            // Decode a chunk's stored state bytes (`EB2` brotli blocks,
            // legacy `EB1` + brotli JSON, or legacy JSON) to its canonical
            // JSON text; browsers have no brotli decoder.
            freenet_node::freenet_timeline_state_decode,
            // The full retired timeline contract id list (single source of
            // truth for retired-contract migration: the web layer keeps no
            // hardcoded copy).
            freenet_node::freenet_retired_timeline_contract_ids,
            // Structural retired-id derivation from retired code-hash lists:
            // any past-day chunk labels -> old chunk instances, and any author
            // identity -> old profile instances (Wave 2 auto-migration).
            freenet_node::freenet_timeline_retired_ids_for_labels,
            freenet_node::freenet_profile_retired_instance_ids,
            // Lenient decode of a RETIRED contract's state bytes (old signing
            // domain / id rules accepted, delete+purge markers kept) for the
            // retired-contract migration.
            freenet_node::freenet_retired_timeline_state_records,
            // Whether one record is valid under the CURRENT contract rules:
            // the migration's "republish verbatim" test.
            freenet_node::freenet_timeline_record_is_valid,
            // Encode chunk records as an `EB2` delta payload (brotli q5 blocks,
            // compressed in parallel on all cores); the contract stores the
            // blocks verbatim and never compresses.
            freenet_node::freenet_timeline_delta_encode,
            // Decode a Board's stored state bytes (`EB1` + brotli JSON, or
            // legacy JSON) to its `{chunks}` JSON text (same brotli reason).
            freenet_node::freenet_timeline_board_state_decode,
            // Decode the other contracts' stored state bytes (EB1 + brotli
            // JSON, or legacy JSON) to JSON text for the web layer (same
            // brotli reason as the timeline decoders).
            freenet_node::freenet_profile_state_decode,
            freenet_node::freenet_person_state_decode,
            freenet_node::freenet_handle_state_decode,
            freenet_node::freenet_identity_backup_state_decode,
            // Per-day Board contract (the append-only list of chunk labels):
            // instance id for a `YYYY-MM-DD` date, network PUT, and the chunk
            // append (`Update` delta) command.
            freenet_node::freenet_timeline_board_contract_id,
            freenet_node::freenet_timeline_board_contract_put,
            freenet_node::freenet_timeline_board_append_chunks,
            // Host the device identity's profile + person instances in the
            // RUNNING node after create/unlock (startup hosting only sees an
            // identity that already existed). Idempotent; web calls it from
            // onboarding after `freenet_identity_create` / `_unlock`.
            freenet_node::freenet_identity_host_contracts,
            // Local node diagnostics for the settings status row: online, peer
            // count, listening address, uptime (native-encoding probe).
            freenet_node::freenet_node_status,
            // Explicit request to remove a retired timeline contract instance
            // after a successful migration. Queued and applied on the next
            // node start (the running node holds the store open); only ids in
            // `RETIRED_TIMELINE_CONTRACT_IDS` are accepted.
            freenet_node::freenet_retired_contract_purge,
            // Local client-API token for the web layer's node WebSocket URLs.
            // Raw `invoke` only: the token must never reach the trace journal.
            freenet_node::freenet_node_ws_token,
            // App-local command (no capability entry: this crate declares no
            // app permission manifest, so `generate_handler!` commands are
            // callable as-is — same as `trace_log` above).
            mark_window_shown
        ])
        // Retention runs at startup too, so a stale day file is removed even
        // if the session never writes a trace entry.
        .setup(|app| {
            trace::purge_on_startup(app.handle());

            // Silent auto-unlock from the OS secure store (Windows Credential
            // Manager / Android Keystore): a restart keeps the reader signed
            // in without asking for the password. No stored value or an
            // inaccessible store leaves the identity locked (fallback to the
            // password screen), and it runs before the window is built so
            // the first status probe already sees `unlocked: true`.
            freenet_identity::auto_unlock(app.handle());

            // The Freenet local node runs for the whole app lifetime: the Home
            // timeline's P2P half dials its WebSocket API. Started here (not
            // lazily from a command) so the socket is up before the first
            // timeline read, and non-blocking so startup never waits on it.
            freenet_node::start(app.handle());

            // Build the main window in code so the window-controls plugin's
            // `WebviewWindowBuilder` extension can run: tauri.conf.json only
            // accepts declarative windows, and `window_controls_height` has
            // to sit on the builder chain to enable the borderless + native
            // caption-control setup. The window starts `visible(false)` so the
            // frontend can call `show()` after the first paint (flash-free
            // startup, see apps/web/src/features/window/reveal-window.ts).
            {
                use tauri::{WebviewUrl, WebviewWindowBuilder};
                // Cloned BEFORE the builder consumes `app` for the window, and
                // BEFORE the watchdog thread takes ownership of `window`: the
                // thread needs an `AppHandle` to write its failure to the same
                // trace journal the web layer writes to.
                let trace_handle = app.handle().clone();
                let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
                    .title("Entei")
                    .inner_size(1280.0, 800.0)
                    .min_inner_size(360.0, 600.0)
                    .resizable(true)
                    .visible(false)
                    // Content background stays opaque (player transparency is
                    // driven per-frame by `set_webview_transparent`).
                    .transparent(false)
                    // `decorations(false)` is applied by the window-controls
                    // plugin inside `window_controls_height` (see
                    // tauri-plugin-window-controls 0.2.1 `builder.rs`), so it is
                    // not repeated here.
                    // Drag-and-drop is on by default in Tauri v2 (`dragDropEnabled`
                    // only mattered as a config opt-out); nothing to re-enable here.
                    .additional_browser_args(
                        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,FluentScrollbar \
                         --enable-features=OverlayScrollbar \
                         --autoplay-policy=no-user-gesture-required",
                    )
                    // 36 logical px: the native − □ × strip overlays the top
                    // edge, matching the Entei title bar height token. This MUST
                    // stay the last `on_page_load` setter on the builder chain —
                    // Tauri keeps a single webview-level page-load handler and
                    // `on_page_load` replaces it, so a later call would drop the
                    // plugin's caption-controls install.
                    .window_controls_height(36)
                    .build()?;

                // Startup watchdog. The frontend reveals the window after its
                // first paint (`reveal-window.ts`, rAF raced against a 200ms
                // timer, plus an `on_page_load` show below), but a hidden
                // WebView can have rAF suspended AND the IPC round-trip can
                // fail; without this the app would sit invisible forever with
                // no trace.
                //
                // The watchdog must NOT undo a deliberate hide, so it decides
                // from `WINDOW_EVER_SHOWN` (see the static above) instead of
                // from `is_visible()` alone:
                //
                //   - visible now            → record "ever shown", do nothing
                //   - never shown so far     → `show()` (the reveal never
                //                              landed); the query erroring
                //                              counts as "never shown" so this
                //                              stays fail-closed
                //   - shown before, hidden   → the USER hid it; do nothing
                //     now                      (3s-window hide stays hidden)
                //
                // The failure is written to the trace journal under the same
                // event the frontend uses (`app/window_show_failed`).
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(3));

                    // Any layer's `show()` may have landed — including the
                    // frontend's, which reports itself through the
                    // `mark_window_shown` command (the flag is then already set
                    // and `watchdog_should_show` returns false). Observing the
                    // window visible is the second, Rust-only latch.
                    if matches!(window.is_visible(), Ok(true)) {
                        mark_window_shown();
                        return;
                    }

                    if !watchdog_should_show(WINDOW_EVER_SHOWN.load(Ordering::SeqCst)) {
                        return;
                    }

                    match window.show() {
                        Ok(()) => mark_window_shown(),
                        Err(error) => {
                            let message = error.to_string();
                            eprintln!(
                                "startup watchdog: failed to show the main window: {message}"
                            );
                            trace::log_event(
                                &trace_handle,
                                "app",
                                "window_show_failed",
                                Some(serde_json::json!({
                                    "reason": "startup-watchdog",
                                    "error": message,
                                })),
                            );
                        }
                    }
                });
            }

            Ok(())
        });

        // Debug-only developer bridge (MCP). Two guards:
    // - `debug_assertions`: the plugin is not compiled/registered in release builds.
    // - bind_address "127.0.0.1": the bridge WebSocket never listens on other interfaces.
    #[cfg(debug_assertions)]
    let builder = builder.plugin(
        tauri_plugin_mcp_bridge::Builder::new()
            .bind_address("127.0.0.1")
            .build(),
    );

    builder
        // Window reveal, layer 4 of 5 (see `apps/web/src/features/window/
        // reveal-window.ts`). This is the APP-level page-load hook, which Tauri
        // runs in addition to the webview-level one (manager/webview.rs calls
        // both), so it does not disturb the window-controls plugin's handler.
        // Showing an already-visible window is harmless, and a SUCCESSFUL show
        // latches `WINDOW_EVER_SHOWN` so the 3s watchdog does not re-show a
        // window the user hid afterwards. A FAILED show latches nothing — the
        // frontend still reports its own successful `show()` through the
        // `mark_window_shown` command (layer 2), so this is only one of the
        // ways the flag gets set.
        .on_page_load(|webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Finished
                && webview.window().show().is_ok()
            {
                mark_window_shown();
            }
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                // When the main window is closed/destroyed, terminate the process immediately
                // so background listener tasks (MCP server, relays, mpv) do not hang or zombie.
                if window.label() == "main" {
                    std::process::exit(0);
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn watchdog_shows_the_window_when_it_was_never_shown() {
        // Fail-closed: a window that never came on screen must still be forced.
        assert!(watchdog_should_show(false));
    }

    #[test]
    fn watchdog_keeps_a_deliberate_hide_after_a_successful_show() {
        // Once something has shown the window, `is_visible() == false` means the
        // USER hid it — the watchdog must not undo that.
        assert!(!watchdog_should_show(true));
    }

    #[test]
    fn a_successful_show_latches_the_ever_shown_flag() {
        // Mirrors the watchdog/page-load/frontend-latch success path: mark,
        // then decide. The other two tests call the pure `watchdog_should_show`
        // and never touch the static, so no serialisation is needed — this test
        // restores the static to `false` itself.
        mark_window_shown();
        assert!(WINDOW_EVER_SHOWN.load(Ordering::SeqCst));
        assert!(!watchdog_should_show(WINDOW_EVER_SHOWN.load(Ordering::SeqCst)));
        WINDOW_EVER_SHOWN.store(false, Ordering::SeqCst);
    }
}
