# 同梱コントラクト WASM（`entei_handle_contract.wasm`）

**ハンドル（`@username`）の一意性を保証するコントラクト。**
`parameters` はハンドルの正規化バイト列（`@` なし・小文字 ASCII）、
`instance id = base58(BLAKE3(code_hash ‖ parameters))` なので、**ハンドル1つにつき
インスタンスは1つしか存在しない**。別インスタンスで同じ名前を作ることはできない。

設計: `docs/FREENET_SOCIAL_TIMELINE.md` §10.13。

`src-tauri/build.rs` がこのファイルを `OUT_DIR` へコピーし、`freenet_node.rs` が
`include_bytes!` で埋め込む（WASM の code hash から instance id を導出するため、
またオンボーディングの claim が PUT するために使う）。

## 状態とルール

```json
{
  "handle": "yosiakefas",
  "owner": "<base58 identity id>",
  "pubkey": "<hex VerifyingKeySet>",
  "sig": "<hex SignatureSet>",
  "claimed_at": 1730000000000,
  "released": false
}
```

- **最初の claim**: 未 claim のインスタンスに `released == false` の claim が来たら受理。
- **claim 済み**: 別 owner の claim は拒否（ハンドルは取られている）。
  同一 owner の再 claim は no-op／冪等。
  現 owner の署名付き release（`released == true`）のみ受理。
- **release 済み**: 誰でも新規 claim（`released == false`）できる。
  さらなる release は拒否（現 owner がもう存在しないため）。
- `handle` は **1..=24 バイト**（`MAX_HANDLE_BYTES`、`[a-z0-9_.]`、先頭末尾の `_`/`.` 不可）。
  この 24 は**インスタンスキー**であって表示用の上限ではない（profile / timeline の
  表示用 `handle` は 64B のまま）。値を変えると code hash が変わり、**全ハンドルの
  instance id が回転する**。
- 署名 domain は `b"entei handle v1"`、Ed25519、`verify_exact`。
  payload は長さ前置（`handle_signing_payload`）で `released` バイトを含むので、
  release 署名を claim として replay することはできない。
- `owner == base58(key_set_id(b"entei identity v1", keys))`。
  タイムラインの `author` / プロフィールの `parameters` と同じ id。

- 保存形式は `b"EB1"`（3バイトマジック）+ brotli(JSON)（品質 `5` / lgwin `22` の
  決定的圧縮）。旧形式の非圧縮 JSON も読める（更新は常に EB1、no-op 更新でも
  legacy state は EB1 に正準化）。保存時上限 `MAX_STATE_BYTES` = 50 MiB、
  展開後上限 `MAX_DECOMPRESSED_BYTES` = 128 MiB（bomb guard）。署名 payload/domain は不変。

## キーの導出と固定値

- instance id = `base58(BLAKE3(code_hash ‖ parameters))`（parameters = ハンドルのバイト列）
- 導出は Rust 側に 1 実装だけ置く:
  - `crates/entei-freenet-handle-contract/src/lib.rs` の `handle_instance_id`
  - `src-tauri/src/freenet_node.rs` の `handle_contract_id`（埋め込み WASM の
    code hash と組み合わせて呼ぶ）→ IPC `freenet_handle_instance_id`
- ノード自身の導出（`ContractInstanceId::from_params_and_code`）と一致することを
  `src-tauri` のテストが検証している。
- `parameters` はハンドルごとに違うので、**固定の instance id は存在しない**
  （`handle_instance_id` の固定値テストは parameters = `yosiakefas` でピン留め）。

**WASM を再ビルドすると全ハンドルの instance id が変わる**（`code_hash` が変わるため）。
既存の claim は新キーでは読めない（未 claim 扱い）。

### 上限変更（64 → 24）

初版は 64 バイトだった。**2026-12-23 に 24 バイトへ変更**した。この変更は WASM の
code hash を変えるので、**既存の claim はすべて新コントラクトでは未 claim** になる
（再 claim が必要）。`yosiakefas` のピン値は
`6fS1U4Xqd8g1dmGMTYsST81aDxrKRka8aYzte8pocax5`。

## 再ビルド手順（`crates/entei-freenet-handle-contract/src/lib.rs` を変更したら必須）

```bash
# 1. コントラクトのテスト
cargo test --manifest-path crates/entei-freenet-handle-contract/Cargo.toml

# 2. WASM をビルド（--release 必須。debug WASM はノードの PUT が拒否する）
#    `cargo build` ではなく `cargo rustc --crate-type cdylib` を使う:
#    crate-type に cdylib を書くと、この crate の rlib がハッシュ無しの名前で
#    出力され、src-tauri のビルドと衝突する（Cargo.toml の [lib] のコメント参照）。
cargo rustc --target wasm32-unknown-unknown --release --crate-type cdylib \
  --manifest-path crates/entei-freenet-handle-contract/Cargo.toml

# 3. 同梱用に差し替え
cp target/wasm32-unknown-unknown/release/entei_freenet_handle_contract.wasm \
   crates/entei-freenet-handle-contract/wasm/entei_handle_contract.wasm

# 4. 検証（src-tauri のテストが node の導出と比較する）
cargo test --manifest-path src-tauri/Cargo.toml --lib freenet_node
```

## 注意

- `fdev build` の出力は使わない（8 バイトのバージョン + 32 バイトのハッシュヘッダが
  付くため、`include_bytes!` で埋め込むと wasmtime が拒否する）。
- この crate は `default-features = false` で `src-tauri` にリンクされる
  （`#[contract]` の 4 つの `#[no_mangle]` シンボルがタイムライン／プロフィールと
  衝突するため。`Cargo.toml` の `[lib]` コメント参照）。
- このディレクトリの WASM を差し替えると**全ハンドルの instance id が変わる**。
  旧キーの claim は新キーでは読めない（未 claim 扱いになる）。
- 署名と instance id 導出は **Rust 側だけ**（`freenet_handle_sign_claim` /
  `freenet_handle_sign_release` / `freenet_handle_instance_id`）。
  WebSocket の GET/PUT/UPDATE は Web 層の `freenet-handle.ts` が行う
  （profile と同じ分担: Rust は署名のみ、WS クライアントは JS に1実装）。

## retired（2026-12 cap 統一前のローテーション）

旧世代（decompressed cap 512 MiB 時代）:
- 例: `yosiakefas` → `DYzwu5xFW7oRAfFJJmzRB3ZWhYcZyn6CpELnsmtuN9jJ`

`src-tauri` の `RETIRED_NON_TIMELINE_CONTRACT_IDS` に同じ値を列挙している（自動移行なし）。
