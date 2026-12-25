//! Unit tests for the timeline contract's merge algebra and identity checks.
//!
//! These call `ContractInterface` directly against in-memory states; they do not
//! need a WASM runtime.

use entei_freenet_contract::{
    author_id_for_keys, base58_encode, canonical_post_id, hex_encode, normalize_posts,
    post_signing_payload, EnteiPost, EnteiTimelineContract, AUTHOR_DOMAIN, MAX_AUTHOR_BYTES,
    MAX_HANDLE_BYTES, MAX_MESSAGE_BYTES, MAX_POSTS, MAX_PUBKEY_HEX_BYTES, MAX_SIG_HEX_BYTES,
    POST_DOMAIN, REQUIRED_ALGS,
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
fn unsigned(keys: &SigningKeySet, created_at: u64, handle: &str, message: &str) -> EnteiPost {
    let author = author_of(keys);
    let id = canonical_post_id(&author, created_at, message);
    EnteiPost {
        id,
        author,
        handle: handle.to_string(),
        message: message.to_string(),
        created_at,
        pubkey: hex_encode(&keys.verifying_keys().to_bytes()),
        sig: String::new(),
    }
}

fn sign(keys: &SigningKeySet, mut post: EnteiPost) -> EnteiPost {
    let payload = post_signing_payload(
        &post.id,
        post.created_at,
        &post.author,
        &post.handle,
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

/// A correctly signed post from the stable seed.
fn post(n: u64) -> EnteiPost {
    let keys = keyset(SEED_A);
    signed_with(&keys, 1_700_000_000_000 + n, "@yosia", &format!("post {n}"))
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

/// Try to apply one delta; `true` means it was rejected.
fn apply_rejects(bad: &EnteiPost) -> bool {
    EnteiTimelineContract::update_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&Vec::<EnteiPost>::new()).unwrap()),
        vec![delta_of(std::slice::from_ref(bad))],
    )
    .is_err()
}

fn ids(posts: &[EnteiPost]) -> Vec<&str> {
    posts.iter().map(|p| p.id.as_str()).collect()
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
fn canonical_post_id_commits_to_author_time_and_message() {
    let base = canonical_post_id("author", 1_700_000_000_000, "hello");
    // 32-byte blake3 → 64 lowercase hex chars.
    assert_eq!(base.len(), 64);
    assert_ne!(base, canonical_post_id("author2", 1_700_000_000_000, "hello"));
    assert_ne!(base, canonical_post_id("author", 1_700_000_000_001, "hello"));
    assert_ne!(base, canonical_post_id("author", 1_700_000_000_000, "hello!"));
}

#[test]
fn signing_payload_is_length_prefixed_and_deterministic() {
    let payload = post_signing_payload("id", 1, "author", "handle", "message");
    let mut expected: Vec<u8> = Vec::new();
    expected.extend_from_slice(&2u32.to_be_bytes());
    expected.extend_from_slice(b"id");
    expected.extend_from_slice(&1u64.to_be_bytes());
    expected.extend_from_slice(&6u32.to_be_bytes());
    expected.extend_from_slice(b"author");
    expected.extend_from_slice(&6u32.to_be_bytes());
    expected.extend_from_slice(b"handle");
    expected.extend_from_slice(&7u32.to_be_bytes());
    expected.extend_from_slice(b"message");
    assert_eq!(payload, expected);
    // A field boundary cannot be shifted: "ab"+"c" must differ from "a"+"bc".
    assert_ne!(
        post_signing_payload("x", 1, "ab", "c", "m"),
        post_signing_payload("x", 1, "a", "bc", "m")
    );
}

// ---------------------------------------------------------------------------
// Existing merge algebra (15 tests, now with signed posts)
// ---------------------------------------------------------------------------

#[test]
fn same_post_twice_is_deduped() {
    let merged = apply(&[], &[&[post(1)], &[post(1)]]);
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0].id, post(1).id);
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
    assert_eq!(
        ids(&forward),
        vec![
            post(4).id.as_str(),
            post(3).id.as_str(),
            post(2).id.as_str(),
            post(1).id.as_str()
        ]
    );
    assert_eq!(
        forward.iter().map(|p| p.created_at).collect::<Vec<_>>(),
        vec![
            1_700_000_000_004,
            1_700_000_000_003,
            1_700_000_000_002,
            1_700_000_000_001
        ]
    );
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
    assert_eq!(merged[0].id, post(MAX_POSTS as u64 + 24).id);
    assert!(!ids(&merged).contains(&post(0).id.as_str()));
    assert!(!ids(&merged).contains(&post(24).id.as_str()));
    assert!(ids(&merged).contains(&post(25).id.as_str()));
}

#[test]
fn same_id_with_different_body_picks_a_deterministic_winner() {
    // A valid post cannot carry two bodies under one canonical id (the id
    // commits to the message), but the merge algebra itself must still pick a
    // deterministic winner if such a pair ever reaches `normalize_posts`.
    let original = post(7);
    let mut newer = original.clone();
    newer.message = "edited".to_string();
    newer.created_at = 1_800_000_000_000;

    let forward = normalize_posts([original.clone(), newer.clone()]);
    let backward = normalize_posts([newer.clone(), original.clone()]);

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
    let mut bad = post(1);
    bad.id = "   ".to_string();
    assert!(apply_rejects(&bad), "blank id must be rejected");
}

/// The state count limit (`MAX_POSTS`) bounds how many posts a replica holds;
/// these caps bound how big each one may be, which is the other half of the
/// "no peer can inflate every replica's state" property.
#[test]
fn posts_over_the_byte_caps_are_rejected() {
    let keys = keyset(SEED_A);

    // Signed correctly (so the cap is what rejects it, not the signature).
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

    // The derived author is 43-44 chars, so an over-cap author cannot be
    // signed — it is rejected by the cap (and would fail the id check anyway).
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
    let merged = apply(&[], &[&[at_limit]]);
    assert_eq!(merged.len(), 1, "the caps are inclusive");
}

/// The caps are BYTE limits, so multibyte text fills them sooner. 120 Japanese
/// characters are 360 bytes and fit; 121 are 363 and do not.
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
    assert_eq!(apply(&[], &[&[fits]]).len(), 1);

    let overflows = signed_with(
        &keys,
        1_700_000_000_001,
        "@yosia",
        &"あ".repeat(MAX_MESSAGE_BYTES / 3 + 1),
    );
    assert!(overflows.message.len() > MAX_MESSAGE_BYTES);
    assert!(apply_rejects(&overflows), "a 363-byte message must be rejected");
}

/// A stored state carrying an oversized post is not valid state either, so a
/// node cannot be made to hold one by replaying a state that predates the cap.
#[test]
fn validate_state_rejects_an_oversized_stored_post() {
    let keys = keyset(SEED_A);
    let bad = signed_with(
        &keys,
        1_700_000_000_000,
        "@yosia",
        &"a".repeat(MAX_MESSAGE_BYTES + 1),
    );
    let verdict = EnteiTimelineContract::validate_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&[bad]).unwrap()),
        Default::default(),
    )
    .unwrap();
    assert_eq!(verdict, ValidateResult::Invalid);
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
        ValidateResult::Invalid,
        "duplicate ids are not a valid stored state"
    );

    let ok = apply(&[], &[&[post(1), post(2)]]);
    let verdict = EnteiTimelineContract::validate_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&ok).unwrap()),
        Default::default(),
    )
    .unwrap();
    assert_eq!(verdict, ValidateResult::Valid);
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
    // Post 1 is already in the peer's summary, so only 3 and 2 come back.
    let mut missing_ids: Vec<&str> = missing.iter().map(|p| p.id.as_str()).collect();
    missing_ids.sort_unstable();
    assert_eq!(missing_ids, vec![post(2).id.as_str(), post(3).id.as_str()]);
    assert_eq!(missing.len(), 2);
}

// ---------------------------------------------------------------------------
// Identity / signature rules (docs §10.3)
// ---------------------------------------------------------------------------

#[test]
fn a_properly_signed_post_is_valid_state() {
    let verdict = EnteiTimelineContract::validate_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&[post(1)]).unwrap()),
        Default::default(),
    )
    .unwrap();
    assert_eq!(verdict, ValidateResult::Valid);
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
    // A different but well-formed 64-hex id.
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
    assert!(
        apply_rejects(&tampered),
        "handle is inside the signed payload"
    );
}

#[test]
fn another_seed_cannot_claim_someone_elses_author() {
    let victim = keyset(SEED_A);
    let attacker = keyset(SEED_B);

    // The attacker signs with their own key but puts the victim's author id in
    // the post (and derives the id from that claimed author).
    let victim_author = author_of(&victim);
    let id = canonical_post_id(&victim_author, 1_700_000_000_000, "forged");
    let payload = post_signing_payload(
        &id,
        1_700_000_000_000,
        &victim_author,
        "@yosia",
        "forged",
    );
    let sig = attacker.sign(POST_DOMAIN, &payload).unwrap();
    let forged = EnteiPost {
        id,
        author: victim_author,
        handle: "@yosia".to_string(),
        message: "forged".to_string(),
        created_at: 1_700_000_000_000,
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
    // Even the real key owner cannot decouple author from pubkey: swapping the
    // author field to another identity id must fail rule 2.
    let keys = keyset(SEED_A);
    let mut post = post(1);
    post.author = author_of(&keyset(SEED_B));
    let payload = post_signing_payload(
        &post.id,
        post.created_at,
        &post.author,
        &post.handle,
        &post.message,
    );
    let sig = keys.sign(POST_DOMAIN, &payload).unwrap();
    post.sig = hex_encode(&sig.to_bytes());
    assert!(apply_rejects(&post));
}

#[test]
fn missing_pubkey_or_sig_is_rejected_as_the_old_wire_format() {
    // The pre-signature wire format (4 fields) must not decode at all.
    let legacy = serde_json::json!([{
        "id": post(1).id,
        "author": "@yosia",
        "message": "post 1",
        "created_at": 1_700_000_000_001u64,
    }]);
    let bytes = serde_json::to_vec(&legacy).unwrap();
    assert!(
        entei_freenet_contract::parse_posts(&bytes).is_err(),
        "a legacy post missing pubkey/sig/handle must not deserialize"
    );
    let result = EnteiTimelineContract::update_state(
        Parameters::from(vec![]),
        State::from(serde_json::to_vec(&Vec::<EnteiPost>::new()).unwrap()),
        vec![UpdateData::Delta(StateDelta::from(bytes))],
    );
    assert!(result.is_err(), "legacy delta must be rejected");

    // Empty-string placeholders are rejected too (structural checks).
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
    // Re-sign over a hand-picked id: the signature is valid for the payload,
    // but the id is not blake3(author ‖ created_at_be ‖ message).
    post.id = "not-the-canonical-id".to_string();
    let payload = post_signing_payload(
        &post.id,
        post.created_at,
        &post.author,
        &post.handle,
        &post.message,
    );
    let sig = keys.sign(POST_DOMAIN, &payload).unwrap();
    post.sig = hex_encode(&sig.to_bytes());
    assert!(apply_rejects(&post), "id must be the canonical blake3 hex");
}

#[test]
fn malformed_pubkey_or_sig_bytes_are_rejected() {
    let mut bad_pubkey = post(1);
    bad_pubkey.pubkey = "zz".repeat(20); // not hex
    assert!(apply_rejects(&bad_pubkey));

    let mut bad_sig = post(1);
    bad_sig.sig = "zz".repeat(20); // not hex
    assert!(apply_rejects(&bad_sig));

    // Well-formed hex that is not a canonical key-set encoding.
    let mut junk_pubkey = post(1);
    junk_pubkey.pubkey = "00".repeat(4);
    assert!(apply_rejects(&junk_pubkey));
}

#[test]
fn an_extra_signature_entry_is_rejected_by_verify_exact() {
    // `verify_exact` rejects any signature entry outside REQUIRED_ALGS. Build a
    // signature set carrying an extra (unknown-alg) entry on top of the valid
    // Ed25519 one and confirm the contract refuses it.
    let keys = keyset(SEED_A);
    let mut post = signed_with(&keys, 1_700_000_000_000, "@yosia", "hello");
    let valid = SignatureSet::from_bytes(&hex_to_bytes(&post.sig)).unwrap();
    // Tagged wire form: alg u16 BE | len u32 BE | bytes. Append an entry for an
    // alg that is not in REQUIRED_ALGS (0x0002 = ML-DSA-65 is known but not
    // required; its fixed length is 3,309 bytes — instead use a small unknown
    // signature-range id with an empty body? Unknown algs reject zero length.)
    let mut bytes = valid.to_bytes();
    // A second entry with alg 0x00ff (unregistered, signature range) and 1 byte
    // of opaque data — decode_set keeps unknown algorithms as opaque entries.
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

fn hex_to_bytes(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
        .collect()
}

#[test]
fn author_id_is_base58_of_key_set_id() {
    let keys = keyset(SEED_A);
    let verifying: VerifyingKeySet = keys.verifying_keys();
    let raw = key_set_id(AUTHOR_DOMAIN, &verifying).unwrap();
    assert_eq!(author_of(&keys), base58_encode(&raw));
    // 32 bytes → 43 or 44 base58 chars, inside MAX_AUTHOR_BYTES.
    let author = author_of(&keys);
    assert!(author.len() >= 43 && author.len() <= 44);
    assert!(author.len() <= MAX_AUTHOR_BYTES);
}

#[test]
fn print_new_instance_id() {
    use freenet_stdlib::prelude::{ContractCode, ContractInstanceId, Parameters};
    let wasm = include_bytes!("../wasm/entei_freenet_contract.wasm").to_vec();
    let code = ContractCode::from(wasm);
    for params in [b"".as_slice(), b"entei-timeline-v2".as_slice()] {
        let id = ContractInstanceId::from_params_and_code(Parameters::from(params.to_vec()), code.clone());
        println!("PARAMS={:?} ID={}", core::str::from_utf8(params).unwrap(), id);
    }
}
