# 同梱コントラクト WASM（`entei_timeline_board_contract.wasm`）

日別タイムライン Board 契約（`crates/entei-freenet-timeline-board-contract`）の
リリース WASM。`parameters` = UTC 日付 `"YYYY-MM-DD"`。1日1契約で、その日の
タイムライン契約チャンクの parameters ラベルの一覧だけを持つ。

設計: `docs/FREENET_DAILY_TIMELINE.md` §1。

## 状態（`b"EB1"` + brotli 圧縮）

保存形式は `b"EB1"`（3 バイトのマジック）＋ brotli(JSON)。
展開後の JSON は:

```json
{"chunks":["2026-12-26 00:00:00.000","2026-12-26 13:45:01.123"]}
```

- 各ラベルは `YYYY-MM-DD HH:MM:SS.MS`（23 ASCII バイト）で、先頭日付が
  `parameters` と一致すること。
- 順序は自由（単調性は要求しない: Board はヒントで、未来ラベル先行による
  日単位の凍結を防ぐため。真正性はチャンク側の署名で担保）。
  ラベルの重複のみ拒否。
- **追記のみ**: 既存配列の前方一致延長のみ許可。削除・前方一致の書き換え・重複は
  拒否（`InvalidDelta`）。既存 prefix の後ろへの追記は順序自由。
- 同一 state の再送（no-op）は EB1 正準形へ収束させる（legacy 非圧縮 state は
  EB1 に正準化して返す）。
- 受信 delta はパース前に 128 MiB 上限を検査（超過は `InvalidDelta`）。
- `validate_state` / `update_state` / `summarize_state` / `get_state_delta` は
  共通の読み取り経路（parameters 検証 → raw サイズ検査 → parse →
  `board_is_valid`）を通る。
- 署名・version は持たない（Board は読むべきチャンクの索引だけ。レコード本体の
  署名検証はチャンク契約側で行うため Board を信用しなくても安全）。
- サイズ上限:
  - **保存時（圧縮後）10 MiB**（`MAX_STATE_BYTES`、チャンク契約と同じ運用値、
    raw バイトはパース前に検査、更新エンコード後にも検査、fail-closed）。
  - **展開後 128 MiB**（`MAX_DECOMPRESSED_BYTES`。展開しながら上限超過で即拒否し、
    圧縮爆弾で無制限に展開しない）。
  - 件数上限なし。
- 旧フォーマット（非圧縮 JSON）も読み取り互換で受理する（`EB1` マジックで
  始まらなければ従来の JSON として読む）。更新は常に `EB1` 圧縮で書き出す。
- 圧縮は決定的: `encode_state` 固定の quality `5` / lgwin `22` / 単一スレッド、
  タイムスタンプや乱数なし。同じ Board からは常に同じバイト列。
- 空バイト / `null` は未 publish の valid 状態。
- `summarize_state` は `chunks.len() + 1` を 8 バイト big-endian で返す
  （未 publish は 0）。`get_state_delta` は summary より新しければ state 全体を
  返す。

## このコミット済み WASM の固定値

テスト `the_wasm_artifact_derives_the_documented_instance_id_for_the_test_day`
（`tests/board.rs`）が以下をピン留めしている:

- WASM bytes: `1313667`
- code hash (hex): `bc41b5778d1ddbd592888f0d2ad57a0e7ee229a68716c74a5430645b95d7e91f`
- code hash (base58, params 無しのコード id): `Dfsm74qyW5cp2Bx5fvsF842nGshBML89hnSEr27izZMY`
- instance id（テスト用 parameters `"2026-12-26"`）:
  `D2GM7g32H7iNpv35pt8mEGusaUozJ9AW4nqSPSWJGCzy`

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

## retired（2026-12 cap 統一前のローテーション）

旧世代（decompressed cap 50 MiB 時代）:
- code hash (hex): `4469b7aaa9c3665dd57bd2c27c5baa87dc91b18e797c0d19486ed1a54626bfe8`
- code hash (base58): `5c4Dnk8zhY39jUTB2D4vWc5HwrEFS2hMMxNPs7eLiESs`
- 例: parameters `2026-12-26` → `T2AYVvJVj136wHGhcpyaDVJtewnKEHEUZgsNpyHVLkT`

`src-tauri` の `RETIRED_NON_TIMELINE_CONTRACT_IDS` に同じ値を列挙している（自動移行なし）。
