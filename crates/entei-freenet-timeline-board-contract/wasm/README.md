# 同梱コントラクト WASM（`entei_timeline_board_contract.wasm`）

日別タイムライン Board 契約（`crates/entei-freenet-timeline-board-contract`）の
リリース WASM。`parameters` = UTC 日付 `"YYYY-MM-DD"`。1日1契約で、その日の
タイムライン契約チャンクの parameters ラベルの一覧だけを持つ。

設計: `docs/FREENET_DAILY_TIMELINE.md` §1。

## 状態

```json
{"chunks":["2026-12-26 00:00:00.000","2026-12-26 13:45:01.123"]}
```

- 各ラベルは `YYYY-MM-DD HH:MM:SS.MS`（23 ASCII バイト）で、先頭日付が
  `parameters` と一致すること。
- 時刻は単調非減少（実質的に厳密増加。重複ラベルは拒否）。
- **追記のみ**: 既存配列の前方一致延長のみ許可。削除・並び替え・書き換え・重複は
  拒否（`InvalidDelta`）。同一 state の再送は no-op（保存バイトをそのまま返す）。
- 署名・version は持たない（Board は読むべきチャンクの索引だけ。レコード本体の
  署名検証はチャンク契約側で行うため Board を信用しなくても安全）。
- サイズ上限は state 全体で **10 MiB**（チャンク契約と同じ運用値、fail-closed）。
  件数上限なし。パース前の raw バイトと canonical JSON の両方で検査。
- 空バイト / `null` は未 publish の valid 状態。
- `summarize_state` は `chunks.len() + 1` を 8 バイト big-endian で返す
  （未 publish は 0）。`get_state_delta` は summary より新しければ state 全体を
  返す。

## このコミット済み WASM の固定値

テスト `the_wasm_artifact_derives_the_documented_instance_id_for_the_test_day`
（`tests/board.rs`）が以下をピン留めしている:

- WASM bytes: `204529`
- code hash (hex): `840ad5a2e42420e91df19b793aec575950c30c393d16dfd956ab516cf0eba19b`
- code hash (base58, params 無しのコード id): `9tSQ6Zn5vCGqSBj3wSpPz8THMgpRH2EUF2HCatBGtWmg`
- instance id（テスト用 parameters `"2026-12-26"`）:
  `4o8WJvaggV4ATiUk6Gd7uY5z5gNTUZPVx4Mt2GateXNV`

**WASM を再ビルドすると全 instance id が変わる**（`code_hash` が変わるため）。

## 再ビルド手順（`src/lib.rs` を変更したら必須）

```bash
# 1. コントラクトのテスト
cargo test --manifest-path crates/entei-freenet-timeline-board-contract/Cargo.toml

# 2. WASM をビルド（--release 必須。debug WASM はノードの PUT が拒否する）
cargo rustc --target wasm32-unknown-unknown --release --crate-type cdylib \
  --manifest-path crates/entei-freenet-timeline-board-contract/Cargo.toml

# 3. 同梱用に差し替え
cp target/wasm32-unknown-unknown/release/entei_freenet_timeline_board_contract.wasm \
   crates/entei-freenet-timeline-board-contract/wasm/entei_timeline_board_contract.wasm

# 4. ピン値を更新（tests/board.rs の code hash / instance id とこの README）
cargo test --manifest-path crates/entei-freenet-timeline-board-contract/Cargo.toml
```

## 注意

- `fdev build` の出力は使わない（8 バイトのバージョン + 32 バイトのハッシュ
  ヘッダが付き、`include_bytes!` で埋め込むと wasmtime が拒否する）。
- `fdev get-contract-id --code …` は parameters 無しのコード id を出すので
  Board の instance id には使えない（`board_instance_id` を使う）。
- この crate は `[lib] crate-type = ["rlib"]` のみ。cdylib は上のコマンドで明示
  ビルドする（ハッシュ無しの rlib が src-tauri のビルドと衝突するため）。
