# Entei アクティブユーザー・減衰・コメント opt-in・ハンドル廃止 設計

> **⚠️ 本書は履歴・検討資料です。** 現行の本番仕様の正本（SSOT）は
> [`docs/FREENET_PRODUCTION_ARCHITECTURE.md`](./FREENET_PRODUCTION_ARCHITECTURE.md) です。
> 特に presence 契約は廃止済みで、現行の活動判定は Profile `updated_at` とタイムラインの
> post/reply/like から導出します。
>
> **状態:** 主要部分は実装済み（30日減衰・`comments_enabled`・自動プロフィールID・Directory v2）。
> presence 契約は廃止（Directory v2 から撤去）。詳細は正本を参照。

## 0. 土台: 差し替え可能な入口（案内板 / directory 契約）

この設計書のすべて（タイムライン・presence・コメント opt-in など）は、**キーが永久に変わらない案内板契約**の上に載せる。

- **案内板コントラクト**（キー固定・WASM 固定・parameters なし）を持つ。
- 中身（現行 v2）:
  ```json
  {
    "schema_version": 2,
    "version": 1,
    "admins": ["<base58 identity id>"],
    "timeline_board_code": "<base58 code hash>",
    "timeline_chunk_code": "<base58 code hash>",
    "profile_code": "<base58 code hash>",
    "identity_backup_code": "<base58 code hash>",
    "retired_timeline_codes": [],
    "retired_board_codes": [],
    "retired_timeline_instances": [],
    "retired_profile_codes": [],
    "updated_at": 0,
    "pubkey": "...",
    "sig": "..."
  }
  ```
  （履歴: v1 の `timeline.default/shards/retired` と `presence` は v2 で撤去された。現行に presence 契約は存在しない。）
- **現行実装の注記**: 現在のクライアントは起動時に埋め込み code hash ピンで契約を解決しており、`src-tauri` 側は案内板契約のホストと検証済み取得コマンド（`freenet_directory_get`）まで実装済み（Web 側からの動的解決接続は将来段階）。
- **将来構想**: クライアントが起動時に案内板から契約を読むよう繋ぎ込めば、設計変更時に案内板の state を更新するだけで再ビルド不要に新しい契約へ移行できる。
- 案内板の更新は admin 署名で行い、root は WASM 定数 `ROOT_ADMIN_ID` に固定（初回 publish は root のみ）。以降は `admins` に含まれる署名者のみ更新可能。
- 案内板に載っている旧契約は**移行が終わるまで読み続ける**（消さない）。

この土台があるので、以下の「30日で休眠」「コメント opt-in」「ID自動採番」も、案内板の更新と新しい契約の追加だけで全員に流せる。

## 1. 方針の一言まとめ

- **ネットワークに残すのは「最近動いている人」だけ**（30日）。
- **端末のローカル DB は何も消さない**（アンインストールしない限り眠り続ける）。
- 戻ってきたら **Profile の `updated_at` を更新するか、post/reply/like を送る** だけで再び活動ありと判定される（presence 専用レコードは不要）。
- **コメントは投稿ごとの opt-in**（デフォルト OFF）。opt-in した投稿のコメントは、その人が30日休眠なら自然に消えてよい。
- **ハンドル（@username）の claim は一般ユーザーから廃止**。新規アカウントは `YYYYMMDD.<authorId由来6文字>` の自動プロフィールID（claim なし）。既存ユーザーは既存 username を維持。Discord OAuth app owner だけは編集可能で handle 契約の claim を使える。

## 2. ユーザーの活動状態（30日ルール）

> 決定: **presence 専用契約は作らない（すでに廃止済み）**。現行の最終活動は
> `max(profile.updated_at, タイムラインの post/reply/like 最新 created_at)` で導出する。
> - **取得できない author は「Active 扱い」**（未取得で全員の投稿・コメントが消える事故を防ぐ）。
> - 未来時刻は `now` にクランプ（未来時刻で永久 Active を自称させない）。
> - `delete` / `purge` は活動と見なさない。
> - 旧 `crates/entei-freenet-presence-contract` は現行構成では使わない（Directory v2 は presence を指さない）。

### 2.1 状態

| 状態 | 定義 | ネットワーク上の扱い |
|---|---|---|
| **Active** | 直近30日以内にアプリを開いた／署名付きで何かを送った | 通常どおり保持・複製 |
| **Dormant** | 31日以上何もしていない | ネットワークからは「消えてもよい」対象（best-effort） |
| **Gone** | アンインストール等で端末も消えた | ネットワークから自然消滅でよい |

- 「消えてもよい」は**強制削除ではない**。誰かのノードに残っていれば表示され続けてもよい（best-effort）。
- 判定は**その人が署名した最終アクティブ時刻**で行う。現行は
  `max(Profile.updated_at, タイムラインの post/reply/like の最新 created_at)`（INV-11）。

### 2.2 再宣言（旧 presence 方式・廃止）

> **⚠️ 旧設計の presence 契約（`{id, author, kind:"presence", at, prev}`）は採用されず、廃止されました。**
> 現在は Profile の `updated_at` とタイムライン活動がその役割を果たします。
> アプリ起動時に特別な presence レコードを append する必要はありません。

### 2.3 端末ローカルは消さない

- その端末のローカル DB に、以下を**ID 付きで全部記録し続ける**（休眠中も消さない）:
  - プロフィール
  - 見た・読んだもの（view / read）
  - 誰と話したか、何を言ったか（posts / replies / comments）
  - コメントをした／もらった
  - いいねをした／もらった
- それぞれに**安定ID**を振り、**契約側のレコードIDと1対1で対応づける**（ローカルID ↔ wireID の対応表を永続化する）。
- 「眠らせる」＝ローカルでは全データを保持したまま、ネットワークへの主張（再公開）を止める、という意味。

## 3. コメントは投稿ごとの opt-in（デフォルト OFF）

> 決定（現行実装の正確な挙動）:
> - `comments_enabled` は **署名対象に含める任意フィールド**（`serde(default)`）。**欠落（`None`）は既定オープン**であり `false` ではない。
> - `post` は `None`（オープン）/ `Some(true)`（オープン）/ `Some(false)`（クローズ）を受理する。
> - `reply` / `like` / `delete` / `purge` は `Some(true)` を拒否（`None` か `Some(false)` のみ）。
> - 新規投稿の UI コンポーザーはデフォルト OFF で、`comments_enabled: false` を明示して署名する。旧投稿や欠落はオープン扱い。
> - SQLite `timeline_posts.comments_enabled` の既定値は 1（オープン）。
> - `comments_enabled` は署名 payload に含まれるため改ざん不可。詳細は正本 INV-3。

### 3.1 投稿 UI

- ホームの投稿入力欄の下に**グループボタン**を置く（コメントの SVG アイコン）。
- **デフォルトは OFF**。
  - OFF: 「コメントは閉じています」
  - ON: 「コメントを開きます（ぜひコメントしてください）」… 投稿の `comments_enabled: true` として署名・公開。

### 3.2 データ

- post に `comments_enabled`（任意 boolean、`None` はオープン）を追加する。
- コメント（返信）は `comments_enabled: false` の投稿には付けない（クライアント側で拒否）。

### 3.3 減衰（自然消滅）

- ある人がコメントした内容は、**その人が30日休眠**で自然に消えてよい（他人がまだ持っていれば表示され続けてよい＝best-effort）。
- 投稿者側のコメント opt-in 状態は投稿に残るが、コメント本体は減衰対象。
- その人が戻ってきて再宣言すれば、また通常どおり残る。

## 4. ハンドル廃止 → 自動採番 ID（実装済み）

> **現行の実装**: 一般ユーザーの新規アカウントは `YYYYMMDD.<6文字>`（UTC日付＋authorId由来のbase36 6文字）の
> 自動プロフィールIDが prefill され、入力欄は readOnly（claim なし）。Discord OAuth app owner だけは
> 編集可能で、既存の handle 契約による claim を使える（owner-only）。
> 詳細は `apps/web/src/features/player/profile/profile-store.ts` と `OnboardingApp.tsx`。

> 決定（Explore 調査より）:
> - 自動採番 ID は **handle 契約に登録しない**（契約は 24B・`a-z0-9_.` のみで `-` 不可）。投稿・プロフィール・bundle の handle は 64B までで文字種制約なし。
> - 形式: **`YYYYMMDD.<authorId先頭6>`**（決定的・通信ゼロ・15B）。連番に見せたいなら base36 4桁（`20261226.3f9k`）。グローバル連番は分散合意コストが高いので採らない。
> - 既存ユーザーは**既存 username を維持**（空の新規だけ自動採番）。`yosiakefas` 特例コード不要。
> - 起動時 reclaim は「プレミアムで claim した handle のみ」に限定。
> - 登録年月日は identity の `created_at`（既存ファイルヘッダ）を使う。

### 4.1 廃止するもの

- 一般ユーザーの `@username` 先着 claim / release（owner 用の handle 契約は残存）。
- プロフィール編集の「Nama Pengguna」入力（一般ユーザーは自動IDで readOnly。owner のみ編集可）。
- 表示名からの `@handle` 生成。

### 4.2 新しい ID

- **ID = UTC登録日 + `.` + authorId由来の6文字**（例: `20261226.000123` / `20261226.3f9k`）。
  実装は `formatAutoProfileIdForAuthor`（authorId の FNV系ハッシュを base36 6文字）で、
  同じ identity なら端末をまたいでも同じ自動IDになる。
- 形式上は 24 バイト以内に収める。
- 表示は `@20261226.3f9k` のように @ を付けてよい。

### 4.3 特例

- 特定ユーザー名のハードコード特例は無い。`OWNER_DISCORD_USER_ID` の Discord OAuth app owner だけが
  編集可能な handle と claim を使える（`apps/web/src/features/onboarding/discord-user-id.ts`）。

### 4.4 将来: プレミアム機能としてのハンドル（claim / 変更）

- ハンドルの claim / 変更は**将来のマネタイズ（プレミアムユーザー向け）機能**として復活させる想定。
- 基本の ID は自動採番のまま、プレミアムは好きなハンドルを claim / 変更できる（旧ハンドルの release も可）。
- 実装には既存の handle 契約（先着 claim・owner 署名・release）を再利用する。現状は owner-only で利用中。

## 5. 契約との対応（現行実装）

| 項目 | 現行 |
|---|---|
| **案内板 (directory) 契約** | **Directory v2**（固定1インスタンス・空 parameters）。現行の Board/Chunk/Profile/Identity Backup の code hash と4種 retired 一覧を持つ。admin 署名で更新し、root は `ROOT_ADMIN_ID` 固定 |
| timeline 契約 | **Board（UTC日ごと）＋Chunk v4（開始時刻ラベルごと）**。`comments_enabled`/`extra` は署名対象。retired は自動移行で運ぶ |
| presence | **廃止**。Directory v2 に presence は無い。最終活動は Profile `updated_at` とタイムライン活動から導出 |
| handle 契約 | 一般ユーザーは自動プロフィールID（claim なし）。owner と将来のプレミアム用に既存 handle 契約（claim/release）を残す |
| person bundle | 実装済み（プロフィールの正は Profile 契約。箱はミラー） |
| ローカル DB | SQLite SSOT: `timeline_posts` / `timeline_outbox` / `timeline_tombstones` / `timeline_likes` / `timeline_views` / `timeline_reactions` / `wire_id_map` / `user_profile` |

## 6. 未決（実装時に決める）→ 現行の決着

決まったこと（現行）:
- **案内板は Freenet 契約**（Directory v2・固定キー・空 parameters・admin 署名済み state）。root は `ROOT_ADMIN_ID` 固定。アプリは鍵を持たず検証のみ。
- **presence は廃止**（専用契約は使わない）。
- **`comments_enabled` は署名対象**（欠落 `None` はオープン）。
- **ローカル記録**は `timeline_views` / `timeline_reactions` / `wire_id_map` を新規テーブルで追加済み。
- ドリフト解消: `docs/FREENET_SOCIAL_TIMELINE.md` の旧「剪定」記述は fail-closed 拒否へ訂正済み。

残る運用課題（詳細は正本 §5）:
- 「30日」の判定は端末時計と取得不能時 fail-open に依存する（未知は Active）。
- 減衰は読み取り側で判定して表示しない論理削除（保存バイトは消えない）。
- 契約は現在時刻を持てないため、過去日ラベルへの書き込み自体はクライアント責務。
