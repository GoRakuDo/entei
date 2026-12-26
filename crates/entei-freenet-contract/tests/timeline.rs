//! Unit tests for the v3 timeline contract: post/reply merge algebra, like-set
//! LWW convergence, identity checks and caps.
//!
//! These call `ContractInterface` directly against in-memory states; they do not
//! need a WASM runtime.

use entei_freenet_contract::{
    author_id_for_keys, base58_encode, canonical_like_set_id, canonical_post_id,
    canonicalize_liked_post_ids, hex_encode, like_set_digest, like_set_signing_payload,
    normalize_posts, post_digest, post_signing_payload, EnteiPost, EnteiTimelineContract, LikeSet,
    TimelineState, AUTHOR_DOMAIN, LIKE_SET_DOMAIN, MAX_AUTHOR_BYTES, MAX_HANDLE_BYTES,
    MAX_LIKES_PER_SET, MAX_LIKE_SETS, MAX_MESSAGE_BYTES, MAX_POSTS, MAX_PUBKEY_HEX_BYTES,
    MAX_SIG_HEX_BYTES, MAX_STATE_BYTES, POST_DOMAIN, REQUIRED_ALGS,
};
use freenet_crypto::{key_set_id, SignatureSet, SigningKeySet, VerifyingKeySet};
use freenet_stdlib::prelude::{
    ContractInterface, Parameters, State, StateDelta, StateSummary, UpdateData, ValidateResult,
};

/// Fixed master seeds: signing must be deterministic across test runs so the
/// ids/orderings are stable, and two different seeds give us "someone else".
const SEED_A: [u8; 32] = [0x11; 32];
const SEED_B: [u8; 32] = [0x22; 32];

fn keyset(seed: [u8; 32]) -> SigningKeySet {
    SigningKeySet::from_seed(&seed, REQUIRED_ALGS).expect("fixed seed must derive a key set")
}

fn author_of(keys: &SigningKeySet) -> String {
    author_id_for_keys(&keys.verifying_keys()).expect("author id must derive")
}

/// An `EnteiPost` with a canonical id and pubkey but an empty `sig`, ready to
/// be signed. Mutating fields after this produces a genuine "tampered" post.
fn unsigned_with_parent(
    keys: &SigningKeySet,
    created_at: u64,
    handle: &str,
    message: &str,
    parent: Option<&str>,
) -> EnteiPost {
    let author = author_of(keys);
    let parent_text = parent.unwrap_or("");
    let id = canonical_post_id(&author, created_at, parent_text, message);
    EnteiPost {
        id,
        author,
        handle: handle.to_string(),
        message: message.to_string(),
        created_at,
        parent: parent.map(str::to_string),
        comments_enabled: false,
        pubkey: hex_encode(&keys.verifying_keys().to_bytes()),
        sig: String::new(),
    }
}

fn unsigned(keys: &SigningKeySet, created_at: u64, handle: &str, message: &str) -> EnteiPost {
    unsigned_with_parent(keys, created_at, handle, message, None)
}

fn sign(keys: &SigningKeySet, mut post: EnteiPost) -> EnteiPost {
    let parent = post.parent.clone().unwrap_or_default();
    let payload = post_signing_payload(
        &post.id,
        post.created_at,
        &post.author,
        &post.handle,
        &parent,
        &post.message,
    );
    let sig = keys.sign(POST_DOMAIN, &payload).expect("signing must succeed");
    post.sig = hex_encode(&sig.to_bytes());
    post
}

fn signed_with(
    keys: &SigningKeySet,
    created_at: u64,
    handle: &str,
    message: &str,
) -> EnteiPost {
    let base = unsigned(keys, created_at, handle, message);
    sign(keys, base)
}

fn signed_reply(
    keys: &SigningKeySet,
    created_at: u64,
    handle: &str,
    message: &str,
    parent: &str,
) -> EnteiPost {
    let base = unsigned_with_parent(keys, created_at, handle, message, Some(parent));
    sign(keys, base)
}

/// A correctly signed top-level post from the stable seed.
fn post(n: u64) -> EnteiPost {
    let keys = keyset(SEED_A);
    signed_with(&keys, 1_700_000_000_000 + n, "@yosia", &format!("post {n}"))
}

/// A correctly signed like set from `keys` (liked ids canonicalized).
fn like_set(
    keys: &SigningKeySet,
    liked: &[&str],
    updated_at: u64,
    version: u64,
) -> LikeSet {
    let author = author_of(keys);
    let liked_ids: Vec<String> = canonicalize_liked_post_ids(liked.iter().map(|id| id.to_string()));
    let payload = like_set_signing_payload(&author, updated_at, version, &liked_ids);
    let sig = keys
        .sign(LIKE_SET_DOMAIN, &payload)
        .expect("signing must succeed");
    LikeSet {
        author,
        liked_post_ids: liked_ids,
        updated_at,
        version,
        pubkey: hex_encode(&keys.verifying_keys().to_bytes()),
        sig: hex_encode(&sig.to_bytes()),
    }
}

fn posts_state(posts: &[EnteiPost]) -> TimelineState {
    TimelineState {
        posts: posts.to_vec(),
        likes: Vec::new(),
    }
}

fn likes_state(likes: &[LikeSet]) -> TimelineState {
    TimelineState {
        posts: Vec::new(),
        likes: likes.to_vec(),
    }
}

fn delta_of(state: &TimelineState) -> UpdateData<'static> {
    UpdateData::Delta(StateDelta::from(serde_json::to_vec(state).unwrap()))
}

fn try_apply(state: &TimelineState, deltas: &[&TimelineState]) -> Result<TimelineState, String> {
    let mut data: Vec<UpdateData<'static>> = Vec::new();
    for delta in deltas {
        data.push(delta_of(delta));
    }
    let out = EnteiTimelineContract::update_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(state).unwrap()),
        data,
    )
    .map_err(|e| format!("{e:?}"))?;
    Ok(serde_json::from_slice(out.unwrap_valid().as_ref()).unwrap())
}

fn apply(state: &TimelineState, deltas: &[&TimelineState]) -> TimelineState {
    try_apply(state, deltas).expect("update_state should succeed")
}

fn apply_posts(state: &[EnteiPost], deltas: &[&[EnteiPost]]) -> Vec<EnteiPost> {
    try_apply_posts(state, deltas).expect("update_state should succeed")
}

fn try_apply_posts(
    state: &[EnteiPost],
    deltas: &[&[EnteiPost]],
) -> Result<Vec<EnteiPost>, String> {
    let wrapped: Vec<TimelineState> = deltas.iter().map(|d| posts_state(d)).collect();
    let refs: Vec<&TimelineState> = wrapped.iter().collect();
    try_apply(&posts_state(state), &refs).map(|s| s.posts)
}

fn apply_likes(state: &[LikeSet], deltas: &[&[LikeSet]]) -> Vec<LikeSet> {
    try_apply_likes(state, deltas).expect("update_state should succeed")
}

fn try_apply_likes(
    state: &[LikeSet],
    deltas: &[&[LikeSet]],
) -> Result<Vec<LikeSet>, String> {
    let wrapped: Vec<TimelineState> = deltas.iter().map(|d| likes_state(d)).collect();
    let refs: Vec<&TimelineState> = wrapped.iter().collect();
    try_apply(&likes_state(state), &refs).map(|s| s.likes)
}

/// Try to apply one post delta; `true` means it was rejected.
fn apply_rejects(bad: &EnteiPost) -> bool {
    EnteiTimelineContract::update_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&TimelineState::default()).unwrap()),
        vec![delta_of(&posts_state(std::slice::from_ref(bad)))],
    )
    .is_err()
}

/// Try to apply one like-set delta; `true` means it was rejected.
fn apply_rejects_like_set(bad: &LikeSet) -> bool {
    EnteiTimelineContract::update_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&TimelineState::default()).unwrap()),
        vec![delta_of(&likes_state(std::slice::from_ref(bad)))],
    )
    .is_err()
}

fn validate_state_of(state: &TimelineState) -> ValidateResult {
    EnteiTimelineContract::validate_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(state).unwrap()),
        Default::default(),
    )
    .unwrap()
}

fn ids(posts: &[EnteiPost]) -> Vec<&str> {
    posts.iter().map(|p| p.id.as_str()).collect()
}

fn hex_to_bytes(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
        .collect()
}

fn canonical_hex_id(n: u64) -> String {
    format!("{n:064x}")
}

// ---------------------------------------------------------------------------
// Canonicalization helpers
// ---------------------------------------------------------------------------

#[test]
fn base58_matches_the_bitcoin_test_vectors() {
    assert_eq!(base58_encode(b""), "");
    assert_eq!(base58_encode(&[0x00]), "1");
    assert_eq!(base58_encode(&[0x00, 0x00, 0x01]), "112");
    assert_eq!(base58_encode(b"hello world"), "StV1DL6CwTryKyV");
    assert_eq!(base58_encode(&[0xff; 4]), "7YXq9G");
}

#[test]
fn canonical_post_id_commits_to_author_time_parent_and_message() {
    let base = canonical_post_id("author", 1_700_000_000_000, "", "hello");
    // 32-byte blake3 → 64 lowercase hex chars.
    assert_eq!(base.len(), 64);
    assert_ne!(base, canonical_post_id("author2", 1_700_000_000_000, "", "hello"));
    assert_ne!(base, canonical_post_id("author", 1_700_000_000_001, "", "hello"));
    assert_ne!(base, canonical_post_id("author", 1_700_000_000_000, "", "hello!"));
    // A reply's parent is part of its id: the same body under two parents is
    // two different posts.
    let parent_a = canonical_hex_id(1);
    let parent_b = canonical_hex_id(2);
    assert_ne!(
        canonical_post_id("author", 1_700_000_000_000, &parent_a, "hello"),
        canonical_post_id("author", 1_700_000_000_000, &parent_b, "hello")
    );
    assert_ne!(
        canonical_post_id("author", 1_700_000_000_000, &parent_a, "hello"),
        canonical_post_id("author", 1_700_000_000_000, "", "hello")
    );
}

#[test]
fn signing_payload_is_length_prefixed_and_deterministic() {
    let payload = post_signing_payload("id", 1, "author", "handle", "parent", "message");
    let mut expected: Vec<u8> = Vec::new();
    expected.extend_from_slice(&2u32.to_be_bytes());
    expected.extend_from_slice(b"id");
    expected.extend_from_slice(&1u64.to_be_bytes());
    expected.extend_from_slice(&6u32.to_be_bytes());
    expected.extend_from_slice(b"author");
    expected.extend_from_slice(&6u32.to_be_bytes());
    expected.extend_from_slice(b"handle");
    expected.extend_from_slice(&6u32.to_be_bytes());
    expected.extend_from_slice(b"parent");
    expected.extend_from_slice(&7u32.to_be_bytes());
    expected.extend_from_slice(b"message");
    assert_eq!(payload, expected);
    // A field boundary cannot be shifted: "ab"+"c" must differ from "a"+"bc".
    assert_ne!(
        post_signing_payload("x", 1, "ab", "c", "", "m"),
        post_signing_payload("x", 1, "a", "bc", "", "m")
    );
    // Parent is inside the signed payload: changing it changes the bytes.
    assert_ne!(
        post_signing_payload("x", 1, "a", "h", "", "m"),
        post_signing_payload("x", 1, "a", "h", "p", "m")
    );
}

#[test]
fn like_set_signing_payload_is_length_prefixed_and_deterministic() {
    let ids = vec!["aa".to_string(), "bb".to_string()];
    let payload = like_set_signing_payload("author", 7, 3, &ids);
    let mut expected: Vec<u8> = Vec::new();
    expected.extend_from_slice(&6u32.to_be_bytes());
    expected.extend_from_slice(b"author");
    expected.extend_from_slice(&7u64.to_be_bytes());
    expected.extend_from_slice(&3u64.to_be_bytes());
    expected.extend_from_slice(&2u32.to_be_bytes());
    expected.extend_from_slice(&2u32.to_be_bytes());
    expected.extend_from_slice(b"aa");
    expected.extend_from_slice(&2u32.to_be_bytes());
    expected.extend_from_slice(b"bb");
    assert_eq!(payload, expected);
    assert_eq!(payload, like_set_signing_payload("author", 7, 3, &ids));
    // Framing cannot shift between the timestamp, version and list count.
    assert_ne!(
        like_set_signing_payload("author", 7, 3, &ids),
        like_set_signing_payload("author", 3, 7, &ids)
    );
    assert_ne!(
        like_set_signing_payload("a", 7, 3, &["bc".to_string()]),
        like_set_signing_payload("ab", 7, 3, &["c".to_string()])
    );
}

#[test]
fn canonical_like_set_id_is_unique_per_field() {
    let a = vec!["aa".to_string()];
    let b = vec!["bb".to_string()];
    let base = canonical_like_set_id("author", 1, 1, &a);
    assert_eq!(base.len(), 64);
    assert_eq!(base, canonical_like_set_id("author", 1, 1, &a));
    assert_ne!(base, canonical_like_set_id("author2", 1, 1, &a));
    assert_ne!(base, canonical_like_set_id("author", 2, 1, &a));
    assert_ne!(base, canonical_like_set_id("author", 1, 2, &a));
    assert_ne!(base, canonical_like_set_id("author", 1, 1, &b));
    assert_ne!(base, canonical_like_set_id("author", 1, 1, &[]));
    // Order matters to the id because the signed list is canonical (sorted).
    assert_ne!(
        canonical_like_set_id("author", 1, 1, &[a[0].clone(), b[0].clone()]),
        canonical_like_set_id("author", 1, 1, &[b[0].clone(), a[0].clone()])
    );
}

#[test]
fn canonicalize_liked_post_ids_sorts_and_dedups() {
    let input = vec![
        "bb".to_string(),
        "aa".to_string(),
        "bb".to_string(),
        "cc".to_string(),
    ];
    assert_eq!(
        canonicalize_liked_post_ids(input),
        vec!["aa".to_string(), "bb".to_string(), "cc".to_string()]
    );
}

// ---------------------------------------------------------------------------
// Post merge algebra
// ---------------------------------------------------------------------------

#[test]
fn same_post_twice_is_deduped() {
    let merged = apply_posts(&[], &[&[post(1)], &[post(1)]]);
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0].id, post(1).id);
}

#[test]
fn merge_is_order_independent() {
    let a = [post(1), post(2)];
    let b = [post(3)];
    let c = [post(4), post(1)];

    let forward = apply_posts(&[], &[&a, &b, &c]);
    let backward = apply_posts(&[], &[&c, &b, &a]);
    let interleaved = apply_posts(&[], &[&b, &a, &c]);

    assert_eq!(forward, backward, "reversed delta order must converge");
    assert_eq!(forward, interleaved, "interleaved delta order must converge");
    assert_eq!(
        ids(&forward),
        vec![
            post(4).id.as_str(),
            post(3).id.as_str(),
            post(2).id.as_str(),
            post(1).id.as_str()
        ]
    );
}

#[test]
fn reapplying_a_delta_does_not_change_state() {
    let once = apply_posts(&[], &[&[post(1), post(2)]]);
    let twice = apply_posts(&once, &[&[post(1), post(2)]]);
    assert_eq!(once, twice, "merge must be idempotent");
}

#[test]
fn posts_at_the_cap_are_all_kept_and_over_cap_is_rejected() {
    // Up to MAX_POSTS (200) posts all survive (nothing is truncated or
    // silently dropped).
    let at_cap: Vec<EnteiPost> = (0..(MAX_POSTS as u64)).map(post).collect();
    let merged = apply_posts(&[], &[&at_cap]);
    assert_eq!(merged.len(), MAX_POSTS);
    assert_eq!(merged[0].id, post(MAX_POSTS as u64 - 1).id, "newest first");
    assert!(
        ids(&merged).contains(&post(0).id.as_str()),
        "oldest post must survive"
    );
    assert_eq!(validate_state_of(&posts_state(&merged)), ValidateResult::Valid);

    // One more post over the cap fails closed: the update is rejected and the
    // existing state is kept intact.
    let existing: Vec<EnteiPost> = (0..10u64).map(post).collect();
    let overflow: Vec<EnteiPost> = (0..=(MAX_POSTS as u64)).map(post).collect();
    assert!(overflow.len() > MAX_POSTS);
    let result = try_apply_posts(&existing, &[&overflow]);
    assert!(result.is_err(), "more than MAX_POSTS posts must fail closed");
    assert_eq!(validate_state_of(&posts_state(&existing)), ValidateResult::Valid);
    let untouched = apply_posts(&existing, &[]);
    assert_eq!(untouched.len(), existing.len());
    for original in &existing {
        assert!(ids(&untouched).contains(&original.id.as_str()));
    }
}

#[test]
fn same_id_with_different_body_picks_a_deterministic_winner() {
    let original = post(7);
    let mut newer = original.clone();
    newer.message = "edited".to_string();
    newer.created_at = 1_800_000_000_000;

    let forward = normalize_posts([original.clone(), newer.clone()]).unwrap();
    let backward = normalize_posts([newer.clone(), original.clone()]).unwrap();

    assert_eq!(forward, backward);
    assert_eq!(forward.len(), 1);
    assert_eq!(forward[0].message, "edited", "higher created_at wins");
}

#[test]
fn same_id_differing_only_in_handle_picks_a_deterministic_winner() {
    // Both records are validly signed and share the canonical id (the id does
    // not commit to `handle`), but their signed handles differ. The winner must
    // be a pure function of the records — including handle/sig — so replicas
    // never diverge.
    let keys = keyset(SEED_A);
    let base = unsigned(&keys, 1_700_000_000_000, "@aaa", "same body");
    let low = sign(&keys, base.clone());
    let high = sign(&keys, EnteiPost { handle: "@zzz".to_string(), ..base });
    assert_eq!(low.id, high.id, "id does not commit to handle");
    assert_ne!(low.sig, high.sig);
    assert_ne!(post_digest(&low), post_digest(&high));

    let forward = normalize_posts([low.clone(), high.clone()]).unwrap();
    let backward = normalize_posts([high.clone(), low.clone()]).unwrap();
    assert_eq!(forward, backward, "winner must not depend on arrival order");
    assert_eq!(forward.len(), 1);
    assert_eq!(forward[0].handle, "@zzz", "higher handle wins the tie-break");
}

#[test]
fn summary_digest_detects_same_id_with_a_different_handle() {
    // A peer that holds the losing body for an id must still receive the
    // winning record: the summary carries a content digest, not just the id.
    let keys = keyset(SEED_A);
    let base = unsigned(&keys, 1_700_000_000_000, "@aaa", "same body");
    let low = sign(&keys, base.clone());
    let high = sign(&keys, EnteiPost { handle: "@zzz".to_string(), ..base });

    let peer_state = posts_state(&[low]);
    let summary = EnteiTimelineContract::summarize_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&peer_state).unwrap()),
    )
    .unwrap();
    let full_state = posts_state(&[high.clone()]);
    let delta = EnteiTimelineContract::get_state_delta(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&full_state).unwrap()),
        summary,
    )
    .unwrap();
    let missing: TimelineState = serde_json::from_slice(delta.as_ref()).unwrap();
    assert_eq!(missing.posts, vec![high]);
}

#[test]
fn empty_delta_is_accepted() {
    let merged = apply(&TimelineState::default(), &[&TimelineState::default()]);
    assert!(merged.posts.is_empty());
    assert!(merged.likes.is_empty());
}

#[test]
fn posts_with_blank_ids_are_rejected() {
    let mut bad = post(1);
    bad.id = "   ".to_string();
    assert!(apply_rejects(&bad), "blank id must be rejected");
}

#[test]
fn posts_over_the_byte_caps_are_rejected() {
    let keys = keyset(SEED_A);

    let too_long_message = signed_with(
        &keys,
        1_700_000_000_000,
        "@yosia",
        &"a".repeat(MAX_MESSAGE_BYTES + 1),
    );
    let too_long_handle = signed_with(
        &keys,
        1_700_000_000_000,
        &"a".repeat(MAX_HANDLE_BYTES + 1),
        "ok",
    );

    let mut author_too_long = post(1);
    author_too_long.author = "a".repeat(MAX_AUTHOR_BYTES + 1);

    let mut pubkey_too_long = post(1);
    pubkey_too_long.pubkey = "a".repeat(MAX_PUBKEY_HEX_BYTES + 1);

    let mut sig_too_long = post(1);
    sig_too_long.sig = "a".repeat(MAX_SIG_HEX_BYTES + 1);

    let bad = [
        too_long_message,
        too_long_handle,
        author_too_long,
        pubkey_too_long,
        sig_too_long,
    ];
    for bad_post in bad {
        assert!(
            apply_rejects(&bad_post),
            "oversized post must be rejected: {bad_post:?}"
        );
    }
}

#[test]
fn posts_exactly_at_the_byte_caps_are_accepted() {
    let keys = keyset(SEED_A);
    let at_limit = signed_with(
        &keys,
        1_700_000_000_000,
        &"a".repeat(MAX_HANDLE_BYTES),
        &"a".repeat(MAX_MESSAGE_BYTES),
    );
    let merged = apply_posts(&[], &[&[at_limit]]);
    assert_eq!(merged.len(), 1, "the caps are inclusive");
}

#[test]
fn byte_caps_count_utf8_bytes_not_characters() {
    let keys = keyset(SEED_A);
    let fits = signed_with(
        &keys,
        1_700_000_000_000,
        "@yosia",
        &"あ".repeat(MAX_MESSAGE_BYTES / 3),
    );
    assert_eq!(fits.message.len(), MAX_MESSAGE_BYTES);
    assert_eq!(apply_posts(&[], &[&[fits]]).len(), 1);

    let overflows = signed_with(
        &keys,
        1_700_000_000_001,
        "@yosia",
        &"あ".repeat(MAX_MESSAGE_BYTES / 3 + 1),
    );
    assert!(overflows.message.len() > MAX_MESSAGE_BYTES);
    assert!(apply_rejects(&overflows), "a 363-byte message must be rejected");
}

#[test]
fn validate_state_rejects_an_oversized_stored_post() {
    let keys = keyset(SEED_A);
    let bad = signed_with(
        &keys,
        1_700_000_000_000,
        "@yosia",
        &"a".repeat(MAX_MESSAGE_BYTES + 1),
    );
    assert_eq!(validate_state_of(&posts_state(&[bad])), ValidateResult::Invalid);
}

#[test]
fn single_post_envelope_delta_is_accepted() {
    // The client sends one post/reply at a time as `{"posts":[post]}`.
    let delta = UpdateData::Delta(StateDelta::from(
        serde_json::to_vec(&posts_state(&[post(1)])).unwrap(),
    ));
    let out = EnteiTimelineContract::update_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&TimelineState::default()).unwrap()),
        vec![delta],
    )
    .unwrap();
    let merged: TimelineState = serde_json::from_slice(out.unwrap_valid().as_ref()).unwrap();
    assert_eq!(merged.posts.len(), 1);
    assert!(merged.likes.is_empty());
}

#[test]
fn v2_bare_array_state_is_rejected() {
    // The v2 state was a bare JSON array; v3 wraps it in an object. There is no
    // grace period — the key rotates with the wire change.
    let legacy = serde_json::to_vec(&vec![post(1)]).unwrap();
    assert!(entei_freenet_contract::parse_state(&legacy).is_err());
    let result = EnteiTimelineContract::update_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&TimelineState::default()).unwrap()),
        vec![UpdateData::Delta(StateDelta::from(legacy))],
    );
    assert!(result.is_err(), "a v2 array delta must be rejected");
}

#[test]
fn validate_state_rejects_duplicates_and_accepts_canonical_state() {
    let dup = posts_state(&[post(1), post(1)]);
    assert_eq!(validate_state_of(&dup), ValidateResult::Invalid);

    let ok = posts_state(&[post(2), post(1)]);
    assert_eq!(validate_state_of(&ok), ValidateResult::Valid);
}

#[test]
fn state_delta_is_empty_for_an_up_to_date_peer() {
    let keys = keyset(SEED_A);
    let state = apply(
        &TimelineState::default(),
        &[
            &posts_state(&[post(1), post(2)]),
            &likes_state(&[like_set(&keys, &[&post(1).id], 100, 1)]),
        ],
    );
    let summary = EnteiTimelineContract::summarize_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&state).unwrap()),
    )
    .unwrap();

    let delta = EnteiTimelineContract::get_state_delta(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&state).unwrap()),
        summary,
    )
    .unwrap();
    assert!(
        delta.as_ref().is_empty(),
        "a converged peer must get zero bytes, not the whole state"
    );
}

#[test]
fn state_delta_returns_only_the_missing_posts() {
    let peer_state = posts_state(&[post(1)]);
    let summary = EnteiTimelineContract::summarize_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&peer_state).unwrap()),
    )
    .unwrap();

    let full = posts_state(&[post(3), post(2), post(1)]);
    let delta = EnteiTimelineContract::get_state_delta(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&full).unwrap()),
        StateSummary::from(summary.into_bytes()),
    )
    .unwrap();
    let missing: TimelineState = serde_json::from_slice(delta.as_ref()).unwrap();
    let mut missing_ids: Vec<&str> = missing.posts.iter().map(|p| p.id.as_str()).collect();
    missing_ids.sort_unstable();
    let p2 = post(2);
    let p3 = post(3);
    let mut expected = vec![p2.id.as_str(), p3.id.as_str()];
    expected.sort_unstable();
    assert_eq!(missing_ids, expected);
    assert!(missing.likes.is_empty());
}

// ---------------------------------------------------------------------------
// Replies (parent field)
// ---------------------------------------------------------------------------

#[test]
fn reply_is_committed_to_its_parent_in_id_and_signature() {
    let keys = keyset(SEED_A);
    let parent = post(1).id;
    let reply = signed_reply(&keys, 1_700_000_000_100, "@yosia", "reply body", &parent);
    assert_eq!(reply.parent.as_deref(), Some(parent.as_str()));
    assert_eq!(
        reply.id,
        canonical_post_id(&author_of(&keys), 1_700_000_000_100, &parent, "reply body")
    );

    let merged = apply_posts(&[], &[&[post(1), reply.clone()]]);
    assert_eq!(merged.len(), 2);
    assert_eq!(
        merged.iter().filter(|p| p.parent.as_deref() == Some(parent.as_str())).count(),
        1
    );
    assert_eq!(validate_state_of(&posts_state(&merged)), ValidateResult::Valid);
}

#[test]
fn tampering_with_the_parent_is_rejected() {
    let keys = keyset(SEED_A);
    let parent_a = post(1).id;
    let parent_b = post(2).id;
    let mut tampered = signed_reply(&keys, 1_700_000_000_100, "@yosia", "reply body", &parent_a);
    // Re-parent after signing: both the canonical id and the signed payload
    // commit to the parent, so the contract must refuse it.
    tampered.parent = Some(parent_b);
    assert!(apply_rejects(&tampered), "re-parented reply must fail validation");
}

#[test]
fn reply_with_a_malformed_parent_is_rejected() {
    let keys = keyset(SEED_A);
    let cases = vec![
        "not-a-post-id".to_string(),
        "AABBCCDD".to_string(),
        "A".repeat(64),            // uppercase hex is not canonical
        "a".repeat(63),            // too short
        "a".repeat(65),            // too long
        format!("{}g", "a".repeat(63)), // non-hex
    ];
    for parent in &cases {
        // Build a post whose id commits to this parent and is signed with it:
        // the signature is valid, so rejection must come from the parent rule.
        let bad = signed_reply(&keys, 1_700_000_000_100, "@yosia", "reply body", parent);
        assert!(
            apply_rejects(&bad),
            "malformed parent must be rejected: {parent:?}"
        );
    }
}

#[test]
fn reply_cannot_name_itself_as_parent() {
    let keys = keyset(SEED_A);
    let mut post = signed_reply(&keys, 1_700_000_000_100, "@yosia", "self", &canonical_hex_id(9));
    post.parent = Some(post.id.clone());
    assert!(apply_rejects(&post), "a post cannot be its own parent");
}

#[test]
fn empty_string_parent_is_top_level_and_normalizes_to_none() {
    let keys = keyset(SEED_A);
    let empty_parent = unsigned_with_parent(&keys, 1_700_000_000_200, "@yosia", "top", Some(""));
    // `Some("")` is signed exactly like `None` (the payload uses "").
    let signed = sign(&keys, empty_parent);
    assert_eq!(signed.parent.as_deref(), Some(""));
    assert_eq!(
        signed.id,
        signed_with(&keys, 1_700_000_000_200, "@yosia", "top").id
    );
    let merged = apply_posts(&[], &[&[signed]]);
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0].parent, None, "empty parent normalizes to None");
}

#[test]
fn reply_may_reference_a_parent_not_yet_in_state() {
    // Order independence: a reply arriving before its parent must still be
    // accepted (the parent is structural, its presence is a UI concern).
    let keys = keyset(SEED_A);
    let parent_id = canonical_hex_id(4242);
    let reply = signed_reply(&keys, 1_700_000_000_300, "@yosia", "orphan reply", &parent_id);
    let merged = apply_posts(&[], &[&[reply.clone()]]);
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0].parent.as_deref(), Some(parent_id.as_str()));

    // And the same result in the other order.
    let reordered = apply_posts(&[], &[&[post(1), reply.clone()]]);
    assert!(ids(&reordered).contains(&reply.id.as_str()));
}

// ---------------------------------------------------------------------------
// Like sets (LWW)
// ---------------------------------------------------------------------------

#[test]
fn like_set_roundtrip_is_valid_state() {
    let keys = keyset(SEED_A);
    let ids = [post(1).id, post(2).id];
    let ls = like_set(&keys, &[&ids[0], &ids[1]], 1_700_000_000_000, 1);
    assert_eq!(ls.liked_post_ids.len(), 2);
    let merged = apply_likes(&[], &[&[ls.clone()]]);
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0], ls);
    assert_eq!(validate_state_of(&likes_state(&[ls])), ValidateResult::Valid);
}

#[test]
fn like_set_tampering_is_rejected() {
    let keys = keyset(SEED_A);
    let ids = [post(1).id, post(2).id];
    let base = like_set(&keys, &[&ids[0]], 1_700_000_000_000, 1);

    let mut different_ids = base.clone();
    different_ids.liked_post_ids = vec![ids[1].clone()];
    assert!(apply_rejects_like_set(&different_ids));

    let mut different_time = base.clone();
    different_time.updated_at += 1;
    assert!(apply_rejects_like_set(&different_time));

    let mut different_version = base.clone();
    different_version.version += 1;
    assert!(apply_rejects_like_set(&different_version));

    let mut empty_sig = base.clone();
    empty_sig.sig.clear();
    assert!(apply_rejects_like_set(&empty_sig));

    let mut bad_sig = base.clone();
    bad_sig.sig = "zz".repeat(20);
    assert!(apply_rejects_like_set(&bad_sig));
}

#[test]
fn another_seed_cannot_write_victims_like_set() {
    let victim = keyset(SEED_A);
    let attacker = keyset(SEED_B);
    let ids = [post(1).id];

    // Attacker signs with their own key but claims the victim's author id.
    let victim_author = author_of(&victim);
    let payload = like_set_signing_payload(&victim_author, 1, 1, &[ids[0].clone()]);
    let sig = attacker.sign(LIKE_SET_DOMAIN, &payload).unwrap();
    let forged = LikeSet {
        author: victim_author,
        liked_post_ids: vec![ids[0].clone()],
        updated_at: 1,
        version: 1,
        pubkey: hex_encode(&attacker.verifying_keys().to_bytes()),
        sig: hex_encode(&sig.to_bytes()),
    };
    assert!(
        apply_rejects_like_set(&forged),
        "a different seed must not write another identity's like set"
    );
}

#[test]
fn like_set_lww_higher_version_wins_regardless_of_order() {
    // `version` is the PRIMARY key, not the client clock: a much larger
    // updated_at on the older version must not win.
    let keys = keyset(SEED_A);
    let post_a = post(1).id;
    let post_b = post(2).id;
    let older = like_set(&keys, &[&post_a], 9_999_999_999_999, 1);
    let newer = like_set(&keys, &[&post_b], 100, 2);

    let forward = apply_likes(&[], &[&[older.clone()], &[newer.clone()]]);
    let backward = apply_likes(&[], &[&[newer.clone()], &[older.clone()]]);
    assert_eq!(forward, backward, "LWW must be order independent");
    assert_eq!(forward.len(), 1, "one record per identity");
    assert_eq!(forward[0], newer);
}

#[test]
fn like_set_lww_same_timestamp_higher_version_wins() {
    let keys = keyset(SEED_A);
    let post_a = post(1).id;
    let post_b = post(2).id;
    let older = like_set(&keys, &[&post_a], 100, 1);
    let newer = like_set(&keys, &[&post_b], 100, 2);

    let forward = apply_likes(&[], &[&[older.clone()], &[newer.clone()]]);
    let backward = apply_likes(&[], &[&[newer.clone()], &[older.clone()]]);
    assert_eq!(forward, backward);
    assert_eq!(forward[0], newer);
}

#[test]
fn like_set_lww_equal_time_and_version_breaks_ties_deterministically() {
    let keys = keyset(SEED_A);
    let post_a = post(1).id;
    let post_b = post(2).id;
    // Same (updated_at, version) but different bodies, both validly signed:
    // the winner is the lexicographically greater liked_post_ids list.
    let a = like_set(&keys, &[&post_a], 100, 1);
    let b = like_set(&keys, &[&post_b], 100, 1);
    let expected = if (post_a.clone(),) > (post_b.clone(),) {
        a.clone()
    } else {
        b.clone()
    };

    let forward = apply_likes(&[], &[&[a.clone()], &[b.clone()]]);
    let backward = apply_likes(&[], &[&[b.clone()], &[a.clone()]]);
    assert_eq!(forward, backward);
    assert_eq!(forward[0], expected);
}

#[test]
fn like_set_unlike_is_expressed_by_a_newer_record() {
    let keys = keyset(SEED_A);
    let post_a = post(1).id;
    let post_b = post(2).id;
    let liked = like_set(&keys, &[&post_a, &post_b], 100, 1);
    let unliked = like_set(&keys, &[&post_a], 200, 2);

    let merged = apply_likes(&[], &[&[liked], &[unliked.clone()]]);
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0], unliked);
    assert_eq!(merged[0].liked_post_ids, vec![post_a]);
}

#[test]
fn like_set_replay_of_an_older_record_does_not_overwrite() {
    let keys = keyset(SEED_A);
    let post_a = post(1).id;
    let post_b = post(2).id;
    let current = like_set(&keys, &[&post_b], 200, 2);
    // The replay has a LARGER clock value but a LOWER version: version wins.
    let replay = like_set(&keys, &[&post_a], 9_999_999_999_999, 1);

    let merged = apply_likes(&[], &[&[current.clone()], &[replay.clone()]]);
    assert_eq!(merged[0], current, "an older-version replay must not win");
    let other = apply_likes(&[], &[&[replay], &[current.clone()]]);
    assert_eq!(other, merged);
}

#[test]
fn like_set_ids_must_be_canonical_sorted_unique() {
    let keys = keyset(SEED_A);
    let id_a = canonical_hex_id(1);
    let id_b = canonical_hex_id(2);
    let base = like_set(&keys, &[&id_a], 100, 1);

    // Reorder/duplicate after signing (canonical list is `[id_a]` / sorted).
    let mut unsorted = base.clone();
    unsorted.liked_post_ids = vec![id_b.clone(), id_a.clone()];
    assert!(apply_rejects_like_set(&unsorted), "unsorted ids must be rejected");

    let mut duplicate = base.clone();
    duplicate.liked_post_ids = vec![id_a.clone(), id_a.clone()];
    assert!(apply_rejects_like_set(&duplicate), "duplicate ids must be rejected");

    let mut wrong_shape = base.clone();
    wrong_shape.liked_post_ids = vec!["not-a-post-id".to_string()];
    assert!(apply_rejects_like_set(&wrong_shape));

    let mut uppercase = base.clone();
    uppercase.liked_post_ids = vec!["A".repeat(64)];
    assert!(apply_rejects_like_set(&uppercase));
}

#[test]
fn like_set_over_the_entries_cap_is_rejected() {
    let keys = keyset(SEED_A);
    let too_many: Vec<String> = (0..=(MAX_LIKES_PER_SET as u64))
        .map(canonical_hex_id)
        .collect();
    let author = author_of(&keys);
    let payload = like_set_signing_payload(&author, 100, 1, &too_many);
    let sig = keys.sign(LIKE_SET_DOMAIN, &payload).unwrap();
    let over = LikeSet {
        author: author.clone(),
        liked_post_ids: too_many,
        updated_at: 100,
        version: 1,
        pubkey: hex_encode(&keys.verifying_keys().to_bytes()),
        sig: hex_encode(&sig.to_bytes()),
    };
    assert!(
        apply_rejects_like_set(&over),
        "more than MAX_LIKES_PER_SET entries must be rejected"
    );

    // Exactly at the cap is accepted.
    let at_cap: Vec<String> = (0..(MAX_LIKES_PER_SET as u64))
        .map(canonical_hex_id)
        .collect();
    let payload = like_set_signing_payload(&author, 100, 1, &at_cap);
    let sig = keys.sign(LIKE_SET_DOMAIN, &payload).unwrap();
    let ok = LikeSet {
        author,
        liked_post_ids: at_cap,
        updated_at: 100,
        version: 1,
        pubkey: hex_encode(&keys.verifying_keys().to_bytes()),
        sig: hex_encode(&sig.to_bytes()),
    };
    assert_eq!(apply_likes(&[], &[&[ok]]).len(), 1);
}

fn like_sets_from(range: std::ops::Range<u64>) -> Vec<LikeSet> {
    range
        .map(|n| {
            let mut seed = [0u8; 32];
            seed[..8].copy_from_slice(&n.to_be_bytes());
            let keys = keyset(seed);
            // Same wall-clock value for everyone: ordering follows the
            // monotonic version, not the client clock.
            like_set(&keys, &[], 1_700_000_000_000, n + 1)
        })
        .collect()
}

#[test]
fn like_sets_at_the_cap_are_kept_and_over_cap_is_rejected() {
    // Up to MAX_LIKE_SETS (200) identity records all survive, oldest included.
    let at_cap = like_sets_from(0..(MAX_LIKE_SETS as u64));
    let merged = apply_likes(&[], &[&at_cap]);
    assert_eq!(merged.len(), MAX_LIKE_SETS);
    let oldest = at_cap[0].author.as_str();
    let newest = at_cap[MAX_LIKE_SETS - 1].author.as_str();
    assert!(merged.iter().any(|l| l.author == oldest), "oldest like set must survive");
    assert_eq!(merged[0].author, newest, "newest version first");
    assert_eq!(validate_state_of(&likes_state(&merged)), ValidateResult::Valid);

    // The next distinct identity would exceed the cap: fail closed.
    let existing = like_sets_from(0..5);
    let overflow = like_sets_from(0..(MAX_LIKE_SETS as u64 + 1));
    assert!(overflow.len() > MAX_LIKE_SETS);
    let result = try_apply_likes(&existing, &[&overflow]);
    assert!(result.is_err(), "more than MAX_LIKE_SETS like sets must fail closed");
    assert_eq!(validate_state_of(&likes_state(&existing)), ValidateResult::Valid);
    let untouched = apply_likes(&existing, &[]);
    assert_eq!(untouched.len(), existing.len());
    for original in &existing {
        assert!(untouched.iter().any(|l| l.author == original.author));
    }
}

/// A validly signed like set holding `count` canonical liked ids (ascending).
fn like_set_with_n_ids(keys: &SigningKeySet, count: usize, version: u64) -> LikeSet {
    let author = author_of(keys);
    let ids: Vec<String> = (0..count as u64).map(canonical_hex_id).collect();
    let payload = like_set_signing_payload(&author, 1_700_000_000_000, version, &ids);
    let sig = keys.sign(LIKE_SET_DOMAIN, &payload).unwrap();
    LikeSet {
        author,
        liked_post_ids: ids,
        updated_at: 1_700_000_000_000,
        version,
        pubkey: hex_encode(&keys.verifying_keys().to_bytes()),
        sig: hex_encode(&sig.to_bytes()),
    }
}

#[test]
fn state_size_cap_is_enforced_fail_closed_on_merge_and_validation() {
    // 40 maximal like sets (200 liked ids each, ~13.8 KiB each = ~552 KiB) stay
    // under both entry caps (40 <= MAX_LIKE_SETS, 200 <= MAX_LIKES_PER_SET per
    // set) but exceed MAX_STATE_BYTES (512 KiB): the byte budget rejects the
    // merge instead of dropping data.
    let sets: Vec<LikeSet> = (0..40u64)
        .map(|n| {
            let mut seed = [0u8; 32];
            seed[..8].copy_from_slice(&n.to_be_bytes());
            like_set_with_n_ids(&keyset(seed), MAX_LIKES_PER_SET, 1)
        })
        .collect();
    let oversized = likes_state(&sets);
    let encoded = serde_json::to_vec(&oversized).unwrap();
    assert!(
        encoded.len() > MAX_STATE_BYTES,
        "fixture must exceed the state cap: {} bytes",
        encoded.len()
    );

    // update_state rejects the merge (previous state kept).
    let existing = posts_state(&[post(1)]);
    let result = try_apply(&existing, &[&oversized]);
    assert!(result.is_err(), "a merge over MAX_STATE_BYTES must fail closed");
    assert_eq!(validate_state_of(&existing), ValidateResult::Valid);

    // validate_state rejects the oversized stored state.
    assert_eq!(validate_state_of(&oversized), ValidateResult::Invalid);

    // A single delta larger than the cap is rejected before parsing.
    let huge_delta = UpdateData::Delta(StateDelta::from(vec![b' '; MAX_STATE_BYTES + 1]));
    let out = EnteiTimelineContract::update_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&TimelineState::default()).unwrap()),
        vec![huge_delta],
    );
    assert!(out.is_err(), "a delta over MAX_STATE_BYTES must be rejected");
}

#[test]
fn maximal_like_set_just_under_the_state_cap_is_accepted() {
    // One like set with MAX_LIKES_PER_SET (200) entries is ~14 KiB, well under
    // the 512 KiB state cap.
    let one = like_set_with_n_ids(&keyset(SEED_A), MAX_LIKES_PER_SET, 1);
    let state = likes_state(&[one]);
    let encoded = serde_json::to_vec(&state).unwrap();
    assert!(encoded.len() <= MAX_STATE_BYTES);
    let merged = apply_likes(&[], &[&state.likes]);
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0].liked_post_ids.len(), MAX_LIKES_PER_SET);
    assert_eq!(validate_state_of(&likes_state(&merged)), ValidateResult::Valid);
}

#[test]
fn validate_state_rejects_duplicate_like_set_authors() {
    let keys = keyset(SEED_A);
    let a = like_set(&keys, &[], 100, 1);
    let b = like_set(&keys, &[], 200, 2);
    let dup = likes_state(&[a, b]);
    assert_eq!(validate_state_of(&dup), ValidateResult::Invalid);
}

#[test]
fn summary_delta_returns_missing_and_newer_like_sets() {
    let keys = keyset(SEED_A);
    let post1 = post(1);
    let old_like = like_set(&keys, &[&post1.id], 100, 1);
    let new_like = like_set(&keys, &[], 200, 2);

    let peer_state = apply(
        &TimelineState::default(),
        &[&posts_state(&[post1.clone()]), &likes_state(&[old_like])],
    );
    let summary = EnteiTimelineContract::summarize_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&peer_state).unwrap()),
    )
    .unwrap();

    let full_state = apply(
        &TimelineState::default(),
        &[
            &posts_state(&[post1, post(2)]),
            &likes_state(&[new_like.clone()]),
        ],
    );
    let delta = EnteiTimelineContract::get_state_delta(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&full_state).unwrap()),
        summary,
    )
    .unwrap();
    let missing: TimelineState = serde_json::from_slice(delta.as_ref()).unwrap();
    assert_eq!(missing.posts.len(), 1);
    assert_eq!(missing.posts[0].id, post(2).id);
    assert_eq!(missing.likes.len(), 1);
    assert_eq!(missing.likes[0], new_like);
}

// ---------------------------------------------------------------------------
// Identity / signature rules
// ---------------------------------------------------------------------------

#[test]
fn a_properly_signed_post_is_valid_state() {
    let state = posts_state(&[post(1)]);
    assert_eq!(validate_state_of(&state), ValidateResult::Valid);
}

#[test]
fn tampering_with_the_message_is_rejected() {
    let keys = keyset(SEED_A);
    let mut tampered = signed_with(&keys, 1_700_000_000_000, "@yosia", "original message");
    tampered.message = "tampered message".to_string();
    assert!(apply_rejects(&tampered), "edited message must fail the signature");
}

#[test]
fn tampering_with_the_id_is_rejected() {
    let mut tampered = post(1);
    tampered.id = "0".repeat(64);
    assert!(apply_rejects(&tampered), "non-canonical id must be rejected");
}

#[test]
fn tampering_with_the_author_is_rejected() {
    let mut tampered = post(1);
    tampered.author = author_of(&keyset(SEED_B));
    assert!(
        apply_rejects(&tampered),
        "author must equal base58(key_set_id(keys))"
    );
}

#[test]
fn tampering_with_the_handle_is_rejected() {
    let mut tampered = post(1);
    tampered.handle = "@someone_else".to_string();
    assert!(apply_rejects(&tampered), "handle is inside the signed payload");
}

#[test]
fn another_seed_cannot_claim_someone_elses_author() {
    let victim = keyset(SEED_A);
    let attacker = keyset(SEED_B);

    let victim_author = author_of(&victim);
    let id = canonical_post_id(&victim_author, 1_700_000_000_000, "", "forged");
    let payload = post_signing_payload(
        &id,
        1_700_000_000_000,
        &victim_author,
        "@yosia",
        "",
        "forged",
    );
    let sig = attacker.sign(POST_DOMAIN, &payload).unwrap();
    let forged = EnteiPost {
        id,
        author: victim_author,
        handle: "@yosia".to_string(),
        message: "forged".to_string(),
        created_at: 1_700_000_000_000,
        parent: None,
        comments_enabled: false,
        pubkey: hex_encode(&attacker.verifying_keys().to_bytes()),
        sig: hex_encode(&sig.to_bytes()),
    };
    assert!(
        apply_rejects(&forged),
        "a different seed must not be able to post under another author id"
    );
}

#[test]
fn a_valid_signature_over_a_wrong_author_id_is_rejected() {
    let keys = keyset(SEED_A);
    let mut post = post(1);
    post.author = author_of(&keyset(SEED_B));
    let payload = post_signing_payload(
        &post.id,
        post.created_at,
        &post.author,
        &post.handle,
        "",
        &post.message,
    );
    let sig = keys.sign(POST_DOMAIN, &payload).unwrap();
    post.sig = hex_encode(&sig.to_bytes());
    assert!(apply_rejects(&post));
}

#[test]
fn missing_pubkey_or_sig_is_rejected() {
    let legacy = serde_json::json!({
        "posts": [{
            "id": post(1).id,
            "author": "@yosia",
            "message": "post 1",
            "created_at": 1_700_000_000_001u64,
        }]
    });
    let bytes = serde_json::to_vec(&legacy).unwrap();
    assert!(
        entei_freenet_contract::parse_state(&bytes).is_err(),
        "a legacy post missing pubkey/sig/handle must not deserialize"
    );
    let result = EnteiTimelineContract::update_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&TimelineState::default()).unwrap()),
        vec![UpdateData::Delta(StateDelta::from(bytes))],
    );
    assert!(result.is_err(), "legacy delta must be rejected");

    let mut empty_pubkey = post(1);
    empty_pubkey.pubkey.clear();
    assert!(apply_rejects(&empty_pubkey));
    let mut empty_sig = post(1);
    empty_sig.sig.clear();
    assert!(apply_rejects(&empty_sig));
}

#[test]
fn a_non_canonical_id_is_rejected() {
    let keys = keyset(SEED_A);
    let mut post = signed_with(&keys, 1_700_000_000_000, "@yosia", "hello");
    post.id = "not-the-canonical-id".to_string();
    let payload = post_signing_payload(
        &post.id,
        post.created_at,
        &post.author,
        &post.handle,
        "",
        &post.message,
    );
    let sig = keys.sign(POST_DOMAIN, &payload).unwrap();
    post.sig = hex_encode(&sig.to_bytes());
    assert!(apply_rejects(&post), "id must be the canonical blake3 hex");
}

#[test]
fn malformed_pubkey_or_sig_bytes_are_rejected() {
    let mut bad_pubkey = post(1);
    bad_pubkey.pubkey = "zz".repeat(20);
    assert!(apply_rejects(&bad_pubkey));

    let mut bad_sig = post(1);
    bad_sig.sig = "zz".repeat(20);
    assert!(apply_rejects(&bad_sig));

    let mut junk_pubkey = post(1);
    junk_pubkey.pubkey = "00".repeat(4);
    assert!(apply_rejects(&junk_pubkey));
}

#[test]
fn an_extra_signature_entry_is_rejected_by_verify_exact() {
    let keys = keyset(SEED_A);
    let mut post = signed_with(&keys, 1_700_000_000_000, "@yosia", "hello");
    let valid = SignatureSet::from_bytes(&hex_to_bytes(&post.sig)).unwrap();
    let mut bytes = valid.to_bytes();
    bytes.extend_from_slice(&0x00ffu16.to_be_bytes());
    bytes.extend_from_slice(&1u32.to_be_bytes());
    bytes.push(0x42);
    let extra = SignatureSet::from_bytes(&bytes).expect("unknown signature alg decodes");
    post.sig = hex_encode(&extra.to_bytes());
    assert!(
        apply_rejects(&post),
        "signature entries outside REQUIRED_ALGS must be rejected"
    );
}

#[test]
fn author_id_is_base58_of_key_set_id() {
    let keys = keyset(SEED_A);
    let verifying: VerifyingKeySet = keys.verifying_keys();
    let raw = key_set_id(AUTHOR_DOMAIN, &verifying).unwrap();
    assert_eq!(author_of(&keys), base58_encode(&raw));
    let author = author_of(&keys);
    assert!(author.len() >= 43 && author.len() <= 44);
    assert!(author.len() <= MAX_AUTHOR_BYTES);
}

#[test]
fn like_set_digest_matches_canonical_id_of_its_fields() {
    let keys = keyset(SEED_A);
    let ls = like_set(&keys, &[&canonical_hex_id(1)], 100, 2);
    assert_eq!(
        like_set_digest(&ls),
        canonical_like_set_id(&ls.author, 100, 2, &ls.liked_post_ids)
    );
}

#[test]
fn shard_parameters_are_accepted_and_differentiate_instance_ids() {
    use freenet_stdlib::prelude::{ContractCode, ContractInstanceId};
    let wasm = include_bytes!("../wasm/entei_freenet_contract.wasm").to_vec();
    let code = ContractCode::from(wasm);
    let id_for = |params: &[u8]| {
        ContractInstanceId::from_params_and_code(Parameters::from(params.to_vec()), code.clone())
    };
    let default_id = id_for(b"");
    let shard0 = id_for(b"0");
    let shard1 = id_for(b"1");
    assert_ne!(default_id, shard0, "a shard parameter must rotate the instance id");
    assert_ne!(shard0, shard1, "different shards are different instances");
    assert_eq!(shard1, id_for(b"1"), "instance id derivation is deterministic");

    // Validation is identical on every shard (parameters are not read).
    let state = posts_state(&[post(1), post(2)]);
    for params in [b"".as_slice(), b"0", b"1", b"42"] {
        let result = EnteiTimelineContract::validate_state(
            Parameters::from(params.to_vec()),
            State::from(serde_json::to_vec(&state).unwrap()),
            Default::default(),
        )
        .unwrap();
        assert_eq!(result, ValidateResult::Valid, "params {params:?}");
        let out = EnteiTimelineContract::update_state(
            Parameters::from(params.to_vec()),
            State::from(serde_json::to_vec(&TimelineState::default()).unwrap()),
            vec![delta_of(&state)],
        )
        .expect("update_state must succeed on any shard");
        let merged: TimelineState = serde_json::from_slice(out.unwrap_valid().as_ref()).unwrap();
        assert_eq!(merged.posts.len(), 2);
    }
}

#[test]
fn the_committed_wasm_code_hash_and_instance_id_are_pinned() {
    // The app embeds the committed WASM and derives the timeline contract id
    // from its code hash (+ empty parameters for the default shard; a shard
    // label in parameters gives that shard its own instance id). Pinning both
    // means a rebuild forces this pin to be updated deliberately.
    use freenet_stdlib::prelude::{ContractCode, ContractInstanceId};
    let wasm = include_bytes!("../wasm/entei_freenet_contract.wasm").to_vec();
    assert_eq!(&wasm[..4], b"\0asm", "WASM magic (no fdev header)");
    let hash = freenet_stdlib::prelude::blake3::hash(&wasm);
    assert_eq!(
        hex_encode(hash.as_bytes()),
        "49c699b6f113cd5ce02d269b1f48a01cd294b929a8d0215903fd2b064fb531f5"
    );
    let code = ContractCode::from(wasm);
    let default_id = ContractInstanceId::from_params_and_code(
        Parameters::from(Vec::new()),
        code.clone(),
    );
    assert_eq!(
        default_id.to_string(),
        "GhEZUH46iFuRVC1qMXrUr9MWaJX33bucazcq9coqoU8j"
    );
    let shard0 = ContractInstanceId::from_params_and_code(
        Parameters::from(b"0".to_vec()),
        code.clone(),
    );
    assert_eq!(
        shard0.to_string(),
        "35ZFQWLV5xKncXm8SZwg4Y88n1zdtTfHCSjCFaUoUYeC"
    );
    let shard1 = ContractInstanceId::from_params_and_code(
        Parameters::from(b"1".to_vec()),
        code,
    );
    assert_eq!(
        shard1.to_string(),
        "HLptwVeoccCEcVEsQRpv6yuZkPzLRH7rvnBK36xwBvT1"
    );
    assert_ne!(default_id, shard1, "shard 1 must be a distinct instance");
}

#[test]
fn comments_enabled_is_not_signed_so_an_old_v3_signature_still_verifies() {
    // The flag is deliberately outside `post_signing_payload` / `POST_DOMAIN`:
    // a post signed the old v3 way (no flag in the payload) must still verify
    // after the field is added, and flipping the flag must not break the sig.
    let keys = keyset(SEED_A);
    let base = unsigned(&keys, 1_700_000_000_000, "@yosia", "hello");
    let signed = sign(&keys, base);
    let payload_before = post_signing_payload(
        &signed.id,
        signed.created_at,
        &signed.author,
        &signed.handle,
        "",
        &signed.message,
    );
    assert!(apply_posts(&[], &[&[signed.clone()]]).len() == 1);

    let opened = EnteiPost {
        comments_enabled: true,
        ..signed.clone()
    };
    // Same signature bytes, same payload: the flag never entered the payload.
    assert_eq!(opened.sig, signed.sig);
    let payload_after = post_signing_payload(
        &opened.id,
        opened.created_at,
        &opened.author,
        &opened.handle,
        "",
        &opened.message,
    );
    assert_eq!(payload_before, payload_after);
    assert!(
        !apply_rejects(&opened),
        "a top-level post with comments_enabled=true must be accepted as-is"
    );
}

#[test]
fn a_post_without_comments_enabled_deserializes_to_false() {
    // Old records on the wire / in state carry no `comments_enabled` key.
    let keys = keyset(SEED_A);
    let signed = sign(&keys, unsigned(&keys, 1_700_000_000_000, "@yosia", "legacy"));
    let mut value = serde_json::to_value(&signed).unwrap();
    value.as_object_mut().unwrap().remove("comments_enabled");
    let decoded: EnteiPost = serde_json::from_value(value).unwrap();
    assert!(!decoded.comments_enabled, "missing flag defaults to false");
    assert_eq!(decoded.id, signed.id);
    assert!(!apply_rejects(&decoded), "legacy record must still validate");
}

#[test]
fn a_reply_with_comments_enabled_true_is_rejected() {
    let keys = keyset(SEED_A);
    let parent = post(1);
    let reply = signed_reply(&keys, 1_700_000_000_000, "@yosia", "reply", &parent.id);
    assert!(!apply_rejects(&reply), "a reply with the flag off is valid");

    let bad_reply = EnteiPost {
        comments_enabled: true,
        ..reply
    };
    assert!(
        apply_rejects(&bad_reply),
        "a reply (parent non-empty) with comments_enabled=true must be rejected"
    );
    let state = posts_state(&[bad_reply]);
    assert_eq!(
        validate_state_of(&state),
        ValidateResult::Invalid,
        "validate_state must reject it too"
    );
}

#[test]
fn comments_enabled_takes_part_in_the_total_order_and_digest() {
    let keys = keyset(SEED_A);
    let base = unsigned(&keys, 1_700_000_000_000, "@yosia", "same body");
    let closed = sign(&keys, base.clone());
    let opened = sign(
        &keys,
        EnteiPost {
            comments_enabled: true,
            ..base
        },
    );
    assert_eq!(closed.id, opened.id, "id does not commit to comments_enabled");
    assert_ne!(
        post_digest(&closed),
        post_digest(&opened),
        "digest must distinguish the flag"
    );

    let forward = normalize_posts([closed.clone(), opened.clone()]).unwrap();
    let backward = normalize_posts([opened.clone(), closed.clone()]).unwrap();
    assert_eq!(forward, backward, "winner must not depend on arrival order");
    assert_eq!(forward.len(), 1);
    assert!(forward[0].comments_enabled, "true wins the tie-break");

    // A peer holding the losing copy still receives the winner via the summary.
    let summary = EnteiTimelineContract::summarize_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&posts_state(&[closed])).unwrap()),
    )
    .unwrap();
    let delta = EnteiTimelineContract::get_state_delta(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&posts_state(&[opened.clone()])).unwrap()),
        summary,
    )
    .unwrap();
    let missing: TimelineState = serde_json::from_slice(delta.as_ref()).unwrap();
    assert_eq!(missing.posts, vec![opened]);
}

#[test]
fn a_chain_of_deltas_over_the_state_cap_fails_early_with_invalid_state() {
    // Each delta is small (4 maximal like sets ≈ 55 KiB, well under the
    // 512 KiB cap), but the chain of 10 of them exceeds it. `update_state`
    // must reject with `InvalidState` while still inside the loop — proven by
    // the trailing FORGED delta: if the loop had kept going, that one would
    // have reported `InvalidDelta` (or been the failure), not `InvalidState`.
    use freenet_stdlib::prelude::ContractError;
    let sets: Vec<LikeSet> = (0..40u64)
        .map(|n| {
            let mut seed = [0u8; 32];
            seed[..8].copy_from_slice(&n.to_be_bytes());
            like_set_with_n_ids(&keyset(seed), MAX_LIKES_PER_SET, 1)
        })
        .collect();
    let mut data: Vec<UpdateData<'static>> = Vec::new();
    for chunk in sets.chunks(4) {
        let delta = likes_state(chunk);
        assert!(
            serde_json::to_vec(&delta).unwrap().len() <= MAX_STATE_BYTES,
            "every single delta must stay under the cap"
        );
        data.push(delta_of(&delta));
    }
    let mut forged = like_set(&keyset(SEED_B), &[&canonical_hex_id(1)], 100, 1);
    forged.author = author_of(&keyset(SEED_A)); // author/pubkey mismatch → invalid
    data.push(delta_of(&likes_state(&[forged])));

    let err = EnteiTimelineContract::update_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&TimelineState::default()).unwrap()),
        data,
    )
    .expect_err("a chained merge over MAX_STATE_BYTES must fail closed");
    assert!(
        matches!(err, ContractError::InvalidState),
        "the cap must trip inside the loop (before the trailing forged delta), got {err:?}"
    );
}

#[test]
fn too_many_deltas_in_one_message_are_rejected_before_merging() {
    // Each delta is tiny and valid, but a message with more than
    // MAX_DELTAS_PER_UPDATE (128) absorbs is rejected up front with
    // InvalidDelta so the per-delta size re-check cannot go quadratic.
    use entei_freenet_contract::MAX_DELTAS_PER_UPDATE;
    use freenet_stdlib::prelude::ContractError;

    let one = post(1);
    let delta = posts_state(std::slice::from_ref(&one));
    let run = |count: usize| {
        let data: Vec<UpdateData<'static>> = (0..count).map(|_| delta_of(&delta)).collect();
        EnteiTimelineContract::update_state(
            Parameters::from(vec![]),
            State::from(serde_json::to_vec(&TimelineState::default()).unwrap()),
            data,
        )
    };

    // At the cap: accepted (duplicates dedup to one post, well under the cap).
    let ok = run(MAX_DELTAS_PER_UPDATE).expect("exactly at the delta cap must succeed");
    let merged: TimelineState = serde_json::from_slice(ok.unwrap_valid().as_ref()).unwrap();
    assert_eq!(merged.posts.len(), 1);

    // One over: rejected before any merge work.
    let err = run(MAX_DELTAS_PER_UPDATE + 1).expect_err("over the delta cap must fail closed");
    assert!(
        matches!(err, ContractError::InvalidDelta),
        "expected InvalidDelta for an over-cap delta chain, got {err:?}"
    );
}
