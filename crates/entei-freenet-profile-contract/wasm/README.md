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
  レコード ID のリスト。**1つの state 内では空要素・重複を拒否**するが、
  **バージョン間で前方一致（追記のみ）を要求しない**: 新しい version は短い `history` や
  空 `[]` でも受理される（GET 失敗や空 history でプロフィールが永久更新不能になる
  ロックを根絶するため）。**件数上限・1件サイズ上限は無し**。
  上限は保存時（圧縮後）`MAX_STATE_BYTES = 50 MiB`（Freenet 本体の `MAX_STATE_SIZE`）
  と展開後 JSON `MAX_DECOMPRESSED_BYTES = 128 MiB`（bomb guard）。
  **超過は fail-closed で拒否（消さない）**。
- `avatar` / `avatar_mime`: `avatar = None` は `avatar_mime == ""` のみ許可。
  `avatar = Some("")` は不正。`avatar = Some(b64)` は `avatar_mime` が
  `image/webp` / `image/png` / `image/jpeg` のいずれか、base64 は厳密（非正準拒否）、
  デコード後は 1〜64 KiB（`MAX_AVATAR_BYTES`）を要求。
  契約と同じ検証・デコードは公開関数 `decode_and_validate_avatar` /
  `decode_and_validate_profile_state` で行える。
- 更新規則: version が小さい replay は拒否、同じ version は内容が完全一致なら冪等 no-op
  として受理（EB1 に正準化）、内容が異なる fork は拒否、より大きい version は受理。
- 保存形式は `b"EB1"`（3バイトマジック）+ brotli(JSON)。圧縮は決定的
  （quality `5` / lgwin `22` / 単一スレッド / タイムスタンプ・乱数なし）。
  旧形式の非圧縮 JSON も読める（更新は常に EB1 を書き、no-op 更新でも legacy
  state は EB1 に正準化する）。署名 payload/domain は不変。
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

### このコミット済み WASM の固定値（Wave 1C: history ロック撤廃 + avatar 検証厳密化）

テスト `the_wasm_artifact_derives_the_documented_instance_id_for_the_test_author`
（`tests/profile.rs`）が以下をピン留めしている:

- WASM bytes: `1552718`
- WASM sha256: `ed860cc2874d553bedf8014f520a3183b35092e1ec13648ae12e34528d758e90`
- code hash (hex): `0a620937cecafb0ff7c3cfd344d30a5432b5068e878c19614ea065ae30e4b821`
- code hash (base58, params 無しのコード id): `hXnGfoLPtZrThBgGURWatVFGz7Xpahpjk11J3Xv1Q96`
- instance id（テスト author: seed `[0x11; 32]` の identity id
  `54xxZoR6F27WvmkYbrUfBnMLFstptYYfwkieB3eQCtN4`）:
  `GqhfSvU74g8cgEXkEV9jyYbtPtK8BptPoeFpS4HZNvib`
- instance id（parameters = `0x00..0x1f` の 32 バイト）:
  `CiyZMqEdRw88wrBSs8Hvc6UPf7dEoGA1ZzaJq9LwKWR2`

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

## retired（ローテーション履歴）

- **Wave 1C 直前（History + presence 統合版）**:
  - code hash (hex): `6f92e6dd5bfdc8e4b440218f116b04309ce4db9553840306fbe3412b1f3ca591`
  - code hash (base58): `8WYBAF7sqnj3UxoL6uhd1UBPVVWH12WLcFJKAVUUGqLU`
  - 例: parameters = `0x00..0x1f` → `29W7r7aRM3yc5UvSNDQkSUZaJ8H6FMVdWDkAacPyMLfK`、
    SEED_A (`[0x11; 32]`) → `DpDv8WSNrLWD4kKRmZKnmPt5ZThtEmMQ53sGbZhP5bud`

旧世代（decompressed cap 512 MiB 時代）:
- code hash (hex): `9a4113cce58426552452bf7e6b9e76a48fb7733b23a3bd778665c443328e845e`
- code hash (base58): `BP9LjQ1HFc8Xms9HjabPP4SUGpphJVoaySgSNkhAi4jw`
- 例: parameters = `0x00..0x1f` → `Cz5t5Pt4BnAaCtBRSoEMc35NJ2xYxtmZi6aZ6Xb2kTTC`、
  SEED_A の identity → `GU5MujsfWHc7DWJMTsfKAta5qKYQ2JRqzAQSkjKJKgwK`

旧々世代（512 MiB cap 時代）は `src-tauri` の `RETIRED_NON_TIMELINE_CONTRACT_IDS` に
列挙済み（自動移行なし）。**Wave 1C の retired エントリ（旧 History + presence 統合版）
はこの時点では `src-tauri` の同リストへ未同期**であり、Wave 2 でリスト同期と
旧プロフィールの自動移行（旧契約の読み出し → 新契約へ再公開）を配線予定。
