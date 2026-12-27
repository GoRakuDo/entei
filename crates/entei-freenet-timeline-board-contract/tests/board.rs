//! Unit tests for the daily timeline board contract: parameters validation,
//! label format and date match, monotonic ordering, append-only updates, the
//! whole-state 10 MiB cap, summary/delta, and the pinned WASM instance id.

use entei_freenet_timeline_board_contract::{
    base58_encode, board_instance_id, board_is_valid, brotli_decompress_bounded, chunks_extend,
    date_is_valid, encode_state, label_is_valid, parameters_are_valid, parse_board, BoardState,
    EnteiTimelineBoardContract, COMPRESSED_MAGIC, LABEL_LEN, MAX_DECOMPRESSED_BYTES,
    MAX_STATE_BYTES, PARAMETERS_LEN,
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
    BoardState {
        chunks: labels.iter().map(|s| s.to_string()).collect(),
    }
}

fn delta_of(board: &BoardState) -> UpdateData<'static> {
    UpdateData::Delta(StateDelta::from(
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

fn update_bytes(day: &str, state: State<'static>, data: Vec<UpdateData<'static>>) -> Result<Vec<u8>, freenet_stdlib::prelude::ContractError> {
    let modified =
        EnteiTimelineBoardContract::update_state(parameters(day), state, data)?;
    Ok(match modified.new_state {
        Some(s) => s.as_ref().to_vec(),
        None => panic!("an update must produce a state, not a related-contract request"),
    })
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

// ------------------------------------------------------- state validity rules

#[test]
fn empty_and_null_states_are_unpublished_valid() {
    assert!(matches!(validate(DAY, State::from(vec![])), ValidateResult::Valid));
    assert!(matches!(validate(DAY, State::from(b"null".to_vec())), ValidateResult::Valid));
    assert_eq!(parse_board(&[]).unwrap(), None);
    assert_eq!(parse_board(b"null").unwrap(), None);
}

#[test]
fn board_accepts_strictly_increasing_labels_of_the_day() {
    let b = board(&[
        "2026-12-26 00:00:00.000",
        "2026-12-26 13:45:01.123",
        "2026-12-26 23:59:59.999",
    ]);
    assert!(board_is_valid(&b, DAY.as_bytes()));
    assert!(matches!(validate(DAY, state_of(&b)), ValidateResult::Valid));
    // Chunks of a *different* day are rejected.
    assert!(!board_is_valid(&b, b"2026-12-27"));
}

#[test]
fn board_order_is_free_but_duplicates_and_bad_labels_are_rejected() {
    // Ordering is free: backwards labels are still a structurally valid board
    // (the board is a hint; the chunks carry the signed records).
    let backwards = board(&["2026-12-26 00:00:01.000", "2026-12-26 00:00:00.999"]);
    assert!(board_is_valid(&backwards, DAY.as_bytes()));
    assert!(matches!(validate(DAY, state_of(&backwards)), ValidateResult::Valid));

    let duplicate = board(&["2026-12-26 00:00:00.000", "2026-12-26 00:00:00.000"]);
    assert!(!board_is_valid(&duplicate, DAY.as_bytes()));
    assert!(matches!(validate(DAY, state_of(&duplicate)), ValidateResult::Invalid));

    let bad_label = board(&["2026-12-26 00:00:00.000", "2026-12-27 00:00:00.000"]);
    assert!(!board_is_valid(&bad_label, DAY.as_bytes()));
}

// ---------------------------------------------------------- append-only rule

#[test]
fn update_accepts_appending_a_new_label() {
    let first = board(&["2026-12-26 00:00:00.000"]);
    let out = update_bytes(DAY, state_of(&first), vec![delta_of(&board(&[
        "2026-12-26 00:00:00.000",
        "2026-12-26 13:45:01.123",
    ]))])
    .expect("prefix extension must be accepted");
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
}

#[test]
fn update_rejects_deletion_reorder_rewrite_and_duplicates() {
    let current = board(&[
        "2026-12-26 00:00:00.000",
        "2026-12-26 13:45:01.123",
    ]);
    // Deletion (shorter).
    assert!(update_bytes(DAY, state_of(&current), vec![delta_of(&board(&[
        "2026-12-26 00:00:00.000"
    ]))])
    .is_err());
    // Reorder.
    assert!(update_bytes(DAY, state_of(&current), vec![delta_of(&board(&[
        "2026-12-26 13:45:01.123",
        "2026-12-26 00:00:00.000"
    ]))])
    .is_err());
    // Rewrite of an existing label.
    assert!(update_bytes(DAY, state_of(&current), vec![delta_of(&board(&[
        "2026-12-26 00:00:00.000",
        "2026-12-26 13:45:01.124"
    ]))])
    .is_err());
    // Duplicate appended label.
    assert!(update_bytes(DAY, state_of(&current), vec![delta_of(&board(&[
        "2026-12-26 00:00:00.000",
        "2026-12-26 13:45:01.123",
        "2026-12-26 13:45:01.123"
    ]))])
    .is_err());
    // Label of another day.
    assert!(update_bytes(DAY, state_of(&current), vec![delta_of(&board(&[
        "2026-12-26 00:00:00.000",
        "2026-12-27 00:00:00.000"
    ]))])
    .is_err());

    assert!(chunks_extend(&current.chunks, &current.chunks));
    assert!(!chunks_extend(
        &current.chunks,
        &board(&["2026-12-26 13:45:01.123"]).chunks
    ));
}

#[test]
fn appending_in_any_order_is_accepted_so_a_future_label_cannot_freeze_the_day() {
    // A future label appended first must NOT block later legitimate chunks.
    let future_first = board(&["2026-12-26 23:59:59.999"]);
    let extended = board(&[
        "2026-12-26 23:59:59.999",
        "2026-12-26 13:45:01.123",
        "2026-12-26 00:00:00.000",
    ]);
    assert!(board_is_valid(&extended, DAY.as_bytes()));
    let out = update_bytes(DAY, state_of(&future_first), vec![delta_of(&extended)])
        .expect("appending an older label after a future one must be accepted");
    assert_eq!(parse_board(&out).unwrap().unwrap(), extended);

    // The existing prefix itself still cannot be reordered or shrunk.
    assert!(update_bytes(DAY, state_of(&future_first), vec![delta_of(&board(&[
        "2026-12-26 00:00:00.000",
        "2026-12-26 23:59:59.999",
    ]))])
    .is_err());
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
    // Decompressed JSON is the board.
    let json = brotli_decompress_bounded(&out[3..], MAX_DECOMPRESSED_BYTES)
        .expect("payload must decompress");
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
fn legacy_uncompressed_json_is_still_readable() {
    let legacy = board(&[
        "2026-12-26 00:00:00.000",
        "2026-12-26 13:45:01.123",
    ]);
    let raw = serde_json::to_vec(&legacy).unwrap();
    assert!(!raw.starts_with(b"EB1"));
    assert_eq!(parse_board(&raw).unwrap().unwrap(), legacy);
    assert!(matches!(
        validate(DAY, State::from(raw.clone())),
        ValidateResult::Valid
    ));
    // Appending onto a legacy state writes the compressed form.
    let extended = board(&[
        "2026-12-26 00:00:00.000",
        "2026-12-26 13:45:01.123",
        "2026-12-26 14:00:00.000",
    ]);
    let out = update_bytes(DAY, State::from(raw), vec![delta_of(&extended)])
        .expect("appending to a legacy state must be accepted");
    assert!(out.starts_with(b"EB1"));
    assert_eq!(parse_board(&out).unwrap().unwrap(), extended);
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
    let big = BoardState { chunks: labels };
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
fn summary_and_delta_track_the_append_only_chunk_count() {
    let unpublished = State::from(vec![]);
    let summary = EnteiTimelineBoardContract::summarize_state(parameters(DAY), unpublished.clone())
        .expect("summary must compute");
    assert_eq!(summary.as_ref(), &0u64.to_be_bytes());

    let current = board(&["2026-12-26 00:00:00.000"]);
    let state = compressed_state_of(&current);
    let summary = EnteiTimelineBoardContract::summarize_state(parameters(DAY), state.clone())
        .expect("summary must compute");
    let known = u64::from_be_bytes(summary.as_ref().try_into().unwrap());
    assert_eq!(known, 2);

    // Older knowledge (0 / 1) receives the whole board.
    for old in [0u64, 1] {
        let delta = EnteiTimelineBoardContract::get_state_delta(
            parameters(DAY),
            state.clone(),
            StateSummary::from(old.to_be_bytes().to_vec()),
        )
        .expect("delta must compute");
        assert_eq!(
            parse_board(delta.as_ref()).unwrap().unwrap(),
            current
        );
    }
    // Converged knowledge receives an empty delta.
    let delta = EnteiTimelineBoardContract::get_state_delta(
        parameters(DAY),
        state.clone(),
        StateSummary::from(known.to_be_bytes().to_vec()),
    )
    .expect("delta must compute");
    assert!(delta.as_ref().is_empty());

    // Unpublished state yields an empty delta.
    let delta = EnteiTimelineBoardContract::get_state_delta(
        parameters(DAY),
        unpublished,
        StateSummary::from(vec![]),
    )
    .expect("delta must compute");
    assert!(delta.as_ref().is_empty());

    // Legacy uncompressed state is readable by both summary and delta, and the
    // delta is emitted in the canonical EB1 form.
    let legacy = state_of(&current);
    let summary = EnteiTimelineBoardContract::summarize_state(parameters(DAY), legacy.clone())
        .expect("legacy summary must compute");
    assert_eq!(summary.as_ref(), &known.to_be_bytes());
    let delta = EnteiTimelineBoardContract::get_state_delta(
        parameters(DAY),
        legacy,
        StateSummary::from(vec![]),
    )
    .expect("legacy delta must compute");
    assert!(delta.as_ref().starts_with(b"EB1"));
    assert_eq!(parse_board(delta.as_ref()).unwrap().unwrap(), current);

    // Shared read path: invalid parameters and invalid states are errors here too.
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
        "bc41b5778d1ddbd592888f0d2ad57a0e7ee229a68716c74a5430645b95d7e91f"
    );
    assert_eq!(
        base58_encode(&code_hash[..]),
        "Dfsm74qyW5cp2Bx5fvsF842nGshBML89hnSEr27izZMY"
    );
    assert_eq!(
        board_instance_id(&code_hash[..], b"2026-12-26"),
        "D2GM7g32H7iNpv35pt8mEGusaUozJ9AW4nqSPSWJGCzy"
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
