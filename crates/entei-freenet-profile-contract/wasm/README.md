# 同梱コントラクト WASM（`entei_profile_contract.wasm`）

アプリ（`src-tauri`）は起動時に、**その端末の identity** のプロフィールコントラクトを
自分の Freenet ノードへ PUT し、プロフィール契約を常にホストした状態でクライアント API を開く。
`src-tauri/build.rs` がこのファイルを `OUT_DIR` へコピーし、`freenet_node.rs` が
`include_bytes!` で埋め込む。

設計: `docs/FREENET_DAILY_TIMELINE.md`（UserProfile 契約 = プロフィール + presence + History）。

## 状態の追加フィールド

- `updated_at`（`#[serde(default)]`）: クライアント時刻 ms。**presence の最終活動時刻を兼ねる**
  （別途 presence 契約は使わない）。署名対象。
- `history`（`#[serde(default)]`, `Vec<String>`）: その人の投稿・いいね・コメントの
  レコード ID の追記専用リスト。更新は既存の前方一致（追記のみ）で、削除・並べ替え・
  重複は拒否。上限は `MAX_HISTORY_ENTRIES = 2000` 件、1 件 `MAX_HISTORY_ENTRY_BYTES = 128` B、
  合計 `MAX_HISTORY_BYTES = 256 KiB`。**上限超過は fail-closed で拒否（消さない）**。
  署名 payload には空でない時だけ末尾に `u32be count || 各 id 長さ前置` が付く
  （空の時は旧 payload とバイト同一なので旧 state の署名も有効なまま）。

## なぜ git に入れているのか

Freenet の contract instance id は **`base58(BLAKE3(code_hash ‖ parameters))`** で決まる。
`code_hash` はこの WASM のバイト列のハッシュ、`parameters` は持ち主の 32 バイト
identity id なので、**instance id は利用者ごとに違う**。それでも WASM 自体は
バイナリに埋め込む必要があるため、追跡対象のこのディレクトリに置いている。

> ディレクトリ名が `wasm/` なのは、リポジトリ全体の `.gitignore` が `dist/` を
> 無視しており、そこに置くとアーティファクトが git に入らないため。

## キーの導出と固定値

タイムラインのコントラクトと違い、**単一の公開キーは存在しない**。

- instance id = `base58(BLAKE3(code_hash ‖ parameters))`（parameters = identity id 32B）
- 導出は Rust 側に 1 実装だけ置く:
  - `crates/entei-freenet-profile-contract/src/lib.rs` の `profile_instance_id`
  - `src-tauri/src/freenet_node.rs` の `profile_contract_id`（埋め込み WASM の
    code hash と組み合わせて呼ぶ）→ IPC `freenet_profile_contract_id`
- ノード自身の導出（`ContractInstanceId::from_params_and_code`）と一致することを
  `src-tauri` のテストが検証している。固定値は
  `the_profile_instance_id_matches_the_nodes_own_derivation` にピン留めしてある
  （parameters = `0x00..0x1f` の 32 バイト）。

### このコミット済み WASM の固定値（History + presence 統合版）

テスト `the_wasm_artifact_derives_the_documented_instance_id_for_the_test_author`
（`tests/profile.rs`）が以下をピン留めしている:

- WASM bytes: `388914`
- code hash (hex): `f6db67501ffdd3705bf8de486fe67f1317b913f2ac922feb96b80d94f10404f2`
- code hash (base58, params 無しのコード id): `HcdLSsHwUicKZ1YPZqhUAhTVprcPaurCmm22eiWvZ2tH`
- instance id（テスト author: seed `[0x11; 32]` の identity id
  `54xxZoR6F27WvmkYbrUfBnMLFstptYYfwkieB3eQCtN4`）:
  `CqrbNzinpahD1BpM4QFvREFcvF7xDzxShxeNmjTvdjuj`
- instance id（parameters = `0x00..0x1f` の 32 バイト）:
  `2Jp3md2fSfs6rqFgaSQv3uNNVQUyazDcHcR5PdXehdes`

**WASM を再ビルドすると全員の instance id が変わる**（`code_hash` が変わるため）。
既存のプロフィールは新キーでは読めない。

## 再ビルド手順（`crates/entei-freenet-profile-contract/src/lib.rs` を変更したら必須）

```bash
# 1. コントラクトのテスト
cargo test --manifest-path crates/entei-freenet-profile-contract/Cargo.toml

# 2. WASM をビルド（--release 必須。debug WASM はノードの PUT が拒否する）
#    `cargo build` ではなく `cargo rustc --crate-type cdylib` を使う:
#    crate-type に cdylib を書くと、この crate の rlib がハッシュ無しの名前で
#    出力され、src-tauri のビルドと衝突する（Cargo.toml の [lib] のコメント参照）。
cargo rustc --target wasm32-unknown-unknown --release --crate-type cdylib \
  --manifest-path crates/entei-freenet-profile-contract/Cargo.toml

# 3. 同梱用に差し替え
cp target/wasm32-unknown-unknown/release/entei_freenet_profile_contract.wasm \
   crates/entei-freenet-profile-contract/wasm/entei_profile_contract.wasm

# 4. 検証（src-tauri 側のピン値が変わるので、落ちた値を新しい固定値にする）
cargo test --manifest-path src-tauri/Cargo.toml --lib freenet_node
```

## 注意

- `fdev build` の出力は使わない。あれは WASM の前に 8 バイトのバージョン +
  32 バイトのハッシュヘッダを付けるため、`include_bytes!` で埋め込むと wasmtime が
  opaque なエラーで拒否する（テストが `\0asm` マジックを検証している）。
- `fdev get-contract-id --code …` は **parameters 無し**のコード id を出すので、
  プロフィールの instance id には使えない（`freenet_profile_contract_id` を使う）。
- この crate は `default-features = false` で `src-tauri` にリンクされる。
  `#[contract]` は `validate_state` / `update_state` / `summarize_state` /
  `get_state_delta` という固定名の `#[no_mangle]` を 4 つ輸出するので、
  タイムラインのコントラクトと同時に ABI 有効でリンクすると `LNK2005` になる。
- このディレクトリの WASM を差し替えると**プロフィールの instance id が全員分変わる**。
  旧キーのプロフィールは新キーでは読めない（未取得扱いになり、署名済み `handle` 表示へ
  フォールバックする）。
