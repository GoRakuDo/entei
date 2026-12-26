# 同梱コントラクト WASM（`entei_presence_contract.wasm`）

**presence コントラクト。** identity ごとに 1 インスタンスの小さな LWW レコード。
案内板（directory）の `presence.code` がこの WASM の code hash を指す。

設計: `docs/FREENET_ACTIVITY_AND_DECAY.md` §2・§6。

## 状態とルール

```json
{
  "schema_version": 1,
  "author": "<base58 identity id>",
  "version": 1,
  "at": 0,
  "pubkey": "<hex VerifyingKeySet>",
  "sig": "<hex SignatureSet>"
}
```

- `parameters` は author の生 32 バイト identity id
  （`key_set_id(b"entei identity v1", keys)`）。長さ 32 以外は拒否。
- owner 束縛: `identity_id(pubkey) == parameters == base58_decode(author)`
  （実装上は `author == base58_encode(parameters)` かつ pubkey の identity id が
  `parameters` と一致）。秘密鍵は保存しない。
- `version` は単調 LWW（**厳密増加**のみ受理。同値・減少は拒否）。
  何も含まない update は no-op で既存バイト列をそのまま返す。
- `at` はクライアント時刻の u64（署名対象）。未来時刻のクランプ等の妥当性判定は
  読み手側の責務で、契約は型のみ保証する。
- 上限（fail-closed）: state シリアライズ 4 KiB（`MAX_STATE_BYTES`）。
- 署名 domain は `b"entei presence v1"`、Ed25519、`verify_exact`。
  payload は `presence_signing_payload`（`u32be len(author) || author || u64be version || u64be at`）。
- 初期 state は `null`（未 publish）で valid。

## キーの導出と固定値

- code hash: `HF2JTR4bbmGWQUnR4mXCvTcLaVbgXd3jqyc2uzJGLgQt`
- instance id は author ごとに違い、`base58(BLAKE3(code_hash ‖ parameters))`
  （parameters = author の生 32 バイト identity id）。
  - Rust 側実装: `crates/entei-freenet-presence-contract/src/lib.rs` の
    `presence_instance_id(code_hash, parameters)`。
  - テスト用 author（seed `[0x11; 32]` の identity id
    `54xxZoR6F27WvmkYbrUfBnMLFstptYYfwkieB3eQCtN4`）の instance id:
    `4GJtXkj24WaavvyVbaeQb8iWzjz8z9wSUqCrV8auLCtE`。
    テスト `the_wasm_artifact_derives_the_documented_instance_id_for_the_test_author`
    がこの値と WASM をピン留めしている。

**WASM を再ビルドすると code hash が変わり、全 author の instance id が回転する**。
既存の presence レコードは新キーでは読めない。

## 再ビルド手順（`src/lib.rs` を変更したら必須）

```bash
# 1. コントラクトのテスト
cargo test --manifest-path crates/entei-freenet-presence-contract/Cargo.toml

# 2. WASM をビルド（--release 必須。debug WASM はノードの PUT が拒否する）
#    `cargo build` ではなく `cargo rustc --crate-type cdylib` を使う:
#    crate-type に cdylib を書くと、この crate の rlib がハッシュ無しの名前で
#    出力され、src-tauri のビルドと衝突する（Cargo.toml の [lib] のコメント参照）。
cargo rustc --target wasm32-unknown-unknown --release --crate-type cdylib \
  --manifest-path crates/entei-freenet-presence-contract/Cargo.toml

# 3. 同梱用に差し替え
cp target/wasm32-unknown-unknown/release/entei_freenet_presence_contract.wasm \
   crates/entei-freenet-presence-contract/wasm/entei_presence_contract.wasm

# 4. テストが落ちるので、上の固定値とテストのピン値を新しい値へ更新する
#    （directory の presence.code も新しい code hash に更新が必要）
```

## 注意

- `fdev build` の出力は使わない（8 バイトのバージョン + 32 バイトのハッシュヘッダが
  付くため、`include_bytes!` で埋め込むと wasmtime が拒否する）。
- この crate は `default-features = false` で `src-tauri` にリンクする
  （`#[contract]` の 4 つの `#[no_mangle]` シンボルが他のコントラクトと衝突するため）。
- 署名 payload は Rust の `presence_signing_payload` が唯一の正典。将来の
  Rust 署名/検証器（`src-tauri`）も必ずこれを共有する。
