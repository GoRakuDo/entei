//! Unit tests for the handle contract: signature, identity binding, the
//! first-come-first-served uniqueness rule, release, and the byte caps.
//!
//! These call `ContractInterface` directly against in-memory states; they do not
//! need a WASM runtime.

use entei_freenet_handle_contract::{
    base58_decode, base58_encode, encode_state, handle_fields_are_valid, handle_instance_id,
    handle_is_canonical, handle_is_valid, handle_signing_payload, handle_state_payload,
    handle_update_is_acceptable, hex_encode, identity_id_for_keys, parse_handle,
    EnteiHandleContract, HandleState, AUTHOR_DOMAIN, COMPRESSED_MAGIC, HANDLE_DOMAIN,
    MAX_DECOMPRESSED_BYTES, MAX_HANDLE_BYTES, MAX_OWNER_BYTES, MAX_PUBKEY_HEX_BYTES,
    MAX_SIG_HEX_BYTES, MAX_STATE_BYTES, REQUIRED_ALGS,
};
use freenet_crypto::{key_set_id, SigningKeySet};
use freenet_stdlib::prelude::{
    ContractInterface, Parameters, RelatedContracts, State, StateDelta, StateSummary, UpdateData,
    ValidateResult,
};

/// Fixed master seeds: two identities so we can test "someone else".
const SEED_A: [u8; 32] = [0x11; 32];
const SEED_B: [u8; 32] = [0x22; 32];

/// The handle every test claims unless it is testing the name rules.
const HANDLE: &str = "yosiakefas";

fn keyset(seed: [u8; 32]) -> SigningKeySet {
    SigningKeySet::from_seed(&seed, REQUIRED_ALGS).expect("fixed seed must derive a key set")
}

/// The base58 identity id this seed owns — the contract's `owner`.
fn owner_of(seed: [u8; 32]) -> String {
    let keys = keyset(seed);
    let id = identity_id_for_keys(&keys.verifying_keys()).expect("identity id must derive");
    base58_encode(&id)
}

/// An unsigned claim/release for `seed`. Mutating a field afterwards produces a
/// genuine "tampered" state.
fn unsigned(seed: [u8; 32], handle: &str, claimed_at: u64, released: bool) -> HandleState {
    let keys = keyset(seed);
    HandleState {
        handle: handle.to_string(),
        owner: owner_of(seed),
        pubkey: hex_encode(&keys.verifying_keys().to_bytes()),
        sig: String::new(),
        claimed_at,
        released,
    }
}

fn sign_with(seed: [u8; 32], mut state: HandleState) -> HandleState {
    let keys = keyset(seed);
    let payload = handle_state_payload(&state);
    let sig = keys
        .sign(HANDLE_DOMAIN, &payload)
        .expect("signing must succeed");
    state.sig = hex_encode(&sig.to_bytes());
    state
}

fn claim(seed: [u8; 32], handle: &str) -> HandleState {
    sign_with(seed, unsigned(seed, handle, 1_730_000_000_000, false))
}

fn release(seed: [u8; 32], handle: &str, claimed_at: u64) -> HandleState {
    sign_with(seed, unsigned(seed, handle, claimed_at, true))
}

fn parameters(bytes: &[u8]) -> Parameters<'static> {
    Parameters::from(bytes.to_vec())
}

fn state_of(state: &HandleState) -> State<'static> {
    State::from(serde_json::to_vec(state).expect("state must encode"))
}

/// Decode a stored/returned state (`EB1` brotli JSON or legacy raw JSON).
fn decode_state(bytes: &[u8]) -> HandleState {
    parse_handle(bytes)
        .expect("state must decode")
        .expect("state must be present")
}

fn delta_of(state: &HandleState) -> UpdateData<'static> {
    UpdateData::Delta(StateDelta::from(
        serde_json::to_vec(state).expect("state must encode"),
    ))
}

fn validate(state: &HandleState, handle: &str) -> ValidateResult {
    EnteiHandleContract::validate_state(
        parameters(handle.as_bytes()),
        state_of(state),
        RelatedContracts::new(),
    )
    .expect("validate_state must not error")
}

fn update(
    current: Option<&HandleState>,
    handle: &str,
    data: Vec<UpdateData<'static>>,
) -> Result<Vec<u8>, freenet_stdlib::prelude::ContractError> {
    let bytes = match current {
        Some(state) => serde_json::to_vec(state).expect("state must encode"),
        None => Vec::new(),
    };
    let modification = EnteiHandleContract::update_state(
        parameters(handle.as_bytes()),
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
fn a_correctly_signed_claim_is_valid() {
    let state = claim(SEED_A, HANDLE);
    assert!(handle_is_valid(&state, HANDLE.as_bytes()));
    assert_eq!(validate(&state, HANDLE), ValidateResult::Valid);
}

#[test]
fn a_claim_signed_by_another_key_does_not_bind_to_this_owner() {
    // Built for SEED_B but offered under SEED_A's owner id: the pubkey→owner
    // binding fails before the signature is checked.
    let state = claim(SEED_B, HANDLE);
    let mut forged = state.clone();
    forged.owner = owner_of(SEED_A);
    assert!(!handle_fields_are_valid(&forged, HANDLE.as_bytes()));
    assert!(!handle_is_valid(&forged, HANDLE.as_bytes()));
    assert_eq!(validate(&forged, HANDLE), ValidateResult::Invalid);
}

#[test]
fn a_state_offered_to_a_different_handle_is_invalid() {
    // The parameters ARE the uniqueness key: the same signed claim cannot be
    // moved to another handle's instance.
    let state = claim(SEED_A, HANDLE);
    assert!(!handle_is_valid(&state, b"someoneelse"));
    assert_eq!(validate(&state, "someoneelse"), ValidateResult::Invalid);
}

#[test]
fn tampering_with_any_signed_field_is_invalid() {
    let base = claim(SEED_A, HANDLE);
    let params = HANDLE.as_bytes();

    let mut reclaimed = base.clone();
    reclaimed.claimed_at += 1;
    assert!(!handle_is_valid(&reclaimed, params));

    let mut renamed = base.clone();
    renamed.handle = "other".to_string();
    assert!(!handle_is_valid(&renamed, params));

    let mut reowned = base.clone();
    reowned.owner = owner_of(SEED_B);
    assert!(!handle_is_valid(&reowned, params));

    // Flipping `released` without a new signature is a release forgery.
    let mut released = base.clone();
    released.released = true;
    assert!(!handle_is_valid(&released, params));

    let mut repub = base;
    repub.pubkey = hex_encode(&keyset(SEED_B).verifying_keys().to_bytes());
    assert!(!handle_is_valid(&repub, params));
}

#[test]
fn a_claim_signature_cannot_be_replayed_as_a_release() {
    // `released` is inside the signed payload, so the domain can be shared.
    let claim_state = claim(SEED_A, HANDLE);
    let mut as_release = claim_state.clone();
    as_release.released = true;
    assert!(!handle_is_valid(&as_release, HANDLE.as_bytes()));

    let release_state = release(SEED_A, HANDLE, claim_state.claimed_at);
    assert_ne!(
        handle_state_payload(&claim_state),
        handle_state_payload(&release_state)
    );
    assert!(handle_is_valid(&release_state, HANDLE.as_bytes()));
}

/* ------------------------------------------------------------------------ */
/* Handle rules (canonical slug)                                            */
/* ------------------------------------------------------------------------ */

#[test]
fn canonical_handles_are_accepted_and_the_rest_refused() {
    for ok in ["a", "yosiakefas", "y0s1a", "a_b", "a.b", "0", "a".repeat(MAX_HANDLE_BYTES).as_str()] {
        assert!(handle_is_canonical(ok), "{ok} must be canonical");
    }
    let too_long = "a".repeat(MAX_HANDLE_BYTES + 1);
    for bad in [
        "",
        "Yosiakefas",     // uppercase
        "@yosiakefas",    // leading @
        "_a",             // leading underscore
        ".a",             // leading dot
        "a_",             // trailing underscore
        "a.",             // trailing dot
        "a b",            // space
        "a-b",            // dash is not in the alphabet
        "a/b",
        "日本語",
        too_long.as_str(),
    ] {
        assert!(!handle_is_canonical(bad), "{bad:?} must not be canonical");
    }
}

/// The cap is the INSTANCE KEY, not a display limit: a wider cap splits the
/// namespace (a 25-byte name could never equal a 24-byte one) and a narrower
/// one strands every claim made at the old size. Pinned literally so a silent
/// edit of the constant is a failing test, not a network-wide rename.
#[test]
fn the_handle_cap_is_twenty_four_bytes() {
    assert_eq!(MAX_HANDLE_BYTES, 24);
    assert!(handle_is_canonical(&"a".repeat(24)));
    assert!(!handle_is_canonical(&"a".repeat(25)));
    // Realistic slugs on both sides of the line.
    assert!(handle_is_canonical("yosia_kefasu"));
    assert!(handle_is_canonical("yoshia_kefasu"));
    assert!(handle_is_canonical("yosiakefas"));
    // …and the cap reaches the contract's own entry points, not just the helper.
    assert_eq!(validate(&claim(SEED_A, "yoshia_kefasu"), "yoshia_kefasu"), ValidateResult::Valid);
    assert_eq!(
        validate(&claim(SEED_A, "a".repeat(25).as_str()), "a".repeat(25).as_str()),
        ValidateResult::Invalid
    );
}

#[test]
fn a_non_canonical_handle_can_never_be_an_instance() {
    let state = claim(SEED_A, "Yosiakefas");
    // Signed correctly, but the parameters themselves are refused first.
    assert_eq!(validate(&state, "Yosiakefas"), ValidateResult::Invalid);
    assert_eq!(validate(&claim(SEED_A, HANDLE), "yosiakefas_"), ValidateResult::Invalid);
    assert!(update(None, "Yosiakefas", vec![delta_of(&state)]).is_err());
    assert!(update(None, "Yosiakefas_", vec![delta_of(&state)]).is_err());
}

#[test]
fn field_caps_are_enforced() {
    let base = claim(SEED_A, HANDLE);

    let mut long_owner = base.clone();
    long_owner.owner = "1".repeat(MAX_OWNER_BYTES + 1);
    assert!(!handle_fields_are_valid(&long_owner, HANDLE.as_bytes()));

    let mut long_pubkey = base.clone();
    long_pubkey.pubkey = "aa".repeat(MAX_PUBKEY_HEX_BYTES);
    assert!(!handle_fields_are_valid(&long_pubkey, HANDLE.as_bytes()));

    let mut long_sig = base.clone();
    long_sig.sig = "aa".repeat(MAX_SIG_HEX_BYTES);
    assert!(!handle_fields_are_valid(&long_sig, HANDLE.as_bytes()));

    // An EMPTY signature is never valid (the caps only bound the upper side).
    let mut empty_sig = base.clone();
    empty_sig.sig = String::new();
    assert!(!handle_is_valid(&empty_sig, HANDLE.as_bytes()));

    // Non-canonical hex (uppercase) is refused by the round-trip check.
    let mut upper = base;
    upper.pubkey = upper.pubkey.to_uppercase();
    assert!(!handle_fields_are_valid(&upper, HANDLE.as_bytes()));
}

#[test]
fn the_signing_payload_is_length_prefixed_and_domain_separated() {
    let payload = handle_signing_payload(HANDLE, "OWNER", 7, false);
    let mut expected = Vec::new();
    expected.extend_from_slice(&(HANDLE.len() as u32).to_be_bytes());
    expected.extend_from_slice(HANDLE.as_bytes());
    expected.extend_from_slice(&5u32.to_be_bytes());
    expected.extend_from_slice(b"OWNER");
    expected.extend_from_slice(&7u64.to_be_bytes());
    expected.push(0);
    assert_eq!(payload, expected);
    assert_eq!(
        handle_signing_payload(HANDLE, "OWNER", 7, true).last(),
        Some(&1)
    );
    // The profile contract's domain must not be reusable here.
    assert_eq!(HANDLE_DOMAIN, b"entei handle v1");
    assert_ne!(HANDLE_DOMAIN, b"entei profile v1");
}

/* ------------------------------------------------------------------------ */
/* Updates (first come first served, release returns the handle)             */
/* ------------------------------------------------------------------------ */

#[test]
fn the_first_claim_is_accepted() {
    let state = claim(SEED_A, HANDLE);
    let out = update(None, HANDLE, vec![delta_of(&state)]).expect("the first claim must land");
    let parsed: HandleState = decode_state(&out);
    assert_eq!(parsed, state);
}

#[test]
fn a_different_owner_cannot_claim_a_handle_that_is_taken() {
    let holder = claim(SEED_A, HANDLE);
    let intruder = claim(SEED_B, HANDLE);
    assert!(update(Some(&holder), HANDLE, vec![delta_of(&intruder)]).is_err());
    // …and the stored owner is unchanged.
    assert_eq!(
        handle_update_is_acceptable(Some(&holder), &intruder),
        false
    );
}

#[test]
fn the_same_owner_may_re_send_the_identical_claim_but_not_move_claimed_at() {
    let first = claim(SEED_A, HANDLE);
    // Identical resend is a no-op that keeps the stored bytes.
    let out = update(Some(&first), HANDLE, vec![delta_of(&first)]).expect("idempotent re-claim");
    let parsed: HandleState = decode_state(&out);
    assert_eq!(parsed, first);
    assert!(handle_update_is_acceptable(Some(&first), &first));

    // Same owner, NEWER claimed_at: refused. A claim is one event, so the
    // timestamp may not move while the claim stands (the summary would churn).
    let later = sign_with(SEED_A, unsigned(SEED_A, HANDLE, 1_730_000_000_999, false));
    assert!(
        !handle_update_is_acceptable(Some(&first), &later),
        "a re-claim with a new claimed_at must not be acceptable"
    );
    assert!(
        update(Some(&first), HANDLE, vec![delta_of(&later)]).is_err(),
        "a re-claim with a new claimed_at must be refused"
    );
    // The stored state did not move.
    let after = handle_update_is_acceptable(Some(&first), &first);
    assert!(after);

    // The owner can still release (that is the one allowed change).
    let freed = release(SEED_A, HANDLE, 1_730_000_001_000);
    assert!(handle_update_is_acceptable(Some(&first), &freed));
}

#[test]
fn the_owner_can_release_and_another_identity_can_then_claim() {
    let holder = claim(SEED_A, HANDLE);
    let freed = release(SEED_A, HANDLE, 1_730_000_001_000);
    let out = update(Some(&holder), HANDLE, vec![delta_of(&freed)])
        .expect("the current owner's release must land");
    let parsed: HandleState = decode_state(&out);
    assert!(parsed.released);
    assert_eq!(parsed.owner, owner_of(SEED_A));

    // Now B claims it: accepted even though the stored owner is A, because the
    // handle was returned to the pool.
    let taken = claim(SEED_B, HANDLE);
    let out = update(Some(&freed), HANDLE, vec![delta_of(&taken)])
        .expect("a released handle must be claimable by anyone");
    let parsed: HandleState = decode_state(&out);
    assert_eq!(parsed, taken);
    assert_eq!(parsed.owner, owner_of(SEED_B));
}

#[test]
fn a_release_from_anyone_but_the_current_owner_is_rejected() {
    let holder = claim(SEED_A, HANDLE);
    let foreign_release = release(SEED_B, HANDLE, 1_730_000_001_000);
    assert!(update(Some(&holder), HANDLE, vec![delta_of(&foreign_release)]).is_err());
    // A foreign CLAIM is refused for the same reason: only the owner may write.
    assert!(update(
        Some(&holder),
        HANDLE,
        vec![delta_of(&claim(SEED_B, HANDLE))]
    )
    .is_err());
}

#[test]
fn a_released_handle_cannot_be_released_again() {
    let freed = release(SEED_A, HANDLE, 1_730_000_001_000);
    // Neither the former owner nor anyone else: there is no current owner.
    assert!(update(
        Some(&freed),
        HANDLE,
        vec![delta_of(&release(SEED_A, HANDLE, 1_730_000_002_000))]
    )
    .is_err());
    assert!(update(
        Some(&freed),
        HANDLE,
        vec![delta_of(&release(SEED_B, HANDLE, 1_730_000_002_000))]
    )
    .is_err());
}

#[test]
fn a_release_cannot_start_an_unclaimed_handle() {
    // Nothing stored: only a live claim may create the state.
    let freed = release(SEED_A, HANDLE, 1);
    assert!(update(None, HANDLE, vec![delta_of(&freed)]).is_err());
}

#[test]
fn an_invalid_or_foreign_delta_is_rejected() {
    let holder = claim(SEED_A, HANDLE);

    // Tampered body after signing.
    let mut tampered = claim(SEED_B, HANDLE);
    tampered.claimed_at += 1;
    assert!(update(Some(&holder), HANDLE, vec![delta_of(&tampered)]).is_err());

    // Signed by another identity and offered under the wrong handle.
    let foreign = claim(SEED_B, "otherhandle");
    assert!(update(Some(&holder), HANDLE, vec![delta_of(&foreign)]).is_err());
    assert!(update(None, HANDLE, vec![delta_of(&foreign)]).is_err());
}

#[test]
fn a_state_payload_is_accepted_like_a_delta() {
    let next = claim(SEED_A, HANDLE);
    let out = update(
        None,
        HANDLE,
        vec![UpdateData::State(State::from(
            serde_json::to_vec(&next).expect("state must encode"),
        ))],
    )
    .expect("a full state must be accepted like a delta");
    let parsed: HandleState = decode_state(&out);
    assert_eq!(parsed, next);
}

#[test]
fn an_empty_update_is_a_no_op_that_keeps_the_stored_bytes() {
    let current = claim(SEED_A, HANDLE);
    let out = update(Some(&current), HANDLE, Vec::new()).expect("an empty update must not fail");
    let parsed: HandleState = decode_state(&out);
    assert_eq!(parsed, current);

    let empty_delta = update(
        Some(&current),
        HANDLE,
        vec![UpdateData::Delta(StateDelta::from(Vec::new()))],
    )
    .expect("an empty delta must not fail");
    let parsed: HandleState = decode_state(&empty_delta);
    assert_eq!(parsed, current);

    // On an unclaimed instance there is nothing to hand back either.
    let untouched = update(None, HANDLE, Vec::new()).expect("must not fail");
    assert!(untouched.is_empty());
}

#[test]
fn a_legacy_raw_json_state_parses_and_a_noop_update_canonicalises_to_eb1() {
    let current = claim(SEED_A, HANDLE);
    let legacy_json = serde_json::to_vec(&current).expect("encode");
    assert!(!legacy_json.starts_with(COMPRESSED_MAGIC));
    assert_eq!(decode_state(&legacy_json), current);

    let out = EnteiHandleContract::update_state(
        parameters(HANDLE.as_bytes()),
        State::from(legacy_json),
        Vec::new(),
    )
    .expect("no-op update must succeed");
    let stored = out.new_state.expect("state present").as_ref().to_vec();
    assert!(stored.starts_with(COMPRESSED_MAGIC));
    assert_eq!(decode_state(&stored), current);
    assert_eq!(stored, encode_state(&current).expect("encode"));

    let again = EnteiHandleContract::update_state(
        parameters(HANDLE.as_bytes()),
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
    let result = EnteiHandleContract::validate_state(
        parameters(HANDLE.as_bytes()),
        State::from(oversized.clone()),
        RelatedContracts::new(),
    )
    .expect("validate_state must not error");
    assert_eq!(result, ValidateResult::Invalid);
    assert!(update(
        None,
        HANDLE,
        vec![UpdateData::Delta(StateDelta::from(oversized))],
    )
    .is_err());
}

#[test]
fn an_unclaimed_contract_validates_as_empty() {
    for empty in [Vec::new(), b"null".to_vec()] {
        assert_eq!(
            EnteiHandleContract::validate_state(
                parameters(HANDLE.as_bytes()),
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
fn the_summary_is_empty_until_the_first_claim_and_a_digest_after() {
    let unclaimed = EnteiHandleContract::summarize_state(
        parameters(HANDLE.as_bytes()),
        State::from(Vec::new()),
    )
    .expect("summary must build");
    assert!(unclaimed.as_ref().is_empty());

    let state = claim(SEED_A, HANDLE);
    let summary =
        EnteiHandleContract::summarize_state(parameters(HANDLE.as_bytes()), state_of(&state))
            .expect("summary must build");
    assert_eq!(summary.as_ref().len(), 32);
    // A release changes the digest (the node notices the newer state).
    let released = release(SEED_A, HANDLE, 1_730_000_001_000);
    let released_summary = EnteiHandleContract::summarize_state(
        parameters(HANDLE.as_bytes()),
        state_of(&released),
    )
    .expect("summary must build");
    assert_ne!(summary.as_ref(), released_summary.as_ref());
}

#[test]
fn the_delta_is_the_whole_state_only_when_the_summary_differs() {
    let state = claim(SEED_A, HANDLE);
    let summary =
        EnteiHandleContract::summarize_state(parameters(HANDLE.as_bytes()), state_of(&state))
            .expect("summary must build");
    let fresh = EnteiHandleContract::get_state_delta(
        parameters(HANDLE.as_bytes()),
        state_of(&state),
        StateSummary::from(Vec::new()),
    )
    .expect("delta must build");
    let parsed: HandleState = decode_state(fresh.as_ref());
    assert_eq!(parsed, state);

    let same = EnteiHandleContract::get_state_delta(
        parameters(HANDLE.as_bytes()),
        state_of(&state),
        summary,
    )
    .expect("delta must build");
    assert!(same.as_ref().is_empty());
}

#[test]
fn an_unclaimed_instance_answers_with_an_empty_delta() {
    let delta = EnteiHandleContract::get_state_delta(
        parameters(HANDLE.as_bytes()),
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
    // Frozen vector: the derivation the node performs
    // (`ContractInstanceId::from_params_and_code`). Pinned so the app's Rust
    // helper and the node can never drift.
    let code_hash = [0xab; 32];
    let id = handle_instance_id(&code_hash, HANDLE.as_bytes());
    assert_eq!(id, "9UbphY4DXETRLEZt1RUgk9iFAg3wLbVFpTJ11G3ToFYY");
    assert!((43..=44).contains(&id.len()));

    // The parameters ARE the handle: a different handle is a different instance.
    let other = handle_instance_id(&code_hash, b"someoneelse");
    assert_ne!(id, other);
    // A different contract (code hash) is a different instance for the same
    // handle, so a rebuilt WASM never inherits the old claims.
    assert_ne!(id, handle_instance_id(&[0xcd; 32], HANDLE.as_bytes()));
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
fn the_identity_domain_matches_the_profile_and_timeline_contracts() {
    assert_eq!(AUTHOR_DOMAIN, b"entei identity v1");
    let keys = keyset(SEED_A);
    let id = identity_id_for_keys(&keys.verifying_keys()).expect("id must derive");
    assert_eq!(id, key_set_id(AUTHOR_DOMAIN, &keys.verifying_keys()).unwrap());
    assert_eq!(owner_of(SEED_A), base58_encode(&id));
}
