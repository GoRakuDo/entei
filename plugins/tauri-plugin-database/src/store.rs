//! Embedded SQLite store: schema, connection factory and all CRUD operations.
//!
//! Every function takes `&Connection` so the whole layer is testable against an
//! in-memory database with no Tauri runtime involved. The Tauri commands in
//! [`crate`] only serialize/deserialize and hop onto the blocking thread pool.

use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde_json;

use crate::models::*;

/// Full schema (§11.3). `IF NOT EXISTS` keeps every open idempotent.
const SCHEMA_SQL: &str = r#"
-- `parent_id` intentionally has NO foreign key: a reply may target a remote
-- post whose canonical hex id has no local row, and an FK here would abort
-- the whole reply/migration transaction. Deleting a parent never cascades
-- deletes either; deletion is a soft-delete ledger (`timeline_tombstones`).
CREATE TABLE IF NOT EXISTS timeline_posts (
    id TEXT PRIMARY KEY,
    author_handle TEXT NOT NULL,
    author_name TEXT NOT NULL,
    author_avatar TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    likes INTEGER NOT NULL DEFAULT 0,
    liked_by_me INTEGER NOT NULL DEFAULT 0,
    reply_count INTEGER NOT NULL DEFAULT 0,
    parent_id TEXT,
    author_id TEXT,
    wire_id TEXT,
    comments_enabled INTEGER NOT NULL DEFAULT 1,
    deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_timeline_created ON timeline_posts(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_timeline_parent ON timeline_posts(parent_id);

CREATE TABLE IF NOT EXISTS watch_history (
    media_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    title_native TEXT,
    episode INTEGER,
    source TEXT NOT NULL,
    watched_at INTEGER NOT NULL,
    duration REAL,
    position REAL,
    poster_url TEXT,
    poster_status TEXT,
    anilist_id INTEGER,
    tmdb_id INTEGER
);
CREATE INDEX IF NOT EXISTS idx_watch_history_time ON watch_history(watched_at DESC);

CREATE TABLE IF NOT EXISTS watch_sessions (
    id TEXT PRIMARY KEY,
    media_id TEXT NOT NULL,
    title TEXT NOT NULL,
    start_time INTEGER NOT NULL,
    end_time INTEGER NOT NULL,
    duration INTEGER NOT NULL,
    cues_mined INTEGER NOT NULL DEFAULT 0,
    mined_sentences TEXT,
    FOREIGN KEY(media_id) REFERENCES watch_history(media_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_watch_sessions_media ON watch_sessions(media_id, start_time DESC);

CREATE TABLE IF NOT EXISTS mining_archive (
    id TEXT PRIMARY KEY,
    media_filename TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    sentence TEXT NOT NULL,
    word TEXT,
    range_start REAL,
    range_end REAL
);
CREATE INDEX IF NOT EXISTS idx_mining_archive_time ON mining_archive(created_at DESC);

CREATE TABLE IF NOT EXISTS user_profile (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    handle TEXT NOT NULL,
    display_name TEXT NOT NULL,
    bio TEXT,
    avatar_url TEXT,
    updated_at INTEGER NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0,
    author_id TEXT
);

CREATE TABLE IF NOT EXISTS kv_store (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS freenet_profiles (
    author_id TEXT PRIMARY KEY,
    version INTEGER NOT NULL,
    handle TEXT NOT NULL,
    display_name TEXT NOT NULL,
    bio TEXT NOT NULL DEFAULT '',
    avatar_mime TEXT NOT NULL DEFAULT '',
    avatar BLOB,
    fetched_at INTEGER NOT NULL
);

-- Local activity record (docs FREENET_ACTIVITY_AND_DECAY.md §2.3): nothing is
-- ever pruned locally, only the network claim stops. New tables rather than
-- columns on existing ones because there is no ALTER migration path.
CREATE TABLE IF NOT EXISTS timeline_views (
    post_id TEXT PRIMARY KEY,
    first_viewed_at INTEGER NOT NULL,
    last_viewed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS timeline_reactions (
    id TEXT PRIMARY KEY,
    target_wire_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('like','comment')),
    direction TEXT NOT NULL CHECK(direction IN ('given','received')),
    author_id TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_timeline_reactions_created ON timeline_reactions(created_at DESC);
-- Idempotency key for reaction recording: re-syncing the same observation must
-- not add a second row. Declared as an expression index because a column-level
-- UNIQUE treats every NULL `author_id` as distinct, which would defeat the
-- dedupe for reactions whose other party is unknown.
CREATE UNIQUE INDEX IF NOT EXISTS idx_timeline_reactions_identity
    ON timeline_reactions(target_wire_id, kind, direction, COALESCE(author_id, ''), created_at);

CREATE TABLE IF NOT EXISTS wire_id_map (
    local_id TEXT PRIMARY KEY,
    wire_id TEXT NOT NULL UNIQUE,
    author_id TEXT,
    updated_at INTEGER NOT NULL
);

-- SQLite-only outbound send queue: one record per row so a single stuck
-- entry can never block the whole queue.
CREATE TABLE IF NOT EXISTS timeline_outbox (
    record_id TEXT PRIMARY KEY,
    wire_id TEXT,
    kind TEXT NOT NULL CHECK(kind IN ('post','reply','like','delete','purge')),
    author_id TEXT NOT NULL,
    target_day TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','sent','stored','failed_permanent')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    next_retry_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_author_state ON timeline_outbox(author_id, state);
CREATE INDEX IF NOT EXISTS idx_outbox_wire ON timeline_outbox(wire_id);
CREATE INDEX IF NOT EXISTS idx_outbox_created ON timeline_outbox(created_at ASC);

-- SQLite-only delete ledger: a reload can never resurrect a deleted entry.
CREATE TABLE IF NOT EXISTS timeline_tombstones (
    record_id TEXT PRIMARY KEY,
    wire_id TEXT,
    author_id TEXT NOT NULL,
    deleted_at INTEGER NOT NULL,
    published INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tombstones_author ON timeline_tombstones(author_id);

-- Normalized likes: no more JSON-array read-modify-write races.
CREATE TABLE IF NOT EXISTS timeline_likes (
    target_wire_id TEXT NOT NULL,
    author_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (target_wire_id, author_id)
);
CREATE INDEX IF NOT EXISTS idx_timeline_likes_author ON timeline_likes(author_id);
"#;

/// Open (creating if needed) the on-disk database at `path`, enabling WAL and
/// foreign keys and applying the schema.
pub fn open(path: &Path) -> rusqlite::Result<Connection> {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let conn = Connection::open(path)?;
    configure(&conn)?;
    Ok(conn)
}

/// Open an in-memory database (tests / ephemeral use).
pub fn open_in_memory() -> rusqlite::Result<Connection> {
    let conn = Connection::open_in_memory()?;
    configure(&conn)?;
    Ok(conn)
}

/// Apply pragmas and schema. Split out so both open paths share it.
fn configure(conn: &Connection) -> rusqlite::Result<()> {
    // WAL keeps readers and the single writer from blocking each other.
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    // Foreign keys are off by default in SQLite; the schema relies on them for
    // ON DELETE CASCADE.
    conn.pragma_update(None, "foreign_keys", true)?;
    conn.execute_batch(SCHEMA_SQL)?;
    run_migrations(conn)?;
    Ok(())
}

fn table_columns(conn: &Connection, table: &str) -> rusqlite::Result<Vec<String>> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let cols = stmt
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(cols)
}

/// True when `timeline_posts` still carries the old self-referencing
/// `FOREIGN KEY(parent_id) REFERENCES timeline_posts(id)` constraint.
fn timeline_posts_has_parent_fk(conn: &Connection) -> rusqlite::Result<bool> {
    let mut stmt = conn.prepare("PRAGMA foreign_key_list(timeline_posts)")?;
    // foreign_key_list columns: id, seq, table, from, to, on_update, on_delete, match
    let mut rows = stmt.query_map([], |r| r.get::<_, String>(2))?;
    for referenced in rows.by_ref() {
        if referenced? == "timeline_posts" {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Rebuild `timeline_posts` without the `parent_id` FK, preserving every row.
///
/// SQLite cannot `ALTER TABLE ... DROP CONSTRAINT`, so this is the documented
/// table-rebuild migration: FK enforcement is turned off outside the
/// transaction, the table is copied into the new shape, swapped in, and FK
/// enforcement is restored.
fn rebuild_timeline_posts_without_parent_fk(conn: &Connection) -> rusqlite::Result<()> {
    conn.pragma_update(None, "foreign_keys", false)?;
    let result = (|| -> rusqlite::Result<()> {
        let tx = conn.unchecked_transaction()?;
        tx.execute_batch(
            "CREATE TABLE timeline_posts_new (
                id TEXT PRIMARY KEY,
                author_handle TEXT NOT NULL,
                author_name TEXT NOT NULL,
                author_avatar TEXT NOT NULL,
                content TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                likes INTEGER NOT NULL DEFAULT 0,
                liked_by_me INTEGER NOT NULL DEFAULT 0,
                reply_count INTEGER NOT NULL DEFAULT 0,
                parent_id TEXT,
                author_id TEXT,
                wire_id TEXT,
                comments_enabled INTEGER NOT NULL DEFAULT 1,
                deleted_at INTEGER
            );
            INSERT INTO timeline_posts_new (
                id, author_handle, author_name, author_avatar, content, created_at,
                likes, liked_by_me, reply_count, parent_id,
                author_id, wire_id, comments_enabled, deleted_at
            )
            SELECT
                id, author_handle, author_name, author_avatar, content, created_at,
                likes, liked_by_me, reply_count, parent_id,
                author_id, wire_id, comments_enabled, deleted_at
            FROM timeline_posts;
            DROP TABLE timeline_posts;
            ALTER TABLE timeline_posts_new RENAME TO timeline_posts;",
        )?;
        tx.commit()?;
        Ok(())
    })();
    conn.pragma_update(None, "foreign_keys", true)?;
    result
}

/// Idempotent schema migrations applied on every open.
fn run_migrations(conn: &Connection) -> rusqlite::Result<()> {
    // 1. `timeline_posts` new columns (old DBs lack them).
    let post_cols = table_columns(conn, "timeline_posts")?;
    let additions: [(&str, &str); 4] = [
        ("author_id", "ALTER TABLE timeline_posts ADD COLUMN author_id TEXT"),
        ("wire_id", "ALTER TABLE timeline_posts ADD COLUMN wire_id TEXT"),
        (
            "comments_enabled",
            "ALTER TABLE timeline_posts ADD COLUMN comments_enabled INTEGER NOT NULL DEFAULT 1",
        ),
        ("deleted_at", "ALTER TABLE timeline_posts ADD COLUMN deleted_at INTEGER"),
    ];
    for (col, sql) in additions {
        if !post_cols.iter().any(|c| c == col) {
            conn.execute_batch(sql)?;
        }
    }
    // 2. Drop the remote-reply-breaking `parent_id` FK via table rebuild.
    if timeline_posts_has_parent_fk(conn)? {
        rebuild_timeline_posts_without_parent_fk(conn)?;
    }
    // 3. Indexes that depend on the new columns.
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_timeline_created ON timeline_posts(created_at DESC);
         CREATE INDEX IF NOT EXISTS idx_timeline_parent ON timeline_posts(parent_id);
         CREATE UNIQUE INDEX IF NOT EXISTS idx_timeline_wire_id
             ON timeline_posts(wire_id) WHERE wire_id IS NOT NULL;
         CREATE INDEX IF NOT EXISTS idx_timeline_deleted_at ON timeline_posts(deleted_at);",
    )?;
    // 4. `user_profile` revision / author_id columns.
    let prof_cols = table_columns(conn, "user_profile")?;
    if !prof_cols.iter().any(|c| c == "revision") {
        conn.execute_batch("ALTER TABLE user_profile ADD COLUMN revision INTEGER NOT NULL DEFAULT 0")?;
    }
    if !prof_cols.iter().any(|c| c == "author_id") {
        conn.execute_batch("ALTER TABLE user_profile ADD COLUMN author_id TEXT")?;
    }
    Ok(())
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Generate a reasonably unique id without pulling in `uuid`.
///
/// The monotonic counter matters for tight loops (bulk reaction recording):
/// two calls inside the same clock tick would otherwise mint the same id and
/// hit the `PRIMARY KEY` constraint.
fn new_id(prefix: &str) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}_{nanos}_{seq}")
}

// ---------------------------------------------------------------------------
// Timeline
// ---------------------------------------------------------------------------

fn row_to_post(row: &rusqlite::Row<'_>) -> rusqlite::Result<TimelinePost> {
    Ok(TimelinePost {
        id: row.get(0)?,
        author_handle: row.get(1)?,
        author_name: row.get(2)?,
        author_avatar: row.get(3)?,
        content: row.get(4)?,
        created_at: row.get(5)?,
        likes: row.get(6)?,
        liked_by_me: row.get::<_, i64>(7)? != 0,
        reply_count: row.get(8)?,
        parent_id: row.get(9)?,
        author_id: row.get(10)?,
        wire_id: row.get(11)?,
        comments_enabled: row.get::<_, i64>(12)? != 0,
        deleted_at: row.get(13)?,
    })
}

const POST_COLS: &str = "id, author_handle, author_name, author_avatar, content, created_at, likes, liked_by_me, reply_count, parent_id, author_id, wire_id, comments_enabled, deleted_at";

/// List live (non-deleted) posts. When `parent_id` is `Some`, return that
/// post's replies ordered oldest-first; otherwise return top-level posts
/// newest-first. Kept as the original 4-argument entry point for callers that
/// do not use keyset paging.
pub fn get_timeline_posts(
    conn: &Connection,
    limit: Option<u32>,
    offset: Option<u32>,
    parent_id: Option<String>,
) -> rusqlite::Result<Vec<TimelinePost>> {
    get_timeline_posts_keyset(conn, limit, offset, parent_id, None, None)
}

/// Keyset-paginated list of live (non-deleted) posts.
///
/// Ordering matches the original queries: top-level rows are
/// `created_at DESC, id ASC`, replies are `created_at ASC, id ASC`.
///
/// Cursor handling:
/// - both `before_created_at` and `before_id`: full composite keyset so a page
///   boundary never loses or duplicates a row;
/// - only `before_created_at`: strict comparison (`created_at <` for the DESC
///   top-level feed, `created_at >` for ASC replies) — no empty-string id
///   equality branch is appended, so a boundary row cannot be duplicated;
/// - only `before_id`: falls back to the composite comparison with timestamp 0.
/// - neither: `offset` applies exactly as before (backward compatible).
pub fn get_timeline_posts_keyset(
    conn: &Connection,
    limit: Option<u32>,
    offset: Option<u32>,
    parent_id: Option<String>,
    before_created_at: Option<i64>,
    before_id: Option<String>,
) -> rusqlite::Result<Vec<TimelinePost>> {
    let limit = limit.unwrap_or(50).clamp(1, 500) as i64;
    let offset = offset.unwrap_or(0) as i64;
    let has_cursor = before_created_at.is_some() || before_id.is_some();
    if let Some(parent) = &parent_id {
        // Replies: oldest-first.
        if has_cursor {
            let out = match (before_created_at, before_id) {
                (Some(at), Some(id)) => conn
                    .prepare(&format!(
                        "SELECT {POST_COLS} FROM timeline_posts \
                         WHERE parent_id = ?1 AND deleted_at IS NULL \
                           AND (created_at > ?2 OR (created_at = ?2 AND id > ?3)) \
                         ORDER BY created_at ASC, id ASC LIMIT ?4"
                    ))?
                    .query_map(params![parent, at, id, limit], row_to_post)?
                    .collect::<rusqlite::Result<Vec<_>>>()?,
                (Some(at), None) => conn
                    .prepare(&format!(
                        "SELECT {POST_COLS} FROM timeline_posts \
                         WHERE parent_id = ?1 AND deleted_at IS NULL AND created_at > ?2 \
                         ORDER BY created_at ASC, id ASC LIMIT ?3"
                    ))?
                    .query_map(params![parent, at, limit], row_to_post)?
                    .collect::<rusqlite::Result<Vec<_>>>()?,
                (None, Some(id)) => conn
                    .prepare(&format!(
                        "SELECT {POST_COLS} FROM timeline_posts \
                         WHERE parent_id = ?1 AND deleted_at IS NULL \
                           AND (created_at > 0 OR (created_at = 0 AND id > ?2)) \
                         ORDER BY created_at ASC, id ASC LIMIT ?3"
                    ))?
                    .query_map(params![parent, id, limit], row_to_post)?
                    .collect::<rusqlite::Result<Vec<_>>>()?,
                (None, None) => unreachable!("has_cursor guards this"),
            };
            return Ok(out);
        }
        let sql = format!(
            "SELECT {POST_COLS} FROM timeline_posts \
             WHERE parent_id = ?1 AND deleted_at IS NULL \
             ORDER BY created_at ASC, id ASC LIMIT ?2 OFFSET ?3"
        );
        let mut stmt = conn.prepare(&sql)?;
        let out = stmt
            .query_map(params![parent, limit, offset], row_to_post)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        return Ok(out);
    }
    if has_cursor {
        let out = match (before_created_at, before_id) {
            (Some(at), Some(id)) => conn
                .prepare(&format!(
                    "SELECT {POST_COLS} FROM timeline_posts \
                     WHERE parent_id IS NULL AND deleted_at IS NULL \
                       AND (created_at < ?1 OR (created_at = ?1 AND id > ?2)) \
                     ORDER BY created_at DESC, id ASC LIMIT ?3"
                ))?
                .query_map(params![at, id, limit], row_to_post)?
                .collect::<rusqlite::Result<Vec<_>>>()?,
            (Some(at), None) => conn
                .prepare(&format!(
                    "SELECT {POST_COLS} FROM timeline_posts \
                     WHERE parent_id IS NULL AND deleted_at IS NULL \
                       AND created_at < ?1 \
                     ORDER BY created_at DESC, id ASC LIMIT ?2"
                ))?
                .query_map(params![at, limit], row_to_post)?
                .collect::<rusqlite::Result<Vec<_>>>()?,
            (None, Some(id)) => conn
                .prepare(&format!(
                    "SELECT {POST_COLS} FROM timeline_posts \
                     WHERE parent_id IS NULL AND deleted_at IS NULL \
                       AND (created_at < 0 OR (created_at = 0 AND id > ?1)) \
                     ORDER BY created_at DESC, id ASC LIMIT ?2"
                ))?
                .query_map(params![id, limit], row_to_post)?
                .collect::<rusqlite::Result<Vec<_>>>()?,
            (None, None) => unreachable!("has_cursor guards this"),
        };
        return Ok(out);
    }
    let sql = format!(
        "SELECT {POST_COLS} FROM timeline_posts \
         WHERE parent_id IS NULL AND deleted_at IS NULL \
         ORDER BY created_at DESC, id ASC LIMIT ?1 OFFSET ?2"
    );
    let mut stmt = conn.prepare(&sql)?;
    let out = stmt
        .query_map(params![limit, offset], row_to_post)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(out)
}

/// Insert a post. When it is a reply, bump the parent's `reply_count`.
///
/// The insert and the counter bump run in one transaction so a reply is never
/// left behind with a stale parent `reply_count` if either statement fails.
/// `unchecked_transaction` keeps the `&Connection` signature (all callers hold
/// a shared conn via `with_db!`); it is safe here because we are the only
/// active writer on this connection for the duration of the call.
pub fn create_timeline_post(
    conn: &Connection,
    input: TimelinePostInput,
) -> rusqlite::Result<TimelinePost> {
    let id = new_id("post");
    let comments_enabled = input.comments_enabled.unwrap_or(true);
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO timeline_posts (id, author_handle, author_name, author_avatar, content, created_at, likes, liked_by_me, reply_count, parent_id, author_id, wire_id, comments_enabled) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, 0, 0, ?7, ?8, ?9, ?10)",
        params![
            id,
            input.author_handle,
            input.author_name,
            input.author_avatar,
            input.content,
            input.created_at,
            input.parent_id,
            input.author_id,
            input.wire_id,
            comments_enabled as i64
        ],
    )?;
    if let Some(parent) = &input.parent_id {
        // The parent may be a remote post with no local row: zero affected rows
        // is expected and must not fail (`parent_id` has no FK).
        tx.execute(
            "UPDATE timeline_posts SET reply_count = reply_count + 1 \
             WHERE id = ?1 AND deleted_at IS NULL",
            params![parent],
        )?;
    }
    tx.commit()?;
    get_post_by_id(conn, &id)?.ok_or_else(|| {
        rusqlite::Error::QueryReturnedNoRows
    })
}

pub fn get_post_by_id(conn: &Connection, id: &str) -> rusqlite::Result<Option<TimelinePost>> {
    let sql = format!(
        "SELECT {POST_COLS} FROM timeline_posts WHERE id = ?1 AND deleted_at IS NULL"
    );
    conn.query_row(&sql, params![id], row_to_post).optional()
}

/// Toggle the caller's like on a post and return the updated row.
pub fn toggle_like_post(conn: &Connection, id: &str) -> rusqlite::Result<TimelinePost> {
    let liked = conn
        .query_row(
            "SELECT liked_by_me FROM timeline_posts WHERE id = ?1 AND deleted_at IS NULL",
            params![id],
            |r| r.get::<_, i64>(0),
        )
        .optional()?
        .ok_or(rusqlite::Error::QueryReturnedNoRows)?;
    if liked != 0 {
        conn.execute(
            "UPDATE timeline_posts SET liked_by_me = 0, likes = MAX(likes - 1, 0) WHERE id = ?1",
            params![id],
        )?;
    } else {
        conn.execute(
            "UPDATE timeline_posts SET liked_by_me = 1, likes = likes + 1 WHERE id = ?1",
            params![id],
        )?;
    }
    get_post_by_id(conn, id)?.ok_or(rusqlite::Error::QueryReturnedNoRows)
}

// ---------------------------------------------------------------------------
// Watch history
// ---------------------------------------------------------------------------

const HISTORY_COLS: &str = "media_id, title, title_native, episode, source, watched_at, duration, position, poster_url, poster_status, anilist_id, tmdb_id";

fn row_to_history(row: &rusqlite::Row<'_>) -> rusqlite::Result<WatchHistoryItem> {
    Ok(WatchHistoryItem {
        media_id: row.get(0)?,
        title: row.get(1)?,
        title_native: row.get(2)?,
        episode: row.get(3)?,
        source: row.get(4)?,
        watched_at: row.get(5)?,
        duration: row.get(6)?,
        position: row.get(7)?,
        poster_url: row.get(8)?,
        poster_status: row.get(9)?,
        anilist_id: row.get(10)?,
        tmdb_id: row.get(11)?,
    })
}

/// Insert or update a watch-history entry keyed by `media_id`.
pub fn upsert_watch_history(
    conn: &Connection,
    item: WatchHistoryInput,
) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO watch_history (media_id, title, title_native, episode, source, watched_at, duration, position, poster_url, poster_status, anilist_id, tmdb_id) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12) \
         ON CONFLICT(media_id) DO UPDATE SET \
           title=excluded.title, title_native=excluded.title_native, episode=excluded.episode, \
           source=excluded.source, watched_at=excluded.watched_at, duration=excluded.duration, \
           position=excluded.position, poster_url=excluded.poster_url, poster_status=excluded.poster_status, \
           anilist_id=excluded.anilist_id, tmdb_id=excluded.tmdb_id",
        params![
            item.media_id,
            item.title,
            item.title_native,
            item.episode,
            item.source,
            item.watched_at,
            item.duration,
            item.position,
            item.poster_url,
            item.poster_status,
            item.anilist_id,
            item.tmdb_id
        ],
    )?;
    Ok(())
}

pub fn get_watch_history(
    conn: &Connection,
    limit: Option<u32>,
    offset: Option<u32>,
) -> rusqlite::Result<Vec<WatchHistoryItem>> {
    let limit = limit.unwrap_or(50).clamp(1, 500) as i64;
    let offset = offset.unwrap_or(0) as i64;
    let sql = format!(
        "SELECT {HISTORY_COLS} FROM watch_history ORDER BY watched_at DESC, media_id LIMIT ?1 OFFSET ?2"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![limit, offset], row_to_history)?;
    rows.collect()
}

// ---------------------------------------------------------------------------
// Watch sessions
// ---------------------------------------------------------------------------

fn row_to_session(row: &rusqlite::Row<'_>) -> rusqlite::Result<WatchSessionItem> {
    let mined_json: Option<String> = row.get(7)?;
    let mined_sentences = mined_json
        .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        .unwrap_or_default();
    Ok(WatchSessionItem {
        id: row.get(0)?,
        media_id: row.get(1)?,
        title: row.get(2)?,
        start_time: row.get(3)?,
        end_time: row.get(4)?,
        duration: row.get(5)?,
        cues_mined: row.get(6)?,
        mined_sentences,
    })
}

/// Save a viewing session. `mined_sentences` is stored as a JSON array.
///
/// When `session.id` is `Some`, that client-provided identity is used so
/// repeated saves of one logical session upsert a single row (the web layer
/// re-saves the same session as it progresses). When `None`, a fresh id is
/// generated — the server-authoritative one-shot default.
pub fn save_watch_session(
    conn: &Connection,
    session: WatchSessionInput,
) -> rusqlite::Result<()> {
    let id = match session.id {
        Some(ref id) if !id.is_empty() => id.clone(),
        _ => new_id("sess"),
    };
    let mined = serde_json::to_string(&session.mined_sentences)
        .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
    conn.execute(
        "INSERT INTO watch_sessions (id, media_id, title, start_time, end_time, duration, cues_mined, mined_sentences) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
         ON CONFLICT(id) DO UPDATE SET \
           media_id=excluded.media_id, title=excluded.title, start_time=excluded.start_time, \
           end_time=excluded.end_time, duration=excluded.duration, cues_mined=excluded.cues_mined, \
           mined_sentences=excluded.mined_sentences",
        params![
            id,
            session.media_id,
            session.title,
            session.start_time,
            session.end_time,
            session.duration,
            session.cues_mined,
            mined
        ],
    )?;
    Ok(())
}

pub fn get_watch_sessions(
    conn: &Connection,
    media_id: Option<String>,
) -> rusqlite::Result<Vec<WatchSessionItem>> {
    let (sql, params_used): (String, Vec<Box<dyn rusqlite::ToSql>>) = match &media_id {
        Some(_) => (
            "SELECT id, media_id, title, start_time, end_time, duration, cues_mined, mined_sentences \
             FROM watch_sessions WHERE media_id = ?1 ORDER BY start_time DESC".into(),
            vec![Box::new(media_id)],
        ),
        None => (
            "SELECT id, media_id, title, start_time, end_time, duration, cues_mined, mined_sentences \
             FROM watch_sessions ORDER BY start_time DESC".into(),
            vec![],
        ),
    };
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(params_used), row_to_session)?;
    rows.collect()
}

// ---------------------------------------------------------------------------
// Mining archive
// ---------------------------------------------------------------------------

const MINING_COLS: &str = "id, media_filename, created_at, sentence, word, range_start, range_end";

fn row_to_mining(row: &rusqlite::Row<'_>) -> rusqlite::Result<MiningArchiveItem> {
    Ok(MiningArchiveItem {
        id: row.get(0)?,
        media_filename: row.get(1)?,
        created_at: row.get(2)?,
        sentence: row.get(3)?,
        word: row.get(4)?,
        range_start: row.get(5)?,
        range_end: row.get(6)?,
    })
}

pub fn save_mining_card(conn: &Connection, card: MiningArchiveInput) -> rusqlite::Result<()> {
    let id = new_id("mine");
    conn.execute(
        "INSERT INTO mining_archive (id, media_filename, created_at, sentence, word, range_start, range_end) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            id,
            card.media_filename,
            card.created_at,
            card.sentence,
            card.word,
            card.range_start,
            card.range_end
        ],
    )?;
    Ok(())
}

pub fn get_mining_archive(
    conn: &Connection,
    limit: Option<u32>,
    offset: Option<u32>,
) -> rusqlite::Result<Vec<MiningArchiveItem>> {
    let limit = limit.unwrap_or(50).clamp(1, 500) as i64;
    let offset = offset.unwrap_or(0) as i64;
    let sql = format!(
        "SELECT {MINING_COLS} FROM mining_archive ORDER BY created_at DESC, id LIMIT ?1 OFFSET ?2"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![limit, offset], row_to_mining)?;
    rows.collect()
}

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------

const PROFILE_COLS: &str = "handle, display_name, bio, avatar_url, updated_at, revision, author_id";

fn row_to_profile(row: &rusqlite::Row<'_>) -> rusqlite::Result<UserProfile> {
    Ok(UserProfile {
        handle: row.get(0)?,
        display_name: row.get(1)?,
        bio: row.get(2)?,
        avatar_url: row.get(3)?,
        updated_at: row.get(4)?,
        revision: row.get(5)?,
        author_id: row.get(6)?,
    })
}

pub fn get_profile(conn: &Connection) -> rusqlite::Result<Option<UserProfile>> {
    let sql = format!("SELECT {PROFILE_COLS} FROM user_profile WHERE id = 1");
    conn.query_row(&sql, [], row_to_profile).optional()
}

/// Original 2-argument entry point (no empty-overwrite override, no author id).
pub fn upsert_profile(conn: &Connection, profile: UserProfileInput) -> rusqlite::Result<UserProfile> {
    upsert_profile_with_options(conn, profile, None, None)
}

/// Upsert the single profile row with two P0 guards:
///
/// 1. **Empty-overwrite guard**: when the stored row already has a non-empty
///    `display_name` (after trim) and the incoming `display_name` is empty
///    (after trim), the write is ignored and the existing row is returned
///    unchanged — a blank localStorage bootstrap can no longer erase the
///    SQLite source-of-truth profile. Passing `allow_empty_overwrite =
///    Some(true)` opts in to an explicit clear.
/// 2. **Monotonic revision**: every accepted update bumps `revision` by one.
///    `author_id` is preserved unless a new value is supplied.
pub fn upsert_profile_with_options(
    conn: &Connection,
    profile: UserProfileInput,
    author_id: Option<&str>,
    allow_empty_overwrite: Option<bool>,
) -> rusqlite::Result<UserProfile> {
    fn apply(
        conn: &Connection,
        profile: UserProfileInput,
        author_id: Option<&str>,
        allow_empty_overwrite: Option<bool>,
    ) -> rusqlite::Result<UserProfile> {
        let existing = get_profile(conn)?;
        if let Some(ref existing) = existing {
            let incoming_empty = profile.display_name.trim().is_empty();
            let existing_non_empty = !existing.display_name.trim().is_empty();
            if incoming_empty && existing_non_empty && allow_empty_overwrite != Some(true) {
                return Ok(existing.clone());
            }
        }
        let next_revision = existing.as_ref().map(|p| p.revision + 1).unwrap_or(1);
        conn.execute(
            "INSERT INTO user_profile (id, handle, display_name, bio, avatar_url, updated_at, revision, author_id) \
             VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7) \
             ON CONFLICT(id) DO UPDATE SET \
               handle=excluded.handle, display_name=excluded.display_name, bio=excluded.bio, \
               avatar_url=excluded.avatar_url, updated_at=excluded.updated_at, \
               revision=excluded.revision, \
               author_id=COALESCE(excluded.author_id, user_profile.author_id)",
            params![
                profile.handle,
                profile.display_name,
                profile.bio,
                profile.avatar_url,
                profile.updated_at,
                next_revision,
                author_id
            ],
        )?;
        get_profile(conn)?.ok_or(rusqlite::Error::QueryReturnedNoRows)
    }

    // `migrate_v1` calls this while already inside its own transaction; only
    // open a new transaction when the connection is in autocommit mode.
    if conn.is_autocommit() {
        let tx = conn.unchecked_transaction()?;
        let row = apply(&tx, profile, author_id, allow_empty_overwrite)?;
        tx.commit()?;
        Ok(row)
    } else {
        apply(conn, profile, author_id, allow_empty_overwrite)
    }
}

// ---------------------------------------------------------------------------
// Freenet profiles (docs FREENET_SOCIAL_TIMELINE.md §10.5)
// ---------------------------------------------------------------------------

/// Projection used by every read path. `avatar` is intentionally absent: the
/// feed does not read it yet, and shipping a 64 KiB blob as a JSON array on
/// every cache lookup is pure IPC weight (the column is still written).
const FREENET_PROFILE_COLS: &str =
    "author_id, version, handle, display_name, bio, avatar_mime, fetched_at";

fn row_to_freenet_profile(row: &rusqlite::Row<'_>) -> rusqlite::Result<FreenetProfileRow> {
    Ok(FreenetProfileRow {
        author_id: row.get(0)?,
        version: row.get(1)?,
        handle: row.get(2)?,
        display_name: row.get(3)?,
        bio: row.get(4)?,
        avatar_mime: row.get(5)?,
        fetched_at: row.get(6)?,
    })
}

/// Cached profiles for `author_ids` (an empty request returns nothing).
pub fn get_freenet_profiles(
    conn: &Connection,
    author_ids: &[String],
) -> rusqlite::Result<Vec<FreenetProfileRow>> {
    if author_ids.is_empty() {
        return Ok(Vec::new());
    }
    // One placeholder per id: SQLite has no array parameter, and building the
    // list here keeps the query a single round trip for a whole feed page.
    let placeholders = vec!["?"; author_ids.len()].join(", ");
    let sql = format!(
        "SELECT {FREENET_PROFILE_COLS} FROM freenet_profiles WHERE author_id IN ({placeholders})"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(author_ids.iter()), row_to_freenet_profile)?;
    rows.collect()
}

/// The contract's decoded-avatar cap (`MAX_AVATAR_BYTES`).
///
/// A cached blob above this is either corrupt or was written before the cap
/// existed; either way it must never reach the IPC.
const MAX_AVATAR_BYTES: i64 = 65_536;

/// How many author ids one avatar query may bind.
///
/// SQLite's default `SQLITE_MAX_VARIABLE_NUMBER` is 999, so a long feed page
/// would fail to PREPARE the statement — and the caller would retry the same
/// failing query on every notification.
const AVATAR_QUERY_CHUNK: usize = 100;

/// Cached avatars for `author_ids` (docs §10.7 ③).
///
/// Only rows that actually carry bytes: an author without a shared avatar is
/// simply absent, which the renderer shows as the default picture — the same
/// state as "profile not fetched yet". The bytes go back as base64 because that
/// is what the contract carries on the wire and what the web layer decodes into
/// a `Blob`; the column itself stays a real BLOB so SQLite holds the image, not
/// an 87 KB string.
///
/// Fail-closed twice:
/// - a row whose blob is larger than the contract's decoded cap is SKIPPED, not
///   shipped — a corrupt or pre-cap row would otherwise put megabytes of base64
///   on the IPC (and the web layer would reject it anyway);
/// - `author_ids` is queried in chunks, because SQLite binds at most 999
///   parameters by default and a long feed page would fail to prepare the
///   statement — which looks like "no avatars at all", on every retry.
pub fn get_freenet_profile_avatars(
    conn: &Connection,
    author_ids: &[String],
) -> rusqlite::Result<Vec<FreenetProfileAvatarRow>> {
    if author_ids.is_empty() {
        return Ok(Vec::new());
    }
    use base64::Engine;
    let mut rows = Vec::new();
    for chunk in author_ids.chunks(AVATAR_QUERY_CHUNK) {
        let placeholders = vec!["?"; chunk.len()].join(", ");
        let sql = format!(
            "SELECT author_id, version, avatar_mime, avatar FROM freenet_profiles \
             WHERE avatar IS NOT NULL AND length(avatar) > 0 \
             AND length(avatar) <= {max} \
             AND author_id IN ({placeholders})",
            max = MAX_AVATAR_BYTES
        );
        let mut stmt = conn.prepare(&sql)?;
        let mapped = stmt.query_map(
            rusqlite::params_from_iter(chunk.iter().map(|id| id as &dyn rusqlite::ToSql)),
            |row| {
                let bytes: Vec<u8> = row.get(3)?;
                Ok(FreenetProfileAvatarRow {
                    author_id: row.get(0)?,
                    version: row.get(1)?,
                    avatar_mime: row.get(2)?,
                    avatar_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
                })
            },
        )?;
        for row in mapped {
            rows.push(row?);
        }
    }
    Ok(rows)
}

/// Every cached profile, newest fetch first (used by tests and diagnostics).
pub fn get_all_freenet_profiles(conn: &Connection) -> rusqlite::Result<Vec<FreenetProfileRow>> {
    let sql = format!(
        "SELECT {FREENET_PROFILE_COLS} FROM freenet_profiles ORDER BY fetched_at DESC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], row_to_freenet_profile)?;
    rows.collect()
}

/// Store a fetched profile.
///
/// The caller only writes what it actually fetched, so this is a plain upsert:
/// `version` is the contract's monotonic revision, and a stale write is refused
/// in the web layer by comparing versions before calling this.
pub fn upsert_freenet_profile(
    conn: &Connection,
    profile: FreenetProfileInput,
) -> rusqlite::Result<FreenetProfileRow> {
    // The wire carries the avatar as base64; the column is a real BLOB so the
    // decoded bytes are what a future reader (avatar rendering, ③) needs.
    let avatar: Option<Vec<u8>> = match profile.avatar_base64.as_deref() {
        None | Some("") => None,
        Some(text) => {
            use base64::Engine;
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(text)
                .map_err(|error| {
                    rusqlite::Error::ToSqlConversionFailure(Box::new(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        format!("avatar is not base64: {error}"),
                    )))
                })?;
            Some(bytes)
        }
    };
    conn.execute(
        "INSERT INTO freenet_profiles \
           (author_id, version, handle, display_name, bio, avatar_mime, avatar, fetched_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
         ON CONFLICT(author_id) DO UPDATE SET \
           version=excluded.version, handle=excluded.handle, \
           display_name=excluded.display_name, bio=excluded.bio, \
           avatar_mime=excluded.avatar_mime, avatar=excluded.avatar, \
           fetched_at=excluded.fetched_at",
        params![
            profile.author_id,
            profile.version,
            profile.handle,
            profile.display_name,
            profile.bio,
            profile.avatar_mime,
            avatar,
            profile.fetched_at
        ],
    )?;
    get_freenet_profiles(conn, std::slice::from_ref(&profile.author_id))?
        .into_iter()
        .next()
        .ok_or(rusqlite::Error::QueryReturnedNoRows)
}

// ---------------------------------------------------------------------------
// KV store
// ---------------------------------------------------------------------------

pub fn kv_get(conn: &Connection, key: &str) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT value FROM kv_store WHERE key = ?1",
        params![key],
        |r| r.get(0),
    )
    .optional()
}

pub fn kv_set(conn: &Connection, key: &str, value: &str) -> rusqlite::Result<()> {
    let now = now_ms();
    conn.execute(
        "INSERT INTO kv_store (key, value, updated_at) VALUES (?1, ?2, ?3) \
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
        params![key, value, now],
    )?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Local activity record (docs FREENET_ACTIVITY_AND_DECAY.md §2.3)
// ---------------------------------------------------------------------------

/// Record that a post was viewed. `first_viewed_at` is set once and never
/// rewritten — only `last_viewed_at` moves on a repeat view.
pub fn record_timeline_view(conn: &Connection, post_id: &str) -> rusqlite::Result<TimelineViewRow> {
    let now = now_ms();
    conn.execute(
        // MAX() (scalar, two args) keeps the newer stamp when the device clock
        // steps backwards, so `last_viewed_at` never regresses.
        "INSERT INTO timeline_views (post_id, first_viewed_at, last_viewed_at) \
         VALUES (?1, ?2, ?2) \
         ON CONFLICT(post_id) DO UPDATE SET \
           last_viewed_at = MAX(timeline_views.last_viewed_at, excluded.last_viewed_at)",
        params![post_id, now],
    )?;
    conn.query_row(
        "SELECT post_id, first_viewed_at, last_viewed_at FROM timeline_views WHERE post_id = ?1",
        params![post_id],
        row_to_timeline_view,
    )
}

fn row_to_timeline_view(row: &rusqlite::Row<'_>) -> rusqlite::Result<TimelineViewRow> {
    Ok(TimelineViewRow {
        post_id: row.get(0)?,
        first_viewed_at: row.get(1)?,
        last_viewed_at: row.get(2)?,
    })
}

/// Viewed posts, most recently viewed first. `limit` defaults to 100 and is
/// clamped to 1..=1000 (same convention as the other list commands).
pub fn list_timeline_views(
    conn: &Connection,
    limit: Option<u32>,
) -> rusqlite::Result<Vec<TimelineViewRow>> {
    let limit = limit.unwrap_or(100).clamp(1, 1000) as i64;
    let mut stmt = conn.prepare(
        "SELECT post_id, first_viewed_at, last_viewed_at FROM timeline_views \
         ORDER BY last_viewed_at DESC, post_id LIMIT ?1",
    )?;
    let rows = stmt.query_map(params![limit], row_to_timeline_view)?;
    rows.collect()
}

/// Record a like/comment given or received. The row id is minted here so the
/// client only supplies what it observed (ID · time · kind, never body text).
///
/// Idempotent: re-recording the same observation (target · kind · direction ·
/// author · created_at) hits `idx_timeline_reactions_identity` and returns the
/// already-stored row instead of adding a duplicate.
pub fn record_reaction(
    conn: &Connection,
    target_wire_id: &str,
    kind: &str,
    direction: &str,
    author_id: Option<&str>,
    created_at: i64,
) -> rusqlite::Result<TimelineReactionRow> {
    let id = new_id("react");
    conn.execute(
        "INSERT INTO timeline_reactions (id, target_wire_id, kind, direction, author_id, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
         ON CONFLICT DO NOTHING",
        params![id, target_wire_id, kind, direction, author_id, created_at],
    )?;
    // `IS` is SQLite's NULL-safe equality, so an unknown author still matches.
    conn.query_row(
        "SELECT id, target_wire_id, kind, direction, author_id, created_at \
         FROM timeline_reactions \
         WHERE target_wire_id = ?1 AND kind = ?2 AND direction = ?3 \
           AND author_id IS ?4 AND created_at = ?5 \
         ORDER BY id LIMIT 1",
        params![target_wire_id, kind, direction, author_id, created_at],
        row_to_reaction,
    )
}

fn row_to_reaction(row: &rusqlite::Row<'_>) -> rusqlite::Result<TimelineReactionRow> {
    Ok(TimelineReactionRow {
        id: row.get(0)?,
        target_wire_id: row.get(1)?,
        kind: row.get(2)?,
        direction: row.get(3)?,
        author_id: row.get(4)?,
        created_at: row.get(5)?,
    })
}

/// Most recent reactions first. `limit` defaults to 100 and is clamped to 1..=1000.
pub fn list_reactions(
    conn: &Connection,
    limit: Option<u32>,
) -> rusqlite::Result<Vec<TimelineReactionRow>> {
    let limit = limit.unwrap_or(100).clamp(1, 1000) as i64;
    let mut stmt = conn.prepare(
        "SELECT id, target_wire_id, kind, direction, author_id, created_at \
         FROM timeline_reactions ORDER BY created_at DESC, id LIMIT ?1",
    )?;
    let rows = stmt.query_map(params![limit], row_to_reaction)?;
    rows.collect()
}

fn row_to_wire_id_map(row: &rusqlite::Row<'_>) -> rusqlite::Result<WireIdMapRow> {
    Ok(WireIdMapRow {
        local_id: row.get(0)?,
        wire_id: row.get(1)?,
        author_id: row.get(2)?,
        updated_at: row.get(3)?,
    })
}

/// Bind a local id to its contract wire id. `local_id` is the key; `wire_id` is
/// UNIQUE, so binding a wire id already owned by another local id fails fast
/// instead of silently stealing the 1:1 pairing.
pub fn upsert_wire_id_map(
    conn: &Connection,
    local_id: &str,
    wire_id: &str,
    author_id: Option<&str>,
) -> rusqlite::Result<WireIdMapRow> {
    let now = now_ms();
    conn.execute(
        // COALESCE keeps a previously known author when the new write omits it.
        "INSERT INTO wire_id_map (local_id, wire_id, author_id, updated_at) \
         VALUES (?1, ?2, ?3, ?4) \
         ON CONFLICT(local_id) DO UPDATE SET \
           wire_id=excluded.wire_id, \
           author_id=COALESCE(excluded.author_id, wire_id_map.author_id), \
           updated_at=excluded.updated_at",
        params![local_id, wire_id, author_id, now],
    )?;
    get_wire_id_map_row(conn, local_id)?.ok_or(rusqlite::Error::QueryReturnedNoRows)
}

fn get_wire_id_map_row(
    conn: &Connection,
    local_id: &str,
) -> rusqlite::Result<Option<WireIdMapRow>> {
    conn.query_row(
        "SELECT local_id, wire_id, author_id, updated_at FROM wire_id_map WHERE local_id = ?1",
        params![local_id],
        row_to_wire_id_map,
    )
    .optional()
}

/// The local-id ↔ wire-id correspondence table, most recently updated first.
/// `limit` defaults to 100 and is clamped to 1..=1000.
pub fn get_wire_id_map(
    conn: &Connection,
    limit: Option<u32>,
) -> rusqlite::Result<Vec<WireIdMapRow>> {
    let limit = limit.unwrap_or(100).clamp(1, 1000) as i64;
    let mut stmt = conn.prepare(
        "SELECT local_id, wire_id, author_id, updated_at FROM wire_id_map \
         ORDER BY updated_at DESC, local_id LIMIT ?1",
    )?;
    let rows = stmt.query_map(params![limit], row_to_wire_id_map)?;
    rows.collect()
}

// ---------------------------------------------------------------------------
// Send queue (`timeline_outbox`)
// ---------------------------------------------------------------------------

fn row_to_outbox(row: &rusqlite::Row<'_>) -> rusqlite::Result<OutboxRow> {
    Ok(OutboxRow {
        record_id: row.get(0)?,
        wire_id: row.get(1)?,
        kind: row.get(2)?,
        author_id: row.get(3)?,
        target_day: row.get(4)?,
        payload_json: row.get(5)?,
        state: row.get(6)?,
        attempts: row.get(7)?,
        last_error: row.get(8)?,
        next_retry_at: row.get(9)?,
        created_at: row.get(10)?,
    })
}

const OUTBOX_COLS: &str = "record_id, wire_id, kind, author_id, target_day, payload_json, state, attempts, last_error, next_retry_at, created_at";

fn get_outbox_row(conn: &Connection, record_id: &str) -> rusqlite::Result<OutboxRow> {
    let sql = format!("SELECT {OUTBOX_COLS} FROM timeline_outbox WHERE record_id = ?1");
    conn.query_row(&sql, params![record_id], row_to_outbox)
        .optional()?
        .ok_or(rusqlite::Error::QueryReturnedNoRows)
}

/// Enqueue one outbound record idempotently.
///
/// On `record_id` collision the existing row is kept unless it is still
/// `pending`, in which case its payload / target day / wire id are refreshed.
/// Already `sent` / `stored` / `failed_permanent` rows are never reset.
// The flat argument list mirrors the Tauri command boundary 1:1.
#[allow(clippy::too_many_arguments)]
pub fn outbox_enqueue(
    conn: &Connection,
    record_id: &str,
    wire_id: Option<&str>,
    kind: &str,
    author_id: &str,
    target_day: &str,
    payload_json: &str,
    created_at: Option<i64>,
) -> rusqlite::Result<OutboxRow> {
    let created_at = created_at.unwrap_or_else(now_ms);
    conn.execute(
        "INSERT INTO timeline_outbox (record_id, wire_id, kind, author_id, target_day, payload_json, state, attempts, last_error, next_retry_at, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', 0, NULL, 0, ?7) \
         ON CONFLICT(record_id) DO UPDATE SET \
           wire_id = COALESCE(excluded.wire_id, timeline_outbox.wire_id), \
           payload_json = excluded.payload_json, \
           target_day = excluded.target_day \
         WHERE timeline_outbox.state = 'pending'",
        params![
            record_id,
            wire_id,
            kind,
            author_id,
            target_day,
            payload_json,
            created_at
        ],
    )?;
    get_outbox_row(conn, record_id)
}

/// List outbox rows in queue order (oldest first).
///
/// `include_failed_permanent` defaults to `false`, so permanently failed rows
/// are isolated out of the normal queue. When `due_before` is `Some(ts)`, only
/// rows whose `next_retry_at <= ts` are returned (a due-only view so the caller
/// never sends a not-yet-due row or misses a due one). `limit` defaults to 100
/// and clamps to 1..=1000.
pub fn outbox_list(
    conn: &Connection,
    author_id: Option<&str>,
    include_failed_permanent: Option<bool>,
    due_before: Option<i64>,
    limit: Option<i64>,
) -> rusqlite::Result<Vec<OutboxRow>> {
    let limit = limit.unwrap_or(100).clamp(1, 1000);
    let include_failed = include_failed_permanent.unwrap_or(false);
    let mut clauses: Vec<String> = Vec::new();
    let mut bind: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
    if let Some(author) = author_id {
        bind.push(Box::new(author.to_string()));
        clauses.push(format!("author_id = ?{}", bind.len()));
    }
    if !include_failed {
        clauses.push("state <> 'failed_permanent'".to_string());
    }
    if let Some(due) = due_before {
        bind.push(Box::new(due));
        clauses.push(format!("next_retry_at <= ?{}", bind.len()));
    }
    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };
    bind.push(Box::new(limit));
    let limit_idx = bind.len();
    let sql = format!(
        "SELECT {OUTBOX_COLS} FROM timeline_outbox {where_sql} \
         ORDER BY created_at ASC, record_id ASC LIMIT ?{limit_idx}"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(bind.iter().map(|b| b.as_ref())), row_to_outbox)?;
    rows.collect()
}

/// Update one outbox row's delivery state.
pub fn outbox_update_state(
    conn: &Connection,
    record_id: &str,
    state: &str,
    attempts: i64,
    last_error: Option<&str>,
    next_retry_at: i64,
) -> rusqlite::Result<OutboxRow> {
    let changed = conn.execute(
        "UPDATE timeline_outbox SET state = ?1, attempts = ?2, last_error = ?3, next_retry_at = ?4 \
         WHERE record_id = ?5",
        params![state, attempts.max(0), last_error, next_retry_at, record_id],
    )?;
    if changed == 0 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    get_outbox_row(conn, record_id)
}

/// Remove one outbox row. Returns `true` when a row was deleted.
pub fn outbox_remove(conn: &Connection, record_id: &str) -> rusqlite::Result<bool> {
    let changed = conn.execute(
        "DELETE FROM timeline_outbox WHERE record_id = ?1",
        params![record_id],
    )?;
    Ok(changed > 0)
}

/// Cancel every unsent row matching `target_id` as `record_id` or `wire_id`.
///
/// Only rows not yet handed off (`state NOT IN ('sent','stored')`) are
/// deleted. `kinds` defaults to `["post","reply"]`; pass an explicit list to
/// cancel other kinds. Returns the number of canceled rows.
pub fn outbox_cancel_by_target(
    conn: &Connection,
    target_id: &str,
    kinds: Option<Vec<String>>,
) -> rusqlite::Result<i64> {
    let kinds = kinds.unwrap_or_else(|| vec!["post".to_string(), "reply".to_string()]);
    if kinds.is_empty() {
        return Ok(0);
    }
    let kind_placeholders: Vec<String> = (0..kinds.len()).map(|_| "?".to_string()).collect();
    let sql = format!(
        "DELETE FROM timeline_outbox \
         WHERE state NOT IN ('sent','stored') \
           AND kind IN ({}) \
           AND (record_id = ? OR wire_id = ?)",
        kind_placeholders.join(", ")
    );
    let mut bind: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
    for kind in &kinds {
        bind.push(Box::new(kind.clone()));
    }
    bind.push(Box::new(target_id.to_string()));
    bind.push(Box::new(target_id.to_string()));
    let changed = conn.execute(
        &sql,
        rusqlite::params_from_iter(bind.iter().map(|b| b.as_ref())),
    )?;
    Ok(changed as i64)
}

// ---------------------------------------------------------------------------
// Delete ledger (`timeline_tombstones`)
// ---------------------------------------------------------------------------

fn row_to_tombstone(row: &rusqlite::Row<'_>) -> rusqlite::Result<TimelineTombstoneRow> {
    Ok(TimelineTombstoneRow {
        record_id: row.get(0)?,
        wire_id: row.get(1)?,
        author_id: row.get(2)?,
        deleted_at: row.get(3)?,
        published: row.get::<_, i64>(4)? != 0,
    })
}

const TOMBSTONE_COLS: &str = "record_id, wire_id, author_id, deleted_at, published";

fn get_tombstone_row(conn: &Connection, record_id: &str) -> rusqlite::Result<Option<TimelineTombstoneRow>> {
    let sql = format!("SELECT {TOMBSTONE_COLS} FROM timeline_tombstones WHERE record_id = ?1");
    conn.query_row(&sql, params![record_id], row_to_tombstone).optional()
}

/// Atomically delete one timeline entry in a single transaction:
///
/// 1. soft-delete the local `timeline_posts` row (`deleted_at` stamp) and safely
///    decrement the parent's `reply_count` when it was a reply and the row
///    actually transitioned from live to deleted;
/// 2. upsert the `timeline_tombstones` ledger row so a reload can never
///    resurrect the entry;
/// 3. cancel unsent `post` / `reply` outbox rows targeting this record id or
///    wire id.
///
/// Deleting a remote-only id (no local row) still records the tombstone.
pub fn delete_timeline_entry(
    conn: &Connection,
    record_id: &str,
    wire_id: Option<&str>,
    author_id: &str,
    deleted_at: Option<i64>,
) -> rusqlite::Result<TimelineTombstoneRow> {
    let deleted_at = deleted_at.unwrap_or_else(now_ms);
    let tx = conn.unchecked_transaction()?;
    let existing: Option<(Option<String>, Option<String>)> = tx
        .query_row(
            "SELECT parent_id, wire_id FROM timeline_posts WHERE id = ?1",
            params![record_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let post_wire_id = existing.as_ref().and_then(|(_, w)| w.clone());
    let resolved_wire_id: Option<String> = wire_id
        .map(str::to_string)
        .or_else(|| post_wire_id.clone());
    if let Some((parent_id, _)) = &existing {
        let changed = tx.execute(
            "UPDATE timeline_posts SET deleted_at = ?1 WHERE id = ?2 AND deleted_at IS NULL",
            params![deleted_at, record_id],
        )?;
        if changed > 0 {
            if let Some(parent) = parent_id {
                tx.execute(
                    "UPDATE timeline_posts SET reply_count = MAX(reply_count - 1, 0) \
                     WHERE id = ?1 AND deleted_at IS NULL",
                    params![parent],
                )?;
            }
        }
    }
    // On conflict the first deletion's `deleted_at` and `published` flags are
    // preserved: the local post already carries the first `deleted_at` (later
    // calls do not change it), and a published tombstone must not become
    // unpublished just because the caller deleted again.
    tx.execute(
        "INSERT INTO timeline_tombstones (record_id, wire_id, author_id, deleted_at, published) \
         VALUES (?1, ?2, ?3, ?4, 0) \
         ON CONFLICT(record_id) DO UPDATE SET \
           wire_id = COALESCE(excluded.wire_id, timeline_tombstones.wire_id), \
           author_id = excluded.author_id",
        params![record_id, resolved_wire_id.as_deref(), author_id, deleted_at],
    )?;
    // Cancel unsent post/reply outbox rows matching the record id or either
    // observed wire id (caller-supplied preferred, local row fallback).
    tx.execute(
        "DELETE FROM timeline_outbox \
         WHERE state NOT IN ('sent','stored') \
           AND kind IN ('post','reply') \
           AND (record_id = ?1 \
                OR (?2 IS NOT NULL AND wire_id = ?2) \
                OR (?3 IS NOT NULL AND wire_id = ?3))",
        params![record_id, resolved_wire_id.as_deref(), post_wire_id.as_deref()],
    )?;
    let row = get_tombstone_row(&tx, record_id)?.ok_or(rusqlite::Error::QueryReturnedNoRows)?;
    tx.commit()?;
    Ok(row)
}

/// Mark a tombstone as published to the network.
pub fn mark_tombstone_published(
    conn: &Connection,
    record_id: &str,
) -> rusqlite::Result<TimelineTombstoneRow> {
    let changed = conn.execute(
        "UPDATE timeline_tombstones SET published = 1 WHERE record_id = ?1",
        params![record_id],
    )?;
    if changed == 0 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    get_tombstone_row(conn, record_id)?.ok_or(rusqlite::Error::QueryReturnedNoRows)
}

/// Roll back a tombstone when the network delete was explicitly rejected.
///
/// Only a tombstone owned by `author_id` is removed, and only when it has NOT
/// been published (`published = 0`); a tombstone already announced to the
/// network returns `Ok(false)` and is left untouched. If the local post was
/// soft-deleted with the same `deleted_at` stamp, it is restored and its
/// parent's `reply_count` is incremented back (only for a live parent, same
/// condition as creation/deletion). Everything runs in one transaction.
/// Returns `true` when a tombstone was rolled back.
pub fn rollback_tombstone(
    conn: &Connection,
    record_id: &str,
    author_id: &str,
) -> rusqlite::Result<bool> {
    let tx = conn.unchecked_transaction()?;
    let tomb: Option<(i64, i64)> = tx
        .query_row(
            "SELECT deleted_at, published FROM timeline_tombstones WHERE record_id = ?1 AND author_id = ?2",
            params![record_id, author_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((tomb_deleted_at, published)) = tomb else {
        tx.commit()?;
        return Ok(false);
    };
    if published != 0 {
        tx.commit()?;
        return Ok(false);
    }
    tx.execute(
        "DELETE FROM timeline_tombstones WHERE record_id = ?1 AND author_id = ?2",
        params![record_id, author_id],
    )?;
    let restored = tx.execute(
        "UPDATE timeline_posts SET deleted_at = NULL WHERE id = ?1 AND deleted_at = ?2",
        params![record_id, tomb_deleted_at],
    )?;
    if restored > 0 {
        let parent: Option<Option<String>> = tx
            .query_row(
                "SELECT parent_id FROM timeline_posts WHERE id = ?1",
                params![record_id],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(Some(parent)) = parent {
            tx.execute(
                "UPDATE timeline_posts SET reply_count = reply_count + 1 \
                 WHERE id = ?1 AND deleted_at IS NULL",
                params![parent],
            )?;
        }
    }
    tx.commit()?;
    Ok(true)
}

/// List tombstones, newest deletion first, optionally filtered by author.
pub fn list_timeline_tombstones(
    conn: &Connection,
    author_id: Option<&str>,
) -> rusqlite::Result<Vec<TimelineTombstoneRow>> {
    let mut bind: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
    let where_sql = if let Some(author) = author_id {
        bind.push(Box::new(author.to_string()));
        "WHERE author_id = ?1".to_string()
    } else {
        String::new()
    };
    let sql = format!(
        "SELECT {TOMBSTONE_COLS} FROM timeline_tombstones {where_sql} \
         ORDER BY deleted_at DESC, record_id ASC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(
        rusqlite::params_from_iter(bind.iter().map(|b| b.as_ref())),
        row_to_tombstone,
    )?;
    rows.collect()
}

// ---------------------------------------------------------------------------
// Normalized likes (`timeline_likes`)
// ---------------------------------------------------------------------------

fn row_to_like(row: &rusqlite::Row<'_>) -> rusqlite::Result<TimelineLikeRow> {
    Ok(TimelineLikeRow {
        target_wire_id: row.get(0)?,
        author_id: row.get(1)?,
        created_at: row.get(2)?,
    })
}

/// Idempotent like insert (`INSERT OR IGNORE`): re-liking never duplicates or
/// overwrites the original `created_at` (composite PK dedupes).
pub fn upsert_timeline_like(
    conn: &Connection,
    target_wire_id: &str,
    author_id: &str,
    created_at: Option<i64>,
) -> rusqlite::Result<TimelineLikeRow> {
    let created_at = created_at.unwrap_or_else(now_ms);
    conn.execute(
        "INSERT OR IGNORE INTO timeline_likes (target_wire_id, author_id, created_at) \
         VALUES (?1, ?2, ?3)",
        params![target_wire_id, author_id, created_at],
    )?;
    conn.query_row(
        "SELECT target_wire_id, author_id, created_at FROM timeline_likes \
         WHERE target_wire_id = ?1 AND author_id = ?2",
        params![target_wire_id, author_id],
        row_to_like,
    )
}

/// List likes, optionally filtered by author and/or a set of target wire ids.
/// An explicit empty `target_wire_ids` list returns nothing.
///
/// `target_wire_ids` is queried in chunks of 100 (same reason as
/// `get_freenet_profile_avatars`: SQLite binds at most 999 parameters by
/// default, and a long feed page would fail to prepare the statement).
/// The merged result keeps the global `created_at DESC, target_wire_id ASC,
/// author_id ASC` order.
pub fn list_timeline_likes(
    conn: &Connection,
    author_id: Option<&str>,
    target_wire_ids: Option<&[String]>,
) -> rusqlite::Result<Vec<TimelineLikeRow>> {
    const LIKES_QUERY_CHUNK: usize = 100;
    let collect_chunk = |ids: Option<&[String]>| -> rusqlite::Result<Vec<TimelineLikeRow>> {
        let mut bind: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
        let mut clauses: Vec<String> = Vec::new();
        if let Some(author) = author_id {
            bind.push(Box::new(author.to_string()));
            clauses.push(format!("author_id = ?{}", bind.len()));
        }
        if let Some(chunk) = ids {
            let mut placeholders = Vec::with_capacity(chunk.len());
            for id in chunk {
                bind.push(Box::new(id.clone()));
                placeholders.push(format!("?{}", bind.len()));
            }
            clauses.push(format!("target_wire_id IN ({})", placeholders.join(", ")));
        }
        let where_sql = if clauses.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", clauses.join(" AND "))
        };
        let sql = format!(
            "SELECT target_wire_id, author_id, created_at FROM timeline_likes {where_sql} \
             ORDER BY created_at DESC, target_wire_id ASC, author_id ASC"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(
            rusqlite::params_from_iter(bind.iter().map(|b| b.as_ref())),
            row_to_like,
        )?;
        rows.collect()
    };
    match target_wire_ids {
        None => collect_chunk(None),
        Some([]) => Ok(Vec::new()),
        Some(ids) => {
            let mut merged = Vec::new();
            for chunk in ids.chunks(LIKES_QUERY_CHUNK) {
                merged.extend(collect_chunk(Some(chunk))?);
            }
            merged.sort_by(|a, b| {
                b.created_at
                    .cmp(&a.created_at)
                    .then_with(|| a.target_wire_id.cmp(&b.target_wire_id))
                    .then_with(|| a.author_id.cmp(&b.author_id))
            });
            Ok(merged)
        }
    }
}

// ---------------------------------------------------------------------------
// One-shot migration
// ---------------------------------------------------------------------------

/// Import the browser-exported payload inside a single transaction. Idempotent:
/// re-importing the same payload produces the same state. Every insert is an
/// `ON CONFLICT ... DO UPDATE` upsert (never `INSERT OR REPLACE`) so re-import
/// cannot DELETE+re-INSERT a parent row and thereby fire `ON DELETE CASCADE`
/// against its replies or a history row's sessions.
pub fn migrate_v1(conn: &mut Connection, payload: MigrationPayloadV1) -> rusqlite::Result<()> {
    let tx = conn.transaction()?;
    for post in payload.posts {
        tx.execute(
            "INSERT INTO timeline_posts (id, author_handle, author_name, author_avatar, content, created_at, likes, liked_by_me, reply_count, parent_id, author_id, wire_id, comments_enabled, deleted_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14) \
             ON CONFLICT(id) DO UPDATE SET \
               author_handle=excluded.author_handle, author_name=excluded.author_name, \
               author_avatar=excluded.author_avatar, content=excluded.content, \
               created_at=excluded.created_at, likes=excluded.likes, \
               liked_by_me=excluded.liked_by_me, reply_count=excluded.reply_count, \
               parent_id=excluded.parent_id, \
               author_id=COALESCE(excluded.author_id, timeline_posts.author_id), \
               wire_id=COALESCE(excluded.wire_id, timeline_posts.wire_id), \
               comments_enabled=excluded.comments_enabled, \
               deleted_at=COALESCE(excluded.deleted_at, timeline_posts.deleted_at)",
            params![
                post.id,
                post.author_handle,
                post.author_name,
                post.author_avatar,
                post.content,
                post.created_at,
                post.likes,
                post.liked_by_me as i64,
                post.reply_count,
                post.parent_id,
                post.author_id,
                post.wire_id,
                post.comments_enabled as i64,
                post.deleted_at
            ],
        )?;
    }
    for h in payload.watch_history {
        upsert_watch_history(&tx, WatchHistoryInput {
            media_id: h.media_id,
            title: h.title,
            title_native: h.title_native,
            episode: h.episode,
            source: h.source,
            watched_at: h.watched_at,
            duration: h.duration,
            position: h.position,
            poster_url: h.poster_url,
            poster_status: h.poster_status,
            anilist_id: h.anilist_id,
            tmdb_id: h.tmdb_id,
        })?;
    }
    for s in payload.watch_sessions {
        // Guarantee parent watch_history row exists so browser-era orphaned sessions
        // (which originated in an older or separate store) do not abort the migration
        // with a FOREIGN KEY constraint failure.
        tx.execute(
            "INSERT INTO watch_history (media_id, title, source, watched_at) \
             VALUES (?1, ?2, 'local', ?3) \
             ON CONFLICT(media_id) DO NOTHING",
            params![s.media_id, s.title, s.end_time],
        )?;

        let mined = serde_json::to_string(&s.mined_sentences)
            .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
        tx.execute(
            "INSERT INTO watch_sessions (id, media_id, title, start_time, end_time, duration, cues_mined, mined_sentences) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
             ON CONFLICT(id) DO UPDATE SET \
               media_id=excluded.media_id, title=excluded.title, start_time=excluded.start_time, \
               end_time=excluded.end_time, duration=excluded.duration, \
               cues_mined=excluded.cues_mined, mined_sentences=excluded.mined_sentences",
            params![s.id, s.media_id, s.title, s.start_time, s.end_time, s.duration, s.cues_mined, mined],
        )?;
    }
    for m in payload.mining_archive {
        tx.execute(
            "INSERT INTO mining_archive (id, media_filename, created_at, sentence, word, range_start, range_end) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
             ON CONFLICT(id) DO UPDATE SET \
               media_filename=excluded.media_filename, created_at=excluded.created_at, \
               sentence=excluded.sentence, word=excluded.word, range_start=excluded.range_start, \
               range_end=excluded.range_end",
            params![m.id, m.media_filename, m.created_at, m.sentence, m.word, m.range_start, m.range_end],
        )?;
    }
    if let Some(p) = payload.profile {
        upsert_profile(&tx, UserProfileInput {
            handle: p.handle,
            display_name: p.display_name,
            bio: p.bio,
            avatar_url: p.avatar_url,
            updated_at: p.updated_at,
        })?;
    }
    for kv in payload.kv {
        kv_set(&tx, &kv.key, &kv.value)?;
    }
    tx.commit()?;
    Ok(())
}
