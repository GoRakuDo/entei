//! Real `iroh` QUIC multi-node E2E tests (`RelayMode::Disabled`, 100% local).
//!
//! Master (kasou role) + three users across multiple devices (A1, A2, B1, C1):
//! 1. avatars stay P2P-shareable even when Master and the author are offline
//! 2. 10 consecutive name/UID/avatar updates converge to the latest profile
//!    everywhere with zero duplicates, zero loss and zero placeholder names
//! 3. Owner MasterControl physically drops one spam post + its history while
//!    leaving the author's profile core (avatar/name/UID) untouched
//! 4. Discord identity backup transfers to a fresh second device and decrypts
//! 5. schema v2 + unknown fields + unknown kinds survive sync losslessly

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use ed25519_dalek::SigningKey;
use nakama::model::{
    author_id_for_signing_key, content_id, sign_file_with_validator, ContractBinder, ContractCase,
    ContractFile, NakamaError, NetworkGovernance, RecordPolicy,
};
use nakama::node::NodeRole;
use nakama::NakamaStorage;
use serde_json::json;
use tauri_plugin_entei_nakama::schema::{
    identity_backup_id, profile_binder_id, profile_comment_history_id, profile_core_id,
    profile_like_history_id, profile_post_history_id, timeline_binder_id, timeline_case_id,
    timeline_post_id, utc_date_string, EnteiValidator, ENTEI_AUTHOR_DOMAIN, IDENTITY_BACKUPS_CASE,
    KIND_IDENTITY_BACKUP, KIND_PROFILE_CORE, KIND_TIMELINE_POST, PROFILES_CASE,
    TIMELINE_BINDER_MAX_BYTES,
};
use tauri_plugin_entei_nakama::service::{
    compute_share_budget_bytes, EnteiNakamaService, EnteiServiceConfig,
};
use tempfile::TempDir;

fn key(seed: u8) -> SigningKey {
    ed25519_dalek::SigningKey::from_bytes(&[seed; 32])
}

fn author_for(key: &SigningKey) -> String {
    author_id_for_signing_key(key, ENTEI_AUTHOR_DOMAIN)
}

fn gov(owner_author: &str) -> NetworkGovernance {
    NetworkGovernance::new(owner_author, ENTEI_AUTHOR_DOMAIN)
}

struct TestDevice {
    service: Arc<EnteiNakamaService>,
    _dir: TempDir,
}

async fn spawn_device(
    network_id: &str,
    role: NodeRole,
    key: &SigningKey,
    owner_author: &str,
) -> TestDevice {
    let dir = TempDir::new().unwrap();
    let config = EnteiServiceConfig::new(
        dir.path(),
        network_id,
        role,
        SigningKey::from_bytes(&key.to_bytes()),
        owner_author,
    )
    .with_relay_mode(iroh::RelayMode::Disabled);
    let service = EnteiNakamaService::spawn(config).await.unwrap();
    TestDevice {
        service,
        _dir: dir,
    }
}

/// Build a minimal valid `RIFF....WEBP` + `VP8 ` FourCC blob.
fn make_webp(tag: u8, payload_len: usize) -> Vec<u8> {
    let payload: Vec<u8> = (0..payload_len)
        .map(|i| tag.wrapping_add((i % 251) as u8))
        .collect();
    let mut bytes = Vec::with_capacity(16 + payload.len());
    bytes.extend_from_slice(b"RIFF");
    bytes.extend_from_slice(&((4 + 4 + payload.len()) as u32).to_le_bytes());
    bytes.extend_from_slice(b"WEBP");
    bytes.extend_from_slice(b"VP8 ");
    bytes.extend_from_slice(&payload);
    bytes
}

fn dir_contains_bytes(root: &Path, needle: &[u8]) -> bool {
    fn walk(dir: &Path, needle: &[u8], found: &mut bool) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(&path, needle, found);
            } else if let Ok(bytes) = std::fs::read(&path) {
                if bytes.windows(needle.len()).any(|w| w == needle) {
                    *found = true;
                }
            }
        }
    }
    let mut found = false;
    walk(root, needle, &mut found);
    found
}

fn all_file_ids(service: &EnteiNakamaService) -> Vec<String> {
    let mut ids = Vec::new();
    for case in service.storage().list_cases().unwrap() {
        for file in service
            .storage()
            .list_files_since(&case.case_id, None, i64::MIN, 0)
            .unwrap()
        {
            if file.kind != nakama::model::MASTER_CONTROL_KIND {
                ids.push(file.id);
            }
        }
    }
    ids.sort();
    ids
}

async fn sync_to(from: &TestDevice, to: &TestDevice) {
    from.service
        .node()
        .sync_with_peer(to.service.node().endpoint_addr())
        .await
        .unwrap();
}

fn xor_crypt(data: &[u8], password: &str) -> Vec<u8> {
    let key = blake3::hash(password.as_bytes());
    data.iter()
        .enumerate()
        .map(|(i, b)| b ^ key.as_bytes()[i % 32])
        .collect()
}

async fn shutdown_all(devices: &[&TestDevice]) {
    for device in devices {
        device.service.node().shutdown().await;
    }
}

/* ------------------------------------------------------------------------ */
/* 1. kasou (Master) offline + author offline: avatar still P2P-shareable    */
/* ------------------------------------------------------------------------ */

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn p2p_avatar_blob_survives_master_and_author_offline() {
    let owner_key = key(0x01);
    let owner_author = author_for(&owner_key);
    let net = "entei-p2p-avatar";

    let master = spawn_device(net, NodeRole::Master, &owner_key, &owner_author).await;
    let alice_key = key(0x11);
    let bob_key = key(0x22);
    let carol_key = key(0x33);
    let a1 = spawn_device(net, NodeRole::Peer, &alice_key, &owner_author).await;
    let b1 = spawn_device(net, NodeRole::Peer, &bob_key, &owner_author).await;

    let webp = make_webp(1, 64);
    let profile = a1
        .service
        .publish_profile("Alice", "alice", "hello", Some(&webp))
        .await
        .unwrap();
    let blob_hash = profile.blob_hash.clone().expect("avatar blob hash");
    assert_eq!(blake3::hash(&webp).to_hex().to_string(), blob_hash);

    let post = a1
        .service
        .publish_post("hello p2p world", true)
        .await
        .unwrap();

    // kasou (Master) receives the data first.
    sync_to(&a1, &master).await;
    assert!(master.service.storage().get_file(&post.id).unwrap().is_some());
    assert_eq!(
        master.service.get_blob(&blob_hash).unwrap().unwrap(),
        webp,
        "master must hold the avatar blob"
    );

    // B1 receives directly from A1 (P2P).
    sync_to(&b1, &a1).await;
    assert_eq!(
        b1.service.get_blob(&blob_hash).unwrap().unwrap(),
        webp,
        "B1 must receive the avatar blob over P2P"
    );

    // kasou goes offline AND the original author A1 goes offline.
    master.service.node().shutdown().await;
    a1.service.node().shutdown().await;

    // Brand-new C1 with empty storage dials only B1.
    let c1 = spawn_device(net, NodeRole::Peer, &carol_key, &owner_author).await;
    assert!(all_file_ids(&c1.service).is_empty());

    let start = std::time::Instant::now();
    sync_to(&c1, &b1).await;
    let elapsed = start.elapsed();
    assert!(
        elapsed < Duration::from_secs(5),
        "fresh C1 P2P restore took {elapsed:?}"
    );

    let feed = c1.service.resolve_feed_view(0, 0).unwrap();
    assert_eq!(feed.posts.len(), 1);
    let view = &feed.posts[0];
    assert_eq!(view.id, post.id);
    assert_eq!(view.message, "hello p2p world");
    assert_eq!(view.author.display_name, "Alice");
    assert_eq!(view.author.handle, "@alice");
    assert_eq!(view.author.blob_hash.as_deref(), Some(blob_hash.as_str()));

    let got_blob = c1
        .service
        .get_blob(&blob_hash)
        .unwrap()
        .expect("C1 must have the avatar blob from B1 without Master or A1");
    assert_eq!(got_blob, webp);

    shutdown_all(&[&b1, &c1]).await;
}

/* ------------------------------------------------------------------------ */
/* 2. 10 consecutive profile updates: latest everywhere, no dup/loss/fake    */
/* ------------------------------------------------------------------------ */

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ten_profile_updates_converge_to_latest_everywhere() {
    let owner_key = key(0x02);
    let owner_author = author_for(&owner_key);
    let net = "entei-profile-updates";

    let alice_key = key(0x41);
    let bob_key = key(0x42);
    let carol_key = key(0x43);
    let a1 = spawn_device(net, NodeRole::Peer, &alice_key, &owner_author).await;
    let a2 = spawn_device(net, NodeRole::Peer, &alice_key, &owner_author).await;
    let b1 = spawn_device(net, NodeRole::Peer, &bob_key, &owner_author).await;
    let c1 = spawn_device(net, NodeRole::Peer, &carol_key, &owner_author).await;

    // Share-budget math: 0.25% default and 0.1% floor.
    assert_eq!(compute_share_budget_bytes(1_000_000_000, 0.25), 2_500_000);
    assert_eq!(compute_share_budget_bytes(1_000_000_000, 0.01), 1_000_000);

    // Fake avatar is rejected before signing (no version bump).
    assert!(a1
        .service
        .publish_profile("Alice", "@alice", "", Some(b"\x89PNG\r\n\x1a\nfake"))
        .await
        .is_err());
    assert!(a1.service.get_profile(None).unwrap().is_none());

    let post = a1
        .service
        .publish_post("my only post", true)
        .await
        .unwrap();
    let comment = a1
        .service
        .publish_comment(&post.id, "my only comment", Some("copy"))
        .await
        .unwrap();

    // Initial sync: A1 -> B1 -> A2 and C1.
    sync_to(&a1, &b1).await;
    sync_to(&b1, &a2).await;
    sync_to(&b1, &c1).await;

    let mut last_webp = Vec::new();
    let mut last_hash = String::new();
    for i in 1..=10u8 {
        let webp = make_webp(i, 32 + i as usize);
        let name = format!("Alice v{i}");
        let handle = format!("alice_{i}");
        let profile = a1
            .service
            .publish_profile(&name, &handle, &format!("bio {i}"), Some(&webp))
            .await
            .unwrap();
        assert_eq!(profile.version, i as u64);
        last_hash = profile.blob_hash.clone().unwrap();
        last_webp = webp;

        sync_to(&a1, &b1).await;
        sync_to(&b1, &a2).await;
        sync_to(&b1, &c1).await;
    }

    let expected_files = {
        let mut ids = vec![
            profile_post_history_id(&author_for(&alice_key), &post.id),
            nakama::model::content_id(
                tauri_plugin_entei_nakama::schema::KIND_PROFILE_COMMENT_HISTORY,
                &[
                    author_for(&alice_key).as_bytes(),
                    comment.id.as_bytes(),
                ],
            ),
            post.id.clone(),
            comment.id.clone(),
            tauri_plugin_entei_nakama::schema::profile_core_id(&author_for(&alice_key)),
        ];
        ids.sort();
        ids
    };
    assert_eq!(expected_files.len(), 5);

    for (label, device) in [("a1", &a1), ("a2", &a2), ("b1", &b1), ("c1", &c1)] {
        let feed = device.service.resolve_feed_view(0, 0).unwrap();
        assert_eq!(feed.posts.len(), 1, "{label}: post count");
        let post_view = &feed.posts[0];
        assert_eq!(post_view.message, "my only post");
        assert_eq!(post_view.author.display_name, "Alice v10", "{label}");
        assert_eq!(post_view.author.handle, "@alice_10", "{label}");
        assert_eq!(
            post_view.author.blob_hash.as_deref(),
            Some(last_hash.as_str()),
            "{label}"
        );
        assert_eq!(post_view.comments.len(), 1, "{label}: comment count");
        let comment_view = &post_view.comments[0];
        assert_eq!(comment_view.message, "my only comment");
        assert_eq!(comment_view.author.display_name, "Alice v10", "{label}");
        assert_eq!(comment_view.author.handle, "@alice_10", "{label}");
        assert_eq!(
            comment_view.author.blob_hash.as_deref(),
            Some(last_hash.as_str()),
            "{label}"
        );

        let profile = device
            .service
            .get_profile(Some(&author_for(&alice_key)))
            .unwrap()
            .unwrap();
        assert_eq!(profile.version, 10, "{label}: latest profile version");
        assert_eq!(profile.display_name, "Alice v10");
        assert_eq!(profile.handle, "@alice_10");
        assert_eq!(profile.blob_hash.as_deref(), Some(last_hash.as_str()));
        // Never a placeholder name/handle anywhere.
        assert!(!profile.display_name.to_ascii_lowercase().starts_with("kitsune-"));
        assert!(!profile.handle.to_ascii_lowercase().starts_with("@kitsune_"));

        assert_eq!(
            device.service.get_blob(&last_hash).unwrap().unwrap(),
            last_webp,
            "{label}: latest avatar blob bytes"
        );
        let ids = all_file_ids(&device.service);
        assert_eq!(ids, expected_files, "{label}: zero duplicates, zero loss");
        assert_eq!(ids.len(), 5, "{label}: exactly 5 file rows");
    }

    shutdown_all(&[&a1, &a2, &b1, &c1]).await;
}

/* ------------------------------------------------------------------------ */
/* 3. Master physical drop: one spam post + history gone, Profile intact     */
/* ------------------------------------------------------------------------ */

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn master_drop_erases_spam_post_and_history_but_profile_survives() {
    let owner_key = key(0x03);
    let owner_author = author_for(&owner_key);
    let net = "entei-master-drop";

    let master = spawn_device(net, NodeRole::Master, &owner_key, &owner_author).await;
    let alice_key = key(0x51);
    let carol_key = key(0x52);
    let a1 = spawn_device(net, NodeRole::Peer, &alice_key, &owner_author).await;
    let c1 = spawn_device(net, NodeRole::Peer, &carol_key, &owner_author).await;

    let carol_author = author_for(&carol_key);
    let marker = "ENTEI-SPAM-MARKER-7f3c9a";
    let spam_ts = 1_798_513_000_000i64; // fixed so republish hits the same ID
    let carol_webp = make_webp(9, 48);
    let carol_profile = c1
        .service
        .publish_profile("Carol", "carol_01", "carol bio", Some(&carol_webp))
        .await
        .unwrap();
    let carol_hash = carol_profile.blob_hash.clone().unwrap();
    let spam = c1
        .service
        .publish_post_at(marker, true, spam_ts)
        .await
        .unwrap();
    let carol_legit = c1
        .service
        .publish_post("carol legit post", true)
        .await
        .unwrap();
    let alice_author = author_for(&alice_key);
    let alice_webp = make_webp(7, 40);
    let alice_profile = a1
        .service
        .publish_profile("Alice", "alice_01", "alice bio", Some(&alice_webp))
        .await
        .unwrap();
    let alice_hash = alice_profile.blob_hash.clone().unwrap();
    let alice_legit = a1
        .service
        .publish_post("alice legit post", true)
        .await
        .unwrap();
    let spam_history_id = profile_post_history_id(&carol_author, &spam.id);

    // Propagate to everyone: C1 -> Master, A1 -> Master, C1 -> A1.
    sync_to(&c1, &master).await;
    sync_to(&a1, &master).await;
    sync_to(&c1, &a1).await;

    // Another user (Alice) comments on Carol's spam post and likes both the
    // post and her own comment. All of these must cascade-drop with the post.
    let alice_comment = a1
        .service
        .publish_comment(&spam.id, "comment on spam", Some("copy"))
        .await
        .unwrap();
    let alice_like_post = a1.service.toggle_like(&spam.id).await.unwrap();
    let alice_like_comment = a1.service.toggle_like(&alice_comment.id).await.unwrap();
    let alice_comment_history = profile_comment_history_id(&alice_author, &alice_comment.id);
    let alice_like_post_history = profile_like_history_id(&alice_author, &spam.id);
    let alice_like_comment_history =
        profile_like_history_id(&alice_author, &alice_comment.id);

    // Propagate Alice's comment/likes to Master and Carol.
    sync_to(&a1, &master).await;
    sync_to(&a1, &c1).await;

    let cascade_ids = [
        spam.id.clone(),
        spam_history_id.clone(),
        alice_comment.id.clone(),
        alice_comment_history.clone(),
        alice_like_post.id.clone(),
        alice_like_post_history.clone(),
        alice_like_comment.id.clone(),
        alice_like_comment_history.clone(),
    ];

    for (label, device) in [("master", &master), ("a1", &a1), ("c1", &c1)] {
        for id in &cascade_ids {
            assert!(
                device.service.storage().get_file(id).unwrap().is_some(),
                "{label}: {id} present before drop"
            );
        }
        assert!(
            dir_contains_bytes(device.service.storage_root(), marker.as_bytes()),
            "{label}: marker present on disk before drop"
        );
    }

    // Non-owner cannot issue a drop.
    assert!(a1.service.master_drop_file(&spam.id).await.is_err());
    assert!(master.service.storage().get_file(&spam.id).unwrap().is_some());

    // Owner drops the spam post: post + post_history + all orphaned comments
    // (+ comment_history) + likes (+ like_history) vanish together.
    let report = master.service.master_drop_file(&spam.id).await.unwrap();
    assert!(report.applied);
    assert_eq!(
        report.removed_files, 8,
        "post+history+comment+comment_history+2 likes+2 like_histories must vanish"
    );
    assert_eq!(report.removed_blobs, 0);

    // Propagate MasterControl to A1 and C1 via normal sync.
    sync_to(&a1, &master).await;
    sync_to(&c1, &master).await;

    for (label, device) in [("master", &master), ("a1", &a1), ("c1", &c1)] {
        for id in &cascade_ids {
            assert!(
                device.service.storage().get_file(id).unwrap().is_none(),
                "{label}: {id} must be physically gone after cascade drop"
            );
        }
        assert!(
            !dir_contains_bytes(device.service.storage_root(), marker.as_bytes()),
            "{label}: spam body marker still on disk"
        );

        // Profile core (avatar + name + UID) is untouched.
        let profile = device
            .service
            .get_profile(Some(&carol_author))
            .unwrap()
            .expect("carol profile core must survive");
        assert_eq!(profile.display_name, "Carol", "{label}");
        assert_eq!(profile.handle, "@carol_01", "{label}");
        assert_eq!(profile.blob_hash.as_deref(), Some(carol_hash.as_str()));
        assert_eq!(
            device.service.get_blob(&carol_hash).unwrap().unwrap(),
            carol_webp,
            "{label}: avatar blob must survive"
        );
        // The commenter/liker's profile core also survives intact.
        let alice_view = device
            .service
            .get_profile(Some(&alice_author))
            .unwrap()
            .expect("alice profile core must survive");
        assert_eq!(alice_view.display_name, "Alice", "{label}");
        assert_eq!(alice_view.handle, "@alice_01", "{label}");
        assert_eq!(alice_view.blob_hash.as_deref(), Some(alice_hash.as_str()));
        assert_eq!(
            device.service.get_blob(&alice_hash).unwrap().unwrap(),
            alice_webp,
            "{label}: commenter avatar blob must survive"
        );

        // Legit posts are intact.
        assert!(device
            .service
            .storage()
            .get_file(&carol_legit.id)
            .unwrap()
            .is_some());
        assert!(device
            .service
            .storage()
            .get_file(&alice_legit.id)
            .unwrap()
            .is_some());
        let feed = device.service.resolve_feed_view(0, 0).unwrap();
        assert_eq!(feed.posts.len(), 2, "{label}: only the two legit posts remain");
        assert!(feed.posts.iter().all(|p| p.message != marker));
    }

    // No resurrection: republishing the same spam content/ID is rejected.
    assert!(c1
        .service
        .publish_post_at(marker, true, spam_ts)
        .await
        .is_err());
    let original_spam = spam.clone();
    assert!(matches!(
        c1.service.storage().put_file(&original_spam),
        Err(NakamaError::Dropped(_))
    ));
    assert!(c1.service.storage().get_file(&spam.id).unwrap().is_none());

    // Binder drop: drop Alice's binder (contains her legit post + history).
    let alice_binder = a1
        .service
        .storage()
        .get_file(&alice_legit.id)
        .unwrap()
        .unwrap()
        .binder_id
        .unwrap();
    let report = master.service.master_drop_binder(&alice_binder).await.unwrap();
    assert!(report.removed_files >= 2);
    assert!(master
        .service
        .storage()
        .get_file(&alice_legit.id)
        .unwrap()
        .is_none());
    // Carol's profile survives even after Alice's binder drop.
    assert!(master
        .service
        .get_profile(Some(&carol_author))
        .unwrap()
        .is_some());

    // Author drop: removes all of Carol's remaining files including profile.
    let report = master.service.master_drop_author(&carol_author).await.unwrap();
    assert!(report.applied);
    assert!(master
        .service
        .storage()
        .get_file(&carol_profile.id)
        .unwrap()
        .is_none());
    assert!(master
        .service
        .get_profile(Some(&carol_author))
        .unwrap()
        .is_none());

    shutdown_all(&[&master, &a1, &c1]).await;
}

/* ------------------------------------------------------------------------ */
/* 4. Discord encrypted identity backup transfer + decrypt match             */
/* ------------------------------------------------------------------------ */

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn discord_identity_backup_transfers_and_decrypts_on_fresh_device() {
    let owner_key = key(0x04);
    let owner_author = author_for(&owner_key);
    let net = "entei-backup";

    let alice_key = key(0x61);
    let a1 = spawn_device(net, NodeRole::Peer, &alice_key, &owner_author).await;
    // Fresh second device of the same user (same identity key).
    let a2 = spawn_device(net, NodeRole::Peer, &alice_key, &owner_author).await;

    let discord_id = "discord-12345";
    let password = "correct horse battery staple";
    let plaintext = b"alice-encrypted-identity-seed-material-32bytes!";
    let ciphertext = xor_crypt(plaintext, password);
    let encrypted_b64 = base64::engine::general_purpose::STANDARD.encode(&ciphertext);

    let file = a1
        .service
        .backup_export_publish(discord_id, &encrypted_b64)
        .await
        .unwrap();
    assert_eq!(file.kind, KIND_IDENTITY_BACKUP);
    assert_eq!(file.case_id, IDENTITY_BACKUPS_CASE);
    assert_eq!(file.binder_id, None);
    assert_eq!(file.id, identity_backup_id(discord_id));
    assert_eq!(file.version, 1);

    // A2 has nothing until it syncs with A1.
    assert!(a2.service.backup_fetch(discord_id).unwrap().is_none());
    sync_to(&a2, &a1).await;

    let fetched = a2
        .service
        .backup_fetch(discord_id)
        .unwrap()
        .expect("backup must be fetched by Discord ID");
    assert_eq!(fetched.discord_id, discord_id);
    assert_eq!(fetched.encrypted_blob_b64, encrypted_b64);
    assert_eq!(fetched.version, 1);
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(&fetched.encrypted_blob_b64)
        .unwrap();
    let decrypted = xor_crypt(&decoded, password);
    assert_eq!(decrypted, plaintext, "decrypted backup must match plaintext");

    // Update the backup: LWW advances and A2 sees the newer version.
    let plaintext_v2 = b"alice-rotated-identity-seed-material-32bytes!!";
    let ciphertext_v2 = xor_crypt(plaintext_v2, password);
    let encrypted_b64_v2 = base64::engine::general_purpose::STANDARD.encode(&ciphertext_v2);
    let file_v2 = a1
        .service
        .backup_export_publish(discord_id, &encrypted_b64_v2)
        .await
        .unwrap();
    assert_eq!(file_v2.version, 2);
    sync_to(&a2, &a1).await;
    let fetched_v2 = a2.service.backup_fetch(discord_id).unwrap().unwrap();
    assert_eq!(fetched_v2.version, 2);
    let decoded_v2 = base64::engine::general_purpose::STANDARD
        .decode(&fetched_v2.encrypted_blob_b64)
        .unwrap();
    assert_eq!(xor_crypt(&decoded_v2, password), plaintext_v2);

    // Unknown Discord ID returns None.
    assert!(a2.service.backup_fetch("discord-unknown").unwrap().is_none());

    shutdown_all(&[&a1, &a2]).await;
}

/* ------------------------------------------------------------------------ */
/* 5. schema v2 + extra fields + unknown kind: lossless upgrade/rollback     */
/* ------------------------------------------------------------------------ */

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn schema_v2_extra_fields_and_unknown_kind_sync_losslessly() {
    let owner_key = key(0x05);
    let owner_author = author_for(&owner_key);
    let net = "entei-version";

    let alice_key = key(0x71);
    let bob_key = key(0x72);
    let alice_author = author_for(&alice_key);
    let a1 = spawn_device(net, NodeRole::Peer, &alice_key, &owner_author).await;
    let b1 = spawn_device(net, NodeRole::Peer, &bob_key, &owner_author).await;
    let g = gov(&owner_author);

    let ts = 1_798_513_559_123i64; // 2026-12-29T03:05:59.123Z
    let date = utc_date_string(ts);
    let case_id = timeline_case_id(&date);
    let binder_id = timeline_binder_id(&date, ts, 0);
    let message = "v2 post with extra fields";

    let post = ContractFile {
        schema_version: 2,
        id: timeline_post_id(&alice_author, ts, message),
        case_id: case_id.clone(),
        binder_id: Some(binder_id),
        kind: KIND_TIMELINE_POST.to_string(),
        policy: RecordPolicy::Immutable,
        author_id: alice_author.clone(),
        parent_id: None,
        created_at_ms: ts,
        version: 1,
        body: json!({
            "message": message,
            "comments_enabled": true,
            "extra": {"poll": ["a", "b"], "nested": {"x": 1}},
            "future_field": 42
        }),
        blob_hash: None,
        pubkey: String::new(),
        sig: String::new(),
    };
    let signed_post = sign_file_with_validator(post, &alice_key, &g, &EnteiValidator).unwrap();

    let future = ContractFile {
        schema_version: 2,
        id: content_id("entei.future.poll", &[alice_author.as_bytes(), b"poll-1"]),
        case_id: case_id.clone(),
        binder_id: None,
        kind: "entei.future.poll".to_string(),
        policy: RecordPolicy::Immutable,
        author_id: alice_author.clone(),
        parent_id: None,
        created_at_ms: ts + 5,
        version: 1,
        body: json!({
            "question": "which?",
            "choices": [1, 2, 3],
            "unknown": {"deep": true}
        }),
        blob_hash: None,
        pubkey: String::new(),
        sig: String::new(),
    };
    let signed_future = sign_file_with_validator(future, &alice_key, &g, &EnteiValidator).unwrap();

    a1.service
        .node()
        .publish_file(&signed_post, None)
        .await
        .unwrap();
    a1.service
        .node()
        .publish_file(&signed_future, None)
        .await
        .unwrap();

    // Sync twice in both directions: zero duplicates, zero loss.
    sync_to(&a1, &b1).await;
    sync_to(&b1, &a1).await;
    sync_to(&a1, &b1).await;

    for (label, device) in [("a1", &a1), ("b1", &b1)] {
        let got_post = device
            .service
            .storage()
            .get_file(&signed_post.id)
            .unwrap()
            .expect("v2 post present");
        assert_eq!(got_post.schema_version, 2, "{label}");
        assert_eq!(got_post.kind, KIND_TIMELINE_POST);
        assert_eq!(got_post.body, signed_post.body, "{label}: extra fields lossless");
        assert_eq!(
            got_post.body["extra"],
            json!({"poll": ["a", "b"], "nested": {"x": 1}})
        );
        assert_eq!(got_post.body["future_field"], json!(42));

        let got_future = device
            .service
            .storage()
            .get_file(&signed_future.id)
            .unwrap()
            .expect("unknown future kind present");
        assert_eq!(got_future.kind, "entei.future.poll");
        assert_eq!(got_future.schema_version, 2);
        assert_eq!(got_future.body, signed_future.body);

        let mut ids = all_file_ids(&device.service);
        ids.sort();
        let mut expected = vec![signed_post.id.clone(), signed_future.id.clone()];
        expected.sort();
        assert_eq!(ids, expected, "{label}: zero duplicates, zero loss");

        let feed = device.service.resolve_feed_view(0, 0).unwrap();
        assert_eq!(feed.posts.len(), 1);
        assert_eq!(feed.posts[0].message, message);
        assert_eq!(feed.posts[0].author_id, alice_author);
    }

    shutdown_all(&[&a1, &b1]).await;
}

/* ------------------------------------------------------------------------ */
/* 6. Malicious non-WebP avatar blob from a peer is rejected on read        */
/* ------------------------------------------------------------------------ */

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn malicious_non_webp_avatar_blob_is_rejected_on_receive() {
    let owner_key = key(0x06);
    let owner_author = author_for(&owner_key);
    let net = "entei-bad-webp";

    let alice_key = key(0x91);
    let bob_key = key(0x92);
    let alice_author = author_for(&alice_key);
    let a1 = spawn_device(net, NodeRole::Peer, &alice_key, &owner_author).await;
    let b1 = spawn_device(net, NodeRole::Peer, &bob_key, &owner_author).await;
    let g = gov(&owner_author);

    // (a) 64 KiB of PNG-ish junk with a valid BLAKE3 blob hash.
    let mut junk = vec![0u8; 64 * 1024];
    junk[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
    let junk_hash = blake3::hash(&junk).to_hex().to_string();

    // (b) RIFF....WEBP header but an invalid chunk FourCC (not VP8 /VP8L/VP8X).
    let mut bad_fourcc = Vec::new();
    bad_fourcc.extend_from_slice(b"RIFF");
    bad_fourcc.extend_from_slice(&(4u32 + 4 + 8).to_le_bytes());
    bad_fourcc.extend_from_slice(b"WEBP");
    bad_fourcc.extend_from_slice(b"ABCD");
    bad_fourcc.extend_from_slice(b"12345678");
    let bad_fourcc_hash = blake3::hash(&bad_fourcc).to_hex().to_string();

    let craft = |version: u64, blob_hash: &str| {
        let mut file = ContractFile {
            schema_version: 1,
            id: profile_core_id(&alice_author),
            case_id: PROFILES_CASE.to_string(),
            binder_id: Some(profile_binder_id(&alice_author)),
            kind: KIND_PROFILE_CORE.to_string(),
            policy: RecordPolicy::MutableLww,
            author_id: alice_author.clone(),
            parent_id: None,
            created_at_ms: 1000 + version as i64,
            version,
            body: json!({"display_name": "Alice", "handle": "@alice", "bio": ""}),
            blob_hash: Some(blob_hash.to_string()),
            pubkey: String::new(),
            sig: String::new(),
        };
        file = sign_file_with_validator(file, &alice_key, &g, &EnteiValidator).unwrap();
        file
    };

    // The signing/validation layer cannot see blob bytes, so a malicious peer
    // can push a hash-consistent non-WebP blob; publish_file only checks the
    // BLAKE3 hash.
    let junk_profile = craft(1, &junk_hash);
    a1.service
        .node()
        .publish_file(&junk_profile, Some(&junk))
        .await
        .unwrap();
    sync_to(&a1, &b1).await;

    // The raw bytes did arrive on B1...
    assert_eq!(b1.service.get_blob(&junk_hash).unwrap().unwrap(), junk);
    // ...but the avatar read path re-validates WebP and fails closed.
    assert!(b1.service.get_avatar_blob(&junk_hash).is_err());
    assert!(matches!(
        b1.service.get_avatar_blob(&junk_hash),
        Err(NakamaError::ValidatorRejected(_))
    ));

    // Bad FourCC is rejected too.
    let bad_profile = craft(2, &bad_fourcc_hash);
    a1.service
        .node()
        .publish_file(&bad_profile, Some(&bad_fourcc))
        .await
        .unwrap();
    sync_to(&a1, &b1).await;
    assert_eq!(
        b1.service.get_blob(&bad_fourcc_hash).unwrap().unwrap(),
        bad_fourcc
    );
    assert!(matches!(
        b1.service.get_avatar_blob(&bad_fourcc_hash),
        Err(NakamaError::ValidatorRejected(_))
    ));

    // A real WebP still passes the read-path validation.
    let webp = make_webp(3, 32);
    let webp_hash = blake3::hash(&webp).to_hex().to_string();
    let good_profile = craft(3, &webp_hash);
    a1.service
        .node()
        .publish_file(&good_profile, Some(&webp))
        .await
        .unwrap();
    sync_to(&a1, &b1).await;
    assert_eq!(b1.service.get_avatar_blob(&webp_hash).unwrap().unwrap(), webp);

    shutdown_all(&[&a1, &b1]).await;
}

/* ------------------------------------------------------------------------ */
/* 7. 10 MiB binder auto-split + cross-device set-union merge                */
/* ------------------------------------------------------------------------ */

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn timeline_binder_auto_splits_at_10mib_and_merges_across_devices() {
    let owner_key = key(0x07);
    let owner_author = author_for(&owner_key);
    let net = "entei-binder-split";

    let alice_key = key(0xa1);
    let bob_key = key(0xa2);
    let a1 = spawn_device(net, NodeRole::Peer, &alice_key, &owner_author).await;
    let b1 = spawn_device(net, NodeRole::Peer, &bob_key, &owner_author).await;

    let ts = 1_798_513_559_123i64; // 2026-12-29T03:05:59.123Z
    let date = utc_date_string(ts);
    let case_id = timeline_case_id(&date);
    let full_binder_id = timeline_binder_id(&date, ts, 0);
    let split_binder_id = timeline_binder_id(&date, ts, 1);
    assert!(split_binder_id.ends_with("-1"));

    // Pre-fill the seq-0 binder to (almost) 10 MiB on both devices.
    for device in [&a1, &b1] {
        device
            .service
            .storage()
            .put_case(&ContractCase::new(case_id.clone(), 1, ts, json!({})))
            .unwrap();
        device
            .service
            .storage()
            .put_binder(&ContractBinder::new(
                full_binder_id.clone(),
                case_id.clone(),
                1,
                ts,
                TIMELINE_BINDER_MAX_BYTES,
                TIMELINE_BINDER_MAX_BYTES - 8,
                json!({}),
            ))
            .unwrap();
    }

    // Both devices independently split into the same `-1` branch binder.
    let post_a = a1
        .service
        .publish_post_at("post from a1 after full binder", true, ts)
        .await
        .unwrap();
    let post_b = b1
        .service
        .publish_post_at("post from b1 after full binder", true, ts)
        .await
        .unwrap();
    assert_eq!(post_a.binder_id.as_deref(), Some(split_binder_id.as_str()));
    assert_eq!(post_b.binder_id.as_deref(), Some(split_binder_id.as_str()));

    // Sync both ways: set-union of cases/binders + all files, zero loss.
    sync_to(&a1, &b1).await;
    sync_to(&b1, &a1).await;

    let mut expected_files = vec![
        post_a.id.clone(),
        post_b.id.clone(),
        profile_post_history_id(&author_for(&alice_key), &post_a.id),
        profile_post_history_id(&author_for(&bob_key), &post_b.id),
    ];
    expected_files.sort();

    for (label, device) in [("a1", &a1), ("b1", &b1)] {
        let binders = device.service.storage().list_binders(&case_id).unwrap();
        let binder_ids: Vec<&str> = binders.iter().map(|b| b.binder_id.as_str()).collect();
        assert!(binder_ids.contains(&full_binder_id.as_str()), "{label}");
        assert!(binder_ids.contains(&split_binder_id.as_str()), "{label}");
        assert!(device
            .service
            .storage()
            .get_file(&post_a.id)
            .unwrap()
            .is_some());
        assert!(device
            .service
            .storage()
            .get_file(&post_b.id)
            .unwrap()
            .is_some());
        let feed = device.service.resolve_feed_view(0, 0).unwrap();
        assert_eq!(feed.posts.len(), 2, "{label}: both posts after merge");
        assert_eq!(
            all_file_ids(&device.service),
            expected_files,
            "{label}: zero loss / zero duplicates"
        );
    }

    // A third post after merge still fits in the `-1` binder (not `-2`).
    let post_c = a1
        .service
        .publish_post_at("third post in split binder", true, ts)
        .await
        .unwrap();
    assert_eq!(post_c.binder_id.as_deref(), Some(split_binder_id.as_str()));

    shutdown_all(&[&a1, &b1]).await;
}
