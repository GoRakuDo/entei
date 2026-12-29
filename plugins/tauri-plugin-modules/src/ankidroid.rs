//! AnkiDroid Connect module — the Android half of Entei's Anki integration.
//!
//! The web layer keeps speaking the AnkiConnect wire protocol
//! (`{ action, version, params, key }` in, `{ result, error }` out). Only the
//! transport changes: this module forwards the action to the Kotlin
//! [`AnkiDroidModule`], and the Kotlin side answers out of AnkiDroid's own
//! ContentProvider (`FlashCardsContract`) in-process — no HTTP server on the
//! phone and no second APK.
//!
//! The frontend reaches this module directly on Android: `apps/web`'s
//! `features/player/tauri-bridge.ts` routes every AnkiConnect call to
//! `plugin:modules|modules_ankidroid_request` (and the connection probe to
//! `modules_ankidroid_check_connection`) when it detects an Android webview, so
//! the TypeScript Anki clients run unchanged on a phone. The Storage Access
//! Framework commands below are reached the same way — a picked dictionary ZIP,
//! Dexie backup, or settings JSON arrives as a `content://` URI that
//! `std::fs` cannot open, so they cross [`SafBridge`] first.
//!
//! The whole action surface is live (phase 2):
//!
//! - [`init_android`] registers the Kotlin plugin under
//!   [`ANKIDROID_IDENTIFIER`] and returns the handle `lib.rs` manages as
//!   [`AnkiDroidHandle`].
//! - [`modules_ankidroid_request`] forwards one action and returns the Kotlin
//!   `{ result, error }` envelope untouched, so the TypeScript clients see the
//!   exact shape the desktop loopback plugin produces.
//! - [`modules_ankidroid_check_connection`] returns the same
//!   `AnkiNativeConnectionStatus` shape, so the web layer validates both with
//!   one guard.
//!
//! The Kotlin side routes each action to `DeckApi`, `ModelApi`, `NoteApi`,
//! `CardApi` or `MediaApi` (see §5 of `docs/ANKIDROID_MODULE_ARCHITECTURE.md`)
//! and answers unknown actions inside the envelope.
//!
//! Both commands are compiled on every target: a desktop build answers
//! [`UNSUPPORTED_PLATFORM`] rather than failing to resolve the command, so the
//! registered handler list is identical on both platforms.

use serde::Serialize;
use tauri::{AppHandle, Runtime};

/// Kotlin package of the AnkiDroid module.
///
/// Tauri resolves the plugin by this identifier plus the class name, so it must
/// match the `package` line of `AnkiDroidModule.kt` exactly (and therefore also
/// the `namespace` in `android/build.gradle.kts`).
pub const ANKIDROID_IDENTIFIER: &str = "org.gorakudo.entei.modules.ankidroid";

/// Kotlin class inside [`ANKIDROID_IDENTIFIER`] that Tauri instantiates.
pub const ANKIDROID_CLASS: &str = "AnkiDroidModule";

/// Mobile command names. Tauri's Android dispatcher looks a command up by the
/// Kotlin **method** name, so these must match the `@Command` methods verbatim.
pub const REQUEST_COMMAND: &str = "ankidroid_request";
pub const CHECK_CONNECTION_COMMAND: &str = "ankidroid_check_connection";

/// Android Storage Access Framework bridge commands (`SafBridge`).
///
/// A `@tauri-apps/plugin-dialog` pick on Android answers a `content://` URI,
/// which `std::fs` cannot open; these hand the bytes across the
/// `ContentResolver` instead. Names match the Kotlin `@Command` methods.
pub const STAGE_CONTENT_URI_COMMAND: &str = "stage_content_uri";
pub const COPY_FILE_TO_CONTENT_URI_COMMAND: &str = "copy_file_to_content_uri";
pub const WRITE_TEXT_TO_CONTENT_URI_COMMAND: &str = "write_text_to_content_uri";
pub const READ_TEXT_FROM_CONTENT_URI_COMMAND: &str = "read_text_from_content_uri";

/// Cache subdirectory (under the app cache dir) a staged import lands in.
///
/// Shared with `lib.rs`, whose `modules_android_clear_staged_file` must stay
/// inside exactly this subtree when it deletes a staged copy. Kept in sync with
/// `SafBridge.IMPORT_TMP_DIR_NAME` by a contract test below.
pub const IMPORT_TMP_DIR_NAME: &str = "yomitan_import_tmp";

/// Kotlin `@Command` names for the Android video/status-bar support commands.
/// These must match the `@Command` method names in `AnkiDroidModule.kt` verbatim.
pub const SET_STATUS_BAR_VISIBLE_COMMAND: &str = "set_status_bar_visible";
pub const SET_ALLOW_LANDSCAPE_COMMAND: &str = "set_allow_landscape";
pub const RESOLVE_CONTENT_URI_NAME_COMMAND: &str = "resolve_content_uri_name";
pub const SERVE_CONTENT_URI_COMMAND: &str = "serve_content_uri";

/// Open a downloaded `.apkg` in AnkiDroid's import screen (`modules_open_apkg`).
///
/// Not part of the AnkiConnect action table: the AnkiDroid ContentProvider has
/// no import route, so a package travels through AnkiDroid's own import activity
/// as a `content://` URI instead.
pub const OPEN_APKG_COMMAND: &str = "open_apkg";

/// Open an http(s) URL in the Android system browser (`open_external_url` in
/// `AnkiDroidModule.kt`).
///
/// Android has no `open::that` equivalent from an app process, so native
/// external links (the Discord OAuth authorize page) cross this bridge instead.
pub const OPEN_EXTERNAL_URL_COMMAND: &str = "open_external_url";

/// Take the buffered Discord OAuth callback URL (`takePendingOAuthCallback` in
/// `AnkiDroidModule.kt`). Answers `{ result: url | null, error }`.
pub const TAKE_PENDING_OAUTH_CALLBACK_COMMAND: &str = "takePendingOAuthCallback";

/// What both commands answer on a target with no AnkiDroid ContentProvider.
pub const UNSUPPORTED_PLATFORM: &str = "the ankidroid module is only available on Android";

/// The payload handed to the Kotlin `ankidroid_request` method.
///
/// Field names are the keys the Kotlin side reads out of `Invoke.getArgs()`
/// (`action`, `version`, `params`, `key`), so renaming a field is a wire
/// protocol change, not a refactor.
#[derive(Debug, Serialize)]
pub struct AnkiDroidRequestPayload<'a> {
    /// The AnkiConnect action (`version`, `deckNames`, `addNote`, ...).
    pub action: &'a str,
    /// The AnkiConnect API version the caller speaks (`6` from Entei).
    pub version: Option<u32>,
    /// The action's parameters, passed through untouched.
    pub params: Option<serde_json::Value>,
    /// The caller's AnkiConnect API key. Unused on Android — AnkiDroid
    /// authorises through the manifest permission, never a bearer token — but it
    /// travels so the wire shape stays identical to the desktop plugin's.
    pub key: Option<&'a str>,
}

/// The registered Kotlin plugin handle, managed at plugin setup on Android.
#[cfg(target_os = "android")]
pub struct AnkiDroidHandle<R: Runtime>(pub tauri::plugin::PluginHandle<R>);

/// Register the Kotlin [`ANKIDROID_CLASS`] inside [`ANKIDROID_IDENTIFIER`].
///
/// Must run while the Android webview exists: Tauri instantiates the Kotlin
/// plugin on the Android main thread and loads it into the `PluginManager`.
#[cfg(target_os = "android")]
pub fn init_android<R: Runtime, C: serde::de::DeserializeOwned>(
    _app: &AppHandle<R>,
    api: &tauri::plugin::PluginApi<R, C>,
) -> tauri::Result<tauri::plugin::PluginHandle<R>> {
    Ok(api.register_android_plugin(ANKIDROID_IDENTIFIER, ANKIDROID_CLASS)?)
}

/// Desktop counterpart of the registration hook: nothing to register, because
/// the desktop transport is the loopback AnkiConnect plugin
/// (`plugin:anki|anki_request`).
#[cfg(not(target_os = "android"))]
pub fn init_android<R: Runtime, C: serde::de::DeserializeOwned>(
    _app: &AppHandle<R>,
    _api: &tauri::plugin::PluginApi<R, C>,
) -> tauri::Result<()> {
    Ok(())
}

/// Android Keystore-backed credential store commands (`SecureStore`).
///
/// Desktop parity: the identity password lives in the OS credential store
/// (Windows Credential Manager / macOS Keychain via the `keyring` crate) so a
/// restart can unlock silently. keyring has no Android backend, so Android
/// crosses this bridge instead — the value is AES/GCM-encrypted under a
/// non-exportable AndroidKeyStore key and the ciphertext sits in the app's
/// private SharedPreferences.
///
/// Names match the Kotlin `@Command` methods in `AnkiDroidModule.kt`.
pub const SECURE_STORE_SET_COMMAND: &str = "secure_store_set";
pub const SECURE_STORE_GET_COMMAND: &str = "secure_store_get";
pub const SECURE_STORE_DELETE_COMMAND: &str = "secure_store_delete";

/// Open an http(s) URL in the Android system browser.
///
/// Thin Rust side of the Kotlin `open_external_url` command: the envelope
/// failure becomes `Err(String)` so the caller shows the existing toast.
#[cfg(target_os = "android")]
pub async fn open_external_url<R: Runtime>(
    app: &AppHandle<R>,
    url: String,
) -> Result<(), String> {
    use tauri::Manager;
    use super::envelope_error;

    let handle = app.state::<AnkiDroidHandle<R>>();
    let reply = handle
        .0
        .run_mobile_plugin_async(OPEN_EXTERNAL_URL_COMMAND, serde_json::json!({ "url": url }))
        .await
        .map_err(|err| err.to_string())?;
    match envelope_error(&reply) {
        Some(message) => Err(message),
        None => Ok(()),
    }
}

/// Take the buffered Android OAuth callback URL, if one is pending.
///
/// The Kotlin side buffers the App Link / deep-link URL captured from the
/// Intent (`load` for a cold start, `onNewIntent` for a warm one) and answers
/// `{ result: url | null, error }`. `Value::String` → `Some(url)`, `Null` →
/// `None`. Non-Android targets have no pending callback: `Ok(None)`.
pub async fn android_take_oauth_callback<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "android")]
    {
        let reply = saf_bridge_command(
            app,
            TAKE_PENDING_OAUTH_CALLBACK_COMMAND,
            serde_json::json!({}),
        )
        .await?;
        Ok(match reply {
            serde_json::Value::String(url) => Some(url),
            _ => None,
        })
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(None)
    }
}

/// Store one secret in the Android Keystore-backed store (best-effort at the
/// caller; errors surface as `Err(String)`).
pub async fn secure_store_set<R: Runtime>(
    app: &AppHandle<R>,
    key: String,
    value: String,
) -> Result<(), String> {
    saf_bridge_command(
        app,
        SECURE_STORE_SET_COMMAND,
        serde_json::json!({ "key": key, "value": value }),
    )
    .await?;
    Ok(())
}

/// Read one secret from the Android Keystore-backed store. A missing entry
/// answers `Ok(None)` (the same shape as "no stored password").
pub async fn secure_store_get<R: Runtime>(
    app: &AppHandle<R>,
    key: String,
) -> Result<Option<String>, String> {
    let reply = saf_bridge_command(
        app,
        SECURE_STORE_GET_COMMAND,
        serde_json::json!({ "key": key }),
    )
    .await?;
    Ok(match reply {
        serde_json::Value::String(value) => Some(value),
        _ => None,
    })
}

/// Delete one secret from the Android Keystore-backed store.
pub async fn secure_store_delete<R: Runtime>(
    app: &AppHandle<R>,
    key: String,
) -> Result<(), String> {
    saf_bridge_command(
        app,
        SECURE_STORE_DELETE_COMMAND,
        serde_json::json!({ "key": key }),
    )
    .await?;
    Ok(())
}

/// Forward one AnkiConnect action to AnkiDroid.
///
/// Returns the Kotlin envelope (`{ "result": any, "error": null }`) verbatim: the
/// web layer's Anki clients already parse that shape from the desktop plugin, so
/// a success and an AnkiDroid-side failure need no translation here.
#[tauri::command]
pub async fn modules_ankidroid_request<R: Runtime>(
    app: AppHandle<R>,
    action: String,
    version: Option<u32>,
    params: Option<serde_json::Value>,
    key: Option<String>,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        use tauri::Manager;

        let handle = app.state::<AnkiDroidHandle<R>>();
        let payload = AnkiDroidRequestPayload {
            action: &action,
            version,
            params,
            key: key.as_deref(),
        };
        handle
            .0
            .run_mobile_plugin_async(REQUEST_COMMAND, payload)
            .await
            .map_err(|err| err.to_string())
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, action, version, params, key);
        Err(UNSUPPORTED_PLATFORM.to_string())
    }
}

/// Probe AnkiDroid and answer an `AnkiNativeConnectionStatus`.
///
/// The Kotlin side decides the state (`connected`, `unavailable`,
/// `permission-denied`, ...) and returns every key the TypeScript guard requires,
/// so this command stays a pass-through even when the answer is a failure.
#[tauri::command]
pub async fn modules_ankidroid_check_connection<R: Runtime>(
    app: AppHandle<R>,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        use tauri::Manager;

        let handle = app.state::<AnkiDroidHandle<R>>();
        handle
            .0
            .run_mobile_plugin_async(CHECK_CONNECTION_COMMAND, serde_json::json!({}))
            .await
            .map_err(|err| err.to_string())
    }

    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Err(UNSUPPORTED_PLATFORM.to_string())
    }
}

/// Call one [`SafBridge`](../kotlin) Kotlin `@Command` and unwrap its envelope.
///
/// The SAF commands answer the same `{ result, error }` shape as the AnkiConnect
/// transport, so a Kotlin-side failure reaches Rust as an `Err(String)` instead
/// of a silent `null` result. Non-Android targets answer [`UNSUPPORTED_PLATFORM`],
/// matching every other command in this module.
#[cfg(target_os = "android")]
async fn saf_bridge_command<R: Runtime>(
    app: &AppHandle<R>,
    command: &str,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    use tauri::Manager;

    // The SAF commands answer the AnkiConnect envelope shape, so the failure
    // reader lives in `lib.rs` next to the other envelope consumers.
    use super::envelope_error;

    let handle = app.state::<AnkiDroidHandle<R>>();
    let reply = handle
        .0
        .run_mobile_plugin_async(command, args)
        .await
        .map_err(|err| err.to_string())?;
    match envelope_error(&reply) {
        Some(message) => Err(message),
        None => Ok(reply
            .get("result")
            .cloned()
            .unwrap_or(serde_json::Value::Null)),
    }
}

/// The SAF bridge has nothing to reach on desktop: there is no `ContentResolver`.
#[cfg(not(target_os = "android"))]
async fn saf_bridge_command<R: Runtime>(
    app: &AppHandle<R>,
    command: &str,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let _ = (app, command, args);
    Err(UNSUPPORTED_PLATFORM.to_string())
}

/// Stage a picked `content://` file into the app cache; answer the copy's path.
pub async fn stage_content_uri<R: Runtime>(app: &AppHandle<R>, uri: String) -> Result<String, String> {
    let reply = saf_bridge_command(
        app,
        STAGE_CONTENT_URI_COMMAND,
        serde_json::json!({ "uri": uri }),
    )
    .await?;
    reply
        .as_str()
        .map(|path| path.to_string())
        .ok_or_else(|| "the staged file path was missing from the reply".to_string())
}

/// Copy a staged local file to a picked `content://` URI.
pub async fn copy_file_to_content_uri<R: Runtime>(
    app: &AppHandle<R>,
    source_path: String,
    target_uri: String,
) -> Result<(), String> {
    saf_bridge_command(
        app,
        COPY_FILE_TO_CONTENT_URI_COMMAND,
        serde_json::json!({ "sourcePath": source_path, "targetUri": target_uri }),
    )
    .await
    .map(|_| ())
}

/// Write UTF-8 text to a picked `content://` URI.
pub async fn write_text_to_content_uri<R: Runtime>(
    app: &AppHandle<R>,
    target_uri: String,
    contents: String,
) -> Result<(), String> {
    saf_bridge_command(
        app,
        WRITE_TEXT_TO_CONTENT_URI_COMMAND,
        serde_json::json!({ "targetUri": target_uri, "contents": contents }),
    )
    .await
    .map(|_| ())
}

/// Read a picked `content://` URI as UTF-8 text.
pub async fn read_text_from_content_uri<R: Runtime>(
    app: &AppHandle<R>,
    uri: String,
) -> Result<String, String> {
    let reply = saf_bridge_command(
        app,
        READ_TEXT_FROM_CONTENT_URI_COMMAND,
        serde_json::json!({ "uri": uri }),
    )
    .await?;
    reply
        .as_str()
        .map(|text| text.to_string())
        .ok_or_else(|| "the text content was missing from the reply".to_string())
}

/// Call the Kotlin `set_status_bar_visible` command to show/hide the status bar.
///
/// On non-Android this is a silent no-op (`Ok(())`), so the frontend can call it
/// unconditionally without branching on the platform.
pub async fn set_status_bar_visible<R: Runtime>(
    app: &AppHandle<R>,
    visible: bool,
) -> Result<(), String> {
    saf_bridge_command(
        app,
        SET_STATUS_BAR_VISIBLE_COMMAND,
        serde_json::json!({ "visible": visible }),
    )
    .await
    .map(|_| ())
}

/// Call the Kotlin `set_allow_landscape` command to allow/lock rotation.
///
/// `true` hands orientation back to the system (portrait still applies when
/// the device's auto-rotate is off); `false` locks to portrait.
pub async fn android_set_allow_landscape<R: Runtime>(
    app: &AppHandle<R>,
    allow: bool,
) -> Result<bool, String> {
    let reply = saf_bridge_command(
        app,
        SET_ALLOW_LANDSCAPE_COMMAND,
        serde_json::json!({ "allow": allow }),
    )
    .await?;
    Ok(reply.as_bool().unwrap_or(false))
}

/// Call the Kotlin `resolve_content_uri_name` command and return the display name.
pub async fn resolve_content_uri_name<R: Runtime>(
    app: &AppHandle<R>,
    uri: String,
) -> Result<String, String> {
    let reply = saf_bridge_command(
        app,
        RESOLVE_CONTENT_URI_NAME_COMMAND,
        serde_json::json!({ "uri": uri }),
    )
    .await?;
    reply
        .as_str()
        .map(|name| name.to_string())
        .ok_or_else(|| "the display name was missing from the reply".to_string())
}

/// Call the Kotlin `serve_content_uri` command and return the loopback HTTP URL.
pub async fn serve_content_uri<R: Runtime>(
    app: &AppHandle<R>,
    uri: String,
) -> Result<String, String> {
    let reply = saf_bridge_command(
        app,
        SERVE_CONTENT_URI_COMMAND,
        serde_json::json!({ "uri": uri }),
    )
    .await?;
    reply
        .as_str()
        .map(|url| url.to_string())
        .ok_or_else(|| "the served media URL was missing from the reply".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The Kotlin module source, read straight out of the repository. These
    /// tests guard the two name-based contracts Tauri resolves at runtime: a
    /// mismatch shows up as "Plugin ... not initialized" / "No command ... found"
    /// on a device only, so it has to fail here instead.
    fn kotlin_source() -> String {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("android/src/main/java/org/gorakudo/entei/modules/ankidroid/AnkiDroidModule.kt");
        std::fs::read_to_string(&path)
            .unwrap_or_else(|err| panic!("could not read {}: {err}", path.display()))
    }

    #[test]
    fn the_plugin_identifier_is_the_kotlin_package() {
        let source = kotlin_source();
        assert!(
            source.contains(&format!("package {ANKIDROID_IDENTIFIER}")),
            "AnkiDroidModule.kt must declare `package {ANKIDROID_IDENTIFIER}`"
        );
        assert!(
            source.contains(&format!("class {ANKIDROID_CLASS}(")),
            "AnkiDroidModule.kt must declare `class {ANKIDROID_CLASS}(`"
        );
    }

    #[test]
    fn both_mobile_commands_exist_as_kotlin_methods() {
        let source = kotlin_source();
        for command in [
            REQUEST_COMMAND,
            CHECK_CONNECTION_COMMAND,
            OPEN_APKG_COMMAND,
            OPEN_EXTERNAL_URL_COMMAND,
        ] {
            assert!(
                source.contains(&format!("fun {command}(invoke: Invoke)")),
                "AnkiDroidModule.kt must declare `fun {command}(invoke: Invoke)`"
            );
        }
    }

    /// The `version` action is the web layer's reachability probe, so it must
    /// NOT answer unless AnkiDroid is really there. It used to return 6
    /// unconditionally, which made the settings card report "connected" on a
    /// phone with no AnkiDroid installed.
    #[test]
    fn dispatch_gates_every_action_on_ankidroid_being_installed() {
        let source = kotlin_source();
        assert!(
            source.contains("private fun requireAnkiDroid()"),
            "AnkiDroidModule.kt must declare the existence gate `requireAnkiDroid()`"
        );
        assert!(
            source.contains("AddContentApi.getAnkiDroidPackageName(context) == null"),
            "the gate must probe the AnkiDroid package"
        );
        assert!(
            source.contains("apiHostSpecVersion < REQUIRED_PROVIDER_SPEC_VERSION"),
            "the gate must reject a provider spec newer than this module supports"
        );

        let dispatch = source
            .find("private fun dispatch(")
            .expect("dispatch must exist");
        let gate = source
            .find("requireAnkiDroid()")
            .expect("dispatch must call the gate");
        let version_arm = source
            .find("\"version\" -> API_VERSION")
            .expect("the version arm must exist");
        assert!(
            dispatch < gate && gate < version_arm,
            "the gate must run BEFORE the version arm answers"
        );
    }

    #[test]
    fn the_request_payload_names_are_what_kotlin_reads() {
        let payload = AnkiDroidRequestPayload {
            action: "version",
            version: Some(6),
            params: Some(serde_json::json!({ "query": "nid:1" })),
            key: Some("secret"),
        };
        assert_eq!(
            serde_json::to_value(&payload).unwrap(),
            serde_json::json!({
                "action": "version",
                "version": 6,
                "params": { "query": "nid:1" },
                "key": "secret",
            })
        );
    }

    /// The Android Keystore-backed credential store Kotlin source.
    fn secure_store_source() -> String {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(
            "android/src/main/java/org/gorakudo/entei/modules/ankidroid/SecureStore.kt",
        );
        std::fs::read_to_string(&path)
            .unwrap_or_else(|err| panic!("could not read {}: {err}", path.display()))
    }

    #[test]
    fn every_secure_store_command_exists_as_a_kotlin_method() {
        let module = kotlin_source();
        for command in [
            SECURE_STORE_SET_COMMAND,
            SECURE_STORE_GET_COMMAND,
            SECURE_STORE_DELETE_COMMAND,
        ] {
            assert!(
                module.contains(&format!("fun {command}(invoke: Invoke)")),
                "AnkiDroidModule.kt must declare `fun {command}(invoke: Invoke)`"
            );
        }
    }

    /// The stored identity password must be encrypted at rest by a
    /// non-exportable AndroidKeyStore key (AES/GCM), never plaintext prefs.
    #[test]
    fn the_secure_store_is_android_keystore_backed() {
        let source = secure_store_source();
        for needle in [
            "AndroidKeyStore",
            "AES/GCM/NoPadding",
            "KeyGenParameterSpec",
            "PURPOSE_ENCRYPT",
            "PURPOSE_DECRYPT",
            "putString(key, encoded)",
        ] {
            assert!(
                source.contains(needle),
                "SecureStore.kt must contain `{needle}`"
            );
        }
        // No plaintext prefs write: the only stored value is the encrypted blob.
        assert!(
            !source.contains("putString(key, value)"),
            "SecureStore.kt must never write the plaintext secret to SharedPreferences"
        );
    }

    /// The SAF bridge Kotlin source. Same name-based contract as the module
    /// itself: Tauri resolves a command by the Kotlin method name, so a rename
    /// on either side only fails on a device unless it fails here.
    fn saf_bridge_source() -> String {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(
            "android/src/main/java/org/gorakudo/entei/modules/ankidroid/SafBridge.kt",
        );
        std::fs::read_to_string(&path)
            .unwrap_or_else(|err| panic!("could not read {}: {err}", path.display()))
    }

    #[test]
    fn every_saf_bridge_command_exists_as_a_kotlin_method() {
        let module = kotlin_source();
        for command in [
            STAGE_CONTENT_URI_COMMAND,
            COPY_FILE_TO_CONTENT_URI_COMMAND,
            WRITE_TEXT_TO_CONTENT_URI_COMMAND,
            READ_TEXT_FROM_CONTENT_URI_COMMAND,
        ] {
            assert!(
                module.contains(&format!("fun {command}(invoke: Invoke)")),
                "AnkiDroidModule.kt must declare `fun {command}(invoke: Invoke)`"
            );
        }
    }

    #[test]
    fn the_saf_bridge_implements_every_streaming_helper() {
        let source = saf_bridge_source();
        for helper in [
            "copyContentUriToCache",
            "copyFileToContentUri",
            "writeTextToContentUri",
            "readTextFromContentUri",
        ] {
            assert!(
                source.contains(&format!("fun {helper}(")),
                "SafBridge.kt must implement `{helper}`"
            );
        }
    }

    /// An import staged from a `content://` URI must never buffer the whole
    /// payload: a multi-gigabyte Yomitan backup read in one `readBytes()` is how
    /// the process gets killed for memory on a phone.
    #[test]
    fn the_saf_bridge_copies_through_a_fixed_buffer_not_a_whole_read() {
        let source = saf_bridge_source();
        assert!(
            source.contains("ByteArray(COPY_BUFFER_BYTES)"),
            "SafBridge.kt must stream through the fixed copy buffer"
        );
        assert!(
            !source.contains("readBytes()"),
            "SafBridge.kt must not buffer a whole content:// body into memory"
        );
    }

    /// `SafBridge` streams bytes with plain `InputStream.read(buf, off, len)`.
    /// The convenience readers `readAllBytes` / `readNBytes` / `transferTo` are
    /// Java 9/11 additions that only exist from Android API 33, but Entei's
    /// `minSdk` is 26 — so any of them compiles cleanly against `compileSdk 36`
    /// and then throws `NoSuchMethodError` at runtime on an Android 11 phone
    /// the moment a Yomitan dictionary is imported. Fail the build here instead.
    #[test]
    fn the_saf_bridge_uses_no_api_33_plus_input_stream_methods() {
        let source = saf_bridge_source();
        for forbidden in ["readNBytes", "readAllBytes", "transferTo"] {
            assert!(
                !source.contains(forbidden),
                "SafBridge.kt must not call `{forbidden}` (API 33+ InputStream method; \
                 breaks minSdk 26 / Android 11)"
            );
        }
    }

    /// A staged import whose copy dies halfway must not leave a truncated file
    /// a later import could mistake for a real archive.
    #[test]
    fn a_failed_import_copy_deletes_the_partial_staged_file() {
        let source = saf_bridge_source();
        let copy = source
            .find("fun copyContentUriToCache(")
            .expect("copyContentUriToCache must exist");
        let body_end = source[copy..]
            .find("return target.absolutePath")
            .expect("the staged path must be returned");
        let body = &source[copy..copy + body_end];
        assert!(
            body.contains("target.delete()"),
            "a failed copy must delete the incomplete staged file"
        );
    }

    /// `modules_android_clear_staged_file` deletes only inside the staging
    /// directory `SafBridge` writes into, so the two names have to agree or the
    /// guard either refuses a real staged file or allows one outside it.
    #[test]
    fn the_staging_directory_name_matches_the_kotlin_side() {
        let source = saf_bridge_source();
        assert!(
            source.contains(&format!("IMPORT_TMP_DIR_NAME = \"{IMPORT_TMP_DIR_NAME}\"")),
            "SafBridge.kt must stage imports into `{IMPORT_TMP_DIR_NAME}`"
        );
    }

    /// The video/status-bar/orientation support commands must exist as Kotlin
    /// `@Command` methods — same name-based contract as every other mobile
    /// command: a mismatch only fails at runtime on a device.
    #[test]
    fn the_video_support_commands_exist_as_kotlin_methods() {
        let source = kotlin_source();
        for command in [
            SET_STATUS_BAR_VISIBLE_COMMAND,
            SET_ALLOW_LANDSCAPE_COMMAND,
            RESOLVE_CONTENT_URI_NAME_COMMAND,
            SERVE_CONTENT_URI_COMMAND,
        ] {
            assert!(
                source.contains(&format!("fun {command}(invoke: Invoke)")),
                "AnkiDroidModule.kt must declare `fun {command}(invoke: Invoke)`"
            );
        }
    }

    /// Rotation contract: the manifest locks MainActivity to portrait at cold
    /// start (0 ms, before any JS runs) and the Kotlin command flips between
    /// portrait lock and system default via the standard ActivityInfo values.
    #[test]
    fn the_manifest_starts_portrait_and_the_command_switches_orientation() {
        let manifest_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../src-tauri/gen/android/app/src/main/AndroidManifest.xml");
        let manifest = std::fs::read_to_string(&manifest_path)
            .unwrap_or_else(|err| panic!("could not read {}: {err}", manifest_path.display()));
        assert!(
            manifest.contains("android:screenOrientation=\"portrait\""),
            "AndroidManifest.xml must pin MainActivity to `android:screenOrientation=\"portrait\"`"
        );
        let source = kotlin_source();
        for needle in [
            "activity.requestedOrientation =",
            "SCREEN_ORIENTATION_UNSPECIFIED",
            "SCREEN_ORIENTATION_PORTRAIT",
            "optBoolean(\"allow\", false)",
        ] {
            assert!(
                source.contains(needle),
                "AnkiDroidModule.kt set_allow_landscape must contain `{needle}`"
            );
        }
    }

    /// `queryDisplayNamePublic` must exist in `SafBridge.kt` — the Kotlin
    /// `resolve_content_uri_name` command delegates to it.
    #[test]
    fn saf_bridge_exposes_query_display_name_public() {
        let source = saf_bridge_source();
        assert!(
            source.contains("fun queryDisplayNamePublic("),
            "SafBridge.kt must declare `fun queryDisplayNamePublic(`"
        );
    }

    /// The Android OAuth callback contract: the Intent is captured on both
    /// cold (`load`) and warm (`onNewIntent`) starts and handed to Rust through
    /// the plain `takePendingOAuthCallback` command — no plugin event / web
    /// listener sits in between, and the https App Link path is
    /// `/oauth/callback` (not the fallback's `/callback`).
    #[test]
    fn the_oauth_callback_intent_is_captured_and_polled_from_rust() {
        let source = kotlin_source();
        assert!(
            source.contains("override fun onNewIntent(intent: Intent)"),
            "AnkiDroidModule.kt must override onNewIntent(intent: Intent)"
        );
        assert!(
            source.contains(&format!(
                "fun {TAKE_PENDING_OAUTH_CALLBACK_COMMAND}(invoke: Invoke)"
            )),
            "AnkiDroidModule.kt must declare `fun {TAKE_PENDING_OAUTH_CALLBACK_COMMAND}(invoke: Invoke)`"
        );
        let matcher_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(
            "android/src/main/java/org/gorakudo/entei/modules/ankidroid/OAuthCallbackUri.kt",
        );
        let matcher = std::fs::read_to_string(&matcher_path).unwrap_or_else(|err| {
            panic!("could not read {}: {err}", matcher_path.display())
        });
        assert!(
            matcher.contains("const val HTTPS_HOST = \"entei.gorakudo.org\"")
                && matcher.contains("const val HTTPS_PATH = \"/oauth/callback\"")
                && matcher.contains("const val FALLBACK_HOST = \"oauth\"")
                && matcher.contains("const val FALLBACK_PATH = \"/callback\""),
            "the https and fallback callback hosts/paths must be separate constants"
        );
        assert!(
            source.contains("OAuthCallbackUri.matches(uri.scheme, uri.host, uri.path)"),
            "AnkiDroidModule.kt must delegate callback URI matching to OAuthCallbackUri"
        );
        assert!(
            !source.contains("discord-oauth-callback")
                && !source.contains("flushPendingOAuthCallback"),
            "the broken plugin-event relay must be gone"
        );
    }

    /// `ContentUriHttpServer.kt` must exist and expose the `register` entry
    /// point the Kotlin `serve_content_uri` command calls. The URL it returns
    /// must be a loopback address.
    #[test]
    fn content_uri_http_server_has_register_entry_point() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(
            "android/src/main/java/org/gorakudo/entei/modules/ankidroid/ContentUriHttpServer.kt",
        );
        let source = std::fs::read_to_string(&path)
            .unwrap_or_else(|err| panic!("could not read {}: {err}", path.display()));
        assert!(
            source.contains("fun register(context: Context, uriString: String): String"),
            "ContentUriHttpServer.kt must declare `fun register(context: Context, uriString: String): String`"
        );
        assert!(
            source.contains("http://127.0.0.1:"),
            "ContentUriHttpServer.kt must return a 127.0.0.1 loopback URL"
        );
        // ContentUriHttpServer must not use API 33+ InputStream methods either.
        for forbidden in ["readNBytes", "readAllBytes", "transferTo"] {
            assert!(
                !source.contains(forbidden),
                "ContentUriHttpServer.kt must not call `{forbidden}` (API 33+; breaks minSdk 26)"
            );
        }
    }
}
