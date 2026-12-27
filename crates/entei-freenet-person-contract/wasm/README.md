# 同梱コントラクト WASM（`entei_person_contract.wasm`）

**1人（1アカウント）= 1つのコントラクト（人の箱）** を表す契約。
`parameters` は持ち主の 32 バイト identity id（`key_set_id(b"entei identity v1", keys)`）で、
`instance id = base58(BLAKE3(code_hash ‖ parameters))`。1 identity につき1インスタンス。

その人のデータを1つの state に全部内包する:
暗号化済み identity バックアップ、プロフィール、いいね一覧、全投稿（返信含む）、
現在の `@handle`、任意の Discord id。公開タイムライン v3 は発見用ミラーとして残す。

設計: `docs/FREENET_SOCIAL_TIMELINE.md` §10.16。

## 状態とルール

```json
{
  "bundle_version": 3,
  "updated_at": 1730000000000,
  "handle": "@yosia",
  "discord_id": "80351110224678912",
  "identity_backup": "<base64 | null>",
  "profile": {
    "display_name": "Yosia",
    "bio": "...",
    "avatar": "<base64 | null>",
    "avatar_mime": "image/webp"
  },
  "likes": { "liked_post_ids": ["<64 lowercase hex>"] },
  "posts": [{
    "id": "<64 lowercase hex>",
    "author": "<base58 identity id>",
    "handle": "@yosia",
    "message": "...",
    "created_at": 1730000000000,
    "parent": null,
    "pubkey": "<hex VerifyingKeySet>",
    "sig": "<hex SignatureSet>"
  }],
  "pubkey": "<hex VerifyingKeySet>",
  "sig": "<hex SignatureSet>"
}
```

- **単一 `bundle_version` の全体置換（LWW）**: 部分更新は現在 state を読んでマージ→
  新しい `bundle_version` で箱ごと再署名する。セクション別 version や差分機構は持たない。
  - 未 publish → 任意の有効 state を受理（先着）。
  - 同一 state の再送 → no-op。
  - それ以外は `bundle_version` が厳密に増加した時だけ受理。同 version 別内容・古い version の
    replay は拒否。
- **owner 束縛**: `pubkey` は canonical `VerifyingKeySet`、`parameters ==
  key_set_id(b"entei identity v1", keys)` の 32 バイト。他人の鍵では有効な state を作れない。
- **署名**: domain `b"entei person bundle v1"`、Ed25519、`verify_exact`。payload は箱全体
  （全セクション + `bundle_version` + `updated_at`）を長さ前置で連結。`pubkey` は payload に
  含めない（instance 束縛で担保）。詳細は `src/lib.rs` の `bundle_signing_payload`。
- **上限（fail-closed）**: `handle<=64B` / `display_name<=64B` / `bio<=360B` /
  `avatar<=64KiB`（base64 text <= `MAX_AVATAR_B64_BYTES`、`avatar_mime` は `None` の時は空、
  `Some` の時は `image/webp` | `image/png` | `image/jpeg` の allowlist のみ）/ `avatar_mime<=64B` /
  `discord_id<=32B`（空可）/ `identity_backup` base64 text <= 8KiB / `likes<=200`（各 64
  小文字 hex、**厳密昇順＝ソート済み・重複なし**）/ `posts<=200`（`id` は一意、`author` は
  owner の identity id と一致、`message<=360B`、`parent` は空 or 64 hex で自己参照不可、
  `pubkey` は canonical `VerifyingKeySet` かつ author を導出、`sig` は canonical
  `SignatureSet`、`pubkey<=128` hex、`sig<=512` hex）/ `pubkey<=128` hex / `sig<=512` hex /
  `version>=1`。保存時（圧縮後）の生バイトは `MAX_STATE_BYTES`（50 MiB）、
  展開後 JSON は `MAX_DECOMPRESSED_BYTES`（128 MiB、bomb guard）を超えたら拒否
  （signer が使う `bundle_fields_are_valid` も同じ JSON 長を見る）。
- 保存形式は `b"EB1"`（3バイトマジック）+ brotli(JSON)（品質 `5` / lgwin `22` の
  決定的圧縮）。旧形式の非圧縮 JSON も読め、更新は常に EB1 を書く（no-op 更新でも
  legacy state は EB1 に正準化する）。署名 payload/domain は不変。
- `initial_state.json` は `null`（未 publish）。

## キーの導出と固定値

- instance id = `base58(BLAKE3(code_hash ‖ parameters))`（parameters = identity id 32B）
- 導出は Rust 側に 1 実装: `crates/entei-freenet-person-contract/src/lib.rs` の
  `person_instance_id`
- ノード自身の導出（`ContractInstanceId::from_params_and_code`）と同じ式。

このコミット済み WASM の固定値（`tests/person.rs` の
`the_committed_wasm_code_hash_and_instance_id_are_pinned` にピン留め）:

- WASM bytes: `1579218`
- code hash (hex): `b04c0a27d11ed7842e6415236d26756dfccd30cde11a02e7b555cb39b72b6c40`
- code hash (base58, params 無しのコード id): `CsC1GjH15ACz34yvXDGqTNPtXZnvPiqwwmeCfujAcpwZ`
- instance id（parameters = `0x00..0x1f` の 32 バイト）:
  `4PbSceXCUThwECdcyxaHPdNJfoxSLHD5F8XNyJwp9J1E`
- instance id（parameters = `0x33` × 32）:
  `vgoonTeUkppk23rJBcHXTJTu86grq21VU1aV6dRcPh4`

**WASM を再ビルドすると全員の person instance id が変わる**（`code_hash` が変わるため）。
既存の箱は新キーでは読めない。

## 再ビルド手順（`crates/entei-freenet-person-contract/src/lib.rs` を変更したら必須）

```bash
# 1. コントラクトのテスト
cargo test --manifest-path crates/entei-freenet-person-contract/Cargo.toml

# 2. WASM をビルド（--release 必須。debug WASM はノードの PUT が拒否する）
#    `cargo build` ではなく `cargo rustc --crate-type cdylib` を使う:
#    crate-type に cdylib を書くと、この crate の rlib がハッシュ無しの名前で
#    出力され、src-tauri のビルドと衝突する（Cargo.toml の [lib] のコメント参照）。
cargo rustc --target wasm32-unknown-unknown --release --crate-type cdylib \
  --manifest-path crates/entei-freenet-person-contract/Cargo.toml

# 3. 同梱用に差し替え
cp target/wasm32-unknown-unknown/release/entei_freenet_person_contract.wasm \
   crates/entei-freenet-person-contract/wasm/entei_person_contract.wasm

# 4. 検証（code hash / instance id のピン値が変わるので、落ちた値を新しい固定値にする）
cargo test --manifest-path crates/entei-freenet-person-contract/Cargo.toml
```

## 注意

- `fdev build` の出力は使わない（8 バイトのバージョン + 32 バイトのハッシュヘッダが付き、
  `include_bytes!` で埋め込むと wasmtime が拒否する。テストが `\0asm` マジックを検証）。
- この crate は `src-tauri` から `default-features = false` でリンクされる想定
  （`#[contract]` の 4 つの `#[no_mangle]` シンボルが他コントラクトと衝突するため）。
  署名 payload と上限は `default-features = false` でも使える。
- `fdev get-contract-id --code …` は parameters 無しのコード id を出すので、person の
  instance id には使えない（`person_instance_id` を使う）。

## retired（2026-12 cap 統一前のローテーション）

旧世代（decompressed cap 512 MiB 時代）:
- code hash (hex): `8cc78e4f87657ce85e537c86a6d6f861997cefe953cf8e023a0c73f045956b39`
- code hash (base58): `AUYZpp7SSoE1UBg3mU54BTs4u7ffHh8mmXc2hFDBcZov`
- 例: parameters = `0x00..0x1f` → `45vLbwtC3MrVg1576iS26JQquxQNgWkRtCeTn2wUqTpm`、
  parameters = `0x33` × 32 → `8hJS6cPgCnSWgHmsj9m3i2To8UgypkRtm1Aknb5yhuuZ`

`src-tauri` の `RETIRED_NON_TIMELINE_CONTRACT_IDS` に同じ値を列挙している（自動移行なし）。
