# 同梱コントラクト WASM（`entei_freenet_contract.wasm`）

アプリ（`src-tauri`）は起動時にこのファイルを自分の Freenet ノードへ PUT し、
タイムラインのチャンクコントラクトをホストする。`src-tauri/build.rs` がこの
ファイルを `OUT_DIR` へコピーし、`freenet_node.rs` が `include_bytes!` で埋め込む。

## この契約の形（タイムライン・チャンク契約・`docs/FREENET_DAILY_TIMELINE.md`）

- **1チャンク1契約（UTC 開始時刻ラベル）**。`parameters` は
  `"YYYY-MM-DD HH:MM:SS.MS"` 形式のラベル（23 バイト ASCII、区切りは**スペースのみ**、
  例: `"2026-12-26 00:00:00.000"`。`T` 区切りは拒否）。
  **ラベル形式は `^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$` の体裁
  チェックのみ**（全ラベル受理はせず、暦日の妥当性チェックもしない）。不正な
  parameters は `validate_state` → `Invalid`、`update_state` → `InvalidUpdate`
  で fail-closed。**シャードは無い**。別ラベルは同じ WASM から別インスタンス
  id になる。
- 日ごとの**チャンク一覧**は別の小契約 **Board 契約**（後で追加）が持つ。Board
  に載るのはこのチャンクのラベル文字列。この契約自身は Board を知らない。
- **state の保存形式（EB2 / brotli ブロック）**: 保存バイト = `b"EB2"`（3 バイトマジック）
  ＋ `u32be block_count` ＋ ブロック列。1 ブロック = `u8 tag ‖ u32be payload_len ‖ payload`
  （`tag=1` は `TimelineState` JSON の brotli q5/lgwin22 ストリーム、`tag=0` は
  旧 JSON 移行用の非圧縮 JSON）。
  - **契約は一切圧縮しない**。圧縮は Tauri プラグイン側（ネイティブ Rust、全コアで
    `std::thread` 並列）が行い、クライアントは記録を ~200 KB JSON ごとのブロックに
    分割して brotli q5 で並列圧縮し、`EB2` ブロック列を delta として送る
    （`freenet_timeline_delta_encode`）。契約 WASM は wasmtime のスレッド無効下で
    動くため、圧縮コードを持たない。
  - 契約はブロックを**展開して検証**（署名・重複 id・schema）し、**そのまま
    (verbatim) 追記**する。既存ブロックは再圧縮しないので、更新コストは
    「全ブロック展開 + 検証」で圧縮サイズに依存しない。
  - 展開失敗・上限超過・未知マジックは `Invalid` / `InvalidState` / `InvalidDelta`
    で fail-closed。**旧 EB1**（`b"EB1"` + 単一 brotli JSON）はその本体を 1 個の
    `tag=1` ブロックとしてそのまま引き継ぎ、次回書き込みで EB2 に昇格する。
    **旧非圧縮 JSON**（先頭非空白が `{` または `null`、`null` は空 state）も
    読め、次回書き込みで `tag=0` ブロックとして保持する。出力は常に EB2。
- **state の中身**:
  `{"schema_version":1,"records":[...]}`
  - record = `id / kind(post|reply|like|delete|purge) / author / name / handle /
    message / created_at / parent / reply_to_copy / pubkey / sig`
  - `post`: `parent` なし、`reply_to_copy` なし。
  - `reply`: `parent` = 親レコード id（64 lowercase hex）、`reply_to_copy` 必須
    （親のスナップショット `{id, author, name, handle, message, created_at}`）。
    `reply_to_copy.id == parent` は契約が強制（不一致は Invalid）。それ以外の
    フィールドは形のみ検証し、親の実物照合はしない。
  - `like`: `parent` = 対象 id、`message` は固定文字列 `"like"`（署名対象）、
    `reply_to_copy` なし。
  - `delete`: `parent` = 削除対象 id、`message` は固定文字列 `"delete"`、
    `reply_to_copy` なし。削除の意味は**記録集合に対する順序非依存の純関数**:
    対象が state に存在し、削除者の `author` が対象の author でもオーナー
    `OWNER_AUTHOR_ID`（`63iTh6HKfjp9i2XFbmKauPLzU2wyFEQuEGYb4EDvygyr`）でもない
    **不正マーカーは捨てる**（更新を拒否しない — 到着順依存と第三者による
    事前ブロックを排除）。対象未着のマーカーは保留し、対象到着時に再評価する
    （正当 → 対象を消す / 不正 → マーカーを捨てる。どちらの到着順でも同じ状態に
    収束）。対象は**いずれかの正当なマーカー**があれば消える（last-write-wins ではない）。
    未知 id・削除済み id への delete は冪等。`delete` マーカー自体は常に live
    （削除対象が `delete` マーカーでもそれを消さない — マーカーを消すと再生時に
    対象が復活して順序非依存にならない）。
    **削除は論理トゥームストーン**: 削除済みレコードは全読み取り経路から隠されるが、
    保存バイトが消えるのはそのブロックの生きた記録が 0 になったときだけ（混在
    ブロックは再圧縮できないためバイトは残る）。
  - `purge`: `parent` = `delete` マーカー id、`message` は固定文字列 `"purge"`、
    `reply_to_copy` なし。`purge` は対象の `delete` マーカーを**ライブビューから
    消す**（全端末が「マーカーを落とす」ことを state 自体から学べる）が、`purge`
    レコード自身は live のまま残る。認可は対象 `delete` の `author` または
    `OWNER_AUTHOR_ID` のみ。第三者の `purge` や既存の非 `delete` レコードを指す
    `purge` は**捨てる**（更新は拒否しない）。対象マーカー未着の `purge` は保留し、
    マーカー到着時に評価する（到着順非依存）。対象マーカーが消えてもその
    `delete` の対象レコードは削除されたまま（`delete` の評価はそのまま適用される）。
    パージ済みマーカーのブロックは state に保持する（混在ブロックに残る対象の
    生バイトを復活させないため。読み取り経路からは隠れる）。**既知の限界**:
    古い端末が `delete` マーカーをまだ保持していて後から再マージするとマーカーが
    再び現れるが、ライブな `purge` が再び落とす（収束する）。
  - `id` 導出: 署名対象の全フィールド（kind, author, name, handle, message,
    created_at, parent, reply_to_copy）で作るペイロードを
    `hex(blake3("entei timeline record id v3" ‖ payload))`（64 lowercase hex）。
    全署名対象フィールドが id にコミットされるので衝突・分岐不可。`kind` に
    `delete` が加わり、署名ドメイン・id ドメイン・digest ドメインは v3 に更新された。
- **署名検証**: 全レコードが `author` の鍵で `RECORD_DOMAIN = b"entei timeline
  record v3"` により署名検証される（署名ペイロードは id を除く全署名対象
  フィールド。id はそのペイロードのハッシュ）。`author = base58(key_set_id(b"entei identity
  v1", keys))` を `pubkey` から再計算して一致を要求。`name`/`handle` は署名対象の
  表示フィールドだが、プロフィールとの一致までは求めない（クライアントが
  UserProfile を参照する）。`reply_to_copy` も署名対象（改ざん不可）。
- **上限はバイト上限のみ**: **件数上限の cap は無い**。
  - **保存（圧縮後）上限** `MAX_STATE_BYTES = 10 * 1024 * 1024`（10 MiB、
    この契約の運用上限。Freenet 天井より意図的に低い）。EB2 の state/delta
    入力と merge 後の圧縮結果がこれを超えたら fail-closed 拒否（切り捨てなし、
    既存 state 保持）。圧縮後の上限なので 10MiB を超える JSON 内容も入る。
    `absorb_delta` 内は JSON 長による安価な上限判定のみで、brotli 圧縮・
    エンコードは `update_state` 末尾の 1 回だけ。既存 state の Ed25519 再検証は
    行わず、重複 id 検出と `parent:""`→`null` 正規化のみ行う。
  - **展開後上限** `MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024`（128 MiB。
    wasmtime の 256 MiB メモリ上限内に収める。全契約で 128 MiB 統一、directory
    のみ 256 KiB）。ブロック合計の有界展開でデコードし、超過・破損は fail-closed
    拒否（圧縮爆弾対策）。旧非圧縮 JSON 入力は `MAX_STATE_BYTES`（10MiB）で判定。
- **過去/現在の締まりは契約では強制できない**: 決定的な WASM は現在時刻を持てず、
  `parameters` が過去か現在かを判定できない。よって契約は形式・署名・上限のみ
  検証する。**新規トップレベル投稿を現在のチャンク契約にだけ書くのはクライアント
  責務**（返信・いいねは過去チャンク契約への追記を許可）。
- **delta / convergence**: `update_state` は id で重複排除し `(created_at, id)`
  降順に正規化する冪等・可換マージ。同一レコードの replay は no-op（`parent:""`
  と `null` は比較前に正規化）、同じ id を別内容で再利用する delta は
  `InvalidDelta`、delta 内の重複 id は拒否。
  - **EB2 正準ブロック集合**: ブロックは `blake3(encoded block bytes)` 昇順に
    ソートし、同一バイトは重複排除。空ブロックおよび生きた記録が 0 のブロック
    （削除・不正マーカーで全部落ちた）は state から落とす。no-op 更新は既存の
    state バイトをそのまま返す。同じ delta 集合をどの順で・重複して取り込んでも
    バイト一致に収束する。
    - 既知の限界: ブロック分割は送信側の delta 単位（~200 KB JSON ごと）なので、
      同じ記録集合でも delta の束ね方が違うと論理状態は同じだがブロック境界が
      異なることがある。
    - 既知の限界: 混在ブロック（生きた記録 + 削除済み記録）は再圧縮できないため
      圧縮バイトを保持するが、読み取り経路（`parse_state` /
      `decode_state_canonical`）は常に削除済み記録・パージ済み `delete` マーカー・
      不正マーカーを隠す。生きた記録（と保持対象のパージ済みマーカー）が 0 の
      ブロックは state からも消える。`summarize_state` / `get_state_delta` は
      パージ済み `delete` マーカーも「保持対象」として通知・送信する（マーカーを
      まだ持たない遅れ端末が対象レコードを落とせるようにするため）。
  - `validate_state` は EB2 に対し上記の正準不変条件（ブロック順序・重複なし・
    生きた記録を持つブロックのみ）も強制する。
  - `schema_version != 1` は拒否。`summarize_state` は `(id, digest)` を返し、
    `get_state_delta` は不足または digest 不一致のレコードを含む**ブロックを
    そのまま**返す（契約は圧縮しないため。既知記録が混ざっても replay は no-op）。

旧 `EnteiPost` / `LikeSet` / shard 関連コードは削除済み。

## 現在のキー

```
code hash (hex): 0bf8c045377480667ae0772afce3f16ed2f03639275a0b81b62d2b2ea0938e2d
```

インスタンス id は `code hash + parameters` で決まる（テスト用の例）:

- parameters `"2026-12-26 00:00:00.000"` → `AhPkw5wQaYcmpdS7TDv6YN68VcdmfFf2ZfPZkeXDw8Z7`
- parameters `"2026-12-26 00:00:00.001"` → `64FaFRXQAL1kxPFhZdTpLNAL26bEKTxgzCUey9BJ88dV`
- parameters `"2026-12-27 00:00:00.000"` → `3Hx5zi9gUpmDYEqLcHEac7oT8NEqVaEJP69Pic7S8XY9`

**retired**（旧世代のキー・publish していない途中ビルドを含む）:
`purge` 追加前 EB2 版（`code hash bbca6ea2dd895ce440baec12e089370f2297b3c9cef19d24a12c0492d42df3ba`、
例 `E28QDNsZJdkT6q86YCHMHrqngJDHHdbMd11bYhaSTJa8` / `Hjo17JwTuHsuidqK9ump3yWNMSSLPxwoFMi9jnxnj2hm` /
`HgRqCAkAV3iXC1QJyq9PuJ16dDWCTtzzwNjd5ppFe8jy`）、
削除意味論・共有予算の修正前 EB2 版（`code hash 97305d168639acaf89c6c61c5355dfdc9bf2e83374a073b6d685eb32162d98b8`、例 `88xruWehbXSEKAPik5zBNk8dmyrvP9DNyyPD5GQ3uR1Q` / `Gn4oaGnZFPCb12neRJHXqGmgDAKp16BjeBLZ4D94urd` /
`FJCCaZ1jkYXGuJPh3t1wcRhX7fbwS8gminHqiqwunp6X`）、
EB1 ブロック化以前のチャンク版（`code hash 7b7d8bab09c1c84628830479212a35400ecde7d7e847922482815eda5df6e8f7`、
例 `CUUoN4cYQSFrSUdsLEHFfvEqD91BWT3ogY76Y3FwAmrx` / `2vKH9kmjTow6ae8KvRyQmzkRnfX17fSZuVF8y3nfjM3R` /
`4GaWG4fhN5ppvx6reyF4Gobd4Kzwm3iPCtxWkBkiDavb`）、
初回 EB1 圧縮版（`code hash 4279d244c4b17599e9b79e1d22be2b3439b0e5ea0e1008e23d0e17e270352032`、
例 `22zeSHBjX8ssMApfuhKyuKcwnmHHa2W7XTWLMfc2roK7` / `FLtoUhZVy82BGUpdMPXhaLvcnXhrk39FiEyZqwvZ1q2q` /
`AtscK9Wi9ELMpnYGobsjuqqrTjWRP9EiGwByYRCsBC5C`（旧 T 区切りラベル）、
EB1 圧縮前のチャンクラベル版（`code hash a2ef55950eeaded865018cdb6b3762828650fb348f7127053bc8920d4e30a23f`、
例 `DdzgryQCyjpT4pyZFEVQEvrNWQfCvhE1CeP2GPcZJKdm` / `6xTZ957icjpLXJXcMYR3jJRpFVfw35MwNKQ9piGzJSDo` /
`54pmHYAe2ssBWtAX5SapMQm7wjuS23MZQ5Uui3eTEfn5`）、日付 `"YYYYMMDD"` 版（`code hash 939ba87054a17476f97f1ef669ca5e285b3d016b641875da538d35289a04478c`、
例 `Fx8CB3oE9fudSKwgVrGpb6wEekBf34a8XQu2nFKnQ78G` / `Hgju6KYARDrxbgGMFweTguBFuWogS841sQd1wHmRXMxr` /
`B6JpU7DcTvhvEcVrZ4K4nJZUM9ADoV7yxfMaQM1m5YpE`）、旧 v3 単一タイムライン
`GhEZUH46iFuRVC1qMXrUr9MWaJX33bucazcq9coqoU8j` とそのシャード例
`35ZFQWLV5xKncXm8SZwg4Y88n1zdtTfHCSjCFaUoUYeC` /
`HLptwVeoccCEcVEsQRpv6yuZkPzLRH7rvnBK36xwBvT1`、および旧世代の
`AA18pHL1JrKqnX33t1ttrv8ZKUHgW3CdmJE5iaBjxiN6`、`CW7mD8X23a9LiVLJXBrS2eT7Qd65ASE9HWxTJYgnQkVo`、
`DYJfGQ7sronPMfHedpuiZxMqUAZ7cMU8pXL3oRSiDNPk`、`E6ZhdbNVqbiRHgV77hxgo8jS49WNNB7SCQ147P9mXyoJ`、
`CLjrNoEsQjCZTwnxDVk8iArfBhCCxxP4yXW9ydUEQbPi`、`97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C`、
`2CPEvAEPAWFLcwFEyFynbLZB741qSPnUUugjghXbQLby`、`E9wbp7DrGjqxeGpz1VkkWxbe6C6etdTUqAxiCYeQ9mHu`。

## ピン留めしている箇所

この crate だけでは完結しない。新しいチャンク契約へ切り替える際は、関連する
ピン留め・呼び出し側を**同時に**更新する（本タスクではこの crate のみ変更し、
以下は未更新）:

1. `crates/entei-freenet-contract/wasm/entei_freenet_contract.wasm` — この WASM 自体（更新済み）
2. `src-tauri/src/freenet_node.rs` — タイムライン契約 id（`TIMELINE_CONTRACT_ID` 等）
3. 同上 — テストのピン留め値
4. `apps/web/src/features/timeline/freenet-timeline.ts` — 契約 id 定数・レコード形式・EB2 delta エンコード（`freenet_timeline_delta_encode`）
5. `apps/web/tests/freenet-timeline.test.ts` — 期待値
6. `docs/FREENET_SOCIAL_TIMELINE.md` — 契約仕様の該当節

## 再ビルド手順（`crates/entei-freenet-contract/src/lib.rs` を変更したら必須）

```bash
# 1. コントラクトのテスト
cargo test --manifest-path crates/entei-freenet-contract/Cargo.toml

# 2. WASM をビルド（--release 必須。debug WASM はノードの PUT が拒否する）
#    crate-type は rlib のみなので `cargo rustc --crate-type cdylib` を使う
cargo rustc --target wasm32-unknown-unknown --release --crate-type cdylib \
  --manifest-path crates/entei-freenet-contract/Cargo.toml

# 3. 同梱用に差し替え
cp target/wasm32-unknown-unknown/release/entei_freenet_contract.wasm \
   crates/entei-freenet-contract/wasm/entei_freenet_contract.wasm

# 4. 新しい code hash とチャンクインスタンス id を算出
#    （parameters は文字列ではなくファイルパスを渡す）
printf '2026-12-26 00:00:00.000' > /tmp/params.bin
fdev get-contract-id --code crates/entei-freenet-contract/wasm/entei_freenet_contract.wasm \
  --parameters /tmp/params.bin

# 5. tests/timeline.rs の
#    `the_committed_wasm_code_hash_and_instance_id_are_pinned` とこの README を更新
```

## 注意

- `fdev build` の出力は使わない。あれは WASM の前に 8 バイトのバージョン +
  32 バイトのハッシュヘッダを付けるため、`include_bytes!` で埋め込むと wasmtime が
  opaque なエラーで拒否する（テストが `\0asm` マジックを検証している）。
- このディレクトリの WASM を差し替えると code hash が変わり、全チャンクの
  インスタンス id が変わる。旧キーのデータは切り離される。
- `wasm-fast` プロファイルの成果物を `wasm/` へコピーしてはいけない（別キーになる）。
