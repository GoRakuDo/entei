# Entei 日別タイムライン契約・プロフィール参照 設計

状態: src-tauri 配線済み（chunk + Board + profile）。`FREENET_ACTIVITY_AND_DECAY.md` の上位設計。

## 0. 契約は単位だけの 3 つに集約

1. **UserProfile 契約**（identity ごと）: プロフィール（画像/名前/@handle）＋ **presence（最終活動）を統合** ＋ History（自分の投稿・いいね・コメントの ID）＋ identity backup。
   - presence は別契約にしない。UserProfile の `updated_at` をそのまま最終活動として使う（publish 時は `max(now, 前値)` で時計巻き戻しでも過去に戻さない）。
   - `history` は append-only（重複・空要素・縮小は契約が fail-closed）。
2. **タイムライン契約**（1日1契約・UTC）: 本文テキストだけなので**大きくても良い**（シャード分割しない）。
3. **案内板契約**（1本）: 日別タイムラインの作り方／プロフィールの code hash を指す。

## 1. 形（1日1契約・UTC）

- **Board 契約**（UTC 日付ごと1本、parameters = `"YYYY-MM-DD"` UTC）: その日のタイムライン契約（チャンク）の一覧を持つ。state `{chunks:[label...]}`、chunks は順序自由・重複拒否・形式と日付一致のみ・追記のみ・署名なし、10MiBEB1+brotli（旧JSONも読む）。
- **タイムライン契約（チャンク）**（parameters = `"YYYY-MM-DD HH:MM:SS.MS"` 開始時刻つき）: 実際のレコードが入るところ。
  - **上限は 10MiB**（state は `b"EB1"`+brotli、旧JSONも読む）。超えたら新しいチャンク（`StartTime` をそのときの時刻にして）を**自動的に開始**し、Board に追記する。
  - 0時（UTC）に Board と最初のチャンク（StartTime 00:00:00.000）を開始する（その日誰も投稿しなければ作られない）。
- 端末の画面表示は**その端末のローカル時刻に変換**して見せる（契約キーは UTC 基準、表示だけ現地時間）。
- 0時（UTC）に新しい日の契約へ切り替わる。**その日誰も投稿しなければその日の契約は作られない**。
- 過去日の契約は**締まる**: 新しいトップレベル投稿は拒否。ただし**いいね・コメント（返信）は許可**（その過去日契約を更新する）。

## 2. 署名とトレーサビリティ

- 投稿・いいね・コメントはすべて**その人の UserProfile 契約の鍵（identity id）で署名**する。
- レコードには **author（identity id）／名前／@handle** を全部埋める（誰が書いたか明明白白）。
- レコードは `id/kind(post|reply|like)/author/name/handle/message/created_at/parent/reply_to_copy/pubkey/sig`。
  署名ドメイン `entei timeline record v2`、`id` は全署名フィールドからの blake3。`reply` は `reply_to_copy.id == parent` 必須。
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

- チャンク契約の parameters = UTC 開始時刻ラベル `YYYY-MM-DD HH:MM:SS.MS`（23 ASCII）。**シャードは無し**。上限は state 全体 10MiB で fail-closed（切り捨てなし）。
- 契約は形式・署名・10MiB 上限のみ検証する（決定的 WASM は現在時刻を持てない）。
- 今日の UTC 契約にだけトップレベル投稿を書くのは**クライアント責務**。過去日の返信・いいねは許可（その日の最後のチャンクを更新）。
- 10MiB を超えたら新しいチャンク（そのときの UTC 時刻ラベル）を Board に追記して開始する。上限超過は fail-closed（消さない）。

## 5. 移行

- 既存の1本のタイムライン契約（現行 `GhEZ…` と旧世代）の投稿は、**投稿の created_at（UTC日付）の日別契約へ振り分けて移行**する。
  `GhEZ…` は retired 移行元リストに残し、`freenet_retired_contract_purge` でのみ（移行完了後に）削除する。

## 6. 残る元の決定

- 案内板は従来どおり（日別タイムライン契約の作り方とプロフィールの code hash を指す）。
- 上限超過は fail-closed（消さない）。
