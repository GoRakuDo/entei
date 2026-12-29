//! `tauri-plugin-entei-nakama`
//!
//! Entei's Nakama P2P social plugin. Wraps the generic `nakama` core crate
//! with Entei's 3-tier schema (`src/schema.rs`) and service (`src/service.rs`)
//! and exposes the Tauri v2 IPC command surface + live events.
//!
//! Events emitted to the webview:
//! - `entei-nakama:updated` — a file was ingested or a peer sync delivered data.
//! - `entei-nakama:master-drop` — an Owner-signed `MasterControl` physically
//!   erased dropped files.

pub mod schema;
pub mod service;

pub use schema::*;
pub use service::*;

use std::sync::{Arc, Mutex};

use base64::Engine as _;
use nakama::model::ContractFile;
use nakama::node::{NakamaEvent, SyncReport};
use nakama::storage::{MasterApplyReport, PutOutcome};
use serde_json::Value;
use tauri::plugin::{Builder, TauriPlugin};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

/// Broadcast whenever a new/updated file arrives or a peer sync delivers data.
pub const EVENT_UPDATED: &str = "entei-nakama:updated";
/// Broadcast whenever an Owner MasterControl physically erases dropped files.
pub const EVENT_MASTER_DROP: &str = "entei-nakama:master-drop";

/* ------------------------------------------------------------------------ */
/* Plugin state                                                              */
/* ------------------------------------------------------------------------ */

/// Managed Tauri state holding the running service. Installed via
/// [`install_service`] / [`install_service_with_mode`] or
/// [`init_with_service`] once the app's identity seed and data directory are
/// resolved.
///
/// The state also records whether the installed service is writable: while
/// Entei runs with an ephemeral read-only seed (identity locked), every write
/// command fails closed through [`NakamaState::get_writable`].
#[derive(Default)]
pub struct NakamaState {
    service: Mutex<Option<InstalledService>>,
}

struct InstalledService {
    service: Arc<EnteiNakamaService>,
    writable: bool,
}

impl NakamaState {
    pub fn install(&self, service: Arc<EnteiNakamaService>) {
        self.install_with_mode(service, true);
    }

    pub fn install_with_mode(&self, service: Arc<EnteiNakamaService>, writable: bool) {
        *self.service.lock().unwrap_or_else(|p| p.into_inner()) = Some(InstalledService {
            service,
            writable,
        });
    }

    /// Drop the installed service so no IPC command can observe a node that is
    /// being shut down or replaced.
    pub fn clear(&self) {
        *self.service.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }

    /// Read access: allowed for both the identity-backed service and the
    /// read-only ephemeral service (status, timeline, profiles, blobs, backup
    /// fetch, peer sync).
    pub fn get(&self) -> Result<Arc<EnteiNakamaService>, String> {
        self.service
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .map(|installed| installed.service.clone())
            .ok_or_else(|| "entei-nakama service is not initialized".to_string())
    }

    /// Write access: fails closed while the service runs with an ephemeral
    /// seed (identity locked) so nothing can be published under a throwaway
    /// identity.
    pub fn get_writable(&self) -> Result<Arc<EnteiNakamaService>, String> {
        let guard = self.service.lock().unwrap_or_else(|p| p.into_inner());
        let Some(installed) = guard.as_ref() else {
            return Err("entei-nakama service is not initialized".to_string());
        };
        if !installed.writable {
            return Err("entei-nakama: identity is locked (read-only ephemeral mode)".to_string());
        }
        Ok(installed.service.clone())
    }
}

fn get_service(state: &State<'_, NakamaState>) -> Result<Arc<EnteiNakamaService>, String> {
    state.get()
}

fn get_writable_service(state: &State<'_, NakamaState>) -> Result<Arc<EnteiNakamaService>, String> {
    state.get_writable()
}

fn err_str<E: std::fmt::Display>(err: E) -> String {
    err.to_string()
}

/* ------------------------------------------------------------------------ */
/* Serialized IPC payloads                                                   */
/* ------------------------------------------------------------------------ */

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobPayload {
    pub hash: String,
    pub byte_len: usize,
    pub data_base64: String,
}

/// Thin camelCase DTO for publish commands so the webview never sees
/// snake_case fields from the raw `ContractFile`.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishedFileView {
    pub id: String,
    pub schema_version: u32,
    pub case_id: String,
    pub binder_id: Option<String>,
    pub kind: String,
    pub policy: String,
    pub author_id: String,
    pub parent_id: Option<String>,
    pub created_at_ms: i64,
    pub version: u64,
    pub body: Value,
    pub blob_hash: Option<String>,
}

impl From<ContractFile> for PublishedFileView {
    fn from(file: ContractFile) -> Self {
        Self {
            id: file.id,
            schema_version: file.schema_version,
            case_id: file.case_id,
            binder_id: file.binder_id,
            kind: file.kind,
            policy: file.policy.as_str().to_string(),
            author_id: file.author_id,
            parent_id: file.parent_id,
            created_at_ms: file.created_at_ms,
            version: file.version,
            body: file.body,
            blob_hash: file.blob_hash,
        }
    }
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MasterDropReport {
    pub version: u64,
    pub removed_files: usize,
    pub removed_blobs: usize,
    pub removed_outbox: usize,
    pub compaction_warning: Option<String>,
}

impl From<MasterApplyReport> for MasterDropReport {
    fn from(report: MasterApplyReport) -> Self {
        Self {
            version: report.version,
            removed_files: report.removed_files,
            removed_blobs: report.removed_blobs,
            removed_outbox: report.removed_outbox,
            compaction_warning: report.compaction_warning,
        }
    }
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReportView {
    pub peer_id: String,
    pub master_control_version: u64,
    pub cases_received: usize,
    pub binders_received: usize,
    pub files_received: usize,
    pub blobs_received: usize,
    pub cases_sent: usize,
    pub binders_sent: usize,
    pub files_sent: usize,
    pub blobs_sent: usize,
}

impl From<SyncReport> for SyncReportView {
    fn from(report: SyncReport) -> Self {
        Self {
            peer_id: report.peer_id,
            master_control_version: report.master_control_version,
            cases_received: report.cases_received,
            binders_received: report.binders_received,
            files_received: report.files_received,
            blobs_received: report.blobs_received,
            cases_sent: report.cases_sent,
            binders_sent: report.binders_sent,
            files_sent: report.files_sent,
            blobs_sent: report.blobs_sent,
        }
    }
}

#[derive(Clone, Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NakamaUpdatedEvent {
    pub event: String,
    pub file_id: Option<String>,
    pub file_kind: Option<String>,
    pub outcome: Option<String>,
    pub peer_id: Option<String>,
    pub files_received: Option<usize>,
    pub blobs_received: Option<usize>,
    pub version: Option<u64>,
    pub removed_files: Option<usize>,
    pub removed_blobs: Option<usize>,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NakamaMasterDropEvent {
    pub version: u64,
    pub removed_files: usize,
    pub removed_blobs: usize,
}

/* ------------------------------------------------------------------------ */
/* IPC commands                                                              */
/* ------------------------------------------------------------------------ */

#[tauri::command]
fn nakama_status(state: State<'_, NakamaState>) -> Result<NakamaStatus, String> {
    get_service(&state)?.status().map_err(err_str)
}

#[tauri::command]
fn nakama_list_timeline(
    state: State<'_, NakamaState>,
    days: Option<u32>,
    limit: Option<usize>,
) -> Result<FeedView, String> {
    get_service(&state)?
        .resolve_feed_view(days.unwrap_or(7), limit.unwrap_or(100))
        .map_err(err_str)
}

#[tauri::command]
async fn nakama_publish_post(
    state: State<'_, NakamaState>,
    message: String,
    comments_enabled: Option<bool>,
) -> Result<PublishedFileView, String> {
    let service = get_writable_service(&state)?;
    service
        .publish_post(&message, comments_enabled.unwrap_or(true))
        .await
        .map(PublishedFileView::from)
        .map_err(err_str)
}

#[tauri::command]
async fn nakama_publish_comment(
    state: State<'_, NakamaState>,
    parent_post_id: String,
    message: String,
    reply_to_copy: Option<String>,
) -> Result<PublishedFileView, String> {
    let service = get_writable_service(&state)?;
    service
        .publish_comment(&parent_post_id, &message, reply_to_copy.as_deref())
        .await
        .map(PublishedFileView::from)
        .map_err(err_str)
}

#[tauri::command]
async fn nakama_toggle_like(
    state: State<'_, NakamaState>,
    target_id: String,
) -> Result<PublishedFileView, String> {
    let service = get_writable_service(&state)?;
    service
        .toggle_like(&target_id)
        .await
        .map(PublishedFileView::from)
        .map_err(err_str)
}

#[tauri::command]
fn nakama_get_profile(
    state: State<'_, NakamaState>,
    author_id: Option<String>,
) -> Result<Option<ProfileView>, String> {
    get_service(&state)?
        .get_profile(author_id.as_deref())
        .map_err(err_str)
}

#[tauri::command]
async fn nakama_publish_profile(
    state: State<'_, NakamaState>,
    display_name: String,
    handle: String,
    bio: Option<String>,
    avatar_webp: Option<Vec<u8>>,
) -> Result<PublishedFileView, String> {
    let service = get_writable_service(&state)?;
    service
        .publish_profile(
            &display_name,
            &handle,
            bio.as_deref().unwrap_or(""),
            avatar_webp.as_deref(),
        )
        .await
        .map(PublishedFileView::from)
        .map_err(err_str)
}

#[tauri::command]
fn nakama_get_blob(
    state: State<'_, NakamaState>,
    hash: String,
) -> Result<Option<BlobPayload>, String> {
    let service = get_service(&state)?;
    // Every Entei blob is an avatar (`UserPicture`): re-validate WebP before
    // handing bytes to the UI so non-WebP data from a malicious peer never
    // reaches the webview.
    let bytes = service.get_avatar_blob(&hash).map_err(err_str)?;
    Ok(bytes.map(|bytes| BlobPayload {
        hash,
        byte_len: bytes.len(),
        data_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
    }))
}

#[tauri::command]
async fn nakama_master_drop(
    state: State<'_, NakamaState>,
    scope: String,
    target: String,
) -> Result<MasterDropReport, String> {
    let service = get_writable_service(&state)?;
    let report = match scope.as_str() {
        "file" => service.master_drop_file(&target).await,
        "binder" => service.master_drop_binder(&target).await,
        "author" => service.master_drop_author(&target).await,
        other => return Err(format!("unknown master drop scope: {other}")),
    }
    .map_err(err_str)?;
    Ok(report.into())
}

#[tauri::command]
async fn nakama_backup_export_publish(
    state: State<'_, NakamaState>,
    discord_id: String,
    encrypted_blob_b64: String,
) -> Result<PublishedFileView, String> {
    let service = get_writable_service(&state)?;
    service
        .backup_export_publish(&discord_id, &encrypted_blob_b64)
        .await
        .map(PublishedFileView::from)
        .map_err(err_str)
}

#[tauri::command]
fn nakama_backup_fetch(
    state: State<'_, NakamaState>,
    discord_id: String,
) -> Result<Option<IdentityBackupView>, String> {
    get_service(&state)?
        .backup_fetch(&discord_id)
        .map_err(err_str)
}

#[tauri::command]
async fn nakama_sync_now(
    state: State<'_, NakamaState>,
) -> Result<Vec<SyncReportView>, String> {
    let service = get_service(&state)?;
    let reports = service.sync_now().await.map_err(err_str)?;
    Ok(reports.into_iter().map(SyncReportView::from).collect())
}

/* ------------------------------------------------------------------------ */
/* Event forwarding                                                          */
/* ------------------------------------------------------------------------ */

fn outcome_str(outcome: PutOutcome) -> &'static str {
    match outcome {
        PutOutcome::Inserted => "inserted",
        PutOutcome::Updated => "updated",
        PutOutcome::Duplicate => "duplicate",
    }
}

fn emit_updated<R: Runtime>(app: &AppHandle<R>, payload: NakamaUpdatedEvent) {
    let _ = app.emit(EVENT_UPDATED, payload);
}

fn emit_master_drop<R: Runtime>(app: &AppHandle<R>, payload: NakamaMasterDropEvent) {
    let _ = app.emit(EVENT_MASTER_DROP, payload);
}

/// Forward [`NakamaEvent`]s from the running node to the webview.
fn spawn_event_forwarder<R: Runtime>(app: AppHandle<R>, service: Arc<EnteiNakamaService>) {
    let mut rx = service.node().subscribe_events();
    tauri::async_runtime::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(NakamaEvent::FileIngested {
                    file_id,
                    kind,
                    outcome,
                }) => {
                    emit_updated(
                        &app,
                        NakamaUpdatedEvent {
                            event: "file_ingested".to_string(),
                            file_id: Some(file_id),
                            file_kind: Some(kind),
                            outcome: Some(outcome_str(outcome).to_string()),
                            ..Default::default()
                        },
                    );
                }
                Ok(NakamaEvent::PeerSynced {
                    peer_id,
                    files_received,
                    blobs_received,
                }) => {
                    emit_updated(
                        &app,
                        NakamaUpdatedEvent {
                            event: "peer_synced".to_string(),
                            peer_id: Some(peer_id),
                            files_received: Some(files_received),
                            blobs_received: Some(blobs_received),
                            ..Default::default()
                        },
                    );
                }
                Ok(NakamaEvent::MasterControlApplied {
                    version,
                    removed_files,
                    removed_blobs,
                }) => {
                    emit_master_drop(
                        &app,
                        NakamaMasterDropEvent {
                            version,
                            removed_files,
                            removed_blobs,
                        },
                    );
                    emit_updated(
                        &app,
                        NakamaUpdatedEvent {
                            event: "master_control_applied".to_string(),
                            version: Some(version),
                            removed_files: Some(removed_files),
                            removed_blobs: Some(removed_blobs),
                            ..Default::default()
                        },
                    );
                }
                Ok(NakamaEvent::MasterControlRejected { reason }) => {
                    emit_updated(
                        &app,
                        NakamaUpdatedEvent {
                            event: "master_control_rejected".to_string(),
                            outcome: Some(reason),
                            ..Default::default()
                        },
                    );
                }
                Ok(NakamaEvent::JoinGateRejected { peer_id, reason }) => {
                    emit_updated(
                        &app,
                        NakamaUpdatedEvent {
                            event: "join_gate_rejected".to_string(),
                            peer_id: Some(peer_id),
                            outcome: Some(reason),
                            ..Default::default()
                        },
                    );
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

/// Install the running service into the plugin state (writable) and start
/// forwarding node events to the webview.
pub fn install_service<R: Runtime>(
    app: &AppHandle<R>,
    service: Arc<EnteiNakamaService>,
) -> Result<(), String> {
    install_service_with_mode(app, service, true)
}

/// Install the running service into the plugin state with an explicit
/// writable flag and start forwarding node events to the webview. Read-only
/// (ephemeral) services reject every write command through
/// [`NakamaState::get_writable`].
pub fn install_service_with_mode<R: Runtime>(
    app: &AppHandle<R>,
    service: Arc<EnteiNakamaService>,
    writable: bool,
) -> Result<(), String> {
    let state = app
        .try_state::<NakamaState>()
        .ok_or_else(|| "entei-nakama state is not managed".to_string())?;
    state.install_with_mode(service.clone(), writable);
    spawn_event_forwarder(app.clone(), service);
    Ok(())
}

/// Clear the installed service so no IPC command can reach a node that is
/// being shut down or replaced. No-op when the plugin state is absent.
pub fn clear_service<R: Runtime>(app: &AppHandle<R>) {
    if let Some(state) = app.try_state::<NakamaState>() {
        state.clear();
    }
}

fn build_plugin<R: Runtime>() -> Builder<R> {
    Builder::new("entei-nakama").invoke_handler(tauri::generate_handler![
        nakama_status,
        nakama_list_timeline,
        nakama_publish_post,
        nakama_publish_comment,
        nakama_toggle_like,
        nakama_get_profile,
        nakama_publish_profile,
        nakama_get_blob,
        nakama_master_drop,
        nakama_backup_export_publish,
        nakama_backup_fetch,
        nakama_sync_now
    ])
}

/// Plugin entry point without a pre-built service. The app layer installs the
/// service once its identity seed and data directory are resolved (via
/// [`install_service`]).
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    build_plugin()
        .setup(|app, _api| {
            app.manage(NakamaState::default());
            Ok(())
        })
        .build()
}

/// Plugin entry point with an already-spawned service (state + event
/// forwarding are wired during setup).
pub fn init_with_service<R: Runtime>(service: Arc<EnteiNakamaService>) -> TauriPlugin<R> {
    build_plugin()
        .setup(move |app, _api| {
            app.manage(NakamaState::default());
            install_service(app, service.clone())
                .map_err(|err| Box::new(std::io::Error::other(err)) as Box<dyn std::error::Error>)?;
            Ok(())
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;
    use nakama::model::RecordPolicy;
    use serde_json::json;

    #[test]
    fn ipc_dtos_and_event_payloads_serialize_camel_case() {
        let file = ContractFile {
            schema_version: 1,
            id: "a".repeat(64),
            case_id: "TimeLineBoard-2026-12-29".into(),
            binder_id: Some("TimeLine-2026-12-29T03:05:59.123".into()),
            kind: "entei.timeline.post".into(),
            policy: RecordPolicy::Immutable,
            author_id: "author".into(),
            parent_id: None,
            created_at_ms: 42,
            version: 1,
            body: json!({"message": "hi"}),
            blob_hash: None,
            pubkey: String::new(),
            sig: String::new(),
        };
        let published = serde_json::to_value(PublishedFileView::from(file)).unwrap();
        for key in [
            "schemaVersion",
            "caseId",
            "binderId",
            "authorId",
            "parentId",
            "createdAtMs",
            "blobHash",
        ] {
            assert!(published.get(key).is_some(), "missing {key}: {published}");
        }
        for snake in ["schema_version", "case_id", "binder_id", "author_id", "created_at_ms", "blob_hash"] {
            assert!(published.get(snake).is_none(), "snake_case leaked: {snake}");
        }

        let event = serde_json::to_value(NakamaUpdatedEvent {
            event: "file_ingested".into(),
            file_id: Some("f".into()),
            file_kind: Some("k".into()),
            ..Default::default()
        })
        .unwrap();
        assert!(event.get("fileId").is_some());
        assert!(event.get("fileKind").is_some());
        assert!(event.get("filesReceived").is_some());

        let drop_event = serde_json::to_value(NakamaMasterDropEvent {
            version: 1,
            removed_files: 2,
            removed_blobs: 3,
        })
        .unwrap();
        assert_eq!(drop_event["removedFiles"], 2);
        assert_eq!(drop_event["removedBlobs"], 3);

        let profile = serde_json::to_value(ProfileView {
            author_id: "author".into(),
            display_name: "Alice".into(),
            handle: "@alice".into(),
            bio: String::new(),
            blob_hash: None,
            version: 1,
            updated_at_ms: 99,
        })
        .unwrap();
        assert!(profile.get("displayName").is_some());
        assert!(profile.get("blobHash").is_some());
        assert!(profile.get("updatedAtMs").is_some());

        let status = serde_json::to_value(NakamaStatus {
            network_id: "net".into(),
            role: "peer".into(),
            author_id: "author".into(),
            owner_root_author_id: "owner".into(),
            endpoint_id: "ep".into(),
            known_peer_count: 1,
            master_control_version: 0,
            storage_usage_bytes: 10,
        })
        .unwrap();
        assert!(status.get("ownerRootAuthorId").is_some());
        assert!(status.get("knownPeerCount").is_some());
        assert!(status.get("storageUsageBytes").is_some());

        let blob = serde_json::to_value(BlobPayload {
            hash: "h".into(),
            byte_len: 16,
            data_base64: "AA==".into(),
        })
        .unwrap();
        assert_eq!(blob["byteLen"], 16);
        assert!(blob.get("dataBase64").is_some());
    }

    /// Read-only (ephemeral) state: read paths work through `get()`, while
    /// every write command's `get_writable()` fails closed. A writable install
    /// flips the same slot, and `clear()` drops it completely.
    #[tokio::test]
    async fn ephemeral_state_allows_reads_and_rejects_writes() {
        use nakama::node::NodeRole;

        let dir = tempfile::TempDir::new().unwrap();
        let key = ed25519_dalek::SigningKey::from_bytes(&[0x11u8; 32]);
        let config = EnteiServiceConfig::new(
            dir.path(),
            "entei-nakama-state-test",
            NodeRole::Peer,
            key,
            "owner-root",
        )
        .with_relay_mode(iroh::RelayMode::Disabled);
        let service = EnteiNakamaService::spawn(config).await.unwrap();

        let state = NakamaState::default();
        // Nothing installed yet: both paths fail.
        assert!(state.get().is_err());
        assert!(state.get_writable().is_err());

        // Ephemeral install: read-only.
        state.install_with_mode(service.clone(), false);
        let read_service = state.get().expect("reads must be allowed when locked");
        assert!(read_service.status().is_ok());
        assert!(read_service.resolve_feed_view(7, 10).is_ok());
        assert!(read_service.get_profile(None).unwrap().is_none());
        assert!(read_service.backup_fetch("12345").unwrap().is_none());
        assert_eq!(
            state.get_writable().err().as_deref(),
            Some("entei-nakama: identity is locked (read-only ephemeral mode)")
        );

        // Identity-backed (writable) install allows writes.
        state.install_with_mode(service.clone(), true);
        assert!(state.get_writable().is_ok());

        // clear() removes the slot so a stopping node is never observable.
        state.clear();
        assert!(state.get().is_err());
        assert!(state.get_writable().is_err());

        service.node().shutdown().await;
    }
}
