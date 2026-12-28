//! `tauri-plugin-database`
//!
//! Single embedded SQLite database (`entei.db`) that replaces the browser
//! IndexedDB / localStorage stores the web app used to rely on. All user data
//! (timeline, watch history + sessions, mining archive, profile, generic
//! key/value settings) lives in one local file under `app_data_dir`.
//!
//! Design notes:
//! - The connection lives in plugin state behind a `std::sync::Mutex`.
//! - Every command hops onto the blocking thread pool via
//!   `tauri::async_runtime::spawn_blocking` and moves an `Arc` clone of the
//!   state in, so the async runtime never blocks on a database call and the
//!   non-`Send`-friendly borrow never crosses an `.await`.
//! - All persistence logic is pure functions over `&Connection` in [`store`],
//!   which is fully unit-testable against an in-memory database.

mod models;
pub mod store;

pub use models::*;

use std::sync::{Arc, Mutex};

use tauri::plugin::{Builder, TauriPlugin};
use tauri::{Manager, Runtime, State};

/// Shared, lock-guarded handle to the embedded database connection.
pub struct DbState(Arc<Mutex<rusqlite::Connection>>);

impl DbState {
    /// Open (creating if needed) the database at `path`.
    pub fn open(path: &std::path::Path) -> Result<Self, String> {
        let conn = store::open(path).map_err(|e| e.to_string())?;
        Ok(Self(Arc::new(Mutex::new(conn))))
    }

    /// Read one value from the generic KV store under the same lock the Tauri
    /// commands use.
    ///
    /// Synchronous by design: the app's Rust-side settings readers (the
    /// Freenet node supervisor, which runs on its own OS thread) need a value
    /// at startup before any web IPC exists. Callers must not hold the lock
    /// across await points — the guard is returned before this function does.
    pub fn kv_get(&self, key: &str) -> Result<Option<String>, String> {
        let conn = self.0.lock().map_err(|e| e.to_string())?;
        store::kv_get(&conn, key).map_err(|e| e.to_string())
    }
}

/// Run a closure against the locked connection on the blocking pool.
macro_rules! with_db {
    ($state:expr, |$conn:ident| $body:expr) => {{
        let db = $state.0.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let $conn = &mut *db.lock().map_err(|e| e.to_string())?;
            $body
        })
        .await
        .map_err(|err| format!("database task failed: {err}"))?
    }};
}

// --- Timeline --------------------------------------------------------------

#[tauri::command]
async fn db_get_timeline_posts(
    state: State<'_, DbState>,
    limit: Option<u32>,
    offset: Option<u32>,
    parent_id: Option<String>,
    before_created_at: Option<i64>,
    before_id: Option<String>,
) -> Result<Vec<TimelinePost>, String> {
    with_db!(state, |conn| store::get_timeline_posts_keyset(
        conn,
        limit,
        offset,
        parent_id,
        before_created_at,
        before_id
    )
    .map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_create_timeline_post(
    state: State<'_, DbState>,
    post: TimelinePostInput,
) -> Result<TimelinePost, String> {
    with_db!(state, |conn| store::create_timeline_post(conn, post)
        .map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_toggle_like_post(state: State<'_, DbState>, id: String) -> Result<TimelinePost, String> {
    with_db!(state, |conn| store::toggle_like_post(conn, &id).map_err(|e| e.to_string()))
}

// --- Watch history / sessions ---------------------------------------------

#[tauri::command]
async fn db_get_watch_history(
    state: State<'_, DbState>,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Vec<WatchHistoryItem>, String> {
    with_db!(state, |conn| store::get_watch_history(conn, limit, offset)
        .map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_upsert_watch_history(
    state: State<'_, DbState>,
    item: WatchHistoryInput,
) -> Result<(), String> {
    with_db!(state, |conn| store::upsert_watch_history(conn, item).map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_get_watch_sessions(
    state: State<'_, DbState>,
    media_id: Option<String>,
) -> Result<Vec<WatchSessionItem>, String> {
    with_db!(state, |conn| store::get_watch_sessions(conn, media_id).map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_save_watch_session(
    state: State<'_, DbState>,
    session: WatchSessionInput,
) -> Result<(), String> {
    with_db!(state, |conn| store::save_watch_session(conn, session).map_err(|e| e.to_string()))
}

// --- Mining archive --------------------------------------------------------

#[tauri::command]
async fn db_get_mining_archive(
    state: State<'_, DbState>,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Vec<MiningArchiveItem>, String> {
    with_db!(state, |conn| store::get_mining_archive(conn, limit, offset).map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_save_mining_card(
    state: State<'_, DbState>,
    card: MiningArchiveInput,
) -> Result<(), String> {
    with_db!(state, |conn| store::save_mining_card(conn, card).map_err(|e| e.to_string()))
}

// --- Profile ---------------------------------------------------------------

#[tauri::command]
async fn db_get_profile(state: State<'_, DbState>) -> Result<Option<UserProfile>, String> {
    with_db!(state, |conn| store::get_profile(conn).map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_upsert_profile(
    state: State<'_, DbState>,
    profile: UserProfileInput,
    allow_empty_overwrite: Option<bool>,
    author_id: Option<String>,
) -> Result<UserProfile, String> {
    with_db!(state, |conn| store::upsert_profile_with_options(
        conn,
        profile,
        author_id.as_deref(),
        allow_empty_overwrite
    )
    .map_err(|e| e.to_string()))
}

// --- KV store --------------------------------------------------------------

#[tauri::command]
async fn db_kv_get(state: State<'_, DbState>, key: String) -> Result<Option<String>, String> {
    with_db!(state, |conn| store::kv_get(conn, &key).map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_kv_set(state: State<'_, DbState>, key: String, value: String) -> Result<(), String> {
    with_db!(state, |conn| store::kv_set(conn, &key, &value).map_err(|e| e.to_string()))
}

// --- Freenet profiles (docs FREENET_SOCIAL_TIMELINE.md §10.5) ---------------

#[tauri::command]
async fn db_get_freenet_profiles(
    state: State<'_, DbState>,
    author_ids: Vec<String>,
) -> Result<Vec<FreenetProfileRow>, String> {
    with_db!(state, |conn| store::get_freenet_profiles(conn, &author_ids)
        .map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_upsert_freenet_profile(
    state: State<'_, DbState>,
    profile: FreenetProfileInput,
) -> Result<FreenetProfileRow, String> {
    with_db!(state, |conn| store::upsert_freenet_profile(conn, profile)
        .map_err(|e| e.to_string()))
}

/// Avatar-only read (docs §10.7 ③): the feed needs the picture, the profile
/// resolution does not. Kept separate so a cache lookup stays cheap — this
/// command ships real bytes as base64, and only for authors that have one.
#[tauri::command]
async fn db_get_freenet_profile_avatars(
    state: State<'_, DbState>,
    author_ids: Vec<String>,
) -> Result<Vec<FreenetProfileAvatarRow>, String> {
    with_db!(state, |conn| store::get_freenet_profile_avatars(conn, &author_ids)
        .map_err(|e| e.to_string()))
}

// --- Local activity record (docs FREENET_ACTIVITY_AND_DECAY.md §2.3) -------

#[tauri::command]
async fn db_record_timeline_view(
    state: State<'_, DbState>,
    post_id: String,
) -> Result<TimelineViewRow, String> {
    with_db!(state, |conn| store::record_timeline_view(conn, &post_id)
        .map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_list_timeline_views(
    state: State<'_, DbState>,
    limit: Option<u32>,
) -> Result<Vec<TimelineViewRow>, String> {
    with_db!(state, |conn| store::list_timeline_views(conn, limit).map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_record_reaction(
    state: State<'_, DbState>,
    target_wire_id: String,
    kind: String,
    direction: String,
    author_id: Option<String>,
    created_at: Option<i64>,
) -> Result<TimelineReactionRow, String> {
    // A missing or negative timestamp means the caller did not observe one —
    // stamp it now instead of recording a bogus 1970 value.
    let created_at = created_at.filter(|t| *t >= 0).unwrap_or_else(store::now_ms);
    with_db!(state, |conn| store::record_reaction(
        conn,
        &target_wire_id,
        &kind,
        &direction,
        author_id.as_deref(),
        created_at
    )
    .map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_list_reactions(
    state: State<'_, DbState>,
    limit: Option<u32>,
) -> Result<Vec<TimelineReactionRow>, String> {
    with_db!(state, |conn| store::list_reactions(conn, limit).map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_upsert_wire_id_map(
    state: State<'_, DbState>,
    local_id: String,
    wire_id: String,
    author_id: Option<String>,
) -> Result<WireIdMapRow, String> {
    with_db!(state, |conn| store::upsert_wire_id_map(
        conn,
        &local_id,
        &wire_id,
        author_id.as_deref()
    )
    .map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_get_wire_id_map(
    state: State<'_, DbState>,
    limit: Option<u32>,
) -> Result<Vec<WireIdMapRow>, String> {
    with_db!(state, |conn| store::get_wire_id_map(conn, limit).map_err(|e| e.to_string()))
}

// --- Send queue (`timeline_outbox`) -----------------------------------------

// The flat argument list mirrors the store function signature 1:1.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn db_outbox_enqueue(
    state: State<'_, DbState>,
    record_id: String,
    wire_id: Option<String>,
    kind: String,
    author_id: String,
    target_day: String,
    payload_json: String,
    created_at: Option<i64>,
) -> Result<OutboxRow, String> {
    with_db!(state, |conn| store::outbox_enqueue(
        conn,
        &record_id,
        wire_id.as_deref(),
        &kind,
        &author_id,
        &target_day,
        &payload_json,
        created_at
    )
    .map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_outbox_list(
    state: State<'_, DbState>,
    author_id: Option<String>,
    include_failed_permanent: Option<bool>,
    due_before: Option<i64>,
    limit: Option<i64>,
) -> Result<Vec<OutboxRow>, String> {
    with_db!(state, |conn| store::outbox_list(
        conn,
        author_id.as_deref(),
        include_failed_permanent,
        due_before,
        limit
    )
    .map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_outbox_update_state(
    db: State<'_, DbState>,
    record_id: String,
    state: String,
    attempts: i64,
    last_error: Option<String>,
    next_retry_at: i64,
) -> Result<OutboxRow, String> {
    with_db!(db, |conn| store::outbox_update_state(
        conn,
        &record_id,
        &state,
        attempts,
        last_error.as_deref(),
        next_retry_at
    )
    .map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_outbox_remove(state: State<'_, DbState>, record_id: String) -> Result<bool, String> {
    with_db!(state, |conn| store::outbox_remove(conn, &record_id).map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_outbox_cancel_by_target(
    state: State<'_, DbState>,
    target_id: String,
    kinds: Option<Vec<String>>,
) -> Result<i64, String> {
    with_db!(state, |conn| store::outbox_cancel_by_target(conn, &target_id, kinds)
        .map_err(|e| e.to_string()))
}

// --- Delete ledger (`timeline_tombstones`) ----------------------------------

#[tauri::command]
async fn db_delete_timeline_entry(
    state: State<'_, DbState>,
    record_id: String,
    wire_id: Option<String>,
    author_id: String,
    deleted_at: Option<i64>,
) -> Result<TimelineTombstoneRow, String> {
    with_db!(state, |conn| store::delete_timeline_entry(
        conn,
        &record_id,
        wire_id.as_deref(),
        &author_id,
        deleted_at
    )
    .map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_mark_tombstone_published(
    state: State<'_, DbState>,
    record_id: String,
) -> Result<TimelineTombstoneRow, String> {
    with_db!(state, |conn| store::mark_tombstone_published(conn, &record_id)
        .map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_rollback_tombstone(
    state: State<'_, DbState>,
    record_id: String,
    author_id: String,
) -> Result<bool, String> {
    with_db!(state, |conn| store::rollback_tombstone(conn, &record_id, &author_id)
        .map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_list_timeline_tombstones(
    state: State<'_, DbState>,
    author_id: Option<String>,
) -> Result<Vec<TimelineTombstoneRow>, String> {
    with_db!(state, |conn| store::list_timeline_tombstones(conn, author_id.as_deref())
        .map_err(|e| e.to_string()))
}

// --- Normalized likes (`timeline_likes`) ------------------------------------

#[tauri::command]
async fn db_upsert_timeline_like(
    state: State<'_, DbState>,
    target_wire_id: String,
    author_id: String,
    created_at: Option<i64>,
) -> Result<TimelineLikeRow, String> {
    with_db!(state, |conn| store::upsert_timeline_like(
        conn,
        &target_wire_id,
        &author_id,
        created_at
    )
    .map_err(|e| e.to_string()))
}

#[tauri::command]
async fn db_list_timeline_likes(
    state: State<'_, DbState>,
    author_id: Option<String>,
    target_wire_ids: Option<Vec<String>>,
) -> Result<Vec<TimelineLikeRow>, String> {
    with_db!(state, |conn| store::list_timeline_likes(
        conn,
        author_id.as_deref(),
        target_wire_ids.as_deref()
    )
    .map_err(|e| e.to_string()))
}

// --- Migration -------------------------------------------------------------

#[tauri::command]
async fn db_migrate_v1(state: State<'_, DbState>, payload: MigrationPayloadV1) -> Result<(), String> {
    with_db!(state, |conn| store::migrate_v1(conn, payload).map_err(|e| e.to_string()))
}

/// Resolve `app_data_dir/entei.db` and register plugin state at startup.
fn resolve_db_path<R: Runtime>(app: &tauri::AppHandle<R>) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("failed to resolve app_data_dir: {e}"))?;
    Ok(dir.join("entei.db"))
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("database")
        .invoke_handler(tauri::generate_handler![
            db_get_timeline_posts,
            db_create_timeline_post,
            db_toggle_like_post,
            db_get_watch_history,
            db_upsert_watch_history,
            db_get_watch_sessions,
            db_save_watch_session,
            db_get_mining_archive,
            db_save_mining_card,
            db_get_profile,
            db_upsert_profile,
            db_kv_get,
            db_kv_set,
            db_get_freenet_profiles,
            db_upsert_freenet_profile,
            db_get_freenet_profile_avatars,
            db_record_timeline_view,
            db_list_timeline_views,
            db_record_reaction,
            db_list_reactions,
            db_upsert_wire_id_map,
            db_get_wire_id_map,
            db_outbox_enqueue,
            db_outbox_list,
            db_outbox_update_state,
            db_outbox_remove,
            db_outbox_cancel_by_target,
            db_delete_timeline_entry,
            db_mark_tombstone_published,
            db_rollback_tombstone,
            db_list_timeline_tombstones,
            db_upsert_timeline_like,
            db_list_timeline_likes,
            db_migrate_v1
        ])
        .setup(|app, _api| {
            let path = resolve_db_path(app)?;
            let state = DbState::open(&path)?;
            app.manage(state);
            Ok(())
        })
        .build()
}
