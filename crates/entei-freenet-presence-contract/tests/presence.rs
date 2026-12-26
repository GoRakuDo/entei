//! Unit tests for the presence contract: author/parameters binding, signature,
//! the last-write-wins version rule, and the caps.
//!
//! These call `ContractInterface` directly against in-memory states; they do not
//! need a WASM runtime.

use entei_freenet_presence_contract::{
    base58_decode, base58_encode, hex_encode, identity_id_for_keys, presence_instance_id,
    presence_is_valid, presence_signing_payload, presence_state_payload, EnteiPresenceContract,
    PresenceState, AUTHOR_DOMAIN, MAX_AUTHOR_BYTES, MAX_STATE_BYTES, PARAMETERS_LEN,
    PRESENCE_DOMAIN, REQUIRED_ALGS, SCHEMA_VERSION,
};
use freenet_crypto::{key_set_id, SigningKeySet};
use freenet_stdlib::prelude::{
    CodeHash, ContractInterface, Parameters, RelatedContracts, State, StateDelta, StateSummary,
    UpdateData, ValidateResult,
};

const SEED_A: [u8; 32] = [0x11; 32];
const SEED_B: [u8; 32] = [0x22; 32];

fn keyset(seed: [u8; 32]) -> SigningKeySet {
    SigningKeySet::from_seed(&seed, REQUIRED_ALGS).expect("fixed seed must derive a key set")
}

fn id_of(seed: [u8; 32]) -> String {
    let keys = keyset(seed);
    base58_encode(&identity_id_for_keys(&keys.verifying_keys()).expect("id must derive"))
}

/// The contract parameters for a seed: the raw 32-byte identity id.
fn params_of(seed: [u8; 32]) -> Vec<u8> {
    let keys = keyset(seed);
    identity_id_for_keys(&keys.verifying_keys())
        .expect("identity id must derive")
        .to_vec()
}

fn unsigned(seed: [u8; 32], version: u64, at: u64) -> PresenceState {
    let keys = keyset(seed);
    PresenceState {
        schema_version: SCHEMA_VERSION,
        author: id_of(seed),
        version,
        at,
        pubkey: hex_encode(&keys.verifying_keys().to_bytes()),
        sig: String::new(),
    }
}

fn sign_with(seed: [u8; 32], mut state: PresenceState) -> PresenceState {
    let keys = keyset(seed);
    let payload = presence_state_payload(&state);
    let sig = keys
        .sign(PRESENCE_DOMAIN, &payload)
        .expect("signing must succeed");
    state.sig = hex_encode(&sig.to_bytes());
    state
}

fn presence(seed: [u8; 32], version: u64) -> PresenceState {
    sign_with(seed, unsigned(seed, version, 1_790_000_000_000 + version))
}

fn parameters(bytes: &[u8]) -> Parameters<'static> {
    Parameters::from(bytes.to_vec())
}

fn state_of(state: &PresenceState) -> State<'static> {
    State::from(serde_json::to_vec(state).expect("state must encode"))
}

fn delta_of(state: &PresenceState) -> UpdateData<'static> {
    UpdateData::Delta(StateDelta::from(
        serde_json::to_vec(state).expect("state must encode"),
    ))
}

fn validate(state: &PresenceState, params: &[u8]) -> ValidateResult {
    EnteiPresenceContract::validate_state(
        parameters(params),
        state_of(state),
        RelatedContracts::new(),
    )
    .expect("validate_state must not error")
}

fn update(
    current: Option<&PresenceState>,
    params: &[u8],
    data: Vec<UpdateData<'static>>,
) -> Result<Vec<u8>, freenet_stdlib::prelude::ContractError> {
    let bytes = match current {
        Some(state) => serde_json::to_vec(state).expect("state must encode"),
        None => Vec::new(),
    };
    let modification =
        EnteiPresenceContract::update_state(parameters(params), State::from(bytes), data)?;
    match modification.new_state {
        Some(state) => Ok(state.as_ref().to_vec()),
        None => panic!("an update must produce a state, not a related-contract request"),
    }
}

/* ------------------------------------------------------------------------ */
/* Author / parameters binding + signature                                  */
/* ------------------------------------------------------------------------ */

#[test]
fn a_correctly_signed_presence_is_valid() {
    let state = presence(SEED_A, 1);
    assert!(presence_is_valid(&state, &params_of(SEED_A)));
    assert_eq!(validate(&state, &params_of(SEED_A)), ValidateResult::Valid);
}

#[test]
fn a_presence_signed_by_another_identity_is_invalid() {
    // Signed by B, offered to A's instance: the pubkey/parameters binding
    // fails before the signature is reached.
    let state = presence(SEED_B, 1);
    assert!(!presence_is_valid(&state, &params_of(SEED_A)));
    assert_eq!(
        validate(&state, &params_of(SEED_A)),
        ValidateResult::Invalid
    );
}

#[test]
fn an_author_that_does_not_match_the_parameters_is_invalid() {
    // A's key and signature, but the `author` string names B: the
    // author==parameters echo must refuse it.
    let mut state = presence(SEED_A, 1);
    state.author = id_of(SEED_B);
    let state = sign_with(SEED_A, state);
    assert!(!presence_is_valid(&state, &params_of(SEED_A)));
    assert_eq!(
        validate(&state, &params_of(SEED_A)),
        ValidateResult::Invalid
    );
}

#[test]
fn wrong_length_parameters_are_invalid() {
    let state = presence(SEED_A, 1);
    let mut short = params_of(SEED_A);
    short.pop();
    assert_eq!(short.len(), PARAMETERS_LEN - 1);
    assert_eq!(validate(&state, &short), ValidateResult::Invalid);
    assert_eq!(validate(&state, &[]), ValidateResult::Invalid);
    let mut long = params_of(SEED_A);
    long.push(0);
    assert_eq!(validate(&state, &long), ValidateResult::Invalid);
}

#[test]
fn a_bad_signature_is_invalid() {
    let state = presence(SEED_A, 1);
    let params = params_of(SEED_A);

    // Mutate the signature hex: fails verification.
    let mut mutated = state.clone();
    let mut sig_bytes = mutated.sig.into_bytes();
    sig_bytes[0] = if sig_bytes[0] == b'0' { b'1' } else { b'0' };
    mutated.sig = String::from_utf8(sig_bytes).unwrap();
    assert!(!presence_is_valid(&mutated, &params));

    // Empty signature is refused.
    let mut empty_sig = state.clone();
    empty_sig.sig = String::new();
    assert!(!presence_is_valid(&empty_sig, &params));

    // Non-hex signature is refused.
    let mut bad_hex = state;
    bad_hex.sig = "zz".to_string();
    assert!(!presence_is_valid(&bad_hex, &params));
}

#[test]
fn tampering_with_any_signed_field_is_invalid() {
    let base = presence(SEED_A, 1);
    let params = params_of(SEED_A);

    let mut reversioned = base.clone();
    reversioned.version = 2;
    assert!(!presence_is_valid(&reversioned, &params));

    let mut reconstructed = base.clone();
    reconstructed.at += 1;
    assert!(!presence_is_valid(&reconstructed, &params));

    let mut reauthored = base;
    reauthored.author = id_of(SEED_B);
    assert!(!presence_is_valid(&reauthored, &params));
}

#[test]
fn schema_version_must_be_one() {
    let mut state = unsigned(SEED_A, 1, 100);
    state.schema_version = 2;
    let state = sign_with(SEED_A, state);
    assert!(!presence_is_valid(&state, &params_of(SEED_A)));
}

/* ------------------------------------------------------------------------ */
/* Caps                                                                     */
/* ------------------------------------------------------------------------ */

#[test]
fn field_caps_are_enforced() {
    let params = params_of(SEED_A);

    let mut version_zero = unsigned(SEED_A, 0, 100);
    assert!(!presence_is_valid(
        &sign_with(SEED_A, version_zero.clone()),
        &params
    ));
    version_zero.version = 1;
    assert!(presence_is_valid(&sign_with(SEED_A, version_zero), &params));

    // Author longer than the cap (also not equal to base58(parameters)).
    let mut long_author = unsigned(SEED_A, 1, 100);
    long_author.author = "a".repeat(MAX_AUTHOR_BYTES + 1);
    assert!(!presence_is_valid(&sign_with(SEED_A, long_author), &params));
}

#[test]
fn a_state_over_the_byte_cap_is_rejected() {
    // A valid state with trailing padding (unknown JSON fields are ignored on
    // parse, but the raw byte cap is checked BEFORE parsing, fail-closed).
    let state = presence(SEED_A, 1);
    let mut raw = serde_json::to_vec(&state).unwrap();
    let pad = MAX_STATE_BYTES + 1 - raw.len();
    assert!(pad > 16);
    // Insert an ignored field at the end of the object.
    raw.pop(); // remove closing '}'
    raw.extend_from_slice(b",\"pad\":\"");
    raw.extend(std::iter::repeat(b'x').take(pad - 8));
    raw.extend_from_slice(b"\"}");
    assert!(raw.len() > MAX_STATE_BYTES);
    assert_eq!(
        EnteiPresenceContract::validate_state(
            parameters(&params_of(SEED_A)),
            State::from(raw.clone()),
            RelatedContracts::new(),
        )
        .expect("validate_state must not error"),
        ValidateResult::Invalid
    );
    assert!(EnteiPresenceContract::update_state(
        parameters(&params_of(SEED_A)),
        State::from(raw),
        Vec::new(),
    )
    .is_err());

    // Oversized incoming delta/state payloads are refused BEFORE parsing.
    let junk = vec![b'{'; MAX_STATE_BYTES + 1];
    assert!(update(
        None,
        &params_of(SEED_A),
        vec![UpdateData::Delta(StateDelta::from(junk.clone()))]
    )
    .is_err());
    assert!(update(
        None,
        &params_of(SEED_A),
        vec![UpdateData::State(State::from(junk))]
    )
    .is_err());
}

/* ------------------------------------------------------------------------ */
/* Updates (last-write-wins)                                                */
/* ------------------------------------------------------------------------ */

#[test]
fn the_first_publish_is_accepted() {
    let state = presence(SEED_A, 1);
    let out = update(None, &params_of(SEED_A), vec![delta_of(&state)])
        .expect("first publish must be accepted");
    let parsed: PresenceState = serde_json::from_slice(&out).expect("state must decode");
    assert_eq!(parsed, state);
}

#[test]
fn a_strictly_newer_version_replaces_the_state() {
    let first = presence(SEED_A, 1);
    let second = sign_with(SEED_A, unsigned(SEED_A, 2, 1_790_000_111_111));
    let out = update(Some(&first), &params_of(SEED_A), vec![delta_of(&second)])
        .expect("a newer version must be accepted");
    let parsed: PresenceState = serde_json::from_slice(&out).expect("state must decode");
    assert_eq!(parsed, second);
    assert_eq!(parsed.at, 1_790_000_111_111);
}

#[test]
fn an_equal_version_is_rejected() {
    let current = presence(SEED_A, 2);
    let fork = sign_with(SEED_A, unsigned(SEED_A, 2, 999));
    assert!(update(Some(&current), &params_of(SEED_A), vec![delta_of(&fork)]).is_err());
    assert!(update(Some(&current), &params_of(SEED_A), vec![delta_of(&current)]).is_err());
}

#[test]
fn a_replayed_older_version_is_rejected() {
    let current = presence(SEED_A, 3);
    let old = presence(SEED_A, 1);
    assert!(update(Some(&current), &params_of(SEED_A), vec![delta_of(&old)]).is_err());
}

#[test]
fn a_tampered_or_foreign_delta_is_rejected() {
    let current = presence(SEED_A, 1);
    let params = params_of(SEED_A);

    let foreign = presence(SEED_B, 2);
    assert!(update(Some(&current), &params, vec![delta_of(&foreign)]).is_err());

    let mut tampered = presence(SEED_A, 2);
    tampered.at += 1;
    assert!(update(Some(&current), &params, vec![delta_of(&tampered)]).is_err());
}

#[test]
fn a_state_payload_is_accepted_like_a_delta() {
    let current = presence(SEED_A, 1);
    let next = presence(SEED_A, 2);
    let out = update(
        Some(&current),
        &params_of(SEED_A),
        vec![UpdateData::State(State::from(
            serde_json::to_vec(&next).expect("state must encode"),
        ))],
    )
    .expect("a full state must be accepted like a delta");
    let parsed: PresenceState = serde_json::from_slice(&out).expect("state must decode");
    assert_eq!(parsed, next);
}

#[test]
fn an_empty_update_is_a_no_op_that_keeps_the_stored_bytes() {
    let current = presence(SEED_A, 2);
    let out = update(Some(&current), &params_of(SEED_A), Vec::new())
        .expect("an empty update must not fail");
    let parsed: PresenceState = serde_json::from_slice(&out).expect("state must decode");
    assert_eq!(parsed, current);

    let empty_delta = update(
        Some(&current),
        &params_of(SEED_A),
        vec![UpdateData::Delta(StateDelta::from(Vec::new()))],
    )
    .expect("an empty delta must not fail");
    let parsed: PresenceState = serde_json::from_slice(&empty_delta).expect("state must decode");
    assert_eq!(parsed, current);

    let untouched = update(None, &params_of(SEED_A), Vec::new()).expect("must not fail");
    assert!(untouched.is_empty());
}

#[test]
fn an_unwritten_contract_validates_as_empty() {
    assert_eq!(
        EnteiPresenceContract::validate_state(
            parameters(&params_of(SEED_A)),
            State::from(Vec::new()),
            RelatedContracts::new(),
        )
        .expect("empty state must validate"),
        ValidateResult::Valid
    );
    assert_eq!(
        EnteiPresenceContract::validate_state(
            parameters(&params_of(SEED_A)),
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
    let state = presence(SEED_A, 7);
    let summary =
        EnteiPresenceContract::summarize_state(parameters(&params_of(SEED_A)), state_of(&state))
            .expect("summary must build");
    assert_eq!(summary.as_ref(), &7u64.to_be_bytes());
}

#[test]
fn the_delta_is_the_whole_state_only_when_it_is_newer() {
    let state = presence(SEED_A, 4);
    let newer = EnteiPresenceContract::get_state_delta(
        parameters(&params_of(SEED_A)),
        state_of(&state),
        StateSummary::from(3u64.to_be_bytes().to_vec()),
    )
    .expect("delta must build");
    let parsed: PresenceState = serde_json::from_slice(newer.as_ref()).expect("delta decodes");
    assert_eq!(parsed, state);

    for known in [4u64, 5] {
        let same = EnteiPresenceContract::get_state_delta(
            parameters(&params_of(SEED_A)),
            state_of(&state),
            StateSummary::from(known.to_be_bytes().to_vec()),
        )
        .expect("delta must build");
        assert!(same.as_ref().is_empty());
    }

    let fresh = EnteiPresenceContract::get_state_delta(
        parameters(&params_of(SEED_A)),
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
    let state = presence(SEED_A, 1);
    assert_eq!(
        presence_state_payload(&state),
        presence_signing_payload(&state.author, state.version, state.at)
    );
    assert_ne!(
        presence_signing_payload("author", 1, 2),
        presence_signing_payload("author", 2, 1)
    );
    assert_eq!(PRESENCE_DOMAIN, b"entei presence v1");
    assert_eq!(AUTHOR_DOMAIN, b"entei identity v1");
}

#[test]
fn the_instance_id_is_blake3_of_code_hash_and_parameters_in_base58() {
    let code_hash = [0xab; 32];
    let parameters: Vec<u8> = (0u8..32).collect();
    let id = presence_instance_id(&code_hash, &parameters);
    assert!((43..=44).contains(&id.len()));
    assert_ne!(id, presence_instance_id(&code_hash, &[0x01; 32]));
    assert_ne!(id, presence_instance_id(&[0xcd; 32], &parameters));
}

#[test]
fn the_wasm_artifact_derives_the_documented_instance_id_for_the_test_author() {
    // Pinned so a WASM rebuild that is not reflected in wasm/README.md fails
    // loudly. Parameters = the raw identity id of the fixed test seed.
    let bytes = include_bytes!("../wasm/entei_presence_contract.wasm");
    assert_eq!(
        &bytes[..4],
        b"\0asm",
        "must be a raw WASM module, not fdev output"
    );
    let code_hash = CodeHash::from_code(bytes);
    assert_eq!(
        presence_instance_id(&code_hash[..], &params_of(SEED_A)),
        "ALUpLw7ZrttvXn8bhiwsvtcrobp65G7G8HLEHdRvMiTn"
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
