//! Unit tests for the identity backup contract: signature, identity binding,
//! the first-come-first-served owner-only overwrite rule, and the byte caps.
//!
//! These call `ContractInterface` directly against in-memory states; they do not
//! need a WASM runtime.

use entei_freenet_identity_backup_contract::{
    base58_decode, base58_encode, discord_id_is_canonical, encode_state, hex_encode,
    identity_backup_fields_are_valid, identity_backup_instance_id,
    identity_backup_is_valid, identity_backup_signing_payload, identity_backup_state_payload,
    identity_backup_update_is_acceptable, identity_id_for_keys, parse_identity_backup,
    EnteiIdentityBackupContract, IdentityBackupState, AUTHOR_DOMAIN, COMPRESSED_MAGIC,
    IDENTITY_BACKUP_DOMAIN, MAX_BLOB_B64_BYTES, MAX_DECOMPRESSED_BYTES, MAX_DISCORD_ID_BYTES,
    MAX_OWNER_BYTES, MAX_PUBKEY_HEX_BYTES, MAX_SIG_HEX_BYTES, MAX_STATE_BYTES, REQUIRED_ALGS,
};
use freenet_crypto::{key_set_id, SigningKeySet};
use freenet_stdlib::prelude::{
    ContractInterface, Parameters, RelatedContracts, State, StateDelta, StateSummary, UpdateData,
    ValidateResult,
};

/// Fixed master seeds: two identities so we can test "someone else".
const SEED_A: [u8; 32] = [0x11; 32];
const SEED_B: [u8; 32] = [0x22; 32];

/// The Discord user id every test backs up unless it is testing the id rules.
const DISCORD: &str = "80351110224678912";
/// Two distinct, valid standard-base64 blobs ("hello world" / "second blob").
const BLOB: &str = "aGVsbG8gd29ybGQ=";
const BLOB_2: &str = "c2Vjb25kIGJsb2I=";

fn keyset(seed: [u8; 32]) -> SigningKeySet {
    SigningKeySet::from_seed(&seed, REQUIRED_ALGS).expect("fixed seed must derive a key set")
}

/// The base58 identity id this seed owns — the contract's `owner`.
fn owner_of(seed: [u8; 32]) -> String {
    let keys = keyset(seed);
    let id = identity_id_for_keys(&keys.verifying_keys()).expect("identity id must derive");
    base58_encode(&id)
}

/// An unsigned backup for `seed`. Mutating a field afterwards produces a
/// genuine "tampered" state.
fn unsigned(seed: [u8; 32], blob: &str, version: u64, updated_at: u64) -> IdentityBackupState {
    let keys = keyset(seed);
    IdentityBackupState {
        owner: owner_of(seed),
        pubkey: hex_encode(&keys.verifying_keys().to_bytes()),
        sig: String::new(),
        blob: blob.to_string(),
        version,
        updated_at,
    }
}

fn sign_with(seed: [u8; 32], mut state: IdentityBackupState) -> IdentityBackupState {
    let keys = keyset(seed);
    let payload = identity_backup_state_payload(&state);
    let sig = keys
        .sign(IDENTITY_BACKUP_DOMAIN, &payload)
        .expect("signing must succeed");
    state.sig = hex_encode(&sig.to_bytes());
    state
}

fn backup(seed: [u8; 32]) -> IdentityBackupState {
    sign_with(seed, unsigned(seed, BLOB, 1, 1_730_000_000_000))
}

fn parameters(bytes: &[u8]) -> Parameters<'static> {
    Parameters::from(bytes.to_vec())
}

fn state_of(state: &IdentityBackupState) -> State<'static> {
    State::from(serde_json::to_vec(state).expect("state must encode"))
}

/// Decode a stored/returned state (`EB1` brotli JSON or legacy raw JSON).
fn decode_state(bytes: &[u8]) -> IdentityBackupState {
    parse_identity_backup(bytes)
        .expect("state must decode")
        .expect("state must be present")
}

fn delta_of(state: &IdentityBackupState) -> UpdateData<'static> {
    UpdateData::Delta(StateDelta::from(
        serde_json::to_vec(state).expect("state must encode"),
    ))
}

fn validate(state: &IdentityBackupState, discord_id: &str) -> ValidateResult {
    EnteiIdentityBackupContract::validate_state(
        parameters(discord_id.as_bytes()),
        state_of(state),
        RelatedContracts::new(),
    )
    .expect("validate_state must not error")
}

fn update(
    current: Option<&IdentityBackupState>,
    discord_id: &str,
    data: Vec<UpdateData<'static>>,
) -> Result<Vec<u8>, freenet_stdlib::prelude::ContractError> {
    let bytes = match current {
        Some(state) => serde_json::to_vec(state).expect("state must encode"),
        None => Vec::new(),
    };
    let modification = EnteiIdentityBackupContract::update_state(
        parameters(discord_id.as_bytes()),
        State::from(bytes),
        data,
    )?;
    match modification.new_state {
        Some(state) => Ok(state.as_ref().to_vec()),
        None => panic!("an update must produce a state, not a related-contract request"),
    }
}

/* ------------------------------------------------------------------------ */
/* Signature + identity binding                                             */
/* ------------------------------------------------------------------------ */

#[test]
fn a_correctly_signed_backup_is_valid() {
    let state = backup(SEED_A);
    assert!(identity_backup_is_valid(&state, DISCORD.as_bytes()));
    assert_eq!(validate(&state, DISCORD), ValidateResult::Valid);
}

#[test]
fn a_backup_signed_by_another_key_does_not_bind_to_this_owner() {
    let state = backup(SEED_B);
    let mut forged = state.clone();
    forged.owner = owner_of(SEED_A);
    assert!(!identity_backup_fields_are_valid(&forged, DISCORD.as_bytes()));
    assert!(!identity_backup_is_valid(&forged, DISCORD.as_bytes()));
    assert_eq!(validate(&forged, DISCORD), ValidateResult::Invalid);
}

#[test]
fn a_backup_is_bound_to_its_owner_key_not_to_the_discord_id_parameters() {
    // `parameters` only has to be a canonical Discord id: the state carries the
    // self-certifying `owner` (derived from `pubkey`), and the first publisher
    // claims the instance. So the same signed backup is structurally valid under
    // any Discord id, while a tampered copy is not.
    let state = backup(SEED_A);
    assert!(identity_backup_is_valid(&state, b"80351110224678913"));
    assert_eq!(validate(&state, "80351110224678913"), ValidateResult::Valid);
    // The parameters themselves must still be canonical.
    assert_eq!(validate(&state, "080351110224678912"), ValidateResult::Invalid);
}

#[test]
fn tampering_with_any_signed_field_is_invalid() {
    let base = backup(SEED_A);
    let params = DISCORD.as_bytes();

    let mut rev = base.clone();
    rev.version += 1;
    assert!(!identity_backup_is_valid(&rev, params));

    let mut touched = base.clone();
    touched.updated_at += 1;
    assert!(!identity_backup_is_valid(&touched, params));

    let mut swapped = base.clone();
    swapped.blob = BLOB_2.to_string();
    assert!(!identity_backup_is_valid(&swapped, params));

    let mut reowned = base.clone();
    reowned.owner = owner_of(SEED_B);
    assert!(!identity_backup_is_valid(&reowned, params));

    let mut repub = base;
    repub.pubkey = hex_encode(&keyset(SEED_B).verifying_keys().to_bytes());
    assert!(!identity_backup_is_valid(&repub, params));
}

/* ------------------------------------------------------------------------ */
/* Discord id rules                                                         */
/* ------------------------------------------------------------------------ */

#[test]
fn canonical_discord_ids_are_accepted_and_the_rest_refused() {
    for ok in [
        "1",
        "80351110224678912",
        "9".repeat(MAX_DISCORD_ID_BYTES).as_str(),
    ] {
        assert!(discord_id_is_canonical(ok), "{ok} must be canonical");
    }
    let too_long = "9".repeat(MAX_DISCORD_ID_BYTES + 1);
    for bad in [
        "",
        "0",                  // leading zero
        "080351110224678912", // leading zero
        "8035111022467891a",  // non-digit
        " 80351110224678912", // space
        "80351110224678912 ",
        "8035-1110",
        "８０３５",           // full-width digits are not ASCII
        too_long.as_str(),
    ] {
        assert!(!discord_id_is_canonical(bad), "{bad:?} must not be canonical");
    }
}

#[test]
fn a_non_canonical_discord_id_can_never_be_an_instance() {
    let state = backup(SEED_A);
    // Signed correctly, but the parameters themselves are refused first.
    assert_eq!(validate(&state, "080351110224678912"), ValidateResult::Invalid);
    assert_eq!(validate(&state, " 80351110224678912"), ValidateResult::Invalid);
    assert!(update(None, "080351110224678912", vec![delta_of(&state)]).is_err());
    assert!(update(None, "", vec![delta_of(&state)]).is_err());
}

#[test]
fn field_caps_are_enforced() {
    let base = backup(SEED_A);

    let mut long_owner = base.clone();
    long_owner.owner = "1".repeat(MAX_OWNER_BYTES + 1);
    assert!(!identity_backup_fields_are_valid(&long_owner, DISCORD.as_bytes()));

    let mut long_pubkey = base.clone();
    long_pubkey.pubkey = "aa".repeat(MAX_PUBKEY_HEX_BYTES);
    assert!(!identity_backup_fields_are_valid(&long_pubkey, DISCORD.as_bytes()));

    let mut long_sig = base.clone();
    long_sig.sig = "aa".repeat(MAX_SIG_HEX_BYTES);
    assert!(!identity_backup_fields_are_valid(&long_sig, DISCORD.as_bytes()));

    // An EMPTY signature is never valid (the caps only bound the upper side).
    let mut empty_sig = base.clone();
    empty_sig.sig = String::new();
    assert!(!identity_backup_is_valid(&empty_sig, DISCORD.as_bytes()));

    // Blob: empty, non-base64, and over the base64 cap are all refused.
    let mut empty_blob = base.clone();
    empty_blob.blob = String::new();
    assert!(!identity_backup_fields_are_valid(&empty_blob, DISCORD.as_bytes()));

    let mut bad_blob = base.clone();
    bad_blob.blob = "not base64!!".to_string();
    assert!(!identity_backup_fields_are_valid(&bad_blob, DISCORD.as_bytes()));

    let mut long_blob = base.clone();
    long_blob.blob = "A".repeat(MAX_BLOB_B64_BYTES + 4);
    assert!(!identity_backup_fields_are_valid(&long_blob, DISCORD.as_bytes()));

    // version 0 is not a revision.
    let mut zero_version = base.clone();
    zero_version.version = 0;
    assert!(!identity_backup_fields_are_valid(&zero_version, DISCORD.as_bytes()));

    // Non-canonical hex (uppercase) is refused by the round-trip check.
    let mut upper = base;
    upper.pubkey = upper.pubkey.to_uppercase();
    assert!(!identity_backup_fields_are_valid(&upper, DISCORD.as_bytes()));
}

#[test]
fn the_signing_payload_is_length_prefixed_and_domain_separated() {
    let payload = identity_backup_signing_payload("OWNER", "BLOB", 7, 9);
    let mut expected = Vec::new();
    expected.extend_from_slice(&5u32.to_be_bytes());
    expected.extend_from_slice(b"OWNER");
    expected.extend_from_slice(&4u32.to_be_bytes());
    expected.extend_from_slice(b"BLOB");
    expected.extend_from_slice(&7u64.to_be_bytes());
    expected.extend_from_slice(&9u64.to_be_bytes());
    assert_eq!(payload, expected);
    assert_eq!(IDENTITY_BACKUP_DOMAIN, b"entei identity backup v1");
    assert_ne!(IDENTITY_BACKUP_DOMAIN, b"entei profile v1");
    assert_ne!(IDENTITY_BACKUP_DOMAIN, b"entei handle v1");
}

/* ------------------------------------------------------------------------ */
/* Updates (first come, owner-only overwrite)                               */
/* ------------------------------------------------------------------------ */

#[test]
fn the_first_publish_is_accepted() {
    let state = backup(SEED_A);
    let out = update(None, DISCORD, vec![delta_of(&state)]).expect("the first backup must land");
    let parsed: IdentityBackupState = decode_state(&out);
    assert_eq!(parsed, state);
}

#[test]
fn a_different_owner_cannot_overwrite_a_backup() {
    let holder = backup(SEED_A);
    let intruder = sign_with(SEED_B, unsigned(SEED_B, BLOB_2, 2, 1_730_000_000_001));
    assert!(update(Some(&holder), DISCORD, vec![delta_of(&intruder)]).is_err());
    assert!(!identity_backup_update_is_acceptable(Some(&holder), &intruder));
}

#[test]
fn the_same_owner_may_resend_the_identical_backup_as_a_no_op() {
    let first = backup(SEED_A);
    let out = update(Some(&first), DISCORD, vec![delta_of(&first)]).expect("idempotent re-send");
    let parsed: IdentityBackupState = decode_state(&out);
    assert_eq!(parsed, first);
    assert!(identity_backup_update_is_acceptable(Some(&first), &first));
}

#[test]
fn the_owner_may_replace_the_backup_with_a_strictly_newer_version() {
    let first = backup(SEED_A);
    let next = sign_with(SEED_A, unsigned(SEED_A, BLOB_2, 2, 1_730_000_000_001));
    let out = update(Some(&first), DISCORD, vec![delta_of(&next)])
        .expect("a newer version from the same owner must land");
    let parsed: IdentityBackupState = decode_state(&out);
    assert_eq!(parsed, next);
    assert!(identity_backup_update_is_acceptable(Some(&first), &next));
}

#[test]
fn the_same_owner_cannot_reuse_a_version_with_different_content() {
    let first = backup(SEED_A);
    // Same version, different blob: refused (a forked record must not race).
    let forked = sign_with(SEED_A, unsigned(SEED_A, BLOB_2, 1, 1_730_000_000_001));
    assert!(!identity_backup_update_is_acceptable(Some(&first), &forked));
    assert!(update(Some(&first), DISCORD, vec![delta_of(&forked)]).is_err());
}

#[test]
fn an_older_version_replay_is_refused() {
    let v2 = sign_with(SEED_A, unsigned(SEED_A, BLOB_2, 2, 1_730_000_000_002));
    let v1 = backup(SEED_A);
    assert!(!identity_backup_update_is_acceptable(Some(&v2), &v1));
    assert!(update(Some(&v2), DISCORD, vec![delta_of(&v1)]).is_err());
}

#[test]
fn an_invalid_or_foreign_delta_is_rejected() {
    let holder = backup(SEED_A);

    // Tampered body after signing.
    let mut tampered = backup(SEED_B);
    tampered.updated_at += 1;
    assert!(update(Some(&holder), DISCORD, vec![delta_of(&tampered)]).is_err());

    // Signed by another identity: accepted on a fresh instance (first come),
    // refused on top of the holder's backup.
    let foreign = sign_with(SEED_B, unsigned(SEED_B, BLOB, 1, 1));
    assert!(update(Some(&holder), DISCORD, vec![delta_of(&foreign)]).is_err());
    assert!(update(None, DISCORD, vec![delta_of(&foreign)]).is_ok());

    // An unsigned / bogus-signature candidate is refused even on a fresh instance.
    let mut unsigned_state = unsigned(SEED_A, BLOB, 1, 1);
    unsigned_state.sig = "00".repeat(64);
    assert!(update(None, DISCORD, vec![delta_of(&unsigned_state)]).is_err());
}

#[test]
fn a_state_payload_is_accepted_like_a_delta() {
    let next = backup(SEED_A);
    let out = update(
        None,
        DISCORD,
        vec![UpdateData::State(State::from(
            serde_json::to_vec(&next).expect("state must encode"),
        ))],
    )
    .expect("a full state must be accepted like a delta");
    let parsed: IdentityBackupState = decode_state(&out);
    assert_eq!(parsed, next);
}

#[test]
fn an_empty_update_is_a_no_op_that_keeps_the_stored_bytes() {
    let current = backup(SEED_A);
    let out = update(Some(&current), DISCORD, Vec::new()).expect("an empty update must not fail");
    let parsed: IdentityBackupState = decode_state(&out);
    assert_eq!(parsed, current);

    let empty_delta = update(
        Some(&current),
        DISCORD,
        vec![UpdateData::Delta(StateDelta::from(Vec::new()))],
    )
    .expect("an empty delta must not fail");
    let parsed: IdentityBackupState = decode_state(&empty_delta);
    assert_eq!(parsed, current);

    let untouched = update(None, DISCORD, Vec::new()).expect("must not fail");
    assert!(untouched.is_empty());
}

#[test]
fn a_legacy_raw_json_state_parses_and_a_noop_update_canonicalises_to_eb1() {
    let current = backup(SEED_A);
    let legacy_json = serde_json::to_vec(&current).expect("encode");
    assert!(!legacy_json.starts_with(COMPRESSED_MAGIC));
    assert_eq!(decode_state(&legacy_json), current);

    let out = EnteiIdentityBackupContract::update_state(
        parameters(DISCORD.as_bytes()),
        State::from(legacy_json),
        Vec::new(),
    )
    .expect("no-op update must succeed");
    let stored = out.new_state.expect("state present").as_ref().to_vec();
    assert!(stored.starts_with(COMPRESSED_MAGIC));
    assert_eq!(decode_state(&stored), current);
    assert_eq!(stored, encode_state(&current).expect("encode"));

    let again = EnteiIdentityBackupContract::update_state(
        parameters(DISCORD.as_bytes()),
        State::from(stored.clone()),
        Vec::new(),
    )
    .expect("no-op update must succeed");
    assert_eq!(again.new_state.expect("state present").as_ref(), stored.as_slice());
}

#[test]
fn the_stored_state_size_cap_is_fail_closed() {
    assert_eq!(MAX_STATE_BYTES, 50 * 1024 * 1024);
    assert_eq!(MAX_DECOMPRESSED_BYTES, 512 * 1024 * 1024);
    let oversized = vec![b'x'; MAX_STATE_BYTES + 1];
    let result = EnteiIdentityBackupContract::validate_state(
        parameters(DISCORD.as_bytes()),
        State::from(oversized.clone()),
        RelatedContracts::new(),
    )
    .expect("validate_state must not error");
    assert_eq!(result, ValidateResult::Invalid);
    assert!(update(
        None,
        DISCORD,
        vec![UpdateData::Delta(StateDelta::from(oversized))],
    )
    .is_err());
}

#[test]
fn an_unclaimed_contract_validates_as_empty() {
    for empty in [Vec::new(), b"null".to_vec()] {
        assert_eq!(
            EnteiIdentityBackupContract::validate_state(
                parameters(DISCORD.as_bytes()),
                State::from(empty),
                RelatedContracts::new(),
            )
            .expect("empty state must validate"),
            ValidateResult::Valid
        );
    }
}

/* ------------------------------------------------------------------------ */
/* Summary / delta                                                          */
/* ------------------------------------------------------------------------ */

#[test]
fn the_summary_is_empty_until_the_first_publish_and_a_digest_after() {
    let unclaimed = EnteiIdentityBackupContract::summarize_state(
        parameters(DISCORD.as_bytes()),
        State::from(Vec::new()),
    )
    .expect("summary must build");
    assert!(unclaimed.as_ref().is_empty());

    let state = backup(SEED_A);
    let summary =
        EnteiIdentityBackupContract::summarize_state(parameters(DISCORD.as_bytes()), state_of(&state))
            .expect("summary must build");
    assert_eq!(summary.as_ref().len(), 32);

    let v2 = sign_with(SEED_A, unsigned(SEED_A, BLOB_2, 2, 1_730_000_000_001));
    let v2_summary = EnteiIdentityBackupContract::summarize_state(
        parameters(DISCORD.as_bytes()),
        state_of(&v2),
    )
    .expect("summary must build");
    assert_ne!(summary.as_ref(), v2_summary.as_ref());
}

#[test]
fn the_delta_is_the_whole_state_only_when_the_summary_differs() {
    let state = backup(SEED_A);
    let summary =
        EnteiIdentityBackupContract::summarize_state(parameters(DISCORD.as_bytes()), state_of(&state))
            .expect("summary must build");
    let fresh = EnteiIdentityBackupContract::get_state_delta(
        parameters(DISCORD.as_bytes()),
        state_of(&state),
        StateSummary::from(Vec::new()),
    )
    .expect("delta must build");
    let parsed: IdentityBackupState = decode_state(fresh.as_ref());
    assert_eq!(parsed, state);

    let same = EnteiIdentityBackupContract::get_state_delta(
        parameters(DISCORD.as_bytes()),
        state_of(&state),
        summary,
    )
    .expect("delta must build");
    assert!(same.as_ref().is_empty());
}

#[test]
fn an_unclaimed_instance_answers_with_an_empty_delta() {
    let delta = EnteiIdentityBackupContract::get_state_delta(
        parameters(DISCORD.as_bytes()),
        State::from(Vec::new()),
        StateSummary::from(Vec::new()),
    )
    .expect("delta must build");
    assert!(delta.as_ref().is_empty());
}

/* ------------------------------------------------------------------------ */
/* Instance id derivation + encodings                                       */
/* ------------------------------------------------------------------------ */

#[test]
fn the_instance_id_is_blake3_of_code_hash_and_parameters_in_base58() {
    let code_hash = [0xab; 32];
    let id = identity_backup_instance_id(&code_hash, DISCORD.as_bytes());
    assert_eq!(id, "BnYLCNs4bzWSM6JpA3evwP7KkGBufpuPpSLu2U4ZWFTN");
    assert!((43..=44).contains(&id.len()));

    let other = identity_backup_instance_id(&code_hash, b"80351110224678913");
    assert_ne!(id, other);
    assert_ne!(id, identity_backup_instance_id(&[0xcd; 32], DISCORD.as_bytes()));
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
fn the_identity_domain_matches_the_profile_and_handle_contracts() {
    assert_eq!(AUTHOR_DOMAIN, b"entei identity v1");
    let keys = keyset(SEED_A);
    let id = identity_id_for_keys(&keys.verifying_keys()).expect("id must derive");
    assert_eq!(id, key_set_id(AUTHOR_DOMAIN, &keys.verifying_keys()).unwrap());
    assert_eq!(owner_of(SEED_A), base58_encode(&id));
}
