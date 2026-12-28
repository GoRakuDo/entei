# Entei 日別タイムライン契約・プロフィール参照 設計

> **⚠️ 本書は履歴・検討資料です。** 現行の本番仕様の正本（SSOT）は
> [`docs/FREENET_PRODUCTION_ARCHITECTURE.md`](./FREENET_PRODUCTION_ARCHITECTURE.md) です。
> 現行は Chunk v4（不変論理ID・EB2 brotli のみ）＋ Board（集合和 CRDT）＋ Profile ＋
> Identity Backup ＋ Directory v2 の構成です。
>
> **状態:** src-tauri 配線済み（Board + Chunk v4 + Profile + Backup + Directory v2）。

## 0. 契約は単位だけの 3 つに集約

1. **UserProfile 契約**（identity ごと）: プロフィール（画像/名前/@handle）＋ History（自分の投稿・いいね・コメントの ID）。
   - 最終活動は `max(profile.updated_at, タイムラインの post/reply/like 最新 created_at)` で導出する（旧 presence 専用契約は廃止済み。Directory v2 は presence を指さない）。
   - `history` は重複・空要素を拒否するが、**append-only（縮小拒否）はもう強制しない**（`history_extends` 撤廃。GET 失敗による永久ロック回避のため）。更新は version と署名だけで決まる。
   - identity backup は別契約（Discord ユーザーID ごと1インスタンス）であり、Profile 契約には含まれない。
2. **タイムライン契約**（1日1 Board + 1チャンク1契約・UTC）: 本文テキストだけなので**大きくても良い**（シャード分割しない）。
3. **案内板契約（Directory v2）**（1本・固定キー）: 日別 Board/Chunk・Profile・Identity Backup の code hash と retired 一覧を指す。

## 1. 形（1日1契約・UTC）

- **Board 契約**（UTC 日付ごと1本、parameters = `"YYYY-MM-DD"` UTC）: その日のタイムライン契約（チャンク）の一覧を持つ。state `{"schema_version":1,"chunks":[label...]}`、Delta は加算ラベルの**可換集合和 CRDT**（State は既存の上位集合のみ受理）、ラベルは `YYYY-MM-DD HH:MM:SS.mmm[-N]`（数値枝番昇順）、署名なし、stored 10 MiB / decompressed 128 MiB、EB1+brotli（旧JSONも読む）、summary 40B（件数 u64be + BLAKE3）。
- **タイムライン契約（チャンク）**（parameters = `"YYYY-MM-DD HH:MM:SS.MS"` 開始時刻つき）: 実際のレコードが入るところ。
  - **上限は stored 10 MiB / decompressed 128 MiB**。現行 Chunk v4 の state は `b"EB2"` + `u32be block_count` + `tag=1`（brotli q5/lgwin22）ブロック列**のみ**を受理する（旧 `EB1`・旧非圧縮 JSON・`tag=0` は現行契約では拒否。移行専用の緩和デコーダだけが読む）。超えたら新しいチャンク（`StartTime` をそのときの時刻にして）を**自動的に開始**し、Board に追記する。
  - **EB2 ブロック（圧縮は契約の外）**: 1 ブロック = `tag(1) ‖ u32be len ‖ payload`（`tag=1` は `TimelineState` JSON の brotli q5/lgwin22 ストリーム。`tag=0` は旧世代の非圧縮 JSON で、**現行契約は拒否する**）。state は `b"EB2"` + `u32be block_count` + ブロック列。
    - 圧縮は **Tauri プラグイン側（ネイティブ Rust、全コア並列 `std::thread`）** が行い、契約 WASM（wasmtime はスレッド無効）は一切圧縮しない。クライアントは記録を ~200 KB JSON ごとのブロックに分割して brotli q5 で並列圧縮し、`EB2` ブロック列を delta として送る（`freenet_timeline_delta_encode`）。
    - 契約は delta ブロックを **展開して検証**（署名・重複 id・schema）したうえで **そのまま（verbatim）追記** するだけ。既存ブロックは二度と再圧縮しないので、更新コストは「全ブロック展開 + 検証」で state の圧縮サイズに依存しない。
    - ブロックは `blake3(encoded block bytes)` 昇順で正準化し、同一ブロックは重複排除。no-op 更新は既存 state バイトをそのまま返す（収束不変条件）。
    - 削除（`delete`）は順序非依存の純関数: 対象が存在して削除者が対象の author でもオーナーでもない「不正マーカー」は**捨てる**（更新を拒否しない。到着順依存と第三者による事前ブロックを排除）。対象未着のマーカーは保留し、対象到着時に再評価。対象は**いずれかの正当な削除マーカー**があれば消える。空ブロック・生きた記録が0のブロックは state から落とす。**削除は論理トゥームストーン**であり、削除済みレコードは全読み取り経路から隠されるが、保存バイトが実際に消えるのはそのブロックの生きた記録が 0 になったときだけ（混在ブロックは再圧縮できないため圧縮バイトを保持する）。`delete` マーカー自体は常に live（`delete` でマーカーを消しても対象は復活しない）。マーカーを消すのは明示的な `purge` レコードだけ。
    削除（`purge`）: `parent` = 対象 `delete` マーカー id、`message` は固定 `"purge"` の署名レコード。認可は「対象 `delete` の signer」またはオーナー（`OWNER_AUTHOR_ID`）のみで、第三者の `purge` や既存の非 `delete` レコードを指す `purge` は捨てる（到着順非依存）。適用すると対象 `delete` マーカーは全読み取り経路から消えるが、**`purge` レコード自身は live のまま残る**（全端末がこのレコードを見てマーカーを落とせる）。`delete` の対象レコードは削除されたまま（`delete` の評価はそのまま適用）。パージ済みマーカーのブロックは state に保持する（混在ブロックに残る対象の生バイトを復活させないため）が、`summarize_state` / `get_state_delta` はパージ済みマーカーも「保持対象」として通知・送信し、マーカー未着の遅れ端末が対象を落とせるようにする（対象は表示・通知されない）。対象マーカー未着の `purge` は保留し、マーカー到着時に評価（順序非依存）。**既知の限界**: 古い端末が `delete` マーカーをまだ保持していて後から再マージするとマーカーが再び現れるが、live な `purge` が再び落とす（収束する）。
  - 0時（UTC）に Board と最初のチャンク（StartTime 00:00:00.000）を開始する（その日誰も投稿しなければ作られない）。
- 端末の画面表示は**その端末のローカル時刻に変換**して見せる（契約キーは UTC 基準、表示だけ現地時間）。
- 0時（UTC）に新しい日の契約へ切り替わる。**その日誰も投稿しなければその日の契約は作られない**。
- **過去日へのトップレベル投稿も拒否しない**: 契約は現在時刻を持てずラベルの妥当性しか見ないため、トップレベル投稿を現在日チャンクに限るのはクライアント責務だが、現行の publish 経路は `created_at` の UTC 日へ書く（過去日破棄なし）。返信・いいね・delete/purge も対象の日へ追記できる。

## 2. 署名とトレーサビリティ

- 投稿・いいね・コメントはすべて**その人の UserProfile 契約の鍵（identity id）で署名**する。
- レコードには **author（identity id）／名前／@handle** を全部埋める（誰が書いたか明明白白）。
- レコードは `id/kind(post|reply|like|delete|purge)/author/name/handle/message/created_at/parent/reply_to_copy/comments_enabled/extra/pubkey/sig`。
  署名ドメインは `entei timeline record v4`。`id` は **不変論理ID v4**（`post`/`reply` は `kind/author/parent/created_at/message`、`like`/`delete`/`purge` は `kind/author/parent` のみから導出し、`name`/`handle`/`reply_to_copy`/`comments_enabled`/`extra` は署名 payload で保護しつつ ID からは除外）。`reply` は `reply_to_copy.id == parent` 必須。詳細は正本 INV-1/INV-3。
- `author`（identity id）から **UserProfile 契約を引ける**（author_id → profile instance 導出は決定論的）。
  表示は「埋まった名前・handle」＋「UserProfile 契約の画像など」を参照。
  → **どの投稿・いいね・コメントからも本人のプロフィールへ戻れる**（トレース可能）。
- UserProfile 契約には **History**（その人の PostContent / Like / Comment の ID 一覧）を置く。

## 2.5 レコードの種類（全部同じ契約の中、parent で参照）

| type | parent | 意味 |
|---|---|---|
| `post` | なし | トップレベルの投稿（本文） |
| `reply` | 親メッセージID | コメント（本文は前の項の `reply_to_copy` 方式） |
| `like` | 対象メッセージID（post/reply） | いいね（本文は "like" などの短い印） |
| `delete` | 削除対象ID | トゥームストーン（本文は `"delete"`、対象 author またはオーナーのみ） |
| `purge` | `delete` マーカーID | マーカーを state から落とす（本文は `"purge"`、マーカー signer またはオーナーのみ。自身は live のまま） |

- いいねも **LikeSet のような別レコードではなく、投稿と同じ追記レコード**（parent で対象を指す）。
- 同一人物が同じ対象に何度も書いた場合は、クライアント側で取り除いて★の判定（最新の1件等）にする（contract は追記のみ）。
- **UI は従来どおり**: いいね数＝その対象に「いいね」したユニーク人数、**自分がその対象にいいねしていればボタンは金色（Active）**。集計は追記レコードから行う（保存形式が変わっても見た目・挙動は同じ）。

## 3. コメント（reply）の形

- コメントは **`reply_to`（親メッセージの id）** を持つ。
- **`reply_to_copy`（親メッセージのスナップショット）も一緒に埋める**:
  `{ id, author, name, handle, message, created_at }`（短く）
  - 理由: 日別契約をまたぐと親を探すのに全契約を舐めることになる。コピーを持たせれば
    親が別日・休眠・欠落していても、スレッドが自己完結して表示できる。
  - 改ざん対策: 親 id は署名対象。コピーと実物が違えばクライアントは実物を優先（もしくは警告）。

## 4. 検証（契約側）

- チャンク契約の parameters = UTC 開始時刻ラベル `YYYY-MM-DD HH:MM:SS.MS`（23 ASCII）または同ミリ秒枝番 `...-1..-9999`。**シャードは無し**。上限は stored 10 MiB / decompressed 128 MiB で fail-closed（切り捨てなし）。契約は圧縮せず、decompressed 上限は wasmtime の 256 MiB メモリ上限内に収める。
- 契約は形式・署名・容量上限（保存 10MiB / 展開 128MiB）を検証する（決定的 WASM は現在時刻を持てない）。
- トップレベル投稿を現在の UTC 日に書くのは**クライアント責務**（契約はラベルの妥当性だけを見る）。
- 10MiB を超えたら新しいチャンク（そのときの UTC 時刻ラベル）を Board に追記して開始する。上限超過は fail-closed（消さない）。

## 5. 移行

- 既存の1本のタイムライン契約（旧 `GhEZ…` など）の投稿は、**投稿の created_at（UTC日付）の日別契約へ振り分けて移行**する。
  `GhEZ…` は retired 移行元リストに残し、`freenet_retired_contract_purge` でのみ（移行完了後に）削除する。
- **retired 契約の移行は世代非依存の1本の経路**（`migrateRetiredContractsToCurrent`）:
  - 対象となる retired 契約 id は Rust の `RETIRED_TIMELINE_CONTRACT_IDS` と `RETIRED_TIMELINE_CODE_HASHES`（8世代の code hash から任意の日付/枝番ラベルを動的に導出、`freenet_timeline_retired_ids_for_labels`）が唯一の定義で、web 側にハードコードのコピーを持たない。
  - retired インスタンスの state は raw のまま取得し、Rust の緩和デコーダ `freenet_retired_timeline_state_records`（旧署名ドメイン/旧 id 導出を許容、delete/purge マーカーは保持）で読む。現行ルールの厳格デコーダは旧世代レコードを拒否してしまうため。
  - 各レコードは `freenet_timeline_record_is_valid`（現行ルール）で判定し、有効なら **そのまま再公開**。無効でも自分のレコードなら現行 identity で**再署名**（parent ポインタは old→new の id へ追従）。他人の無効レコードは trace で数えてスキップ。like / reply / delete / purge マーカーもすべて運ぶ。
  - 冪等・retired 契約 id 単位のマーカー（`retired:<id>:done`）付き。publish が成功したときだけ done にする（失敗・未読・空インスタンスは未マークで次回再試行）。
  - retired id は**リストから永久に消さない**（fresh install / 新端末も移行できる）。移行完了後も読む必要があるのは done マーカーが付くまで。
  - ガード: web テストが「ハードコードされた retired id リストが存在しないこと」「Rust 側の retired リストと3コマンドが存在すること」を検証し、Rust テストがリスト全件の公開と重複なしを検証する。

## 6. 残る元の決定

- 案内板は従来どおり（日別タイムライン契約の作り方とプロフィールの code hash を指す）。
- 上限超過は fail-closed（消さない）。
