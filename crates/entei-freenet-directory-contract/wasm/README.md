# 同梱コントラクト WASM（`entei_directory_contract.wasm`）

**案内板（directory）コントラクト。** ネットワーク上に**ただ1つの固定インスタンス**
（`parameters` は空のみ）として存在し、タイムライン契約・シャード一覧・`presence`
コントラクトの code hash を指す。将来の設計変更はこの state を更新するだけで全員に届く。

設計: `docs/FREENET_ACTIVITY_AND_DECAY.md` §0・§2・§6。

## 状態とルール

```json
{
  "schema_version": 1,
  "version": 1,
  "timeline": { "default": "<id>", "shards": ["<id>"], "retired": ["<id>"] },
  "presence": { "code": "<base58 code hash>" },
  "updated_at": 0,
  "pubkey": "<hex VerifyingKeySet>",
  "sig": "<hex SignatureSet>"
}
```

- 書き手は**1人だけ**。`pubkey` の identity id
  （`base58(key_set_id(b"entei identity v1", keys))`）がクレート定数
  `DIRECTORY_OWNER_ID` と一致しなければ `validate_state` / `update_state` が拒否する。
  秘密鍵は一切保存しない（`pubkey` のみ）。
- `DIRECTORY_OWNER_ID` は**仮のプレースホルダ**。現在はテスト用 seed `[0x11; 32]` の
  identity id `54xxZoR6F27WvmkYbrUfBnMLFstptYYfwkieB3eQCtN4` をピンしている
  （秘密鍵はリポジトリのどこにも無い）。あとで GoRakuDo の公開鍵の identity id に
  差し替える。差し替えると WASM の code hash が変わり、**instance id も回転する**。
- `parameters` は空のみ許可（非空は validate で Invalid、update で InvalidState）。
- `version` は単調 LWW（profile と同じく**厳密増加**のみ受理。同値・減少は拒否）。
  何も含まない update は no-op で既存バイト列をそのまま返す。
- 上限（fail-closed）: state シリアライズ 16 KiB（`MAX_STATE_BYTES`）、
  `shards`/`retired` 各 64 件（`MAX_TIMELINE_IDS`）、id 文字列は各 128 B
  （`MAX_ID_BYTES`）かつ base58 文字のみ。
- 署名 domain は `b"entei directory v1"`、Ed25519、`verify_exact`。
  payload は `directory_signing_payload`（長さ前置:
  `default`, `shards` 各要素, `retired` 各要素, `presence.code`, `version`, `updated_at`）。
- 初期 state は `null`（未 publish）で valid。

## キーの導出と固定値

- code hash: `F4Z5Zh5WpeLZL8M8q3cRXJ7ojhSy5ageDo7jwCY7LioM`
- **root instance id（parameters 空）**: `73UK5aMA1oQMzhZCPD7nna7Dd1xtJqhoVXTQAQZZRzsz`
  - 導出: `base58(BLAKE3(code_hash ‖ parameters))`、parameters は空。
  - Rust 側実装: `crates/entei-freenet-directory-contract/src/lib.rs` の
    `directory_instance_id(code_hash, &[])`。
  - テスト `the_wasm_artifact_derives_the_documented_root_instance_id` が
    この固定値と WASM をピン留めしている。
- `presence.code` に載せる presence コントラクトの code hash は
  `Bz7At2r6CrKNUwEmVrnd3eVeBzFxwuR8n9DHvAv9nUGH`
  （`crates/entei-freenet-presence-contract/wasm/README.md` 参照。presence は
  author ごとに parameters が違うため instance id ではなく code hash を指す）。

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
