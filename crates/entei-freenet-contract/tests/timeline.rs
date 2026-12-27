//! Unit tests for the daily timeline contract: post/reply/like records,
//! signature verification, tamper rejection, shape-only reply copies, UTC day
//! parameters, byte-only fail-closed limits, and delta determinism.
//!
//! These call `ContractInterface` directly against in-memory states; no WASM
//! runtime is needed.

use entei_freenet_contract::{
    author_id_for_keys, base58_encode, canonical_record_id, delete_is_authorized,
    effective_records, encode_state, hex_encode, is_valid_chunk_label, normalize_records,
    parse_state, record_digest, record_signing_payload, validate_delta, RecordKind,
    ReplyToCopy, TimelineRecord, TimelineState, AUTHOR_DOMAIN, OWNER_AUTHOR_ID,
    MAX_AUTHOR_BYTES, MAX_DECOMPRESSED_BYTES, MAX_HANDLE_BYTES, MAX_ID_BYTES, MAX_MESSAGE_BYTES,
    MAX_NAME_BYTES, MAX_PUBKEY_HEX_BYTES, MAX_SIG_HEX_BYTES, MAX_STATE_BYTES, RECORD_DOMAIN,
    REQUIRED_ALGS, SCHEMA_VERSION, STATE_MAGIC,
};
use entei_freenet_contract::EnteiTimelineContract;
use freenet_crypto::{SignatureSet, SigningKeySet, VerifyingKeySet};
use freenet_stdlib::prelude::{
    ContractError, ContractInterface, Parameters, State, StateDelta, StateSummary, UpdateData,
    ValidateResult,
};

const SEED_A: [u8; 32] = [0x11; 32];
const SEED_B: [u8; 32] = [0x22; 32];
const TEST_LABEL: &str = "2026-12-26 00:00:00.000";

fn keyset(seed: [u8; 32]) -> SigningKeySet {
    SigningKeySet::from_seed(&seed, REQUIRED_ALGS).expect("fixed seed must derive a key set")
}

fn author_of(keys: &SigningKeySet) -> String {
    author_id_for_keys(&keys.verifying_keys()).expect("author id must derive")
}

fn params(day: &str) -> Parameters<'static> {
    Parameters::from(day.as_bytes().to_vec())
}

fn empty_state() -> TimelineState {
    TimelineState::default()
}

fn state_of(records: Vec<TimelineRecord>) -> TimelineState {
    TimelineState {
        schema_version: SCHEMA_VERSION,
        records,
    }
}

fn canonical_hex_id(n: u64) -> String {
    format!("{n:064x}")
}

fn sample_copy(keys: &SigningKeySet, parent_id: &str) -> ReplyToCopy {
    ReplyToCopy {
        id: parent_id.to_string(),
        author: author_of(keys),
        name: "Parent Author".to_string(),
        handle: "@parent".to_string(),
        message: "parent message".to_string(),
        created_at: 1_700_000_000_000,
    }
}

/// Build an unsigned record with canonical id and pubkey, empty `sig`.
fn unsigned_record(
    keys: &SigningKeySet,
    kind: RecordKind,
    created_at: u64,
    name: &str,
    handle: &str,
    message: &str,
    parent: Option<&str>,
    reply_to_copy: Option<ReplyToCopy>,
) -> TimelineRecord {
    let author = author_of(keys);
    let parent_text = parent.unwrap_or("");
    let id = canonical_record_id(
        kind,
        &author,
        name,
        handle,
        message,
        created_at,
        parent_text,
        reply_to_copy.as_ref(),
    );
    TimelineRecord {
        id,
        kind,
        author,
        name: name.to_string(),
        handle: handle.to_string(),
        message: message.to_string(),
        created_at,
        parent: parent.map(str::to_string),
        reply_to_copy,
        pubkey: hex_encode(&keys.verifying_keys().to_bytes()),
        sig: String::new(),
    }
}

fn sign_record(keys: &SigningKeySet, mut record: TimelineRecord) -> TimelineRecord {
    let payload = record_signing_payload(&record);
    let sig = keys
        .sign(RECORD_DOMAIN, &payload)
        .expect("signing must succeed");
    record.sig = hex_encode(&sig.to_bytes());
    record
}

fn signed_post(keys: &SigningKeySet, created_at: u64, message: &str) -> TimelineRecord {
    let unsigned = unsigned_record(
        keys,
        RecordKind::Post,
        created_at,
        "Yosia",
        "@yosia",
        message,
        None,
        None,
    );
    sign_record(keys, unsigned)
}

fn signed_post_by(
    keys: &SigningKeySet,
    created_at: u64,
    name: &str,
    handle: &str,
    message: &str,
) -> TimelineRecord {
    let unsigned = unsigned_record(
        keys,
        RecordKind::Post,
        created_at,
        name,
        handle,
        message,
        None,
        None,
    );
    sign_record(keys, unsigned)
}

fn signed_reply(
    keys: &SigningKeySet,
    created_at: u64,
    message: &str,
    parent_id: &str,
    copy: ReplyToCopy,
) -> TimelineRecord {
    let unsigned = unsigned_record(
        keys,
        RecordKind::Reply,
        created_at,
        "Yosia",
        "@yosia",
        message,
        Some(parent_id),
        Some(copy),
    );
    sign_record(keys, unsigned)
}

fn signed_like(keys: &SigningKeySet, created_at: u64, parent_id: &str) -> TimelineRecord {
    let unsigned = unsigned_record(
        keys,
        RecordKind::Like,
        created_at,
        "Yosia",
        "@yosia",
        "like",
        Some(parent_id),
        None,
    );
    sign_record(keys, unsigned)
}

fn signed_delete(
    keys: &SigningKeySet,
    created_at: u64,
    target_id: &str,
) -> TimelineRecord {
    let unsigned = unsigned_record(
        keys,
        RecordKind::Delete,
        created_at,
        "Yosia",
        "@yosia",
        "delete",
        Some(target_id),
        None,
    );
    sign_record(keys, unsigned)
}

fn signed_purge(
    keys: &SigningKeySet,
    created_at: u64,
    delete_id: &str,
) -> TimelineRecord {
    let unsigned = unsigned_record(
        keys,
        RecordKind::Purge,
        created_at,
        "Yosia",
        "@yosia",
        "purge",
        Some(delete_id),
        None,
    );
    sign_record(keys, unsigned)
}

fn delta_of(state: &TimelineState) -> UpdateData<'static> {
    UpdateData::Delta(StateDelta::from(serde_json::to_vec(state).unwrap()))
}

fn try_apply_on(
    day: &str,
    state: &TimelineState,
    deltas: &[&TimelineState],
) -> Result<TimelineState, ContractError> {
    let mut data: Vec<UpdateData<'static>> = Vec::new();
    for delta in deltas {
        data.push(delta_of(delta));
    }
    let out = EnteiTimelineContract::update_state(
        params(day),
        State::from(serde_json::to_vec(state).unwrap()),
        data,
    )?;
    Ok(parse_state(out.unwrap_valid().as_ref()).unwrap())
}

fn try_apply(
    state: &TimelineState,
    deltas: &[&TimelineState],
) -> Result<TimelineState, ContractError> {
    try_apply_on(TEST_LABEL, state, deltas)
}

fn apply(state: &TimelineState, deltas: &[&TimelineState]) -> TimelineState {
    try_apply(state, deltas).expect("update_state should succeed")
}

fn apply_rejects(record: &TimelineRecord) -> bool {
    try_apply(&empty_state(), &[&state_of(vec![record.clone()])]).is_err()
}

fn validate_state_on(day: &str, state: &TimelineState) -> ValidateResult {
    EnteiTimelineContract::validate_state(
        params(day),
        State::from(serde_json::to_vec(state).unwrap()),
        Default::default(),
    )
    .unwrap()
}

fn validate_state_of(state: &TimelineState) -> ValidateResult {
    validate_state_on(TEST_LABEL, state)
}

fn hex_to_bytes(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
        .collect()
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
fn canonical_record_id_commits_to_every_signed_field() {
    let id = |kind, author, name, handle, message, created_at, parent, copy: Option<&ReplyToCopy>| {
        canonical_record_id(kind, author, name, handle, message, created_at, parent, copy)
    };
    let base = id(
        RecordKind::Post,
        "author",
        "Name",
        "@h",
        "hello",
        1_700_000_000_000,
        "",
        None,
    );
    assert_eq!(base.len(), MAX_ID_BYTES);
    assert!(base.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));

    assert_ne!(base, id(RecordKind::Post, "author", "Name", "@h", "hello", 1_700_000_000_001, "", None));
    assert_ne!(base, id(RecordKind::Post, "other", "Name", "@h", "hello", 1_700_000_000_000, "", None));
    assert_ne!(base, id(RecordKind::Post, "author", "Name", "@h", "other", 1_700_000_000_000, "", None));
    assert_ne!(base, id(RecordKind::Post, "author", "OtherName", "@h", "hello", 1_700_000_000_000, "", None));
    assert_ne!(base, id(RecordKind::Post, "author", "Name", "@other", "hello", 1_700_000_000_000, "", None));
    assert_ne!(
        base,
        id(RecordKind::Reply, "author", "Name", "@h", "hello", 1_700_000_000_000, "", None),
        "kind is committed"
    );

    let parent = canonical_hex_id(7);
    assert_ne!(
        id(RecordKind::Post, "author", "Name", "@h", "like", 1_700_000_000_000, &parent, None),
        id(RecordKind::Like, "author", "Name", "@h", "like", 1_700_000_000_000, &parent, None),
        "like id commits to kind and parent"
    );
    let parent8 = canonical_hex_id(8);
    assert_ne!(
        id(RecordKind::Like, "author", "Name", "@h", "like", 1_700_000_000_000, &parent, None),
        id(RecordKind::Like, "author", "Name", "@h", "like", 1_700_000_000_000, &parent8, None)
    );

    // reply_to_copy is committed to the id too.
    let copy_a = ReplyToCopy {
        id: parent.clone(),
        author: "pa".to_string(),
        name: "Parent".to_string(),
        handle: "@p".to_string(),
        message: "parent text".to_string(),
        created_at: 123,
    };
    let mut copy_b = copy_a.clone();
    copy_b.message = "different parent text".to_string();
    assert_ne!(
        id(RecordKind::Reply, "author", "Name", "@h", "reply", 100, &parent, Some(&copy_a)),
        id(RecordKind::Reply, "author", "Name", "@h", "reply", 100, &parent, Some(&copy_b)),
        "reply_to_copy is committed to the id"
    );
    // Same copy with/without whitespace/name changes also forks.
    let mut copy_c = copy_a.clone();
    copy_c.created_at = 124;
    assert_ne!(
        id(RecordKind::Reply, "author", "Name", "@h", "reply", 100, &parent, Some(&copy_a)),
        id(RecordKind::Reply, "author", "Name", "@h", "reply", 100, &parent, Some(&copy_c)),
    );
}

#[test]
fn author_id_is_base58_of_key_set_id() {
    let keys = keyset(SEED_A);
    let expected = base58_encode(
        &freenet_crypto::key_set_id(AUTHOR_DOMAIN, &keys.verifying_keys()).unwrap(),
    );
    assert_eq!(author_of(&keys), expected);
    let author = author_of(&keys);
    assert!(author.len() >= 43 && author.len() <= 44);
    assert!(author.len() <= MAX_AUTHOR_BYTES);
}

// ---------------------------------------------------------------------------
// State shape + happy paths
// ---------------------------------------------------------------------------

#[test]
fn signed_post_reply_and_like_are_valid_state() {
    let keys = keyset(SEED_A);
    let post = signed_post(&keys, 1_700_000_000_000, "hello world");
    let reply = signed_reply(
        &keys,
        1_700_000_000_100,
        "a reply",
        &post.id,
        sample_copy(&keys, &post.id),
    );
    let like_post = signed_like(&keys, 1_700_000_000_200, &post.id);
    let like_reply = signed_like(&keys, 1_700_000_000_300, &reply.id);
    let state = state_of(vec![post, reply, like_post, like_reply]);
    assert_eq!(validate_state_of(&state), ValidateResult::Valid);
    let merged = apply(&empty_state(), &[&state]);
    assert_eq!(merged.records.len(), 4);
}

#[test]
fn state_json_matches_the_documented_wire_shape() {
    let keys = keyset(SEED_A);
    let post = signed_post(&keys, 1_700_000_000_000, "hello");
    let reply = signed_reply(
        &keys,
        1_700_000_000_100,
        "hi",
        &post.id,
        sample_copy(&keys, &post.id),
    );
    let like = signed_like(&keys, 1_700_000_000_200, &post.id);
    let value = serde_json::to_value(state_of(vec![post, reply, like])).unwrap();
    assert_eq!(value["schema_version"], 1);
    let records = value["records"].as_array().unwrap();
    assert_eq!(records[0]["kind"], "post");
    assert!(records[0]["parent"].is_null());
    assert!(records[0]["reply_to_copy"].is_null());
    assert_eq!(records[1]["kind"], "reply");
    assert_eq!(records[1]["reply_to_copy"]["id"], records[0]["id"]);
    assert_eq!(records[2]["kind"], "like");
    assert_eq!(records[2]["message"], "like");
    for record in records {
        for field in [
            "id",
            "kind",
            "author",
            "name",
            "handle",
            "message",
            "created_at",
            "parent",
            "reply_to_copy",
            "pubkey",
            "sig",
        ] {
            assert!(record.get(field).is_some(), "missing field {field}");
        }
    }
}

#[test]
fn empty_state_is_valid_and_defaults_to_schema_one() {
    assert_eq!(validate_state_of(&empty_state()), ValidateResult::Valid);
    let parsed = entei_freenet_contract::parse_state(b"").unwrap();
    assert_eq!(parsed.schema_version, SCHEMA_VERSION);
    assert!(parsed.records.is_empty());
    // Minimal JSON without schema_version defaults to 1.
    let parsed: TimelineState = serde_json::from_str(r#"{"records":[]}"#).unwrap();
    assert_eq!(parsed.schema_version, 1);
}

#[test]
fn past_timestamps_are_accepted_because_the_contract_has_no_clock() {
    // Client responsibility: only top-level posts for "today" go into today's
    // contract. The contract itself accepts an old created_at on any day.
    let keys = keyset(SEED_A);
    let ancient = signed_post(&keys, 1_000_000_000_000, "from the past");
    let state = state_of(vec![ancient]);
    assert_eq!(validate_state_on("2026-12-26 00:00:00.000", &state), ValidateResult::Valid);
    assert!(try_apply_on("2026-12-26 00:00:00.000", &empty_state(), &[&state]).is_ok());
}

// ---------------------------------------------------------------------------
// Signature verification and tamper rejection
// ---------------------------------------------------------------------------

#[test]
fn tampering_with_any_signed_field_is_rejected() {
    let keys = keyset(SEED_A);
    let base = signed_post(&keys, 1_700_000_000_000, "original message");

    let mut t = base.clone();
    t.message = "tampered message".to_string();
    assert!(apply_rejects(&t), "edited message");

    let mut t = base.clone();
    t.id = "0".repeat(64);
    assert!(apply_rejects(&t), "non-canonical id");

    let mut t = base.clone();
    t.author = author_of(&keyset(SEED_B));
    assert!(apply_rejects(&t), "swapped author");

    let mut t = base.clone();
    t.name = "Someone Else".to_string();
    assert!(apply_rejects(&t), "name is signed");

    let mut t = base.clone();
    t.handle = "@someone_else".to_string();
    assert!(apply_rejects(&t), "handle is signed");

    let mut t = base.clone();
    t.created_at += 1;
    assert!(apply_rejects(&t), "created_at is signed and in id");

    let mut t = base.clone();
    t.kind = RecordKind::Reply;
    assert!(apply_rejects(&t), "kind is signed and in id");
}

#[test]
fn tampering_with_a_reply_parent_or_copy_is_rejected() {
    let keys = keyset(SEED_A);
    let parent_a = signed_post(&keys, 1_700_000_000_000, "parent a");
    let parent_b = signed_post(&keys, 1_700_000_000_001, "parent b");
    let base = signed_reply(
        &keys,
        1_700_000_000_100,
        "reply body",
        &parent_a.id,
        sample_copy(&keys, &parent_a.id),
    );

    let mut t = base.clone();
    t.parent = Some(parent_b.id.clone());
    assert!(apply_rejects(&t), "re-parented reply");

    let mut t = base.clone();
    if let Some(copy) = t.reply_to_copy.as_mut() {
        copy.message = "forged parent text".to_string();
    }
    assert!(apply_rejects(&t), "tampered reply_to_copy");

    let mut t = base.clone();
    t.reply_to_copy = None;
    assert!(apply_rejects(&t), "reply without copy");
}

#[test]
fn another_seed_cannot_claim_someone_elses_author() {
    let victim = keyset(SEED_A);
    let attacker = keyset(SEED_B);
    let mut forged = signed_post(&attacker, 1_700_000_000_000, "forged");
    forged.author = author_of(&victim);
    forged.id = canonical_record_id(
        forged.kind,
        &forged.author,
        &forged.name,
        &forged.handle,
        &forged.message,
        forged.created_at,
        "",
        None,
    );
    assert!(apply_rejects(&forged));
}

#[test]
fn a_valid_signature_over_a_wrong_author_id_is_rejected() {
    let keys = keyset(SEED_A);
    let other = author_of(&keyset(SEED_B));
    let mut unsigned = unsigned_record(
        &keys,
        RecordKind::Post,
        1_700_000_000_000,
        "Yosia",
        "@yosia",
        "hello",
        None,
        None,
    );
    unsigned.author = other;
    unsigned.id = canonical_record_id(
        unsigned.kind,
        &unsigned.author,
        &unsigned.name,
        &unsigned.handle,
        &unsigned.message,
        unsigned.created_at,
        "",
        None,
    );
    let signed = sign_record(&keys, unsigned);
    assert!(apply_rejects(&signed), "author must be derived from pubkey");
}

#[test]
fn missing_or_malformed_pubkey_or_sig_is_rejected() {
    let keys = keyset(SEED_A);
    let base = signed_post(&keys, 1_700_000_000_000, "hello");

    let mut t = base.clone();
    t.pubkey = String::new();
    assert!(apply_rejects(&t));

    let mut t = base.clone();
    t.sig = String::new();
    assert!(apply_rejects(&t));

    let mut t = base.clone();
    t.pubkey = "zz".to_string();
    assert!(apply_rejects(&t));

    let mut t = base.clone();
    t.sig = "zz".to_string();
    assert!(apply_rejects(&t));

    let mut t = base.clone();
    t.sig.push('0');
    assert!(apply_rejects(&t), "odd/extra hex sig must fail canonical decode");
}

#[test]
fn an_extra_signature_entry_is_rejected() {
    let keys_a = keyset(SEED_A);
    let keys_b = keyset(SEED_B);
    let mut record = unsigned_record(
        &keys_a,
        RecordKind::Post,
        1_700_000_000_000,
        "Yosia",
        "@yosia",
        "hello",
        None,
        None,
    );
    let payload = record_signing_payload(&record);
    let sig_a = keys_a.sign(RECORD_DOMAIN, &payload).unwrap();
    let sig_b = keys_b.sign(RECORD_DOMAIN, &payload).unwrap();
    // A second Ed25519 entry is rejected by SignatureSet itself (no duplicate alg).
    let mut bytes = sig_a.to_bytes();
    bytes.extend_from_slice(&sig_b.to_bytes());
    assert!(SignatureSet::from_bytes(&bytes).is_err());
    // Appending extra hex bytes to a valid sig fails canonical decode/verify.
    let mut extra_hex = hex_encode(&sig_a.to_bytes());
    extra_hex.push_str("00");
    record.sig = extra_hex;
    assert!(apply_rejects(&record));
}

// ---------------------------------------------------------------------------
// Kind shapes and reply_to_copy
// ---------------------------------------------------------------------------

#[test]
fn post_must_not_have_a_parent_or_copy() {
    let keys = keyset(SEED_A);
    let parent = canonical_hex_id(1);

    let with_parent = sign_record(
        &keys,
        unsigned_record(
            &keys,
            RecordKind::Post,
            100,
            "Yosia",
            "@yosia",
            "post",
            Some(&parent),
            None,
        ),
    );
    assert!(apply_rejects(&with_parent));

    let with_copy = sign_record(
        &keys,
        unsigned_record(
            &keys,
            RecordKind::Post,
            100,
            "Yosia",
            "@yosia",
            "post",
            None,
            Some(sample_copy(&keys, &parent)),
        ),
    );
    assert!(apply_rejects(&with_copy));
}

#[test]
fn reply_requires_parent_and_well_formed_copy() {
    let keys = keyset(SEED_A);
    let parent = canonical_hex_id(1);

    let no_copy = sign_record(
        &keys,
        unsigned_record(
            &keys,
            RecordKind::Reply,
            100,
            "Yosia",
            "@yosia",
            "reply",
            Some(&parent),
            None,
        ),
    );
    assert!(apply_rejects(&no_copy));

    let no_parent = sign_record(
        &keys,
        unsigned_record(
            &keys,
            RecordKind::Reply,
            100,
            "Yosia",
            "@yosia",
            "reply",
            None,
            Some(sample_copy(&keys, &parent)),
        ),
    );
    assert!(apply_rejects(&no_parent));

    let malformed_parent = sign_record(
        &keys,
        unsigned_record(
            &keys,
            RecordKind::Reply,
            100,
            "Yosia",
            "@yosia",
            "reply",
            Some("not-an-id"),
            Some(sample_copy(&keys, &parent)),
        ),
    );
    assert!(apply_rejects(&malformed_parent));

    // Self-parent: a valid reply whose parent is rewritten to its own id.
    let good = signed_reply(
        &keys,
        100,
        "reply",
        &parent,
        sample_copy(&keys, &parent),
    );
    let mut self_parent = good;
    self_parent.parent = Some(self_parent.id.clone());
    assert!(apply_rejects(&self_parent));
}

#[test]
fn reply_to_copy_is_shape_validated_only_besides_id_matching_parent() {
    let keys = keyset(SEED_A);
    let parent = canonical_hex_id(42);

    // Copy.id MUST equal parent, but the snapshot's other fields are not looked
    // up against a real parent record (which may live in another chunk).
    let mut copy = sample_copy(&keys, &parent);
    copy.author = author_of(&keyset(SEED_B));
    copy.name = "Totally Different".to_string();
    copy.handle = "@elsewhere".to_string();
    copy.message = "snapshot of a parent on another day".to_string();
    copy.created_at = 999;
    let reply = signed_reply(&keys, 100, "reply", &parent, copy);
    assert_eq!(
        validate_state_of(&state_of(vec![reply.clone()])),
        ValidateResult::Valid
    );
    assert!(try_apply(&empty_state(), &[&state_of(vec![reply])]).is_ok());

    // A copy whose id differs from parent is Invalid.
    let mut mismatch = sample_copy(&keys, &parent);
    mismatch.id = canonical_hex_id(99);
    let bad = signed_reply(&keys, 101, "reply", &parent, mismatch);
    assert!(apply_rejects(&bad), "copy.id must equal parent");
}

#[test]
fn malformed_reply_to_copy_fields_are_rejected() {
    let keys = keyset(SEED_A);
    let parent = canonical_hex_id(42);

    let cases: Vec<(&str, ReplyToCopy)> = vec![
        ("bad id", {
            let mut c = sample_copy(&keys, &parent);
            c.id = "zz".to_string();
            c
        }),
        ("short id", {
            let mut c = sample_copy(&keys, &parent);
            c.id = "abc".to_string();
            c
        }),
        ("empty author", {
            let mut c = sample_copy(&keys, &parent);
            c.author = String::new();
            c
        }),
        ("oversized author", {
            let mut c = sample_copy(&keys, &parent);
            c.author = "a".repeat(MAX_AUTHOR_BYTES + 1);
            c
        }),
        ("empty name", {
            let mut c = sample_copy(&keys, &parent);
            c.name = String::new();
            c
        }),
        ("oversized name", {
            let mut c = sample_copy(&keys, &parent);
            c.name = "n".repeat(MAX_NAME_BYTES + 1);
            c
        }),
        ("empty handle", {
            let mut c = sample_copy(&keys, &parent);
            c.handle = String::new();
            c
        }),
        ("oversized handle", {
            let mut c = sample_copy(&keys, &parent);
            c.handle = "h".repeat(MAX_HANDLE_BYTES + 1);
            c
        }),
        ("empty message", {
            let mut c = sample_copy(&keys, &parent);
            c.message = String::new();
            c
        }),
        ("oversized message", {
            let mut c = sample_copy(&keys, &parent);
            c.message = "m".repeat(MAX_MESSAGE_BYTES + 1);
            c
        }),
    ];
    for (label, copy) in cases {
        let reply = signed_reply(&keys, 100, "reply", &parent, copy);
        assert!(apply_rejects(&reply), "case {label} must be rejected");
    }
}

#[test]
fn like_requires_parent_fixed_message_and_no_copy() {
    let keys = keyset(SEED_A);
    let parent = canonical_hex_id(7);

    let good = signed_like(&keys, 100, &parent);
    assert!(try_apply(&empty_state(), &[&state_of(vec![good])]).is_ok());

    let wrong_message = sign_record(
        &keys,
        unsigned_record(
            &keys,
            RecordKind::Like,
            100,
            "Yosia",
            "@yosia",
            "love",
            Some(&parent),
            None,
        ),
    );
    assert!(apply_rejects(&wrong_message));

    let no_parent = sign_record(
        &keys,
        unsigned_record(
            &keys,
            RecordKind::Like,
            100,
            "Yosia",
            "@yosia",
            "like",
            None,
            None,
        ),
    );
    assert!(apply_rejects(&no_parent));

    let with_copy = sign_record(
        &keys,
        unsigned_record(
            &keys,
            RecordKind::Like,
            100,
            "Yosia",
            "@yosia",
            "like",
            Some(&parent),
            Some(sample_copy(&keys, &parent)),
        ),
    );
    assert!(apply_rejects(&with_copy));

    let malformed_parent = sign_record(
        &keys,
        unsigned_record(
            &keys,
            RecordKind::Like,
            100,
            "Yosia",
            "@yosia",
            "like",
            Some("nope"),
            None,
        ),
    );
    assert!(apply_rejects(&malformed_parent));
}

#[test]
fn empty_string_parent_on_a_post_normalizes_to_none() {
    let keys = keyset(SEED_A);
    let mut post = signed_post(&keys, 100, "post");
    // Simulate the `Some("")` spelling of "no parent"; must stay valid.
    post.parent = Some(String::new());
    let state = state_of(vec![post]);
    assert_eq!(validate_state_of(&state), ValidateResult::Valid);
    let merged = apply(&empty_state(), &[&state]);
    assert_eq!(merged.records[0].parent, None);
}

// ---------------------------------------------------------------------------
// Byte caps
// ---------------------------------------------------------------------------

#[test]
fn record_byte_caps_count_utf8_bytes_not_characters() {
    let keys = keyset(SEED_A);

    // Exactly at the caps: accepted.
    let at_message = signed_post(&keys, 100, &"a".repeat(MAX_MESSAGE_BYTES));
    assert!(try_apply(&empty_state(), &[&state_of(vec![at_message])]).is_ok());

    let at_name = signed_post_by(&keys, 100, &"n".repeat(MAX_NAME_BYTES), "@yosia", "hi");
    assert!(try_apply(&empty_state(), &[&state_of(vec![at_name])]).is_ok());

    let at_handle = signed_post_by(&keys, 102, "Yosia", &"h".repeat(MAX_HANDLE_BYTES), "hi");
    assert!(try_apply(&empty_state(), &[&state_of(vec![at_handle])]).is_ok());

    // Over the caps: rejected.
    let over_message = signed_post(&keys, 100, &"a".repeat(MAX_MESSAGE_BYTES + 1));
    assert!(apply_rejects(&over_message));

    let over_name = signed_post_by(&keys, 100, &"n".repeat(MAX_NAME_BYTES + 1), "@yosia", "hi");
    assert!(apply_rejects(&over_name));

    let over_handle = signed_post_by(&keys, 102, "Yosia", &"h".repeat(MAX_HANDLE_BYTES + 1), "hi");
    assert!(apply_rejects(&over_handle));

    // 120 three-byte chars = 360 bytes → accepted; 121 = 363 bytes → rejected.
    let three_bytes = "あ".repeat(120);
    assert_eq!(three_bytes.len(), MAX_MESSAGE_BYTES);
    let ok_multi = signed_post(&keys, 200, &three_bytes);
    assert!(try_apply(&empty_state(), &[&state_of(vec![ok_multi])]).is_ok());
    let bad_multi = signed_post(&keys, 200, &"あ".repeat(121));
    assert!(apply_rejects(&bad_multi));
}

#[test]
fn blank_required_fields_are_rejected() {
    let keys = keyset(SEED_A);
    let base = signed_post(&keys, 100, "hello");

    let mut t = base.clone();
    t.message = String::new();
    assert!(apply_rejects(&t));

    let mut t = base.clone();
    t.name = "   ".to_string();
    assert!(apply_rejects(&t));

    let mut t = base.clone();
    t.handle = "   ".to_string();
    assert!(apply_rejects(&t));

    let mut t = base.clone();
    t.author = String::new();
    assert!(apply_rejects(&t));

    assert!(MAX_PUBKEY_HEX_BYTES > 0 && MAX_SIG_HEX_BYTES > 0);
}

fn validate_state_bytes(bytes: Vec<u8>) -> ValidateResult {
    EnteiTimelineContract::validate_state(
        params(TEST_LABEL),
        State::from(bytes),
        Default::default(),
    )
    .unwrap()
}

fn update_state_bytes(state_bytes: Vec<u8>, delta_bytes: Option<Vec<u8>>) -> Result<Vec<u8>, ContractError> {
    let data = match delta_bytes {
        Some(d) => vec![UpdateData::Delta(StateDelta::from(d))],
        None => vec![],
    };
    EnteiTimelineContract::update_state(
        params(TEST_LABEL),
        State::from(state_bytes),
        data,
    )
    .map(|m| m.unwrap_valid().as_ref().to_vec())
}

#[test]
fn stored_eb1_state_over_10_mib_is_rejected_fail_closed() {
    // EB1 magic + payload that pushes the stored byte count over 10 MiB.
    let mut oversize = STATE_MAGIC.to_vec();
    oversize.extend_from_slice(&vec![0u8; MAX_STATE_BYTES]);
    assert!(oversize.len() > MAX_STATE_BYTES);
    assert_eq!(validate_state_bytes(oversize.clone()), ValidateResult::Invalid);
    assert!(matches!(
        update_state_bytes(oversize.clone(), None).unwrap_err(),
        ContractError::InvalidState
    ));
    assert!(matches!(
        validate_delta(&oversize).unwrap_err(),
        ContractError::InvalidDelta
    ));
    // Same via a delta wrapped in an update message.
    let err = EnteiTimelineContract::update_state(
        params(TEST_LABEL),
        State::from(serde_json::to_vec(&empty_state()).unwrap()),
        vec![UpdateData::Delta(StateDelta::from(oversize))],
    )
    .unwrap_err();
    assert!(matches!(err, ContractError::InvalidDelta));
}

#[test]
fn encode_state_compressed_over_10_mib_fails_closed() {
    // High-entropy printable text (62-char alphabet, no JSON escapes) that
    // brotli cannot compress below 10 MiB.
    const ALPHABET: &[u8; 62] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let len = 18 * 1024 * 1024;
    let mut text = Vec::with_capacity(len);
    let mut x: u64 = 0x0123_4567_89ab_cdef;
    for _ in 0..len {
        x = x
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        text.push(ALPHABET[((x >> 33) as usize) % ALPHABET.len()]);
    }
    let text = String::from_utf8(text).unwrap();
    let record = TimelineRecord {
        id: "0".repeat(MAX_ID_BYTES),
        kind: RecordKind::Post,
        author: "a".to_string(),
        name: "n".to_string(),
        handle: "@h".to_string(),
        message: text,
        created_at: 0,
        parent: None,
        reply_to_copy: None,
        pubkey: String::new(),
        sig: String::new(),
    };
    let state = state_of(vec![record]);
    assert!(serde_json::to_vec(&state).unwrap().len() < MAX_DECOMPRESSED_BYTES);
    assert!(matches!(encode_state(&state).unwrap_err(), ContractError::InvalidState));
}

#[test]
fn decompressed_state_over_128_mib_is_rejected_fail_closed() {
    assert_eq!(MAX_DECOMPRESSED_BYTES, 128 * 1024 * 1024);
    // Compression bomb: ~128 MiB of spaces compresses to a few KiB (well under
    // the wasmtime 256 MiB memory ceiling).
    let huge = vec![b' '; MAX_DECOMPRESSED_BYTES + 4096];
    let mut brotli_params = brotli::enc::BrotliEncoderParams::default();
    brotli_params.quality = 1;
    brotli_params.lgwin = 22;
    let mut compressed = Vec::new();
    let mut input: &[u8] = &huge;
    brotli::BrotliCompress(&mut input, &mut compressed, &brotli_params).unwrap();
    let mut stored = STATE_MAGIC.to_vec();
    stored.extend_from_slice(&compressed);
    assert!(
        stored.len() < MAX_STATE_BYTES,
        "bomb must fit the stored 10 MiB cap: {}",
        stored.len()
    );
    assert_eq!(validate_state_bytes(stored.clone()), ValidateResult::Invalid);
    assert!(matches!(
        update_state_bytes(stored.clone(), None).unwrap_err(),
        ContractError::InvalidState
    ));
    assert!(matches!(
        validate_delta(&stored).unwrap_err(),
        ContractError::InvalidDelta
    ));
}

#[test]
fn legacy_json_over_10_mib_is_rejected_fail_closed() {
    let mut huge = vec![b' '; MAX_STATE_BYTES + 1];
    huge[0] = b'{';
    assert_eq!(validate_state_bytes(huge.clone()), ValidateResult::Invalid);
    assert!(matches!(
        update_state_bytes(huge.clone(), None).unwrap_err(),
        ContractError::InvalidState
    ));
    assert!(matches!(
        validate_delta(&huge).unwrap_err(),
        ContractError::InvalidDelta
    ));
}

#[test]
fn state_is_stored_as_eb2_brotli_blocks_and_round_trips() {
    let keys = keyset(SEED_A);
    let post = signed_post(&keys, 100, &"repeat ".repeat(40));
    // A compressed EB2 delta (what the plugin sends): its blocks are appended
    // verbatim to the stored state.
    let delta_bytes = encode_state(&state_of(vec![post.clone()])).unwrap();
    assert!(delta_bytes.starts_with(STATE_MAGIC));
    let stored = update_state_bytes(serde_json::to_vec(&empty_state()).unwrap(), Some(delta_bytes.clone())).unwrap();
    assert!(
        stored.starts_with(STATE_MAGIC),
        "stored state must begin with EB2 magic"
    );
    assert_ne!(stored[0], b'{');
    // The delta's block bytes appear VERBATIM inside the stored state (the
    // contract appended them without re-compressing).
    assert!(stored
        .windows(delta_bytes.len() - 7)
        .any(|w| w == &delta_bytes[7..]));
    let decoded = parse_state(&stored).unwrap();
    assert_eq!(decoded.schema_version, SCHEMA_VERSION);
    assert_eq!(decoded.records, vec![post.clone()]);
    assert_eq!(validate_state_bytes(stored.clone()), ValidateResult::Valid);
    // Compressed form is smaller than its JSON for repetitive content.
    assert!(stored.len() < serde_json::to_vec(&decoded).unwrap().len());
    // Deltas returned by get_state_delta are EB2 blocks too and decode back.
    let delta_bytes = delta_from(&state_of(vec![post.clone()]), &summary_of(&empty_state()));
    assert!(delta_bytes.starts_with(STATE_MAGIC));
    assert_eq!(parse_state(&delta_bytes).unwrap().records, vec![post]);
}

#[test]
fn compressed_encoding_is_deterministic() {
    let keys = keyset(SEED_A);
    let post = signed_post(&keys, 100, &"repeat ".repeat(40));
    let other = signed_post(&keys, 200, "second");
    let state = state_of(vec![post.clone(), other.clone()]);
    assert_eq!(encode_state(&state).unwrap(), encode_state(&state).unwrap());

    // Different arrival orders yield byte-identical stored state: the encoder
    // sorts records canonically before splitting, and blocks are sorted by hash.
    let s1 = state_of(vec![post.clone(), other.clone()]);
    let s2 = state_of(vec![other, post.clone()]);
    let out1 = update_state_bytes(vec![], Some(encode_state(&s1).unwrap())).unwrap();
    let out2 = update_state_bytes(vec![], Some(encode_state(&s2).unwrap())).unwrap();
    assert_eq!(out1, out2);

    // Two peers absorbing the same compressed deltas in opposite order end up
    // byte-identical.
    let d1 = encode_state(&state_of(vec![post.clone()])).unwrap();
    let d2 = encode_state(&state_of(vec![signed_post(&keys, 300, "third")])).unwrap();
    let peer_a = update_state_bytes(vec![], Some(d1.clone())).unwrap();
    let peer_a = update_state_bytes(peer_a, Some(d2.clone())).unwrap();
    let peer_b = update_state_bytes(vec![], Some(d2)).unwrap();
    let peer_b = update_state_bytes(peer_b, Some(d1)).unwrap();
    assert_eq!(peer_a, peer_b);
    // Replaying an already-absorbed delta is a byte-identical no-op.
    let replay = update_state_bytes(peer_a.clone(), Some(encode_state(&state_of(vec![post])).unwrap())).unwrap();
    assert_eq!(replay, peer_a);
}

#[test]
fn legacy_uncompressed_json_state_and_delta_are_accepted() {
    let keys = keyset(SEED_A);
    let post = signed_post(&keys, 100, "legacy");
    let legacy = serde_json::to_vec(&state_of(vec![post.clone()])).unwrap();
    assert_eq!(legacy[0], b'{');

    // Plain JSON state is valid input.
    assert_eq!(validate_state_bytes(legacy.clone()), ValidateResult::Valid);
    assert_eq!(validate_delta(&legacy).unwrap().records, vec![post.clone()]);

    // Plain JSON state as the base state of update_state; output becomes EB1.
    let out =
        update_state_bytes(legacy.clone(), Some(serde_json::to_vec(&empty_state()).unwrap()))
            .unwrap();
    assert!(out.starts_with(STATE_MAGIC));
    assert_eq!(parse_state(&out).unwrap().records, vec![post.clone()]);

    // Leading whitespace before `{` is still legacy JSON.
    let padded = format!(" \n\t{}", String::from_utf8(legacy).unwrap());
    assert!(parse_state(padded.as_bytes()).is_ok());

    // `null` legacy state means empty state.
    assert_eq!(
        validate_state_bytes(b"null".to_vec()),
        ValidateResult::Valid
    );
    assert!(parse_state(b"null").unwrap().records.is_empty());
    assert!(parse_state(b"  null \n").unwrap().records.is_empty());
}

#[test]
fn corrupt_or_unknown_state_encoding_is_rejected() {
    let keys = keyset(SEED_A);
    let valid_state = state_of(vec![signed_post(&keys, 100, "hello")]);
    let stored = encode_state(&valid_state).unwrap();
    let mut truncated = stored.clone();
    truncated.pop();
    truncated.pop();

    let cases: Vec<Vec<u8>> = vec![
        b"xyz".to_vec(),
        b"EB1".to_vec(),
        b"EB1not-brotli".to_vec(),
        b"EB2abc".to_vec(),
        vec![0u8; 16],
        truncated,
    ];
    for bytes in cases {
        assert_eq!(
            validate_state_bytes(bytes.clone()),
            ValidateResult::Invalid,
            "validate_state must reject corrupt bytes"
        );
        assert!(matches!(
            update_state_bytes(bytes.clone(), None).unwrap_err(),
            ContractError::InvalidState
        ));
        assert!(matches!(
            validate_delta(&bytes).unwrap_err(),
            ContractError::InvalidDelta
        ));
    }
}

#[test]
fn there_is_no_record_count_cap_only_the_byte_cap() {
    // The old contract stopped at 200 posts. Now only bytes bound the state,
    // so 250 signed records in one delta are accepted.
    let keys = keyset(SEED_A);
    let records: Vec<TimelineRecord> = (0..250u64)
        .map(|n| signed_post(&keys, 1_700_000_000_000 + n, &format!("post {n}")))
        .collect();
    let delta = state_of(records);
    assert!(serde_json::to_vec(&delta).unwrap().len() < MAX_STATE_BYTES);
    let merged = apply(&empty_state(), &[&delta]);
    assert_eq!(merged.records.len(), 250);
    assert_eq!(validate_state_of(&merged), ValidateResult::Valid);
}

#[test]
fn state_cap_is_the_contracts_10_mib_operational_limit() {
    // Operational cap for this contract (below Freenet's 50 MiB ceiling).
    assert_eq!(MAX_STATE_BYTES, 10 * 1024 * 1024);
}

#[test]
fn update_state_rejects_duplicate_ids_in_the_existing_state() {
    let keys = keyset(SEED_A);
    let post = signed_post(&keys, 100, "hello");
    // Identical duplicate: must be rejected, not silently collapsed.
    let base = serde_json::to_vec(&state_of(vec![post.clone(), post.clone()])).unwrap();
    let delta = delta_of(&state_of(vec![signed_post(&keys, 200, "new")]));
    let err = EnteiTimelineContract::update_state(
        params(TEST_LABEL),
        State::from(base),
        vec![delta],
    )
    .unwrap_err();
    assert!(matches!(err, ContractError::InvalidState));

    // Same id, different signed body: also rejected.
    let mut other = signed_post(&keys, 101, "different");
    other.id = post.id.clone();
    let base = serde_json::to_vec(&state_of(vec![post, other])).unwrap();
    let err = EnteiTimelineContract::update_state(
        params(TEST_LABEL),
        State::from(base),
        vec![],
    )
    .unwrap_err();
    assert!(matches!(err, ContractError::InvalidState));
}

#[test]
fn empty_string_parent_replay_is_idempotent() {
    let keys = keyset(SEED_A);
    let post = signed_post(&keys, 100, "post");
    let base = apply(&empty_state(), &[&state_of(vec![post.clone()])]);
    assert_eq!(base.records[0].parent, None);

    // The same signed post spelled with `parent: Some("")` replays as a no-op.
    let mut respelled = post.clone();
    respelled.parent = Some(String::new());
    let merged = apply(&base, &[&state_of(vec![respelled])]);
    assert_eq!(merged, base);

    // And an existing state storing `parent: Some("")` merges cleanly too.
    let raw_existing = serde_json::to_vec(&state_of(vec![{
        let mut r = post.clone();
        r.parent = Some(String::new());
        r
    }]))
    .unwrap();
    let out = update_state_bytes(
        raw_existing,
        Some(serde_json::to_vec(&state_of(vec![post])).unwrap()),
    )
    .unwrap();
    let decoded = parse_state(&out).unwrap();
    assert_eq!(decoded.records.len(), 1);
    assert_eq!(decoded.records[0].parent, None);
}

// ---------------------------------------------------------------------------
// Schema version, duplicates, replay, ordering
// ---------------------------------------------------------------------------

#[test]
fn wrong_schema_version_is_rejected() {
    let keys = keyset(SEED_A);
    let state = TimelineState {
        schema_version: 2,
        records: vec![signed_post(&keys, 100, "hello")],
    };
    assert_eq!(validate_state_of(&state), ValidateResult::Invalid);
    assert!(matches!(
        try_apply(&empty_state(), &[&state]).unwrap_err(),
        ContractError::InvalidDelta
    ));
    // Wrong schema_version in the existing state passed to update_state.
    let mut data = Vec::new();
    data.push(delta_of(&state_of(vec![signed_post(&keys, 200, "ok")])));
    let err = EnteiTimelineContract::update_state(
        params(TEST_LABEL),
        State::from(serde_json::to_vec(&state).unwrap()),
        data,
    )
    .unwrap_err();
    assert!(matches!(err, ContractError::InvalidState));
}

#[test]
fn legacy_v3_shaped_state_is_rejected() {
    // Old `{"posts":[],"likes":[]}` still decodes as an empty default? No:
    // `records` defaults to empty, so it must NOT be silently accepted as a
    // valid delta carrying content — an old-shaped state with posts is ignored
    // only if empty; the point here is that old post objects fail validation.
    let legacy = serde_json::json!({
        "schema_version": 1,
        "records": [{
            "id": "0".repeat(64),
            "kind": "post",
            "author": "x",
            "name": "n",
            "handle": "@h",
            "message": "hello",
            "created_at": 1,
            "parent": null,
            "reply_to_copy": null,
            "pubkey": "00",
            "sig": "00"
        }]
    });
    let bytes = serde_json::to_vec(&legacy).unwrap();
    let state = State::from(bytes);
    assert_eq!(
        EnteiTimelineContract::validate_state(params(TEST_LABEL), state, Default::default()).unwrap(),
        ValidateResult::Invalid
    );
}

#[test]
fn validate_state_rejects_duplicate_ids() {
    let keys = keyset(SEED_A);
    let post = signed_post(&keys, 100, "hello");
    let state = state_of(vec![post.clone(), post]);
    assert_eq!(validate_state_of(&state), ValidateResult::Invalid);
}

#[test]
fn duplicate_ids_inside_one_delta_are_rejected() {
    let keys = keyset(SEED_A);
    let post = signed_post(&keys, 100, "hello");
    let delta = state_of(vec![post.clone(), post]);
    assert!(matches!(
        try_apply(&empty_state(), &[&delta]).unwrap_err(),
        ContractError::InvalidDelta
    ));
}

#[test]
fn conflicting_id_reuse_is_rejected_while_identical_replay_is_idempotent() {
    let keys = keyset(SEED_A);
    let post = signed_post(&keys, 100, "hello");
    let other = signed_post(&keys, 101, "different body");
    // Forge a conflicting record reusing `post.id` with a valid signature over
    // its own fields (so only the id collision is wrong).
    let mut conflicting = other.clone();
    conflicting.id = post.id.clone();
    conflicting = sign_record(&keys, {
        conflicting.sig.clear();
        conflicting
    });

    let state = state_of(vec![post.clone()]);
    // Identical replay of an existing record is a no-op.
    let once = apply(&state, &[&state_of(vec![post.clone()])]);
    assert_eq!(once.records, state.records);
    let twice = apply(&once, &[&state_of(vec![post.clone()])]);
    assert_eq!(twice, once);

    // Reusing the same id with different content is rejected.
    let err = try_apply(&state, &[&state_of(vec![conflicting])]).unwrap_err();
    assert!(matches!(err, ContractError::InvalidDelta));
}

#[test]
fn merge_is_order_independent_and_idempotent() {
    let keys = keyset(SEED_A);
    let parent = signed_post(&keys, 1_700_000_000_000, "parent");
    let reply = signed_reply(
        &keys,
        1_700_000_000_100,
        "reply",
        &parent.id,
        sample_copy(&keys, &parent.id),
    );
    let like = signed_like(&keys, 1_700_000_000_200, &parent.id);

    let a = state_of(vec![parent.clone()]);
    let b = state_of(vec![reply.clone()]);
    let c = state_of(vec![like.clone()]);

    let abc = apply(&empty_state(), &[&a, &b, &c]);
    let cba = apply(&empty_state(), &[&c, &b, &a]);
    assert_eq!(abc, cba);

    let before_bytes = serde_json::to_vec(&abc).unwrap();
    let reapplied = apply(&abc, &[&a, &b, &c]);
    assert_eq!(serde_json::to_vec(&reapplied).unwrap(), before_bytes);
    let dup_delta = state_of(vec![reply.clone(), reply]);
    // Duplicate inside one delta is rejected; across deltas identical is a no-op.
    assert!(try_apply(&abc, &[&dup_delta]).is_err());
    let replay = apply(&abc, &[&b]);
    assert_eq!(replay, abc);
    assert_eq!(abc.records.len(), 3);
}

#[test]
fn normalize_records_sorts_newest_first_with_id_tie_break() {
    let keys = keyset(SEED_A);
    let older = signed_post(&keys, 100, "older");
    let newer = signed_post(&keys, 200, "newer");
    let same_time_a = signed_post(&keys, 100, "same a");
    let same_time_b = signed_post(&keys, 100, "same b");
    let normalized = normalize_records(vec![
        older.clone(),
        newer.clone(),
        same_time_a.clone(),
        same_time_b.clone(),
    ])
    .unwrap();
    assert_eq!(normalized[0], newer);
    let tail = &normalized[1..];
    for pair in tail.windows(2) {
        let a = &pair[0];
        let b = &pair[1];
        assert!(
            (a.created_at, a.id.as_str()) >= (b.created_at, b.id.as_str()),
            "canonical newest-first order"
        );
    }
}

// ---------------------------------------------------------------------------
// Parameters (UTC day)
// ---------------------------------------------------------------------------

#[test]
fn chunk_label_validation() {
    for good in [
        "2026-12-26 00:00:00.000",
        "2026-12-26 23:59:59.999",
        "1999-01-01 00:00:00.000",
        // Shape-only: calendar-range checks are deliberately NOT performed.
        "0000-00-00 00:00:00.000",
        "2026-99-99 99:99:99.999",
    ] {
        assert!(is_valid_chunk_label(good.as_bytes()), "{good}");
    }
    for bad in [
        "",
        "0",
        "20261226",
        "2026-12-26",
        "2026-12-26 00:00:00",
        "2026-12-26 00:00:00.00",
        "2026-12-26 00:00:00.0000",
        "2026-12-26 00:00:00,000",
        "2026-12-26_00:00:00.000",
        "2026-12-26 00-00-00.000",
        "2026-12-26 00:00:00.00a",
        "2026-12-26T00:00:00.000",
        "202a-12-26 00:00:00.000",
        " 2026-12-26 00:00:00.00",
        "2026-12-26 00:00:00.000 ",
        "2026/12/26 00:00:00.000",
    ] {
        assert!(!is_valid_chunk_label(bad.as_bytes()), "{bad:?}");
    }
}

#[test]
fn validate_and_update_reject_invalid_parameters() {
    let keys = keyset(SEED_A);
    let state = state_of(vec![signed_post(&keys, 100, "hello")]);
    for bad in [
        "",
        "0",
        "20261226",
        "2026-12-26",
        "2026-12-26 00:00:00.00",
        "2026-12-26 00:00:00,000",
        "2026-12-26 00:00:00.000 ",
        "2026-12-26T00:00:00.000",
    ] {
        assert_eq!(
            validate_state_on(bad, &state),
            ValidateResult::Invalid,
            "validate_state must reject params {bad:?}"
        );
        let err = try_apply_on(bad, &empty_state(), &[&state]).unwrap_err();
        assert!(
            matches!(err, ContractError::InvalidUpdate),
            "update_state must reject params {bad:?}, got {err:?}"
        );
    }
    assert_eq!(
        validate_state_on("2026-12-26 00:00:00.000", &state),
        ValidateResult::Valid
    );
    assert_eq!(
        validate_state_on("2026-12-27 00:00:00.000", &state),
        ValidateResult::Valid
    );
}

#[test]
fn different_labels_are_different_contract_instances() {
    use freenet_stdlib::prelude::{ContractCode, ContractInstanceId};
    let wasm = include_bytes!("../wasm/entei_freenet_contract.wasm").to_vec();
    let code = ContractCode::from(wasm);
    let id_for = |label: &[u8]| {
        ContractInstanceId::from_params_and_code(Parameters::from(label.to_vec()), code.clone())
    };
    let label_a = id_for(b"2026-12-26 00:00:00.000");
    let label_b = id_for(b"2026-12-26 00:00:00.001");
    let label_day = id_for(b"2026-12-27 00:00:00.000");
    assert_ne!(label_a, label_b, "a different chunk label is a different instance");
    assert_ne!(label_a, label_day, "a different day is a distinct label");
    assert_eq!(
        label_a,
        id_for(b"2026-12-26 00:00:00.000"),
        "instance id derivation is deterministic"
    );
}

#[test]
fn the_committed_wasm_code_hash_and_instance_id_are_pinned() {
    use freenet_stdlib::prelude::{ContractCode, ContractInstanceId};
    let wasm = include_bytes!("../wasm/entei_freenet_contract.wasm").to_vec();
    assert_eq!(&wasm[..4], b"\0asm", "WASM magic (no fdev header)");
    let hash = freenet_stdlib::prelude::blake3::hash(&wasm);
    assert_eq!(hex_encode(hash.as_bytes()), "0bf8c045377480667ae0772afce3f16ed2f03639275a0b81b62d2b2ea0938e2d");
    let code = ContractCode::from(wasm);
    let id_for = |label: &[u8]| {
        ContractInstanceId::from_params_and_code(Parameters::from(label.to_vec()), code.clone())
            .to_string()
    };
    assert_eq!(
        id_for(b"2026-12-26 00:00:00.000"),
        "AhPkw5wQaYcmpdS7TDv6YN68VcdmfFf2ZfPZkeXDw8Z7"
    );
    assert_eq!(
        id_for(b"2026-12-26 00:00:00.001"),
        "64FaFRXQAL1kxPFhZdTpLNAL26bEKTxgzCUey9BJ88dV"
    );
    assert_eq!(
        id_for(b"2026-12-27 00:00:00.000"),
        "3Hx5zi9gUpmDYEqLcHEac7oT8NEqVaEJP69Pic7S8XY9"
    );
}

// ---------------------------------------------------------------------------
// Summary / delta determinism
// ---------------------------------------------------------------------------

fn summary_of(state: &TimelineState) -> StateSummary<'static> {
    EnteiTimelineContract::summarize_state(
        params(TEST_LABEL),
        State::from(serde_json::to_vec(state).unwrap()),
    )
    .unwrap()
}

fn delta_from(state: &TimelineState, summary: &StateSummary<'static>) -> Vec<u8> {
    EnteiTimelineContract::get_state_delta(
        params(TEST_LABEL),
        State::from(serde_json::to_vec(state).unwrap()),
        summary.clone(),
    )
    .unwrap()
    .as_ref()
    .to_vec()
}

#[test]
fn state_delta_is_empty_for_an_up_to_date_peer() {
    let keys = keyset(SEED_A);
    let state = state_of(vec![signed_post(&keys, 100, "hello")]);
    let summary = summary_of(&state);
    assert!(delta_from(&state, &summary).is_empty());
}

#[test]
fn state_delta_returns_only_missing_records() {
    let keys = keyset(SEED_A);
    let post_a = signed_post(&keys, 100, "a");
    let post_b = signed_post(&keys, 200, "b");
    // One record per block (one compressed delta each) so a block is atomic:
    // the delta carries exactly the block holding the missing record.
    let full = update_state_bytes(
        vec![],
        Some(encode_state(&state_of(vec![post_a.clone()])).unwrap()),
    )
    .unwrap();
    let full = update_state_bytes(
        full,
        Some(encode_state(&state_of(vec![post_b.clone()])).unwrap()),
    )
    .unwrap();
    let peer = state_of(vec![post_a.clone()]);
    let summary = summary_of(&peer);
    let delta_bytes = EnteiTimelineContract::get_state_delta(
        params(TEST_LABEL),
        State::from(full),
        summary,
    )
    .unwrap()
    .as_ref()
    .to_vec();
    let delta: TimelineState = parse_state(&delta_bytes).unwrap();
    assert_eq!(delta.schema_version, SCHEMA_VERSION);
    assert_eq!(delta.records, vec![post_b]);
}

#[test]
fn summary_digest_detects_same_id_with_a_different_body() {
    let keys = keyset(SEED_A);
    let real = signed_post(&keys, 100, "hello");
    // Same id, different handle (invalid state, but a peer's summary can claim
    // anything) -> digest differs so the record is resent.
    let mut fake = real.clone();
    fake.handle = "@other".to_string();
    assert_ne!(record_digest(&real), record_digest(&fake));

    let fake_state = state_of(vec![real.clone()]);
    let stale_summary = EnteiTimelineContract::summarize_state(
        params(TEST_LABEL),
        State::from(serde_json::to_vec(&state_of(vec![fake])).unwrap()),
    )
    .unwrap();
    let delta_bytes = delta_from(&fake_state, &stale_summary);
    let delta: TimelineState = parse_state(&delta_bytes).unwrap();
    assert_eq!(delta.records, vec![real]);
}

#[test]
fn summary_and_delta_are_deterministic_across_input_order() {
    let keys = keyset(SEED_A);
    let records = vec![
        signed_post(&keys, 100, "a"),
        signed_post(&keys, 200, "b"),
        signed_post(&keys, 300, "c"),
    ];
    let ordered = state_of(records.clone());
    let mut shuffled_records = records.clone();
    shuffled_records.reverse();
    let shuffled = state_of(shuffled_records);

    let s1 = summary_of(&ordered);
    let s2 = summary_of(&shuffled);
    assert_eq!(s1.as_ref(), s2.as_ref(), "summary must not depend on state order");

    let empty_summary = summary_of(&empty_state());
    let d1 = delta_from(&ordered, &empty_summary);
    let d2 = delta_from(&shuffled, &empty_summary);
    // Both deltas decode to the same record set; canonical state gives
    // byte-identical output regardless of input order.
    let parsed1: TimelineState = parse_state(&d1).unwrap();
    let mut set1 = parsed1.records.clone();
    let parsed2: TimelineState = parse_state(&d2).unwrap();
    let mut set2 = parsed2.records.clone();
    set1.sort_by(|a, b| a.id.cmp(&b.id));
    set2.sort_by(|a, b| a.id.cmp(&b.id));
    assert_eq!(set1, set2);

    // After canonical merge, delta bytes are identical.
    let canonical_a = apply(&empty_state(), &[&ordered]);
    let canonical_b = apply(&empty_state(), &[&shuffled]);
    assert_eq!(
        delta_from(&canonical_a, &empty_summary),
        delta_from(&canonical_b, &empty_summary)
    );
}

// ---------------------------------------------------------------------------
// Update-message guards
// ---------------------------------------------------------------------------

#[test]
fn too_many_deltas_in_one_message_are_rejected_before_merging() {
    let empty_delta = empty_state();
    // 128 absorbs = allowed; 129 = rejected before any validation.
    let mut up_to_cap: Vec<UpdateData<'static>> =
        (0..entei_freenet_contract::MAX_DELTAS_PER_UPDATE)
            .map(|_| delta_of(&empty_delta))
            .collect();
    assert!(
        EnteiTimelineContract::update_state(
            params(TEST_LABEL),
            State::from(serde_json::to_vec(&empty_state()).unwrap()),
            std::mem::take(&mut up_to_cap),
        )
        .is_ok()
    );
    let over_cap: Vec<UpdateData<'static>> =
        (0..entei_freenet_contract::MAX_DELTAS_PER_UPDATE + 1)
            .map(|_| delta_of(&empty_delta))
            .collect();
    let err = EnteiTimelineContract::update_state(
        params(TEST_LABEL),
        State::from(serde_json::to_vec(&empty_state()).unwrap()),
        over_cap,
    )
    .unwrap_err();
    assert!(matches!(err, ContractError::InvalidDelta));
}

#[test]
fn hex_roundtrip_helper_is_consistent() {
    // Sanity for the local helper used above.
    let keys = keyset(SEED_A);
    let bytes = keys.verifying_keys().to_bytes();
    assert_eq!(hex_to_bytes(&hex_encode(&bytes)), bytes);
    let _ = VerifyingKeySet::from_bytes(&bytes).unwrap();
}

// ---------------------------------------------------------------------------
// Delete (tombstone) records
// ---------------------------------------------------------------------------

#[test]
fn delete_own_record_hides_it_from_the_effective_view() {
    let keys = keyset(SEED_A);
    let post = signed_post(&keys, 1_700_000_000_000, "to be deleted");
    let other = signed_post(&keys, 1_700_000_000_100, "stays");
    let delete = signed_delete(&keys, 1_700_000_000_200, &post.id);
    let state = state_of(vec![post.clone(), other.clone(), delete.clone()]);
    assert_eq!(validate_state_of(&state), ValidateResult::Valid);

    // Merge DROPS the deleted record: the post body is really gone, only the
    // delete marker (plus unrelated records) remains. Re-decoding the encoded
    // stored state must not contain the deleted post's text.
    let merged = apply(&empty_state(), &[&state]);
    assert_eq!(merged.records.len(), 2);
    assert!(merged.records.iter().all(|r| r.id != post.id));
    let stored = encode_state(&merged).unwrap();
    let decoded = parse_state(&stored).unwrap();
    assert_eq!(decoded, merged);
    let stored_json = serde_json::to_vec(&decoded).unwrap();
    assert!(
        !String::from_utf8_lossy(&stored_json).contains("to be deleted"),
        "deleted post text must be gone from state"
    );

    let live = effective_records(&merged.records);
    let ids: Vec<&str> = live.iter().map(|r| r.id.as_str()).collect();
    assert!(!ids.contains(&post.id.as_str()), "deleted post must be hidden");
    assert!(ids.contains(&other.id.as_str()), "other posts stay");
    assert!(ids.contains(&delete.id.as_str()), "the tombstone itself stays");

    // summarize_state omits the tombstoned record.
    let summary = summary_of(&merged);
    let text = String::from_utf8(summary.as_ref().to_vec()).unwrap();
    assert!(!text.contains(&post.id), "deleted post id must not be summarized");
    assert!(text.contains(&other.id));
}

#[test]
fn unauthorized_delete_marker_is_dropped_and_converges_regardless_of_order() {
    let victim = keyset(SEED_A);
    let attacker = keyset(SEED_B);
    let post = signed_post(&victim, 1_700_000_000_000, "victim post");
    let forged_delete = signed_delete(&attacker, 1_700_000_000_100, &post.id);
    assert!(record_matches_kind(&forged_delete, RecordKind::Delete));

    // Structurally valid signature, so validate_state accepts the records;
    // delete authorization is resolved by the merge, never by rejection.
    let state = state_of(vec![post.clone(), forged_delete.clone()]);
    assert_eq!(validate_state_of(&state), ValidateResult::Valid);
    let raw = serde_json::to_vec(&state).unwrap();
    assert!(validate_delta(&raw).is_ok());

    // Merging DROPS the unauthorized marker and keeps the victim's post.
    let merged = apply(&empty_state(), &[&state]);
    assert_eq!(merged.records, vec![post.clone()]);
    assert_eq!(effective_records(&merged.records), vec![post.clone()]);

    // Both arrival orders converge to byte-identical EB2 state.
    let post_delta = encode_state(&state_of(vec![post.clone()])).unwrap();
    let delete_delta = encode_state(&state_of(vec![forged_delete])).unwrap();
    let post_first = update_state_bytes(vec![], Some(post_delta.clone())).unwrap();
    let post_first = update_state_bytes(post_first, Some(delete_delta.clone())).unwrap();
    let delete_first = update_state_bytes(vec![], Some(delete_delta)).unwrap();
    let delete_first = update_state_bytes(delete_first, Some(post_delta)).unwrap();
    assert_eq!(parse_state(&post_first).unwrap().records, vec![post.clone()]);
    assert_eq!(parse_state(&delete_first).unwrap().records, vec![post]);
    assert_eq!(
        post_first, delete_first,
        "delete order must not change the canonical state"
    );
    // A third party cannot pre-emptively block a record id: the marker that
    // arrived before its target waits, then is dropped once the target arrives.
    assert_eq!(eb2_blocks(&delete_first).len(), 1);
}

fn record_matches_kind(record: &TimelineRecord, kind: RecordKind) -> bool {
    record.kind == kind && record.message == "delete"
}

#[test]
fn deleting_an_unknown_id_is_allowed_and_idempotent() {
    let keys = keyset(SEED_A);
    let unknown = canonical_hex_id(999);
    let first = signed_delete(&keys, 1_700_000_000_000, &unknown);
    let again = signed_delete(&keys, 1_700_000_000_001, &unknown);
    assert_ne!(first.id, again.id);
    let state = state_of(vec![first.clone(), again.clone()]);
    assert_eq!(validate_state_of(&state), ValidateResult::Valid);
    let merged = apply(&empty_state(), &[&state, &state]);
    assert_eq!(merged.records.len(), 2);
    // Replaying the exact same delete record is a no-op.
    let replayed = apply(&merged, &[&state_of(vec![first.clone()])]);
    assert_eq!(replayed, merged);
}

#[test]
fn delete_record_shape_is_validated() {
    let keys = keyset(SEED_A);
    let target = canonical_hex_id(7);

    // Wrong message.
    let wrong_message = sign_record(
        &keys,
        unsigned_record(
            &keys,
            RecordKind::Delete,
            100,
            "Yosia",
            "@yosia",
            "nope",
            Some(&target),
            None,
        ),
    );
    assert!(apply_rejects(&wrong_message));

    // No parent.
    let no_parent = sign_record(
        &keys,
        unsigned_record(
            &keys,
            RecordKind::Delete,
            100,
            "Yosia",
            "@yosia",
            "delete",
            None,
            None,
        ),
    );
    assert!(apply_rejects(&no_parent));

    // Malformed parent.
    let bad_parent = sign_record(
        &keys,
        unsigned_record(
            &keys,
            RecordKind::Delete,
            100,
            "Yosia",
            "@yosia",
            "delete",
            Some("not-an-id"),
            None,
        ),
    );
    assert!(apply_rejects(&bad_parent));

    // With reply_to_copy.
    let with_copy = sign_record(
        &keys,
        unsigned_record(
            &keys,
            RecordKind::Delete,
            100,
            "Yosia",
            "@yosia",
            "delete",
            Some(&target),
            Some(sample_copy(&keys, &target)),
        ),
    );
    assert!(apply_rejects(&with_copy));

    // Self-parent.
    let good = signed_delete(&keys, 100, &target);
    let mut self_parent = good;
    self_parent.parent = Some(self_parent.id.clone());
    assert!(apply_rejects(&self_parent));
}

#[test]
fn delta_propagates_the_delete_to_a_peer() {
    let keys = keyset(SEED_A);
    let post = signed_post(&keys, 1_700_000_000_000, "hello");
    let delete = signed_delete(&keys, 1_700_000_000_100, &post.id);
    let full = apply(
        &empty_state(),
        &[&state_of(vec![post.clone()]), &state_of(vec![delete.clone()])],
    );
    let peer = state_of(vec![post]);
    let delta: TimelineState = parse_state(&delta_from(&full, &summary_of(&peer))).unwrap();
    assert_eq!(delta.records, vec![delete]);
    // Up-to-date peer gets an empty delta (effected set matches on both sides).
    assert!(delta_from(&full, &summary_of(&full)).is_empty());
}

#[test]
fn the_owner_may_delete_other_peoples_records_but_a_third_party_may_not() {
    let alice = keyset(SEED_A);
    let bob = keyset(SEED_B);
    let alice_id = author_of(&alice);
    let bob_id = author_of(&bob);
    // The embedded owner constant matches the directory root admin value.
    assert_eq!(
        OWNER_AUTHOR_ID,
        "63iTh6HKfjp9i2XFbmKauPLzU2wyFEQuEGYb4EDvygyr"
    );
    assert_ne!(OWNER_AUTHOR_ID, alice_id.as_str());
    assert_ne!(OWNER_AUTHOR_ID, bob_id.as_str());

    // Authorization rule: self OR owner; nobody else.
    assert!(delete_is_authorized(&alice_id, &alice_id));
    assert!(delete_is_authorized(&alice_id, OWNER_AUTHOR_ID));
    assert!(!delete_is_authorized(&alice_id, &bob_id));
    assert!(!delete_is_authorized(&alice_id, "some-random-third-party"));

    // End-to-end: Bob's third-party delete of Alice's post is acknowledged but
    // has no effect (the forged marker is dropped, the post stays); Alice's own
    // delete removes the body.
    let post = signed_post(&alice, 1_700_000_000_000, "alice secret body");
    let third_party_delete = signed_delete(&bob, 1_700_000_000_100, &post.id);
    let state = state_of(vec![post.clone(), third_party_delete]);
    assert_eq!(validate_state_of(&state), ValidateResult::Valid);
    let merged = apply(&empty_state(), &[&state]);
    assert_eq!(merged.records, vec![post.clone()]);

    let own_delete = signed_delete(&alice, 1_700_000_000_200, &post.id);
    let accepted = apply(
        &empty_state(),
        &[&state_of(vec![post.clone()]), &state_of(vec![own_delete])],
    );
    assert!(accepted.records.iter().all(|r| r.id != post.id));
    assert_eq!(accepted.records.len(), 1);
    assert_eq!(accepted.records[0].kind, RecordKind::Delete);

    // ANY authorized marker wins over other markers for the same target: an
    // authorized delete plus an unauthorized one still removes the record.
    let post2 = signed_post(&alice, 1_700_000_000_300, "second");
    let own2 = signed_delete(&alice, 1_700_000_000_400, &post2.id);
    let forged2 = signed_delete(&bob, 1_700_000_000_500, &post2.id);
    let merged2 = apply(
        &empty_state(),
        &[&state_of(vec![post2.clone(), own2.clone()]), &state_of(vec![forged2])],
    );
    assert!(merged2.records.iter().all(|r| r.id != post2.id));
    assert_eq!(merged2.records.len(), 1);
    assert_eq!(merged2.records[0].id, own2.id);
}

// ---------------------------------------------------------------------------
// EB2 block state: append-only blocks, compression-free updates, timings
// ---------------------------------------------------------------------------

/// Parse the EB2 header and return the raw encoded bytes of each block
/// (`tag ‖ u32be len ‖ payload`).
fn eb2_blocks(bytes: &[u8]) -> Vec<Vec<u8>> {
    assert!(bytes.starts_with(STATE_MAGIC), "not an EB2 state");
    let count = u32::from_be_bytes([bytes[3], bytes[4], bytes[5], bytes[6]]) as usize;
    let mut offset = 7;
    let mut blocks = Vec::new();
    for _ in 0..count {
        let len = u32::from_be_bytes([
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
            bytes[offset + 4],
        ]) as usize;
        blocks.push(bytes[offset..offset + 5 + len].to_vec());
        offset += 5 + len;
    }
    assert_eq!(offset, bytes.len());
    blocks
}

#[test]
fn eb2_state_is_a_sorted_set_of_blocks_and_update_appends_verbatim() {
    let keys = keyset(SEED_A);
    let post_a = signed_post(&keys, 100, "a");
    let post_b = signed_post(&keys, 200, "b");
    let delta_a = encode_state(&state_of(vec![post_a.clone()])).unwrap();
    let delta_b = encode_state(&state_of(vec![post_b.clone()])).unwrap();
    let block_a = eb2_blocks(&delta_a).pop().unwrap();
    let block_b = eb2_blocks(&delta_b).pop().unwrap();

    let state = update_state_bytes(vec![], Some(delta_a.clone())).unwrap();
    let state = update_state_bytes(state, Some(delta_b)).unwrap();
    let blocks = eb2_blocks(&state);
    assert_eq!(blocks.len(), 2);
    // The contract appended the delta blocks VERBATIM (no re-compression).
    assert!(blocks.contains(&block_a));
    assert!(blocks.contains(&block_b));
    // Canonical order: ascending blake3(encoded block bytes).
    let hashes: Vec<_> = blocks
        .iter()
        .map(|b| *freenet_stdlib::prelude::blake3::hash(b).as_bytes())
        .collect();
    let mut sorted = hashes.clone();
    sorted.sort();
    assert_eq!(hashes, sorted);
    // No-op replay returns the exact same stored bytes.
    let replay = update_state_bytes(state.clone(), Some(delta_a)).unwrap();
    assert_eq!(replay, state);
}

#[test]
fn eb2_delete_drops_a_fully_tombstoned_block() {
    let keys = keyset(SEED_A);
    let post = signed_post(&keys, 1_700_000_000_000, "to be deleted");
    let other = signed_post(&keys, 1_700_000_000_100, "stays");
    let delete = signed_delete(&keys, 1_700_000_000_200, &post.id);
    // Separate blocks: one per record.
    let state = update_state_bytes(
        vec![],
        Some(encode_state(&state_of(vec![post.clone()])).unwrap()),
    )
    .unwrap();
    let state = update_state_bytes(
        state,
        Some(encode_state(&state_of(vec![other.clone()])).unwrap()),
    )
    .unwrap();
    let state = update_state_bytes(
        state,
        Some(encode_state(&state_of(vec![delete.clone()])).unwrap()),
    )
    .unwrap();
    // The single-record block holding the deleted post is dropped entirely.
    assert_eq!(eb2_blocks(&state).len(), 2);
    let decoded = parse_state(&state).unwrap();
    assert!(decoded.records.iter().all(|r| r.id != post.id));
    assert!(decoded.records.iter().any(|r| r.id == other.id));
    assert!(decoded.records.iter().any(|r| r.id == delete.id));
    // The stored state no longer carries the deleted post's block.
    let post_block = eb2_blocks(&encode_state(&state_of(vec![post])).unwrap()).pop().unwrap();
    assert!(!eb2_blocks(&state).contains(&post_block));
}

#[test]
fn legacy_eb1_state_is_readable_and_upgrades_to_eb2_on_write() {
    let keys = keyset(SEED_A);
    let old = signed_post(&keys, 100, "old");
    let new = signed_post(&keys, 200, "new");
    // Build a legacy EB1 state (single brotli stream of the whole state).
    let legacy_block = eb2_blocks(&encode_state(&state_of(vec![old.clone()])).unwrap())
        .pop()
        .unwrap();
    let mut eb1 = b"EB1".to_vec();
    eb1.extend_from_slice(&legacy_block[5..]); // strip the block header
    // Readable by every read path.
    assert_eq!(parse_state(&eb1).unwrap().records, vec![old.clone()]);
    assert_eq!(validate_state_bytes(eb1.clone()), ValidateResult::Valid);
    assert!(!summary_of(&parse_state(&eb1).unwrap()).as_ref().is_empty());
    // Next write upgrades to EB2, keeping the old records as one block.
    let upgraded = update_state_bytes(
        eb1,
        Some(encode_state(&state_of(vec![new.clone()])).unwrap()),
    )
    .unwrap();
    assert!(upgraded.starts_with(STATE_MAGIC));
    assert_eq!(eb2_blocks(&upgraded).len(), 2);
    let decoded = parse_state(&upgraded).unwrap();
    assert_eq!(decoded.records.len(), 2);
    assert!(decoded.records.iter().any(|r| r.id == old.id));
    assert!(decoded.records.iter().any(|r| r.id == new.id));
    assert_eq!(validate_state_bytes(upgraded), ValidateResult::Valid);
}

#[test]
fn legacy_json_state_upgrades_to_eb2_raw_block_on_write() {
    let keys = keyset(SEED_A);
    let old = signed_post(&keys, 100, "old");
    let new = signed_post(&keys, 200, "new");
    let legacy = serde_json::to_vec(&state_of(vec![old.clone()])).unwrap();
    let upgraded = update_state_bytes(
        legacy,
        Some(encode_state(&state_of(vec![new.clone()])).unwrap()),
    )
    .unwrap();
    assert!(upgraded.starts_with(STATE_MAGIC));
    let decoded = parse_state(&upgraded).unwrap();
    assert_eq!(decoded.records.len(), 2);
    assert_eq!(validate_state_bytes(upgraded), ValidateResult::Valid);
}

#[test]
fn encode_state_splits_records_into_blocks_of_at_most_200_kb_json() {
    let keys = keyset(SEED_A);
    // ~1.2 MB of JSON: must become several blocks, each at most 200 KB.
    let records: Vec<TimelineRecord> = (0..1500u64)
        .map(|n| {
            signed_post(
                &keys,
                1_700_000_000_000 + n,
                &format!("message {n} {}", "x".repeat(280)),
            )
        })
        .collect();
    let state = state_of(records.clone());
    let json_len = serde_json::to_vec(&state).unwrap().len();
    assert!(json_len > 1024 * 1024, "fixture must exceed 1 MiB JSON");
    let encoded = encode_state(&state).unwrap();
    let blocks = eb2_blocks(&encoded);
    assert!(blocks.len() >= 6, "expected several 200 KB blocks");
    for block in &blocks {
        // tag=1 (brotli) and the payload decompresses to at most 200 KB JSON.
        assert_eq!(block[0], 1);
        let payload = &block[5..];
        let mut decoder = brotli::Decompressor::new(payload, 4096);
        let mut json = Vec::new();
        std::io::Read::read_to_end(&mut decoder, &mut json).unwrap();
        assert!(
            json.len() <= entei_freenet_contract::BLOCK_MAX_JSON_BYTES,
            "block JSON {} exceeds 200 KB",
            json.len()
        );
    }
    let decoded = parse_state(&encoded).unwrap();
    assert_eq!(decoded.records.len(), records.len());
    // Compression ratio with q5 blocks stays close to a single q5 stream.
    assert!(encoded.len() < json_len / 2);
}

#[test]
#[ignore = "timing measurement: run with `cargo test --release -- --ignored --nocapture`"]
fn eb2_timings_parallel_compression_and_contract_update() {
    use std::time::Instant;
    let keys = keyset(SEED_A);
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);

    // ~170 KB state (≈370 records) with a small delta.
    let small_records: Vec<TimelineRecord> = (0..370u64)
        .map(|n| signed_post(&keys, 1_700_000_000_000 + n, &format!("small post {n}")))
        .collect();
    let small_state = state_of(small_records.clone());
    let small_json = serde_json::to_vec(&small_state).unwrap().len();
    let small_bytes = encode_state(&small_state).unwrap();
    let delta_one = encode_state(&state_of(vec![signed_post(
        &keys,
        1_800_000_000_000,
        "one new post",
    )]))
    .unwrap();
    let started = Instant::now();
    let out = update_state_bytes(small_bytes.clone(), Some(delta_one.clone())).unwrap();
    let small_update = started.elapsed();
    assert!(out.len() > small_bytes.len());

    // ~1.6 MB of records: parallel (N cores) vs single-thread compression.
    let big_records: Vec<TimelineRecord> = (0..1700u64)
        .map(|n| {
            signed_post(
                &keys,
                1_700_000_000_000 + n,
                &format!("big post {n} {}", "y".repeat(300)),
            )
        })
        .collect();
    let big_state = state_of(big_records.clone());
    let big_json = serde_json::to_vec(&big_state).unwrap().len();
    let started = Instant::now();
    let big_parallel = entei_freenet_contract::encode_state_with_threads(&big_state, threads).unwrap();
    let big_parallel_time = started.elapsed();
    let started = Instant::now();
    let big_serial = entei_freenet_contract::encode_state_with_threads(&big_state, 1).unwrap();
    let big_serial_time = started.elapsed();
    assert_eq!(big_parallel, big_serial, "parallel output must be deterministic");

    // ~5 MB state built from 1.6 MB blocks; then update with a small delta and
    // with a ~500 KB delta (both pre-compressed by the plugin).
    let mut state_5mb = Vec::new();
    let mut all_records: Vec<TimelineRecord> = big_records.clone();
    for round in 0..3u64 {
        let more: Vec<TimelineRecord> = (0..1700u64)
            .map(|n| {
                signed_post(
                    &keys,
                    1_700_100_000_000 + round * 10_000 + n,
                    &format!("round {round} post {n} {}", "z".repeat(300)),
                )
            })
            .collect();
        all_records.extend(more.clone());
        state_5mb = update_state_bytes(
            state_5mb,
            Some(entei_freenet_contract::encode_state(&state_of(more)).unwrap()),
        )
        .unwrap();
    }
    state_5mb = update_state_bytes(
        state_5mb,
        Some(entei_freenet_contract::encode_state(&state_of(big_records)).unwrap()),
    )
    .unwrap();
    let state_5mb_json = serde_json::to_vec(&state_of(all_records.clone())).unwrap().len();
    let started = Instant::now();
    let out_small = update_state_bytes(state_5mb.clone(), Some(delta_one)).unwrap();
    let update_5mb_small_delta = started.elapsed();
    assert!(out_small.len() > state_5mb.len());

    let delta_500k_records: Vec<TimelineRecord> = (0..520u64)
        .map(|n| {
            signed_post(
                &keys,
                1_800_100_000_000 + n,
                &format!("delta post {n} {}", "w".repeat(300)),
            )
        })
        .collect();
    let delta_500k_json = serde_json::to_vec(&state_of(delta_500k_records.clone())).unwrap().len();
    let delta_500k =
        entei_freenet_contract::encode_state(&state_of(delta_500k_records)).unwrap();
    let started = Instant::now();
    let out_big_delta = update_state_bytes(state_5mb.clone(), Some(delta_500k)).unwrap();
    let update_5mb_500k_delta = started.elapsed();
    assert!(out_big_delta.len() > state_5mb.len());

    // One ~200 KB block compressed at q5 (single thread).
    let block_records: Vec<TimelineRecord> = (0..225u64)
        .map(|n| signed_post(&keys, 1_700_200_000_000 + n, &format!("block post {n} {}", "q".repeat(300))))
        .collect();
    let block_state = state_of(block_records);
    let block_json = serde_json::to_vec(&block_state).unwrap();
    let started = Instant::now();
    let block_encoded = entei_freenet_contract::encode_state_with_threads(&block_state, 1).unwrap();
    let block_time = started.elapsed();

    // Baseline "before" cost: one whole-state brotli q5 compression of the 5 MB
    // JSON (what EB1 did on every update).
    let full_json = serde_json::to_vec(&state_of(all_records.clone())).unwrap();
    let mut params = brotli::enc::BrotliEncoderParams::default();
    params.quality = 5;
    params.lgwin = 22;
    params.size_hint = full_json.len();
    let mut whole = Vec::new();
    let started = Instant::now();
    let mut reader: &[u8] = &full_json;
    brotli::BrotliCompress(&mut reader, &mut whole, &params).unwrap();
    let whole_state_q5 = started.elapsed();

    eprintln!(
        "EB2 timings: threads={threads}\n  small state: json={} B, stored={} B, update(+1 rec)={:?}\n  1.6 MB json={} B: parallel in {:?} -> {} B stored; serial in {:?}\n  ~200 KB block: json={} B -> {} B in {:?}\n  whole-state q5 (old EB1 baseline) {} B json -> {} B in {:?}\n  5 MB json={} B, stored={} B: update(+1 rec)={:?}; update(+{} B json delta)={:?}",
        small_json,
        small_bytes.len(),
        small_update,
        big_json,
        big_parallel_time,
        big_parallel.len(),
        big_serial_time,
        block_json.len(),
        block_encoded.len(),
        block_time,
        full_json.len(),
        whole.len(),
        whole_state_q5,
        state_5mb_json,
        state_5mb.len(),
        update_5mb_small_delta,
        delta_500k_json,
        update_5mb_500k_delta,
    );
}

#[test]
fn state_delta_with_overlapping_identical_records_across_blocks_is_accepted() {
    let keys = keyset(SEED_A);
    let a = signed_post(&keys, 100, "a");
    let b = signed_post(&keys, 200, "b");
    // State = block [A] + block [A, B] (identical A in two blocks).
    let state = update_state_bytes(
        vec![],
        Some(encode_state(&state_of(vec![a.clone()])).unwrap()),
    )
    .unwrap();
    let state = update_state_bytes(
        state.clone(),
        Some(encode_state(&state_of(vec![a.clone(), b.clone()])).unwrap()),
    )
    .unwrap();
    assert_eq!(eb2_blocks(&state).len(), 2);
    // Delta from an empty peer carries BOTH blocks, so A appears identically in
    // two blocks of one delta. It must be accepted (identical duplicates across
    // blocks collapse), not rejected as InvalidDelta.
    let delta_bytes = EnteiTimelineContract::get_state_delta(
        params(TEST_LABEL),
        State::from(state.clone()),
        summary_of(&empty_state()),
    )
    .unwrap()
    .as_ref()
    .to_vec();
    let delta_blocks = eb2_blocks(&delta_bytes);
    assert_eq!(delta_blocks.len(), 2);
    assert!(validate_delta(&delta_bytes).is_ok());
    let peer = update_state_bytes(vec![], Some(delta_bytes)).unwrap();
    // The overlapping delta is ACCEPTED (not InvalidDelta) and the peer sees
    // the same logical state. Block partitioning may differ (known batching
    // limit: a block whose records are all already known is not appended).
    let decoded = parse_state(&peer).unwrap();
    assert_eq!(decoded.records.len(), 2);
    assert_eq!(parse_state(&state).unwrap(), decoded);
    assert_eq!(validate_state_bytes(peer), ValidateResult::Valid);
}

#[test]
fn deleting_a_delete_marker_is_ignored_and_markers_stay_live() {
    let keys = keyset(SEED_A);
    let post = signed_post(&keys, 1_700_000_000_000, "post body");
    let delete = signed_delete(&keys, 1_700_000_000_100, &post.id);
    let delete_the_delete = signed_delete(&keys, 1_700_000_000_200, &delete.id);

    // A delete whose target is a delete marker never removes that marker, so
    // the tombstoned post is not resurrected on replay.
    let merged = apply(
        &empty_state(),
        &[
            &state_of(vec![post.clone()]),
            &state_of(vec![delete.clone()]),
            &state_of(vec![delete_the_delete.clone()]),
        ],
    );
    assert!(merged.records.iter().all(|r| r.id != post.id));
    assert!(merged.records.iter().any(|r| r.id == delete.id));
    assert!(merged.records.iter().any(|r| r.id == delete_the_delete.id));
    // Replaying the post does not resurrect it either.
    let replayed = apply(&merged, &[&state_of(vec![post.clone()])]);
    assert!(replayed.records.iter().all(|r| r.id != post.id));

    // Both arrival orders converge to byte-identical EB2 state.
    let post_d = encode_state(&state_of(vec![post.clone()])).unwrap();
    let del_d = encode_state(&state_of(vec![delete.clone()])).unwrap();
    let del_del_d = encode_state(&state_of(vec![delete_the_delete])).unwrap();
    let order_a = update_state_bytes(vec![], Some(post_d.clone())).unwrap();
    let order_a = update_state_bytes(order_a, Some(del_d.clone())).unwrap();
    let order_a = update_state_bytes(order_a, Some(del_del_d.clone())).unwrap();
    let order_b = update_state_bytes(vec![], Some(del_del_d)).unwrap();
    let order_b = update_state_bytes(order_b, Some(del_d)).unwrap();
    let order_b = update_state_bytes(order_b, Some(post_d)).unwrap();
    assert_eq!(order_a, order_b);
    assert!(parse_state(&order_a)
        .unwrap()
        .records
        .iter()
        .all(|r| r.id != post.id));
}

// ---------------------------------------------------------------------------
// purge: removes a delete marker from the live view (the purge record stays)
// ---------------------------------------------------------------------------

#[test]
fn purge_hides_the_delete_marker_but_keeps_the_target_deleted() {
    let keys = keyset(SEED_A);
    let post = signed_post(&keys, 1_700_000_000_000, "secret body");
    let other = signed_post(&keys, 1_700_000_000_050, "stays");
    let delete = signed_delete(&keys, 1_700_000_000_100, &post.id);
    let purge = signed_purge(&keys, 1_700_000_000_200, &delete.id);
    let state = state_of(vec![
        post.clone(),
        other.clone(),
        delete.clone(),
        purge.clone(),
    ]);
    assert_eq!(validate_state_of(&state), ValidateResult::Valid);

    let merged = apply(&empty_state(), &[&state]);
    let ids: Vec<&str> = merged.records.iter().map(|r| r.id.as_str()).collect();
    assert!(!ids.contains(&delete.id.as_str()), "purged marker must be hidden");
    assert!(!ids.contains(&post.id.as_str()), "target must stay deleted");
    assert!(ids.contains(&other.id.as_str()), "other records stay");
    assert!(ids.contains(&purge.id.as_str()), "the purge record itself stays live");
    // The purge record is a real record with the fixed "purge" message.
    let kept = merged.records.iter().find(|r| r.id == purge.id).unwrap();
    assert_eq!(kept.kind, RecordKind::Purge);
    assert_eq!(kept.message, "purge");
    assert_eq!(kept.parent.as_deref(), Some(delete.id.as_str()));

    // The stored state round-trips and validates.
    let stored = encode_state(&merged).unwrap();
    assert_eq!(parse_state(&stored).unwrap(), merged);
    assert_eq!(validate_state_bytes(stored), ValidateResult::Valid);
}

#[test]
fn purge_by_a_third_party_is_dropped_and_the_marker_stays() {
    let owner_of_post = keyset(SEED_A);
    let attacker = keyset(SEED_B);
    let post = signed_post(&owner_of_post, 1_700_000_000_000, "post body");
    let delete = signed_delete(&owner_of_post, 1_700_000_000_100, &post.id);
    let forged_purge = signed_purge(&attacker, 1_700_000_000_200, &delete.id);
    assert_eq!(forged_purge.kind, RecordKind::Purge);

    // Structurally valid: validate_state accepts; the merge resolves auth.
    let state = state_of(vec![post.clone(), delete.clone(), forged_purge.clone()]);
    assert_eq!(validate_state_of(&state), ValidateResult::Valid);
    let merged = apply(&empty_state(), &[&state]);
    let ids: Vec<&str> = merged.records.iter().map(|r| r.id.as_str()).collect();
    assert!(ids.contains(&delete.id.as_str()), "marker must survive");
    assert!(!ids.contains(&forged_purge.id.as_str()), "forged purge must be dropped");
    assert!(!ids.contains(&post.id.as_str()), "target stays deleted");

    // The signer of the delete marker (here its own author) may purge it: the
    // fabrication is dropped and the authorized purge hides the marker.
    let authorized_purge = signed_purge(&owner_of_post, 1_700_000_000_300, &delete.id);
    let authorized = apply(&merged, &[&state_of(vec![authorized_purge.clone()])]);
    let ids: Vec<&str> = authorized.records.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(ids, vec![authorized_purge.id.as_str()]);
}

#[test]
fn the_owner_may_purge_a_delete_marker_signed_by_someone_else() {
    let alice = keyset(SEED_A);
    let post = signed_post(&alice, 1_700_000_000_000, "alice post");
    let delete = signed_delete(&alice, 1_700_000_000_100, &post.id);
    // Simulate the embedded owner: only OWNER_AUTHOR_ID passes the check, so
    // verify the predicate directly (no signing key for the owner constant).
    let alice_id = author_of(&alice);
    assert!(delete_is_authorized(&alice_id, OWNER_AUTHOR_ID));
    assert!(delete_is_authorized(OWNER_AUTHOR_ID, OWNER_AUTHOR_ID));
    assert!(!delete_is_authorized(
        &alice_id,
        &author_of(&keyset(SEED_B))
    ));
    // The delete marker itself stays valid and is purged only by an authorized
    // purge; here only the shape/auth predicate is exercised.
    assert_eq!(delete.kind, RecordKind::Delete);
}

#[test]
fn purge_arriving_before_its_delete_marker_converges() {
    let keys = keyset(SEED_A);
    let post = signed_post(&keys, 1_700_000_000_000, "post body");
    let delete = signed_delete(&keys, 1_700_000_000_100, &post.id);
    let purge = signed_purge(&keys, 1_700_000_000_200, &delete.id);

    // Purge alone: pending, the purge record stays live.
    let purge_only = apply(&empty_state(), &[&state_of(vec![purge.clone()])]);
    assert_eq!(purge_only.records, vec![purge.clone()]);

    // Union in every arrival order gives the same live view.
    let post_d = encode_state(&state_of(vec![post.clone()])).unwrap();
    let delete_d = encode_state(&state_of(vec![delete.clone()])).unwrap();
    let purge_d = encode_state(&state_of(vec![purge.clone()])).unwrap();

    let (post_d_replay, delete_d_replay, purge_d_replay) =
        (post_d.clone(), delete_d.clone(), purge_d.clone());
    let mut order_a = update_state_bytes(vec![], Some(post_d.clone())).unwrap();
    order_a = update_state_bytes(order_a, Some(delete_d.clone())).unwrap();
    order_a = update_state_bytes(order_a, Some(purge_d.clone())).unwrap();

    let mut order_b = update_state_bytes(vec![], Some(purge_d.clone())).unwrap();
    order_b = update_state_bytes(order_b, Some(delete_d.clone())).unwrap();
    order_b = update_state_bytes(order_b, Some(post_d.clone())).unwrap();

    let mut order_c = update_state_bytes(vec![], Some(delete_d)).unwrap();
    order_c = update_state_bytes(order_c, Some(purge_d)).unwrap();
    order_c = update_state_bytes(order_c, Some(post_d)).unwrap();

    assert_eq!(order_a, order_b, "purge-first must converge to purge-last");
    assert_eq!(order_a, order_c, "delete-first must converge to purge-last");
    let decoded = parse_state(&order_a).unwrap();
    let ids: Vec<&str> = decoded.records.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(ids, vec![purge.id.as_str()]);
    assert_eq!(validate_state_bytes(order_a.clone()), ValidateResult::Valid);

    // Replaying every delta again (same batching) is an idempotent no-op.
    let mut replayed = update_state_bytes(order_a.clone(), Some(post_d_replay)).unwrap();
    replayed = update_state_bytes(replayed, Some(delete_d_replay)).unwrap();
    replayed = update_state_bytes(replayed, Some(purge_d_replay)).unwrap();
    assert_eq!(replayed, order_a);
}

#[test]
fn a_purge_in_a_mixed_block_does_not_resurrect_the_deleted_target() {
    // `post` and `other` share one block (one delta), the delete marker and
    // the purge are their own deltas. Dropping the purged marker's block would
    // leave `post`'s raw bytes in the mixed block with nothing tombstoning it.
    let keys = keyset(SEED_A);
    let post = signed_post(&keys, 1_700_000_000_000, "secret body");
    let other = signed_post(&keys, 1_700_000_000_100, "stays");
    let delete = signed_delete(&keys, 1_700_000_000_200, &post.id);
    let purge = signed_purge(&keys, 1_700_000_000_300, &delete.id);

    let mixed = encode_state(&state_of(vec![post.clone(), other.clone()])).unwrap();
    assert_eq!(eb2_blocks(&mixed).len(), 1, "one mixed block");
    let state = update_state_bytes(vec![], Some(mixed)).unwrap();
    let state = update_state_bytes(state, Some(encode_state(&state_of(vec![delete.clone()])).unwrap()))
        .unwrap();
    let state = update_state_bytes(state, Some(encode_state(&state_of(vec![purge.clone()])).unwrap()))
        .unwrap();

    assert_eq!(validate_state_bytes(state.clone()), ValidateResult::Valid);
    let decoded = parse_state(&state).unwrap();
    let ids: Vec<&str> = decoded.records.iter().map(|r| r.id.as_str()).collect();
    assert!(ids.contains(&other.id.as_str()), "other record stays");
    assert!(ids.contains(&purge.id.as_str()), "purge stays");
    assert!(!ids.contains(&post.id.as_str()), "mixed block target must stay dead");
    assert_eq!(ids.len(), 2);

    // Re-appending the post or the purge again does not resurrect it either.
    let replayed = update_state_bytes(
        state.clone(),
        Some(encode_state(&state_of(vec![post.clone(), other.clone()])).unwrap()),
    )
    .unwrap();
    let decoded = parse_state(&replayed).unwrap();
    assert!(decoded.records.iter().all(|r| r.id != purge.id || r.kind == RecordKind::Purge));
    assert_eq!(decoded.records.len(), 2);
    assert!(decoded.records.iter().any(|r| r.id == other.id));
}

#[test]
fn purge_shape_is_validated() {
    let keys = keyset(SEED_A);
    let target = canonical_hex_id(7);

    // Wrong message.
    let wrong_message = sign_record(
        &keys,
        unsigned_record(
            &keys,
            RecordKind::Purge,
            100,
            "Yosia",
            "@yosia",
            "delete",
            Some(&target),
            None,
        ),
    );
    assert!(apply_rejects(&wrong_message));

    // No parent.
    let no_parent = sign_record(
        &keys,
        unsigned_record(
            &keys,
            RecordKind::Purge,
            100,
            "Yosia",
            "@yosia",
            "purge",
            None,
            None,
        ),
    );
    assert!(apply_rejects(&no_parent));

    // Malformed parent.
    let bad_parent = sign_record(
        &keys,
        unsigned_record(
            &keys,
            RecordKind::Purge,
            100,
            "Yosia",
            "@yosia",
            "purge",
            Some("not-an-id"),
            None,
        ),
    );
    assert!(apply_rejects(&bad_parent));

    // With reply_to_copy.
    let with_copy = sign_record(
        &keys,
        unsigned_record(
            &keys,
            RecordKind::Purge,
            100,
            "Yosia",
            "@yosia",
            "purge",
            Some(&target),
            Some(sample_copy(&keys, &target)),
        ),
    );
    assert!(apply_rejects(&with_copy));

    // Self-parent.
    let good = signed_purge(&keys, 100, &target);
    let mut self_parent = good;
    self_parent.parent = Some(self_parent.id.clone());
    assert!(apply_rejects(&self_parent));
}

#[test]
fn a_purge_naming_an_existing_non_delete_record_is_dropped() {
    let keys = keyset(SEED_A);
    let post = signed_post(&keys, 1_700_000_000_000, "post body");
    let bogus_purge = signed_purge(&keys, 1_700_000_000_100, &post.id);
    let state = state_of(vec![post.clone(), bogus_purge.clone()]);
    assert_eq!(validate_state_of(&state), ValidateResult::Valid);
    let merged = apply(&empty_state(), &[&state]);
    assert_eq!(merged.records, vec![post.clone()]);

    // A purge pending before a non-delete record arrives is dropped too.
    let purged_first = apply(
        &empty_state(),
        &[&state_of(vec![bogus_purge]), &state_of(vec![post.clone()])],
    );
    assert_eq!(purged_first.records, vec![post]);
}

#[test]
fn a_peer_holding_the_target_learns_the_delete_and_purge() {
    let keys = keyset(SEED_A);
    let post = signed_post(&keys, 1_700_000_000_000, "post body");
    let delete = signed_delete(&keys, 1_700_000_000_100, &post.id);
    let purge = signed_purge(&keys, 1_700_000_000_200, &delete.id);
    let mut full = update_state_bytes(vec![], Some(encode_state(&state_of(vec![post.clone()])).unwrap()))
        .unwrap();
    full = update_state_bytes(full, Some(encode_state(&state_of(vec![delete.clone()])).unwrap()))
        .unwrap();
    full = update_state_bytes(full, Some(encode_state(&state_of(vec![purge.clone()])).unwrap()))
        .unwrap();
    // A lagging peer still has only the post.
    let peer = encode_state(&state_of(vec![post.clone()])).unwrap();
    let summary = EnteiTimelineContract::summarize_state(
        params(TEST_LABEL),
        State::from(peer.clone()),
    )
    .unwrap();
    let delta = EnteiTimelineContract::get_state_delta(
        params(TEST_LABEL),
        State::from(full.clone()),
        summary,
    )
    .unwrap();
    let merged = update_state_bytes(peer, Some(delta.as_ref().to_vec())).unwrap();
    let decoded = parse_state(&merged).unwrap();
    let ids: Vec<&str> = decoded.records.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(ids, vec![purge.id.as_str()]);
    // The purged marker stays hidden but its block is retained, so the
    // anti-entropy summary still advertises it to peers that lack it.
    let full_summary = EnteiTimelineContract::summarize_state(
        params(TEST_LABEL),
        State::from(full),
    )
    .unwrap();
    let text = String::from_utf8_lossy(full_summary.as_ref()).to_string();
    assert!(text.contains(&delete.id), "summary must still advertise the purged marker: {text}");
    assert!(!text.contains(&post.id), "tombstoned target must not be advertised");
}

/// Rotation guard: a RETIRED generation's records (old signing domain / old
/// canonical id — invalid under the CURRENT `record_is_valid`) must still be
/// readable by the one generic lenient decoder the migration uses, and that
/// decoder must KEEP delete markers (delete semantics are not applied) so the
/// migration can carry them and a deleted post never comes back.
#[test]
fn retired_state_lenient_decode_reads_old_generation_records_and_keeps_markers() {
    use entei_freenet_contract::decode_retired_state_records;
    let keys = keyset(SEED_A);
    // An old-generation record: the id no longer matches the current
    // canonical derivation (the id/domain changed between generations).
    let mut old_post = signed_post(&keys, 1_700_000_000_000, "old generation post");
    old_post.id = canonical_hex_id(0xdead);
    old_post.sig = "00".repeat(4);
    let delete = signed_delete(&keys, 1_700_000_000_100, &old_post.id);
    let state = state_of(vec![old_post.clone(), delete.clone()]);
    let bytes = serde_json::to_vec(&state).unwrap();
    // The current strict rules reject it (this is what broke the migration).
    assert!(
        entei_freenet_contract::decode_state_canonical(&bytes).is_err(),
        "an old-generation record must fail the current strict validation"
    );
    let records = decode_retired_state_records(&bytes).expect("lenient decode must succeed");
    let ids: Vec<&str> = records.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(
        ids,
        vec![delete.id.as_str(), old_post.id.as_str()],
        "the old post AND its delete marker must both come back (newest-first)"
    );
    // The live view of the same state hides the deleted post.
    let live = parse_state(&bytes).unwrap();
    assert!(
        live.records.iter().all(|r| r.id != old_post.id),
        "the deleted post must stay hidden in the live view"
    );
    // Decode bounds stay fail-closed: garbage is an error, never empty success.
    assert!(decode_retired_state_records(b"EB2\x00\x00\x00\x01garbage").is_err());
}
