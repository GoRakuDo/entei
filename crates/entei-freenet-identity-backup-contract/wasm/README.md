# 同梱コントラクト WASM（`entei_identity_backup_contract.wasm`）

**暗号化した Freenet identity（`identity.json`）を Discord ユーザーID に紐づけて預けるコントラクト。**
`parameters` は正規化した Discord ユーザーID（ASCII 数字のみ・先頭 0 なし、最大 32 バイト）、
`instance id = base58(BLAKE3(code_hash ‖ parameters))` なので、**Discord アカウント1つにつき
インスタンスは1つ**。別端末で Discord サインイン後に同じ instance を GET し、blob を
パスワードで解錠して同じ identity を復元する。

`src-tauri/build.rs` がこのファイルを `OUT_DIR` へコピーし、`freenet_node.rs` が
`include_bytes!` で埋め込む（WASM の code hash から instance id を導出するため、
また Web 層の PUT が契約コードを運ぶために使う）。

## 状態とルール

```json
{
  "owner": "<base58 identity id>",
  "pubkey": "<hex VerifyingKeySet>",
  "sig": "<hex SignatureSet>",
  "blob": "<base64: 暗号化済み identity.json>",
  "version": 1,
  "updated_at": 1730000000000
}
```

- `blob` は既存の `<app_data_dir>/freenet-identity/identity.json`（Argon2id +
  XChaCha20-Poly1305）の生バイトを標準 base64 にしたもの。コントラクトはパスワードも
  シードも見ない（開けるのは所有者のパスワードだけ）。
- **初回 publish**: 未 publish インスタンスには、どれでも有効な署名付き state を受理（先着）。
- **上書き**: 現 `owner` と同一の署名鍵（`owner == base58(key_set_id(b"entei identity v1", keys))`）
  で、かつ `version` が厳密に増加する時だけ受理。同一 state の再送は no-op。
  別 owner の上書き・同一 version で内容が違う state・古い version の replay は拒否。
- 署名 domain は `b"entei identity backup v1"`、Ed25519、`verify_exact`。
  payload = `u32be len(owner) ‖ owner ‖ u32be len(blob) ‖ blob ‖ u64be version ‖ u64be updated_at`。
- 上限: discord id ≤ 32B、owner ≤ 64B、pubkey hex ≤ 128B、sig hex ≤ 512B、
  blob base64 ≤ 8 KiB（`MAX_BLOB_B64_BYTES`）、`version >= 1`。
  保存時（圧縮後）`MAX_STATE_BYTES` = 50 MiB、展開後 JSON `MAX_DECOMPRESSED_BYTES`
  = 128 MiB（bomb guard）。
- 保存形式は `b"EB1"`（3バイトマジック）+ brotli(JSON)（品質 `5` / lgwin `22` の
  決定的圧縮）。旧形式の非圧縮 JSON も読め、更新は常に EB1 を書く（no-op 更新でも
  legacy state は EB1 に正準化する）。署名 payload/domain は不変。
- `parameters`（Discord ユーザーID）は state に含めない。owner は pubkey から自己証明され、
  インスタンスは先着で決まる（同じ署名済み state は別 Discord id のインスタンスにも
  置けるが、それは同じ暗号化 blob を指すだけで他人の identity を開けない）。

## キーの導出と固定値

- instance id = `base58(BLAKE3(code_hash ‖ parameters))`（parameters = Discord ユーザーIDのバイト列）
- 導出は Rust 側に 1 実装だけ置く:
  - `crates/entei-freenet-identity-backup-contract/src/lib.rs` の `identity_backup_instance_id`
  - `src-tauri/src/freenet_node.rs` の `identity_backup_contract_id`（埋め込み WASM の
    code hash と組み合わせて呼ぶ）→ IPC `freenet_identity_backup_instance_id`
- ノード自身の導出（`ContractInstanceId::from_params_and_code`）と一致することを
  `src-tauri` のテストが検証している（固定値: `80351110224678912` →
  `7kJL9RxdN2AzJc7W5aLFT2aErk13FAEEAXu1iyMPchz`）。

**WASM を再ビルドすると全 Discord ユーザーの instance id が変わる**（`code_hash` が変わるため）。
既存のバックアップは新キーでは読めない（未 publish 扱い）。

## 再ビルド手順（`crates/entei-freenet-identity-backup-contract/src/lib.rs` を変更したら必須）

```bash
# 1. コントラクトのテスト
cargo test --manifest-path crates/entei-freenet-identity-backup-contract/Cargo.toml

# 2. WASM をビルド（--release 必須。debug WASM はノードの PUT が拒否する）
#    `cargo build` ではなく `cargo rustc --crate-type cdylib` を使う:
#    crate-type に cdylib を書くと、この crate の rlib がハッシュ無しの名前で
#    出力され、src-tauri のビルドと衝突する（Cargo.toml の [lib] のコメント参照）。
cargo rustc --target wasm32-unknown-unknown --release --crate-type cdylib \
  --manifest-path crates/entei-freenet-identity-backup-contract/Cargo.toml

# 3. 同梱用に差し替え
cp target/wasm32-unknown-unknown/release/entei_freenet_identity_backup_contract.wasm \
   crates/entei-freenet-identity-backup-contract/wasm/entei_identity_backup_contract.wasm

# 4. 検証（src-tauri のテストが node の導出と比較する。ピン値は WASM 再ビルドで更新）
cargo test --manifest-path src-tauri/Cargo.toml --lib freenet_node
```

## 注意

- `fdev build` の出力は使わない（8 バイトのバージョン + 32 バイトのハッシュヘッダが
  付くため、`include_bytes!` で埋め込むと wasmtime が拒否する）。
- この crate は `default-features = false` で `src-tauri` にリンクされる
  （`#[contract]` の 4 つの `#[no_mangle]` シンボルが他コントラクトと衝突するため）。
- 署名と instance id 導出は **Rust 側だけ**（`freenet_identity_backup_sign` /
  `freenet_identity_backup_instance_id` / `freenet_identity_backup_contract_wasm`）。
  WebSocket の GET/PUT/UPDATE は Web 層の `freenet-identity-backup.ts` が行う。

## retired（2026-12 cap 統一前のローテーション）

旧世代（decompressed cap 512 MiB 時代）:
- 例: `80351110224678912` → `CzD9pUQS2kKxsSuC3B87AwSwXKMmKfuBQf968ETyvTnP`

`src-tauri` の `RETIRED_NON_TIMELINE_CONTRACT_IDS` に同じ値を列挙している（自動移行なし）。
