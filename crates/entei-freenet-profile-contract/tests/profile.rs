//! Unit tests for the profile contract: signature, identity binding, the
//! last-write-wins version rule, and the byte caps.
//!
//! These call `ContractInterface` directly against in-memory states; they do not
//! need a WASM runtime.

use entei_freenet_profile_contract::{
    base58_decode, base58_encode, base64_decode, base64_encode, hex_encode, history_extends,
    history_is_valid, identity_id_for_keys, profile_instance_id, profile_is_valid,
    encode_state, parse_profile, profile_signing_payload, profile_signing_payload_len,
    profile_signing_payload_with_history, profile_state_payload,
    EnteiProfileContract, ProfileState, AUTHOR_DOMAIN, COMPRESSED_MAGIC, MAX_AVATAR_B64_BYTES,
    MAX_AVATAR_BYTES, MAX_BIO_BYTES, MAX_DECOMPRESSED_BYTES, MAX_DISPLAY_NAME_BYTES,
    MAX_HANDLE_BYTES, MAX_STATE_BYTES, PARAMETERS_LEN, PROFILE_DOMAIN, REQUIRED_ALGS,
};
use freenet_crypto::{key_set_id, SigningKeySet};
use freenet_stdlib::prelude::{
    CodeHash, ContractInterface, Parameters, RelatedContracts, State, StateDelta, StateSummary,
    UpdateData, ValidateResult,
};

/// Fixed master seeds: signing must be deterministic across runs, and two
/// different seeds give us "someone else".
const SEED_A: [u8; 32] = [0x11; 32];
const SEED_B: [u8; 32] = [0x22; 32];

fn keyset(seed: [u8; 32]) -> SigningKeySet {
    SigningKeySet::from_seed(&seed, REQUIRED_ALGS).expect("fixed seed must derive a key set")
}

/// The contract parameters for a seed: the raw 32-byte identity id.
fn params_of(seed: [u8; 32]) -> Vec<u8> {
    let keys = keyset(seed);
    identity_id_for_keys(&keys.verifying_keys())
        .expect("identity id must derive")
        .to_vec()
}

/// An unsigned profile for `seed`, with the right `pubkey` and every field
/// inside the caps. Mutating a field afterwards produces a genuine "tampered"
/// state.
fn unsigned(seed: [u8; 32], version: u64, display_name: &str) -> ProfileState {
    let keys = keyset(seed);
    ProfileState {
        version,
        handle: "@yosia".to_string(),
        display_name: display_name.to_string(),
        bio: "learning Japanese".to_string(),
        avatar: None,
        avatar_mime: String::new(),
        updated_at: 1_700_000_000_000 + version,
        history: Vec::new(),
        pubkey: hex_encode(&keys.verifying_keys().to_bytes()),
        sig: String::new(),
    }
}

fn sign_with(seed: [u8; 32], mut state: ProfileState) -> ProfileState {
    let keys = keyset(seed);
    let payload = profile_state_payload(&state);
    let sig = keys
        .sign(PROFILE_DOMAIN, &payload)
        .expect("signing must succeed");
    state.sig = hex_encode(&sig.to_bytes());
    state
}

fn profile(seed: [u8; 32], version: u64) -> ProfileState {
    sign_with(seed, unsigned(seed, version, "Yosia"))
}

fn parameters(bytes: &[u8]) -> Parameters<'static> {
    Parameters::from(bytes.to_vec())
}

fn state_of(state: &ProfileState) -> State<'static> {
    State::from(serde_json::to_vec(state).expect("state must encode"))
}

/// Decode a stored/returned state (`EB1` brotli JSON or legacy raw JSON).
fn decode_state(bytes: &[u8]) -> ProfileState {
    parse_profile(bytes)
        .expect("state must decode")
        .expect("state must be present")
}

fn delta_of(state: &ProfileState) -> UpdateData<'static> {
    UpdateData::Delta(StateDelta::from(
        serde_json::to_vec(state).expect("state must encode"),
    ))
}

fn validate(state: &ProfileState, params: &[u8]) -> ValidateResult {
    EnteiProfileContract::validate_state(
        parameters(params),
        state_of(state),
        RelatedContracts::new(),
    )
    .expect("validate_state must not error")
}

fn update(
    current: Option<&ProfileState>,
    params: &[u8],
    data: Vec<UpdateData<'static>>,
) -> Result<Vec<u8>, freenet_stdlib::prelude::ContractError> {
    let bytes = match current {
        Some(state) => serde_json::to_vec(state).expect("state must encode"),
        None => Vec::new(),
    };
    let modification =
        EnteiProfileContract::update_state(parameters(params), State::from(bytes), data)?;
    match modification.new_state {
        Some(state) => Ok(state.as_ref().to_vec()),
        None => panic!("an update must produce a state, not a related-contract request"),
    }
}

/* ------------------------------------------------------------------------ */
/* Signature + identity binding                                             */
/* ------------------------------------------------------------------------ */

#[test]
fn a_correctly_signed_profile_is_valid() {
    let state = profile(SEED_A, 1);
    assert!(profile_is_valid(&state, &params_of(SEED_A)));
    assert_eq!(validate(&state, &params_of(SEED_A)), ValidateResult::Valid);
}

#[test]
fn a_profile_signed_by_another_key_is_invalid() {
    // Signed with B, but claiming A's instance: the pubkey/id binding fails
    // before the signature is even reached.
    let state = profile(SEED_B, 1);
    assert!(!profile_is_valid(&state, &params_of(SEED_A)));
    assert_eq!(validate(&state, &params_of(SEED_A)), ValidateResult::Invalid);
}

#[test]
fn a_profile_whose_key_set_id_differs_from_the_parameters_is_invalid() {
    // Same key, but the state is offered to a DIFFERENT instance (someone
    // else's parameters). The recomputed identity id cannot match.
    let state = profile(SEED_A, 1);
    assert!(!profile_is_valid(&state, &params_of(SEED_B)));
    assert_eq!(validate(&state, &params_of(SEED_B)), ValidateResult::Invalid);
}

#[test]
fn tampering_with_any_signed_field_is_invalid() {
    let base = profile(SEED_A, 1);
    let params = params_of(SEED_A);

    let mut renamed = base.clone();
    renamed.display_name = "Somebody".to_string();
    assert!(!profile_is_valid(&renamed, &params));

    let mut rehandled = base.clone();
    rehandled.handle = "@other".to_string();
    assert!(!profile_is_valid(&rehandled, &params));

    let mut rebio = base.clone();
    rebio.bio = "tampered".to_string();
    assert!(!profile_is_valid(&rebio, &params));

    let mut reversioned = base.clone();
    reversioned.version = 2;
    assert!(!profile_is_valid(&reversioned, &params));

    let mut reupdated = base;
    reupdated.updated_at += 1;
    assert!(!profile_is_valid(&reupdated, &params));
}

#[test]
fn wrong_length_parameters_are_invalid() {
    let state = profile(SEED_A, 1);
    let mut short = params_of(SEED_A);
    short.pop();
    assert_eq!(validate(&state, &short), ValidateResult::Invalid);
    assert_eq!(validate(&state, &[]), ValidateResult::Invalid);
    // 31/32/33 bytes: only exactly 32 is a parameters set.
    let mut long = params_of(SEED_A);
    long.push(0);
    assert_eq!(validate(&state, &long), ValidateResult::Invalid);
    assert_eq!(short.len(), PARAMETERS_LEN - 1);
}

#[test]
fn a_null_avatar_is_valid() {
    let mut state = unsigned(SEED_A, 1, "Yosia");
    state.avatar = None;
    state.avatar_mime = String::new();
    let state = sign_with(SEED_A, state);
    assert!(profile_is_valid(&state, &params_of(SEED_A)));
    assert_eq!(validate(&state, &params_of(SEED_A)), ValidateResult::Valid);
}

#[test]
fn an_avatar_at_exactly_the_cap_is_valid_and_one_byte_more_is_not() {
    let params = params_of(SEED_A);

    let mut at_cap = unsigned(SEED_A, 1, "Yosia");
    at_cap.avatar = Some(base64_encode(&vec![0x42u8; MAX_AVATAR_BYTES]));
    at_cap.avatar_mime = "image/webp".to_string();
    assert!(at_cap.avatar.as_deref().unwrap().len() <= MAX_AVATAR_B64_BYTES);
    let at_cap = sign_with(SEED_A, at_cap);
    assert!(profile_is_valid(&at_cap, &params));

    let mut over = unsigned(SEED_A, 1, "Yosia");
    over.avatar = Some(base64_encode(&vec![0x42u8; MAX_AVATAR_BYTES + 1]));
    over.avatar_mime = "image/webp".to_string();
    let over = sign_with(SEED_A, over);
    assert!(!profile_is_valid(&over, &params));
}

#[test]
fn field_caps_are_enforced() {
    let params = params_of(SEED_A);

    let mut long_handle = unsigned(SEED_A, 1, "Yosia");
    long_handle.handle = "h".repeat(MAX_HANDLE_BYTES + 1);
    assert!(!profile_is_valid(&sign_with(SEED_A, long_handle), &params));

    let mut empty_handle = unsigned(SEED_A, 1, "Yosia");
    empty_handle.handle = String::new();
    assert!(!profile_is_valid(&sign_with(SEED_A, empty_handle), &params));

    let mut long_name = unsigned(SEED_A, 1, &"n".repeat(MAX_DISPLAY_NAME_BYTES + 1));
    assert!(!profile_is_valid(&sign_with(SEED_A, long_name.clone()), &params));
    // Exactly the cap is fine.
    long_name.display_name = "n".repeat(MAX_DISPLAY_NAME_BYTES);
    assert!(profile_is_valid(&sign_with(SEED_A, long_name), &params));

    let mut long_bio = unsigned(SEED_A, 1, "Yosia");
    long_bio.bio = "b".repeat(MAX_BIO_BYTES + 1);
    assert!(!profile_is_valid(&sign_with(SEED_A, long_bio), &params));

    let mut bad_avatar = unsigned(SEED_A, 1, "Yosia");
    bad_avatar.avatar = Some("not base64!!".to_string());
    assert!(!profile_is_valid(&sign_with(SEED_A, bad_avatar), &params));

    let mut version_zero = unsigned(SEED_A, 0, "Yosia");
    assert!(!profile_is_valid(&sign_with(SEED_A, version_zero.clone()), &params));
    version_zero.version = 1;
    assert!(profile_is_valid(&sign_with(SEED_A, version_zero), &params));
}

/* ------------------------------------------------------------------------ */
/* Updates (last-write-wins)                                                */
/* ------------------------------------------------------------------------ */

#[test]
fn the_first_publish_is_accepted() {
    let state = profile(SEED_A, 1);
    let out = update(None, &params_of(SEED_A), vec![delta_of(&state)])
        .expect("the first publish must be accepted");
    let parsed: ProfileState = decode_state(&out);
    assert_eq!(parsed, state);
}

#[test]
fn a_strictly_newer_version_replaces_the_state() {
    let first = profile(SEED_A, 1);
    let second = sign_with(SEED_A, unsigned(SEED_A, 2, "Yosia Renamed"));
    let out = update(
        Some(&first),
        &params_of(SEED_A),
        vec![delta_of(&second)],
    )
    .expect("a newer version must be accepted");
    let parsed: ProfileState = decode_state(&out);
    assert_eq!(parsed, second);
    assert_eq!(parsed.display_name, "Yosia Renamed");
}

#[test]
fn an_equal_version_is_rejected() {
    let current = profile(SEED_A, 2);
    // Same version, different body: a fork must not race the real record.
    let fork = sign_with(SEED_A, unsigned(SEED_A, 2, "Impostor"));
    assert!(update(
        Some(&current),
        &params_of(SEED_A),
        vec![delta_of(&fork)]
    )
    .is_err());
    // Same version, same body: still refused (see the monotonicity contract).
    assert!(update(
        Some(&current),
        &params_of(SEED_A),
        vec![delta_of(&current)]
    )
    .is_err());
}

#[test]
fn a_replayed_older_version_is_rejected() {
    let current = profile(SEED_A, 3);
    let old = profile(SEED_A, 1);
    assert!(update(
        Some(&current),
        &params_of(SEED_A),
        vec![delta_of(&old)]
    )
    .is_err());
}

#[test]
fn a_tampered_or_foreign_delta_is_rejected() {
    let current = profile(SEED_A, 1);
    let params = params_of(SEED_A);

    // Validly signed by ANOTHER identity: belongs to a different instance.
    let foreign = profile(SEED_B, 2);
    assert!(update(Some(&current), &params, vec![delta_of(&foreign)]).is_err());

    // Right identity, but the body was edited after signing.
    let mut tampered = profile(SEED_A, 2);
    tampered.bio = "edited after signing".to_string();
    assert!(update(Some(&current), &params, vec![delta_of(&tampered)]).is_err());

    // An over-cap avatar is refused rather than truncated.
    let mut oversized = unsigned(SEED_A, 2, "Yosia");
    oversized.avatar = Some(base64_encode(&vec![0u8; MAX_AVATAR_BYTES + 1]));
    let oversized = sign_with(SEED_A, oversized);
    assert!(update(Some(&current), &params, vec![delta_of(&oversized)]).is_err());
}

#[test]
fn a_state_payload_is_accepted_like_a_delta() {
    let current = profile(SEED_A, 1);
    let next = profile(SEED_A, 2);
    let out = update(
        Some(&current),
        &params_of(SEED_A),
        vec![UpdateData::State(State::from(
            serde_json::to_vec(&next).expect("state must encode"),
        ))],
    )
    .expect("a full state must be accepted like a delta");
    let parsed: ProfileState = decode_state(&out);
    assert_eq!(parsed, next);
}

#[test]
fn an_empty_update_is_a_no_op_that_keeps_the_stored_bytes() {
    // No payloads at all: the update must be a no-op, not a rewrite. This is
    // the branch `update_state` takes when `next` still equals `current`.
    let current = profile(SEED_A, 2);
    let out = update(Some(&current), &params_of(SEED_A), Vec::new())
        .expect("an empty update must not fail");
    let parsed: ProfileState = decode_state(&out);
    assert_eq!(parsed, current);

    // Same for a delta that carries nothing.
    let empty_delta = update(
        Some(&current),
        &params_of(SEED_A),
        vec![UpdateData::Delta(StateDelta::from(Vec::new()))],
    )
    .expect("an empty delta must not fail");
    let parsed: ProfileState = decode_state(&empty_delta);
    assert_eq!(parsed, current);

    // On an unpublished instance there is nothing to hand back either.
    let untouched = update(None, &params_of(SEED_A), Vec::new()).expect("must not fail");
    assert!(untouched.is_empty());
}

#[test]
fn an_unwritten_contract_validates_as_empty() {
    assert_eq!(
        EnteiProfileContract::validate_state(
            parameters(&params_of(SEED_A)),
            State::from(Vec::new()),
            RelatedContracts::new(),
        )
        .expect("empty state must validate"),
        ValidateResult::Valid
    );
    // `null` is the initial state file, and must mean the same thing.
    assert_eq!(
        EnteiProfileContract::validate_state(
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
    let state = profile(SEED_A, 7);
    let summary = EnteiProfileContract::summarize_state(
        parameters(&params_of(SEED_A)),
        state_of(&state),
    )
    .expect("summary must build");
    assert_eq!(summary.as_ref(), &7u64.to_be_bytes());
}

#[test]
fn the_delta_is_the_whole_state_only_when_it_is_newer() {
    let state = profile(SEED_A, 4);
    let newer = EnteiProfileContract::get_state_delta(
        parameters(&params_of(SEED_A)),
        state_of(&state),
        StateSummary::from(3u64.to_be_bytes().to_vec()),
    )
    .expect("delta must build");
    let parsed: ProfileState = decode_state(newer.as_ref());
    assert_eq!(parsed, state);

    // Same version and a newer summary both mean "converged": empty delta.
    for known in [4u64, 5] {
        let same = EnteiProfileContract::get_state_delta(
            parameters(&params_of(SEED_A)),
            state_of(&state),
            StateSummary::from(known.to_be_bytes().to_vec()),
        )
        .expect("delta must build");
        assert!(same.as_ref().is_empty());
    }

    // No summary at all (a fresh peer) gets everything.
    let fresh = EnteiProfileContract::get_state_delta(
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
    // Frozen vector: the derivation the node performs
    // (`ContractInstanceId::from_params_and_code`). Pinned so the app's Rust
    // helper and the node can never drift.
    let code_hash = [0xab; 32];
    let parameters: Vec<u8> = (0u8..32).collect();
    let id = profile_instance_id(&code_hash, &parameters);
    assert_eq!(id, "CmEd5PWfCx5GdRKnuTamDqTV4jU4fhJxX2Ft7XukCZTp");
    // 32 bytes → 43–44 base58 characters (the same shape as an identity id).
    assert!((43..=44).contains(&id.len()));

    // Changing either input changes the id: parameters are what make each
    // identity a different instance.
    let other_params = profile_instance_id(&code_hash, &[0xab; 32]);
    assert_ne!(id, other_params);
    let other_code = profile_instance_id(&[0xcd; 32], &parameters);
    assert_ne!(id, other_code);
    // Empty parameters are NOT the same instance as any real identity.
    assert_ne!(id, profile_instance_id(&code_hash, &[]));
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
    // A leading zero byte is a leading '1' (Bitcoin alphabet convention).
    assert_eq!(base58_encode(&[0, 0, 1]), "112");
    assert_eq!(base58_decode("112"), Some(vec![0, 0, 1]));
    // Non-alphabet characters are refused, never guessed.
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
    // Wrong padding, wrong length, whitespace, URL-safe alphabet, non-zero tail.
    assert_eq!(base64_decode("TQ="), None);
    assert_eq!(base64_decode("TQ"), None);
    assert_eq!(base64_decode("TW Fu"), None);
    assert_eq!(base64_decode("TW-u"), None);
    assert_eq!(base64_decode("TR=="), None);
}

#[test]
fn the_identity_domain_matches_the_timeline_contract() {
    // Both contracts must derive the SAME id for one key, otherwise a profile
    // could never be found from a post's `author`.
    assert_eq!(AUTHOR_DOMAIN, b"entei identity v1");
    let keys = keyset(SEED_A);
    let id = identity_id_for_keys(&keys.verifying_keys()).expect("id must derive");
    assert_eq!(id, key_set_id(AUTHOR_DOMAIN, &keys.verifying_keys()).unwrap());
}

#[test]
fn an_empty_avatar_shares_the_null_encoding_but_is_still_rejected() {
    // The payload encodes a null avatar as a zero length, so `null` and `""`
    // produce the SAME bytes. That is safe only because an empty base64 string
    // is not a decodable avatar and is refused by `profile_is_valid`: the two
    // values can never both be valid states.
    let null_payload = profile_signing_payload("@a", "A", "", None, "", 1, 2);
    let empty_payload = profile_signing_payload("@a", "A", "", Some(""), "", 1, 2);
    assert_eq!(null_payload, empty_payload);
    let mut empty = unsigned(SEED_A, 1, "Yosia");
    empty.avatar = Some(String::new());
    assert!(!profile_is_valid(&sign_with(SEED_A, empty), &params_of(SEED_A)));
}

/* ------------------------------------------------------------------------ */
/* Presence (updated_at) + History                                          */
/* ------------------------------------------------------------------------ */

fn hex_id(n: usize) -> String {
    format!("{:064x}", n)
}

fn with_history(seed: [u8; 32], version: u64, history: Vec<String>) -> ProfileState {
    let mut state = unsigned(seed, version, "Yosia");
    state.history = history;
    sign_with(seed, state)
}

#[test]
fn signed_history_is_valid_and_tampering_it_is_invalid() {
    let params = params_of(SEED_A);
    let state = with_history(SEED_A, 1, vec![hex_id(1), hex_id(2)]);
    assert!(profile_is_valid(&state, &params));
    assert_eq!(validate(&state, &params), ValidateResult::Valid);

    // Removing an entry after signing breaks the signature.
    let mut removed = state.clone();
    removed.history.pop();
    assert!(!profile_is_valid(&removed, &params));

    // Rewriting an entry after signing breaks the signature.
    let mut edited = state.clone();
    edited.history[0] = hex_id(9);
    assert!(!profile_is_valid(&edited, &params));

    // Appending after signing breaks the signature too.
    let mut appended = state;
    appended.history.push(hex_id(3));
    assert!(!profile_is_valid(&appended, &params));
}

#[test]
fn history_is_append_only_across_updates() {
    let params = params_of(SEED_A);
    let first = with_history(SEED_A, 1, vec![hex_id(1), hex_id(2)]);
    update(None, &params, vec![delta_of(&first)]).expect("first publish accepted");

    // Appending a new id with a strictly newer version is accepted.
    let second = with_history(SEED_A, 2, vec![hex_id(1), hex_id(2), hex_id(3)]);
    let out = update(
        Some(&first),
        &params,
        vec![delta_of(&second)],
    )
    .expect("append must be accepted");
    let parsed: ProfileState = decode_state(&out);
    assert_eq!(parsed.history, second.history);

    // Replacing a profile field without changing history is accepted.
    let mut third = unsigned(SEED_A, 3, "Yosia Renamed");
    third.history = second.history.clone();
    let third = sign_with(SEED_A, third);
    let out = update(Some(&second), &params, vec![delta_of(&third)])
        .expect("a newer version with unchanged history must be accepted");
    let parsed: ProfileState = decode_state(&out);
    assert_eq!(parsed.display_name, "Yosia Renamed");
    assert_eq!(parsed.history, second.history);

    // Dropping an entry fails closed (it is never pruned silently).
    let shrunk = with_history(SEED_A, 4, vec![hex_id(1), hex_id(2)]);
    assert!(update(Some(&second), &params, vec![delta_of(&shrunk)]).is_err());

    // Reordering or rewriting old entries is rejected.
    let reordered = with_history(SEED_A, 4, vec![hex_id(2), hex_id(1), hex_id(3)]);
    assert!(update(Some(&second), &params, vec![delta_of(&reordered)]).is_err());
    let rewritten = with_history(SEED_A, 4, vec![hex_id(1), hex_id(9), hex_id(3)]);
    assert!(update(Some(&second), &params, vec![delta_of(&rewritten)]).is_err());
    assert!(!history_extends(
        &[hex_id(1), hex_id(2), hex_id(3)],
        &[hex_id(1), hex_id(2)]
    ));
}

#[test]
fn duplicate_history_entries_are_rejected() {
    let params = params_of(SEED_A);
    // A duplicated id inside one state is invalid at validation time.
    let dup_state = with_history(SEED_A, 1, vec![hex_id(1), hex_id(1)]);
    assert!(!profile_is_valid(&dup_state, &params));
    assert_eq!(validate(&dup_state, &params), ValidateResult::Invalid);

    // ...and therefore also refused as an update.
    let current = with_history(SEED_A, 1, vec![hex_id(1)]);
    let dup_next = with_history(SEED_A, 2, vec![hex_id(1), hex_id(1)]);
    assert!(update(Some(&current), &params, vec![delta_of(&dup_next)]).is_err());

    // Re-adding an existing id alongside a new one is a duplicate and refused.
    let dup_append = with_history(SEED_A, 2, vec![hex_id(1), hex_id(2), hex_id(1)]);
    assert!(update(Some(&current), &params, vec![delta_of(&dup_append)]).is_err());

    assert!(!history_is_valid(&[hex_id(1), hex_id(1)]));
    assert!(history_is_valid(&[hex_id(1), hex_id(2)]));
}

#[test]
fn history_is_bounded_only_by_the_state_byte_cap_fail_closed() {
    let params = params_of(SEED_A);

    // Stored (compressed) cap is Freenet's own node-level limit (50 MiB);
    // decompressed JSON cap is 512 MiB (bomb guard only).
    assert_eq!(MAX_STATE_BYTES, 50 * 1024 * 1024);
    assert_eq!(MAX_DECOMPRESSED_BYTES, 128 * 1024 * 1024);

    // No entry-count cap: well over 2000 short ids are valid as long as the
    // encoded state stays within the caps.
    let many: Vec<String> = (0..5000).map(|i| format!("{:016x}", i)).collect();
    let many_state = with_history(SEED_A, 1, many);
    let many_bytes = serde_json::to_vec(&many_state).expect("state must encode");
    assert!(many_bytes.len() <= MAX_DECOMPRESSED_BYTES);
    assert!(profile_is_valid(&many_state, &params));
    assert_eq!(validate(&many_state, &params), ValidateResult::Valid);
    // ...and it round-trips through the EB1 stored form.
    let stored = encode_state(&many_state).expect("must encode");
    assert!(stored.starts_with(COMPRESSED_MAGIC));
    assert!(stored.len() <= MAX_STATE_BYTES);
    assert_eq!(decode_state(&stored), many_state);

    // An empty history entry is still rejected.
    let empty_entry = with_history(SEED_A, 1, vec![String::new()]);
    assert!(!profile_is_valid(&empty_entry, &params));

    // A single huge entry is fine for history_is_valid itself; the byte cap is
    // what bounds it.
    assert!(history_is_valid(&["a".repeat(10_000)]));
}

#[test]
fn a_legacy_raw_json_state_parses_and_a_noop_update_canonicalises_to_eb1() {
    let params = params_of(SEED_A);
    let current = profile(SEED_A, 2);
    let legacy_json = serde_json::to_vec(&current).expect("encode");
    assert!(!legacy_json.starts_with(COMPRESSED_MAGIC));

    // Legacy raw JSON validates and decodes.
    assert_eq!(
        EnteiProfileContract::validate_state(
            parameters(&params),
            State::from(legacy_json.clone()),
            RelatedContracts::new(),
        )
        .expect("validate_state must not error"),
        ValidateResult::Valid
    );
    assert_eq!(decode_state(&legacy_json), current);

    // An empty update (no-op) on that legacy state canonicalises to EB1.
    let out = EnteiProfileContract::update_state(
        parameters(&params),
        State::from(legacy_json),
        Vec::new(),
    )
    .expect("no-op update must succeed");
    let stored = out.new_state.expect("state present").as_ref().to_vec();
    assert!(stored.starts_with(COMPRESSED_MAGIC));
    assert_eq!(decode_state(&stored), current);

    // A second no-op over the canonical EB1 state is a byte no-op.
    let again = EnteiProfileContract::update_state(
        parameters(&params),
        State::from(stored.clone()),
        Vec::new(),
    )
    .expect("no-op update must succeed");
    assert_eq!(again.new_state.expect("state present").as_ref(), stored.as_slice());
}

#[test]
fn a_record_without_history_or_updated_at_still_decodes() {
    // Backward compatibility: history and updated_at are #[serde(default)].
    let legacy = r#"{
        "version": 1,
        "handle": "@yosia",
        "display_name": "Yosia",
        "bio": "legacy",
        "avatar": null,
        "avatar_mime": "",
        "pubkey": "",
        "sig": ""
    }"#;
    let parsed: ProfileState = serde_json::from_str(legacy).expect("legacy JSON must decode");
    assert_eq!(parsed.updated_at, 0);
    assert!(parsed.history.is_empty());
    assert_eq!(parsed.version, 1);
    assert_eq!(parsed.handle, "@yosia");

    // A signed legacy state (updated_at = 0) still verifies with the new code
    // because an empty history produces the original payload bytes.
    let mut state = unsigned(SEED_A, 1, "Yosia");
    state.updated_at = 0;
    let state = sign_with(SEED_A, state);
    assert_eq!(
        profile_state_payload(&state),
        profile_signing_payload(
            &state.handle,
            &state.display_name,
            &state.bio,
            None,
            "",
            state.version,
            0
        )
    );
    assert!(profile_is_valid(&state, &params_of(SEED_A)));
}

#[test]
fn non_empty_history_changes_the_signing_payload() {
    let empty = profile_signing_payload_with_history("@a", "A", "", None, "", 1, 2, &[]);
    let with = profile_signing_payload_with_history(
        "@a",
        "A",
        "",
        None,
        "",
        1,
        2,
        &[hex_id(1)],
    );
    assert_ne!(empty, with);
    // Non-empty history must not collide with the empty suffix.
    let state = with_history(SEED_A, 1, vec![hex_id(1)]);
    assert_eq!(profile_state_payload(&state), profile_signing_payload_with_history(
        &state.handle,
        &state.display_name,
        &state.bio,
        state.avatar.as_deref(),
        &state.avatar_mime,
        state.version,
        state.updated_at,
        &state.history,
    ));
    assert_eq!(profile_state_payload(&state).len(), profile_signing_payload(
        &state.handle,
        &state.display_name,
        &state.bio,
        state.avatar.as_deref(),
        &state.avatar_mime,
        state.version,
        state.updated_at,
    ).len() + 4 + 4 + hex_id(1).len());
    assert!(profile_is_valid(&state, &params_of(SEED_A)));
}

#[test]
fn presence_updated_at_is_signed_and_round_trips() {
    let mut state = with_history(SEED_A, 1, vec![hex_id(1)]);
    state.updated_at = 1_760_000_000_000;
    let state = sign_with(SEED_A, state);
    assert!(profile_is_valid(&state, &params_of(SEED_A)));
    let encoded = serde_json::to_vec(&state).expect("state must encode");
    let decoded: ProfileState = serde_json::from_slice(&encoded).expect("state must decode");
    assert_eq!(decoded.updated_at, 1_760_000_000_000);
    assert_eq!(decoded.history, vec![hex_id(1)]);
}

#[test]
fn the_wasm_artifact_derives_the_documented_instance_id_for_the_test_author() {
    // Pinned so a WASM rebuild that is not reflected in wasm/README.md fails
    // loudly. Parameters = the raw identity id of the fixed test seed.
    let bytes = include_bytes!("../wasm/entei_profile_contract.wasm");
    assert_eq!(
        &bytes[..4],
        b"\0asm",
        "must be a raw WASM module, not fdev output"
    );
    let code_hash = CodeHash::from_code(bytes);
    assert_eq!(
        hex_encode(&code_hash[..]),
        "6f92e6dd5bfdc8e4b440218f116b04309ce4db9553840306fbe3412b1f3ca591"
    );
    assert_eq!(
        base58_encode(&code_hash[..]),
        "8WYBAF7sqnj3UxoL6uhd1UBPVVWH12WLcFJKAVUUGqLU"
    );
    assert_eq!(
        profile_instance_id(&code_hash[..], &params_of(SEED_A)),
        "DpDv8WSNrLWD4kKRmZKnmPt5ZThtEmMQ53sGbZhP5bud"
    );
    assert_eq!(
        profile_instance_id(&code_hash[..], &(0u8..32).collect::<Vec<u8>>()),
        "29W7r7aRM3yc5UvSNDQkSUZaJ8H6FMVdWDkAacPyMLfK"
    );
}

#[test]
fn the_arithmetic_payload_length_matches_the_built_payload() {
    for history in [vec![], vec![hex_id(1)], vec![hex_id(1), hex_id(2)]] {
        let built = profile_signing_payload_with_history(
            "@a", "A", "bio", Some("AAAA"), "image/webp", 7, 99, &history,
        );
        assert_eq!(
            profile_signing_payload_len("@a", "A", "bio", Some("AAAA"), "image/webp", &history),
            built.len()
        );
    }
}
