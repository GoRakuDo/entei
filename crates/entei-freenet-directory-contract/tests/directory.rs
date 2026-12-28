//! Unit tests for the directory contract (schema v2): pinned root admin +
//! flexible admin set, signature, the last-write-wins version rule,
//! empty-parameters enforcement, the pointer code hashes, the retired lists,
//! the caps and the pre-parse size guards.
//!
//! These call `ContractInterface` directly against in-memory states; they do not
//! need a WASM runtime. Tests never hold the root admin's secret key (it is
//! Yosia's real account key and stays on his device): the root path is covered
//! through the exported `directory_update_is_authorized` rule, while all
//! signature/update paths run with ordinary test identities as co-admins.

use entei_freenet_directory_contract::{
    base58_decode, base58_encode, directory_instance_id, directory_is_valid, directory_signer_id,
    directory_signing_payload, directory_state_payload, directory_update_is_authorized,
    encode_state, hex_encode, identity_id_for_keys, parse_directory, DirectoryState,
    EnteiDirectoryContract, AUTHOR_DOMAIN, COMPRESSED_MAGIC, DIRECTORY_DOMAIN, MAX_ADMINS,
    MAX_DECOMPRESSED_BYTES, MAX_ID_BYTES, MAX_PUBKEY_HEX_BYTES, MAX_RETIRED_IDS,
    MAX_SIG_HEX_BYTES, MAX_STATE_BYTES, REQUIRED_ALGS, ROOT_ADMIN_ID,
    SCHEMA_VERSION,
};
use freenet_crypto::{key_set_id, SigningKeySet};
use freenet_stdlib::prelude::{
    CodeHash, ContractInterface, Parameters, RelatedContracts, State, StateDelta, StateSummary,
    UpdateData, ValidateResult,
};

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

/// Plausible contract ids for the pointer / retired fields (32-byte base58).
const ID_A: &str = "CmEd5PWfCx5GdRKnuTamDqTV4jU4fhJxX2Ft7XukCZTp";
const ID_B: &str = "8u2AQ6qkiSmv5CGZfQ37F1WaUHM5YXMUiBNbMDp4CHCz";
const ID_C: &str = "5F7kM8bQwYfZJ3nT1vRc2dHs4eLgU6pXaK9mNqW7yBzD";

/// `n` distinct base58 32-byte ids, offset so separate lists never collide.
fn distinct_ids(n: usize, offset: usize) -> Vec<String> {
    (0..n)
        .map(|i| {
            let v = offset + i;
            let mut bytes = [0u8; 32];
            bytes[0] = v as u8;
            bytes[1] = (v >> 8) as u8;
            base58_encode(&bytes)
        })
        .collect()
}

fn unsigned(seed: [u8; 32], version: u64, admins: Vec<String>) -> DirectoryState {
    let keys = keyset(seed);
    DirectoryState {
        schema_version: SCHEMA_VERSION,
        version,
        admins,
        timeline_board_code: ID_A.to_string(),
        timeline_chunk_code: ID_B.to_string(),
        profile_code: ID_C.to_string(),
        identity_backup_code: ID_A.to_string(),
        retired_timeline_codes: vec![ID_C.to_string()],
        retired_board_codes: vec![ID_B.to_string()],
        retired_timeline_instances: vec![ID_A.to_string()],
        retired_profile_codes: vec![ID_C.to_string()],
        updated_at: 1_790_000_000_000 + version as i64,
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

/// Signed by A with admins = [ROOT, A].
fn directory(version: u64) -> DirectoryState {
    sign_with(
        SEED_A,
        unsigned(
            SEED_A,
            version,
            vec![ROOT_ADMIN_ID.to_string(), id_of(SEED_A)],
        ),
    )
}

fn parameters(bytes: &[u8]) -> Parameters<'static> {
    Parameters::from(bytes.to_vec())
}

fn state_of(state: &DirectoryState) -> State<'static> {
    State::from(serde_json::to_vec(state).expect("state must encode"))
}

/// Decode a stored/returned state (`EB1` brotli JSON or legacy raw JSON).
fn decode_state(bytes: &[u8]) -> DirectoryState {
    parse_directory(bytes)
        .expect("state must decode")
        .expect("state must be present")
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
/* Root admin + authorization rule                                          */
/* ------------------------------------------------------------------------ */

#[test]
fn the_root_admin_id_is_a_valid_identity_id() {
    assert_eq!(
        base58_decode(ROOT_ADMIN_ID).map(|b| b.len()),
        Some(32),
        "ROOT_ADMIN_ID must be a base58 32-byte identity id"
    );
    assert_ne!(ROOT_ADMIN_ID, id_of(SEED_A));
    assert_eq!(
        ROOT_ADMIN_ID,
        "63iTh6HKfjp9i2XFbmKauPLzU2wyFEQuEGYb4EDvygyr"
    );
}

#[test]
fn the_authorization_rule_allows_only_root_on_first_publish() {
    let root = vec![ROOT_ADMIN_ID.to_string()];
    let root_a = vec![ROOT_ADMIN_ID.to_string(), id_of(SEED_A)];
    let root_b = vec![ROOT_ADMIN_ID.to_string(), id_of(SEED_B)];

    // First publish: ONLY the root admin may write. A self-listing co-admin
    // candidate is refused so nobody else can plant an initial state.
    assert!(directory_update_is_authorized(None, ROOT_ADMIN_ID, &root));
    assert!(directory_update_is_authorized(None, ROOT_ADMIN_ID, &root_a));
    assert!(!directory_update_is_authorized(None, &id_of(SEED_A), &root_a));
    assert!(!directory_update_is_authorized(None, &id_of(SEED_B), &root_b));
    assert!(!directory_update_is_authorized(None, &id_of(SEED_A), &root_b));
    assert!(!directory_update_is_authorized(None, &id_of(SEED_A), &root));
    // Root missing from candidate admins is rejected by the fields check
    // (`directory_fields_are_valid`), not by the authorization rule itself.
    assert!(directory_update_is_authorized(
        None,
        ROOT_ADMIN_ID,
        &[id_of(SEED_A)]
    ));
    let no_root = sign_with(SEED_A, unsigned(SEED_A, 1, vec![id_of(SEED_A)]));
    assert!(!directory_is_valid(&no_root));

    // Afterwards: anyone listed in the stored state's admins (root is always
    // listed there, so root stays authorized).
    let current = directory(1); // admins = [ROOT, A]
    assert!(directory_update_is_authorized(
        Some(&current),
        ROOT_ADMIN_ID,
        &root
    ));
    assert!(directory_update_is_authorized(
        Some(&current),
        &id_of(SEED_A),
        &root
    ));
    assert!(!directory_update_is_authorized(
        Some(&current),
        &id_of(SEED_B),
        &root
    ));
    assert!(!directory_update_is_authorized(
        Some(&current),
        &id_of(SEED_C),
        &root_a
    ));
}

#[test]
fn a_non_root_cannot_first_publish_from_null_and_a_co_admin_can_update_after_root() {
    // Non-root A (even self-listing in admins with root present) is refused on
    // a null state: only root can plant the initial state.
    let state = directory(2); // signed by A, admins = [ROOT, A], schema v2
    assert_eq!(state.schema_version, 2);
    assert!(directory_is_valid(&state));
    assert!(
        update(None, &[], vec![delta_of(&state)]).is_err(),
        "non-root first publish must be refused"
    );

    // Once root has planted v1 (admins = [ROOT, A]), A — listed in the stored
    // admins — may publish v2.
    let planted = directory(1); // admins = [ROOT, A]
    let out = update(Some(&planted), &[], vec![delta_of(&state)])
        .expect("a listed co-admin update after root's state must be accepted");
    assert_eq!(decode_state(&out), state);
}

#[test]
fn version_u64_max_is_rejected() {
    let max = sign_with(
        SEED_A,
        unsigned(
            SEED_A,
            u64::MAX,
            vec![ROOT_ADMIN_ID.to_string(), id_of(SEED_A)],
        ),
    );
    assert!(!directory_is_valid(&max));
    assert_eq!(validate(&max, &[]), ValidateResult::Invalid);
    let current = directory(1);
    assert!(update(Some(&current), &[], vec![delta_of(&max)]).is_err());
}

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
    // A's record signed by another key: fields are structurally valid, the
    // signature must fail.
    let other = keyset(SEED_B);
    let mut state = unsigned(SEED_A, 1, vec![ROOT_ADMIN_ID.to_string(), id_of(SEED_A)]);
    let payload = directory_state_payload(&state);
    let sig = other.sign(DIRECTORY_DOMAIN, &payload).unwrap();
    state.sig = hex_encode(&sig.to_bytes());
    assert!(!directory_is_valid(&state));
    assert_eq!(validate(&state, &[]), ValidateResult::Invalid);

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

    let mut added_admin = base.clone();
    added_admin.admins.push(id_of(SEED_B));
    assert!(!directory_is_valid(&added_admin));

    let mut removed_co_admin = base.clone();
    removed_co_admin.admins = vec![ROOT_ADMIN_ID.to_string()];
    assert!(!directory_is_valid(&removed_co_admin));

    let mut changed_board = base.clone();
    changed_board.timeline_board_code = ID_B.to_string();
    assert!(!directory_is_valid(&changed_board));

    let mut changed_chunk = base.clone();
    changed_chunk.timeline_chunk_code = ID_A.to_string();
    assert!(!directory_is_valid(&changed_chunk));

    let mut changed_profile = base.clone();
    changed_profile.profile_code = ID_A.to_string();
    assert!(!directory_is_valid(&changed_profile));

    let mut changed_backup = base.clone();
    changed_backup.identity_backup_code = ID_B.to_string();
    assert!(!directory_is_valid(&changed_backup));

    let mut changed_retired_chunk = base.clone();
    changed_retired_chunk.retired_timeline_codes.clear();
    assert!(!directory_is_valid(&changed_retired_chunk));

    let mut changed_retired_board = base.clone();
    changed_retired_board.retired_board_codes.clear();
    assert!(!directory_is_valid(&changed_retired_board));

    let mut changed_retired_instance = base.clone();
    changed_retired_instance.retired_timeline_instances.clear();
    assert!(!directory_is_valid(&changed_retired_instance));

    let mut changed_retired_profile = base.clone();
    changed_retired_profile.retired_profile_codes.clear();
    assert!(!directory_is_valid(&changed_retired_profile));

    let mut reversioned = base.clone();
    reversioned.version = 2;
    assert!(!directory_is_valid(&reversioned));

    let mut reupdated = base;
    reupdated.updated_at += 1;
    assert!(!directory_is_valid(&reupdated));
}

#[test]
fn non_empty_parameters_are_invalid() {
    let state = directory(1);
    assert_eq!(validate(&state, &[0u8; 32]), ValidateResult::Invalid);
    assert_eq!(validate(&state, &[1]), ValidateResult::Invalid);
    assert!(update(None, &[0u8; 32], vec![delta_of(&state)]).is_err());

    // summarize_state / get_state_delta enforce the same rule.
    assert!(
        EnteiDirectoryContract::summarize_state(parameters(&[0u8; 32]), state_of(&state),).is_err()
    );
    assert!(EnteiDirectoryContract::get_state_delta(
        parameters(&[0u8; 32]),
        state_of(&state),
        StateSummary::from(Vec::new()),
    )
    .is_err());
}

#[test]
fn schema_version_must_be_two() {
    let mut state = unsigned(SEED_A, 1, vec![ROOT_ADMIN_ID.to_string(), id_of(SEED_A)]);
    state.schema_version = 1;
    let state = sign_with(SEED_A, state);
    assert!(!directory_is_valid(&state));
    assert_eq!(validate(&state, &[]), ValidateResult::Invalid);

    let mut state = unsigned(SEED_A, 1, vec![ROOT_ADMIN_ID.to_string(), id_of(SEED_A)]);
    state.schema_version = 3;
    let state = sign_with(SEED_A, state);
    assert!(!directory_is_valid(&state));
}

/* ------------------------------------------------------------------------ */
/* Caps                                                                     */
/* ------------------------------------------------------------------------ */

#[test]
fn admin_list_rules_are_enforced() {
    // Missing root admin: invalid.
    let no_root = sign_with(SEED_A, unsigned(SEED_A, 1, vec![id_of(SEED_A)]));
    assert!(!directory_is_valid(&no_root));

    // Empty admin list: invalid.
    let empty = sign_with(SEED_A, unsigned(SEED_A, 1, Vec::new()));
    assert!(!directory_is_valid(&empty));

    // Duplicates refused (even of root).
    let dup_root = sign_with(
        SEED_A,
        unsigned(
            SEED_A,
            1,
            vec![ROOT_ADMIN_ID.to_string(), ROOT_ADMIN_ID.to_string()],
        ),
    );
    assert!(!directory_is_valid(&dup_root));
    let dup_a = sign_with(
        SEED_A,
        unsigned(
            SEED_A,
            1,
            vec![ROOT_ADMIN_ID.to_string(), id_of(SEED_A), id_of(SEED_A)],
        ),
    );
    assert!(!directory_is_valid(&dup_a));

    // Exactly MAX_ADMINS (root + distinct valid ids) is fine; one more is
    // refused (even with all-distinct ids).
    let mut eight: Vec<String> = vec![ROOT_ADMIN_ID.to_string()];
    let mut n = 1u8;
    while eight.len() < MAX_ADMINS {
        let candidate = base58_encode(&[n; 32]);
        if candidate != ROOT_ADMIN_ID && !eight.contains(&candidate) {
            eight.push(candidate);
        }
        n = n.wrapping_add(1);
    }
    assert_eq!(eight.len(), MAX_ADMINS);
    assert!(directory_is_valid(&sign_with(
        SEED_A,
        unsigned(SEED_A, 1, eight.clone()),
    )));
    let mut nine = eight;
    nine.push(id_of(SEED_A));
    assert!(!directory_is_valid(&sign_with(
        SEED_A,
        unsigned(SEED_A, 1, nine),
    )));

    // Each admin must be a valid base58 32-byte id.
    for bad in [
        String::new(),
        "not base58!".to_string(),
        "abc".to_string(),
        "a".repeat(MAX_ID_BYTES),
        id_of(SEED_A) + "1",
    ] {
        let state = sign_with(
            SEED_A,
            unsigned(SEED_A, 1, vec![ROOT_ADMIN_ID.to_string(), bad]),
        );
        assert!(!directory_is_valid(&state));
    }
}

#[test]
fn field_caps_are_enforced() {
    let admins = vec![ROOT_ADMIN_ID.to_string(), id_of(SEED_A)];
    assert_eq!(base58_decode(ID_A).map(|b| b.len()), Some(32));
    assert_eq!(base58_decode(ID_B).map(|b| b.len()), Some(32));
    assert_eq!(base58_decode(ID_C).map(|b| b.len()), Some(32));

    // Each pointer code hash must be a valid base58 32-byte id.
    for bad in [
        String::new(),
        "not base58!".to_string(),
        "abc".to_string(),
        "a".repeat(MAX_ID_BYTES + 1),
    ] {
        let mut s = unsigned(SEED_A, 1, admins.clone());
        s.timeline_board_code = bad.clone();
        assert!(!directory_is_valid(&sign_with(SEED_A, s)));
        let mut s = unsigned(SEED_A, 1, admins.clone());
        s.timeline_chunk_code = bad.clone();
        assert!(!directory_is_valid(&sign_with(SEED_A, s)));
        let mut s = unsigned(SEED_A, 1, admins.clone());
        s.profile_code = bad.clone();
        assert!(!directory_is_valid(&sign_with(SEED_A, s)));
        let mut s = unsigned(SEED_A, 1, admins.clone());
        s.identity_backup_code = bad;
        assert!(!directory_is_valid(&sign_with(SEED_A, s)));
    }

    // Retired lists: MAX_RETIRED_IDS accepted, one more rejected, invalid
    // characters / non-32-byte ids / duplicates rejected — for all four lists.
    for which in 0..4 {
        let mut max = unsigned(SEED_A, 1, admins.clone());
        let mut over = unsigned(SEED_A, 1, admins.clone());
        let mut bad_char = unsigned(SEED_A, 1, admins.clone());
        let mut short_id = unsigned(SEED_A, 1, admins.clone());
        let list_max = distinct_ids(MAX_RETIRED_IDS, 0);
        let mut list_over = list_max.clone();
        list_over.push(base58_encode(&[0xfe; 32]));
        match which {
            0 => {
                max.retired_timeline_codes = list_max;
                over.retired_timeline_codes = list_over;
                bad_char.retired_timeline_codes = vec!["bad id".to_string()];
                short_id.retired_timeline_codes = vec!["abc".to_string()];
            }
            1 => {
                max.retired_board_codes = list_max;
                over.retired_board_codes = list_over;
                bad_char.retired_board_codes = vec!["bad id".to_string()];
                short_id.retired_board_codes = vec!["abc".to_string()];
            }
            2 => {
                max.retired_timeline_instances = list_max;
                over.retired_timeline_instances = list_over;
                bad_char.retired_timeline_instances = vec!["bad id".to_string()];
                short_id.retired_timeline_instances = vec!["abc".to_string()];
            }
            _ => {
                max.retired_profile_codes = list_max;
                over.retired_profile_codes = list_over;
                bad_char.retired_profile_codes = vec!["bad id".to_string()];
                short_id.retired_profile_codes = vec!["abc".to_string()];
            }
        }
        assert!(
            directory_is_valid(&sign_with(SEED_A, max)),
            "list {which} must accept MAX_RETIRED_IDS entries"
        );
        assert!(
            !directory_is_valid(&sign_with(SEED_A, over)),
            "list {which} must reject MAX_RETIRED_IDS + 1 entries"
        );
        assert!(
            !directory_is_valid(&sign_with(SEED_A, bad_char)),
            "list {which} must reject invalid characters"
        );
        assert!(
            !directory_is_valid(&sign_with(SEED_A, short_id)),
            "list {which} must reject non-32-byte ids"
        );
        // Duplicate entries are refused, same as `admins`.
        let mut dup = unsigned(SEED_A, 1, admins.clone());
        let dup_list = vec![ID_A.to_string(), ID_A.to_string()];
        match which {
            0 => dup.retired_timeline_codes = dup_list,
            1 => dup.retired_board_codes = dup_list,
            2 => dup.retired_timeline_instances = dup_list,
            _ => dup.retired_profile_codes = dup_list,
        }
        assert!(
            !directory_is_valid(&sign_with(SEED_A, dup)),
            "list {which} must reject duplicate entries"
        );
    }

    // A retired list may also be empty.
    let mut empty_retired = unsigned(SEED_A, 1, admins.clone());
    empty_retired.retired_timeline_codes = Vec::new();
    empty_retired.retired_board_codes = Vec::new();
    empty_retired.retired_timeline_instances = Vec::new();
    empty_retired.retired_profile_codes = Vec::new();
    assert!(directory_is_valid(&sign_with(SEED_A, empty_retired)));

    let mut version_zero = unsigned(SEED_A, 0, vec![ROOT_ADMIN_ID.to_string(), id_of(SEED_A)]);
    assert!(!directory_is_valid(&sign_with(
        SEED_A,
        version_zero.clone()
    )));
    version_zero.version = 1;
    assert!(directory_is_valid(&sign_with(SEED_A, version_zero)));

    const { assert!(MAX_PUBKEY_HEX_BYTES < MAX_SIG_HEX_BYTES) };
    assert_eq!(MAX_DECOMPRESSED_BYTES, 256 * 1024);
}

#[test]
fn retired_lists_are_all_signed_and_survive_an_update() {
    let current = directory(1);
    let mut next_unsigned = unsigned(SEED_A, 2, vec![ROOT_ADMIN_ID.to_string(), id_of(SEED_A)]);
    next_unsigned.timeline_board_code = ID_B.to_string();
    next_unsigned.timeline_chunk_code = ID_C.to_string();
    next_unsigned.retired_timeline_codes = vec![ID_B.to_string(), ID_C.to_string()];
    next_unsigned.retired_board_codes = vec![ID_A.to_string(), ID_B.to_string()];
    next_unsigned.retired_timeline_instances =
        vec![ID_A.to_string(), ID_B.to_string(), ID_C.to_string()];
    next_unsigned.retired_profile_codes = vec![ID_A.to_string()];
    let next = sign_with(SEED_A, next_unsigned);
    let out = update(Some(&current), &[], vec![delta_of(&next)])
        .expect("retired lists must be accepted");
    let parsed: DirectoryState = decode_state(&out);
    assert_eq!(parsed, next);
    assert_eq!(
        parsed.retired_timeline_instances,
        vec![ID_A.to_string(), ID_B.to_string(), ID_C.to_string()]
    );
}

#[test]
fn oversized_raw_state_and_payloads_are_rejected_before_parsing() {
    // Validate: raw state bytes over 16 KiB are refused before serde.
    let mut raw = serde_json::to_vec(&directory(1)).unwrap();
    raw.pop(); // remove '}'
    raw.extend_from_slice(b",\"pad\":\"");
    let pad = MAX_STATE_BYTES + 1 - raw.len() - 2;
    raw.extend(std::iter::repeat(b'x').take(pad));
    raw.extend_from_slice(b"\"}");
    assert!(raw.len() > MAX_STATE_BYTES);
    assert_eq!(
        EnteiDirectoryContract::validate_state(
            parameters(&[]),
            State::from(raw.clone()),
            RelatedContracts::new(),
        )
        .expect("validate_state must not error"),
        ValidateResult::Invalid
    );
    // Update: oversized raw payload refused before parse (not even valid JSON).
    let junk = vec![b'{'; MAX_STATE_BYTES + 1];
    assert!(
        update(
            None,
            &[],
            vec![UpdateData::Delta(StateDelta::from(junk.clone()))]
        )
        .is_err()
    );
    assert!(update(None, &[], vec![UpdateData::State(State::from(junk))]).is_err());

    // A max-fields valid state still fits under the byte cap.
    let mut big = unsigned(SEED_A, 1, vec![ROOT_ADMIN_ID.to_string(), id_of(SEED_A)]);
    big.retired_timeline_codes = distinct_ids(MAX_RETIRED_IDS, 0);
    big.retired_board_codes = distinct_ids(MAX_RETIRED_IDS, 100);
    big.retired_timeline_instances = distinct_ids(MAX_RETIRED_IDS, 200);
    big.retired_profile_codes = distinct_ids(MAX_RETIRED_IDS, 300);
    let big = sign_with(SEED_A, big);
    assert!(directory_is_valid(&big), "max-filled state must be valid");
    let json = serde_json::to_vec(&big).unwrap();
    assert!(json.len() <= MAX_STATE_BYTES);
    assert!(encode_state(&big).unwrap().len() <= MAX_STATE_BYTES);
}

/* ------------------------------------------------------------------------ */
/* Updates (root first publish + admins, last-write-wins)                   */
/* ------------------------------------------------------------------------ */

#[test]
fn the_first_publish_accepts_only_root_and_rejects_non_root() {
    // Any non-root signer — even listing itself and root — is refused on a
    // null state (the root is the single first writer).
    let state = directory(1); // signed by A, admins = [ROOT, A]
    assert!(directory_is_valid(&state));
    assert!(update(None, &[], vec![delta_of(&state)]).is_err());

    // Signer B not listing itself (admins = [ROOT, A]): refused.
    let not_self = sign_with(
        SEED_B,
        unsigned(SEED_B, 1, vec![ROOT_ADMIN_ID.to_string(), id_of(SEED_A)]),
    );
    assert!(directory_is_valid(&not_self));
    assert!(update(None, &[], vec![delta_of(&not_self)]).is_err());

    // Signer listing itself but without root: the candidate is invalid on its
    // own (root can never be dropped) and refused.
    let no_root = sign_with(SEED_B, unsigned(SEED_B, 1, vec![id_of(SEED_B)]));
    assert!(!directory_is_valid(&no_root));
    assert!(update(None, &[], vec![delta_of(&no_root)]).is_err());
}

#[test]
fn an_admin_can_update_and_the_version_must_strictly_increase() {
    let first = directory(1); // admins = [ROOT, A], signed by A
    let mut second_unsigned = unsigned(SEED_A, 2, vec![ROOT_ADMIN_ID.to_string(), id_of(SEED_A)]);
    second_unsigned.timeline_board_code = ID_B.to_string();
    let second = sign_with(SEED_A, second_unsigned);
    let out = update(Some(&first), &[], vec![delta_of(&second)])
        .expect("a listed admin update must be accepted");
    let parsed: DirectoryState = decode_state(&out);
    assert_eq!(parsed, second);

    // Equal version (same or different body) is refused.
    let current = directory(2);
    let mut fork_unsigned = unsigned(SEED_A, 2, vec![ROOT_ADMIN_ID.to_string(), id_of(SEED_A)]);
    fork_unsigned.timeline_board_code = ID_B.to_string();
    let fork = sign_with(SEED_A, fork_unsigned);
    assert!(update(Some(&current), &[], vec![delta_of(&fork)]).is_err());
    assert!(update(Some(&current), &[], vec![delta_of(&current)]).is_err());

    // Replayed older version is refused.
    assert!(update(Some(&current), &[], vec![delta_of(&first)]).is_err());
}

#[test]
fn a_non_admin_is_rejected() {
    let current = directory(1); // admins = [ROOT, A]

    // B tries to take over (listing itself + root), version 2.
    let takeover = sign_with(
        SEED_B,
        unsigned(SEED_B, 2, vec![ROOT_ADMIN_ID.to_string(), id_of(SEED_B)]),
    );
    assert!(update(Some(&current), &[], vec![delta_of(&takeover)]).is_err());

    // B keeps A in admins: still not an admin.
    let polite = sign_with(
        SEED_B,
        unsigned(
            SEED_B,
            2,
            vec![ROOT_ADMIN_ID.to_string(), id_of(SEED_A), id_of(SEED_B)],
        ),
    );
    assert!(update(Some(&current), &[], vec![delta_of(&polite)]).is_err());
}

#[test]
fn admins_can_be_added_and_removed_but_root_can_never_be_removed() {
    let current = directory(1); // admins = [ROOT, A], signed by A

    // A adds C: accepted.
    let add_c = sign_with(
        SEED_A,
        unsigned(
            SEED_A,
            2,
            vec![ROOT_ADMIN_ID.to_string(), id_of(SEED_A), id_of(SEED_C)],
        ),
    );
    let out =
        update(Some(&current), &[], vec![delta_of(&add_c)]).expect("admin may add another admin");
    let stored2: DirectoryState = decode_state(&out);
    assert_eq!(stored2.admins.len(), 3);

    // C (new admin) can now update and remove itself + A (keeping root).
    let c_updates = sign_with(SEED_C, unsigned(SEED_C, 3, vec![ROOT_ADMIN_ID.to_string()]));
    let out = update(Some(&stored2), &[], vec![delta_of(&c_updates)])
        .expect("a listed admin may rotate other admins");
    let stored3: DirectoryState = decode_state(&out);
    assert_eq!(stored3.admins, vec![ROOT_ADMIN_ID.to_string()]);

    // A is no longer admin: refused.
    let by_a = sign_with(
        SEED_A,
        unsigned(SEED_A, 4, vec![ROOT_ADMIN_ID.to_string(), id_of(SEED_A)]),
    );
    assert!(update(Some(&stored3), &[], vec![delta_of(&by_a)]).is_err());

    // Nobody can drop root: the candidate fails the fields check (and would
    // also fail administration, since it is invalid on its own).
    let drop_root = sign_with(SEED_C, unsigned(SEED_C, 4, vec![id_of(SEED_C)]));
    assert!(!directory_is_valid(&drop_root));
    assert!(update(Some(&stored3), &[], vec![delta_of(&drop_root)]).is_err());
    let drop_root_by_a = sign_with(SEED_A, unsigned(SEED_A, 4, vec![id_of(SEED_A)]));
    assert!(!directory_is_valid(&drop_root_by_a));
    assert!(update(Some(&current), &[], vec![delta_of(&drop_root_by_a)]).is_err());
}

#[test]
fn a_tampered_delta_is_rejected() {
    let current = directory(1);

    let mut tampered = directory(2);
    tampered.timeline_board_code = ID_B.to_string();
    assert!(update(Some(&current), &[], vec![delta_of(&tampered)]).is_err());

    let mut tampered_retired = directory(2);
    tampered_retired.retired_timeline_instances.push(ID_B.to_string());
    assert!(update(Some(&current), &[], vec![delta_of(&tampered_retired)]).is_err());

    let mut bad_admin = unsigned(SEED_A, 2, vec![ROOT_ADMIN_ID.to_string(), id_of(SEED_A)]);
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
    let parsed: DirectoryState = decode_state(&out);
    assert_eq!(parsed, next);
}

#[test]
fn an_empty_update_is_a_no_op_that_keeps_the_stored_bytes() {
    let current = directory(2);
    let out = update(Some(&current), &[], Vec::new()).expect("an empty update must not fail");
    let parsed: DirectoryState = decode_state(&out);
    assert_eq!(parsed, current);

    let empty_delta = update(
        Some(&current),
        &[],
        vec![UpdateData::Delta(StateDelta::from(Vec::new()))],
    )
    .expect("an empty delta must not fail");
    let parsed: DirectoryState = decode_state(&empty_delta);
    assert_eq!(parsed, current);

    let untouched = update(None, &[], Vec::new()).expect("must not fail");
    assert!(untouched.is_empty());
}

#[test]
fn a_legacy_raw_json_state_parses_and_a_noop_update_canonicalises_to_eb1() {
    let current = directory(2);
    let legacy_json = serde_json::to_vec(&current).expect("encode");
    assert!(!legacy_json.starts_with(COMPRESSED_MAGIC));
    assert_eq!(decode_state(&legacy_json), current);

    let out = EnteiDirectoryContract::update_state(
        parameters(&[]),
        State::from(legacy_json),
        Vec::new(),
    )
    .expect("no-op update must succeed");
    let stored = out.new_state.expect("state present").as_ref().to_vec();
    assert!(stored.starts_with(COMPRESSED_MAGIC));
    assert_eq!(decode_state(&stored), current);
    assert_eq!(stored, encode_state(&current).expect("encode"));

    let again = EnteiDirectoryContract::update_state(
        parameters(&[]),
        State::from(stored.clone()),
        Vec::new(),
    )
    .expect("no-op update must succeed");
    assert_eq!(
        again.new_state.expect("state present").as_ref(),
        stored.as_slice()
    );
    assert_eq!(MAX_DECOMPRESSED_BYTES, 256 * 1024);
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
/* Compression caps                                                         */
/* ------------------------------------------------------------------------ */

#[test]
fn brotli_decompression_is_bounded_to_256_kib() {
    use entei_freenet_directory_contract::brotli_decompress_bounded;

    // 300 KiB of zeros compresses tiny but expands past MAX_DECOMPRESSED_BYTES.
    let big = vec![0u8; MAX_DECOMPRESSED_BYTES + 64 * 1024];
    let params = brotli::enc::BrotliEncoderParams {
        quality: 5,
        ..Default::default()
    };
    let mut compressed = Vec::new();
    let mut reader: &[u8] = &big;
    brotli::BrotliCompress(&mut reader, &mut compressed, &params).unwrap();
    assert!(compressed.len() < MAX_STATE_BYTES);
    assert!(brotli_decompress_bounded(&compressed, MAX_DECOMPRESSED_BYTES).is_err());
    // Under the cap it succeeds.
    assert_eq!(
        brotli_decompress_bounded(&compressed, big.len()).unwrap().len(),
        big.len()
    );

    // Stored EB1 state over 16 KiB is refused by parse_directory.
    let mut oversized = COMPRESSED_MAGIC.to_vec();
    oversized.extend(std::iter::repeat(b'x').take(MAX_STATE_BYTES));
    assert!(parse_directory(&oversized).is_err());

    // Legacy raw JSON over 16 KiB is refused by parse_directory.
    let raw = vec![b' '; MAX_STATE_BYTES + 1];
    assert!(parse_directory(&raw).is_err());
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
    let parsed: DirectoryState = decode_state(newer.as_ref());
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
            &state.timeline_board_code,
            &state.timeline_chunk_code,
            &state.profile_code,
            &state.identity_backup_code,
            &state.retired_timeline_codes,
            &state.retired_board_codes,
            &state.retired_timeline_instances,
            &state.retired_profile_codes,
            state.version,
            state.updated_at,
        )
    );
    let swapped = directory_signing_payload(
        &state.admins,
        &state.timeline_chunk_code,
        &state.timeline_board_code,
        &state.profile_code,
        &state.identity_backup_code,
        &state.retired_timeline_codes,
        &state.retired_board_codes,
        &state.retired_timeline_instances,
        &state.retired_profile_codes,
        state.version,
        state.updated_at,
    );
    assert_ne!(directory_state_payload(&state), swapped);
    let mut admins = state.admins.clone();
    admins.push(id_of(SEED_B));
    let other_admins = directory_signing_payload(
        &admins,
        &state.timeline_board_code,
        &state.timeline_chunk_code,
        &state.profile_code,
        &state.identity_backup_code,
        &state.retired_timeline_codes,
        &state.retired_board_codes,
        &state.retired_timeline_instances,
        &state.retired_profile_codes,
        state.version,
        state.updated_at,
    );
    assert_ne!(directory_state_payload(&state), other_admins);
    // Each retired list is included in the payload independently: swapping
    // two lists' contents changes the payload.
    let swapped_retired = directory_signing_payload(
        &state.admins,
        &state.timeline_board_code,
        &state.timeline_chunk_code,
        &state.profile_code,
        &state.identity_backup_code,
        &state.retired_board_codes,
        &state.retired_timeline_codes,
        &state.retired_timeline_instances,
        &state.retired_profile_codes,
        state.version,
        state.updated_at,
    );
    assert_ne!(directory_state_payload(&state), swapped_retired);
    assert_eq!(DIRECTORY_DOMAIN, b"entei directory v2");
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
    let bytes = include_bytes!("../wasm/entei_directory_contract.wasm");
    assert_eq!(
        &bytes[..4],
        b"\0asm",
        "must be a raw WASM module, not fdev output"
    );
    let code_hash = CodeHash::from_code(bytes);
    let code_hash_b58 = base58_encode(&code_hash[..]);
    let instance = directory_instance_id(&code_hash[..], &[]);
    assert_eq!(code_hash_b58, "F1zMCSKaDi1QYcRrEwJTAp9svivNBYYhz1A38yMgN9zw");
    assert_eq!(instance, "AZrTqkUeo3Kk1JqWB4fPDRtCpSYCKNA521a6B4m85UEJ");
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
