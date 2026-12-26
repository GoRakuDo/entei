# 同梱コントラクト WASM（`entei_freenet_contract.wasm`）

アプリ（`src-tauri`）は起動時にこのファイルを自分の Freenet ノードへ PUT し、
ホームのタイムラインコントラクトを常にホストした状態でクライアント API を開く。
`src-tauri/build.rs` がこのファイルを `OUT_DIR` へコピーし、`freenet_node.rs` が
`include_bytes!` で埋め込む。

## なぜ git に入れているのか

Freenet の contract key は **WASM バイト列のハッシュ**（+ parameters）で決まる。
つまり「アプリがホストするコントラクト」と「Web UI が読みに行くコントラクト ID」は、
この 1 ファイルと定数 2 箇所が一致して初めて同じものになる。`target/` は
`.gitignore` されているため、ビルド生成物をそのままでは同梱できず、追跡対象の
このディレクトリに置いている。

> ディレクトリ名が `dist/` ではなく `wasm/` なのは、リポジトリ全体の
> `.gitignore` が Astro のビルド出力用に `dist/` を無視しており、そこに置くと
> アーティファクトが git に入らないため。

## 現在のキー

```
GhEZUH46iFuRVC1qMXrUr9MWaJX33bucazcq9coqoU8j
```

（v3 + `comments_enabled` 任意フィールド: `EnteiPost` に `#[serde(default)]
pub comments_enabled: bool` を追加（docs/FREENET_ACTIVITY_AND_DECAY.md §3）。
**署名 payload には含めない**ので旧 v3 署名はそのまま検証できる。replica 発散防止の
ため `post_wins` の total order と `post_digest` には `comments_enabled` を含める
（値の一致だけ、署名検証はしない）。返信（`parent` 非空）は `comments_enabled ==
false` 必須で `true` は Invalid。さらに `update_state` は 1 つの delta を吸収する
たびに正規化後の状態サイズを再検査し、上限超過の連鎖はループ内で即
`InvalidState`（`post_digest` のドメインタグは `entei post digest v4`）。1 メッセージ
の delta 吸収回数は `MAX_DELTAS_PER_UPDATE` (128、`StateAndDelta` は 2 と数える) が上限で、
超過はループ前のガードで `InvalidDelta`（二次コストの防止）。
これらは WASM バイト列を変えるので前世代のキー
`AA18pHL1JrKqnX33t1ttrv8ZKUHgW3CdmJE5iaBjxiN6`、`CW7mD8X23a9LiVLJXBrS2eT7Qd65ASE9HWxTJYgnQkVo`
（以下いずれも未 publish の途中ビルド）および v3 の
`DYJfGQ7sronPMfHedpuiZxMqUAZ7cMU8pXL3oRSiDNPk` は retired。

前世代: v3 + fail-closed 修正: `normalize_posts` / `normalize_likes` の静かな切り捨てを廃止し、
`MAX_POSTS` / `MAX_LIKE_SETS` / `MAX_LIKES_PER_SET` (200) 超過は fail-closed で
更新拒否（既存 state 保持）。加えて state / delta の 512 KiB (`MAX_STATE_BYTES`)
超過も fail-closed 拒否。**parameters をシャード番号として受理**するようになった
（空 = デフォルトシャード。契約キーは `code hash + parameters` で導出されるため、
シャード番号ごとに別インスタンス id になり、同じコードのまま 200 × N 件を扱える）。
旧 v3 キー `E6ZhdbNVqbiRHgV77hxgo8jS49WNNB7SCQ147P9mXyoJ` も retired。v2 の
`CLjrNoEsQjCZTwnxDVk8iArfBhCCxxP4yXW9ydUEQbPi`、v1 の
`97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C`、旧
`2CPEvAEPAWFLcwFEyFynbLZB741qSPnUUugjghXbQLby` /
`E9wbp7DrGjqxeGpz1VkkWxbe6C6etdTUqAxiCYeQ9mHu` も retired として起動時に purge される。
ただし `E6Zh…` は web 側の自動移行が旧 state を読めるよう、現状
`RETIRED_TIMELINE_CONTRACT_IDS` に追加していない（ノードに残置中）。
移行完了を確認してから purge 追加を判断すること。同じ理由で、直前の `DYJf…` も
web 側の自動移行（旧 state を読めるよう）が済むまでは `RETIRED_TIMELINE_CONTRACT_IDS`
に追加しないこと。なお `AA18…` / `CW7m…` は実装途中のビルドで実契約には publish していない（履歴としてのみ記載）。

デフォルトシャード（parameters = 空）の instance id が上のキー。シャード例:

- parameters `"0"` → `35ZFQWLV5xKncXm8SZwg4Y88n1zdtTfHCSjCFaUoUYeC`
- parameters `"1"` → `HLptwVeoccCEcVEsQRpv6yuZkPzLRH7rvnBK36xwBvT1`
- code hash (hex): `49c699b6f113cd5ce02d269b1f48a01cd294b929a8d0215903fd2b064fb531f5`

ピン留めしている箇所（**すべて同時に更新する**、計 6 箇所 + テスト）:

1. `crates/entei-freenet-contract/wasm/entei_freenet_contract.wasm` — この WASM 自体（`--release` で再ビルドして差し替え）
2. `src-tauri/src/freenet_node.rs` — `TIMELINE_CONTRACT_ID`
3. 同上 — テストのピン留め値（`the_pinned_contract_id_is_valid_base58_and_matches_the_web_layer`）
4. `apps/web/src/features/timeline/freenet-timeline.ts` — `FREENET_TIMELINE_CONTRACT_ID`
5. `apps/web/tests/freenet-timeline.test.ts` — 期待値
6. `docs/FREENET_SOCIAL_TIMELINE.md` — §6.4 と §10.15（この README の「現在のキー」も含む）

## 再ビルド手順（`crates/entei-freenet-contract/src/lib.rs` を変更したら必須）

```bash
# 1. コントラクトのテスト
cargo test --manifest-path crates/entei-freenet-contract/Cargo.toml

# 2. WASM をビルド（--release 必須。debug WASM はノードの PUT が拒否する）
#    crate-type は rlib のみなので `cargo rustc --crate-type cdylib` を使う
#    （src-tauri と共有する target/ の rlib 衝突を避けるため）。
cargo rustc --target wasm32-unknown-unknown --release --crate-type cdylib \
  --manifest-path crates/entei-freenet-contract/Cargo.toml

# 2b. 反復中は速いプロファイルでもよい（フル1分強、出荷は --release のまま）
#     ※ ビルド設定が変わると WASM のバイト列＝コントラクトキーも変わる。
#     wasm-fast の成果物を wasm/ へコピーしてはいけない（別キーになる）。
cargo build --profile wasm-fast --target wasm32-unknown-unknown \
  --manifest-path crates/entei-freenet-contract/Cargo.toml

# 3. 同梱用に差し替え
cp target/wasm32-unknown-unknown/release/entei_freenet_contract.wasm \
   crates/entei-freenet-contract/wasm/entei_freenet_contract.wasm

# 4. 新しいキーを算出
fdev get-contract-id --code crates/entei-freenet-contract/wasm/entei_freenet_contract.wasm

# 5. 上の「ピン留めしている箇所」3 つとこの README のキーを更新

# 6. 検証（src-tauri 側はこのディレクトリのハッシュ == ピン留め id を検証する）
cargo test --manifest-path src-tauri/Cargo.toml --lib freenet_node
```

`cargo test --lib freenet_node` の
`the_embedded_wasm_hashes_to_the_pinned_contract_id` が落ちた場合は、
**WASM と ID のどちらかが古い**。上記 2〜5 をやり直す。

## 注意

- `fdev build` の出力は使わない。あれは WASM の前に 8 バイトのバージョン +
  32 バイトのハッシュヘッダを付けるため、`include_bytes!` で埋め込むと wasmtime が
  opaque なエラーで拒否する（テストが `\0asm` マジックを検証している）。
- このディレクトリの WASM を差し替えると**タイムラインのキーが変わる**。
  既存の投稿は新キーでは読めない（旧キーのデータは切り離される）。
  parameters を変えたシャード契約も、それぞれ別のインスタンス id になる
  （コードは同じなので 1 つの WASM で全シャードをホストできる）。
