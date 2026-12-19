//! Unit tests for the timeline contract's merge algebra.
//!
//! These call `ContractInterface` directly against in-memory states; they do not
//! need a WASM runtime.

use entei_freenet_contract::{EnteiPost, EnteiTimelineContract, MAX_POSTS};
use freenet_stdlib::prelude::{
    ContractInterface, Parameters, State, StateDelta, StateSummary, UpdateData,
};

fn post(n: u64) -> EnteiPost {
    EnteiPost {
        id: format!("id-{n:04}"),
        author: "@yosia".to_string(),
        message: format!("post {n}"),
        created_at: 1_700_000_000 + n,
    }
}

fn delta_of(posts: &[EnteiPost]) -> UpdateData<'static> {
    UpdateData::Delta(StateDelta::from(serde_json::to_vec(posts).unwrap()))
}

fn apply(state: &[EnteiPost], deltas: &[&[EnteiPost]]) -> Vec<EnteiPost> {
    let mut data: Vec<UpdateData<'static>> = Vec::new();
    for delta in deltas {
        data.push(delta_of(delta));
    }
    let out = EnteiTimelineContract::update_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(state).unwrap()),
        data,
    )
    .expect("update_state should succeed");
    serde_json::from_slice(out.unwrap_valid().as_ref()).unwrap()
}

fn ids(posts: &[EnteiPost]) -> Vec<&str> {
    posts.iter().map(|p| p.id.as_str()).collect()
}

#[test]
fn same_post_twice_is_deduped() {
    let merged = apply(&[], &[&[post(1)], &[post(1)]]);
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0].id, "id-0001");
}

#[test]
fn merge_is_order_independent() {
    let a = [post(1), post(2)];
    let b = [post(3)];
    let c = [post(4), post(1)];

    let forward = apply(&[], &[&a, &b, &c]);
    let backward = apply(&[], &[&c, &b, &a]);
    let interleaved = apply(&[], &[&b, &a, &c]);

    assert_eq!(forward, backward, "reversed delta order must converge");
    assert_eq!(forward, interleaved, "interleaved delta order must converge");
    // Newest-first: created_at desc.
    assert_eq!(ids(&forward), vec!["id-0004", "id-0003", "id-0002", "id-0001"]);
}

#[test]
fn reapplying_a_delta_does_not_change_state() {
    let once = apply(&[], &[&[post(1), post(2)]]);
    let twice = apply(&once, &[&[post(1), post(2)]]);
    assert_eq!(once, twice, "merge must be idempotent");
}

#[test]
fn over_cap_drops_the_oldest_posts() {
    // A single delta may not exceed MAX_POSTS (validate_delta is fail-closed), so
    // posts arrive in more than one batch and the window trims across merges.
    let first: Vec<EnteiPost> = (0..(MAX_POSTS as u64)).map(post).collect();
    let second: Vec<EnteiPost> = (MAX_POSTS as u64..(MAX_POSTS as u64 + 25)).map(post).collect();
    let merged = apply(&[], &[&first, &second]);

    assert_eq!(merged.len(), MAX_POSTS);
    // Oldest 25 are gone; the newest survives at the head.
    assert_eq!(merged[0].id, format!("id-{:04}", MAX_POSTS as u64 + 24));
    assert!(!ids(&merged).contains(&"id-0000"));
    assert!(!ids(&merged).contains(&"id-0024"));
    assert!(ids(&merged).contains(&"id-0025"));
}

#[test]
fn same_id_with_different_body_picks_a_deterministic_winner() {
    let mut newer = post(7);
    newer.message = "edited".to_string();
    newer.created_at = 1_800_000_000;
    let original = post(7);

    let forward = apply(&[], &[&[original.clone()], &[newer.clone()]]);
    let backward = apply(&[], &[&[newer.clone()], &[original.clone()]]);

    assert_eq!(forward, backward);
    assert_eq!(forward.len(), 1);
    assert_eq!(forward[0].message, "edited", "higher created_at wins");
}

#[test]
fn empty_delta_is_accepted() {
    let merged = apply(&[], &[&[]]);
    assert!(merged.is_empty());
}

#[test]
fn posts_with_blank_ids_are_rejected() {
    let bad = EnteiPost {
        id: "   ".to_string(),
        author: "@x".to_string(),
        message: "nope".to_string(),
        created_at: 1,
    };
    let result = EnteiTimelineContract::update_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&Vec::<EnteiPost>::new()).unwrap()),
        vec![delta_of(&[bad])],
    );
    assert!(result.is_err(), "blank id must be rejected");
}

#[test]
fn single_post_object_delta_is_accepted() {
    // The client sends one post at a time as a bare JSON object.
    let delta = UpdateData::Delta(StateDelta::from(serde_json::to_vec(&post(1)).unwrap()));
    let out = EnteiTimelineContract::update_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&Vec::<EnteiPost>::new()).unwrap()),
        vec![delta],
    )
    .unwrap();
    let merged: Vec<EnteiPost> = serde_json::from_slice(out.unwrap_valid().as_ref()).unwrap();
    assert_eq!(merged.len(), 1);
}

#[test]
fn validate_state_rejects_duplicates_and_accepts_canonical_state() {
    let dup = vec![post(1), post(1)];
    let verdict = EnteiTimelineContract::validate_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&dup).unwrap()),
        Default::default(),
    )
    .unwrap();
    assert_eq!(
        verdict,
        freenet_stdlib::prelude::ValidateResult::Invalid,
        "duplicate ids are not a valid stored state"
    );

    let ok = apply(&[], &[&[post(1), post(2)]]);
    let verdict = EnteiTimelineContract::validate_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&ok).unwrap()),
        Default::default(),
    )
    .unwrap();
    assert_eq!(verdict, freenet_stdlib::prelude::ValidateResult::Valid);
}

#[test]
fn state_delta_is_empty_for_an_up_to_date_peer() {
    let state = apply(&[], &[&[post(1), post(2)]]);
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
    let peer_state = apply(&[], &[&[post(1)]]);
    let summary = EnteiTimelineContract::summarize_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&peer_state).unwrap()),
    )
    .unwrap();

    let full = apply(&[], &[&[post(1), post(2), post(3)]]);
    let delta = EnteiTimelineContract::get_state_delta(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&full).unwrap()),
        StateSummary::from(summary.into_bytes()),
    )
    .unwrap();
    let missing: Vec<EnteiPost> = serde_json::from_slice(delta.as_ref()).unwrap();
    assert_eq!(ids(&missing), vec!["id-0003", "id-0002"]);
}
