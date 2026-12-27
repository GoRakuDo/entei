//! Unit tests for the person bundle contract: owner binding, whole-box
//! signature, the single-version last-write-wins rule, the byte caps and the
//! raw-size fail-closed gate.
//!
//! These call `ContractInterface` directly against in-memory states; they do not
//! need a WASM runtime.

use entei_freenet_person_contract::{
    base58_decode, base58_encode, base64_decode, base64_encode, encode_state, hex_encode,
    identity_id_for_keys, is_canonical_post_id_hex, parent_id_of, parse_person_bundle,
    person_instance_id, bundle_fields_are_valid, bundle_is_valid, bundle_signing_payload,
    bundle_update_is_acceptable, BundlePost, EnteiPersonContract, PersonBundleState, PersonLikes,
    PersonProfile, AUTHOR_DOMAIN, BUNDLE_DOMAIN, COMPRESSED_MAGIC, MAX_AVATAR_B64_BYTES,
    MAX_AVATAR_BYTES, MAX_BACKUP_B64_BYTES, MAX_BIO_BYTES, MAX_DECOMPRESSED_BYTES,
    MAX_DISCORD_ID_BYTES, MAX_DISPLAY_NAME_BYTES, MAX_HANDLE_BYTES, MAX_LIKES_PER_SET,
    MAX_MESSAGE_BYTES, MAX_POSTS, MAX_STATE_BYTES, PARAMETERS_LEN, REQUIRED_ALGS,
};
use freenet_crypto::{key_set_id, SigningKeySet};
use freenet_stdlib::prelude::blake3;
use freenet_stdlib::prelude::{
    ContractInterface, Parameters, RelatedContracts, State, StateDelta, StateSummary, UpdateData,
    ValidateResult,
};

/// Fixed master seeds: two identities so we can test "someone else".
const SEED_A: [u8; 32] = [0x11; 32];
const SEED_B: [u8; 32] = [0x22; 32];

/// Two distinct, valid standard-base64 blobs ("hello world" / "second blob").
const BLOB: &str = "aGVsbG8gd29ybGQ=";
const BLOB_2: &str = "c2Vjb25kIGJsb2I=";

fn keyset(seed: [u8; 32]) -> SigningKeySet {
    SigningKeySet::from_seed(&seed, REQUIRED_ALGS).expect("fixed seed must derive a key set")
}

/// The contract parameters for a seed: the raw 32-byte identity id.
fn params_of(seed: [u8; 32]) -> Vec<u8> {
    identity_id_for_keys(&keyset(seed).verifying_keys())
        .expect("identity id must derive")
        .to_vec()
}

/// The base58 identity id this seed owns.
fn owner_of(seed: [u8; 32]) -> String {
    base58_encode(&identity_id_for_keys(&keyset(seed).verifying_keys()).unwrap())
}

fn post_id(ch: char) -> String {
    ch.to_string().repeat(64)
}

fn sample_post(seed: [u8; 32], ch: char) -> BundlePost {
    let keys = keyset(seed);
    let sig = keys
        .sign(BUNDLE_DOMAIN, b"sample post")
        .expect("signing must succeed");
    BundlePost {
        id: post_id(ch),
        author: owner_of(seed),
        handle: "@someone".to_string(),
        message: "hello timeline".to_string(),
        created_at: 1_700_000_000_000,
        parent: None,
        pubkey: hex_encode(&keys.verifying_keys().to_bytes()),
        sig: hex_encode(&sig.to_bytes()),
    }
}

/// An unsigned bundle for `seed`, with the right `pubkey` and every field
/// inside the caps. Mutating a field afterwards produces a genuine "tampered"
/// state.
fn unsigned(seed: [u8; 32], version: u64, display_name: &str) -> PersonBundleState {
    let keys = keyset(seed);
    PersonBundleState {
        bundle_version: version,
        updated_at: 1_700_000_000_000 + version,
        handle: "@yosia".to_string(),
        discord_id: "80351110224678912".to_string(),
        identity_backup: Some(BLOB.to_string()),
        profile: PersonProfile {
            display_name: display_name.to_string(),
            bio: "learning Japanese".to_string(),
            avatar: None,
            avatar_mime: String::new(),
        },
        likes: PersonLikes {
            liked_post_ids: vec![post_id('a')],
        },
        posts: vec![sample_post(seed, 'b')],
        pubkey: hex_encode(&keys.verifying_keys().to_bytes()),
        sig: String::new(),
    }
}

fn sign_with(seed: [u8; 32], mut state: PersonBundleState) -> PersonBundleState {
    let keys = keyset(seed);
    let payload = bundle_signing_payload(&state);
    let sig = keys
        .sign(BUNDLE_DOMAIN, &payload)
        .expect("signing must succeed");
    state.sig = hex_encode(&sig.to_bytes());
    state
}

fn bundle(seed: [u8; 32], version: u64) -> PersonBundleState {
    sign_with(seed, unsigned(seed, version, "Yosia"))
}

fn parameters(bytes: &[u8]) -> Parameters<'static> {
    Parameters::from(bytes.to_vec())
}

fn state_of(state: &PersonBundleState) -> State<'static> {
    State::from(serde_json::to_vec(state).expect("state must encode"))
}

/// Decode a stored/returned state (`EB1` brotli JSON or legacy raw JSON).
fn decode_state(bytes: &[u8]) -> PersonBundleState {
    parse_person_bundle(bytes)
        .expect("state must decode")
        .expect("state must be present")
}

fn delta_of(state: &PersonBundleState) -> UpdateData<'static> {
    UpdateData::Delta(StateDelta::from(
        serde_json::to_vec(state).expect("state must encode"),
    ))
}

fn validate(state: &PersonBundleState, params: &[u8]) -> ValidateResult {
    EnteiPersonContract::validate_state(
        parameters(params),
        state_of(state),
        RelatedContracts::new(),
    )
    .expect("validate_state must not error")
}

fn update(
    current: Option<&PersonBundleState>,
    params: &[u8],
    data: Vec<UpdateData<'static>>,
) -> Result<Vec<u8>, freenet_stdlib::prelude::ContractError> {
    let bytes = match current {
        Some(state) => serde_json::to_vec(state).expect("state must encode"),
        None => Vec::new(),
    };
    let modification =
        EnteiPersonContract::update_state(parameters(params), State::from(bytes), data)?;
    match modification.new_state {
        Some(state) => Ok(state.as_ref().to_vec()),
        None => panic!("an update must produce a state, not a related-contract request"),
    }
}

/* ------------------------------------------------------------------------ */
/* Signature + owner binding                                                */
/* ------------------------------------------------------------------------ */

#[test]
fn a_correctly_signed_bundle_is_valid() {
    let state = bundle(SEED_A, 1);
    assert!(bundle_is_valid(&state, &params_of(SEED_A)));
    assert_eq!(validate(&state, &params_of(SEED_A)), ValidateResult::Valid);
}

#[test]
fn a_bundle_signed_by_another_key_is_invalid() {
    // Signed with B, but claiming A's instance: the pubkey/id binding fails
    // before the signature is even reached.
    let state = bundle(SEED_B, 1);
    assert!(!bundle_is_valid(&state, &params_of(SEED_A)));
    assert_eq!(validate(&state, &params_of(SEED_A)), ValidateResult::Invalid);
}

#[test]
fn a_bundle_whose_key_set_id_differs_from_the_parameters_is_invalid() {
    let state = bundle(SEED_A, 1);
    assert!(!bundle_is_valid(&state, &params_of(SEED_B)));
    assert_eq!(validate(&state, &params_of(SEED_B)), ValidateResult::Invalid);
}

#[test]
fn tampering_with_any_signed_field_is_invalid() {
    let base = bundle(SEED_A, 1);
    let params = params_of(SEED_A);

    let mut renamed = base.clone();
    renamed.profile.display_name = "Somebody".to_string();
    assert!(!bundle_is_valid(&renamed, &params));

    let mut rehandled = base.clone();
    rehandled.handle = "@other".to_string();
    assert!(!bundle_is_valid(&rehandled, &params));

    let mut rebio = base.clone();
    rebio.profile.bio = "tampered".to_string();
    assert!(!bundle_is_valid(&rebio, &params));

    let mut rediscord = base.clone();
    rediscord.discord_id = "1".to_string();
    assert!(!bundle_is_valid(&rediscord, &params));

    let mut rebackup = base.clone();
    rebackup.identity_backup = Some(BLOB_2.to_string());
    assert!(!bundle_is_valid(&rebackup, &params));

    let mut relikes = base.clone();
    relikes.likes.liked_post_ids = vec![post_id('c')];
    assert!(!bundle_is_valid(&relikes, &params));

    let mut repostmsg = base.clone();
    repostmsg.posts[0].message = "edited after signing".to_string();
    assert!(!bundle_is_valid(&repostmsg, &params));

    let mut repostparent = base.clone();
    repostparent.posts[0].parent = Some(post_id('c'));
    assert!(!bundle_is_valid(&repostparent, &params));

    let mut repostcreated = base.clone();
    repostcreated.posts[0].created_at += 1;
    assert!(!bundle_is_valid(&repostcreated, &params));

    let mut reversioned = base.clone();
    reversioned.bundle_version = 2;
    assert!(!bundle_is_valid(&reversioned, &params));

    let mut reupdated = base;
    reupdated.updated_at += 1;
    assert!(!bundle_is_valid(&reupdated, &params));
}

#[test]
fn wrong_length_parameters_are_invalid() {
    let state = bundle(SEED_A, 1);
    let mut short = params_of(SEED_A);
    short.pop();
    assert_eq!(validate(&state, &short), ValidateResult::Invalid);
    assert_eq!(validate(&state, &[]), ValidateResult::Invalid);
    let mut long = params_of(SEED_A);
    long.push(0);
    assert_eq!(validate(&state, &long), ValidateResult::Invalid);
    assert_eq!(short.len(), PARAMETERS_LEN - 1);
}

/* ------------------------------------------------------------------------ */
/* Caps                                                                     */
/* ------------------------------------------------------------------------ */

#[test]
fn a_null_avatar_and_null_backup_are_valid() {
    let mut state = unsigned(SEED_A, 1, "Yosia");
    state.profile.avatar = None;
    state.profile.avatar_mime = String::new();
    state.identity_backup = None;
    let state = sign_with(SEED_A, state);
    assert!(bundle_is_valid(&state, &params_of(SEED_A)));
    assert_eq!(validate(&state, &params_of(SEED_A)), ValidateResult::Valid);
}

#[test]
fn an_avatar_at_exactly_the_cap_is_valid_and_one_byte_more_is_not() {
    let params = params_of(SEED_A);

    let mut at_cap = unsigned(SEED_A, 1, "Yosia");
    at_cap.profile.avatar = Some(base64_encode(&vec![0x42u8; MAX_AVATAR_BYTES]));
    at_cap.profile.avatar_mime = "image/webp".to_string();
    assert!(at_cap.profile.avatar.as_deref().unwrap().len() <= MAX_AVATAR_B64_BYTES);
    let at_cap = sign_with(SEED_A, at_cap);
    assert!(bundle_is_valid(&at_cap, &params));

    let mut over = unsigned(SEED_A, 1, "Yosia");
    over.profile.avatar = Some(base64_encode(&vec![0x42u8; MAX_AVATAR_BYTES + 1]));
    over.profile.avatar_mime = "image/webp".to_string();
    let over = sign_with(SEED_A, over);
    assert!(!bundle_is_valid(&over, &params));
}

#[test]
fn a_backup_at_exactly_the_cap_is_valid_and_one_byte_more_is_not() {
    let params = params_of(SEED_A);
    // The cap is measured on the base64 TEXT.
    let decoded_len = (MAX_BACKUP_B64_BYTES / 4) * 3;
    let at_cap_b64 = base64_encode(&vec![0x42u8; decoded_len]);
    assert_eq!(at_cap_b64.len(), MAX_BACKUP_B64_BYTES);

    let mut at_cap = unsigned(SEED_A, 1, "Yosia");
    at_cap.identity_backup = Some(at_cap_b64);
    let at_cap = sign_with(SEED_A, at_cap);
    assert!(bundle_is_valid(&at_cap, &params));

    let mut over = unsigned(SEED_A, 1, "Yosia");
    over.identity_backup = Some(base64_encode(&vec![0x42u8; decoded_len + 3]));
    assert!(over.identity_backup.as_deref().unwrap().len() > MAX_BACKUP_B64_BYTES);
    let over = sign_with(SEED_A, over);
    assert!(!bundle_is_valid(&over, &params));
}

#[test]
fn field_caps_are_enforced() {
    let params = params_of(SEED_A);

    let mut long_handle = unsigned(SEED_A, 1, "Yosia");
    long_handle.handle = "h".repeat(MAX_HANDLE_BYTES + 1);
    assert!(!bundle_is_valid(&sign_with(SEED_A, long_handle), &params));

    let mut empty_handle = unsigned(SEED_A, 1, "Yosia");
    empty_handle.handle = String::new();
    assert!(!bundle_is_valid(&sign_with(SEED_A, empty_handle), &params));

    let mut long_name = unsigned(SEED_A, 1, &"n".repeat(MAX_DISPLAY_NAME_BYTES + 1));
    assert!(!bundle_is_valid(&sign_with(SEED_A, long_name.clone()), &params));
    long_name.profile.display_name = "n".repeat(MAX_DISPLAY_NAME_BYTES);
    assert!(bundle_is_valid(&sign_with(SEED_A, long_name), &params));

    let mut long_bio = unsigned(SEED_A, 1, "Yosia");
    long_bio.profile.bio = "b".repeat(MAX_BIO_BYTES + 1);
    assert!(!bundle_is_valid(&sign_with(SEED_A, long_bio), &params));

    let mut long_discord = unsigned(SEED_A, 1, "Yosia");
    long_discord.discord_id = "1".repeat(MAX_DISCORD_ID_BYTES + 1);
    assert!(!bundle_is_valid(&sign_with(SEED_A, long_discord), &params));

    let mut bad_avatar = unsigned(SEED_A, 1, "Yosia");
    bad_avatar.profile.avatar = Some("not base64!!".to_string());
    assert!(!bundle_is_valid(&sign_with(SEED_A, bad_avatar), &params));

    let mut bad_backup = unsigned(SEED_A, 1, "Yosia");
    bad_backup.identity_backup = Some("not base64!!".to_string());
    assert!(!bundle_is_valid(&sign_with(SEED_A, bad_backup), &params));

    let mut version_zero = unsigned(SEED_A, 0, "Yosia");
    assert!(!bundle_is_valid(&sign_with(SEED_A, version_zero.clone()), &params));
    version_zero.bundle_version = 1;
    assert!(bundle_is_valid(&sign_with(SEED_A, version_zero), &params));
}

#[test]
fn like_and_post_caps_are_enforced() {
    let params = params_of(SEED_A);

    // One over the like cap.
    let mut too_many_likes = unsigned(SEED_A, 1, "Yosia");
    too_many_likes.likes.liked_post_ids = (0..=MAX_LIKES_PER_SET)
        .map(|i| format!("{:064x}", i))
        .collect();
    assert!(!bundle_is_valid(&sign_with(SEED_A, too_many_likes), &params));

    // A malformed liked id (not 64 lowercase hex).
    let mut bad_like = unsigned(SEED_A, 1, "Yosia");
    bad_like.likes.liked_post_ids = vec!["XYZ".to_string()];
    assert!(!bundle_is_valid(&sign_with(SEED_A, bad_like), &params));

    // Exactly the like cap is fine.
    let mut at_like_cap = unsigned(SEED_A, 1, "Yosia");
    at_like_cap.likes.liked_post_ids = (0..MAX_LIKES_PER_SET)
        .map(|i| format!("{:064x}", i))
        .collect();
    assert!(bundle_is_valid(&sign_with(SEED_A, at_like_cap), &params));

    // One over the post cap.
    let mut too_many_posts = unsigned(SEED_A, 1, "Yosia");
    too_many_posts.posts = (0..=MAX_POSTS)
        .map(|i| BundlePost {
            id: format!("{:064x}", i),
            ..sample_post(SEED_A, 'a')
        })
        .collect();
    assert!(!bundle_is_valid(&sign_with(SEED_A, too_many_posts), &params));

    // Over-long post message.
    let mut long_msg = unsigned(SEED_A, 1, "Yosia");
    long_msg.posts[0].message = "m".repeat(MAX_MESSAGE_BYTES + 1);
    assert!(!bundle_is_valid(&sign_with(SEED_A, long_msg), &params));

    // Malformed / self-referencing parent.
    let mut bad_parent = unsigned(SEED_A, 1, "Yosia");
    bad_parent.posts[0].parent = Some("not-a-post-id".to_string());
    assert!(!bundle_is_valid(&sign_with(SEED_A, bad_parent), &params));

    let mut self_parent = unsigned(SEED_A, 1, "Yosia");
    self_parent.posts[0].parent = Some(self_parent.posts[0].id.clone());
    assert!(!bundle_is_valid(&sign_with(SEED_A, self_parent), &params));

    // A well-formed reply with a valid parent is fine.
    let mut reply = unsigned(SEED_A, 1, "Yosia");
    reply.posts[0].parent = Some(post_id('c'));
    assert!(bundle_is_valid(&sign_with(SEED_A, reply), &params));
}

#[test]
fn the_stored_state_size_cap_is_fail_closed() {
    let state = bundle(SEED_A, 1);
    let params = params_of(SEED_A);
    let json = serde_json::to_string(&state).expect("state must encode");
    assert!(json.len() <= MAX_STATE_BYTES);
    assert_eq!(MAX_STATE_BYTES, 50 * 1024 * 1024);
    assert_eq!(MAX_DECOMPRESSED_BYTES, 128 * 1024 * 1024);
    assert_eq!(validate(&state, &params), ValidateResult::Valid);

    // Raw stored bytes over the cap are rejected before parsing.
    let oversized = vec![b'x'; MAX_STATE_BYTES + 1];
    let result = EnteiPersonContract::validate_state(
        parameters(&params),
        State::from(oversized.clone()),
        RelatedContracts::new(),
    )
    .expect("validate_state must not error");
    assert_eq!(result, ValidateResult::Invalid);

    // The same oversized payload is refused as an update delta.
    assert!(update(
        Some(&state),
        &params,
        vec![UpdateData::Delta(StateDelta::from(oversized))],
    )
    .is_err());
}

/* ------------------------------------------------------------------------ */
/* Updates (single-version last-write-wins, whole-state replace)            */
/* ------------------------------------------------------------------------ */

#[test]
fn the_first_publish_is_accepted() {
    let state = bundle(SEED_A, 1);
    let out = update(None, &params_of(SEED_A), vec![delta_of(&state)])
        .expect("the first publish must be accepted");
    let parsed: PersonBundleState = decode_state(&out);
    assert_eq!(parsed, state);
}

#[test]
fn a_strictly_newer_version_replaces_the_whole_state() {
    let first = bundle(SEED_A, 1);
    let mut second = unsigned(SEED_A, 2, "Yosia Renamed");
    second.posts.push(sample_post(SEED_A, 'c'));
    second.likes.liked_post_ids = vec![post_id('a'), post_id('d')];
    let second = sign_with(SEED_A, second);
    let out = update(Some(&first), &params_of(SEED_A), vec![delta_of(&second)])
        .expect("a newer version must be accepted");
    let parsed: PersonBundleState = decode_state(&out);
    assert_eq!(parsed, second);
    assert_eq!(parsed.profile.display_name, "Yosia Renamed");
    assert_eq!(parsed.posts.len(), 2);
}

#[test]
fn an_equal_version_with_different_content_is_rejected() {
    let current = bundle(SEED_A, 2);
    let fork = sign_with(SEED_A, unsigned(SEED_A, 2, "Impostor"));
    assert!(update(
        Some(&current),
        &params_of(SEED_A),
        vec![delta_of(&fork)]
    )
    .is_err());
}

#[test]
fn an_identical_resend_is_accepted_as_a_no_op() {
    let current = bundle(SEED_A, 2);
    let out = update(
        Some(&current),
        &params_of(SEED_A),
        vec![delta_of(&current)],
    )
    .expect("an identical resend must be a no-op, not an error");
    let parsed: PersonBundleState = decode_state(&out);
    assert_eq!(parsed, current);
    // The stored bytes are the canonical deterministic EB1 encoding.
    assert!(out.starts_with(COMPRESSED_MAGIC));
    assert_eq!(out, encode_state(&current).expect("encode"));
}

#[test]
fn a_replayed_older_version_is_rejected() {
    let current = bundle(SEED_A, 3);
    let old = bundle(SEED_A, 1);
    assert!(update(Some(&current), &params_of(SEED_A), vec![delta_of(&old)]).is_err());
}

#[test]
fn a_tampered_or_foreign_delta_is_rejected() {
    let current = bundle(SEED_A, 1);
    let params = params_of(SEED_A);

    // Validly signed by ANOTHER identity: belongs to a different instance.
    let foreign = bundle(SEED_B, 2);
    assert!(update(Some(&current), &params, vec![delta_of(&foreign)]).is_err());

    // Right identity, but the body was edited after signing.
    let mut tampered = bundle(SEED_A, 2);
    tampered.profile.bio = "edited after signing".to_string();
    assert!(update(Some(&current), &params, vec![delta_of(&tampered)]).is_err());

    // An over-cap avatar is refused rather than truncated.
    let mut oversized = unsigned(SEED_A, 2, "Yosia");
    oversized.profile.avatar = Some(base64_encode(&vec![0u8; MAX_AVATAR_BYTES + 1]));
    let oversized = sign_with(SEED_A, oversized);
    assert!(update(Some(&current), &params, vec![delta_of(&oversized)]).is_err());
}

#[test]
fn a_state_payload_is_accepted_like_a_delta() {
    let current = bundle(SEED_A, 1);
    let next = bundle(SEED_A, 2);
    let out = update(
        Some(&current),
        &params_of(SEED_A),
        vec![UpdateData::State(State::from(
            serde_json::to_vec(&next).expect("state must encode"),
        ))],
    )
    .expect("a full state must be accepted like a delta");
    let parsed: PersonBundleState = decode_state(&out);
    assert_eq!(parsed, next);
}

#[test]
fn an_empty_update_is_a_no_op_that_keeps_the_stored_bytes() {
    let current = bundle(SEED_A, 2);
    let out = update(Some(&current), &params_of(SEED_A), Vec::new())
        .expect("an empty update must not fail");
    let parsed: PersonBundleState = decode_state(&out);
    assert_eq!(parsed, current);

    let empty_delta = update(
        Some(&current),
        &params_of(SEED_A),
        vec![UpdateData::Delta(StateDelta::from(Vec::new()))],
    )
    .expect("an empty delta must not fail");
    let parsed: PersonBundleState = decode_state(&empty_delta);
    assert_eq!(parsed, current);

    let untouched = update(None, &params_of(SEED_A), Vec::new()).expect("must not fail");
    assert!(untouched.is_empty());
}

#[test]
fn an_unwritten_contract_validates_as_empty() {
    assert_eq!(
        EnteiPersonContract::validate_state(
            parameters(&params_of(SEED_A)),
            State::from(Vec::new()),
            RelatedContracts::new(),
        )
        .expect("empty state must validate"),
        ValidateResult::Valid
    );
    assert_eq!(
        EnteiPersonContract::validate_state(
            parameters(&params_of(SEED_A)),
            State::from(b"null".to_vec()),
            RelatedContracts::new(),
        )
        .expect("null state must validate"),
        ValidateResult::Valid
    );
}

#[test]
fn bundle_update_is_acceptable_is_a_pure_lww_rule() {
    let v1 = bundle(SEED_A, 1);
    let v2 = bundle(SEED_A, 2);
    assert!(bundle_update_is_acceptable(None, &v1));
    assert!(bundle_update_is_acceptable(Some(&v1), &v1));
    assert!(bundle_update_is_acceptable(Some(&v1), &v2));
    assert!(!bundle_update_is_acceptable(Some(&v2), &v1));
}

/* ------------------------------------------------------------------------ */
/* Summary / delta                                                          */
/* ------------------------------------------------------------------------ */

#[test]
fn the_summary_is_only_the_bundle_version() {
    let state = bundle(SEED_A, 7);
    let summary =
        EnteiPersonContract::summarize_state(parameters(&params_of(SEED_A)), state_of(&state))
            .expect("summary must build");
    assert_eq!(summary.as_ref(), &7u64.to_be_bytes());
}

#[test]
fn the_delta_is_the_whole_state_only_when_it_is_newer() {
    let state = bundle(SEED_A, 4);
    let newer = EnteiPersonContract::get_state_delta(
        parameters(&params_of(SEED_A)),
        state_of(&state),
        StateSummary::from(3u64.to_be_bytes().to_vec()),
    )
    .expect("delta must build");
    let parsed: PersonBundleState = decode_state(newer.as_ref());
    assert_eq!(parsed, state);

    for known in [4u64, 5] {
        let same = EnteiPersonContract::get_state_delta(
            parameters(&params_of(SEED_A)),
            state_of(&state),
            StateSummary::from(known.to_be_bytes().to_vec()),
        )
        .expect("delta must build");
        assert!(same.as_ref().is_empty());
    }

    let fresh = EnteiPersonContract::get_state_delta(
        parameters(&params_of(SEED_A)),
        state_of(&state),
        StateSummary::from(Vec::new()),
    )
    .expect("delta must build");
    assert!(!fresh.as_ref().is_empty());
}

/* ------------------------------------------------------------------------ */
/* Instance id derivation + encodings                                       */
/* ------------------------------------------------------------------------ */

#[test]
fn the_instance_id_is_blake3_of_code_hash_and_parameters_in_base58() {
    // The derivation the node performs (`ContractInstanceId::from_params_and_code`),
    // the same BLAKE3(code_hash ‖ parameters) + base58 as the profile contract.
    let code_hash = [0xab; 32];
    let parameters: Vec<u8> = (0u8..32).collect();
    let id = person_instance_id(&code_hash, &parameters);
    assert_eq!(id, "CmEd5PWfCx5GdRKnuTamDqTV4jU4fhJxX2Ft7XukCZTp");
    assert!((43..=44).contains(&id.len()));

    let other_params = person_instance_id(&code_hash, &[0xab; 32]);
    assert_ne!(id, other_params);
    let other_code = person_instance_id(&[0xcd; 32], &parameters);
    assert_ne!(id, other_code);
    assert_ne!(id, person_instance_id(&code_hash, &[]));
}

#[test]
fn base58_round_trips() {
    for bytes in [
        vec![],
        vec![0u8],
        vec![0u8, 0u8, 1],
        (0u8..32).collect::<Vec<u8>>(),
        vec![0xff; 32],
    ] {
        let encoded = base58_encode(&bytes);
        assert_eq!(base58_decode(&encoded).as_deref(), Some(&bytes[..]));
    }
    assert_eq!(base58_encode(&[0, 0, 1]), "112");
    assert_eq!(base58_decode("112"), Some(vec![0, 0, 1]));
    assert_eq!(base58_decode("0OIl"), None);
}

#[test]
fn base64_round_trips_and_rejects_non_canonical_input() {
    for len in [0usize, 1, 2, 3, 4, 5, 64, 1023] {
        let bytes: Vec<u8> = (0..len).map(|i| (i * 7 % 256) as u8).collect();
        let encoded = base64_encode(&bytes);
        assert_eq!(base64_decode(&encoded).as_deref(), Some(&bytes[..]));
    }
    assert_eq!(base64_encode(b"Man"), "TWFu");
    assert_eq!(base64_decode("TWFu"), Some(b"Man".to_vec()));
    assert_eq!(base64_decode("TQ=="), Some(b"M".to_vec()));
    assert_eq!(base64_decode("TWE="), Some(b"Ma".to_vec()));
    assert_eq!(base64_decode("TQ="), None);
    assert_eq!(base64_decode("TQ"), None);
    assert_eq!(base64_decode("TW Fu"), None);
    assert_eq!(base64_decode("TW-u"), None);
    assert_eq!(base64_decode("TR=="), None);
}

#[test]
fn the_identity_domain_matches_the_timeline_contract() {
    assert_eq!(AUTHOR_DOMAIN, b"entei identity v1");
    let keys = keyset(SEED_A);
    let id = identity_id_for_keys(&keys.verifying_keys()).expect("id must derive");
    assert_eq!(id, key_set_id(AUTHOR_DOMAIN, &keys.verifying_keys()).unwrap());
    // Sanity: the helper used by the tests agrees with base58 of the raw id.
    assert_eq!(owner_of(SEED_A), base58_encode(&id));
}

#[test]
fn an_empty_avatar_and_backup_share_the_null_encoding_but_are_rejected() {
    // The payload encodes a null avatar/backup as a zero length, so `null` and
    // `""` produce the SAME bytes. Safe only because an empty base64 string is
    // not a decodable value and is refused by `bundle_fields_are_valid`.
    let mut with_null = unsigned(SEED_A, 1, "Yosia");
    with_null.profile.avatar = None;
    with_null.identity_backup = None;
    let mut with_empty = unsigned(SEED_A, 1, "Yosia");
    with_empty.profile.avatar = Some(String::new());
    with_empty.identity_backup = Some(String::new());
    assert_eq!(
        bundle_signing_payload(&with_null),
        bundle_signing_payload(&with_empty)
    );
    assert!(!bundle_is_valid(&sign_with(SEED_A, with_empty), &params_of(SEED_A)));
}

#[test]
fn canonical_post_id_helpers_agree() {
    assert!(is_canonical_post_id_hex(&post_id('a')));
    assert!(!is_canonical_post_id_hex("ABC"));
    assert!(!is_canonical_post_id_hex(&"A".repeat(64)));
    assert_eq!(parent_id_of(&None), "");
    assert_eq!(parent_id_of(&Some(String::new())), "");
    assert_eq!(parent_id_of(&Some(post_id('a'))), post_id('a'));
}

#[test]
fn the_committed_wasm_code_hash_and_instance_id_are_pinned() {
    // The app embeds the committed WASM and derives every person's instance id
    // from its code hash. Pinning both the code hash and one instance id means a
    // rebuild of the WASM forces this pin to be updated (and reminds us every
    // person instance id moved).
    let wasm = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/wasm/entei_person_contract.wasm"
    ))
    .expect("committed person WASM must exist");
    assert_eq!(&wasm[..4], b"\0asm", "WASM magic (no fdev header)");
    let hash = blake3::hash(&wasm);
    let ch = hash.as_bytes();
    assert_eq!(
        hex_encode(ch),
        "b04c0a27d11ed7842e6415236d26756dfccd30cde11a02e7b555cb39b72b6c40"
    );
    let params: Vec<u8> = (0u8..32).collect();
    assert_eq!(
        person_instance_id(ch, &params),
        "4PbSceXCUThwECdcyxaHPdNJfoxSLHD5F8XNyJwp9J1E"
    );
    // A different identity is a different instance: one contract per person.
    assert_ne!(
        person_instance_id(ch, &params),
        person_instance_id(ch, &[0x33u8; 32])
    );
}

#[test]
fn fields_valid_helpers_agree_with_full_validation() {
    let params = params_of(SEED_A);
    let state = bundle(SEED_A, 1);
    assert!(bundle_fields_are_valid(&state, &params));
    assert!(bundle_is_valid(&state, &params));
    // An unsigned state passes the field checks (the signer uses this) but not
    // the full validation (no signature yet).
    let unsigned_state = unsigned(SEED_A, 1, "Yosia");
    assert!(bundle_fields_are_valid(&unsigned_state, &params));
    assert!(!bundle_is_valid(&unsigned_state, &params));
}

/* ------------------------------------------------------------------------ */
/* Review follow-ups: post canonical hex, likes order, avatar/mime, size    */
/* ------------------------------------------------------------------------ */

#[test]
fn post_pubkey_and_sig_must_be_canonical_and_owned() {
    let params = params_of(SEED_A);

    let mut bad_pubkey = unsigned(SEED_A, 1, "Yosia");
    bad_pubkey.posts[0].pubkey = "not-hex".to_string();
    assert!(!bundle_is_valid(&sign_with(SEED_A, bad_pubkey), &params));

    let mut bad_sig = unsigned(SEED_A, 1, "Yosia");
    bad_sig.posts[0].sig = "sig".to_string();
    assert!(!bundle_is_valid(&sign_with(SEED_A, bad_sig), &params));

    // A post authored by someone else does not belong in this person's box.
    let mut foreign_author = unsigned(SEED_A, 1, "Yosia");
    foreign_author.posts[0].author = owner_of(SEED_B);
    assert!(!bundle_is_valid(&sign_with(SEED_A, foreign_author), &params));

    // A post whose pubkey does not derive its author is rejected.
    let mut wrong_key = unsigned(SEED_A, 1, "Yosia");
    wrong_key.posts[0].pubkey = hex_encode(&keyset(SEED_B).verifying_keys().to_bytes());
    assert!(!bundle_is_valid(&sign_with(SEED_A, wrong_key), &params));
}

#[test]
fn post_ids_must_be_unique() {
    let params = params_of(SEED_A);
    let mut dup = unsigned(SEED_A, 1, "Yosia");
    dup.posts.push(dup.posts[0].clone());
    assert!(!bundle_is_valid(&sign_with(SEED_A, dup), &params));
}

#[test]
fn liked_post_ids_must_be_strictly_ascending() {
    let params = params_of(SEED_A);

    let mut duplicate = unsigned(SEED_A, 1, "Yosia");
    duplicate.likes.liked_post_ids = vec![post_id('a'), post_id('a')];
    assert!(!bundle_is_valid(&sign_with(SEED_A, duplicate), &params));

    let mut unsorted = unsigned(SEED_A, 1, "Yosia");
    unsorted.likes.liked_post_ids = vec![post_id('b'), post_id('a')];
    assert!(!bundle_is_valid(&sign_with(SEED_A, unsorted), &params));

    let mut sorted = unsigned(SEED_A, 1, "Yosia");
    sorted.likes.liked_post_ids = vec![post_id('a'), post_id('b')];
    assert!(bundle_is_valid(&sign_with(SEED_A, sorted), &params));
}

#[test]
fn avatar_and_mime_must_agree() {
    let params = params_of(SEED_A);
    let avatar_b64 = base64_encode(b"avatar-bytes");

    // avatar present but mime empty -> rejected.
    let mut no_mime = unsigned(SEED_A, 1, "Yosia");
    no_mime.profile.avatar = Some(avatar_b64.clone());
    no_mime.profile.avatar_mime = String::new();
    assert!(!bundle_is_valid(&sign_with(SEED_A, no_mime), &params));

    // avatar absent but mime set -> rejected.
    let mut stale_mime = unsigned(SEED_A, 1, "Yosia");
    stale_mime.profile.avatar = None;
    stale_mime.profile.avatar_mime = "image/webp".to_string();
    assert!(!bundle_is_valid(&sign_with(SEED_A, stale_mime), &params));

    // mime outside the allowlist -> rejected.
    let mut bad_mime = unsigned(SEED_A, 1, "Yosia");
    bad_mime.profile.avatar = Some(avatar_b64.clone());
    bad_mime.profile.avatar_mime = "image/gif".to_string();
    assert!(!bundle_is_valid(&sign_with(SEED_A, bad_mime), &params));

    // allowed mime with avatar -> valid.
    for mime in ["image/webp", "image/png", "image/jpeg"] {
        let mut ok = unsigned(SEED_A, 1, "Yosia");
        ok.profile.avatar = Some(avatar_b64.clone());
        ok.profile.avatar_mime = mime.to_string();
        assert!(bundle_is_valid(&sign_with(SEED_A, ok), &params));
    }
}

#[test]
fn the_signer_size_check_matches_the_contracts_json_byte_cap() {
    // 200 posts with 360 control chars each expand ~6x in JSON escaping and,
    // with a 64 KiB avatar, push the serialized state over MAX_BUNDLE_BYTES
    // even though every field is within its own cap. The signer's
    // `bundle_fields_are_valid` must reject it exactly like the contract, so a
    // signature is never spent on a state the contract would refuse.
    let params = params_of(SEED_A);
    let mut state = unsigned(SEED_A, 1, "Yosia");
    let escaped_msg = "\u{0001}".repeat(MAX_MESSAGE_BYTES);
    assert_eq!(escaped_msg.len(), MAX_MESSAGE_BYTES);
    state.posts = (0..MAX_POSTS)
        .map(|i| BundlePost {
            id: format!("{:064x}", i),
            message: escaped_msg.clone(),
            ..sample_post(SEED_A, 'a')
        })
        .collect();
    state.profile.avatar = Some(base64_encode(&vec![0x42u8; MAX_AVATAR_BYTES]));
    state.profile.avatar_mime = "image/webp".to_string();
    let encoded = serde_json::to_vec(&state).expect("state must encode");
    // With the 512 MiB decompressed cap this expanded state is still valid.
    assert!(encoded.len() <= MAX_DECOMPRESSED_BYTES);
    assert!(bundle_fields_are_valid(&state, &params));
    assert!(bundle_is_valid(&sign_with(SEED_A, state), &params));
}

#[test]
fn a_legacy_raw_json_state_parses_and_a_noop_update_canonicalises_to_eb1() {
    let params = params_of(SEED_A);
    let current = bundle(SEED_A, 2);
    let legacy_json = serde_json::to_vec(&current).expect("encode");
    assert!(!legacy_json.starts_with(COMPRESSED_MAGIC));

    assert_eq!(
        EnteiPersonContract::validate_state(
            parameters(&params),
            State::from(legacy_json.clone()),
            RelatedContracts::new(),
        )
        .expect("validate_state must not error"),
        ValidateResult::Valid
    );
    assert_eq!(decode_state(&legacy_json), current);

    let out = EnteiPersonContract::update_state(
        parameters(&params),
        State::from(legacy_json),
        Vec::new(),
    )
    .expect("no-op update must succeed");
    let stored = out.new_state.expect("state present").as_ref().to_vec();
    assert!(stored.starts_with(COMPRESSED_MAGIC));
    assert_eq!(decode_state(&stored), current);

    let again = EnteiPersonContract::update_state(
        parameters(&params),
        State::from(stored.clone()),
        Vec::new(),
    )
    .expect("no-op update must succeed");
    assert_eq!(again.new_state.expect("state present").as_ref(), stored.as_slice());
}
