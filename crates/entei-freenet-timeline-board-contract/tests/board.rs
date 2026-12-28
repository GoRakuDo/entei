//! Unit tests for the daily timeline board contract: parameters validation,
//! label format (base + same-millisecond branch) and date match, the
//! commutative/idempotent set-union CRDT merge, canonical byte convergence,
//! deletion refusal, summary/delta convergence, schema_version compatibility,
//! the 10 MiB / 128 MiB caps, and the pinned WASM instance id.

use entei_freenet_timeline_board_contract::{
    base58_encode, board_instance_id, board_is_valid, brotli_decompress_bounded,
    canonical_chunks, date_is_valid, deletes_existing_labels, encode_state, label_is_valid,
    merge_chunks, parameters_are_valid, parse_board, summary_of_board, BoardState,
    EnteiTimelineBoardContract, COMPRESSED_MAGIC, LABEL_LEN, MAX_BRANCH_DIGITS,
    MAX_DECOMPRESSED_BYTES, MAX_LABEL_LEN, MAX_STATE_BYTES, PARAMETERS_LEN, SCHEMA_VERSION,
    SUMMARY_LEN,
};
use freenet_stdlib::prelude::{
    CodeHash, ContractInterface, Parameters, RelatedContracts, State, StateDelta, StateSummary,
    UpdateData, ValidateResult,
};

const DAY: &str = "2026-12-26";

fn parameters(bytes: &str) -> Parameters<'static> {
    Parameters::from(bytes.as_bytes().to_vec())
}

fn state_of(board: &BoardState) -> State<'static> {
    State::from(serde_json::to_vec(board).expect("board must encode"))
}

fn board(labels: &[&str]) -> BoardState {
    BoardState::new(labels.iter().map(|s| s.to_string()).collect())
}

fn delta_of(board: &BoardState) -> UpdateData<'static> {
    UpdateData::Delta(StateDelta::from(
        serde_json::to_vec(board).expect("board must encode"),
    ))
}

fn state_update_of(board: &BoardState) -> UpdateData<'static> {
    UpdateData::State(State::from(
        serde_json::to_vec(board).expect("board must encode"),
    ))
}

fn validate(day: &str, state: State<'static>) -> ValidateResult {
    EnteiTimelineBoardContract::validate_state(
        parameters(day),
        state,
        RelatedContracts::new(),
    )
    .expect("validate_state must not error")
}

fn update_bytes(
    day: &str,
    state: State<'static>,
    data: Vec<UpdateData<'static>>,
) -> Result<Vec<u8>, freenet_stdlib::prelude::ContractError> {
    let modified = EnteiTimelineBoardContract::update_state(parameters(day), state, data)?;
    Ok(match modified.new_state {
        Some(s) => s.as_ref().to_vec(),
        None => panic!("an update must produce a state, not a related-contract request"),
    })
}

fn summary_of(day: &str, state: State<'static>) -> Vec<u8> {
    EnteiTimelineBoardContract::summarize_state(parameters(day), state)
        .expect("summary must compute")
        .as_ref()
        .to_vec()
}

fn delta_from(day: &str, state: State<'static>, summary: Vec<u8>) -> Vec<u8> {
    EnteiTimelineBoardContract::get_state_delta(
        parameters(day),
        state,
        StateSummary::from(summary),
    )
    .expect("delta must compute")
    .as_ref()
    .to_vec()
}

// ---------------------------------------------------------------- parameters

#[test]
fn parameters_must_be_a_real_utc_date() {
    assert!(parameters_are_valid(b"2026-12-26"));
    assert!(date_is_valid(b"2026-12-26"));
    assert!(!date_is_valid(b"2026-12-26 ".as_ref()));
    assert!(parameters_are_valid(b"2024-02-29"), "leap day is real");
    assert!(parameters_are_valid(b"2000-02-29"), "400-divisible year is leap");
    assert_eq!(PARAMETERS_LEN, 10);

    for bad in [
        "",
        "2026-12-2",
        "2026-12-266",
        "2026-12-26 ",
        "2026-13-01",
        "2026-00-01",
        "2026-12-00",
        "2026-12-32",
        "2026-02-29", // not a leap year
        "1900-02-29", // 100-divisible, not leap
        "2026-04-31",
        "2026/12/26",
        "20261226",
        "0000-01-01",
        "2026-12-2a",
        "2026-1-26 ",
    ] {
        assert!(!parameters_are_valid(bad.as_bytes()), "must reject {bad:?}");
    }
    assert!(!parameters_are_valid("２０２６-12-26".as_bytes()));

    // Invalid parameters are rejected outright by both entry points.
    assert!(matches!(validate("2026-13-01", State::from(vec![])), ValidateResult::Invalid));
    assert!(EnteiTimelineBoardContract::update_state(
        parameters("2026-02-30"),
        State::from(vec![]),
        vec![delta_of(&board(&["2026-02-28 00:00:00.000"]))],
    )
    .is_err());
}

// --------------------------------------------------------------- label format

#[test]
fn labels_require_exact_format_and_matching_date() {
    assert_eq!(LABEL_LEN, 23);
    assert_eq!(MAX_LABEL_LEN, 28);
    assert_eq!(MAX_BRANCH_DIGITS, 4);
    assert!(label_is_valid("2026-12-26 00:00:00.000", DAY.as_bytes()));
    assert!(label_is_valid("2026-12-26 13:45:01.123", DAY.as_bytes()));
    assert!(label_is_valid("2026-12-26 23:59:59.999", DAY.as_bytes()));

    for bad in [
        "2026-12-26 24:00:00.000",
        "2026-12-26 23:60:00.000",
        "2026-12-26 23:59:60.000",
        "2026-12-26 1:45:01.123",
        "2026-12-26 13:45:01.1",
        "2026-12-26 13:45:01.1234",
        "2026-12-26T13:45:01.123",
        "2026-12-26 13:45:01123",
        "2026-12-26 13-45-01.123",
        "2026-12-26 13:45:01,123",
        "2026-12-26 13:45:0a.123",
        "2026-12-27 00:00:00.000", // wrong date
        "2026-12-25 23:59:59.999", // wrong date
        " 2026-12-26 00:00:00.000",
        "2026-12-26 00:00:00.000 ",
        "",
    ] {
        assert!(
            !label_is_valid(bad, DAY.as_bytes()),
            "must reject {bad:?}"
        );
    }

    // Whitespace-only difference is still a different date prefix.
    assert!(!label_is_valid("2026-12-26 00:00:00.000", b"2026-12-2 "));
}

#[test]
fn branch_labels_accept_1_to_9999_and_reject_malformed_suffixes() {
    // Accepted branch suffixes on the same millisecond.
    assert!(label_is_valid("2026-12-26 23:59:59.999-1", DAY.as_bytes()));
    assert!(label_is_valid("2026-12-26 23:59:59.999-42", DAY.as_bytes()));
    assert!(label_is_valid("2026-12-26 23:59:59.999-9999", DAY.as_bytes()));
    assert!(label_is_valid("2026-12-26 00:00:00.000-1", DAY.as_bytes()));
    // The base label itself stays valid and distinct from its branches.
    assert!(label_is_valid("2026-12-26 23:59:59.999", DAY.as_bytes()));

    for bad in [
        "2026-12-26 23:59:59.999-0",      // zero branch
        "2026-12-26 23:59:59.999-00",     // leading zero
        "2026-12-26 23:59:59.999-01",     // leading zero
        "2026-12-26 23:59:59.999-010",    // leading zero
        "2026-12-26 23:59:59.999-10000",  // > 9999
        "2026-12-26 23:59:59.999-",       // empty suffix
        "2026-12-26 23:59:59.999-1a",     // non-digit
        "2026-12-26 23:59:59.999-+1",     // sign
        "2026-12-26 23:59:59.999--1",     // double dash
        "2026-12-26 23:59:59.999- 1",     // space
        "2026-12-26 23:59:59.999-1-2",    // extra dash
        "2026-12-26 23:59:59.999-99999",  // too long
        "2026-12-27 00:00:00.000-1",      // wrong date
        "2026-12-26 24:00:00.000-1",      // bad time
        "2026-12-26 23:59:59.99-1",       // bad base length
    ] {
        assert!(
            !label_is_valid(bad, DAY.as_bytes()),
            "must reject {bad:?}"
        );
    }
}

// ------------------------------------------------------- state validity rules

#[test]
fn empty_and_null_states_are_unpublished_valid() {
    assert!(matches!(validate(DAY, State::from(vec![])), ValidateResult::Valid));
    assert!(matches!(validate(DAY, State::from(b"null".to_vec())), ValidateResult::Valid));
    assert_eq!(parse_board(&[]).unwrap(), None);
    assert_eq!(parse_board(b"null").unwrap(), None);
}

#[test]
fn board_accepts_unique_labels_of_the_day_in_any_order() {
    let b = board(&[
        "2026-12-26 00:00:00.000",
        "2026-12-26 13:45:01.123",
        "2026-12-26 23:59:59.999",
    ]);
    assert!(board_is_valid(&b, DAY.as_bytes()));
    assert!(matches!(validate(DAY, state_of(&b)), ValidateResult::Valid));
    // Chunks of a *different* day are rejected.
    assert!(!board_is_valid(&b, b"2026-12-27"));

    // Ordering is free on read: backwards labels are still structurally valid.
    let backwards = board(&["2026-12-26 00:00:01.000", "2026-12-26 00:00:00.999"]);
    assert!(board_is_valid(&backwards, DAY.as_bytes()));
    assert!(matches!(validate(DAY, state_of(&backwards)), ValidateResult::Valid));

    // Branch labels are valid board members too.
    let branched = board(&[
        "2026-12-26 23:59:59.999",
        "2026-12-26 23:59:59.999-1",
        "2026-12-26 23:59:59.999-9999",
    ]);
    assert!(board_is_valid(&branched, DAY.as_bytes()));
    assert!(matches!(validate(DAY, state_of(&branched)), ValidateResult::Valid));
}

#[test]
fn board_rejects_duplicates_bad_labels_and_unknown_schema_version() {
    let duplicate = board(&["2026-12-26 00:00:00.000", "2026-12-26 00:00:00.000"]);
    assert!(!board_is_valid(&duplicate, DAY.as_bytes()));
    assert!(matches!(validate(DAY, state_of(&duplicate)), ValidateResult::Invalid));

    let bad_label = board(&["2026-12-26 00:00:00.000", "2026-12-27 00:00:00.000"]);
    assert!(!board_is_valid(&bad_label, DAY.as_bytes()));

    let bad_branch = board(&["2026-12-26 00:00:00.000-01"]);
    assert!(!board_is_valid(&bad_branch, DAY.as_bytes()));

    // Unknown schema_version is rejected fail-closed everywhere.
    let mut wrong = board(&["2026-12-26 00:00:00.000"]);
    assert_eq!(wrong.schema_version, SCHEMA_VERSION);
    wrong.schema_version = 2;
    assert!(!board_is_valid(&wrong, DAY.as_bytes()));
    assert!(matches!(validate(DAY, state_of(&wrong)), ValidateResult::Invalid));
    assert!(encode_state(&wrong).is_err());
    let raw = r#"{"schema_version":2,"chunks":["2026-12-26 00:00:00.000"]}"#.to_string();
    assert!(parse_board(raw.as_bytes()).is_err());
    assert!(update_bytes(DAY, State::from(raw.into_bytes()), vec![delta_of(&board(&[
        "2026-12-26 00:00:00.000"
    ]))])
    .is_err());
}

// ------------------------------------------------- CRDT set-union merge rules

#[test]
fn canonical_order_sorts_branch_numerically_not_bytewise() {
    // The classic trap: byte order would sort `-10` before `-2`. Canonical
    // order is (time prefix, numeric branch) so `-2` comes before `-10` and
    // `.last()` is always the latest chronological/branch label.
    let base = "2026-12-26 00:00:00.123";
    let b2 = "2026-12-26 00:00:00.123-2";
    let b10 = "2026-12-26 00:00:00.123-10";
    // Byte order would put `-10` before `-2`; that is the trap we avoid.
    assert!(b10.as_bytes() < b2.as_bytes());
    let _ = base;

    let canonical = canonical_chunks(&[
        b10.to_string(),
        base.to_string(),
        b2.to_string(),
    ]);
    assert_eq!(
        canonical,
        vec![base.to_string(), b2.to_string(), b10.to_string()],
        "...123 < ...123-2 < ...123-10 by numeric branch"
    );
    // Union produces the same canonical order.
    assert_eq!(
        merge_chunks(
            &[b10.to_string(), base.to_string()],
            &[b2.to_string()]
        ),
        vec![base.to_string(), b2.to_string(), b10.to_string()]
    );

    // Through the contract update path as well: stored state is canonical.
    let out = update_bytes(
        DAY,
        State::from(vec![]),
        vec![delta_of(&board(&[b10, b2, base]))],
    )
    .unwrap();
    assert_eq!(
        parse_board(&out).unwrap().unwrap().chunks,
        vec![base.to_string(), b2.to_string(), b10.to_string()]
    );
}

#[test]
fn state_payload_acceptance_is_order_dependent_while_delta_is_commutative() {
    let x = "2026-12-26 00:00:00.000";
    let a = "2026-12-26 00:00:00.001";

    // [State([x]), State([x, a])]: each whole state is a superset of the
    // previous → accepted, ends at [x, a].
    let forward = update_bytes(
        DAY,
        State::from(vec![]),
        vec![
            state_update_of(&board(&[x])),
            state_update_of(&board(&[x, a])),
        ],
    )
    .expect("superset whole states must be accepted in order");
    assert_eq!(
        parse_board(&forward).unwrap().unwrap().chunks,
        vec![x.to_string(), a.to_string()]
    );

    // Reverse order: the second State([x]) omits `a` → deletion attempt → refused.
    assert!(update_bytes(
        DAY,
        State::from(vec![]),
        vec![
            state_update_of(&board(&[x, a])),
            state_update_of(&board(&[x])),
        ],
    )
    .is_err());

    // The same two payloads as Delta ARE commutative and converge identically.
    let d1 = update_bytes(
        DAY,
        State::from(vec![]),
        vec![
            delta_of(&board(&[x])),
            delta_of(&board(&[x, a])),
        ],
    )
    .unwrap();
    let d2 = update_bytes(
        DAY,
        State::from(vec![]),
        vec![
            delta_of(&board(&[x, a])),
            delta_of(&board(&[x])),
        ],
    )
    .unwrap();
    assert_eq!(d1, d2);
    assert_eq!(d1, forward);
}

#[test]
fn set_union_helpers_are_commutative_and_deduplicating() {
    let a = vec!["2026-12-26 00:00:00.001".to_string()];
    let b = vec!["2026-12-26 00:00:00.000".to_string()];
    assert_eq!(merge_chunks(&a, &b), merge_chunks(&b, &a));
    assert_eq!(
        merge_chunks(&a, &b),
        vec![
            "2026-12-26 00:00:00.000".to_string(),
            "2026-12-26 00:00:00.001".to_string()
        ],
        "union is canonically sorted ascending"
    );
    assert_eq!(canonical_chunks(&a), a);
    assert_eq!(
        canonical_chunks(&[
            "2026-12-26 00:00:00.001".to_string(),
            "2026-12-26 00:00:00.001".to_string(),
            "2026-12-26 00:00:00.000".to_string(),
        ]),
        vec![
            "2026-12-26 00:00:00.000".to_string(),
            "2026-12-26 00:00:00.001".to_string()
        ]
    );
    assert!(deletes_existing_labels(
        &["a".to_string(), "b".to_string()],
        &["a".to_string()]
    ));
    assert!(!deletes_existing_labels(
        &["a".to_string()],
        &["a".to_string(), "b".to_string()]
    ));
}

#[test]
fn update_accepts_adding_a_new_label_and_stores_canonical_sorted_order() {
    let first = board(&["2026-12-26 00:00:00.000"]);
    let out = update_bytes(DAY, state_of(&first), vec![delta_of(&board(&[
        "2026-12-26 13:45:01.123",
    ]))])
    .expect("set-union of a new label must be accepted");
    let parsed = parse_board(&out).unwrap().unwrap();
    assert_eq!(
        parsed.chunks,
        vec![
            "2026-12-26 00:00:00.000".to_string(),
            "2026-12-26 13:45:01.123".to_string()
        ]
    );

    // First publish from an empty/unpublished state.
    let out = update_bytes(DAY, State::from(vec![]), vec![delta_of(&first)])
        .expect("first publish must be accepted");
    assert_eq!(parse_board(&out).unwrap().unwrap(), first);

    // An out-of-order delta is merged and stored sorted.
    let out = update_bytes(DAY, State::from(vec![]), vec![delta_of(&board(&[
        "2026-12-26 23:59:59.999",
        "2026-12-26 13:45:01.123",
        "2026-12-26 00:00:00.000",
    ]))])
    .expect("unordered candidate must be accepted");
    assert_eq!(
        parse_board(&out).unwrap().unwrap().chunks,
        vec![
            "2026-12-26 00:00:00.000".to_string(),
            "2026-12-26 13:45:01.123".to_string(),
            "2026-12-26 23:59:59.999".to_string()
        ]
    );
}

#[test]
fn concurrent_appends_merge_commutatively_associatively_and_idempotently() {
    let x = "2026-12-26 00:00:00.000";
    let a = "2026-12-26 00:00:00.001";
    let b = "2026-12-26 00:00:00.002";
    let c = "2026-12-26 23:59:59.999-9999";
    let base = board(&[x]);
    let left = delta_of(&board(&[x, a]));
    let right = delta_of(&board(&[x, b]));

    // Two devices append [x, a] and [x, b] concurrently to base [x]:
    // both orderings converge to the identical canonical bytes [x, a, b].
    let from_base_left_first = update_bytes(DAY, state_of(&base), vec![left.clone(), right.clone()])
        .expect("merge left then right");
    let from_base_right_first = update_bytes(DAY, state_of(&base), vec![right.clone(), left.clone()])
        .expect("merge right then left");
    assert_eq!(from_base_left_first, from_base_right_first);
    let expected = board(&[x, a, b]);
    assert_eq!(parse_board(&from_base_left_first).unwrap().unwrap(), expected);
    assert_eq!(from_base_left_first, encode_state(&expected).unwrap());

    // Commutativity when each replica merges the other's full set.
    let node_a = board(&[x, a]);
    let node_b = board(&[x, b]);
    let merged_ab = update_bytes(DAY, state_of(&node_a), vec![delta_of(&node_b)]).unwrap();
    let merged_ba = update_bytes(DAY, state_of(&node_b), vec![delta_of(&node_a)]).unwrap();
    assert_eq!(merged_ab, merged_ba);
    assert_eq!(merged_ab, encode_state(&expected).unwrap());

    // Idempotence: applying the same delta twice changes nothing.
    let once = update_bytes(DAY, state_of(&node_a), vec![delta_of(&node_b)]).unwrap();
    let twice = update_bytes(
        DAY,
        State::from(once.clone()),
        vec![delta_of(&node_b), delta_of(&node_b)],
    )
    .unwrap();
    assert_eq!(once, twice);

    // Associativity: merging three deltas in any grouping/order is identical.
    let third = delta_of(&board(&[x, c]));
    let (d1, d2) = (delta_of(&board(&[x, a])), delta_of(&board(&[x, b])));
    let group1 = update_bytes(DAY, state_of(&base), vec![d1.clone(), d2.clone(), third.clone()])
        .unwrap();
    let mid = update_bytes(DAY, State::from(vec![]), vec![d1.clone(), d2.clone()]).unwrap();
    let group2 = update_bytes(DAY, State::from(mid), vec![third.clone()]).unwrap();
    let group3 = update_bytes(
        DAY,
        State::from(vec![]),
        vec![third, d2, d1],
    )
    .unwrap();
    assert_eq!(group1, group2);
    assert_eq!(group1, group3);
    assert_eq!(group1, encode_state(&board(&[x, a, b, c])).unwrap());

    // A branch label on the same millisecond merges and stays distinct.
    let with_branch = update_bytes(
        DAY,
        State::from(group1.clone()),
        vec![delta_of(&board(&["2026-12-26 23:59:59.999-1"]))],
    )
    .unwrap();
    assert_eq!(
        parse_board(&with_branch).unwrap().unwrap().chunks,
        vec![
            x.to_string(),
            a.to_string(),
            b.to_string(),
            "2026-12-26 23:59:59.999-1".to_string(),
            c.to_string(),
        ]
    );
}

#[test]
fn deletion_is_refused_for_whole_state_but_delta_is_additive() {
    let current = board(&["2026-12-26 00:00:00.000", "2026-12-26 13:45:01.123"]);

    // Whole-state candidate missing an existing label → deletion attempt → refused.
    assert!(update_bytes(DAY, state_of(&current), vec![state_update_of(&board(&[
        "2026-12-26 00:00:00.000"
    ]))])
    .is_err());
    assert!(update_bytes(DAY, state_of(&current), vec![state_update_of(&board(&[
        "2026-12-26 00:00:00.000",
        "2026-12-26 13:45:01.124"
    ]))])
    .is_err());

    // Whole-state candidate that keeps everything is accepted (and can add).
    let out = update_bytes(DAY, state_of(&current), vec![state_update_of(&board(&[
        "2026-12-26 13:45:01.123",
        "2026-12-26 00:00:00.000",
        "2026-12-26 14:00:00.000",
    ]))])
    .expect("superset whole state must be accepted");
    assert_eq!(
        parse_board(&out).unwrap().unwrap().chunks,
        vec![
            "2026-12-26 00:00:00.000".to_string(),
            "2026-12-26 13:45:01.123".to_string(),
            "2026-12-26 14:00:00.000".to_string()
        ]
    );

    // A Delta carrying a subset is additive (not a deletion): existing labels stay.
    let out = update_bytes(
        DAY,
        state_of(&current),
        vec![delta_of(&board(&["2026-12-26 00:00:00.000"]))],
    )
    .expect("additive subset delta must be accepted as a no-op merge");
    assert_eq!(parse_board(&out).unwrap().unwrap(), current);

    // Label of another day is rejected in both payload kinds.
    assert!(update_bytes(DAY, state_of(&current), vec![delta_of(&board(&[
        "2026-12-26 00:00:00.000",
        "2026-12-27 00:00:00.000"
    ]))])
    .is_err());

    // Duplicate labels inside a candidate are rejected by board_is_valid.
    assert!(update_bytes(DAY, state_of(&current), vec![delta_of(&board(&[
        "2026-12-26 00:00:00.000",
        "2026-12-26 00:00:00.000"
    ]))])
    .is_err());
}

#[test]
fn a_future_label_cannot_freeze_the_day() {
    // A future label appended first must NOT block later legitimate chunks.
    let future_first = board(&["2026-12-26 23:59:59.999"]);
    let out = update_bytes(
        DAY,
        state_of(&future_first),
        vec![delta_of(&board(&[
            "2026-12-26 13:45:01.123",
            "2026-12-26 00:00:00.000",
        ]))],
    )
    .expect("adding an older label after a future one must be accepted");
    assert_eq!(
        parse_board(&out).unwrap().unwrap().chunks,
        vec![
            "2026-12-26 00:00:00.000".to_string(),
            "2026-12-26 13:45:01.123".to_string(),
            "2026-12-26 23:59:59.999".to_string()
        ]
    );
}

#[test]
fn identical_replay_is_a_noop_and_canonicalizes_legacy_bytes_to_eb1() {
    let current = board(&["2026-12-26 00:00:00.000"]);
    let legacy = state_of(&current); // uncompressed JSON (old format)
    let canonical = encode_state(&current).unwrap();
    let out = update_bytes(DAY, legacy.clone(), vec![delta_of(&current)])
        .expect("replay must be accepted as a no-op");
    assert!(out.starts_with(b"EB1"));
    assert_eq!(out, canonical, "legacy state bytes must converge to EB1");

    // Once canonical, a replay over the EB1 state returns the exact stored bytes.
    let out2 = update_bytes(DAY, State::from(out.clone()), vec![delta_of(&current)])
        .expect("replay over EB1 must be a no-op");
    assert_eq!(out2, out);
}

#[test]
fn empty_update_payload_is_a_noop_and_canonicalizes_legacy_bytes_to_eb1() {
    let current = board(&["2026-12-26 00:00:00.000"]);
    let legacy = state_of(&current);
    let out = update_bytes(DAY, legacy, vec![UpdateData::Delta(StateDelta::from(vec![]))])
        .expect("empty delta must be a no-op");
    assert!(out.starts_with(b"EB1"));
    assert_eq!(out, encode_state(&current).unwrap());

    // Unpublished state stays empty bytes on a no-op.
    let out = update_bytes(DAY, State::from(vec![]), vec![])
        .expect("empty update on unpublished state must be a no-op");
    assert!(out.is_empty());
}

// ------------------------------------------------- brotli state compression

fn compressed_state_of(board: &BoardState) -> State<'static> {
    State::from(encode_state(board).expect("board must encode"))
}

#[test]
fn updates_store_eb1_prefixed_brotli_json_and_round_trip() {
    let target = board(&[
        "2026-12-26 00:00:00.000",
        "2026-12-26 13:45:01.123",
    ]);
    let out = update_bytes(DAY, State::from(vec![]), vec![delta_of(&target)])
        .expect("first publish must be accepted");
    assert_eq!(COMPRESSED_MAGIC, b"EB1");
    assert!(out.starts_with(b"EB1"), "stored state must use the EB1 magic");
    assert!(out.len() < serde_json::to_vec(&target).unwrap().len());
    // Not plain JSON on the wire anymore.
    assert!(serde_json::from_slice::<BoardState>(&out).is_err());
    // Decompressed JSON is the board, with schema_version persisted.
    let json = brotli_decompress_bounded(&out[3..], MAX_DECOMPRESSED_BYTES)
        .expect("payload must decompress");
    let raw = std::str::from_utf8(&json).unwrap();
    assert!(
        raw.starts_with(r#"{"schema_version":1,"chunks":["#),
        "stored JSON must carry schema_version first: {raw}"
    );
    assert_eq!(serde_json::from_slice::<BoardState>(&json).unwrap(), target);
    assert_eq!(parse_board(&out).unwrap().unwrap(), target);
    assert!(matches!(
        validate(DAY, State::from(out.clone())),
        ValidateResult::Valid
    ));

    // Replaying the identical board over the compressed state is a byte-for-byte
    // no-op (the stored EB1 bytes come back untouched).
    let out2 = update_bytes(DAY, State::from(out.clone()), vec![delta_of(&target)])
        .expect("replay must be accepted as a no-op");
    assert_eq!(out2, out);
}

#[test]
fn legacy_uncompressed_json_without_schema_version_is_still_readable() {
    // Old wire JSON: no `schema_version`, uncompressed, plain array order.
    let raw = br#"{"chunks":["2026-12-26 00:00:00.000","2026-12-26 13:45:01.123"]}"#;
    assert!(!raw.starts_with(b"EB1"));
    let parsed = parse_board(raw).unwrap().unwrap();
    assert_eq!((parsed.schema_version, parsed.chunks.len()), (1, 2));
    assert!(matches!(
        validate(DAY, State::from(raw.to_vec())),
        ValidateResult::Valid
    ));

    // Appending onto a legacy state writes the compressed canonical EB1 form
    // with schema_version 1 and sorted labels.
    let out = update_bytes(DAY, State::from(raw.to_vec()), vec![delta_of(&board(&[
        "2026-12-26 14:00:00.000",
    ]))])
    .expect("appending to a legacy state must be accepted");
    assert!(out.starts_with(b"EB1"));
    let stored = parse_board(&out).unwrap().unwrap();
    assert_eq!(stored.schema_version, SCHEMA_VERSION);
    assert_eq!(
        stored.chunks,
        vec![
            "2026-12-26 00:00:00.000".to_string(),
            "2026-12-26 13:45:01.123".to_string(),
            "2026-12-26 14:00:00.000".to_string()
        ]
    );
    // Round-tripping the legacy state itself (even unsorted legacy JSON) writes
    // the canonical EB1 form on an update.
    let unsorted_legacy = br#"{"chunks":["2026-12-26 13:45:01.123","2026-12-26 00:00:00.000"]}"#;
    let out = update_bytes(
        DAY,
        State::from(unsorted_legacy.to_vec()),
        vec![delta_of(&board(&["2026-12-26 00:00:00.000"]))],
    )
    .unwrap();
    assert!(out.starts_with(b"EB1"));
    assert_eq!(
        parse_board(&out).unwrap().unwrap().chunks,
        vec![
            "2026-12-26 00:00:00.000".to_string(),
            "2026-12-26 13:45:01.123".to_string()
        ]
    );
}

#[test]
fn compression_is_deterministic() {
    let b = board(&[
        "2026-12-26 00:00:00.000",
        "2026-12-26 13:45:01.123",
        "2026-12-26 14:00:00.000",
    ]);
    let first = encode_state(&b).unwrap();
    let second = encode_state(&b).unwrap();
    assert_eq!(first, second, "same board must produce identical bytes");

    let update1 = update_bytes(DAY, State::from(vec![]), vec![delta_of(&b)]).unwrap();
    let update2 = update_bytes(DAY, State::from(vec![]), vec![delta_of(&b)]).unwrap();
    assert_eq!(update1, update2);
    assert_eq!(update1, first);
}

#[test]
fn json_length_bound_matches_serialized_length_exactly() {
    for labels in [
        vec![],
        vec!["2026-12-26 00:00:00.000"],
        vec!["2026-12-26 00:00:00.000", "2026-12-26 13:45:01.123"],
        vec![
            "2026-12-26 00:00:00.000",
            "2026-12-26 13:45:01.123",
            "2026-12-26 23:59:59.999-9999",
        ],
    ] {
        let b = board(&labels);
        assert!(board_is_valid(&b, DAY.as_bytes()));
        let serialized = serde_json::to_vec(&b).unwrap();
        // Exact length model from board_is_valid: empty form plus per-label
        // `"label"` + comma separator. Recompute here independently.
        let expected = 32 // {"schema_version":1,"chunks":[]}
            + labels.iter().map(|l| l.len() + 2).sum::<usize>()
            + labels.len().saturating_sub(1);
        assert_eq!(serialized.len(), expected, "labels={labels:?}");
        assert_eq!(
            std::str::from_utf8(&serialized).unwrap(),
            serde_json::to_string(&b).unwrap()
        );
    }
    assert_eq!(
        serde_json::to_string(&board(&[])).unwrap(),
        r#"{"schema_version":1,"chunks":[]}"#
    );
}

#[test]
fn brotli_bomb_over_128_mib_decompressed_is_rejected_fail_closed() {
    assert_eq!(MAX_DECOMPRESSED_BYTES, 128 * 1024 * 1024);
    assert_eq!(MAX_STATE_BYTES, 10 * 1024 * 1024);

    // A tiny compressed payload that expands past the 128 MiB cap.
    let mut payload = Vec::new();
    payload.extend_from_slice(COMPRESSED_MAGIC);
    {
        use std::io::Write;
        let mut w = brotli::CompressorWriter::new(&mut payload, 4096, 0, 22);
        let chunk = vec![b' '; 1024 * 1024];
        for _ in 0..129 {
            w.write_all(&chunk).unwrap();
        }
        let _ = w.into_inner();
    }
    assert!(payload.len() < MAX_STATE_BYTES, "bomb must fit the stored cap");
    assert!(brotli_decompress_bounded(&payload[3..], MAX_DECOMPRESSED_BYTES).is_err());
    assert!(parse_board(&payload).is_err());
    assert!(matches!(
        validate(DAY, State::from(payload.clone())),
        ValidateResult::Invalid
    ));
    assert!(update_bytes(DAY, State::from(payload), vec![]).is_err());
}

#[test]
fn oversized_incoming_delta_is_rejected_before_parsing() {
    // A delta over the decompressed cap is refused before any JSON parse/allocation.
    let huge = vec![b' '; MAX_DECOMPRESSED_BYTES + 1];
    let err = update_bytes(DAY, State::from(vec![]), vec![UpdateData::Delta(StateDelta::from(huge))])
        .expect_err("oversized delta must be rejected");
    assert!(matches!(err, freenet_stdlib::prelude::ContractError::InvalidDelta));

    // The same oversized bytes as a normal single candidate (State variant) too.
    let huge = vec![b' '; MAX_DECOMPRESSED_BYTES + 1];
    assert!(update_bytes(DAY, State::from(vec![]), vec![UpdateData::State(State::from(huge))]).is_err());
}

// ------------------------------------------------------------- 10 MiB cap

#[test]
fn states_over_10_mib_are_rejected_fail_closed() {
    assert_eq!(MAX_STATE_BYTES, 10 * 1024 * 1024);
    assert_eq!(MAX_DECOMPRESSED_BYTES, 128 * 1024 * 1024);

    // Raw (stored) bytes over the cap are rejected BEFORE parsing.
    let too_big_raw = State::from(vec![b' '; MAX_STATE_BYTES + 1]);
    assert!(matches!(validate(DAY, too_big_raw.clone()), ValidateResult::Invalid));
    assert!(update_bytes(DAY, too_big_raw, vec![]).is_err());

    // A large but valid board compresses far below the 10 MiB stored cap (there
    // is no entry-count cap) and still round-trips.
    let mut labels = Vec::with_capacity(100_000);
    let mut total_ms: u32 = 0;
    while labels.len() < 100_000 {
        let h = total_ms / 3_600_000;
        let m = total_ms / 60_000 % 60;
        let s = total_ms / 1000 % 60;
        let ms = total_ms % 1000;
        labels.push(format!("2026-12-26 {h:02}:{m:02}:{s:02}.{ms:03}"));
        total_ms += 1;
    }
    let big = BoardState::new(labels);
    assert!(board_is_valid(&big, DAY.as_bytes()));
    let encoded = encode_state(&big).unwrap();
    assert!(encoded.starts_with(b"EB1"));
    assert!(
        encoded.len() < MAX_STATE_BYTES,
        "100k labels must fit the 10 MiB stored cap"
    );
    let out = update_bytes(DAY, State::from(vec![]), vec![delta_of(&big)])
        .expect("large board update must be accepted");
    assert_eq!(parse_board(&out).unwrap().unwrap(), big);
}

// ------------------------------------------------------- summary and delta

#[test]
fn summary_is_empty_for_unpublished_and_40_bytes_with_count_and_digest() {
    assert_eq!(SUMMARY_LEN, 40);
    let unpublished = State::from(vec![]);
    assert!(summary_of(DAY, unpublished).is_empty());

    // Published empty board has a non-empty (distinct) summary.
    let empty_board = compressed_state_of(&board(&[]));
    let s = summary_of(DAY, empty_board);
    assert_eq!(s.len(), SUMMARY_LEN);
    assert_eq!(&s[..8], &0u64.to_be_bytes());
    assert_ne!(s, summary_of_board(&None));

    let current = board(&["2026-12-26 00:00:00.000"]);
    let state = compressed_state_of(&current);
    let summary = summary_of(DAY, state);
    assert_eq!(summary.len(), SUMMARY_LEN);
    assert_eq!(u64::from_be_bytes(summary[..8].try_into().unwrap()), 1);
    assert_eq!(summary, summary_of_board(&Some(current.clone())));

    // Order-insensitive: unsorted legacy stored state produces the same summary.
    let legacy_unsorted = br#"{"chunks":["2026-12-26 13:45:01.123","2026-12-26 00:00:00.000"]}"#;
    let unsorted_summary = summary_of(
        DAY,
        State::from(legacy_unsorted.to_vec()),
    );
    let sorted_summary = summary_of(
        DAY,
        compressed_state_of(&board(&[
            "2026-12-26 00:00:00.000",
            "2026-12-26 13:45:01.123",
        ])),
    );
    assert_eq!(unsorted_summary, sorted_summary);
}

#[test]
fn summaries_with_equal_count_but_different_labels_never_collide() {
    let a = compressed_state_of(&board(&["2026-12-26 00:00:00.000", "2026-12-26 00:00:00.001"]));
    let b = compressed_state_of(&board(&["2026-12-26 00:00:00.000", "2026-12-26 00:00:00.002"]));
    let sa = summary_of(DAY, a);
    let sb = summary_of(DAY, b);
    assert_eq!(sa[..8], sb[..8], "same count");
    assert_ne!(sa, sb, "different label sets must have different summaries");

    // And each side's delta is non-empty against the other's summary.
    assert!(!delta_from(DAY, compressed_state_of(&board(&["2026-12-26 00:00:00.000", "2026-12-26 00:00:00.001"])), sb).is_empty());
}

#[test]
fn delta_converges_two_peers_split_on_the_same_count() {
    let day_labels_a = ["2026-12-26 00:00:00.000", "2026-12-26 00:00:00.001"];
    let day_labels_b = ["2026-12-26 00:00:00.000", "2026-12-26 00:00:00.002"];
    let node_a = compressed_state_of(&board(&day_labels_a));
    let node_b = compressed_state_of(&board(&day_labels_b));

    let summary_a = summary_of(DAY, node_a.clone());
    let summary_b = summary_of(DAY, node_b.clone());
    assert_ne!(summary_a, summary_b);

    // A asks B for what it lacks (passing A's summary), and vice versa.
    let delta_b_for_a = delta_from(DAY, node_b.clone(), summary_a);
    let delta_a_for_b = delta_from(DAY, node_a.clone(), summary_b);
    assert!(!delta_b_for_a.is_empty());
    assert!(!delta_a_for_b.is_empty());

    // Applying the deltas as additive Delta updates converges both peers to
    // the identical canonical bytes [x, a, b].
    let merged_a = update_bytes(
        DAY,
        node_a,
        vec![UpdateData::Delta(StateDelta::from(delta_b_for_a))],
    )
    .expect("delta from B must merge into A");
    let merged_b = update_bytes(
        DAY,
        node_b,
        vec![UpdateData::Delta(StateDelta::from(delta_a_for_b))],
    )
    .expect("delta from A must merge into B");
    assert_eq!(merged_a, merged_b, "both peers must converge byte-for-byte");
    let expected = board(&[
        "2026-12-26 00:00:00.000",
        "2026-12-26 00:00:00.001",
        "2026-12-26 00:00:00.002",
    ]);
    assert_eq!(parse_board(&merged_a).unwrap().unwrap(), expected);
    assert_eq!(merged_a, encode_state(&expected).unwrap());

    // Converged summaries match and produce empty deltas both ways.
    let summary_merged = summary_of(DAY, State::from(merged_a.clone()));
    assert_eq!(summary_of(DAY, State::from(merged_b)), summary_merged);
    assert!(delta_from(DAY, State::from(merged_a.clone()), summary_merged.clone()).is_empty());

    // Unpublished state yields an empty delta, but a malformed summary is still
    // rejected fail-closed BEFORE the unpublished early return.
    assert!(delta_from(DAY, State::from(vec![]), vec![]).is_empty());
    for bad_len in [1usize, 8, 39, 41, 64] {
        assert!(EnteiTimelineBoardContract::get_state_delta(
            parameters(DAY),
            State::from(vec![]),
            StateSummary::from(vec![0u8; bad_len]),
        )
        .is_err(),
        "unpublished state must still reject a {bad_len}-byte summary");
    }

    // Empty summary (peer knows nothing) gets the whole board as canonical JSON.
    let delta = delta_from(DAY, State::from(merged_a), vec![]);
    let parsed = parse_board(&delta).unwrap().unwrap();
    assert_eq!(
        parsed.chunks,
        vec![
            "2026-12-26 00:00:00.000".to_string(),
            "2026-12-26 00:00:00.001".to_string(),
            "2026-12-26 00:00:00.002".to_string()
        ]
    );

    // Legacy uncompressed state is readable by both summary and delta, and a
    // canonical delta is plain JSON (parseable as an additive candidate).
    let current = board(&["2026-12-26 00:00:00.000"]);
    let legacy = state_of(&current);
    assert_eq!(summary_of(DAY, legacy.clone()), summary_of(DAY, compressed_state_of(&current)));
    let delta = delta_from(DAY, legacy, vec![]);
    assert!(!delta.starts_with(b"EB1"), "delta is plain JSON");
    assert_eq!(parse_board(&delta).unwrap().unwrap(), current);

    // Malformed summary lengths are refused fail-closed.
    assert!(EnteiTimelineBoardContract::get_state_delta(
        parameters(DAY),
        compressed_state_of(&board(&["2026-12-26 00:00:00.000"])),
        StateSummary::from(vec![0u8; 8]),
    )
    .is_err());
    assert!(EnteiTimelineBoardContract::get_state_delta(
        parameters(DAY),
        compressed_state_of(&board(&["2026-12-26 00:00:00.000"])),
        StateSummary::from(vec![0u8; 41]),
    )
    .is_err());

    // Shared read path: invalid parameters and invalid states are errors here too.
    let state = compressed_state_of(&board(&["2026-12-26 00:00:00.000"]));
    assert!(EnteiTimelineBoardContract::summarize_state(
        parameters("2026-13-01"),
        state.clone(),
    )
    .is_err());
    assert!(EnteiTimelineBoardContract::get_state_delta(
        parameters("2026-13-01"),
        state.clone(),
        StateSummary::from(vec![]),
    )
    .is_err());
    let invalid = state_of(&board(&["2026-12-26 00:00:00.000", "2026-12-26 00:00:00.000"]));
    assert!(EnteiTimelineBoardContract::summarize_state(parameters(DAY), invalid.clone()).is_err());
    assert!(EnteiTimelineBoardContract::get_state_delta(
        parameters(DAY),
        invalid,
        StateSummary::from(vec![]),
    )
    .is_err());
    let oversized = State::from(vec![b' '; MAX_STATE_BYTES + 1]);
    assert!(EnteiTimelineBoardContract::summarize_state(parameters(DAY), oversized.clone()).is_err());
    assert!(EnteiTimelineBoardContract::get_state_delta(
        parameters(DAY),
        oversized,
        StateSummary::from(vec![]),
    )
    .is_err());
}

// ------------------------------------------------------------------- WASM pin

#[test]
fn the_instance_id_is_blake3_of_code_hash_and_parameters_in_base58() {
    let code_hash = [0xab; 32];
    let id = board_instance_id(&code_hash, DAY.as_bytes());
    assert_eq!(id, board_instance_id(&code_hash, DAY.as_bytes()));
    assert_ne!(id, board_instance_id(&code_hash, b"2026-12-27"));
    assert_ne!(id, board_instance_id(&[0xcd; 32], DAY.as_bytes()));
    assert_ne!(id, board_instance_id(&code_hash, &[]));
}

#[test]
fn the_wasm_artifact_derives_the_documented_instance_id_for_the_test_day() {
    // Pinned so a WASM rebuild that is not reflected in wasm/README.md fails
    // loudly.
    let bytes = include_bytes!("../wasm/entei_timeline_board_contract.wasm");
    assert_eq!(
        &bytes[..4],
        b"\0asm",
        "must be a raw WASM module, not fdev output"
    );
    let code_hash = CodeHash::from_code(bytes);
    assert_eq!(
        code_hash[..]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>(),
        "8a4e0e29bad16592888b9312c12d80ba55609f1f61e75d667e369cd8b5a1648f"
    );
    assert_eq!(
        base58_encode(&code_hash[..]),
        "AJtJ6m3WR42qAPwrJVySUSHHRRbEtAmqxsSykP4rU7Gi"
    );
    assert_eq!(
        board_instance_id(&code_hash[..], b"2026-12-26"),
        "FAyJgfEdrmogMcCA1DPxLPK9Q9LMN9NwePf7uG9GvF3z"
    );

    // The local derivation matches the Freenet node's own
    // `ContractInstanceId::from_params_and_code` for the same WASM + parameters.
    use freenet_stdlib::prelude::{ContractCode, ContractInstanceId};
    let node_id = ContractInstanceId::from_params_and_code(
        Parameters::from(b"2026-12-26".to_vec()),
        ContractCode::from(bytes.to_vec()),
    );
    assert_eq!(
        board_instance_id(&code_hash[..], b"2026-12-26"),
        node_id.to_string(),
        "the local instance id derivation must match the node's own"
    );
}
