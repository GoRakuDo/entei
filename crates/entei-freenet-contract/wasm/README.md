# 同梱コントラクト WASM（`entei_freenet_contract.wasm`）

アプリ（`src-tauri`）は起動時にこのファイルを自分の Freenet ノードへ PUT し、
タイムラインのチャンクコントラクトをホストする。`src-tauri/build.rs` がこの
ファイルを `OUT_DIR` へコピーし、`freenet_node.rs` が `include_bytes!` で埋め込む。

## この契約の形（タイムライン・チャンク契約・`docs/FREENET_DAILY_TIMELINE.md`）

- **1チャンク1契約（UTC 開始時刻ラベル）**。`parameters` は
  `"YYYY-MM-DD HH:MM:SS.mmm"` 形式のラベル（23 バイト ASCII、区切りは**スペースのみ**、
  例: `"2026-12-26 00:00:00.000"`。`T` 区切りは拒否）か、その同一ミリ秒枝番
  形式 `"YYYY-MM-DD HH:MM:SS.mmm-<N>"`（`N` は先頭ゼロなしの `1..=9999` 正整数、
  `-0` / `-01` / `-10000` は拒否）。**Board 契約と完全同一の厳密検証**を行う:
  実在する暦日（うるう年考慮、年 0 拒否）と時刻範囲（`00..=23`, `00..=59`,
  `00..=59`, `000..=999`）。不正な parameters は `validate_state` → `Invalid`、
  `update_state` → `InvalidUpdate` で fail-closed。**シャードは無い**。別ラベルは
  同じ WASM から別インスタンス id になる。
- 日ごとの**チャンク一覧**は別の小契約 **Board 契約**（後で追加）が持つ。Board
  に載るのはこのチャンクのラベル文字列。この契約自身は Board を知らない。
- **state の保存形式（EB2 / brotli ブロック）**: 保存バイト = `b"EB2"`（3 バイトマジック）
  ＋ `u32be block_count` ＋ ブロック列。1 ブロック = `u8 tag ‖ u32be payload_len ‖ payload`
  （`tag=1` は `TimelineState` JSON の brotli q5/lgwin22 ストリーム。`tag=0` は
  旧世代の非圧縮 JSON で、本契約は拒否する）。
  - **本契約が受理する state / delta は EB2 の `BLOCK_TAG_BROTLI`（`tag=1`）のみ**
    （空バイトとトリム後の `null` は従来通り初期空 state として受理）。
    旧非圧縮 JSON オブジェクト・旧 `EB1`・`BLOCK_TAG_RAW`（`tag=0`）は
    `validate_state` / `update_state` / `validate_delta` / 全読取経路
    （`parse_state`, `summarize_state`, `get_state_delta`, `decode_state_canonical`）
    で拒否する。新 WASM は新コードハッシュ・新インスタンスなので移行形式を
    読む必要がなく、「読めるが `get_state_delta` で配信不能な state」を構造的に
    消滅させる。旧世代の読取は移行専用の `decode_retired_state_records` のみ
    （plain JSON / EB1 / EB2 (RAW 含む) 全対応を維持）。
  - **契約は一切圧縮しない**。圧縮は Tauri プラグイン側（ネイティブ Rust、全コアで
    `std::thread` 並列）が行い、クライアントは記録を ~200 KB JSON ごとのブロックに
    分割して brotli q5 で並列圧縮し、`EB2` ブロック列を delta として送る
    （`freenet_timeline_delta_encode`）。契約 WASM は wasmtime のスレッド無効下で
    動くため、圧縮コードを持たない。
  - 契約はブロックを**展開して検証**（署名・重複 id・schema）し、**そのまま
    (verbatim) 追記**する。既存ブロックは再圧縮しないので、更新コストは
    「全ブロック展開 + 検証」で圧縮サイズに依存しない。
  - 展開失敗・上限超過・未知マジック・RAW/旧形式は `Invalid` / `InvalidState` /
    `InvalidDelta` で fail-closed。出力は常に EB2。
- **state の中身**:
  `{"schema_version":1,"records":[...]}`
  - record = `id / kind(post|reply|like|delete|purge) / author / name / handle /
    message / created_at / parent / reply_to_copy / comments_enabled / extra /
    pubkey / sig`
  - `comments_enabled`: `Option<bool>`（`#[serde(default)]`）。`post` は
    `None`（既定オープン）/ `Some(true)` / `Some(false)` を受理。
    `reply`/`like`/`delete`/`purge` は `Some(true)` を拒否（`None` か
    `Some(false)` のみ）。
  - `extra`: 将来拡張用の任意 `Map<String, Value>`（`serde(default,
    skip_serializing_if = "Option::is_none")`、正準 JSON で ≤ `MAX_EXTRA_BYTES`
    （4096 bytes））。全 object キー（ネスト含む）は印刷可能非空白 ASCII
    (`0x21..=0x7E`) に限定（Rust UTF-8 順と JS UTF-16 順の食い違いを構造的に
    防止）。`None` なら JSON にも署名 payload にも入らない（将来の
    フィールド追加で旧署名が壊れない）；存在すれば key ソート済み正準 JSON を
    署名に含める（改ざん不可）。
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
  - `id` 導出（**v4・不変論理ID**）: `name`, `handle`, `reply_to_copy`,
    `comments_enabled`, `extra` などの可変・表示・スナップショット属性を
    **完全に除外**する（duplicate 根絶）:
    - `post` / `reply`: `hex(blake3("entei timeline id v4" ‖ lp(kind) ‖ lp(author)
      ‖ lp(parent) ‖ u64be(created_at) ‖ lp(message)))`
    - `like`: `hex(blake3("entei timeline id v4" ‖ lp("like") ‖ lp(author)
      ‖ lp(parent)))`（`created_at` も除外。何度・再送・別端末でも 1 個に潰れる）
    - `delete`: `blake3("entei timeline id v4" ‖ lp("delete") ‖ lp(author) ‖ lp(parent))`
    - `purge`: `blake3("entei timeline id v4" ‖ lp("purge") ‖ lp(author) ‖ lp(parent))`
    （`lp` = u32be 長さプレフィックス + bytes；`parent` は無しなら `""`）
  - 同一 id・異なる可変メタの**決定的収束**: 両方とも本人の有効署名なら
    `record_wins`（署名 payload ‖ pubkey の全順序、`sig` を含まない =
    `record_digest` と同じ内容基準）で 1 件に畳み込む（`InvalidDelta` 拒否に
    よる詰まりを廃止・ダブりゼロ・到着順非依存）。全レコードが敗者になった
    ブロックは自動退役（破棄）され、A→B と B→A の更新が同一のブロック集合・
    バイト列に収束する。
- **署名検証**: 全レコードが `author` の鍵で `RECORD_DOMAIN = b"entei timeline
  record v4"` により署名検証される。署名 payload は `id` に加え `kind`, `author`,
  `name`, `handle`, `message`, `created_at`, `parent`, `reply_to_copy`,
  `comments_enabled`（と存在時のみ正準 `extra`）をすべて含む — 改ざん不可・
  署名時点の名前/ハンドルを完全に追跡可能。`author = base58(key_set_id(b"entei identity
  v1", keys))` を `pubkey` から再計算して一致を要求。`name`/`handle` は署名対象の
  表示フィールドだが、プロフィールとの一致までは求めない（クライアントが
  UserProfile を参照する）。
  `record_digest` は `hex(blake3("entei timeline record digest v4" ‖ signing payload
  ‖ lp(pubkey)))` で、署名バイト列（`sig`）を含まない（ランダム化署名でも収束）。
- **上限はバイト上限のみ**: **件数上限の cap は無い**（下記 DoS ガードの安全不変条件は除く）。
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
    拒否（圧縮爆弾対策）。旧非圧縮 JSON 入力は移行専用デコーダでのみ
    `MAX_STATE_BYTES`（10MiB）で判定する。
    `update_state` では base が専用の 128 MiB 予算、全 delta が別の 128 MiB 予算を
    共有し、かつ最終的に保持されるブロックの展開後合計も 128 MiB 以内に制限する
    （base が 100MiB 近くても小 delta で更新可能、かつ出力は `validate_state` を
    通る整合を保つ）。
  - **構造化容量エラー**: 保存 10 MiB / 展開 128 MiB の超過は
    `ContractError::Other("CHUNK_CAPACITY_EXCEEDED: ...")`（公開定数
    `CAPACITY_EXCEEDED_CODE`、判別関数 `is_capacity_exceeded_error` は
    部分一致 `contains` なのでノード側のプレフィックスラップにも耐える）で返す
    （`freenet-stdlib 0.12.4` に専用 variant は無く `Other(String)` /
    `InvalidUpdateWithInfo` のみのため、判別可能な接頭辞付き `Other` を採用）。
    不正 delta（`InvalidDelta`）とは区別可能。
  - **DoS ガード（件数上限ではなく安全不変条件）**:
    - 保留マーカー上限 `MAX_PENDING_MARKERS = 4096`: `by_id` に対象が存在しない
      `delete`/`purge` マーカー数が上限を超えたら `InvalidDelta`（偽 parent 大量
      投下によるチャンク埋め尽くしを防止。正常な順序逆転は十分カバー）。
    - 重複スロット予算 `MAX_DUPLICATE_RECORD_SLOTS = 1024`: state 全体の記録
      スロット数 ≤ `unique + max(unique, 1024)`。anti-entropy の正当な部分重複
      ブロック（99 既知 + 1 新規など）は許容し、部分重複ブロックによる膨張のみ
      拒否する。
- **過去/現在の締まりは契約では強制できない**: 決定的な WASM は現在時刻を持てず、
  `parameters` が過去か現在かを判定できない。よって契約はラベル・署名・上限のみ
  検証する。**新規トップレベル投稿を現在のチャンク契約にだけ書くのはクライアント
  責務**（返信・いいねは過去チャンク契約への追記を許可）。
- **delta / convergence**: `update_state` は id で重複排除し `(created_at, id)`
  降順に正規化する冪等・可換マージ。同一レコードの replay は no-op（`parent:""`
  と `null` は比較前に正規化）。同じ id で可変メタが違うレコードは、両方とも
  本人の有効署名なら `record_wins` で 1 件に収束（拒否しない）。delta 内の
  1 ブロック内の重複 id は拒否。
  - **EB2 正準ブロック集合**: ブロックは `blake3(encoded block bytes)` 昇順に
    ソートし、同一バイトは重複排除。空ブロックおよび生きた記録が 0 のブロック
    （削除・不正マーカーで全部落ちた）と、全レコードが `record_wins` の敗者に
    なったブロックは state から落とす。no-op 更新は既存の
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
    生きた retained な勝者レコードを持つブロックのみ（敗者ブロック・死んだブロックは
    拒否）・重複スロット予算・保留マーカー上限・全 distinct
    レコード内容の有効性検証）も強制する。
  - `decode_retired_state_records`（旧世代移行用 lenient decode）は v1/v2/v3 の
    旧 id/署名レコード・EB1/EB2/旧 JSON をすべて読み、delete/purge マーカーも
    保持する。同一 id の衝突は `record_wins` で決定的に収束（first-wins の黙殺を
    しない）。
  - `schema_version != 1` は拒否。`summarize_state` は `(id, digest)` を返し、
    `get_state_delta` は不足または digest 不一致のレコードを含む**ブロックを
    そのまま**返す（契約は圧縮しないため。既知記録が混ざっても replay は no-op）。

旧 `EnteiPost` / `LikeSet` / shard 関連コードは削除済み。

## 現在のキー

```
code hash (hex): 1bf56d444b3d6c2fa393ecdd939bd8e70c50efc8b21eba837ecae5642a2aaaa4
```

インスタンス id は `code hash + parameters` で決まる（テスト用の例）:

- parameters `"2026-12-26 00:00:00.000"` → `C3SnLm9ZiJHDp5S4XkRezFEmTYHVdM86oFGDZ5pZzxP8`
- parameters `"2026-12-26 00:00:00.001"` → `21g7GCSyXS6BmWQ8Y7reHoE7BvxN2Y32WZqaYCVTHPzk`
- parameters `"2026-12-27 00:00:00.000"` → `A8SUZzYZe93Qm4UjYpAcapA6wUm3dbSG75MpyKb8QUG`

**retired**（旧世代のキー・publish していない途中ビルドを含む）:
v4 初回 EB2 版（全形式受理・敗者ブロック存置、`code hash ec46d97107b7f325ece96eedd07a9001cfe0f966bf358c5035ae182350fe2cad`、
例 `9CuQuBYan5reLycoUwtyGPH8qV4yGMrMvJocn125GWae` / `6BcKxCLSPnLiQ7ouGiWe8ZvSokJN2Cwd3hTiZjz3pinu` /
`4mtZALbmindBfpEF4vpNZdbrM3bmBuQrfL9kQLEpnZY8`）、
v4 不変論理ID 化・ラベル厳密検証前 EB2 版（`code hash 0bf8c045377480667ae0772afce3f16ed2f03639275a0b81b62d2b2ea0938e2d`、
例 `AhPkw5wQaYcmpdS7TDv6YN68VcdmfFf2ZfPZkeXDw8Z7` / `64FaFRXQAL1kxPFhZdTpLNAL26bEKTxgzCUey9BJ88dV` /
`3Hx5zi9gUpmDYEqLcHEac7oT8NEqVaEJP69Pic7S8XY9`）、
`purge` 追加前 EB2 版（`code hash bbca6ea2dd895ce440baec12e089370f2297b3c9cef19d24a12c0492d42df3ba`、
例 `E28QDNsZJdkT6q86YCHMHrqngJDHHdbMd11bYhaSTJa8` / `Hjo17JwTuHsuidqK9ump3yWNMSSLPxwoFMi9jnxnj2hm` /
`HgRqCAkAV3iXC1QJyq9PuJ16dDWCTtzzwNjd5ppFe8jy`）、
削除意味論・共有予算の修正前 EB2 版（`code hash 97305d168639acaf89c6c61c5355dfdc9bf2e83374a073b6d685eb32162d98b8`、例 `88xruWehbXSEKAPik5zBNk8dmyrvP9DNyyPD5GQ3uR1Q` / `Gn4oaGnZFPCb12neRJHXqGmgDAKp16BjeBLZ4D94urd` /
`FJCCaZ1jkYXGuJPh3t1wcRhX7fbwS8gminHqiqwunp6X`）、
EB1 ブロック化以前のチャンク版（`code hash 7b7d8bab09c1c84628830479212a35400ecde7d7e847922482815eda5df6e8f7`、
例 `CUUoN4cYQSFrSUdsLEHFfvEqD91BWT3ogY76Y3FwAmrx` / `2vKH9kmjTow6ae8KvRyQmzkRnfX17fSZuVF8y3nfjM3R` /
`4GaWG4fhN5ppvx6reyF4Gobd4Kzwm3iPCtxWkBkiDavb`）、
EB1 タイムライン 12/27 17:22 の旧チャンク版（`code hash e63a8e17c6b0656f4586b52136c2f9e43dd228ce93ff3f7de3eab90c112e0149`、
base58 `GViZJJi5zEvGX4dnK6YoBKLnqAHTHc6RVpboUeqo9BP6`、
例 `"2026-12-26 00:00:00.000"` → `5oysbxG9rbU6PFToze3ZTHC7SpfZwsGCNdLcBvr4JT8F` /
`"2026-12-23 00:00:00.000"` → `Dszt6W2dHnYBTH6dMe4zDDJQ66HvffAhW4DiGgGEPMYW`）、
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
ピン留め・呼び出し側を**同時に**更新する（以下の各項目は今回の v4 対応で更新済み）:

1. `crates/entei-freenet-contract/wasm/entei_freenet_contract.wasm` — この WASM 自体（更新済み）
2. `src-tauri/src/freenet_node.rs` — タイムライン契約 id（`TIMELINE_CONTRACT_ID` 等）
3. 同上 — テストのピン留め値
4. `src-tauri/src/freenet_identity.rs` — `canonical_record_id` は v4 で
   `(kind, author, message, created_at, parent)` の 5 引数に変更。
   `TimelineRecord` に `comments_enabled` / `extra` が追加された。
5. `apps/web/src/features/timeline/freenet-timeline.ts` — 契約 id 定数・レコード形式・v4 id/署名 payload・EB2 delta エンコード（`freenet_timeline_delta_encode`）
6. `apps/web/tests/freenet-timeline.test.ts` — 期待値
7. `docs/FREENET_SOCIAL_TIMELINE.md` — 契約仕様の該当節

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
