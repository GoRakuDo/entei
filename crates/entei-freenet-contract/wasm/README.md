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
DYJfGQ7sronPMfHedpuiZxMqUAZ7cMU8pXL3oRSiDNPk
```

（v3 + fail-closed 修正: `normalize_posts` / `normalize_likes` の静かな切り捨てを廃止し、
`MAX_POSTS` / `MAX_LIKE_SETS` / `MAX_LIKES_PER_SET` (200) 超過は fail-closed で
更新拒否（既存 state 保持）。加えて state / delta の 512 KiB (`MAX_STATE_BYTES`)
超過も fail-closed 拒否。**parameters をシャード番号として受理**するようになった
（空 = デフォルトシャード。契約キーは `code hash + parameters` で導出されるため、
シャード番号ごとに別インスタンス id になり、同じコードのまま 200 × N 件を扱える）。
これらは WASM バイト列を変えるので旧 v3 キー
`E6ZhdbNVqbiRHgV77hxgo8jS49WNNB7SCQ147P9mXyoJ` は retired。v2 の
`CLjrNoEsQjCZTwnxDVk8iArfBhCCxxP4yXW9ydUEQbPi`、v1 の
`97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C`、旧
`2CPEvAEPAWFLcwFEyFynbLZB741qSPnUUugjghXbQLby` /
`E9wbp7DrGjqxeGpz1VkkWxbe6C6etdTUqAxiCYeQ9mHu` も retired として起動時に purge される。
ただし `E6Zh…` は web 側の自動移行が旧 state を読めるよう、現状
`RETIRED_TIMELINE_CONTRACT_IDS` に追加していない（ノードに残置中）。
移行完了を確認してから purge 追加を判断すること。

デフォルトシャード（parameters = 空）の instance id が上のキー。シャード例:

- parameters `"0"` → `GT7nQ346HtYWmco6G6wGXbHt6d6t4jhBtusn8LnicqJG`
- parameters `"1"` → `2cwE99ySSsdKpGc3WYVFwe3LtVBRH3CDZ4rmMCEnrrmZ`
- code hash (hex): `a135ee1ec69c5f47f792267c575c046eb3a3008eb6af4e57bfea39269cc3d8e8`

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
