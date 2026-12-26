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
    FOREIGN KEY(parent_id) REFERENCES timeline_posts(id) ON DELETE CASCADE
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
    updated_at INTEGER NOT NULL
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
    })
}

const POST_COLS: &str = "id, author_handle, author_name, author_avatar, content, created_at, likes, liked_by_me, reply_count, parent_id";

/// List posts. When `parent_id` is `Some`, return that post's replies ordered
/// oldest-first; otherwise return top-level posts newest-first.
pub fn get_timeline_posts(
    conn: &Connection,
    limit: Option<u32>,
    offset: Option<u32>,
    parent_id: Option<String>,
) -> rusqlite::Result<Vec<TimelinePost>> {
    let limit = limit.unwrap_or(50).clamp(1, 500) as i64;
    let offset = offset.unwrap_or(0) as i64;
    // Replies are returned oldest-first so a thread reads top-down; top-level
    // posts are newest-first for the feed.
    let mut stmt = if let Some(parent) = &parent_id {
        let sql = format!(
            "SELECT {POST_COLS} FROM timeline_posts WHERE parent_id = ?1 ORDER BY created_at ASC, id LIMIT ?2 OFFSET ?3"
        );
        let mut stmt = conn.prepare(&sql)?;
        let out = stmt
            .query_map(params![parent, limit, offset], row_to_post)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        return Ok(out);
    } else {
        let sql = format!(
            "SELECT {POST_COLS} FROM timeline_posts WHERE parent_id IS NULL ORDER BY created_at DESC, id LIMIT ?1 OFFSET ?2"
        );
        conn.prepare(&sql)?
    };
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
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO timeline_posts (id, author_handle, author_name, author_avatar, content, created_at, likes, liked_by_me, reply_count, parent_id) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, 0, 0, ?7)",
        params![
            id,
            input.author_handle,
            input.author_name,
            input.author_avatar,
            input.content,
            input.created_at,
            input.parent_id
        ],
    )?;
    if let Some(parent) = &input.parent_id {
        tx.execute(
            "UPDATE timeline_posts SET reply_count = reply_count + 1 WHERE id = ?1",
            params![parent],
        )?;
    }
    tx.commit()?;
    get_post_by_id(conn, &id)?.ok_or_else(|| {
        rusqlite::Error::QueryReturnedNoRows
    })
}

pub fn get_post_by_id(conn: &Connection, id: &str) -> rusqlite::Result<Option<TimelinePost>> {
    let sql = format!("SELECT {POST_COLS} FROM timeline_posts WHERE id = ?1");
    conn.query_row(&sql, params![id], row_to_post).optional()
}

/// Toggle the caller's like on a post and return the updated row.
pub fn toggle_like_post(conn: &Connection, id: &str) -> rusqlite::Result<TimelinePost> {
    let liked = conn
        .query_row(
            "SELECT liked_by_me FROM timeline_posts WHERE id = ?1",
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

const PROFILE_COLS: &str = "handle, display_name, bio, avatar_url, updated_at";

fn row_to_profile(row: &rusqlite::Row<'_>) -> rusqlite::Result<UserProfile> {
    Ok(UserProfile {
        handle: row.get(0)?,
        display_name: row.get(1)?,
        bio: row.get(2)?,
        avatar_url: row.get(3)?,
        updated_at: row.get(4)?,
    })
}

pub fn get_profile(conn: &Connection) -> rusqlite::Result<Option<UserProfile>> {
    let sql = format!("SELECT {PROFILE_COLS} FROM user_profile WHERE id = 1");
    conn.query_row(&sql, [], row_to_profile).optional()
}

pub fn upsert_profile(conn: &Connection, profile: UserProfileInput) -> rusqlite::Result<UserProfile> {
    conn.execute(
        "INSERT INTO user_profile (id, handle, display_name, bio, avatar_url, updated_at) \
         VALUES (1, ?1, ?2, ?3, ?4, ?5) \
         ON CONFLICT(id) DO UPDATE SET \
           handle=excluded.handle, display_name=excluded.display_name, bio=excluded.bio, \
           avatar_url=excluded.avatar_url, updated_at=excluded.updated_at",
        params![
            profile.handle,
            profile.display_name,
            profile.bio,
            profile.avatar_url,
            profile.updated_at
        ],
    )?;
    get_profile(conn)?.ok_or(rusqlite::Error::QueryReturnedNoRows)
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
            "INSERT INTO timeline_posts (id, author_handle, author_name, author_avatar, content, created_at, likes, liked_by_me, reply_count, parent_id) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10) \
             ON CONFLICT(id) DO UPDATE SET \
               author_handle=excluded.author_handle, author_name=excluded.author_name, \
               author_avatar=excluded.author_avatar, content=excluded.content, \
               created_at=excluded.created_at, likes=excluded.likes, \
               liked_by_me=excluded.liked_by_me, reply_count=excluded.reply_count, \
               parent_id=excluded.parent_id",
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
                post.parent_id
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
