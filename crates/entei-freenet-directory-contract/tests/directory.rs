//! Unit tests for the directory contract: owner pinning, signature, the
//! last-write-wins version rule, empty-parameters enforcement, and the caps.
//!
//! These call `ContractInterface` directly against in-memory states; they do not
//! need a WASM runtime.

use entei_freenet_directory_contract::{
    base58_decode, base58_encode, directory_instance_id, directory_is_valid,
    directory_signing_payload, directory_state_payload, hex_encode, identity_id_for_keys,
    DirectoryPresence, DirectoryState, DirectoryTimeline, EnteiDirectoryContract, AUTHOR_DOMAIN,
    DIRECTORY_DOMAIN, DIRECTORY_OWNER_ID, MAX_ID_BYTES, MAX_PUBKEY_HEX_BYTES, MAX_SIG_HEX_BYTES,
    MAX_STATE_BYTES, MAX_TIMELINE_IDS, REQUIRED_ALGS, SCHEMA_VERSION,
};
use freenet_crypto::{key_set_id, SigningKeySet};
use freenet_stdlib::prelude::{
    CodeHash, ContractInterface, Parameters, RelatedContracts, State, StateDelta, StateSummary,
    UpdateData, ValidateResult,
};

/// Fixed seeds: the owner (the placeholder pinned in DIRECTORY_OWNER_ID) and
/// "someone else". Signing is deterministic across runs.
const SEED_OWNER: [u8; 32] = [0x11; 32];
const SEED_OTHER: [u8; 32] = [0x22; 32];

fn keyset(seed: [u8; 32]) -> SigningKeySet {
    SigningKeySet::from_seed(&seed, REQUIRED_ALGS).expect("fixed seed must derive a key set")
}

fn id_of(seed: [u8; 32]) -> String {
    let keys = keyset(seed);
    base58_encode(&identity_id_for_keys(&keys.verifying_keys()).expect("identity id must derive"))
}

/// A plausible contract id for timeline / presence fields (valid base58, 43–44
/// chars but content does not matter beyond the alphabet + caps).
const ID_A: &str = "CmEd5PWfCx5GdRKnuTamDqTV4jU4fhJxX2Ft7XukCZTp";
const ID_B: &str = "8u2AQ6qkiSmv5CGZfQ37F1WaUHM5YXMUiBNbMDp4CHCz";

fn unsigned(seed: [u8; 32], version: u64) -> DirectoryState {
    let keys = keyset(seed);
    DirectoryState {
        schema_version: SCHEMA_VERSION,
        version,
        timeline: DirectoryTimeline {
            default: ID_A.to_string(),
            shards: vec![ID_A.to_string(), ID_B.to_string()],
            retired: vec![ID_B.to_string()],
        },
        presence: DirectoryPresence {
            code: ID_B.to_string(),
        },
        updated_at: 1_790_000_000_000 + version,
        pubkey: hex_encode(&keys.verifying_keys().to_bytes()),
        sig: String::new(),
    }
}

fn sign_with(seed: [u8; 32], mut state: DirectoryState) -> DirectoryState {
    let keys = keyset(seed);
    let payload = directory_state_payload(&state);
    let sig = keys
        .sign(DIRECTORY_DOMAIN, &payload)
        .expect("signing must succeed");
    state.sig = hex_encode(&sig.to_bytes());
    state
}

/// Signed by the pinned owner seed.
fn directory(version: u64) -> DirectoryState {
    sign_with(SEED_OWNER, unsigned(SEED_OWNER, version))
}

fn parameters(bytes: &[u8]) -> Parameters<'static> {
    Parameters::from(bytes.to_vec())
}

fn state_of(state: &DirectoryState) -> State<'static> {
    State::from(serde_json::to_vec(state).expect("state must encode"))
}

fn delta_of(state: &DirectoryState) -> UpdateData<'static> {
    UpdateData::Delta(StateDelta::from(
        serde_json::to_vec(state).expect("state must encode"),
    ))
}

fn validate(state: &DirectoryState, params: &[u8]) -> ValidateResult {
    EnteiDirectoryContract::validate_state(
        parameters(params),
        state_of(state),
        RelatedContracts::new(),
    )
    .expect("validate_state must not error")
}

fn update(
    current: Option<&DirectoryState>,
    params: &[u8],
    data: Vec<UpdateData<'static>>,
) -> Result<Vec<u8>, freenet_stdlib::prelude::ContractError> {
    let bytes = match current {
        Some(state) => serde_json::to_vec(state).expect("state must encode"),
        None => Vec::new(),
    };
    let modification =
        EnteiDirectoryContract::update_state(parameters(params), State::from(bytes), data)?;
    match modification.new_state {
        Some(state) => Ok(state.as_ref().to_vec()),
        None => panic!("an update must produce a state, not a related-contract request"),
    }
}

/* ------------------------------------------------------------------------ */
/* Owner pinning + signature                                                */
/* ------------------------------------------------------------------------ */

#[test]
fn the_placeholder_owner_is_the_pinned_seed_identity() {
    // DIRECTORY_OWNER_ID is a placeholder for GoRakuDo's real public identity
    // id; it is the identity id of the fixed test seed so the happy path is
    // testable without any secret key in the repo.
    assert_eq!(id_of(SEED_OWNER), DIRECTORY_OWNER_ID);
    assert_ne!(id_of(SEED_OTHER), DIRECTORY_OWNER_ID);
    assert_eq!(base58_decode(DIRECTORY_OWNER_ID).map(|b| b.len()), Some(32));
}

#[test]
fn a_correctly_signed_directory_is_valid() {
    let state = directory(1);
    assert!(directory_is_valid(&state));
    assert_eq!(validate(&state, &[]), ValidateResult::Valid);
}

#[test]
fn a_directory_signed_by_a_non_owner_is_invalid() {
    // Correctly signed by someone else: the owner binding fails before the
    // signature is even reached.
    let state = sign_with(SEED_OTHER, unsigned(SEED_OTHER, 1));
    assert!(!directory_is_valid(&state));
    assert_eq!(validate(&state, &[]), ValidateResult::Invalid);
    // And the update path refuses it too.
    assert!(update(None, &[], vec![delta_of(&state)]).is_err());
}

#[test]
fn an_owner_pubkey_with_a_foreign_signature_is_invalid() {
    // Owner's pubkey copied into a record signed by another key: the pubkey
    // binding passes, the signature must fail.
    let other = keyset(SEED_OTHER);
    let mut state = unsigned(SEED_OWNER, 1);
    let payload = directory_state_payload(&state);
    let sig = other.sign(DIRECTORY_DOMAIN, &payload).unwrap();
    state.sig = hex_encode(&sig.to_bytes());
    assert!(!directory_is_valid(&state));
    assert_eq!(validate(&state, &[]), ValidateResult::Invalid);
}

#[test]
fn tampering_with_any_signed_field_is_invalid() {
    let base = directory(1);

    let mut changed_default = base.clone();
    changed_default.timeline.default = ID_B.to_string();
    assert!(!directory_is_valid(&changed_default));

    let mut added_shard = base.clone();
    added_shard.timeline.shards.push(ID_B.to_string());
    assert!(!directory_is_valid(&added_shard));

    let mut changed_retired = base.clone();
    changed_retired.timeline.retired.clear();
    assert!(!directory_is_valid(&changed_retired));

    let mut changed_presence = base.clone();
    changed_presence.presence.code = ID_A.to_string();
    assert!(!directory_is_valid(&changed_presence));

    let mut reversioned = base.clone();
    reversioned.version = 2;
    assert!(!directory_is_valid(&reversioned));

    let mut reupdated = base;
    reupdated.updated_at += 1;
    assert!(!directory_is_valid(&reupdated));
}

#[test]
fn non_empty_parameters_are_invalid() {
    // The directory is a single instance: any parameters (even 32 bytes) are
    // refused by both validate_state and update_state.
    let state = directory(1);
    assert_eq!(validate(&state, &[0u8; 32]), ValidateResult::Invalid);
    assert_eq!(validate(&state, &[1]), ValidateResult::Invalid);
    assert!(update(None, &[0u8; 32], vec![delta_of(&state)]).is_err());
}

#[test]
fn schema_version_must_be_one() {
    let mut state = unsigned(SEED_OWNER, 1);
    state.schema_version = 2;
    let state = sign_with(SEED_OWNER, state);
    assert!(!directory_is_valid(&state));
    assert_eq!(validate(&state, &[]), ValidateResult::Invalid);
}

/* ------------------------------------------------------------------------ */
/* Caps                                                                     */
/* ------------------------------------------------------------------------ */

#[test]
fn field_caps_are_enforced() {
    let mut empty_default = unsigned(SEED_OWNER, 1);
    empty_default.timeline.default = String::new();
    assert!(!directory_is_valid(&sign_with(SEED_OWNER, empty_default)));

    let mut long_id = unsigned(SEED_OWNER, 1);
    long_id.timeline.default = "a".repeat(MAX_ID_BYTES + 1);
    assert!(!directory_is_valid(&sign_with(SEED_OWNER, long_id)));

    let mut non_base58 = unsigned(SEED_OWNER, 1);
    non_base58.timeline.default = "not base58!".to_string();
    assert!(!directory_is_valid(&sign_with(SEED_OWNER, non_base58)));

    let mut too_many_shards = unsigned(SEED_OWNER, 1);
    too_many_shards.timeline.shards = vec![ID_A.to_string(); MAX_TIMELINE_IDS + 1];
    assert!(!directory_is_valid(&sign_with(SEED_OWNER, too_many_shards)));

    // Exactly at the cap is fine.
    let mut max_shards = unsigned(SEED_OWNER, 1);
    max_shards.timeline.shards = vec![ID_A.to_string(); MAX_TIMELINE_IDS];
    assert!(directory_is_valid(&sign_with(SEED_OWNER, max_shards)));

    let mut too_many_retired = unsigned(SEED_OWNER, 1);
    too_many_retired.timeline.retired = vec![ID_A.to_string(); MAX_TIMELINE_IDS + 1];
    assert!(!directory_is_valid(&sign_with(
        SEED_OWNER,
        too_many_retired
    )));

    let mut bad_shard = unsigned(SEED_OWNER, 1);
    bad_shard.timeline.shards = vec!["bad id".to_string()];
    assert!(!directory_is_valid(&sign_with(SEED_OWNER, bad_shard)));

    let mut empty_presence = unsigned(SEED_OWNER, 1);
    empty_presence.presence.code = String::new();
    assert!(!directory_is_valid(&sign_with(SEED_OWNER, empty_presence)));

    let mut long_presence = unsigned(SEED_OWNER, 1);
    long_presence.presence.code = "a".repeat(MAX_ID_BYTES + 1);
    assert!(!directory_is_valid(&sign_with(SEED_OWNER, long_presence)));

    let mut version_zero = unsigned(SEED_OWNER, 0);
    assert!(!directory_is_valid(&sign_with(
        SEED_OWNER,
        version_zero.clone()
    )));
    version_zero.version = 1;
    assert!(directory_is_valid(&sign_with(SEED_OWNER, version_zero)));

    // Bibliographic caps on pubkey/sig hex keep their constants pinned.
    assert!(MAX_PUBKEY_HEX_BYTES < MAX_SIG_HEX_BYTES);
}

#[test]
fn a_state_over_the_byte_cap_is_rejected() {
    // Shard ids can only use 64 chars each; get over 16 KiB with the retired
    // array at max: 64 * 128 * 2 = 16384 bytes of ids alone, plus JSON.
    let long = "a".repeat(MAX_ID_BYTES);
    let mut big = unsigned(SEED_OWNER, 1);
    big.timeline.shards = vec![long.clone(); MAX_TIMELINE_IDS];
    big.timeline.retired = vec![long; MAX_TIMELINE_IDS];
    let big = sign_with(SEED_OWNER, big);
    assert!(serde_json::to_vec(&big).unwrap().len() > MAX_STATE_BYTES);
    assert!(directory_is_valid(&big), "fields alone are within caps");
    assert_eq!(validate(&big, &[]), ValidateResult::Invalid);
    assert!(update(None, &[], vec![delta_of(&big)]).is_err());
}

/* ------------------------------------------------------------------------ */
/* Updates (last-write-wins)                                                */
/* ------------------------------------------------------------------------ */

#[test]
fn the_first_publish_is_accepted() {
    let state = directory(1);
    let out = update(None, &[], vec![delta_of(&state)]).expect("first publish must be accepted");
    let parsed: DirectoryState = serde_json::from_slice(&out).expect("state must decode");
    assert_eq!(parsed, state);
}

#[test]
fn a_strictly_newer_version_replaces_the_state() {
    let first = directory(1);
    let mut second_unsigned = unsigned(SEED_OWNER, 2);
    second_unsigned.timeline.default = ID_B.to_string();
    let second = sign_with(SEED_OWNER, second_unsigned);
    let out = update(Some(&first), &[], vec![delta_of(&second)])
        .expect("a newer version must be accepted");
    let parsed: DirectoryState = serde_json::from_slice(&out).expect("state must decode");
    assert_eq!(parsed, second);
    assert_eq!(parsed.timeline.default, ID_B);
}

#[test]
fn an_equal_version_is_rejected() {
    let current = directory(2);
    let mut fork_unsigned = unsigned(SEED_OWNER, 2);
    fork_unsigned.timeline.default = ID_B.to_string();
    let fork = sign_with(SEED_OWNER, fork_unsigned);
    // Same version, different body.
    assert!(update(Some(&current), &[], vec![delta_of(&fork)]).is_err());
    // Same version, same body: still refused (strict monotonicity).
    assert!(update(Some(&current), &[], vec![delta_of(&current)]).is_err());
}

#[test]
fn a_replayed_older_version_is_rejected() {
    let current = directory(3);
    let old = directory(1);
    assert!(update(Some(&current), &[], vec![delta_of(&old)]).is_err());
}

#[test]
fn a_tampered_or_foreign_delta_is_rejected() {
    let current = directory(1);

    // Validly signed by the non-owner.
    let foreign = sign_with(SEED_OTHER, unsigned(SEED_OTHER, 2));
    assert!(update(Some(&current), &[], vec![delta_of(&foreign)]).is_err());

    // Owner identity, but the body was edited after signing.
    let mut tampered = directory(2);
    tampered.presence.code = ID_A.to_string();
    assert!(update(Some(&current), &[], vec![delta_of(&tampered)]).is_err());
}

#[test]
fn a_state_payload_is_accepted_like_a_delta() {
    let current = directory(1);
    let next = directory(2);
    let out = update(
        Some(&current),
        &[],
        vec![UpdateData::State(State::from(
            serde_json::to_vec(&next).expect("state must encode"),
        ))],
    )
    .expect("a full state must be accepted like a delta");
    let parsed: DirectoryState = serde_json::from_slice(&out).expect("state must decode");
    assert_eq!(parsed, next);
}

#[test]
fn an_empty_update_is_a_no_op_that_keeps_the_stored_bytes() {
    let current = directory(2);
    let out = update(Some(&current), &[], Vec::new()).expect("an empty update must not fail");
    let parsed: DirectoryState = serde_json::from_slice(&out).expect("state must decode");
    assert_eq!(parsed, current);

    let empty_delta = update(
        Some(&current),
        &[],
        vec![UpdateData::Delta(StateDelta::from(Vec::new()))],
    )
    .expect("an empty delta must not fail");
    let parsed: DirectoryState = serde_json::from_slice(&empty_delta).expect("state must decode");
    assert_eq!(parsed, current);

    let untouched = update(None, &[], Vec::new()).expect("must not fail");
    assert!(untouched.is_empty());
}

#[test]
fn an_unwritten_contract_validates_as_empty() {
    assert_eq!(
        EnteiDirectoryContract::validate_state(
            parameters(&[]),
            State::from(Vec::new()),
            RelatedContracts::new(),
        )
        .expect("empty state must validate"),
        ValidateResult::Valid
    );
    assert_eq!(
        EnteiDirectoryContract::validate_state(
            parameters(&[]),
            State::from(b"null".to_vec()),
            RelatedContracts::new(),
        )
        .expect("null state must validate"),
        ValidateResult::Valid
    );
}

/* ------------------------------------------------------------------------ */
/* Summary / delta                                                          */
/* ------------------------------------------------------------------------ */

#[test]
fn the_summary_is_only_the_version() {
    let state = directory(7);
    let summary = EnteiDirectoryContract::summarize_state(parameters(&[]), state_of(&state))
        .expect("summary must build");
    assert_eq!(summary.as_ref(), &7u64.to_be_bytes());
}

#[test]
fn the_delta_is_the_whole_state_only_when_it_is_newer() {
    let state = directory(4);
    let newer = EnteiDirectoryContract::get_state_delta(
        parameters(&[]),
        state_of(&state),
        StateSummary::from(3u64.to_be_bytes().to_vec()),
    )
    .expect("delta must build");
    let parsed: DirectoryState = serde_json::from_slice(newer.as_ref()).expect("delta decodes");
    assert_eq!(parsed, state);

    for known in [4u64, 5] {
        let same = EnteiDirectoryContract::get_state_delta(
            parameters(&[]),
            state_of(&state),
            StateSummary::from(known.to_be_bytes().to_vec()),
        )
        .expect("delta must build");
        assert!(same.as_ref().is_empty());
    }

    let fresh = EnteiDirectoryContract::get_state_delta(
        parameters(&[]),
        state_of(&state),
        StateSummary::from(Vec::new()),
    )
    .expect("delta must build");
    assert!(!fresh.as_ref().is_empty());
}

/* ------------------------------------------------------------------------ */
/* Payload + instance id                                                    */
/* ------------------------------------------------------------------------ */

#[test]
fn the_signing_payload_is_length_prefixed_and_order_sensitive() {
    let state = directory(1);
    assert_eq!(
        directory_state_payload(&state),
        directory_signing_payload(
            &state.timeline.default,
            &state.timeline.shards,
            &state.timeline.retired,
            &state.presence.code,
            state.version,
            state.updated_at,
        )
    );
    // Swapping shards vs retired must change the payload (each list carries
    // its own count, so the two lists can never be confused).
    let swapped = directory_signing_payload(
        &state.timeline.default,
        &state.timeline.retired,
        &state.timeline.shards,
        &state.presence.code,
        state.version,
        state.updated_at,
    );
    assert_ne!(directory_state_payload(&state), swapped);
    // Domain is fixed.
    assert_eq!(DIRECTORY_DOMAIN, b"entei directory v1");
    assert_eq!(AUTHOR_DOMAIN, b"entei identity v1");
}

#[test]
fn the_instance_id_is_blake3_of_code_hash_and_parameters_in_base58() {
    // Frozen vector: the derivation the node performs
    // (`ContractKey::from_params_and_code`).
    let code_hash = [0xab; 32];
    let id = directory_instance_id(&code_hash[..], &[]);
    assert!((43..=44).contains(&id.len()));
    // Any parameters (even empty) still feed the same hash: the directory's
    // root instance is the empty-parameters one.
    let with_params = directory_instance_id(&code_hash, &[0x00; 32]);
    assert_ne!(id, with_params);
    let other_code = directory_instance_id(&[0xcd; 32], &[]);
    assert_ne!(id, other_code);
    assert_eq!(id, directory_instance_id(&code_hash[..], &[]));
}

#[test]
fn the_wasm_artifact_derives_the_documented_root_instance_id() {
    // Pinned so a WASM rebuild that is not reflected in wasm/README.md (and
    // later in src-tauri's host key) fails loudly.
    let bytes = include_bytes!("../wasm/entei_directory_contract.wasm");
    assert_eq!(
        &bytes[..4],
        b"\0asm",
        "must be a raw WASM module, not fdev output"
    );
    let code_hash = CodeHash::from_code(bytes);
    assert_eq!(
        directory_instance_id(&code_hash[..], &[]),
        "73UK5aMA1oQMzhZCPD7nna7Dd1xtJqhoVXTQAQZZRzsz"
    );
}

#[test]
fn the_identity_domain_matches_the_timeline_contract() {
    assert_eq!(AUTHOR_DOMAIN, b"entei identity v1");
    let keys = keyset(SEED_OWNER);
    let id = identity_id_for_keys(&keys.verifying_keys()).expect("id must derive");
    assert_eq!(
        id,
        key_set_id(AUTHOR_DOMAIN, &keys.verifying_keys()).unwrap()
    );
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
    assert_eq!(base58_decode("0OIl"), None);
}
