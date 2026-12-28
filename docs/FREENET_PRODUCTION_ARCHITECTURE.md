# FREENET_PRODUCTION_ARCHITECTURE — Entei Freenet 本番アーキテクチャ正本（SSOT）

> **この文書が唯一の正本（SSOT）です。**
> `FREENET_SOCIAL_TIMELINE.md` / `FREENET_ACTIVITY_AND_DECAY.md` / `FREENET_DAILY_TIMELINE.md` は
> 設計検討の履歴・背景資料であり、現行の本番仕様は本書を優先します。
> 実装と食い違う記述を見つけたら、コードを正として本書を更新してください。
>
> 対象コード: `crates/entei-freenet-*-contract/`、`src-tauri/src/freenet_node.rs`、
> `src-tauri/src/freenet_identity.rs`、`src-tauri/src/discord_oauth.rs`、
> `plugins/tauri-plugin-database/`、`apps/web/src/features/timeline/`、
> `apps/web/src/features/onboarding/`、`apps/web/src/features/player/profile/`。

---

## 0. 全体像（6ヶ月目の新人向けの地図）

```
[Web / Tauri WebView]
  TimelineFeed / Profile / Onboarding
    ├─ 署名だけ Rust IPC に依頼（JS は署名 payload を組み立てない）
    ├─ 読み書きは Freenet ローカルノードの WebSocket API（127.0.0.1:7509）
    └─ 端末内の投稿・既読・いいね・アウトボックスは SQLite が SSOT（ブラウザは localStorage）
          │
          ▼
[src-tauri] プロセス内 Freenet ノード + 埋め込み WASM
  ├─ Directory v2（1固定インスタンス・案内板）
  ├─ Board（UTC日ごと・チャンク一覧）
  ├─ Chunk v4（UTC開始時刻ラベルごと・実レコード）
  ├─ Profile（identity ごと）
  ├─ Identity Backup（Discord ID ごと）
  ├─ Handle（handle ごと）
  └─ Person（identity ごと・プロフィール/投稿/いいねの箱）
```

- **消える/ダブるを防ぐ中心思想**: レコードの同一性は「不変フィールドだけ」から決まる論理ID v4。
  表示名やスナップショットなどの可変メタは署名で守るが ID には入れない。同じ ID の異メタは
  全順序で決定的に1件へ畳み込む。
- **鍵回転を減らす中心思想**: 未来の機能追加は `comments_enabled` と `extra` の封筒で吸収する。
  それでも契約 WASM を変えると code hash と全 instance id が回転するため、retired 履歴と
  自動移行を同じリリースに必ず含める。
- **時間の扱い**: 契約 WASM は現在時刻を持てない。日付ラベルの妥当性・署名・容量だけを契約が検証し、
  「どの UTC 日に書くか」はクライアント責務。読み取りは UTC の前後1日を含む窓＋任意過去日 `loadDay`。

---

## 1. 不変条件（Invariants）— これを破る変更はバグ

### INV-1 不変論理ID v4（二重ID・表示名変更による分裂を防ぐ）

`id` は **可変・表示・スナップショット属性を完全に除外** して決まる 64 文字小文字 hex。

- `post` / `reply`:
  `hex(blake3("entei timeline id v4" ‖ lp(kind) ‖ lp(author) ‖ lp(parent) ‖ u64be(created_at) ‖ lp(message)))`
- `like` / `delete` / `purge`:
  `hex(blake3("entei timeline id v4" ‖ lp(kind) ‖ lp(author) ‖ lp(parent)))`
  （`created_at` も除外。何度・再送・別端末でも1個に潰れる）
- `lp(x) = u32be len(x) ‖ x`。`parent` は無しなら `""`。

**ID に入れないが署名 payload では保護するもの**: `name` / `handle` / `reply_to_copy` /
`comments_enabled` / `extra`。署名ドメインは `entei timeline record v4`。
`author = base58(key_set_id("entei identity v1", keys))` を `pubkey` から再計算して一致を要求。
`record_digest = hex(blake3("entei timeline record digest v4" ‖ signing_payload ‖ lp(pubkey)))`
で、`sig` バイト列は含めない（将来のランダム化署名でも収束する）。

実装: `crates/entei-freenet-contract/src/lib.rs` の `canonical_record_id` /
`record_signing_payload` / `record_digest`。

### INV-2 同一ID・異可変メタの決定的収束（ダブりゼロ）

同じ `id` で可変メタだけが違うレコードは、両方とも本人の有効署名なら拒否せず、
`record_order_key = signing_payload ‖ lp(pubkey)` の全順序で勝者1件に畳み込む
（`record_wins(candidate, current) = order_key(candidate) > order_key(current)`）。
`InvalidDelta` で詰まらせない。全レコードが敗者になったブロックは自動退役（破棄）され、
A→B と B→A の更新が同じブロック集合・バイト列に収束する。

実装: `record_order_key` / `record_wins`、`update_state` のブロック正準化。

### INV-3 将来互換エンベロープ（不要なキー回転を封印）

レコードは `comments_enabled` と `extra` を任意で持てる。

- `comments_enabled: Option<bool>`:
  - `post` は `None`（**既定オープン**）/ `Some(true)` / `Some(false)` を受理。
  - `reply` / `like` / `delete` / `purge` は `Some(true)` を拒否（`None` か `Some(false)` のみ）。
  - `None` は JSON にも署名 payload にも入らない（将来のフィールド追加で旧署名が壊れない）。
  - 存在すれば署名 payload に含まれる（改ざん不可）。
- `extra: Option<Map<String, Value>>`:
  - 正準 JSON（キーソート・空白なし）で **4096 バイト以下**。
  - 全 object キー（ネスト含む）は **印刷可能非空白 ASCII (`0x21..=0x7E`) のみ**。
    Rust UTF-8 順と JS UTF-16 順の食い違いを構造的に防ぐ。
  - `None` なら JSON・署名 payload の両方に入らない。存在すれば正準 JSON を署名対象に含める。

### INV-4 Board 契約（可換集合和 CRDT・split-brain 不可）

- parameters は UTC 日付 `"YYYY-MM-DD"`（10 ASCII、実在日のみ）。
- state は `{"schema_version":1,"chunks":[...]}`。契約 WASM の書き込み検証は `schema_version == 1` 固定のまま
  （WASM 再ビルドなし＝キー回転ゼロ）。クライアント読み取りデコーダ（`src-tauri/src/freenet_node.rs` の
  `freenet_timeline_board_state_decode` と web の `parseFreenetBoardStateDetailed`）は
  `schema_version >= 1`（欠落は 1）を前方互換受理し、`0`・負数・非整数は fail-closed。
  これにより将来の新版（`schema_version: 2` 等）で書かれた state もロールバック旧版が読める。
- ラベルは `"YYYY-MM-DD HH:MM:SS.mmm"`（23 ASCII、区切りはスペースのみ）または
  同一ミリ秒枝番 `"...mmm-<N>"`（`N` は先頭ゼロなし `1..=9999`、`-0`/`-01`/`-10000` は拒否）。
- **正準形**: `(時刻プレフィックス, 枝番数値)` 昇順・重複排除。数値順なので
  `...123 < ...123-2 < ...123-10`。末尾 `.last()` が常に最新。
- `Delta` は加算ラベルの集合和（可換・結合・冪等）。`State` は全体置換候補で
  既存ラベルの上位集合のみ受理（欠けは `InvalidDelta`）。
- 保存形式は `b"EB1"` + brotli q5/lgwin22（旧非圧縮 JSON も読めるが更新は EB1 に正準化）。
- `summarize_state` は **40 バイト** = `u64be 件数 ‖ 32B BLAKE3`（正準ラベル集合の長さ前置ダイジェスト）。
  空でも 40 でもない summary は `Deser` エラー。
- 上限: 保存 10 MiB / 展開 128 MiB。署名なし（索引だけ。レコード本体の署名検証は Chunk 側）。

実装: `crates/entei-freenet-timeline-board-contract/src/lib.rs`。

### INV-5 Chunk v4 契約（不変ID・EB2 のみ・容量は fail-closed）

- parameters は `"YYYY-MM-DD HH:MM:SS.mmm"` または枝番付き（Board と同一の厳密検証）。
- 保存形式は `b"EB2"` + `u32be block_count` + ブロック列。
  1 ブロック = `u8 tag ‖ u32be payload_len ‖ payload`。
  **受理するのは `tag=1`（brotli q5/lgwin22 の `TimelineState` JSON）のみ**。
  旧非圧縮 JSON・旧 `EB1`・`tag=0` は現行契約では拒否（移行専用の緩和デコーダだけが読む）。
- `schema_version` は契約 WASM の書き込み/検証では `== 1` 固定（WASM 再ビルドなし＝キー回転ゼロ）。
  クライアント読み取りデコーダ（`src-tauri/src/freenet_node.rs` の `freenet_timeline_state_decode` と
  web の `parseFreenetTimelineStateDetailed`）は `schema_version >= 1` を前方互換受理する
  （ロールバック旧版でも将来版の state を読める）。上限・`records` 非配列・不正レコード・
  ブロック内重複ID・`0`/負数/非整数は引き続き fail-closed。
- 契約 WASM は圧縮しない。Tauri 側が ~200 KB JSON ごとにブロック化して並列 brotli 圧縮し、
  `freenet_timeline_delta_encode` で送る。契約は展開・検証後そのまま verbatim 追記する。
- ブロックは `blake3(encoded block bytes)` 昇順・同一バイト重複排除。no-op 更新は既存バイトを返す。
- 上限: **保存 10 MiB / 展開 128 MiB**。超過は
  `ContractError::Other("CHUNK_CAPACITY_EXCEEDED: ...")`（公開定数 `CAPACITY_EXCEEDED_CODE`）。
- 安全不変条件: 保留マーカー上限 `MAX_PENDING_MARKERS = 4096`、重複スロット予算
  `MAX_DUPLICATE_RECORD_SLOTS = 1024`（state 全体 ≤ `unique + max(unique, 1024)`）。
- フィールド上限: `message ≤ 360B` / `name ≤ 64B` / `handle ≤ 64B` / `author ≤ 64B` /
  `pubkey hex ≤ 128B` / `sig hex ≤ 512B` / `id ≤ 64B`。1 更新あたり `UpdateData` 吸収 ≤ 128
  （`State` / `Delta` は 1、`StateAndDelta` は 2 と数える）。
- 削除は順序非依存の純関数:
  - `delete`: 対象 author か `OWNER_AUTHOR_ID`
    (`63iTh6HKfjp9i2XFbmKauPLzU2wyFEQuEGYb4EDvygyr`) のみ正当。不正マーカーは拒否ではなく
    **捨てる**。対象未着マーカーは保留し、到着時に再評価。対象は正当マーカーが1つでもあれば消える。
  - `purge`: `parent` = `delete` マーカーID。認可は対象 delete の author か owner のみ。
    適用すると対象 delete マーカーは全読み取り経路から消えるが、`purge` 自身は live のまま残る。
    パージ済みマーカーのブロックは保持し、`summarize_state`/`get_state_delta` も保持対象として送る
    （遅れ端末が対象レコードを落とせるように）。
- 過去/現在の締まりは契約では強制できない（決定的 WASM は現在時刻を持てない）。
  新規トップレベル投稿を現在の UTC 日チャンクに書くのはクライアント責務。

実装: `crates/entei-freenet-contract/src/lib.rs`。

### INV-6 Profile 契約（history_extends 撤廃・厳密 avatar・自動移行・再GET確認）

- parameters は owner の 32 バイト identity id。1 identity = 1 instance。
- state は `version` / `handle` / `display_name` / `bio` / `avatar` / `avatar_mime` /
  `updated_at` / `history` / `pubkey` / `sig`。保存形式は `b"EB1"` + brotli。
- **更新は version と署名だけで決まる**（`history_extends` はもう使わない）。
  - lower version = replay 拒否
  - equal version + 同一内容 = no-op
  - equal version + 異内容 = fork 拒否
  - strictly higher version = 受理
  `history` は重複・空要素を拒否するが、縮小は強制しない（GET 失敗や空 history での永久ロックを防ぐ）。
  web は現在 `history: []` を送る（write-only）。
- **avatar 厳密検証**:
  - `None` は `avatar_mime == ""` を要求（MIME だけあるのは矛盾で拒否）。
  - `Some("")` は不正。
  - `Some(b64)` は MIME が `image/webp` / `image/png` / `image/jpeg` のみ、
    正準 base64、展開後 **1..=64 KiB**（`MAX_AVATAR_BYTES`）、`avatar_mime ≤ 64B`。
  - 200 KiB のローカル avatar は共有時に 64 KiB に再エンコード、収まらなければ
    avatar だけ共有せずプロフィール自体は publish する。
- **retired からの自動移行**: 現行 instance を先に GET し、空のときだけ retired instance を
  新しい世代順に読み、本人の有効な profile を現行へ再 publish する。完了マーカーは
  再 publish 成功時のみ。失敗は次回再試行（旧プロフィールを失わない）。
- **publish 後の再 GET 受理確認**: `update` が解決しても受理されたとは限らない。
  `version` と内容フィールド（`display_name`/`handle`/`bio`/`avatar_mime`/`avatar`）を
  再 GET で照合し、一致したときだけ成功とする。

実装: `crates/entei-freenet-profile-contract/src/lib.rs`、
`apps/web/src/features/timeline/freenet-profile.ts` / `freenet-profile-runtime.ts`。

### INV-7 Directory v2 契約（唯一の案内板・root 初回限定）

- parameters は空のみ。固定 1 インスタンス（root instance id は下記ピン表）。
- state は `schema_version: 2`、`admins`（1..=8、base58 32B、重複なし、**常に `ROOT_ADMIN_ID` を含む**）、
  `timeline_board_code` / `timeline_chunk_code` / `profile_code` / `identity_backup_code`、
  4種の retired 一覧（`retired_timeline_codes` / `retired_board_codes` /
  `retired_timeline_instances` / `retired_profile_codes`、各 ≤64 件・重複拒否・各 ID は base58 32B）、
  `version` / `updated_at` / `pubkey` / `sig`。
- **初回 publish**（保存 state が `null`/空）は **`ROOT_ADMIN_ID` の署名のみ受理**。
  以降は保存済み state の `admins` に含まれる署名者のみ受理。root 自身の除去は拒否。
- `version` は厳密増加のみ。`version == 0` と `version == u64::MAX` は構造的に拒否
  （後者は契約の永久凍結を防ぐ）。
- 保存は `b"EB1"` + brotli。保存上限 16 KiB / 展開上限 256 KiB。
- **アプリは directory を署名しない**（鍵を持たない）。起動時は空 state `null` で host し、
  `freenet_directory_get` は `directory_is_valid` を通った state だけ返す。
  現行の code hash ポインタと retired 一覧は admin 署名済み state として外部署名ツールが更新する。

実装: `crates/entei-freenet-directory-contract/src/lib.rs`、`src-tauri/src/freenet_node.rs`。

### INV-8 Identity Backup / Handle 契約（身元と名前の一意性）

- **Identity Backup**: parameters は正規化 Discord ユーザーID（ASCII 数字のみ・先頭0なし・≤32B）。
  state は `owner` / `pubkey` / `sig` / `blob`（暗号化済み identity.json の標準 base64 ≤8 KiB）/
  `version` / `updated_at`。初回は先着、上書きは同一 owner かつ `version` 厳密増加のみ。
  署名ドメイン `entei identity backup v1`、EB1。
- **Handle**: parameters は正規化ハンドル（`@`なし・小文字 ASCII、1..=24B、`[a-z0-9_.]`、
  先頭末尾 `_`/`.` 不可）。初回 claim、別 owner の claim 拒否、owner の release 後のみ再 claim。
  署名ドメイン `entei handle v1`、EB1。表示用 handle は 64B のまま。

### INV-9 SQLite SSOT（端末内の真実源・空上書き禁止）

Tauri デスクトップのユーザー作成データは SQLite が SSOT（ブラウザは localStorage フォールバック）。

- `timeline_posts`: `parent_id` の **FK は意図的に無い**（リモート投稿への返信はローカル行が無い）。
  `author_id` / `wire_id` / `comments_enabled`（既定 1 = オープン）/ `deleted_at` を持つ。
  既存 DB は起動時に列追加＋FK 除去のテーブル再構築（行は保持）。
  一覧は複合キーセットページング（top-level は `created_at DESC, id ASC`、返信は `created_at ASC, id ASC`）。
- `timeline_outbox`: 1レコード1行の送信キュー。`state` は
  `pending` / `sent` / `stored` / `failed_permanent`。1件の失敗が全体を詰まらせない。
- `timeline_tombstones`: 削除台帳（`record_id` / `wire_id` / `author_id` / `deleted_at` /
  `published`）。再読込で復活させない。未公開のものだけロールバック可能。
- `timeline_likes`: `(target_wire_id, author_id)` 主キーの正規化テーブル。
- `timeline_views` / `timeline_reactions` / `wire_id_map`: 活動記録とローカルID↔wire ID対応。
- `user_profile`: 単一行（id=1）。`revision` 単調増加、`author_id` で identity 束縛。
  **空上書きガード**: 既存 `display_name` が非空で新値が空なら拒否
  （`allow_empty_overwrite = true` の明示指定時のみ許可）。
- 読み取り失敗は fail-closed: `loadTimelineStateResult` は `{ok:false}` を返し、
  画面の既存状態を空で置き換えない。壊れた永続値は退避（quarantine）してから書き込み拒否。

実装: `plugins/tauri-plugin-database/src/store.rs` / `models.rs`、
`apps/web/src/features/timeline/timeline-store.ts`。

### INV-10 身元・復元の安全性（Discord 1:1・local-only・cold-start）

- **Discord 1:1 束縛**: 端末の Discord ユーザーIDと identity（authorId）は 1:1。
  既存 identity が別 Discord ID に束縛済みなら `mismatch` で上書きしない。
  新規端末では pending（`authorId: null`）→ identity 作成後に束縛。legacy の生 Discord ID は
  一度だけ束縛へ移行する。
- **`foreign-owner` ブロック**: backup instance が別 owner の state を返したら上書きせず、
  `foreign-owner` を返してその authorId / Discord ID を local-only として永続ブロックする。
- **`local-only` ブロック**: 復元プローブが失敗し「バックアップなしで続行」を選んだ場合、
  その authorId と `discord:<id>` を local-only に記録し、後でオンラインになっても
  他人の backup slot へ GET/PUT/UPDATE しない。
- **復元プローブは三者択**: `found`（復元）/ `missing`（新規）/ `failed`（再試行 or
  バックアップなしで続行）。一時的な失敗を「無し」と誤認しない（二重 identity を防ぐ）。
- **Android OAuth cold-start 捕捉**: コールバックリスナーはサインインボタン表示中だけでなく
  オンボーディング画面マウント時から常駐し、OS にプロセスを再作成された cold-start の
  コールバック URL も Rust へ転送する。
- **3分 TTL**: ブラウザ待ちのコールバックタイムアウトは 180 秒（`CALLBACK_TIMEOUT`）。
  待機セッションが無いコールバックは即座に `OAUTH_SESSION_INTERRUPTED` で拒否する。
- **世代付きスロット**: Android の pending コールバック slot はサインインごとの世代番号を持ち、
  古いサインインの drop が新しいサインインの slot を消さない。

実装: `apps/web/src/features/onboarding/discord-user-id.ts` /
`identity-backup-policy.ts` / `apps/web/src/components/onboarding/OnboardingApp.tsx` /
`apps/web/src/features/timeline/freenet-identity-backup.ts` / `src-tauri/src/discord_oauth.rs`。

### INV-11 同期と減衰（読む・書く・残すの契約）

- **UTC 8日窓（+1〜-6日）**: 通常読み取りは `recentUtcDays(now, 7)` = 明日（時計ずれピア用 +1）から
  6日前まで（合計8日、新しい順）。**任意の過去日は `loadDay(day)` / `loadDays(days)` で読める**。
- **UTC日跨ぎ破棄禁止（UI〜トランスポート一貫）**: `TimelineFeed.tsx` も `freenet-timeline.ts`
  の `targetDayFor` / `publishRecordToDay` も、トップレベル投稿を過去日理由でスキップ・破棄せず、
  常に `created_at` の UTC 日の Board / チャンクへ書く（`canPublishTopLevelPost` は後方互換のみ）。
- **厳密配送確認**: チャンク更新後、再 GET して同じ `id` の全 wire フィールドが一致したときだけ
  `saved === true` とする。`false`（未永続）や `null`（検証不能）は成功扱いにせず、
  outbox に残して再試行する。
- **GET-first 安全 PUT**: 初期 state の PUT は、ノードが明示的に `NotFound` を返した場合だけ。
  既存 state があれば購読のみ、転送エラー/タイムアウトは fail-closed で PUT しない。
- **per-key ロック**: 同じ instance id への host/更新はインスタンス単位のロックで直列化し、
  次回 `network_host_lock_for` 取得時に `Arc::strong_count == 1` の未使用ロックを掃除する。
- **動的9世代 retired 導出**: タイムライン chunk の retired code hash は9世代を Rust の
  `RETIRED_TIMELINE_CODE_HASHES` が持ち（12/27 17:22 EB1 世代の `e63a8e17…` / base58
  `GViZJJi5…` を含む）、任意の日付/枝番ラベルから
  `freenet_timeline_retired_ids_for_labels` が instance id を導出する（最大1024ラベル）。
  web 側にハードコードのコピーを持たない。
- **30日減衰**: 最終活動 = `max(profile.updated_at, タイムラインの post/reply/like の最新 created_at)`。
  30日を超えて古い著者の投稿・コメントは表示から外す（`isAuthorDormant` / `filterDormantAuthors`）。
  取得できない著者は fail-open で **Active 扱い**。未来時刻は `now` にクランプ。
  `delete` / `purge` は活動と見なさない。ローカル行（authorId なし）は常に表示。

実装: `apps/web/src/features/timeline/freenet-timeline.ts` /
`freenet-profile.ts` / `freenet-activity.ts` / `src-tauri/src/freenet_node.rs`。

---

## 2. 現行契約ピン値一覧（コードから実測）

> すべて `crates/*/wasm/*.wasm` の実バイトから算出した値。
> WASM を再ビルドすると code hash と全 instance id が変わる。各 crate の
> `wasm/README.md` の再ビルド手順に従い、コード・テスト・本書を同時に更新すること。

| 契約 | parameters | code hash (hex) | code hash (base58) | 実例 instance id |
|---|---|---|---|---|
| **Board** | `"YYYY-MM-DD"` | `8a4e0e29bad16592888b9312c12d80ba55609f1f61e75d667e369cd8b5a1648f` | `AJtJ6m3WR42qAPwrJVySUSHHRRbEtAmqxsSykP4rU7Gi` | `"2026-12-26"` → `FAyJgfEdrmogMcCA1DPxLPK9Q9LMN9NwePf7uG9GvF3z` |
| **Chunk v4** | `"YYYY-MM-DD HH:MM:SS.mmm[-N]"` | `1bf56d444b3d6c2fa393ecdd939bd8e70c50efc8b21eba837ecae5642a2aaaa4` | `2t94kCewguTTJW67iVjKWoKC27NHudpMUriN8TF6nxbV` | `"2026-12-26 00:00:00.000"` → `C3SnLm9ZiJHDp5S4XkRezFEmTYHVdM86oFGDZ5pZzxP8`<br>`"...00.001"` → `21g7GCSyXS6BmWQ8Y7reHoE7BvxN2Y32WZqaYCVTHPzk`<br>`"2026-12-27 00:00:00.000"` → `A8SUZzYZe93Qm4UjYpAcapA6wUm3dbSG75MpyKb8QUG` |
| **Profile** | 32B identity id | `0a620937cecafb0ff7c3cfd344d30a5432b5068e878c19614ea065ae30e4b821` | `hXnGfoLPtZrThBgGURWatVFGz7Xpahpjk11J3Xv1Q96` | seed `[0x11;32]` の author `54xxZoR6F27WvmkYbrUfBnMLFstptYYfwkieB3eQCtN4` → `GqhfSvU74g8cgEXkEV9jyYbtPtK8BptPoeFpS4HZNvib`<br>`0x00..0x1f` → `CiyZMqEdRw88wrBSs8Hvc6UPf7dEoGA1ZzaJq9LwKWR2` |
| **Directory v2** | 空のみ | `d04475f80d960d8392fb67ccac739f39f0068917bcf64e08d4da240f8abea4f8` | `F1zMCSKaDi1QYcRrEwJTAp9svivNBYYhz1A38yMgN9zw` | root（parameters 空）→ `AZrTqkUeo3Kk1JqWB4fPDRtCpSYCKNA521a6B4m85UEJ` |
| **Identity Backup** | Discord ID | `cbd2a6df7248818d1dbef7ce89898b91c56f0bec091671d84bc108f8c9ab731b` | `Eie4izYHM7VC9r7hNQUA2bAQmtGAcfcGNEAJUmSVGZVC` | `"80351110224678912"` → `7kJL9RxdN2AzJc7W5aLFT2aErk13FAEEAXu1iyMPchz` |
| **Handle** | 正規化 handle | `d01871a180200666acc4fe31ea94bb414154a81aee72c88d79056a8cc93c9b1e` | `F1KRKvN14pEnTGJfGcyMUyfreDS3k8BANayBazj6bko7` | `"yosiakefas"` → `6fS1U4Xqd8g1dmGMTYsST81aDxrKRka8aYzte8pocax5` |
| **Person**（参考） | 32B identity id | `b04c0a27d11ed7842e6415236d26756dfccd30cde11a02e7b555cb39b72b6c40` | `CsC1GjH15ACz34yvXDGqTNPtXZnvPiqwwmeCfujAcpwZ` | `0x00..0x1f` → `4PbSceXCUThwECdcyxaHPdNJfoxSLHD5F8XNyJwp9J1E`<br>`0x33`×32 → `vgoonTeUkppk23rJBcHXTJTu86grq21VU1aV6dRcPh4` |

補足:
- インスタンスID導出は常に `base58(BLAKE3(code_hash ‖ parameters))`。
- `fdev get-contract-id --code <wasm>` は parameters 無しの**インスタンスID**を出すだけなので、
  code hash そのものや per-identity/per-day の instance id には使えない。
- Directory v2 の code hash は `F1zMCSKa…`、root instance は `AZrTqkUe…`（別物）。
- **retired の記録場所**:
  - Rust `RETIRED_TIMELINE_CONTRACT_IDS`（過去の固定インスタンスID一覧）と
    `RETIRED_TIMELINE_CODE_HASHES`（9世代の code hash、動的導出用）。
  - Rust `RETIRED_PROFILE_CODE_HASHES`（2世代）。
  - Rust `RETIRED_NON_TIMELINE_CONTRACT_IDS`（Board/Directory/Profile/Person/Handle/Backup の
    旧世代の記録）。
  - Directory v2 state の 4種 `retired_*` 一覧（admin 署名で配布）。
  - どの retired も**リストから永久に消さない**（fresh install / 新端末も移行できるように）。

---

## 3. 契約別の保存形式・上限・署名ドメイン（早見表）

| 契約 | 保存形式 | 保存上限 | 展開上限 | 署名ドメイン | 主な上限 |
|---|---|---:|---:|---|---|---|
| Board | `EB1` + brotli q5 | 10 MiB | 128 MiB | なし | ラベル23B＋枝番≤4桁、書き込み検証 `schema_version=1`／読み取りデコーダは `>=1` 前方互換、summary 40B |
| Chunk v4 | `EB2` + brotli blocks (`tag=1` のみ) | 10 MiB | 128 MiB | `entei timeline record v4` | message 360B、name/handle/author 64B、extra 4096B、pending markers 4096、duplicate slots 1024、delta ≤128、書き込み検証 `schema_version=1`／読み取りデコーダは `>=1` 前方互換 |
| Profile | `EB1` + brotli q5 | 50 MiB | 128 MiB | `entei profile v1` | handle 64B、display_name 64B、bio 360B、avatar 64 KiB (webp/png/jpeg)、mime 64B |
| Directory v2 | `EB1` + brotli q5 | 16 KiB | 256 KiB | `entei directory v2` | admins 1..8（ROOT 必須）、retired 各≤64、id ≤128B |
| Identity Backup | `EB1` + brotli q5 | 50 MiB | 128 MiB | `entei identity backup v1` | blob b64 ≤8 KiB、discord id ≤32B、version ≥1 |
| Handle | `EB1` + brotli q5 | 50 MiB | 128 MiB | `entei handle v1` | handle 1..=24B `[a-z0-9_.]` |
| Person | `EB1` + brotli q5 | 50 MiB | 128 MiB | `entei person bundle v1` | posts ≤200、likes ≤200、avatar 64 KiB、discord_id ≤32B |

> 各契約の詳細な検証ルールは各 crate の `src/lib.rs` と `wasm/README.md` を正とする。

---

## 4. 変更時のチェックリスト

1. 契約ソースを変えたら **必ず** 該当 crate のテスト → `cargo rustc --target wasm32-unknown-unknown --release --crate-type cdylib` →
   `wasm/` の成果物差し替え → code hash / instance id ピン更新（`src-tauri/src/freenet_node.rs`、
   web 定数、テスト、`wasm/README.md`、本書）。
2. キー回転時は **retired リストへの追記** と **自動移行の実装・テスト** を同一リリースに含める。
   retired は削除しない。
3. `freenet_node.rs` のテスト（埋め込み WASM とピンの一致）と、web 側の
   `FREENET_TIMELINE_CURRENT_CHUNK_CODE_HASH` / `FREENET_TIMELINE_CURRENT_BOARD_CODE_HASH` を
   同時に更新する。ずれると無言の空タイムラインになる。
4. Directory の現行ポインタを変えるときは admin 署名済み state を別ツールで発行する
   （アプリは署名鍵を持たない）。
5. ドキュメントは本書を先に直し、履歴3文書は「履歴」として追従させる。

---

## 5. 既知の残余リスク（正直な記録）

1. **GET→PUT の TOCTOU**: GET-first ガードはこのクライアントの PUT を既存 state に被せないが、
   GET `NotFound` と PUT の間に別クライアントが同じインスタンスへ書き込む競合は原子的に防げない
   （Freenet のクライアント API に compare-and-set は無い）。初回 state PUT は `null` なので
   実害は限定的だが、厳密な単一書き手保証ではない。
2. **`extra` の非整数数値**: Rust の正準 JSON は `serde_json::Number::to_string()`、JS は
   `JSON.stringify` 系で、整数は一致するが浮動小数点の表記（`1.0` と `1`、指数表記、精度）が
   ずれ得る。`extra` は整数・文字列・bool・null・配列・object に限定する運用が安全。
   キーの ASCII 制約は Rust/JS のキー順序差だけを防ぐ。
3. **論理トゥームストーンと物理バイト**: `delete` は全読み取り経路から隠すが、混在ブロック
   （生きた記録＋削除済み記録）は再圧縮できないため保存バイトは残る。生きた記録が0のブロックだけ
   落ちる。`purge` マーカー自身も live として残り、パージ済み delete マーカーのブロックも
   保持・通知される（遅れ端末救済のため）。したがって「論理削除＝ネットワーク/ディスクから
   バイトが消えた」ではない。
4. **ブロック境界の非正準性**: 送信側の delta 束ね方（~200 KB 単位）が違うと同じ論理レコード集合でも
   ブロック境界が異なり得る。論理状態は同じでもバイト列は一致しないことがある。
5. **Profile の History**: 重複・空要素は拒否するが、もはや append-only を強制しない
   （`history_extends` 撤廃は GET 失敗による永久ロック回避のための意図的判断）。
   History は wire 上 write-only 扱いで、web は空配列を送る。
6. **契約は現在時刻を持てない**: 「今日の UTC チャンクにだけ新規投稿」はクライアント責務。
   悪意あるクライアントは任意の過去日ラベルへ妥当な署名レコードを書ける。
7. **Directory ポインタの運用依存**: 現行 code hash と retired 一覧は admin 署名 state で配布される。
   state の更新が遅れると、バイナリが実際にホストするピンと案内板のポインタがずれ得る
   （現状 Web 側は埋め込みピンを使用）。
8. **旧クライアントの再マージ**: 古い端末が delete マーカーを保持したまま再合流すると
   マーカーが再出現し得るが、live な purge が再び落として収束する。
9. **presence 契約は廃止済み**: Directory v2 は presence を持たない。最終活動は
   Profile の `updated_at` とタイムラインの post/reply/like から導出する。
   `crates/entei-freenet-presence-contract` とその WASM は現行構成では使われない。
