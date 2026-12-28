# 同梱コントラクト WASM（`entei_timeline_board_contract.wasm`）

日別タイムライン Board 契約（`crates/entei-freenet-timeline-board-contract`）の
リリース WASM。`parameters` = UTC 日付 `"YYYY-MM-DD"`。1日1契約で、その日の
タイムライン契約チャンクの parameters ラベルの集合だけを持つ。

設計: `docs/FREENET_DAILY_TIMELINE.md` §1。

## 状態（`b"EB1"` + brotli 圧縮）

保存形式は `b"EB1"`（3 バイトのマジック）＋ brotli(JSON)。展開後の JSON は:

```json
{"schema_version":1,"chunks":["2026-12-26 00:00:00.000","2026-12-26 13:45:01.123"]}
```

- `schema_version`: 現行は `1` のみ。旧 JSON（`schema_version` なし）は `1` として
  読む。`!= 1` は fail-closed で拒否（validate / update / parse / encode すべて）。
- 各ラベルは次のいずれか（先頭日付が `parameters` と一致すること）:
  - 標準: `YYYY-MM-DD HH:MM:SS.MS`（23 ASCII バイト）
  - 同ミリ秒枝番: `YYYY-MM-DD HH:MM:SS.MS-<N>`（`-` の後ろは `1..=9999` の
    ASCII 10進数、先頭ゼロ禁止。例: `-1`, `-42`, `-9999` は OK、`-0`, `-01`,
    `-10000`, `-` は拒否）。時刻は `00..=23` / `00..=59` / `00..=59` /
    `000..=999`、暦日はうるう年を含む実在日のみ。
- **正準形**: `chunks` は `(時刻プレフィックス YYYY-MM-DD HH:MM:SS.MS, 枝番数値)` の昇順ソート・重複排除。数値枝番なので `...123 < ...123-2 < ...123-10` となり、配列末尾 `.last()` が常に最新の時系列・枝番ラベルになる（バイト順の `-10 < -2` トラップを回避）。同じラベル集合を持つ全レプリカが 100% 同一のバイト列に収束する。読み取り時は順序自由を許容し、重複ラベルは拒否する。
- **集合和 CRDT**: `update_state` は候補を集合和としてマージし、正準形で保存する。2端末が `[x, a]` と `[x, b]` を並行追記しても、どの順で届いても両方 `[x, a, b]` に収束する（split-brain 不可）。
  - **可換・結合・冪等の保証は `Delta` ペイロード（加算ラベル集合の和集合）に対するもの**。並行追記は必ず `UpdateData::Delta` で送ること。
  - `Delta` ペイロードは加算専用: ラベルの和集合を取るだけで既存ラベルは消えない。
  - `State` ペイロードは全体置換候補で、受理は**順序依存**: 既存ラベルの上位集合のみ受理し、既存ラベルが1つでも欠けていれば削除試行として拒否（`InvalidDelta`）。`[State([x]), State([x, a])]` は成功するが、逆順 `[State([x, a]), State([x])]` は `a` を消すため拒否される。
  - 同一 state の再送（no-op）は EB1 正準形へ収束させる（legacy 非圧縮や未ソート
    state は EB1 正準形に正準化して返す）。
- 受信 delta はパース前に 128 MiB 上限を検査（超過は `InvalidDelta`）。
- `validate_state` / `update_state` / `summarize_state` / `get_state_delta` は
  共通の読み取り経路（parameters 検証 → raw サイズ検査 → parse →
  `board_is_valid`）を通る。
- 署名は持たない（Board は読むべきチャンクの索引だけ。レコード本体の署名検証は
  チャンク契約側で行うため Board を信用しなくても安全）。
- サイズ上限:
  - **保存時（圧縮後）10 MiB**（`MAX_STATE_BYTES`、チャンク契約と同じ運用値、
    raw バイトはパース前に検査、更新エンコード後にも検査、fail-closed）。
  - **展開後 128 MiB**（`MAX_DECOMPRESSED_BYTES`。展開しながら上限超過で即拒否し、
    圧縮爆弾で無制限に展開しない）。wasmtime の 256 MiB メモリ上限内に収める。
  - 件数上限なし。
- 旧フォーマット（非圧縮 JSON、`schema_version` なし）も読み取り互換で受理する
  （`EB1` マジックで始まらなければ従来の JSON として読む）。更新は常に `EB1`
  圧縮 + `schema_version: 1` で書き出す。
- 圧縮は決定的: `encode_state` 固定の quality `5` / lgwin `22` / 単一スレッド、
  タイムスタンプや乱数なし。同じ Board からは常に同じバイト列。
- 空バイト / `null` は未 publish の valid 状態。
- `summarize_state`: 未 publish は空バイト。publish 済みは 40 バイト =
  `u64` big-endian ラベル件数 ‖ 32 バイト BLAKE3（正準ソート済みラベル集合の
  長さプレフィックス付きダイジェスト）。同件数・異内容でも必ず不一致になる
  （`SUMMARY_LEN = 40`）。
- `get_state_delta`: 相手 summary が現在の summary と一致すれば空 delta、空
  summary（相手は何も知らない）または不一致なら正準化した全集合 Board を
  平文 JSON で返す（加算 delta として適用すると常に `requester ∪ sender` に
  収束する）。空でも 40 バイトでもない summary は `Deser` エラー（未 publish
  状態の早期 return より前に検査する fail-closed）。

## このコミット済み WASM の固定値

テスト `the_wasm_artifact_derives_the_documented_instance_id_for_the_test_day`
（`tests/board.rs`）が以下をピン留めしている:

- WASM bytes: `1386317`
- code hash (hex): `8a4e0e29bad16592888b9312c12d80ba55609f1f61e75d667e369cd8b5a1648f`
- code hash (base58, params 無しのコード id): `AJtJ6m3WR42qAPwrJVySUSHHRRbEtAmqxsSykP4rU7Gi`
- instance id（テスト用 parameters `"2026-12-26"`）:
  `FAyJgfEdrmogMcCA1DPxLPK9Q9LMN9NwePf7uG9GvF3z`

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

## retired（ローテーション履歴）

旧世代（集合和 CRDT + schema_version + 枝番ラベル対応前の append-only 世代）:
- WASM bytes: `1313667`
- code hash (hex): `bc41b5778d1ddbd592888f0d2ad57a0e7ee229a68716c74a5430645b95d7e91f`
- code hash (base58): `Dfsm74qyW5cp2Bx5fvsF842nGshBML89hnSEr27izZMY`
- 例: parameters `2026-12-26` → `D2GM7g32H7iNpv35pt8mEGusaUozJ9AW4nqSPSWJGCzy`

旧世代（decompressed cap 50 MiB 時代）:
- code hash (hex): `4469b7aaa9c3665dd57bd2c27c5baa87dc91b18e797c0d19486ed1a54626bfe8`
- code hash (base58): `5c4Dnk8zhY39jUTB2D4vWc5HwrEFS2hMMxNPs7eLiESs`
- 例: parameters `2026-12-26` → `T2AYVvJVj136wHGhcpyaDVJtewnKEHEUZgsNpyHVLkT`

`src-tauri` の `RETIRED_NON_TIMELINE_CONTRACT_IDS` に同じ値を列挙している（自動移行なし）。
