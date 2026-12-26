//! Unit tests for the embedded SQLite store, run against an in-memory
//! database so no Tauri runtime or on-disk state is required.

use tauri_plugin_database::store;
use tauri_plugin_database::{
    FreenetProfileInput, MigrationPayloadV1, MiningArchiveInput, TimelinePostInput,
    UserProfileInput, WatchHistoryInput, WatchSessionInput, WatchSessionItem,
};

fn conn() -> rusqlite::Connection {
    store::open_in_memory().expect("open in-memory db")
}

fn sample_post_input(created_at: i64, parent_id: Option<String>) -> TimelinePostInput {
    TimelinePostInput {
        author_handle: format!("handle_{created_at}"),
        author_name: "Author".into(),
        author_avatar: "avatar.png".into(),
        content: "こんにちは世界".into(),
        created_at,
        parent_id,
    }
}

#[test]
fn schema_creates_all_tables() {
    let c = conn();
    for table in [
        "timeline_posts",
        "watch_history",
        "watch_sessions",
        "mining_archive",
        "user_profile",
        "kv_store",
        "freenet_profiles",
    ] {
        let n: i64 = c
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
                [table],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 1, "table {table} should exist");
    }
}

#[test]
fn wal_mode_is_enabled_on_disk() {
    let dir = std::env::temp_dir().join("entei_db_test_wal");
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("wal.db");
    let _ = std::fs::remove_file(&path);
    let c = store::open(&path).unwrap();
    let mode: String = c
        .query_row("PRAGMA journal_mode", [], |r| r.get(0))
        .unwrap();
    assert_eq!(mode.to_lowercase(), "wal");
    drop(c);
    let _ = std::fs::remove_file(&path);
}

#[test]
fn foreign_keys_are_enforced() {
    let c = conn();
    let on: i64 = c
        .query_row("PRAGMA foreign_keys", [], |r| r.get(0))
        .unwrap();
    assert_eq!(on, 1);
}

#[test]
fn timeline_create_and_list_top_level() {
    let mut c = conn();
    let p1 = store::create_timeline_post(&c, sample_post_input(100, None)).unwrap();
    let p2 = store::create_timeline_post(&c, sample_post_input(200, None)).unwrap();
    assert_ne!(p1.id, p2.id);
    assert_eq!(p1.likes, 0);
    assert!(!p1.liked_by_me);

    let posts = store::get_timeline_posts(&mut c, None, None, None).unwrap();
    assert_eq!(posts.len(), 2);
    // newest first
    assert_eq!(posts[0].id, p2.id);
    assert_eq!(posts[1].id, p1.id);
}

#[test]
fn timeline_replies_filter_and_increment_parent_count() {
    let mut c = conn();
    let parent = store::create_timeline_post(&c, sample_post_input(100, None)).unwrap();
    let r1 = store::create_timeline_post(&c, sample_post_input(110, Some(parent.id.clone()))).unwrap();
    let _r2 = store::create_timeline_post(&c, sample_post_input(120, Some(parent.id.clone()))).unwrap();

    // parent's reply_count bumped twice
    let updated_parent = store::get_timeline_posts(&mut c, None, None, None).unwrap();
    assert_eq!(updated_parent[0].reply_count, 2);

    // only replies listed when parent_id given
    let replies = store::get_timeline_posts(&mut c, None, None, Some(parent.id)).unwrap();
    assert_eq!(replies.len(), 2);
    // oldest first within a thread
    assert_eq!(replies[0].id, r1.id);
}

#[test]
fn timeline_toggle_like_flips_and_updates_count() {
    let mut c = conn();
    let p = store::create_timeline_post(&c, sample_post_input(100, None)).unwrap();
    let liked = store::toggle_like_post(&mut c, &p.id).unwrap();
    assert!(liked.liked_by_me);
    assert_eq!(liked.likes, 1);
    let unliked = store::toggle_like_post(&mut c, &p.id).unwrap();
    assert!(!unliked.liked_by_me);
    assert_eq!(unliked.likes, 0);
}

#[test]
fn timeline_toggle_like_missing_post_errors() {
    let mut c = conn();
    assert!(store::toggle_like_post(&mut c, "nope").is_err());
}

#[test]
fn timeline_paging() {
    let mut c = conn();
    for i in 0..10 {
        store::create_timeline_post(&c, sample_post_input(i, None)).unwrap();
    }
    let page1 = store::get_timeline_posts(&mut c, Some(3), Some(0), None).unwrap();
    let page2 = store::get_timeline_posts(&mut c, Some(3), Some(3), None).unwrap();
    assert_eq!(page1.len(), 3);
    assert_eq!(page2.len(), 3);
    // pages do not overlap
    let ids1: Vec<_> = page1.iter().map(|p| p.id.clone()).collect();
    let ids2: Vec<_> = page2.iter().map(|p| p.id.clone()).collect();
    assert!(ids1.iter().all(|id| !ids2.contains(id)));
}

#[test]
fn watch_history_upsert_is_idempotent_by_media_id() {
    let mut c = conn();
    let item = WatchHistoryInput {
        media_id: "m1".into(),
        title: "Title".into(),
        title_native: Some("タイトル".into()),
        episode: Some(3),
        source: "local".into(),
        watched_at: 1000,
        duration: Some(120.0),
        position: Some(30.0),
        poster_url: Some("p.jpg".into()),
        poster_status: Some("ok".into()),
        anilist_id: Some(42),
        tmdb_id: None,
    };
    store::upsert_watch_history(&mut c, item.clone()).unwrap();
    store::upsert_watch_history(&mut c, WatchHistoryInput {
        watched_at: 2000,
        position: Some(60.0),
        ..item
    })
    .unwrap();

    let all = store::get_watch_history(&mut c, None, None).unwrap();
    assert_eq!(all.len(), 1, "upsert should not duplicate");
    assert_eq!(all[0].watched_at, 2000);
    assert_eq!(all[0].position, Some(60.0));
}

#[test]
fn watch_sessions_save_and_filter_by_media() {
    let mut c = conn();
    store::upsert_watch_history(&mut c, WatchHistoryInput {
        media_id: "m1".into(),
        title: "T".into(),
        title_native: None,
        episode: None,
        source: "local".into(),
        watched_at: 1,
        duration: None,
        position: None,
        poster_url: None,
        poster_status: None,
        anilist_id: None,
        tmdb_id: None,
    })
    .unwrap();

    store::save_watch_session(&mut c, WatchSessionInput {
        id: None,
        media_id: "m1".into(),
        title: "T".into(),
        start_time: 100,
        end_time: 200,
        duration: 100,
        cues_mined: 2,
        mined_sentences: vec!["文1".into(), "文2".into()],
    })
    .unwrap();
    // m2 needs its own history row: watch_sessions.media_id is a foreign key.
    store::upsert_watch_history(&mut c, WatchHistoryInput {
        media_id: "m2".into(),
        title: "Other".into(),
        title_native: None,
        episode: None,
        source: "local".into(),
        watched_at: 2,
        duration: None,
        position: None,
        poster_url: None,
        poster_status: None,
        anilist_id: None,
        tmdb_id: None,
    })
    .unwrap();
    store::save_watch_session(&mut c, WatchSessionInput {
        id: None,
        media_id: "m2".into(),
        title: "Other".into(),
        start_time: 300,
        end_time: 400,
        duration: 100,
        cues_mined: 0,
        mined_sentences: vec![],
    })
    .unwrap();

    let all = store::get_watch_sessions(&mut c, None).unwrap();
    assert_eq!(all.len(), 2);
    let filtered = store::get_watch_sessions(&mut c, Some("m1".into())).unwrap();
    assert_eq!(filtered.len(), 1);
    assert_eq!(filtered[0].mined_sentences, vec!["文1".to_string(), "文2".to_string()]);
    assert_eq!(filtered[0].cues_mined, 2);
}

#[test]
fn watch_session_client_id_upserts_single_row() {
    let mut c = conn();
    store::upsert_watch_history(&mut c, WatchHistoryInput {
        media_id: "m1".into(),
        title: "T".into(),
        title_native: None,
        episode: None,
        source: "local".into(),
        watched_at: 1,
        duration: None,
        position: None,
        poster_url: None,
        poster_status: None,
        anilist_id: None,
        tmdb_id: None,
    })
    .unwrap();

    // The web layer re-saves the SAME session id as it progresses.
    let sid = "watch-abc".to_string();
    store::save_watch_session(&mut c, WatchSessionInput {
        id: Some(sid.clone()),
        media_id: "m1".into(),
        title: "T".into(),
        start_time: 100,
        end_time: 150,
        duration: 50,
        cues_mined: 0,
        mined_sentences: vec![],
    })
    .unwrap();
    store::save_watch_session(&mut c, WatchSessionInput {
        id: Some(sid.clone()),
        media_id: "m1".into(),
        title: "T".into(),
        start_time: 100,
        end_time: 300,
        duration: 200,
        cues_mined: 1,
        mined_sentences: vec!["文".into()],
    })
    .unwrap();

    let all = store::get_watch_sessions(&mut c, Some("m1".into())).unwrap();
    assert_eq!(all.len(), 1, "same client id must upsert one row");
    assert_eq!(all[0].id, sid);
    assert_eq!(all[0].duration, 200);
    assert_eq!(all[0].cues_mined, 1);
    assert_eq!(all[0].mined_sentences, vec!["文".to_string()]);
}

#[test]
fn mining_archive_save_and_list() {
    let mut c = conn();
    store::save_mining_card(&mut c, MiningArchiveInput {
        media_filename: "ep01.mkv".into(),
        created_at: 500,
        sentence: "これはペンです".into(),
        word: Some("ペン".into()),
        range_start: Some(1.0),
        range_end: Some(2.5),
    })
    .unwrap();
    store::save_mining_card(&mut c, MiningArchiveInput {
        media_filename: "ep01.mkv".into(),
        created_at: 900,
        sentence: "二文目".into(),
        word: None,
        range_start: None,
        range_end: None,
    })
    .unwrap();

    let all = store::get_mining_archive(&mut c, None, None).unwrap();
    assert_eq!(all.len(), 2);
    assert_eq!(all[0].sentence, "二文目"); // newest first
    assert_eq!(all[1].word, Some("ペン".to_string()));
}

#[test]
fn profile_upsert_single_row() {
    let mut c = conn();
    assert!(store::get_profile(&mut c).unwrap().is_none());
    let p = store::upsert_profile(&mut c, UserProfileInput {
        handle: "yosia".into(),
        display_name: "Yosia".into(),
        bio: Some("hi".into()),
        avatar_url: None,
        updated_at: 1,
    })
    .unwrap();
    assert_eq!(p.handle, "yosia");
    let p2 = store::upsert_profile(&mut c, UserProfileInput {
        handle: "yosia2".into(),
        display_name: "Y2".into(),
        bio: None,
        avatar_url: Some("a.png".into()),
        updated_at: 2,
    })
    .unwrap();
    assert_eq!(p2.handle, "yosia2");
    // still a single row
    let n: i64 = c.query_row("SELECT COUNT(*) FROM user_profile", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 1);
    assert_eq!(store::get_profile(&mut c).unwrap().unwrap().updated_at, 2);
}

#[test]
fn kv_get_set_roundtrip_and_overwrite() {
    let mut c = conn();
    assert_eq!(store::kv_get(&mut c, "k").unwrap(), None);
    store::kv_set(&mut c, "k", "v1").unwrap();
    assert_eq!(store::kv_get(&mut c, "k").unwrap(), Some("v1".into()));
    store::kv_set(&mut c, "k", "v2").unwrap();
    assert_eq!(store::kv_get(&mut c, "k").unwrap(), Some("v2".into()));
    assert_eq!(store::kv_get(&mut c, "missing").unwrap(), None);
}

#[test]
fn migrate_v1_imports_everything_in_one_call() {
    let mut c = conn();
    let payload = MigrationPayloadV1 {
        posts: vec![tauri_plugin_database::TimelinePost {
            id: "p1".into(),
            author_handle: "h".into(),
            author_name: "n".into(),
            author_avatar: "a".into(),
            content: "c".into(),
            created_at: 1,
            likes: 5,
            liked_by_me: true,
            reply_count: 0,
            parent_id: None,
        }],
        watch_history: vec![tauri_plugin_database::WatchHistoryItem {
            media_id: "m1".into(),
            title: "T".into(),
            title_native: None,
            episode: None,
            source: "youtube".into(),
            watched_at: 10,
            duration: None,
            position: None,
            poster_url: None,
            poster_status: None,
            anilist_id: None,
            tmdb_id: None,
        }],
        watch_sessions: vec![tauri_plugin_database::WatchSessionItem {
            id: "s1".into(),
            media_id: "m1".into(),
            title: "T".into(),
            start_time: 1,
            end_time: 2,
            duration: 1,
            cues_mined: 3,
            mined_sentences: vec!["x".into()],
        }],
        mining_archive: vec![tauri_plugin_database::MiningArchiveItem {
            id: "mi1".into(),
            media_filename: "f.mkv".into(),
            created_at: 7,
            sentence: "s".into(),
            word: Some("w".into()),
            range_start: None,
            range_end: None,
        }],
        profile: Some(tauri_plugin_database::UserProfile {
            handle: "yosia".into(),
            display_name: "Y".into(),
            bio: None,
            avatar_url: None,
            updated_at: 9,
        }),
        kv: vec![tauri_plugin_database::KvEntry {
            key: "flag".into(),
            value: "1".into(),
        }],
    };
    store::migrate_v1(&mut c, payload).unwrap();

    assert_eq!(store::get_timeline_posts(&mut c, None, None, None).unwrap().len(), 1);
    assert_eq!(store::get_watch_history(&mut c, None, None).unwrap().len(), 1);
    assert_eq!(store::get_watch_sessions(&mut c, None).unwrap().len(), 1);
    assert_eq!(store::get_mining_archive(&mut c, None, None).unwrap().len(), 1);
    assert_eq!(store::get_profile(&mut c).unwrap().unwrap().handle, "yosia");
    assert_eq!(store::kv_get(&mut c, "flag").unwrap(), Some("1".into()));
}

#[test]
fn migrate_v1_is_idempotent() {
    let mut c = conn();
    let payload = MigrationPayloadV1 {
        kv: vec![tauri_plugin_database::KvEntry { key: "k".into(), value: "v".into() }],
        ..Default::default()
    };
    store::migrate_v1(&mut c, payload.clone()).unwrap();
    store::migrate_v1(&mut c, payload).unwrap();
    let n: i64 = c.query_row("SELECT COUNT(*) FROM kv_store", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 1);
}

#[test]
fn migrate_v1_reimport_does_not_cascade_delete_replies() {
    let mut c = conn();
    // Seed a parent + reply through the normal write path so the DB has real
    // child rows that an `INSERT OR REPLACE` on the parent would cascade-delete.
    let parent = store::create_timeline_post(&c, sample_post_input(100, None)).unwrap();
    let reply = store::create_timeline_post(&c, sample_post_input(110, Some(parent.id.clone()))).unwrap();

    // Re-import the same parent (authoritative reply_count = 1).
    let payload = MigrationPayloadV1 {
        posts: vec![tauri_plugin_database::TimelinePost {
            id: parent.id.clone(),
            author_handle: parent.author_handle.clone(),
            author_name: parent.author_name.clone(),
            author_avatar: parent.author_avatar.clone(),
            content: parent.content.clone(),
            created_at: parent.created_at,
            likes: 0,
            liked_by_me: false,
            reply_count: 1,
            parent_id: None,
        }],
        ..Default::default()
    };
    store::migrate_v1(&mut c, payload).unwrap();

    // The reply must survive the parent's upsert — ON CONFLICT DO UPDATE never
    // DELETEs the parent row, so ON DELETE CASCADE cannot fire.
    let replies = store::get_timeline_posts(&mut c, None, None, Some(parent.id)).unwrap();
    assert_eq!(replies.len(), 1, "reply must not be cascade-deleted on re-import");
    assert_eq!(replies[0].id, reply.id);
}

#[test]
fn cascade_delete_removes_sessions_with_history() {
    let mut c = conn();
    store::upsert_watch_history(&mut c, WatchHistoryInput {
        media_id: "m1".into(),
        title: "T".into(),
        title_native: None,
        episode: None,
        source: "local".into(),
        watched_at: 1,
        duration: None,
        position: None,
        poster_url: None,
        poster_status: None,
        anilist_id: None,
        tmdb_id: None,
    })
    .unwrap();
    store::save_watch_session(&mut c, WatchSessionInput {
        id: None,
        media_id: "m1".into(),
        title: "T".into(),
        start_time: 1,
        end_time: 2,
        duration: 1,
        cues_mined: 0,
        mined_sentences: vec![],
    })
    .unwrap();
    c.execute("DELETE FROM watch_history WHERE media_id='m1'", []).unwrap();
    let n: i64 = c.query_row("SELECT COUNT(*) FROM watch_sessions", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 0, "session should be cascade-deleted with its history");
}

#[test]
fn migrate_v1_orphaned_sessions_do_not_abort() {
    let mut c = conn();
    // Payload contains watch_sessions with a media_id that is NOT in watch_history.
    let payload = MigrationPayloadV1 {
        posts: vec![],
        watch_history: vec![],
        watch_sessions: vec![WatchSessionItem {
            id: "orphan-sess-1".into(),
            media_id: "never-seen-media".into(),
            title: "Orphaned Movie".into(),
            start_time: 1000,
            end_time: 2000,
            duration: 1000,
            cues_mined: 0,
            mined_sentences: vec![],
        }],
        mining_archive: vec![],
        profile: None,
        kv: vec![],
    };

    // Must succeed without foreign key constraint failure.
    store::migrate_v1(&mut c, payload).unwrap();

    let sessions = store::get_watch_sessions(&mut c, Some("never-seen-media".into())).unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].id, "orphan-sess-1");

    let history = store::get_watch_history(&mut c, None, None).unwrap();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].media_id, "never-seen-media");
    assert_eq!(history[0].title, "Orphaned Movie");
}

// ---------------------------------------------------------------------------
// Freenet profiles (docs FREENET_SOCIAL_TIMELINE.md §10.5)
// ---------------------------------------------------------------------------

fn sample_freenet_profile(author_id: &str, version: i64, name: &str) -> FreenetProfileInput {
    FreenetProfileInput {
        author_id: author_id.into(),
        version,
        handle: "@yosia".into(),
        display_name: name.into(),
        bio: "learning Japanese".into(),
        avatar_mime: "image/webp".into(),
        // "Man" — the base64 vector the contract's own tests use.
        avatar_base64: Some("TWFu".into()),
        fetched_at: 1_730_000_000_000,
    }
}

/// The avatar BLOB, read straight from the column: it is deliberately NOT part
/// of `FreenetProfileRow` (returning 64 KiB as a JSON array on every cache
/// lookup would be pure IPC weight) — the renderer reads it through its own
/// projection, `get_freenet_profile_avatars` (docs §10.7 ③).
fn stored_avatar(c: &rusqlite::Connection, author_id: &str) -> Option<Vec<u8>> {
    c.query_row(
        "SELECT avatar FROM freenet_profiles WHERE author_id = ?1",
        [author_id],
        |row| row.get(0),
    )
    .expect("row must exist")
}

#[test]
fn freenet_profile_upsert_round_trips_and_decodes_the_avatar_blob() {
    let c = conn();
    let stored = store::upsert_freenet_profile(&c, sample_freenet_profile("author-a", 1, "Yosia"))
        .expect("upsert must succeed");
    assert_eq!(stored.author_id, "author-a");
    assert_eq!(stored.version, 1);
    assert_eq!(stored.display_name, "Yosia");
    // The wire's base64 is decoded into real bytes in the BLOB column (even
    // though the row projection no longer carries it).
    assert_eq!(stored_avatar(&c, "author-a").as_deref(), Some(&b"Man"[..]));

    // A newer version replaces the row rather than adding one.
    let updated = store::upsert_freenet_profile(&c, sample_freenet_profile("author-a", 2, "Renamed"))
        .expect("upsert must succeed");
    assert_eq!(updated.version, 2);
    assert_eq!(updated.display_name, "Renamed");
    assert_eq!(store::get_all_freenet_profiles(&c).unwrap().len(), 1);
}

#[test]
fn freenet_profiles_are_read_by_author_id_and_unknown_ids_are_silent() {
    let c = conn();
    store::upsert_freenet_profile(&c, sample_freenet_profile("author-a", 3, "A")).unwrap();
    store::upsert_freenet_profile(&c, sample_freenet_profile("author-b", 1, "B")).unwrap();

    let found = store::get_freenet_profiles(&c, &["author-b".to_string(), "author-x".to_string()])
        .expect("query must succeed");
    // Only the known author is returned: an unknown id is simply absent, which
    // is what makes the web layer fall back to the signed handle.
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].author_id, "author-b");

    // No ids, no query (and no SQL with an empty IN list).
    assert!(store::get_freenet_profiles(&c, &[]).unwrap().is_empty());
}

#[test]
fn a_profile_without_an_avatar_stores_a_null_blob() {
    let c = conn();
    let mut input = sample_freenet_profile("author-c", 1, "C");
    input.avatar_base64 = None;
    let stored = store::upsert_freenet_profile(&c, input).unwrap();
    assert_eq!(stored.author_id, "author-c");
    assert!(stored_avatar(&c, "author-c").is_none());
}

#[test]
fn an_avatar_that_is_not_base64_is_refused() {
    let c = conn();
    let mut input = sample_freenet_profile("author-d", 1, "D");
    input.avatar_base64 = Some("not base64!!".into());
    assert!(store::upsert_freenet_profile(&c, input).is_err());
}

#[test]
fn freenet_profile_avatars_are_read_only_for_authors_that_have_one() {
    let c = conn();
    store::upsert_freenet_profile(&c, sample_freenet_profile("author-a", 4, "A")).unwrap();
    let mut without = sample_freenet_profile("author-b", 1, "B");
    without.avatar_base64 = None;
    store::upsert_freenet_profile(&c, without).unwrap();

    let avatars = store::get_freenet_profile_avatars(
        &c,
        &["author-a".into(), "author-b".into(), "author-x".into()],
    )
    .expect("query must succeed");
    // The author without an avatar is absent rather than empty: the renderer
    // keeps the default picture instead of trying to decode nothing.
    assert_eq!(avatars.len(), 1);
    assert_eq!(avatars[0].author_id, "author-a");
    assert_eq!(avatars[0].version, 4);
    assert_eq!(avatars[0].avatar_mime, "image/webp");
    // The BLOB goes back in the wire's base64 form, which is what the web layer
    // decodes into a `Blob` for the avatar URL.
    assert_eq!(avatars[0].avatar_base64, "TWFu");

    assert!(store::get_freenet_profile_avatars(&c, &[]).unwrap().is_empty());
}

#[test]
fn an_avatar_over_the_cap_is_never_shipped() {
    use base64::Engine;
    let c = conn();
    store::upsert_freenet_profile(&c, sample_freenet_profile("author-a", 1, "A")).unwrap();

    // A row written before the cap existed (or corrupted in place): 64 KiB + 1
    // decoded byte is over the contract's limit, so it must not be base64'd onto
    // the IPC at all.
    let mut over = sample_freenet_profile("author-big", 1, "BIG");
    over.avatar_base64 = Some(base64::engine::general_purpose::STANDARD.encode(vec![0u8; 65_537]));
    store::upsert_freenet_profile(&c, over).unwrap();

    let avatars = store::get_freenet_profile_avatars(&c, &["author-a".into(), "author-big".into()])
        .expect("query must succeed");
    assert_eq!(avatars.len(), 1);
    assert_eq!(avatars[0].author_id, "author-a");

    // Exactly at the cap is a real avatar: the boundary is inclusive, the same
    // way the contract accepts 64 KiB and rejects 64 KiB + 1.
    let mut exact = sample_freenet_profile("author-exact", 1, "EXACT");
    exact.avatar_base64 = Some(base64::engine::general_purpose::STANDARD.encode(vec![7u8; 65_536]));
    store::upsert_freenet_profile(&c, exact).unwrap();
    let avatars = store::get_freenet_profile_avatars(&c, &["author-exact".into()]).unwrap();
    assert_eq!(avatars.len(), 1);
}

#[test]
fn more_author_ids_than_one_statement_can_bind_are_chunked() {
    let c = conn();
    let mut ids = Vec::new();
    // 250 ids is well past one chunk (100) and would exceed SQLite's 999 bind
    // parameters only for much larger pages, so this pins the chunking itself.
    for index in 0..250 {
        let id = format!("author-{index}");
        let mut input = sample_freenet_profile(&id, 1, "A");
        input.avatar_base64 = Some("TWFu".into());
        store::upsert_freenet_profile(&c, input).unwrap();
        ids.push(id);
    }
    let avatars = store::get_freenet_profile_avatars(&c, &ids).expect("chunked query must succeed");
    assert_eq!(avatars.len(), 250);
}

// ---------------------------------------------------------------------------
// Local activity record (docs FREENET_ACTIVITY_AND_DECAY.md §2.3)
// ---------------------------------------------------------------------------

#[test]
fn local_activity_tables_exist_and_reopen_does_not_duplicate_create() {
    let c = conn();
    for table in ["timeline_views", "timeline_reactions", "wire_id_map"] {
        let n: i64 = c
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
                [table],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 1, "table {table} should exist");
    }
    drop(c);

    // Restart-equivalent: open the same on-disk file twice. `IF NOT EXISTS`
    // must make the second open a no-op that keeps the data. The directory is
    // per-process so parallel test runs never share a file.
    let dir = std::env::temp_dir().join(format!(
        "entei_db_test_local_activity_reopen_{}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("reopen.db");
    let cleanup = |dir: &std::path::Path| {
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(dir.join(format!("reopen.db{suffix}")));
        }
        let _ = std::fs::remove_dir(dir);
    };
    cleanup(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    {
        let c = store::open(&path).unwrap();
        store::record_timeline_view(&c, "post-1").unwrap();
        store::record_reaction(&c, "wire-1", "like", "given", Some("alice"), 10).unwrap();
        store::upsert_wire_id_map(&c, "local-1", "wire-1", Some("alice")).unwrap();
    }
    {
        let c = store::open(&path).expect("second open must not fail on CREATE TABLE IF NOT EXISTS");
        assert_eq!(store::list_timeline_views(&c, None).unwrap().len(), 1);
        assert_eq!(store::list_reactions(&c, None).unwrap().len(), 1);
        assert_eq!(store::get_wire_id_map(&c, None).unwrap().len(), 1);
    }
    cleanup(&dir);
}

#[test]
fn timeline_view_upsert_keeps_first_and_moves_last() {
    let c = conn();
    let first = store::record_timeline_view(&c, "post-a").unwrap();
    assert_eq!(first.first_viewed_at, first.last_viewed_at);

    std::thread::sleep(std::time::Duration::from_millis(15));
    let second = store::record_timeline_view(&c, "post-a").unwrap();
    assert_eq!(second.post_id, "post-a");
    assert_eq!(second.first_viewed_at, first.first_viewed_at, "first must not move");
    assert!(
        second.last_viewed_at > second.first_viewed_at,
        "last must advance on a repeat view"
    );

    let all = store::list_timeline_views(&c, None).unwrap();
    assert_eq!(all.len(), 1, "upsert must not duplicate the row");
    assert_eq!(all[0].first_viewed_at, first.first_viewed_at);
    assert_eq!(all[0].last_viewed_at, second.last_viewed_at);
}

#[test]
fn timeline_view_last_viewed_never_regresses_when_the_clock_steps_back() {
    let c = conn();
    store::record_timeline_view(&c, "post-a").unwrap();
    // Simulate a future stamp already stored (e.g. the device clock was ahead).
    let future = 4_102_444_800_000_i64;
    c.execute(
        "UPDATE timeline_views SET first_viewed_at = ?1, last_viewed_at = ?1 WHERE post_id = 'post-a'",
        [future],
    )
    .unwrap();

    let after = store::record_timeline_view(&c, "post-a").unwrap();
    assert_eq!(after.last_viewed_at, future, "MAX() must keep the newer stamp");
    assert_eq!(after.first_viewed_at, future);
    let rows = store::list_timeline_views(&c, None).unwrap();
    assert_eq!(rows.len(), 1);
}

#[test]
fn timeline_views_respect_limit_and_clamp() {
    let c = conn();
    for i in 0..150 {
        store::record_timeline_view(&c, &format!("post-{i}")).unwrap();
    }
    assert_eq!(store::list_timeline_views(&c, None).unwrap().len(), 100, "default is 100");
    assert_eq!(store::list_timeline_views(&c, Some(5)).unwrap().len(), 5);
    assert_eq!(store::list_timeline_views(&c, Some(5000)).unwrap().len(), 150);
    assert_eq!(store::list_timeline_views(&c, Some(0)).unwrap().len(), 1, "clamped to 1");
}

#[test]
fn reactions_record_and_list_newest_first() {
    let c = conn();
    let r1 = store::record_reaction(&c, "wire-1", "like", "given", Some("bob"), 100).unwrap();
    let r2 = store::record_reaction(&c, "wire-2", "comment", "received", None, 200).unwrap();
    assert_ne!(r1.id, r2.id, "the Rust side mints the id");
    assert_eq!(r1.kind, "like");
    assert_eq!(r1.direction, "given");
    assert_eq!(r2.author_id, None);

    let listed = store::list_reactions(&c, None).unwrap();
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].id, r2.id, "newest created_at first");
    assert_eq!(listed[1].id, r1.id);

    let limited = store::list_reactions(&c, Some(1)).unwrap();
    assert_eq!(limited.len(), 1);
    assert_eq!(limited[0].id, r2.id);
}

#[test]
fn recording_the_same_reaction_twice_is_idempotent() {
    let c = conn();
    let first = store::record_reaction(&c, "wire-1", "like", "given", Some("bob"), 100).unwrap();
    let again = store::record_reaction(&c, "wire-1", "like", "given", Some("bob"), 100).unwrap();
    assert_eq!(again.id, first.id, "re-sync returns the existing row");
    assert_eq!(store::list_reactions(&c, None).unwrap().len(), 1);

    // Same identity with an unknown author (NULL) also dedupes.
    let anon1 = store::record_reaction(&c, "wire-2", "comment", "received", None, 300).unwrap();
    let anon2 = store::record_reaction(&c, "wire-2", "comment", "received", None, 300).unwrap();
    assert_eq!(anon1.id, anon2.id);
    assert_eq!(store::list_reactions(&c, None).unwrap().len(), 2);

    // A different observation still adds a row.
    store::record_reaction(&c, "wire-1", "like", "given", Some("bob"), 101).unwrap();
    store::record_reaction(&c, "wire-1", "comment", "given", Some("bob"), 100).unwrap();
    assert_eq!(store::list_reactions(&c, None).unwrap().len(), 4);
}

#[test]
fn reactions_reject_unknown_kind_and_direction() {
    let c = conn();
    assert!(store::record_reaction(&c, "wire-1", "share", "given", None, 1).is_err());
    assert!(store::record_reaction(&c, "wire-1", "like", "sent", None, 1).is_err());
    // Neither bad row was written.
    assert!(store::list_reactions(&c, None).unwrap().is_empty());
}

#[test]
fn wire_id_map_upsert_updates_and_wire_id_stays_unique() {
    let c = conn();
    let row = store::upsert_wire_id_map(&c, "local-1", "wire-1", Some("alice")).unwrap();
    assert_eq!(row.wire_id, "wire-1");

    std::thread::sleep(std::time::Duration::from_millis(15));
    let updated = store::upsert_wire_id_map(&c, "local-1", "wire-2", Some("carol")).unwrap();
    assert_eq!(updated.local_id, "local-1");
    assert_eq!(updated.wire_id, "wire-2");
    assert_eq!(updated.author_id.as_deref(), Some("carol"));
    assert!(updated.updated_at > row.updated_at, "updated_at must advance");

    // Rebinding the same local id must not duplicate rows.
    assert_eq!(store::get_wire_id_map(&c, None).unwrap().len(), 1);

    // Omitting the author keeps the one already known.
    let kept = store::upsert_wire_id_map(&c, "local-1", "wire-2", None).unwrap();
    assert_eq!(kept.author_id.as_deref(), Some("carol"));

    // A wire id already owned by another local id is refused (1:1 pairing).
    store::upsert_wire_id_map(&c, "local-2", "wire-3", None).unwrap();
    assert!(
        store::upsert_wire_id_map(&c, "local-2", "wire-2", None).is_err(),
        "wire_id UNIQUE must hold across local ids"
    );
    assert_eq!(store::get_wire_id_map(&c, None).unwrap().len(), 2);
}

#[test]
fn wire_id_map_respects_limit_and_clamp() {
    let c = conn();
    for i in 0..150 {
        store::upsert_wire_id_map(&c, &format!("local-{i}"), &format!("wire-{i}"), None).unwrap();
    }
    assert_eq!(store::get_wire_id_map(&c, None).unwrap().len(), 100, "default is 100");
    assert_eq!(store::get_wire_id_map(&c, Some(5)).unwrap().len(), 5);
    assert_eq!(store::get_wire_id_map(&c, Some(5000)).unwrap().len(), 150);
    assert_eq!(store::get_wire_id_map(&c, Some(0)).unwrap().len(), 1, "clamped to 1");
}

#[test]
fn local_activity_handles_large_volume_without_collisions() {
    let c = conn();
    for i in 0..1000 {
        store::record_timeline_view(&c, &format!("post-{i}")).unwrap();
        store::record_reaction(
            &c,
            &format!("wire-{i}"),
            if i % 2 == 0 { "like" } else { "comment" },
            if i % 3 == 0 { "received" } else { "given" },
            Some("author"),
            i as i64,
        )
        .unwrap();
        store::upsert_wire_id_map(&c, &format!("local-{i}"), &format!("wire-{i}"), None).unwrap();
    }
    // Every distinct identity is kept: 1000 rows, none lost to dedupe.
    let reactions = store::list_reactions(&c, Some(5000)).unwrap();
    assert_eq!(reactions.len(), 1000);
    assert_eq!(store::list_timeline_views(&c, Some(5000)).unwrap().len(), 1000);
    assert_eq!(store::get_wire_id_map(&c, Some(5000)).unwrap().len(), 1000);

    // Every minted reaction id is unique (tight-loop ids include a counter).
    let mut ids: Vec<_> = reactions.iter().map(|r| r.id.clone()).collect();
    ids.sort();
    ids.dedup();
    assert_eq!(ids.len(), 1000, "reaction ids must never collide");
}
