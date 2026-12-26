//! Unit tests for the directory contract: admin rule (first-writer + admins),
//! signature, the last-write-wins version rule, empty-parameters enforcement,
//! and the caps.
//!
//! These call `ContractInterface` directly against in-memory states; they do not
//! need a WASM runtime.

use entei_freenet_directory_contract::{
    base58_decode, base58_encode, directory_instance_id, directory_is_valid, directory_signer_id,
    directory_signing_payload, directory_state_payload, hex_encode, identity_id_for_keys,
    DirectoryPresence, DirectoryState, DirectoryTimeline, EnteiDirectoryContract, AUTHOR_DOMAIN,
    DIRECTORY_DOMAIN, MAX_ADMINS, MAX_ID_BYTES, MAX_PUBKEY_HEX_BYTES, MAX_SIG_HEX_BYTES,
    MAX_STATE_BYTES, MAX_TIMELINE_IDS, MIN_ADMINS, REQUIRED_ALGS, SCHEMA_VERSION,
};
use freenet_crypto::{key_set_id, SigningKeySet};
use freenet_stdlib::prelude::{
    CodeHash, ContractInterface, Parameters, RelatedContracts, State, StateDelta, StateSummary,
    UpdateData, ValidateResult,
};

/// Fixed seeds: signing is deterministic across runs and distinct seeds give us
/// "different identities".
const SEED_A: [u8; 32] = [0x11; 32];
const SEED_B: [u8; 32] = [0x22; 32];
const SEED_C: [u8; 32] = [0x33; 32];

fn keyset(seed: [u8; 32]) -> SigningKeySet {
    SigningKeySet::from_seed(&seed, REQUIRED_ALGS).expect("fixed seed must derive a key set")
}

/// The base58 identity id of a seed — what `admins` lists.
fn id_of(seed: [u8; 32]) -> String {
    let keys = keyset(seed);
    base58_encode(&identity_id_for_keys(&keys.verifying_keys()).expect("identity id must derive"))
}

/// A plausible contract id for timeline / presence fields (valid base58).
const ID_A: &str = "CmEd5PWfCx5GdRKnuTamDqTV4jU4fhJxX2Ft7XukCZTp";
const ID_B: &str = "8u2AQ6qkiSmv5CGZfQ37F1WaUHM5YXMUiBNbMDp4CHCz";

fn unsigned(seed: [u8; 32], version: u64, admins: Vec<String>) -> DirectoryState {
    let keys = keyset(seed);
    DirectoryState {
        schema_version: SCHEMA_VERSION,
        version,
        admins,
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

/// Signed by A, A is the sole admin.
fn directory(version: u64) -> DirectoryState {
    sign_with(SEED_A, unsigned(SEED_A, version, vec![id_of(SEED_A)]))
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
/* Admin rule + signature                                                   */
/* ------------------------------------------------------------------------ */

#[test]
fn a_correctly_signed_directory_is_valid() {
    let state = directory(1);
    assert!(directory_is_valid(&state));
    assert_eq!(validate(&state, &[]), ValidateResult::Valid);
    assert_eq!(
        directory_signer_id(&state).as_deref(),
        Some(id_of(SEED_A).as_str())
    );
}

#[test]
fn a_bad_signature_is_invalid() {
    // Owner pubkey copied into a record signed by another key: fields are
    // structurally valid, the signature must fail.
    let other = keyset(SEED_B);
    let mut state = unsigned(SEED_A, 1, vec![id_of(SEED_A)]);
    let payload = directory_state_payload(&state);
    let sig = other.sign(DIRECTORY_DOMAIN, &payload).unwrap();
    state.sig = hex_encode(&sig.to_bytes());
    assert!(!directory_is_valid(&state));
    assert_eq!(validate(&state, &[]), ValidateResult::Invalid);

    // Empty and non-hex signatures.
    let mut empty_sig = directory(1);
    empty_sig.sig = String::new();
    assert!(!directory_is_valid(&empty_sig));
    let mut bad_hex = directory(1);
    bad_hex.sig = "zz".to_string();
    assert!(!directory_is_valid(&bad_hex));
}

#[test]
fn tampering_with_any_signed_field_is_invalid() {
    let base = directory(1);

    let mut changed_admins = base.clone();
    changed_admins.admins = vec![id_of(SEED_B)];
    assert!(!directory_is_valid(&changed_admins));

    let mut added_admin = base.clone();
    added_admin.admins.push(id_of(SEED_B));
    assert!(!directory_is_valid(&added_admin));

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
    let mut state = unsigned(SEED_A, 1, vec![id_of(SEED_A)]);
    state.schema_version = 2;
    let state = sign_with(SEED_A, state);
    assert!(!directory_is_valid(&state));
    assert_eq!(validate(&state, &[]), ValidateResult::Invalid);
}

/* ------------------------------------------------------------------------ */
/* Caps                                                                     */
/* ------------------------------------------------------------------------ */

#[test]
fn admin_list_caps_are_enforced() {
    // Empty admin list: never valid (state could never be updated).
    let mut empty = unsigned(SEED_A, 1, Vec::new());
    assert_eq!(empty.admins.len(), MIN_ADMINS - 1);
    assert!(!directory_is_valid(&sign_with(SEED_A, empty.clone())));
    empty.admins = vec![id_of(SEED_A)];
    assert!(directory_is_valid(&sign_with(SEED_A, empty)));

    // Exactly MAX_ADMINS is fine; one more is refused.
    let mut max = unsigned(SEED_A, 1, vec![id_of(SEED_A); MAX_ADMINS]);
    assert!(directory_is_valid(&sign_with(SEED_A, max.clone())));
    max.admins.push(id_of(SEED_B));
    assert!(!directory_is_valid(&sign_with(SEED_A, max)));

    // Each admin must be a valid base58 32-byte identity id.
    for bad in [
        String::new(),
        "not base58!".to_string(),
        "abc".to_string(), // decodes to fewer than 32 bytes
        "a".repeat(MAX_ID_BYTES + 1),
    ] {
        let mut state = unsigned(SEED_A, 1, vec![id_of(SEED_A), bad]);
        assert!(!directory_is_valid(&sign_with(SEED_A, state.clone())));
        state.admins = vec![id_of(SEED_A)];
        assert!(directory_is_valid(&sign_with(SEED_A, state)));
    }
}

#[test]
fn field_caps_are_enforced() {
    let admins = vec![id_of(SEED_A)];

    let mut empty_default = unsigned(SEED_A, 1, admins.clone());
    empty_default.timeline.default = String::new();
    assert!(!directory_is_valid(&sign_with(SEED_A, empty_default)));

    let mut long_id = unsigned(SEED_A, 1, admins.clone());
    long_id.timeline.default = "a".repeat(MAX_ID_BYTES + 1);
    assert!(!directory_is_valid(&sign_with(SEED_A, long_id)));

    let mut non_base58 = unsigned(SEED_A, 1, admins.clone());
    non_base58.timeline.default = "not base58!".to_string();
    assert!(!directory_is_valid(&sign_with(SEED_A, non_base58)));

    let mut too_many_shards = unsigned(SEED_A, 1, admins.clone());
    too_many_shards.timeline.shards = vec![ID_A.to_string(); MAX_TIMELINE_IDS + 1];
    assert!(!directory_is_valid(&sign_with(SEED_A, too_many_shards)));

    // Exactly at the cap is fine.
    let mut max_shards = unsigned(SEED_A, 1, admins.clone());
    max_shards.timeline.shards = vec![ID_A.to_string(); MAX_TIMELINE_IDS];
    assert!(directory_is_valid(&sign_with(SEED_A, max_shards)));

    let mut too_many_retired = unsigned(SEED_A, 1, admins.clone());
    too_many_retired.timeline.retired = vec![ID_A.to_string(); MAX_TIMELINE_IDS + 1];
    assert!(!directory_is_valid(&sign_with(SEED_A, too_many_retired)));

    let mut bad_shard = unsigned(SEED_A, 1, admins.clone());
    bad_shard.timeline.shards = vec!["bad id".to_string()];
    assert!(!directory_is_valid(&sign_with(SEED_A, bad_shard)));

    let mut empty_presence = unsigned(SEED_A, 1, admins.clone());
    empty_presence.presence.code = String::new();
    assert!(!directory_is_valid(&sign_with(SEED_A, empty_presence)));

    let mut long_presence = unsigned(SEED_A, 1, admins);
    long_presence.presence.code = "a".repeat(MAX_ID_BYTES + 1);
    assert!(!directory_is_valid(&sign_with(SEED_A, long_presence)));

    let mut version_zero = unsigned(SEED_A, 0, vec![id_of(SEED_A)]);
    assert!(!directory_is_valid(&sign_with(
        SEED_A,
        version_zero.clone()
    )));
    version_zero.version = 1;
    assert!(directory_is_valid(&sign_with(SEED_A, version_zero)));

    // Bibliographic caps on pubkey/sig hex keep their constants pinned.
    assert!(MAX_PUBKEY_HEX_BYTES < MAX_SIG_HEX_BYTES);
}

#[test]
fn a_state_over_the_byte_cap_is_rejected() {
    // 8 admins (44 chars) + 64 shards + 64 retired of 128 chars each: the
    // ids alone are > 16 KiB, before JSON punctuation.
    let long = "a".repeat(MAX_ID_BYTES);
    let mut big = unsigned(SEED_A, 1, (0..MAX_ADMINS).map(|_| id_of(SEED_A)).collect());
    big.timeline.shards = vec![long.clone(); MAX_TIMELINE_IDS];
    big.timeline.retired = vec![long; MAX_TIMELINE_IDS];
    let big = sign_with(SEED_A, big);
    assert!(serde_json::to_vec(&big).unwrap().len() > MAX_STATE_BYTES);
    assert!(directory_is_valid(&big), "fields alone are within caps");
    assert_eq!(validate(&big, &[]), ValidateResult::Invalid);
    assert!(update(None, &[], vec![delta_of(&big)]).is_err());
}

/* ------------------------------------------------------------------------ */
/* Updates (first-writer + admins, last-write-wins)                         */
/* ------------------------------------------------------------------------ */

#[test]
fn the_first_publish_is_accepted_from_any_signer_who_lists_itself() {
    // Signer A, admins = [A].
    let state_a = directory(1);
    let out = update(None, &[], vec![delta_of(&state_a)]).expect("first publish must be accepted");
    let parsed: DirectoryState = serde_json::from_slice(&out).expect("state must decode");
    assert_eq!(parsed, state_a);

    // Signer B, admins = [A, B]: signer included, other admins free.
    let state_b = sign_with(
        SEED_B,
        unsigned(SEED_B, 1, vec![id_of(SEED_A), id_of(SEED_B)]),
    );
    let out = update(None, &[], vec![delta_of(&state_b)]).expect("first publish must be accepted");
    let parsed: DirectoryState = serde_json::from_slice(&out).expect("state must decode");
    assert_eq!(parsed, state_b);
}

#[test]
fn a_first_publish_whose_signer_is_not_in_admins_is_rejected() {
    let state = sign_with(SEED_B, unsigned(SEED_B, 1, vec![id_of(SEED_A)]));
    assert!(directory_is_valid(&state), "structurally + signature valid");
    assert!(update(None, &[], vec![delta_of(&state)]).is_err());
}

#[test]
fn an_admin_can_update_and_the_version_must_strictly_increase() {
    let first = directory(1);
    let mut second_unsigned = unsigned(SEED_A, 2, vec![id_of(SEED_A)]);
    second_unsigned.timeline.default = ID_B.to_string();
    let second = sign_with(SEED_A, second_unsigned);
    let out = update(Some(&first), &[], vec![delta_of(&second)])
        .expect("an admin update must be accepted");
    let parsed: DirectoryState = serde_json::from_slice(&out).expect("state must decode");
    assert_eq!(parsed, second);

    // Equal version (same or different body) is refused.
    let current = directory(2);
    let mut fork_unsigned = unsigned(SEED_A, 2, vec![id_of(SEED_A)]);
    fork_unsigned.timeline.default = ID_B.to_string();
    let fork = sign_with(SEED_A, fork_unsigned);
    assert!(update(Some(&current), &[], vec![delta_of(&fork)]).is_err());
    assert!(update(Some(&current), &[], vec![delta_of(&current)]).is_err());

    // Replayed older version is refused.
    assert!(update(Some(&current), &[], vec![delta_of(&first)]).is_err());
}

#[test]
fn a_non_admin_is_rejected() {
    let current = directory(1); // admins = [A]
                                // B tries to take over (listing itself), version 2.
    let takeover = sign_with(SEED_B, unsigned(SEED_B, 2, vec![id_of(SEED_B)]));
    assert!(update(Some(&current), &[], vec![delta_of(&takeover)]).is_err());
    // B also fails if it keeps A in admins.
    let polite = sign_with(
        SEED_B,
        unsigned(SEED_B, 2, vec![id_of(SEED_A), id_of(SEED_B)]),
    );
    assert!(update(Some(&current), &[], vec![delta_of(&polite)]).is_err());
    // Unchanged state from a non-admin is refused as well.
    let plain = sign_with(SEED_B, unsigned(SEED_B, 1, vec![id_of(SEED_A)]));
    assert!(update(None, &[], vec![delta_of(&plain)]).is_err());
}

#[test]
fn admins_can_be_swapped_and_self_removal_is_allowed() {
    let current = directory(1); // admins = [A], signed by A

    // A hands over to B and removes itself in the same update.
    let handover = sign_with(SEED_B, unsigned(SEED_B, 2, vec![id_of(SEED_B)]));
    // ...signed by B is NOT allowed yet (B is not in current.admins).
    assert!(update(Some(&current), &[], vec![delta_of(&handover)]).is_err());

    // A signs the handover to admins = [B].
    let handover_by_a = {
        let mut s = unsigned(SEED_A, 2, vec![id_of(SEED_B)]);
        s.sig = String::new();
        sign_with(SEED_A, s)
    };
    let out = update(Some(&current), &[], vec![delta_of(&handover_by_a)])
        .expect("admin may rotate the admin set");
    let stored: DirectoryState = serde_json::from_slice(&out).expect("state must decode");
    assert_eq!(stored.admins, vec![id_of(SEED_B)]);

    // A is no longer admin: refused.
    let by_a = sign_with(SEED_A, unsigned(SEED_A, 3, vec![id_of(SEED_A)]));
    assert!(update(Some(&stored), &[], vec![delta_of(&by_a)]).is_err());

    // B is admin: accepted, and B can add C alongside itself.
    let by_b = sign_with(
        SEED_B,
        unsigned(SEED_B, 3, vec![id_of(SEED_B), id_of(SEED_C)]),
    );
    let out = update(Some(&stored), &[], vec![delta_of(&by_b)]).expect("the new admin may update");
    let stored2: DirectoryState = serde_json::from_slice(&out).expect("state must decode");
    assert_eq!(stored2.admins, vec![id_of(SEED_B), id_of(SEED_C)]);

    // C is admin now: accepted.
    let by_c = sign_with(
        SEED_C,
        unsigned(SEED_C, 4, vec![id_of(SEED_B), id_of(SEED_C)]),
    );
    update(Some(&stored2), &[], vec![delta_of(&by_c)]).expect("a listed co-admin may update");
}

#[test]
fn a_single_update_can_publish_and_then_update_by_an_admin() {
    // The admin check is against the state being replaced: with no stored
    // state the first candidate only needs to list its signer; the second
    // candidate is checked against the first candidate's admins.
    let first = directory(1); // signer A, admins [A]
    let second = {
        let mut s = unsigned(SEED_A, 2, vec![id_of(SEED_A)]);
        s.timeline.default = ID_B.to_string();
        sign_with(SEED_A, s)
    };
    let out = update(None, &[], vec![delta_of(&first), delta_of(&second)])
        .expect("publish + admin update in one delta must be accepted");
    let parsed: DirectoryState = serde_json::from_slice(&out).expect("state must decode");
    assert_eq!(parsed, second);

    // A second candidate from a non-admin of the first is still refused.
    let foreign = sign_with(SEED_B, unsigned(SEED_B, 2, vec![id_of(SEED_B)]));
    assert!(update(None, &[], vec![delta_of(&first), delta_of(&foreign)]).is_err());
}

#[test]
fn a_tampered_delta_is_rejected() {
    let current = directory(1);

    let mut tampered = directory(2);
    tampered.presence.code = ID_A.to_string();
    assert!(update(Some(&current), &[], vec![delta_of(&tampered)]).is_err());

    let mut bad_admin = unsigned(SEED_A, 2, vec![id_of(SEED_A)]);
    bad_admin.admins.push("bad".to_string());
    let bad_admin = sign_with(SEED_A, bad_admin);
    assert!(update(Some(&current), &[], vec![delta_of(&bad_admin)]).is_err());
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
            &state.admins,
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
        &state.admins,
        &state.timeline.default,
        &state.timeline.retired,
        &state.timeline.shards,
        &state.presence.code,
        state.version,
        state.updated_at,
    );
    assert_ne!(directory_state_payload(&state), swapped);
    // Changing the admin list changes the payload.
    let mut admins = state.admins.clone();
    admins.push(id_of(SEED_B));
    let other_admins = directory_signing_payload(
        &admins,
        &state.timeline.default,
        &state.timeline.shards,
        &state.timeline.retired,
        &state.presence.code,
        state.version,
        state.updated_at,
    );
    assert_ne!(directory_state_payload(&state), other_admins);
    // Domain is fixed.
    assert_eq!(DIRECTORY_DOMAIN, b"entei directory v1");
    assert_eq!(AUTHOR_DOMAIN, b"entei identity v1");
}

#[test]
fn the_instance_id_is_blake3_of_code_hash_and_parameters_in_base58() {
    let code_hash = [0xab; 32];
    let id = directory_instance_id(&code_hash, &[]);
    assert!((43..=44).contains(&id.len()));
    let with_params = directory_instance_id(&code_hash, &[0x00; 32]);
    assert_ne!(id, with_params);
    let other_code = directory_instance_id(&[0xcd; 32], &[]);
    assert_ne!(id, other_code);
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
        "FLtKm2HFtY5aMnwHcKmwLAAayn1DFNKpcqPHeEogNwSW"
    );
}

#[test]
fn the_identity_domain_matches_the_timeline_contract() {
    assert_eq!(AUTHOR_DOMAIN, b"entei identity v1");
    let keys = keyset(SEED_A);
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
