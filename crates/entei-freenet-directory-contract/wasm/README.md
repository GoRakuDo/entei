# 同梱コントラクト WASM（`entei_directory_contract.wasm`）

**案内板（directory）コントラクト v2（schema_version: 2）。** ネットワーク上に**ただ1つの固定インスタンス**
（`parameters` は空のみ）として存在し、現行アーキテクチャの日別 Board / Chunk・Profile・
Identity Backup 各コントラクトの code hash と、旧世代の retired 履歴を指す。
将来の設計変更はこの state を更新するだけで全員に届く（新規端末は retired 履歴から
過去日の移行元を動的に導出できる）。

## 状態とルール（v2）

```json
{
  "schema_version": 2,
  "version": 1,
  "admins": ["<base58 identity id>"],
  "timeline_board_code": "<base58 code hash>",
  "timeline_chunk_code": "<base58 code hash>",
  "profile_code": "<base58 code hash>",
  "identity_backup_code": "<base58 code hash>",
  "retired_timeline_codes": ["<base58 code hash>"],
  "retired_board_codes": ["<base58 code hash>"],
  "retired_timeline_instances": ["<base58 instance id>"],
  "retired_profile_codes": ["<base58 code hash>"],
  "updated_at": 0,
  "pubkey": "<hex VerifyingKeySet>",
  "sig": "<hex SignatureSet>"
}
```

- 固定 owner 鍵は無いが、**root admin** は WASM 定数 `ROOT_ADMIN_ID` にピンされる:
  Yosia の通常 Entei identity id `63iTh6HKfjp9i2XFbmKauPLzU2wyFEQuEGYb4EDvygyr`
  （専用秘密鍵ではなく彼の通常アカウントの公開 id。秘密はリポジトリに無い）。
- state 自身が `admins`（identity id の base58 一覧、1..=8 件、各 32 バイト
  base58 にデコードできること・重複無し）を持ち、**常に `ROOT_ADMIN_ID` を含む**。
  root 自身の除去は拒否。root 以外の admin は追加/削除/入替が自由（融通維持）。
- 更新規則（`update_state`）:
  - **初回 publish**（保存 state が `null`／空）: **`ROOT_ADMIN_ID` の署名のみ受理**。
    赤の他人が `admins = [ROOT, attacker]` で偽の初回 state を置くこと自体を禁止
    （root が唯一の初回書き手）。
  - **以降**: candidate の署名者（`identity_id(pubkey)`）が、置き換え対象の
    state（保存済み state）の `admins` に含まれるときだけ受理。自分自身の
    admin 削除も可能（root は削除不可）。root が置いた state の後は co-admin も
    更新できる。
  - 同じ update に複数 candidate がある場合、2件目以降は直前の candidate の
    `admins` に対して判定される。
- `parameters` は空のみ許可（非空は validate で Invalid、update で InvalidState）。
- `version` は単調 LWW（**厳密増加**のみ受理。同値・減少は拒否）。
  `version == 0` と `version == u64::MAX` は構造的に拒否（後者は契約の永久凍結を防ぐ）。
  何も含まない update は no-op で既存バイト列をそのまま返す。
- 保存形式は `b"EB1"`（3バイトマジック）+ brotli(JSON)（品質 `5` / lgwin `22` の
  決定的圧縮）。旧形式の非圧縮 JSON も読め、更新は常に EB1 を書く（no-op 更新でも
  legacy state は EB1 に正準化する）。展開後上限は `MAX_DECOMPRESSED_BYTES`（256 KiB、
  bomb guard）だが、ディレクトリは小さいので保存時上限は 16 KiB のまま。
- 上限（fail-closed）: state シリアライズ 16 KiB（`MAX_STATE_BYTES`）、
  `admins` 1..=8（`MAX_ADMINS`, 重複拒否, ROOT 必須）、
  `retired_timeline_codes` / `retired_board_codes` / `retired_timeline_instances` /
  `retired_profile_codes` は各 64 件（`MAX_RETIRED_IDS`）・各リスト内の重複拒否、
  id 文字列は各 128 B
  （`MAX_ID_BYTES`）以下で base58 32 バイトにデコードできること。
  `timeline_board_code` / `timeline_chunk_code` / `profile_code` /
  `identity_backup_code` も同じく base58 32 バイト必須。
  `directory_is_valid` も同じ 16 KiB を検査。
  受信 Delta/State の raw payload はコピーせずスライス長で判定し、256 KiB
  （`MAX_DECOMPRESSED_BYTES`）超を serde パース前に拒否。その後 `state_json` が
  16 KiB 保存上限 / 256 KiB 展開上限を適用する。
- 署名 domain は `b"entei directory v2"`、Ed25519、`verify_exact`。
  payload は `directory_signing_payload`（長さ前置:
  `admins` 各要素, `timeline_board_code`, `timeline_chunk_code`, `profile_code`,
  `identity_backup_code`, `retired_timeline_codes` 各要素,
  `retired_board_codes` 各要素, `retired_timeline_instances` 各要素,
  `retired_profile_codes` 各要素, `version` (u64be), `updated_at` (i64be)）。
- `summarize_state` / `get_state_delta` も parameters 空を検証（非空は拒否）。
- 初期 state は `null`（未 publish）で valid。
- 秘密鍵は一切保存しない（`pubkey` と `admins` の公開 id のみ）。

## v1 からの変更点

- 旧 `timeline.default` / `timeline.shards` / `timeline.retired` と
  旧 `presence.code` を撤去（固定キー時代・presence 前提の dead フィールド）。
- 現行の日別 Board + Chunk + Profile + Identity Backup 構成に合わせ、
  `timeline_board_code` / `timeline_chunk_code` / `profile_code` /
  `identity_backup_code` と4つの `retired_*` 一覧を導入。
- `schema_version` を `2`、署名 domain を `b"entei directory v2"` へ更新。
- `updated_at` を `u64` から `i64` へ変更（署名 payload は i64be）。
- v1 state は v2 として受理されない（署名 domain と field 構造が異なる）。

## キーの導出と固定値

- code hash (base58): `F1zMCSKaDi1QYcRrEwJTAp9svivNBYYhz1A38yMgN9zw`
- **root instance id（parameters 空）**: `AZrTqkUeo3Kk1JqWB4fPDRtCpSYCKNA521a6B4m85UEJ`
  - 導出: `base58(BLAKE3(code_hash ‖ parameters))`、parameters は空。
  - Rust 側実装: `crates/entei-freenet-directory-contract/src/lib.rs` の
    `directory_instance_id(code_hash, &[])`。
  - テスト `the_wasm_artifact_derives_the_documented_root_instance_id` が
    この固定値と WASM をピン留めしている。

**WASM を再ビルドすると code hash と root instance id が変わる**。既存の案内板 state は
新キーでは読めない。

## 再ビルド手順（`src/lib.rs` を変更したら必須）

```bash
# 1. コントラクトのテスト
cargo test --manifest-path crates/entei-freenet-directory-contract/Cargo.toml

# 2. WASM をビルド（--release 必須。debug WASM はノードの PUT が拒否する）
#    `cargo build` ではなく `cargo rustc --crate-type cdylib` を使う:
#    crate-type に cdylib を書くと、この crate の rlib がハッシュ無しの名前で
#    出力され、src-tauri のビルドと衝突する（Cargo.toml の [lib] のコメント参照）。
cargo rustc --target wasm32-unknown-unknown --release --crate-type cdylib \
  --manifest-path crates/entei-freenet-directory-contract/Cargo.toml

# 3. 同梱用に差し替え
cp target/wasm32-unknown-unknown/release/entei_freenet_directory_contract.wasm \
   crates/entei-freenet-directory-contract/wasm/entei_directory_contract.wasm

# 4. テストが落ちるので、上の「キーの導出と固定値」とテストのピン値を新しい値へ更新する
```

## 注意

- `fdev build` の出力は使わない（8 バイトのバージョン + 32 バイトのハッシュヘッダが
  付くため、`include_bytes!` で埋め込むと wasmtime が拒否する）。
- この crate は `default-features = false` で `src-tauri` にリンクする
  （`#[contract]` の 4 つの `#[no_mangle]` シンボルが他のコントラクトと衝突するため）。
  signing payload と caps だけを使い、WASM ABI は `--release` の WASM ビルドのみが持つ。
- 署名 payload は Rust の `directory_signing_payload` が唯一の正典。JS 側で
  payload を組み立てず、将来の Rust 署名ツール／検証器も必ずこれを共有する。
- `brotli` は `Cargo.lock` と一致する `=9.1.6` に exact pin している。

## retired 履歴（旧案内板 code hash / instance id）

旧世代はすべて旧キーで残っている（新キーでは読めない）。クライアントは次の履歴を
retired として扱う。

- **v1（schema_version 1 / `entei directory v1`、Boards+Chunks+Profile+Backup 移行前の
  最終案内板）**:
  - code hash (base58): `HfufJGR81xT26nHqbxuXywt3tCpCZ6GXLS9DkBvSMhyG`
  - root instance id（parameters 空）: `2HfCAjJJEQmSoF8wuG5qzdBkfcrxWHC4HncC9y8xJzS2`
- **旧世代（decompressed cap 512 MiB 時代）**:
  - code hash (base58): `AhXM1YEahWhsD5QciwW1zKFGs3BiCpap1H45wNZ9v5Bu`
  - root instance id（parameters 空）: `4TNBWeZ6uujxjfUbXGPM7KpMkBneZvQHG9hNv3hWDx1G`

v1 は `presence.code` に旧 presence コントラクトの code hash を載せていた
（presence は per-author parameters のため code hash 指定。v2 では presence 自体を
撤去して日別 Board+Chunk 構成へ移行）。
`src-tauri` の `RETIRED_NON_TIMELINE_CONTRACT_IDS` に同じ値を列挙している（自動移行なし）。
