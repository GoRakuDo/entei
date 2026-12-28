# FREENET_SOCIAL_TIMELINE — 分散型イマージョンSNS ＆ プラットフォーム計画

> **⚠️ 本書は履歴・検討資料です。** 現行の本番仕様の正本（SSOT）は
> [`docs/FREENET_PRODUCTION_ARCHITECTURE.md`](./FREENET_PRODUCTION_ARCHITECTURE.md) です。
> 現行の契約ピン値・不変条件・同期/減衰仕様はそちらを参照してください。
>
> **状態:** 第1フェーズ設計確定
> **対象:** Entei ホーム（`/`）、Freenet P2P分散ネットワーク連携、および全4フェーズ計画
> **方針:** 中央集権サーバーを一切持たず、P2P（Freenet）上で世界中の学習者が学習記録・採掘成果・感想を共有できる検閲耐性SNSプラットフォームを構築する。

---

## 1. 全体ロードマップ（全4フェーズ計画）

- **第1フェーズ【分散SNSホーム ＆ Freenet基盤】（本仕様）**
  - ホーム画面（`/`）を「みんなのイマージョンタイムライン」に刷新。
  * Freenetコントラクトと連携し、サーバーレス・P2Pで学習活動（視聴・採掘・投稿）を分散同期。
- **第2フェーズ【Tauriアプリ化 ＆ EizouDen Rust統合】**
  - デスクトップ（Windows/Mac/Linux）およびAndroid（APK）向けTauri v2基盤を構築。
  - 外部Goバイナリ（Sidecar）を廃止し、動画取得・ストリーミングエンジンをRustネイティブに統合（単一実行ファイル/単一APK化）。
- **第3フェーズ【開発者向けモジュール機構 ＆ Yomitanプラグイン】**
  - Obsidian風のTypeScriptプラグイン仕組み（`manifest.json` + `main.js`）を開通。
  - 公式第1号プラグインとして `@gorakudo/yomitan-headless` を内蔵し、字幕ホバー辞書検索・採掘をプラグイン化。
- **第4フェーズ【ネイティブAnkiDroid直結 ＆ プラットフォーム公開】**
  - Android版にて、ContentProvider（`FlashCardsContract`）を直叩きするプラグインを実装。HTTPサーバー不要・1タップ直接採掘を実現。
  - 一般開発者向けプラグイン公開・コミュニティマーケットプレイスを解禁。

---

## 2. 第1フェーズ：分散型イマージョンSNSホーム（`/`）設計

### 2.1 目的
従来の静的なランディングページから、アプリを開いた瞬間に世界中の日本語学習者の生きた活動がリアルタイムに流れる「没入型ソーシャルフィード」へと生まれ変わらせる。

### 2.2 フィードに流れる3種類のカード種別

1. **イマージョン視聴カード (`ImmersionSessionCard`)**
   - 誰が・何の作品を・何分間視聴したかを自動またはワンタップで共有。
   - 表示要素: ユーザーアバター、ユーザー名、作品タイトル、エピソード番号、ポスター画像、視聴時間（例: `42分間イマージョン達成`）、視聴日時。
2. **採掘（Mining）成果カード (`MinedSentenceCard`)**
   - 学習者が作品からAnkiへ採掘したセリフ・表現を共有（他の学習者にとっても有益なi+1例文になる）。
   - 表示要素: ユーザーアバター、ユーザー名、採掘単語、対象セリフ文、作品名、タイムスタンプ、（可能であれば音声プレビュー）。
3. **学習者ポスト・感想カード (`CommunityPostCard`)**
   - 作品の感想や学習の気づきを自由に投稿（最大360バイト＝`TIMELINE_POST_MAX_BYTES`。日本語なら120文字）。
   - 上部の投稿フォーム（`FeedComposer`）から直接投稿可能。

### 2.3 UIレイアウト構造（OKLCHデザイン準拠）

- **デスクトップ (≥768px)**:
  - 2カラムまたは3カラムレイアウト：
    - **中央メインカラム**: 投稿作成フォーム（`FeedComposer`）＋ 無限スクロールSNSタイムライン（`TimelineFeed`）。
    - **サイドカラム**: 自分の本日のイマージョンサマリー、クイックプレイヤー起動ボタン、トレンド作品一覧。
- **モバイル (<768px)**:
  - 1カラムの縦長SNSレイアウト。上部にクイック投稿バー、下にカードフィード。下部には既存の浮遊Pillドック（`DestinationDock`）を維持。

---

## 3. Freenet P2P分散同期アーキテクチャ

### 3.1 ゼロサーバー・プライバシー原則
- 企業や中央管理者が運営するリレーサーバー・データベースは一切設置しない。
- ユーザーアカウントは「ログイン/パスワード」ではなく、ローカルの公開鍵/秘密鍵ペア（またはFreenetのコントラクトアドレス）で自律的に識別する。
- すべての投稿・視聴記録・プロフィールはFreenetのStateとしてネットワーク全体にゴシップ（分散共有）される。

### 3.2 コントラクト設計

1. **ユーザープロフィール・コントラクト (`UserProfileContract`)**
   - 各ユーザー固有のState。`name`、`bio`、`avatar`、公開鍵署名を保持（`docs/PROFILE.md` のデータモデルをFreenet Stateへマッピング）。
2. **タイムライン・インデックス・コントラクト (`TimelineFeedContract`)**
   - コミュニティ全体の最新投稿・アクティビティ参照ハッシュのリングバッファ（最新N件の投稿IDリスト）。
   - 各ノードが購読（`subscribe`）し、新しい活動が書き込まれるとP2Pで即時リアルタイム通知される。

### 3.3 クライアント接続レイヤー
- **Web環境**: `@freenetorg/freenet-stdlib` SDKを用い、ローカルノード（WebSocket API）と通信。ノード未起動時のフォールバックとしてローカルキャッシュフィードを表示。
- **Tauri環境（第2フェーズ以降）**: Tauriアプリ内部でRustクライアント（または埋め込みFreenetノード）が透過的に接続し、完全ゼロ設定で稼働。

---

## 4. 既存サブシステムとの統合

- **`docs/PROFILE.md`**: ローカルの `entei.profile.v1` をFreenetの `UserProfileContract` と相互同期可能にする。
- **`docs/AUDIO_PLAYER.md` & `PlayerApp.tsx`**: 視聴セッション完了時、およびAnki採掘完了時に、本人のオプトイン設定（「タイムラインに共有する」トグル）に基づき自動的にフィードカードを生成してコントラクトへプッシュする。
- **`docs/NAVIGATION_BAR.md`**: TopBar および DestinationDock の「Home」を「Timeline / ホーム」として位置づけを更新する。

---

## 5. 実装記録（第1フェーズ UI 先行分）

モックアップ（コンポーザー＋タイムライン）に基づく UI を Home に実装した。ネットワーク同期はまだ無く、投稿は端末内に留まる。

| 追加ファイル | 役割 |
| --- | --- |
| `apps/web/src/components/home/TimelineFeed.tsx` | Home の React 島。コンポーザー（`FeedComposer` 相当）＋投稿リスト（`TimelineFeed` 相当）を1アイランドで担当 |
| `apps/web/src/features/timeline/timeline-store.ts` | 型・シード投稿・`entei.timeline.v1` 永続化・相対時刻整形・ハンドル生成 |
| `apps/web/src/styles/timeline.css` | OKLCH トークンのみ使用した見た目（区切り線は `oklch(1 0 0 / 0.1)`） |
| `apps/web/tests/timeline-store.test.ts` / `timeline-feed.test.tsx` | 純ロジックと島の振る舞い |

- **配置**: `apps/web/src/pages/index.astro` は旧ヒーロー・Roadmap・ThanksTo・LocalFirstNote・Footerを撤去し、`<TimelineFeed client:load />` のみをレンダリング。デスクトップは中央寄せ読み列（最大 42rem）、モバイルは共有ガター（1rem）で端まで使う。
- **UI調整（2026-11-04）**: アバターフレームを尖った六角形から滑らかな「角丸六角形（SVG ベジェ曲線 clipPath）」に変更。アクションボタン・Publishボタンの高さをすっきり引き締まった 32px（Pill型）に統一し、左右パディング（16px / 24px）でバランスを最適化。Home の下部余白（padding-bottom）を縮小し、`showFooter={false}` でフッターを非表示化。
- **永続化**: ローカル投稿と Like 状態のみ `entei.timeline.v1` に保存。シード投稿はコード側に残すため、コピー変更が既存ユーザーにも反映される。
- **状態**: `Like` はトグル＋永続化、`Share` は投稿本文をクリップボードへコピー、`Comment` は返信 UI が未実装のためコンポーザーへフォーカスする（死んだボタンを作らないため）。
- **i18n**: `Dictionary.timeline` を id/ja/en に追加。相対時刻は `Intl.RelativeTimeFormat` に任せ、単位名の翻訳キーを持たない。
- **フィード挙動（2026-11-04 追加）**: ① **最新順** — `mergeTimelinePosts` はローカル投稿とシードを結合した全件を `createdAt` 降順で厳密にソートする（配列位置ではなく実時刻。同時刻は安定ソートでローカル→シード）。② **Pull-to-Refresh（モバイル）** — ページ最上部でフィードを下へ引くと指の移動量に追従してインジケータが開き（上限 96px）、`PULL_REFRESH_THRESHOLD = 60px` を超えて離すとストア再読込（`now` 更新・localStorage 再同期・先頭 5 件にリセット）が走る。タッチリスナーは `passive: false` で張り、引いている間だけ `preventDefault()` する。③ **無限スクロール** — 初期表示 `INITIAL_VISIBLE_POSTS = 5` 件、フィード末尾の sentinel（`<ul>` の外・`aria-hidden`）が `IntersectionObserver`（`rootMargin: 200px`）で見えたら `LOAD_MORE_STEP = 5` 件ずつ追加し、全件表示後は `entei-timeline-end` の終端ラベルを出す。④ **デスクトップ新着ポーリング** — `NEW_POSTS_POLL_INTERVAL_MS = 30_000` の間隔と他タブの `storage` イベントでストアを差分チェックし（`matchMedia('(min-width: 768px)')` が真のときのみ）、未表示の投稿は画面へ流し込まずコンポーザー直下のピル `entei-timeline-new-posts`（`新しいポストを{n}件表示`）に留める。クリックで採用して `window.scrollTo({ top: 0, behavior: 'smooth' })` により先頭へ戻る。現時点のポーリング元はローカルストアだが、このフックが後続フェーズの Freenet 同期の差込口になる。
- **未実装（意図的）**: `ImmersionSessionCard` / `MinedSentenceCard`、サイドカラム（本日のイマージョン概要・トレンド作品）、Freenet コントラクト同期。いずれも後続フェーズ。

### 2.4 ポスト詳細（スレッド）ビュー（2026-11-04 追加）

ポストをタップ/クリックすると、フィードを置き換えて Twitter/X 型のスレッドビューが開く。データは引き続き端末内のみ（ネットワーク同期なし）。

- **遷移**: ポストカードの head + body（`role="button"`、Enter/Space 対応）または `Comment` ボタンで `selectedPostId` を立てる。`window.history.pushState({ enteiTimelinePost })` を積むため、ブラウザの戻る/戻るジェスチャ（`popstate`）でもフィードへ戻る。
- **レイアウト**: スティッキーヘッダー（`← 戻る` 36px ピル + タイトル `ポスト`）→ 親ポスト（48px 角丸六角形アバター + 著者名 + メタ行の `ハンドル · 相対時刻`・本文・アクション行は `Like` / `Share` の 2 つのみ。`Comment` ピルはフィード行専用で、詳細ビューでは返信コンポーザーが受け持つ）→ 返信コンポーザー（アバター + 入力 + `返信` 36px ピル、`--entei-btn-color`）→ 返信リスト（`--entei-touch-min` = 44px 角丸六角形アバター・名前・メタ行の `ハンドル · 相対時刻`・本文、`oklch(1 0 0 / 0.06)` の細い区切り線）。親ポスト・返信とも時刻は本文の外ではなく著者メタ行に入る。
- **返信データ**: `TimelineComment { id, postId, author: TimelineAuthor, text, createdAt }`。シード返信は `TIMELINE_SEED_COMMENTS`（`SEED_BASE` 基準の相対時刻）としてコード側に置き、端末内で書いた返信のみ `entei.timeline.v1` の `comments` に保存する。`comments` を持たない旧ペイロードもそのまま読める（schemaVersion は 1 のまま）。
- **スレッド順序**: `TimelineFeed` の `threadCommentsFor` がローカル返信 + Freenet の `parent` 付き投稿 + シードを `createdAt` 昇順で結合するため、ローカル返信は配列位置ではなく実時刻で会話に挟まる。
- **カード面とスティッキーヘッダー（レビュー反映）**: ポストのホバー面は `.entei-timeline-post`（カード全体）が持ち、`padding-inline: var(--entei-space-8)` + `margin-inline: calc(var(--entei-space-8) * -1)` で外側に広がるため、アクション行（Comment/Like/Share）も同じハイライト内に入る。この inline padding は `:hover` ではなく基本ルールに置き、ホバー時のテキストずれを防ぐ。詳細ビューの親ポスト `.entei-timeline-detail-post` も同じ 8px の inline inset（`padding: var(--entei-space-16) var(--entei-space-8) var(--entei-space-24)`）を持ち、アクション行の `-8px` 引き出しと打ち消し合って Comment アイコンが本文の左端に揃う。モバイル（`max-width: 767px`）ではピルの inline padding が 16px → 12px に縮むため、引き出しを `-4px`（`--entei-space-4`）にして `12px - 4px = 8px` となり、本文の 8px インセットと完全に一致して Comment アイコンの左端が揃う。スティッキーヘッダーは `linear-gradient(to bottom, var(--entei-bg) 80%, color-mix(in oklch, var(--entei-bg) 0%, transparent))` のグラデーションマスクで、スクロールした本文が戻るボタンに透けるのを防ぎつつページ背景と連続させる。padding は規約 #1804 に従い `--entei-space-8` 未満を使わない。
- **Like数**: シード投稿のみ `TIMELINE_SEED_LIKE_COUNTS`（`seed-1`=5 / `seed-2`=12 / `seed-3`=42 / `seed-4`=8）のベースラインを持ち、端末内の投稿は 0 から自分の Like 分だけ増える。表示は `TimelineFeed` の `derivedLikeState` = ベースライン + LikeSet 集計（v3 契約、v3 配線前の記述では `countTimelineLikes`）で導出する。
- **i18n**: `back` / `backAriaLabel` / `postTitle` / `replyPlaceholder` / `replySubmit` / `replySubmitAriaLabel` / `noComments` を id/ja/en に追加。Like数のバッジは i18n キーを持たず、`formatMetricCount`（`1.2K` / `3M` のコンパクト表記）でボタン内にインライン整形する。ラベルはフィード行・詳細ビューとも1回だけ計算し、空文字（=0）のときはバッジ `<span>` 自体を描画しないため、左右の余白が偏らない（aria-label 用のラベルは空文字のまま `actionLabel` に渡す）。

### 2.5 InputGroup（block-end 一体型コンポーザー）（2026-11-08 追加）

新規投稿フォーム（`entei-timeline-composer`）および詳細ビューの返信フォーム（`entei-timeline-reply-composer`）を、shadcn/ui の `InputGroup`（`block-end` パターン）に準拠した一体型ボックスへ刷新。

- **構造**: 外側の統合コンテナ内に、上部〜中央の `<Textarea>` と下部（block-end）のアクション行（バイト数カウンター `0/360` ＋ `Publish` / `Balas` ボタン）がシームレスに収まる。入力枠とボタンが二段に分断される旧レイアウトを撤去。
- **フォーカス規約**: DESIGN.md §8.13 準拠。コンテナ全体に 2px の inset outline（`outline: 2px solid var(--entei-focus-ring); outline-offset: -2px`）を適用し、内部のテキストエリアは個別の外側リングを出さない。
- **ボタンスタイル**: `--entei-btn-color`、ホバー時テキスト金色（`--entei-status-locked`）。

## 6. 実装記録（第1フェーズ Freenet コントラクト最小版・2026-12-19 追加）

タイムライン同期の実証を最優先し、Freenet コントラクトを1つだけ追加した。署名・認証は未実装（後述）。Web 側の配線（`apps/web/**`）は別タスク。

| 追加ファイル | 役割 |
| --- | --- |
| `crates/entei-freenet-contract/Cargo.toml` | `cdylib` + `rlib`。`freenet-stdlib = "0.12.4"`（freenet-core workspace と同一バージョン） |
| `crates/entei-freenet-contract/src/lib.rs` | `#[contract] impl ContractInterface`（state / delta / convergent merge / summary / delta-from-summary） |
| `crates/entei-freenet-contract/tests/timeline.rs` | dedup・順序非依存・idempotent・window truncate・summary delta・バイト上限・署名検証のユニットテスト（署名付き投稿で実行） |
| `crates/entei-freenet-contract/freenet.toml` / `initial_state.json` | `fdev` 用の contract 設定と初期状態（`[]`） |
| `crates/entei-freenet-contract/wasm/entei_freenet_contract.wasm` | **同梱用**のビルド済みコントラクト（git 追跡。更新手順は §6.5） |

### 6.1 State 形式

State は `EnteiPost` の裸の JSON 配列（新しい順、最大 `MAX_POSTS = 200` 件）。クライアントは前後のラッパー構造を持たない。

```json
[{"id":"<blake3 hex>","author":"@handle","message":"...","created_at":1730000000000}]
```

- **Delta** は 1 件の post オブジェクト、または post 配列。`parse_posts` が両方を受け付けるため、単発投稿と全状態同期が同じ経路を通る。
- **`id`** はクライアントが算出する（この最小版当時は author + message + created_at の blake3 hex を想定していたが、**現在は不変論理ID v4** が正: `post`/`reply` は `kind/author/parent/created_at/message`、`like`/`delete`/`purge` は `kind/author/parent` のみから導出し、`name`/`handle`/`reply_to_copy`/`comments_enabled`/`extra` は署名で保護しつつ ID からは除外する。詳細は `docs/FREENET_PRODUCTION_ARCHITECTURE.md` INV-1）。
- **`created_at`** は **Unix ミリ秒**（クライアント時計）。順序付けにのみ使い、信頼には使わない。
  （以前のこの節は「Unix 秒」と書いていたが、クライアントも `TimelinePost.createdAt` も最初からミリ秒だった。実装は変えずドキュメント側の誤記を訂正した。）
- **サイズ上限**: `message` は **360 UTF-8 バイト**（`MAX_MESSAGE_BYTES`）、`author` は **64 バイト**（`MAX_AUTHOR_BYTES`）。`MAX_POSTS` が「何件」を制限するのに対し、この2つが「1件あたり何バイト」を制限する。
  - バイト上限であって文字数上限ではないのは、守りたいのが各レプリカのメモリと帯域だから（360 文字の CJK は 1,080 バイトになり ASCII の3倍を占める）。
  - UI の投稿上限もこの **同じバイト数**（`TIMELINE_POST_MAX_BYTES = FREENET_MAX_MESSAGE_BYTES`）で、composer のカウンタもバイト表示。以前は UI 側だけ 360 **文字**だったため、日本語200文字（600バイト）の投稿がローカルには全文残るのにピアには120文字で届いていた（無言の欠落）。「書いたもの＝公開されるもの」を一致させるため、上限判定はバイト基準に統一した。
  - クライアントは公開前に念のため切り詰める（`truncateUtf8`）。この上限は悪意ある／バグったピアを縛るためのもの。

### 6.2 収束（convergent merge）

`update_state` は post 集合上の idempotent commutative monoid（Raven の `user-shard` と同じ設計）:

1. **`id` で dedup**（grow-set）。
2. 同じ `id` で本文が異なる場合は `(created_at, author, message)` の全順序で勝者を決める — 到着順ではなく2レコードのみの関数なので、レプリカが分岐しない。
3. `(created_at, id)` 降順にソートし、`MAX_POSTS` に truncate。

`validate_state` は state が解読可能・全 post の id が非空・`author`/`message` が空でなくバイト上限内・件数が `MAX_POSTS` 以下・id が重複しないことを検証する（重複は `update_state` が dedup で保証する不変条件と同じ）。`validate_delta` は delta 側に同じ規則を適用する（件数超過もバイト上限超過も fail-closed で拒否）。

### 6.3 summary / delta

- `summarize_state` は post id のソート済みリストだけを返す（state 全体を返すと delta 計算が成立しないため。stdlib の契約上、state 相当サイズの summary は禁止）。
- `get_state_delta`（= `state_delta_from_request`）は summary に無い post のみを返し、既に同期済みのピアには**0 バイトの delta**を返す（ネットワークはこれを「収束済み」と解釈してブロードキャストを省く）。

### 6.4 key 算出

Freenet の contract key は **WASM コードハッシュ + parameters** から決まる。タイムラインは parameters をシャード番号（空 = デフォルトシャード、`"0"`, `"1"` …）として使い、同じ WASM のまま複数インスタンス（シャード）に分散できる（`timeline-shards.ts` / §10.15）。

**⚠️ この `GhEZ…` とシャード `35ZF…`/`HLpt…` はすでに retired（旧世代）であり現行キーではありません。** 現行は 1日1 Board（`YYYY-MM-DD`）＋1チャンク1契約（`YYYY-MM-DD HH:MM:SS.mmm[-N]`）で、code hash と実例 instance id は `docs/FREENET_PRODUCTION_ARCHITECTURE.md` のピン値表を正としてください。

（履歴当時のデフォルトシャード: `GhEZUH46iFuRVC1qMXrUr9MWaJX33bucazcq9coqoU8j`、shards: `0` = `35ZFQWLV5xKncXm8SZwg4Y88n1zdtTfHCSjCFaUoUYeC`, `1` = `HLptwVeoccCEcVEsQRpv6yuZkPzLRH7rvnBK36xwBvT1`。旧 `DYJf…`/`GT7n…`/`2cwE…`、`CW7m…`/`2FxSf…`/`Eype2…`、`AA18…`/`7f5j…`/`5kK1…` も retired。）

シャード例: parameters `"0"` → `35ZFQWLV5xKncXm8SZwg4Y88n1zdtTfHCSjCFaUoUYeC`、`"1"` → `HLptwVeoccCEcVEsQRpv6yuZkPzLRH7rvnBK36xwBvT1`（実際の id は Rust の `freenet_timeline_shard_id` が返す値が正）。

（v2 の `CLjrNoEsQjCZTwnxDVk8iArfBhCCxxP4yXW9ydUEQbPi`、v1 の `97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C`、それ以前の `2CPEvAEPAWFLcwFEyFynbLZB741qSPnUUugjghXbQLby` / `E9wbp7DrGjqxeGpz1VkkWxbe6C6etdTUqAxiCYeQ9mHu`、直前 v3 の `E6ZhdbNVqbiRHgV77hxgo8jS49WNNB7SCQ147P9mXyoJ` はすべて `RETIRED_TIMELINE_CONTRACT_IDS` に登録済みの廃止契約だが、起動時には削除せず移行元の読み取り専用データとしてローカルノードストアに残す。削除は web が移行成功後に `freenet_retired_contract_purge` で明示的に要求したものだけを次回起動時に適用する。）

```bash
# WASM をビルドしてキーを確認する
cargo build --target wasm32-unknown-unknown --release \
  --manifest-path crates/entei-freenet-contract/Cargo.toml
fdev get-contract-id --code \
  target/wasm32-unknown-unknown/release/entei_freenet_contract.wasm
```

- 生成物: `target/wasm32-unknown-unknown/release/entei_freenet_contract.wasm`（v3 は約 483 KB）。
- **コードを1バイトでも変えるとキーが変わる**ため、公開後の変更はコントラクトキーのローテーション（＝別タイムライン）になる。依存バージョン（`freenet-stdlib`）もキーに影響するので、意図的な移行として扱う。
- `initial_state.json` は `{"posts":[],"likes":[]}`（空タイムライン、v3 の封筒形式）。
- キーの更新箇所（**現行**）: `crates/entei-freenet-contract/wasm/` の WASM、`src-tauri/src/freenet_node.rs` のピン値テスト、`apps/web/src/features/timeline/freenet-timeline.ts` の `FREENET_TIMELINE_CURRENT_CHUNK_CODE_HASH` / `FREENET_TIMELINE_CURRENT_BOARD_CODE_HASH`。旧 `TIMELINE_CONTRACT_ID` / `FREENET_TIMELINE_CONTRACT_ID` という固定キー定数はもう存在しない（現行は parameters から per-day/per-label に instance id を導出する）。`src-tauri` のテストが「埋め込み WASM のハッシュ == ピン留めした id」を検証するので、ずれると `cargo test --lib freenet_node` が落ちる。

### 6.5 コントラクト WASM の更新手順（ソースを変えたら必ず実行）

コントラクトのソースを変更しても、**アプリが同梱している WASM は自動では更新されない**。手順を踏まないと「アプリは旧キーをホストし、Web UI は新キーを読みに行く」という無言の空タイムラインになる（アプリのテストはこれを検出する）。

1. ソースを直す: `crates/entei-freenet-contract/src/lib.rs`
2. テスト: `cargo test --manifest-path crates/entei-freenet-contract/Cargo.toml`
3. WASM を再ビルド（**release** 必須。debug WASM はノードの PUT で拒否される）:
   ```bash
   cargo build --target wasm32-unknown-unknown --release \
     --manifest-path crates/entei-freenet-contract/Cargo.toml
   ```
   反復中だけ速い `--profile wasm-fast`（フル 1 分強）も使えるが、**ビルド設定が変わると
   WASM のバイト列＝コントラクトキーも変わる**ので、その成果物を同梱用へコピーしてはならない
   （出荷は必ず `--release`）。
4. 同梱用に差し替え（このディレクトリが git 追跡対象。`target/` は `.gitignore` されているので直接は同梱できない）:
   ```bash
   cp target/wasm32-unknown-unknown/release/entei_freenet_contract.wasm \
      crates/entei-freenet-contract/wasm/entei_freenet_contract.wasm
   ```
5. 新しいキーを算出: `fdev get-contract-id --code crates/entei-freenet-contract/wasm/entei_freenet_contract.wasm`
6. キーを3箇所（上記 §6.4）と `apps/web/tests/freenet-timeline.test.ts` の期待値に反映
7. 検証: `cargo test --lib freenet_node`（src-tauri）が緑であること

### 6.6 未実装（意図的・将来課題）

> **⚠️ 履歴注記:** この最小版当時の「署名・認証は省略」はすでに解消済みです。現行は Ed25519 署名・author 束縛・不変論理ID v4 が Chunk v4 契約で強制されています。

**署名・認証は省略している。** `author` と鍵の対応を検証しないため、現状は誰でも任意の `author` 文字列で投稿でき、なりすましを防げない。順序・件数・dedup は保護されているが、 authorship（誰が書いたか）は保護されていない。将来は parameters に公開鍵を載せる（または `EnteiPost` に署名バイト列を追加する）方式で、`validate_delta` で署名検証を強制する。これは post の wire 形式を変えるため、コントラクトキーのローテーションを伴う意図的な変更になる。

## 7. 実装記録（Home フィードの Freenet 実配線・2026-12-19 追加）

コントラクト公開（§6）に続き、Home のタイムラインをローカル Freenet ノードへ実際に配線した。UI は従来どおりで、ネットワークは**ベストエフォートの追加レイヤ**として重なる。

| 追加/変更ファイル | 役割 |
| --- | --- |
| `apps/web/src/features/timeline/freenet-timeline.ts`（新規） | WebSocket クライアント・接続待ち・get/subscribe/update・純関数パース |
| `apps/web/src/features/timeline/timeline-store.ts` | `mergePostsById` を export 化（フィードと Freenet マージの共有） |
| `apps/web/src/components/home/TimelineFeed.tsx` | 接続 → `loadState` → `subscribe`、投稿時の `publishPost` |
| `apps/web/tests/freenet-timeline.test.ts`（新規） | パース・変換・マージ・update 抽出の純関数テスト 20 件 |

### 7.1 接続とデータ経路

- エンドポイントは `ws://127.0.0.1:7509/v1/contract/command`（`VITE_FREENET_TIMELINE_WS_URL` で上書き可）、トークンは空文字（ローカルノード）。
- コントラクトキーは `ContractKey.fromInstanceId(CONTRACT_ID).bytes()` を **instance / code 両スロット**に渡して構築する（この形でのみローカルノードが応答することを実測確認）。
- `connect()` はソケットの OPEN を最大 5 秒待つ。ノード不在なら `false` を返して**静かに終了**し、例外もトーストも出さない。
- **get は直列化**する（stdlib はリクエストに id を振らず、1本のソケットの応答を「最も古い未解決リクエスト」に対応させるだけなので、並列発行は応答の取り違えを招く）。
- `subscribe` の更新通知と **60 秒ごとの再 GET** の両方が `onPosts` を叩き、`mergeRemotePosts` が id で dedup する。通知が落ちても次の再 GET で収束する。

### 7.2 wire ↔ フィードの変換

- `parseFreenetState` は State（配列）でも delta（単一オブジェクト）でも受け、NUL パディングを除去し、壊れた JSON は `[]`、壊れた要素はその1件だけ捨てる。
- 受信は **fail-closed**（`parseSignedFreenetPost`）。コントラクトと同じ検証を web でも先に行い、次のいずれかに当たる post は**表示せず drop** する: 旧形式（`handle`/`pubkey`/`sig` 欠如）、空フィールド、バイト上限超過（`message` 360B / `handle` 64B / `author` 64B / `pubkey` 128 hex / `sig` 512 hex）、`pubkey`/`sig` が小文字 hex でない。**切り詰めはしない** — 署名済みの本文を切ると「どの署名もカバーしていないテキスト」を表示することになるため。壊れた 1 件が他の post を巻き込むことはない（要素単位で drop）。
- 送信側は JS で組み立てない。`freenet_timeline_sign_post`（Rust）が正準 id・正準 payload・署名を作り、返ってきた wire post をそのまま publish する（§10.3/§10.4）。
- `created_at`（epoch ms）→ `createdAt`、`handle` → `authorName`/`authorHandle`（wire の handle は既に `@slug` なのでそのまま使う。`@` が無い場合のみ補う）、`author`（identity id）→ `authorId`、avatar は同梱の `/avatars/1.webp`。
- リモート投稿は**永続化しない**（ネットワーク自体がストアなので、マウントごとに再取得する）。ローカル投稿は従来どおり localStorage / SQLite が真実源で、Freenet へは**追記のみ**。
- **マージはローカル優先**（`mergeFeedPosts(local, remote)`）。自分の投稿がネットワークから戻ってくるときは wire のフィールドしか持たない（`author` = 派生ハンドル、アバターは既定）ので、remote 優先にすると60秒再 GET のたびに自分の投稿が `@handle` / `/avatars/1.webp` に書き換わる。remote は「この端末が知らない id」を埋めるためだけに使う。
- `mergeRemotePosts` の同一 id 競合はコントラクトと同じ全順序 `(created_at, author, message)` で決める（文字列比較は UTF-8 バイト順。JS の `<` は UTF-16 順なので、絵文字と BMP 上位文字の間で Rust と判定がずれ、レプリカが分岐する）。
- ローカル投稿の publish はベストエフォート: 失敗してもローカル投稿は成立し、ロールバックしない。

### 7.3 実測 E2E（ローカルノード稼働中）

`FreenetTimelineClient` を実際に接続して確認した結果:

1. `loadState()` が既存2件（`smoke-2` / `smoke-1`）を返した。
2. `publishPost` で新規1件を送信 → 直後の `loadState()` が3件になり、送信した id を含んでいた。
3. `subscribe` 中に別の投稿を publish → 通知コールバックが新規 id を受信した（`e2e-sub-*` ほか）。
4. フィード形への変換とマージが期待どおり（新しい順・`@yosia` ハンドル・round-trip 一致）。

## 8. 実装記録（アプリ内蔵ノードによるコントラクト自動ホスト・2026-12-21 追加）

レビュー指摘の2つの BLOCKER を解消した。アプリは自分のプロセス内でノードを起動し、そのノードがタイムラインコントラクトを必ずホストした状態でクライアント API を開く。

### 8.1 Tauri アプリ origin の信頼（submodule: freenet-core）

**症状**: パッケージ済みアプリの WebView origin は `http://tauri.localhost`（macOS/iOS は `tauri://localhost`）。これは loopback でも `allowed-host` でもないため、クライアント API の WebSocket upgrade が全分岐で拒否され **403**。アプリは自分の内蔵ノードに接続できなかった。

**修正**: `crates/core/src/client_events/websocket.rs` に `is_tauri_app_origin` を追加し、`permission_prompts.rs` の `is_origin_trusted` に第4の分岐として組み込んだ。

- `is_localhost_origin` は**触っていない**（「localhost とは何か」の意味を保つため、別の述語に分けた）。
- 安全性の根拠: `tauri.localhost` は OS が解決しない名前で、Tauri の WebView2/WKWebView がプロセス内で応答する。したがってこの origin を提供できるのはこのマシン上の Tauri アプリだけで、それは生ソケットを直接開けるのと同じクラスのプロセス。ノードの待ち受けは loopback のままで、リモート到達性は広がらない。
- 一致は完全一致（`http://` / `https://` / `tauri://`、任意のポート）なので `http://tauri.localhost.evil.com` は拒否され続ける。`Origin: null` も従来どおり拒否。

### 8.2 コントラクトの自動 PUT

- **同梱**: `crates/entei-freenet-contract/wasm/entei_freenet_contract.wasm`（git 追跡。`target/` は ignore されるため直接は同梱できない）。`src-tauri/build.rs` が `OUT_DIR` へコピーし cfg `entei_freenet_contract_wasm` を立てる。アーティファクトが無い場合も**ビルドは失敗させない**（アプリはローカル専用で動き続けるべき）が、起動時に `contract_not_bundled` を trace に残す。
- **PUT の位置**: 先にクライアント API の listen を開始し（事前 bind 済みリスナーをそのまま serve）、その後にエグゼキュータへ直接 PUT する（`freenet::local_node::put_contract`、submodule に追加した公開ヘルパ）、最後に `NodeConfig::build` → run。listen → hosting → build の順にする理由: Web の初回 WebSocket 接続が無音ソケットで 5 秒タイムアウトして再接続バックオフを最大 150 秒まで押し上げるのを防ぐ。hosting 中のクライアントリクエストはチャネルに溜まり、ノード起動後に処理される（ストアへの並行アクセスは無い）。listen 開始直後に `node_listening` を trace に記録する。
- **未ホストの判定**: 同じエグゼキュータへの GET が成功するかで決める（クライアントが見るものと必ず一致する）。ピン留めした id が parse できない場合（タイポ）は `contract_id_invalid` として区別する。
- **既ホスト時**: 何もしない（`contract_present`）。`[]` の再 PUT 自体は安全（コントラクトが no-op マージする）が、wasmtime で全 state を再検証する無駄があるため。
- **結果は trace journal**: `contract_present` / `contract_put`（実際のキーと `expected`）/ `contract_key_mismatch` / `contract_put_failed`（エラーメッセージと WASM バイト数）。`TimelineFeed.tsx` 側の `freenet_ready` / `freenet_offline` と合わせて追える。
- **実測**: `puts_the_bundled_contract_into_a_real_local_node_and_then_finds_it_hosted`（`cargo test --lib freenet_node`）が、**モック無しの実際のローカルエグゼキュータ**（一時ディレクトリ）に対して①未ホスト → PUT が成功しキーが（当時の）`TIMELINE_CONTRACT_ID` と一致、②直後のプローブが `AlreadyHosted` を返す、を検証する。現行は固定キー定数を持たず、ラベル/日付から導出した instance id をピン留めテストで検証する。

### 8.3 ノードのログ

ノードはライブラリとして使っているので `tracing` の購読者がおらず、ノード内の `error!` / `warn!`（コントラクト検証失敗、wasmtime の問題、クライアント API の拒否）が**すべて捨てられていた**。`freenet::config::set_logger(None, None, Some(&log_dir))` を起動時に呼び、`<app_data>/freenet-node/logs/` に書くようにした。新規依存は無し（freenet 側の既存実装をそのまま使う）。`set_logger` は失敗時に panic するので `catch_unwind` で囲み、失敗は `node_logging_failed` として trace に記録する。

### 8.4 PortBusy の再プローブ

`Attempt::PortBusy`（他のプロセスが 7509 を握っている）の待機を 30 分から **60 秒固定**（`PORT_BUSY_REPROBE_SECS`）に短縮した。ポートが空けば1分以内に拾えるようになり、それでも他プロセスのポートを毎秒叩くことはない。失敗ラダー（指数バックオフ、上限 1800 秒）は実失敗専用のまま変更していない。trace の `node_port_busy` には `cause: "port_occupied_by_other_process"` と `detail`（他プロセスが 127.0.0.1:7509 を占有中）を明示し、OS の bind エラー文字列だけを添える（トークン・合言葉などの秘密は出さない）。

### 既知の指摘（Known issues / Low findings）

プロジェクト規約（#1772）により記録：
1. `timeline-store.ts` の破損ポスト個別フィルタリング（`filter(isTimelinePost)`）および `<ul>` の `role="list"` に対する専用単体テストケースが未追加（実装自体は修正完了済み・動作確認済み）。次回テスト拡充時にアサーションを追加する。
2. タイムラインのアクションボタン（Comment/Like/Share/Publish）はユーザー指定により `min-height: 32px` に統一（プロジェクトの一般的な 44px タッチ規約より視覚的なコンパクトさを優先、WCAG 2.2 AA の 24px は上回る）。
3. 旧Home専用コンポーネント（`HubIdentity.astro` / `DestinationDock.astro` / `LocalFirstNote.astro` / `future-features.mdx`）は参照ゼロのファイルとして残存（削除はユーザー確認後に実施）。
4. `TimelineFeed.tsx` の pull-to-refresh 表示で、`aria-live="polite"` が `aria-hidden` 切り替えと同居しているため、スクリーンリーダーの読み上げが一部環境で不安定になる余地がある。将来のアクセシビリティ見直し時に常設の `role="status"` を `sr-only` に分離する。
5. ポスト詳細ビューは実装・ユニットテスト完了時点で Chrome 実表示によるビジュアルQAが未実施（開発サーバー未起動のため）。spacing/contrast/モバイルのスティッキーヘッダー重なりは次回表示確認時に検証する。
6. Freenet 由来の投稿はリモート専用の状態（`remotePosts`）で保持し、いいね・返信・Share は従来のローカル経路のまま。リモート投稿への返信はローカル保存で親 id を参照するが、返信自体は Freenet へは送っていない（返信の wire 形式は未設計）。
7. `TimelineFeed` の接続状態表示（接続中／オフライン）は今回意図的に未実装。ノード不在時は完全に無音でローカル動作のみになる。
8. ~~`FreenetTimelineClient.disconnect()` 後の再接続は行わない~~ → **撤回**（§9）。`disconnect()` は明示的な停止のみで、接続失敗・切断は指数バックオフで無限に再試行する。
9. **コントラクト WASM の同梱は手動**。`crates/entei-freenet-contract/src/lib.rs` を変更してもアプリの同梱 WASM は自動更新されない（§6.5 の手順が必要）。取りこぼしは `cargo test --lib freenet_node`（src-tauri）の「埋め込み WASM のハッシュ == ピン留め id」テストで検出する。
10. `remotePosts` はメモリのみなので、リモート投稿への Like は再マウントで消える（Like 自体も Freenet へは送っていない）。

## 9. 実装記録（バックオフ付き無限再接続・2026-12-22 追加）

レビュー MED 指摘: `connect()` は5秒待って失敗したらそのセッション中リトライしなかった。内蔵ノードは listen → hosting → build の順（§8.2。以前は listen 前にコントラクト PUT を行っていた）で、Android 冷起動で wasmtime のコンパイルが5秒を超えると「無音オフライン」のまま復帰しない。SNS としてあり得ないので撤回し、常駐再接続にした。

### 9.1 スケジュール

`freenetReconnectDelay(attempt)` が唯一の定義（純関数・テスト済み）:

- 1 s → 2 s → 4 s → 8 s → 16 s → 32 s → 64 s → 128 s → **2分30秒（150 s）で頭打ち**、以降は 150 s 間隔で**無限に**続ける。
- ジッタは**加算のみ**（最大 +20%）で上限も 150 s に clamp。フルランダムジッタだと単調性が壊れ、新しいクライアントが再試行中のクライアントより長く待つことがあるため。
- 正常に subscribe できた時点で `attempt` は 0 に戻る（次回障害は 1 s から）。

### 9.2 復帰経路（すべて同じバックオフに入る）

1. 初回 `connect()` 失敗（5 s タイムアウト含む）。
2. WS close / `onErr`（`handleConnectionLost`）。
3. subscribe の失敗。
4. オフライン中の `publishPost` 失敗。
5. 環境の復帰: `window` の `online` と `document` の `visibilitychange`（可視化時）で**即時リトライ**（バックオフを待たない）。

復帰後は必ず**再 subscribe → `loadState()` で取り直し**（オフライン中の通知は失われているため）。emit は従来どおり id マージ前提。

オフライン報告は**エッジトリガー**（`markOffline` / `markOnline`）で、状態遷移時のみ 1 回。connect タイムアウト・WS close・subscribe 失敗・リトライ周期は同じ障害を別々に検知しうるため、経路ごとに report すると trace が重複する（実測で `['offline','offline']`）。

### 9.3 pull-to-refresh

`FreenetTimelineClient.refresh()` が唯一の入口。未接続なら**バックオフをキャンセルして即リトライ**（`attempt` も 0 に戻す）、接続済みなら `loadState()` の再取得だけ。Home の `triggerRefresh`（pull ジェスチャと共通）がこれを呼び、結果は `freenet_pull_refresh` として trace に残す。

### 9.4 ソケット境界（レビュー対応）

- **subscribe は1本だけ**: `subscribe()` と `refresh()` は同じ `connect()` を共有するため、両方の継続が「未購読」を見て `api.subscribe()` を2回送りうる。stdlib のソケットは request id を持たないので2本目の応答が GET の応答を食う。`startSubscription()` を `subscribing` プロミスでメモ化し、失敗時のみ `null` に戻す。
- **ソケット同一性**: `handler()` は1ソケット専属で、`holder.socket !== this.api` の遅延 `onOpen/onClose/onErr` は無視する（タイムアウトで捨てた旧ソケットの幽霊イベントが新セッションを落とさない）。`handleConnectionLost()` は `api` を null にした後にそのソケットを `disconnect()` する。
- **60 s interval は接続中だけ**: `startRefreshLoop()` は購読成功時に起動し、セッションが死んだら止める。`handleConnectionLost()`（WS close / error）が `stopRefreshLoop()` を呼ぶ。**「切断中に閉じたソケットへ毎分失敗 GET が飛ぶ」わけではない**（`api` を null にした後は `loadState()` が即 `[]` を返すので tick は no-op）。実際の欠陥は **interval がセッションを生き延びる**ことで、再接続時に `startRefreshLoop()` が `refreshTimer !== null` の early return に当たり、新しいセッション用の interval が張り直されない（＝死んだセッションのタイマーが生き続ける）。停止することで「interval は常に現行セッションが所有する」が保たれる。
- **`disconnect()` は最終**: 以後の `subscribe()` は `disposed` 判定で即 `false` を返し、interval も wake リスナーも作らない。

### 9.5 UI とトレース

コンポーザのバイト上限 clamp は **IME 変換中は行わない**（`isComposing` 中は生の値を保持し、`onCompositionEnd` と送信時に clamp）。日本語は1文字3バイトで予算に早く達するため、入力ごとに clamp すると preedit が切れて変換が壊れる。

リトライは UI をブロックしない・トーストを出さない・エラー表示もしない。記録は `freenet_ready` / `freenet_offline` / `freenet_pull_refresh` の trace のみで、`onStatus` は同一状態の連続を抑制する（フラップでログを溢れさせない）。`disconnect()` は明示的な停止で、タイマー・wake リスナー・refresh ループをすべて解除する。

## 10. 本人性とプロフィール（①②③ 実装済み・本節は履歴）

> **状態:** ①（鍵生成＋署名付き投稿＋キー回転）を実装済み（§10.9 に実装記録）。② プロフィールコントラクトも実装済み（§10.11 に実装記録）。③ アバター共有も**実装済み**（Profile 契約の `avatar`/`avatar_mime` を厳密検証: `image/webp`/`image/png`/`image/jpeg` のみ、正準 base64、展開後 1..=64 KiB、`None` は mime 空必須。詳細は `FREENET_PRODUCTION_ARCHITECTURE.md` INV-6）。
> **根拠:** すべて実ファイルで確認。行番号は本節追記時点のもの。

### 10.1 現状の穴（再確認）

| 事実 | 根拠 |
| --- | --- |
| `EnteiPost` は `id/author/message/created_at` の4フィールドで署名フィールドを持たない | `crates/entei-freenet-contract/src/lib.rs:85-104` |
| `author` はハンドル文字列で鍵との対応を検証しない（誰でも他人の author で投稿できる） | 同 `:45-58`, `:130-138` |
| `validate_delta` は不正ポストを1件でも含むと delta 全体を拒否（fail-closed の既存方針） | 同 `:160-171` |
| 上限は `MAX_POSTS=200` / `MAX_MESSAGE_BYTES=360` / `MAX_AUTHOR_BYTES=64` | 同 `:60`, `:76`, `:81` |
| コントラクトキーは WASM コードハッシュ＋パラメータ（現在は空） | `freenet-stdlib-0.12.4/src/contract_interface/key.rs:32-52`、`:250-270`（`BLAKE3(code_hash ‖ parameters)`） |
| 現在のキーは 3 箇所＋テストにピン留め | `src-tauri/src/freenet_node.rs:46` / `:536`、`apps/web/src/features/timeline/freenet-timeline.ts:66-67`、`apps/web/tests/freenet-timeline.test.ts:395-396` |
| オンボーディングはモック（パスワードは保存されない） | `apps/web/src/components/onboarding/OnboardingApp.tsx:181-212`、`apps/web/src/pages/onboarding/index.astro:4-11` |

### 10.2 鍵ペアの方式（実ファイルで確認した「使える API」）

**結論: `freenet-stdlib 0.12.4` 自体には署名 API が一切ない。** レジストリのソースを全走査して `ed25519|ml-dsa|verify` に該当する暗号 API は無く、同 `Cargo.toml` の依存にも暗号クレートは無い。**検証はコントラクト crate が自前で依存を足して行う。**

Freenet 側の専用クレートは **`freenet-crypto = "=0.1.0"`**（`crates/freenet-core/crates/core/Cargo.toml:212` でピン留め）。アルゴリズム登録表（`freenet-crypto-0.1.0/src/alg.rs`）:

| AlgId | アルゴリズム | 公開鍵 | 署名 |
| --- | --- | ---: | ---: |
| `0x0001` `AlgId::ED25519` | Ed25519（`verify_strict`） | 32 | 64 |
| `0x0002` `AlgId::ML_DSA_65` | ML-DSA-65 (FIPS 204) | 1,952 | 3,309 |
| `0x0003` `AlgId::ML_DSA_87` | ML-DSA-87 | 2,592 | 4,627 |
| `0x0004` `AlgId::SLH_DSA_SHA2_128S` | `slh-dsa` feature 必須 | 32 | 7,856 |

**使える API（そのまま書ける名前）** — `freenet_crypto` の公開面（`src/lib.rs` の re-export、実装 `src/sig.rs`）:

- `SigningKeySet::from_seed(seed: &[u8;32], algs: &[AlgId]) -> Result<SigningKeySet, Error>`（`sig.rs:249`）— 32B の master seed から各アルゴリズムの鍵を BLAKE3 `derive_key` で導出。**永続化するのは seed であって鍵ではない**。
- `SigningKeySet::sign(&self, domain: &[u8], payload: &[u8]) -> Result<SignatureSet, Error>`（`:278`）
- `SigningKeySet::verifying_keys(&self) -> VerifyingKeySet`（`:271`）
- `VerifyingKeySet::to_bytes(&self) -> Vec<u8>`（`:314`）/ `VerifyingKeySet::from_bytes(&[u8]) -> Result<VerifyingKeySet, Error>`（`:306`）
- `VerifyingKeySet::verify(&self, required: &[AlgId], domain: &[u8], payload: &[u8], sigs: &SignatureSet) -> Result<(), Error>`（`:338`）
- `VerifyingKeySet::verify_exact(...)`（`:370`）— `required` 外の署名エントリも拒否。**符号化 set を state に保存・ハッシュするならこちら**
- `SignatureSet::to_bytes()`（`:411`）/ `SignatureSet::from_bytes(&[u8])`（`:403`）
- `key_set_id(domain: &[u8], keys: &VerifyingKeySet) -> Result<[u8;32], Error>`（`:441`）— 32B の鍵セット id。doc に**「contract parameters 用」**と明記
- `signed_message(domain, alg, payload)`（`:172`）— 署名対象のフレーミング `u32 BE len(domain) ‖ domain ‖ u16 BE alg ‖ payload`
- 定数: `HYBRID_DEFAULT = &[AlgId::ED25519, AlgId::ML_DSA_65]`（`alg.rs:92`）、`contains_post_quantum`（`:99`）、`MAX_SET_ENTRIES = 16`

**WASM 適合性**: `freenet-crypto` は `#![no_std]` + `alloc`、default features では `getrandom`/`rand` をリンクしないので wasm32-unknown-unknown で動く。MSRV 1.87。

**サイズと計算予算（設計を縛る制約）**:

- コントラクト実行には**壁時計の期限**がある: `RuntimeConfig::default()` は `max_execution_seconds: 5.0`（`crates/freenet-core/crates/core/src/wasm_runtime/runtime.rs:1095-1098`）。期限超過は `WasmError::Timeout` → コントラクト単位の cooldown（`.../contract/executor.rs:683-690`）。つまり **`validate_state` が 200 ポストを検証して 5 秒を超えるとコントラクト自体が隔離される**。
- hybrid（Ed25519 + ML-DSA-65）の署名は 3,385 B、公開鍵は 1,996 B。200 ポストで state は約 1.1 MB、検証コストも Ed25519 の十数倍。
- **推奨: v1 は `REQUIRED_ALGS: &[AlgId] = &[AlgId::ED25519]` のみ**（署名 70 B、公開鍵 38 B、200 ポストで state 約 150 KB）。wire はタグ付きエンコーディングのまま（hex 文字列）持つので、将来 hybrid に上げるときは定数と上限値の変更＋キーローテーションだけで済む。

### 10.3 投稿の署名

**wire 形式（v2）** — `EnteiPost` に 3 フィールド追加、`author` の意味を変更:

```json
{
  "id": "<hex: 履歴 v2 式 blake3(author || created_at_be || message)。現行 v4 は INV-1 の不変論理ID>",
  "author": "<base58(key_set_id(\"entei identity v1\", keys))>",
  "handle": "@yosia",
  "message": "...",
  "created_at": 1730000000000,
  "pubkey": "<hex: VerifyingKeySet::to_bytes()>",
  "sig": "<hex: SignatureSet::to_bytes()>"
}
```

- `author` = **公開鍵のハッシュ id**（base58 で 43〜44 文字、`MAX_AUTHOR_BYTES=64` に収まる）。`key_set_id` の 32B をそのまま使う。
- `handle` は新フィールド（`MAX_HANDLE_BYTES = 64`）。表示用で**署名に含まれる**ので成りすまし不可。
- 旧 `author`（ハンドル文字列）の役割は `handle` に移る。

**署名対象（canonical payload）** — JSON ではなく長さ前置の決定的バイト列:

```text
domain  = b"entei timeline post v2"
payload = u32be len(id)      || id
        || u64be created_at
        || u32be len(author)  || author
        || u32be len(handle)  || handle
        || u32be len(message) || message
```

- `pubkey` は payload に直接入れない。`author == key_set_id(b"entei identity v1", &keys)` を契約が再計算して一致を要求し、`author` は payload に含まれるため鍵セットの差し替えは署名を壊す。
- 署名は `SigningKeySet::sign(domain, &payload)`、検証は `keys.verify_exact(REQUIRED_ALGS, domain, &payload, &sigs)`。
- **payload 生成関数は 1 実装だけ**にする: `entei_freenet_contract::post_signing_payload(...)` を public にし、契約（検証）と `src-tauri`（署名）の両方がそれを呼ぶ。JS 側に canonical 化を実装させない。

**契約の検証ルール（fail-closed）** — `validate_delta` に追加し、1 つでも落ちれば `Err(ContractError::InvalidDelta)` で delta 全体を拒否:

1. `pubkey` が `VerifyingKeySet::from_bytes` で復号できる（正準エンコード）。
2. `author == base58(key_set_id(b"entei identity v1", &keys))`。
3. `sig` が `SignatureSet::from_bytes` で復号でき、`keys.verify_exact(&REQUIRED_ALGS, b"entei timeline post v2", &payload, &sigs)` が通る。
4. `id == canonical_record_id(...)`（履歴 v2 は `hex(blake3(author ‖ created_at_be ‖ message))`、現行 v4 は `FREENET_PRODUCTION_ARCHITECTURE.md` INV-1 の不変論理ID式。`id` を正準化）。
5. バイト上限: `message <= 360`、`handle <= 64`、`author <= 64`、`pubkey_hex <= 128`、`sig_hex <= 512`。
6. 既存の `MAX_POSTS` / id 一意性 / 非空チェックはそのまま。

`validate_state` は同じ規則を state 全体に適用する。200 ポスト× Ed25519 検証が 5 秒予算に収まるかは**実測必須**。

**後方互換**: 署名追加はコントラクトキーを回転させるので、**新インスタンスの初期 state は `[]`** で旧ポストは存在しない。旧形式（`pubkey`/`sig` 欠如）が delta に混ざった場合は必須フィールド欠如 → `ContractError::Deser` → delta 拒否。**猶予期間は設けない**。web の `normalizePost`（`freenet-timeline.ts:168`）も同様に欠損を弾く。

**既知の限界（スコープ外）**: 署名は「誰が書いたか」を保証するが、新規鍵をいくらでも作れるので Sybil 投稿による 200 件 window の押し出しは防げない。

### 10.4 鍵の保存と解錠

**秘密は 32 バイトの master seed 1 つ**（`freenet-crypto` の doc「Persist the seed, not the keys」）。鍵ペアは毎回 `SigningKeySet::from_seed(seed, REQUIRED_ALGS)` で導出する。

| 項目 | 決定 | 理由 |
| --- | --- | --- |
| 保管場所 | `<app_data_dir>/freenet-identity/identity.json`（平文ヘッダ＋暗号文） | `kv_store` は web 層に CRUD 露出し TEXT のみ。鍵素材は web 到達面に置かない |
| KDF | Argon2id（`argon2` は `src-tauri/Cargo.lock:216` に既在） | パスワード由来鍵。salt 16B |
| AEAD | XChaCha20-Poly1305（`chacha20poly1305` 0.10.1、`Cargo.lock:839`） | 24B ランダム nonce。AAD にヘッダ |
| メモリ | `Zeroizing<[u8;32]>` を Rust の `Mutex` に保持。JS へは**返さない** | `zeroize` 1.9.1（`Cargo.lock:9790`） |
| 平文ヘッダ | `{ version, kdf, salt, nonce, created_at, author_id, pubkey_hex }` | 解錠前に表示できる情報 |

**新規依存はゼロ**: `argon2` / `chacha20poly1305` / `zeroize` / `blake3` / `freenet-crypto` はすべて `src-tauri/Cargo.lock` に既在。

**IPC コマンド**（`src-tauri/src/freenet_identity.rs`。パスワードを渡す経路は**素の `invoke`**。`tracedInvoke` は引数を trace journal に書くので使わない）:

| コマンド | 役割 |
| --- | --- |
| `freenet_identity_status() -> { exists, unlocked, authorId, pubkeyHex, profileContractId }` | 秘密なし。trace 可 |
| `freenet_identity_create(password) -> status` | seed 生成（OS CSPRNG）→ 暗号化保存 → 解錠。既存なら失敗 |
| `freenet_identity_unlock(password) -> status` | AEAD タグ失敗＝パスワード誤り |
| `freenet_identity_lock()` | メモリの seed を zeroize |
| `freenet_timeline_sign_post({ created_at, handle, message }) -> FreenetPost` | Rust が id と canonical payload を作って署名 |
| `freenet_profile_sign({ ... }) -> ProfileState` | §10.5 の state を署名付きで返す |

**オンボーディング接続**:

- `submitAccount`: `identityRuntimeAvailable()`（= `isTauri() && !isAndroid()`）なら、**先にプロフィール（`profile.name` ← 入力されたニックネーム／ユーザー名）を確定保存**してから `freenet_identity_create(password)` を待ち、プロフィール契約へ publish して `onNavigate('/')`。失敗はトースト（ステップに留まる）。ブラウザビルドと Android は現行のモックのまま。
- `submitRestore`: `identityRuntimeAvailable()` なら `freenet_identity_unlock(password)`。
- **handle の唯一の正はプロフィール契約**（`freenet-profile.ts`）。device-local の handle pin（旧 `freenet-identity-handle.ts` / localStorage `entei.freenet.identity-handle.v1`）は廃止した。`signFreenetPost` は渡された handle（プロフィール解決結果 `postDisplay` / `profileDisplayFrom` 由来）をそのまま署名する。ローカルの `user_profile.username` は表示キャッシュで、hydration と profile 保存時にプロフィール契約の handle へ同期する。**署名済みの過去投稿は不変**で、表示は §10.5 の「現在のプロフィール優先」で解決する。
- 起動時（既存 identity あり・未解錠）: タイムラインの publish は**ローカル保存だけ行いネットワーク書き込みをスキップ**する。trace は `freenet_publish_no_identity`。トーストは出さない。

### 10.5 プロフィールコントラクト

**別コントラクトにする**理由: 更新頻度も書き手も別（タイムラインは多書き手の grow-set、プロフィールは単書き手の last-write-wins）。

**crate と WASM**: `crates/entei-freenet-profile-contract`（新規）→ `wasm/entei_profile_contract.wasm`。1 つの WASM は 1 つの契約型しか輸出できないので別ファイル。同梱は §8.2 と同じ経路。

**コントラクトキー（パラメータ）**:

- parameters = **identity id の 32 バイト生値**（`key_set_id(b"entei identity v1", keys)`）。
- インスタンス id = `base58(BLAKE3(code_hash ‖ parameters))`。**JS SDK にこの導出関数は無い**ので、導出は Rust 側コマンドで行う。**web に blake3 依存を足さない**。
- 自分のプロフィール契約はノードに PUT しておく必要があるが、**既存の `freenet::local_node::put_contract` は parameters を空に固定している**（`crates/freenet-core/crates/core/src/lib.rs:151-175`）→ submodule に `put_contract_with_params` を追加する。

**state（JSON 1 オブジェクト）**:

```json
{
  "version": 3,
  "handle": "@yosia",
  "display_name": "Yosia",
  "bio": "...",
  "avatar": "<base64 | null>",
  "avatar_mime": "image/webp",
  "updated_at": 1730000000000,
  "pubkey": "<hex VerifyingKeySet::to_bytes()>",
  "sig": "<hex SignatureSet::to_bytes()>"
}
```

- 署名対象: domain `b"entei profile v1"`、payload = 長さ前置で `handle ‖ display_name ‖ bio ‖ avatar_b64 ‖ avatar_mime ‖ version(u64be) ‖ updated_at(u64be)`。
- **署名と送信の分担**: Rust の `freenet_profile_publish` が**署名だけ**を行い、署名済み state を返す。
  **Update の送信は web の WS クライアント**（他人のプロフィールを読むのと同じクライアント）が行う。
  理由: WS クライアントの実装を 1 つに保つため（Rust 側に 2 つ目の WS クライアントを足さない）。
  タイムライン投稿（`freenet_timeline_sign_post` → web が publish）と同じ形。
- **検証（`validate_state`）**: parameters が 32B → `pubkey` 復号 → `key_set_id(b"entei identity v1", &keys) == parameters` → `verify_exact(REQUIRED_ALGS, b"entei profile v1", payload, sigs)` → 上限（`handle <= 64B`, `display_name <= 64B`, `bio <= 360B`, **`avatar` デコード後 `<= 64 KiB`**, `version >= 1`）。
- **更新（`update_state`）**: `version` が厳密に増えること＋署名検証。**古い state の replay は version 単調性で弾く**。
- `summarize_state` は version だけ、`get_state_delta` は `current_version > summary_version` なら全 state。

**取得とキャッシュ**:

- 他人のプロフィール = `GET` で instance id を引く。**ローカルモードのノードは ring に参加しない**ので、返るのはこのノードが既に持っている契約だけ。取れない author は「未取得」として扱い、**署名済み `handle` にフォールバック**する。
- キャッシュ: SQLite に `freenet_profiles (author_id PRIMARY KEY, version, handle, display_name, bio, avatar_mime, avatar BLOB, fetched_at)` を追加。`version` 比較で無効化（同じ・古い version では上書きしない）し、`fetched_at` が TTL（10 分）以内の行は GET せずに使う。`avatar` 列は BLOB（wire の base64 を Rust が復号して格納する）。
- GET は直列化する（stdlib は request id を持たないので並列 GET は応答を取り違える）。
- プロフィールの表示はフィードの描画時に適用する（取得前・未取得はそのまま署名済み `handle` で描画。再描画で差し替わるだけなので、描画をブロックしない）。**自分の投稿は常にローカルプロフィール**（`@username` と `avatar`）を優先し、他人の投稿は取得済みプロフィール、取れなければ署名済み `handle`／保存時のアバターへフォールバックする。`writeLocalProfile` は `entei:profile-changed` を発行し、マウント中のフィードがプロフィールを読み直すので、改名・アバター変更は既存行に即時反映される。
- ブラウザビルドは instance id を導出できない（blake3 が無い）ので、常に `handle` 表示になる。

### 10.6 移行コスト（コントラクトキーの回転）

署名を入れると **WASM のバイト列が変わる＝コントラクトキーが回転する**（§6.4）。旧キーのデータは新インスタンスからは見えない。

**切り離し可能か**: 可能。旧キーに残っているのは smoke / e2e のテスト投稿のみ。

**更新が必要な箇所（キーを pin しているのは 6 箇所 + テスト）**:

| # | ファイル | 行 | 内容 |
| --- | --- | --- | --- |
| 1 | `crates/entei-freenet-contract/wasm/entei_freenet_contract.wasm` | — | 再ビルドして差し替え（必ず `--release`） |
| 2 | `src-tauri/src/freenet_node.rs` | — | 当時 `TIMELINE_CONTRACT_ID`（**現行は固定キー定数なし。ピン値テストと code hash 定数**） |
| 3 | 同上 | — | テストのピン留め値 |
| 4 | `apps/web/src/features/timeline/freenet-timeline.ts` | — | 当時 `FREENET_TIMELINE_CONTRACT_ID`（**現行は `FREENET_TIMELINE_CURRENT_CHUNK_CODE_HASH` / `FREENET_TIMELINE_CURRENT_BOARD_CODE_HASH`**） |
| 5 | `apps/web/tests/freenet-timeline.test.ts` | `:599` | 期待値 |
| 6 | `docs/FREENET_SOCIAL_TIMELINE.md` | §6.4 | キー記載 |

**テストの書き換え**: `crates/entei-freenet-contract/tests/timeline.rs` の全 15 テストは `EnteiPost` を直接構築しているので、固定 seed で署名するヘルパに差し替える。`apps/web/tests/freenet-timeline.test.ts` の fixture も `handle`/`pubkey`/`sig` を追加。

**ビルド依存の増加**: `crates/entei-freenet-contract/Cargo.toml` に `freenet-crypto = "=0.1.0"` を追加。WASM サイズは増える（現行 253 KB）。**`Cargo.lock` をコミットして依存を動かさない**。

### 10.7 段階計画

**① 鍵生成＋署名付き投稿（＋キー回転）**

1. コントラクト: `freenet-crypto` 依存追加、`EnteiPost` に `handle`/`pubkey`/`sig`、`post_signing_payload()` を public 化、`validate_delta`/`validate_state` に §10.3 の 6 ルール。
2. WASM 再ビルド → キー 6 箇所更新。
3. `src-tauri/src/freenet_identity.rs`: seed 生成/暗号化保存/解錠/署名コマンド。
4. web: `OnboardingApp` の create/restore 接続、`freenet-timeline.ts` の `FreenetPost` に `handle`/`pubkey`/`sig`、`publishPost` 前に署名コマンドを呼ぶ経路。
5. テスト書き換え。

**完了条件（実測）**:
- コントラクトテスト: 既存 15 件（署名付きに書換）＋新規「改ざんした message/id/author/handle を拒否」「別 seed の鍵で他者の author を名乗る投稿を拒否」「`pubkey`/`sig` 欠如（旧形式）を拒否」「`id` が正準でない投稿を拒否」「上限超過を拒否」。
- `cargo test --lib freenet_node` 新キーで緑。
- `bun test apps/web/tests/freenet-timeline.test.ts` 緑。
- **実ノード E2E**: 署名付き投稿を publish → `loadState()` に現れる。未署名 delta / 別鍵 delta を `update` してもノードが拒否。
- **実行予算の実測**: 200 ポスト満杯の state で `validate_state` の壁時計時間を計測し 1 秒未満。

**② プロフィールコントラクト（表示名・handle）** — **実装済み（§10.11）**

1. `crates/entei-freenet-profile-contract` 新規＋WASM 同梱。
2. submodule に `put_contract_with_params`。
3. `freenet_identity_status.profileContractId` / `freenet_profile_contract_id(authorId)`、`freenet_profile_publish`（**署名のみ**。送信は web の WS クライアント）、PUT 呼び出し。
4. `freenet_profiles` テーブル＋GET＋version キャッシュ、フィードで `handle`/`display_name` を適用。

**完了条件**:
- profile 契約ユニットテスト: 正しい署名は Valid / 別鍵は Invalid / `key_set_id != parameters` は Invalid / version 同値・後退の update は拒否 / 上限超過は拒否。
- 実ノード: parameters 付き PUT → GET → version 2 の更新が反映 → version 1 の replay が拒否。
- 画面: プロフィール保存 → 次回起動で SQLite キャッシュから即表示。未取得作者は署名済み `handle` 表示でトーストなし。

**③ アバター共有** — **実装済み（§10.12）**

- profile state の `avatar` に base64（デコード後 **64 KiB 上限**）。ローカルプロフィールの現行上限は 200 KiB / 256px なので、**公開用に WebP 128px 程度へ再エンコードして 64 KiB に収める**。収まらない場合はアバターだけ公開をスキップ。
- フィードはキャッシュ BLOB を `URL.createObjectURL` で表示。未取得は既定の `/avatars/1.webp`。

**完了条件**:
- 64 KiB ちょうどは受理、64 KiB + 1 バイトは拒否。
- 実ノードで avatar 付きプロフィールを PUT → GET → 表示まで通る。
- 再起動後、キャッシュヒットで再 GET が飛ばない。
- 200 投稿・200 作者のフィードで、未取得が 200 件あっても描画がブロックされない。

### 10.8 未決・スコープ外

- **解錠 UI**: 起動時に未解錠なら投稿のネットワーク送信をスキップするだけ。パスワード再入力のモーダルは未設計。
- **パスワード再設定/リカバリ**: seed を失ったら identity は回復不能。バックアップ（seed のフレーズ化）は別設計。
- **Android の Keystore ラップ**: アプリ専用ディレクトリ + Argon2id 暗号化で v1 とする。
- **Sybil / レート制限**: §10.3 の既知の限界。
- **ハンドルの一意性**: `handle` は自己申告。同一性は常に `author` = 鍵 id で判定する。
  → **§10.13 でハンドル契約を導入し、claim 済みの名前は1人1つに制限した**。
  ただし投稿に載る `handle` 自体は依然として自己申告なので、表示の同一性判定は
  従来どおり `author`（= 鍵 id）で行う。
- **hybrid（Ed25519 + ML-DSA-65）への移行**: `REQUIRED_ALGS` と上限値の変更＋キー回転。

### 10.9 実装記録（① 鍵生成＋署名付き投稿＋キー回転・2026-12-21）

設計（§10.2〜§10.7）を変更せずに ① を実装した。

| 変更ファイル | 内容 |
| --- | --- |
| `crates/entei-freenet-contract/Cargo.toml` | `freenet-crypto = "=0.1.0"`（`Cargo.lock` も更新） |
| `crates/entei-freenet-contract/src/lib.rs` | `EnteiPost` に `handle`/`pubkey`/`sig`、`author` を base58(key_set_id) に意味変更、`REQUIRED_ALGS`/`AUTHOR_DOMAIN`/`POST_DOMAIN`、`post_signing_payload`（public）、`canonical_post_id`、`base58_encode`/`hex_encode`、§10.3 の検証 6 ルールを `post_is_valid` に実装（`validate_delta`/`validate_state` 両方から使用） |
| `crates/entei-freenet-contract/tests/timeline.rs` | 既存 15 件を固定 seed 署名に書換＋新規 15 件（改ざん message/id/author/handle、別 seed のなりすまし、旧形式欠如、非正準 id、上限超過、不正 hex、`verify_exact` の余剰署名、base58 ベクタ等）＝計 30 件 |
| `crates/entei-freenet-contract/wasm/entei_freenet_contract.wasm` | `--release` で再ビルドして差し替え（約 420 KB） |
| `src-tauri/src/freenet_identity.rs`（新規） | 32B seed の Argon2id + XChaCha20-Poly1305 封入保存、解錠 seed の `Zeroizing` Mutex、IPC 5 コマンド |
| `src-tauri/src/lib.rs` / `src-tauri/Cargo.toml` | モジュール登録・コマンド登録・依存宣言（すべて既存 lock 内） |
| `src-tauri/src/freenet_node.rs` | 当時の `TIMELINE_CONTRACT_ID` とテストのピン値を新キーへ（現行は固定キー定数なし） |
| `apps/web/src/features/timeline/freenet-identity.ts`（新規） | 5 コマンドの IPC ラッパー（パスワード系は素の `invoke`、他は `tracedInvoke`） |
| `apps/web/src/features/timeline/freenet-timeline.ts` / `freenet-limits.ts` | `FreenetPost` に 3 フィールド、`parseSignedFreenetPost`（fail-closed）、`freenetPostToTimelinePost` は `handle` 表示、キー更新、`mergeFeedPosts` に自己投稿エコー重複除去 |
| `apps/web/src/components/onboarding/OnboardingApp.tsx` | `submitAccount`→`freenet_identity_create`、`submitRestore`→`freenet_identity_unlock`（デスクトップ Tauri のみ。失敗はトースト） |
| `apps/web/src/components/home/TimelineFeed.tsx` | 投稿時: status 確認 → 未解錠なら `freenet_publish_no_identity` でスキップ → `freenet_timeline_sign_post` → wire をそのまま publish |
| `apps/web/src/i18n/**` | `identityCreateFailed` / `identityUnlockFailed`（ja/en/id） |

**キー回転**: 旧 `2CPEvAEPAWFLcwFEyFynbLZB741qSPnUUugjghXbQLby` → `97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C` → v2
**`CLjrNoEsQjCZTwnxDVk8iArfBhCCxxP4yXW9ydUEQbPi`**（WASM・`freenet_node.rs` 2 箇所・`freenet-timeline.ts`・`freenet-timeline.test.ts`・本ドキュメント §6.4・`wasm/README.md`）。v2 では `POST_DOMAIN` を `entei timeline post v2` に上げ、正当なローカル投稿は新契約へ再署名して移行する。

**実測 E2E（実ノード）**: `freenet.exe local` v0.2.178（127.0.0.1:7519、一時ディレクトリ、psmux で起動）に対し、`@freenetorg/freenet-stdlib` の WebSocket クライアントで:

1. 新コントラクトを PUT（空 state `[]`）→ ノードが新キーでホスト（`loadState()` は 0 件）。
2. 署名済み投稿を `Update` delta で publish → 直後の `GET`（`loadState()`）に 7 フィールド完全一致で 1 件。
3. 旧形式（`handle`/`pubkey`/`sig` 欠如）delta → ノードが拒否（`de/serialization error: missing field handle`）、state は 1 件のまま。
4. 別 seed の鍵で他人の `author` を名乗る投稿 → ノードが拒否（`trying to read an invalid delta`）、state は 1 件のまま。
5. 200 件の署名付き投稿バッチ → 受理・state 200 件、**WS 往復込みで 111.1 ms**（`validate_state` の 5 秒予算に対し 1 秒未満の完了条件を満たす）。

**テスト**: コントラクトのテスト・`src-tauri` lib テスト・web の timeline/onboarding 系テストがすべて pass し、`astro check` は 0 errors（件数はテスト追加のたびに変わるためここには記載しない — 各サブシステムの実行コマンドは §10.7 の実測手順を参照）。

**既知の注意（リポジトリ設定）**: ルート `.cargo/config.toml` が `target/` を全 crate で共有するため、`src-tauri` のビルド（独自の `Cargo.lock` で別バージョンの推移依存を解決）が直前に走っていると、`cargo test --manifest-path crates/entei-freenet-contract/Cargo.toml` が「別インスタンスの型」で落ちることがある（本変更以前からある共有 target ディレクトリの性質）。その場合は `cargo clean -p entei-freenet-contract` してから実行する。

### 10.10 レビュー反映（commit `ddf3493d` の後・2026-12-21）

| 指摘 | 対応 |
| --- | --- |
| HIGH: `submitAccount` がプロフィールを保存せずに identity を作る | 保存を**先**に（`persistChosenName` → `writeLocalProfile`）、`create` 成功後に署名 handle を新 identity に **pin**。handle の意味（固定 vs 再導出）を `freenet-identity-handle.ts` の冒頭コメントに明記。テスト: `onboarding-identity.test.tsx`「saves the chosen name to the profile BEFORE creating the identity」（profile → identity の順と pin 値を固定）、`freenet-identity.test.ts`「pins the handle on first use…」「does not reuse a handle pinned to a different identity」 |
| HIGH: `derive_key` が `Params::DEFAULT` 固定で `kdf` を読んでいない | `kdf` 文字列を `parse_kdf` で **parse** して `Params::new(m,t,p)` に渡す（`argon2id:m=…,t=…,p=…`）。未知 alg / 未知 key / 欠落 / 非数値 / 範囲外は **エラー**（既定への無言フォールバック禁止）。テスト: ラベルの round-trip、より重い将来コストの parse、不正文字列の拒否、**形式凍結フィクスチャ**（`src-tauri/tests/fixtures/freenet-identity-v1.json`、seed=32×`0x5a`、password=`correct horse battery staple`）が現行コードで復号できる回帰テスト |
| MED: `mergeFeedPosts` のエコー判定が署名 identity を見ていない | 判定を identity ベースの二段に変更。(1) ローカル行が `authorId` を持つなら `(createdAt, message, authorId)` が一致する remote は echo、(2) `mergeFeedPosts(local, remote, { selfAuthorId })` に**この端末の identity id** を渡すと、その id が署名した remote で `(createdAt, message)` が一致するものも echo（再起動後にローカル行から `authorId` が消えても二重表示しないため）。`TimelinePost.authorId` を追加し `freenetPostToTimelinePost` が `author` から設定、`TimelineFeed` が署名後にローカル行へも設定。テスト: 同一 ms・同一 handle・同一本文の**別人**投稿が消えないこと、再起動（`authorId` 無しのローカル行）でも自分の echo が消えること |
| docs drift | §7.2 を受信 fail-closed（drop、切り詰めなし）に更新し `timelinePostToFreenetPost` 参照を削除、§10.4 を `identityRuntimeAvailable()` とプロフィール先行保存に合わせ、§10.6 を「6 箇所 + テスト」に、`wasm/README.md` の pin 一覧を 6 箇所に修正 |
| LOW | `normalizePost`（単なる転送）を削除して `parseSignedFreenetPost` を直接呼ぶ。`lib.rs` のコマンド登録に「capability manifest 追加時は要見直し」コメント |

**表示の副次修正**: `freenetPostToTimelinePost` が `deriveHandle(handle)` していたため wire の `@yosia` が `@@yosia` になっていた。wire の handle をそのまま使い、`@` が無い場合のみ補う。

### 10.11 実装記録（② プロフィールコントラクト・2026-12-22）

設計（§10.5〜§10.7 ②）を変更せずに ② を実装した。**③（アバター共有）はこの時点では未着手**（§10.12 で実装）で、
state の `avatar`/`avatar_mime` フィールド、64 KiB 検証、キャッシュの `avatar BLOB` 列までを先に入れてある。

**層の分担（§10.5 に追記した決定）**: Rust の `freenet_profile_publish` は**署名だけ**を行い、
**Update の送信は web の WS クライアント**が行う。Rust 側に 2 つ目の WS クライアント
（`freenet-stdlib` の `net` feature + tokio-tungstenite）を足さず、GET と UPDATE が同じ 1 実装を
通るため。タイムライン投稿（`freenet_timeline_sign_post` → web が publish）と同じ形。

| 変更ファイル | 内容 |
| --- | --- |
| `crates/entei-freenet-profile-contract/`（新規） | `Cargo.toml` / `freenet.toml` / `initial_state.json`（`null`）/ `src/lib.rs` / `tests/profile.rs`（22 テスト）/ `wasm/entei_profile_contract.wasm`（`--release`、約 370 KB）/ `wasm/README.md`。`ProfileState`、`profile_signing_payload`（public）、`profile_fields_are_valid`（署名以外の検証を公開し、署名側と共有）、`profile_is_valid`、`profile_instance_id`（`base58(BLAKE3(code_hash ‖ parameters))`）、`base58_encode/decode`、`base64_encode/decode`、`parse_profile`。`validate_state` は parameters 32B + 鍵束 id 一致 + `verify_exact` + 上限、`update_state` は version の**厳密増加**を要求、`summarize_state` は version 8 バイト、`get_state_delta` は新しい時だけ全 state |
| `crates/freenet-core`（submodule） | `local_node::put_contract_with_params`（既存 `put_contract` は parameters 空でこれを呼ぶだけにした）、`local_node::get_contract_state`、`local_node::update_contract`。**submodule はコミットも push もしていない**（作業ツリーに差分がある状態） |
| `src-tauri/build.rs` | 2 つ目の WASM を埋め込む `embed_freenet_contract(file, source, cfg, what)` に共通化（`entei_profile_contract_wasm`） |
| `src-tauri/src/freenet_node.rs` | `PROFILE_CONTRACT_WASM` / `PROFILE_INITIAL_STATE`（`null`）/ `profile_contract_id(parameters)`（埋め込み WASM の code hash から instance id を導出）、`host_profile_contract`（起動時、identity の平文ヘッダ `author_id` だけで PUT。未解錠でも可能。ホスト済みなら PUT しない）。テスト: ノード自身の導出との一致 + 固定値ピン、**実ノード E2E** |
| `src-tauri/src/freenet_identity.rs` | `author_id_from_disk`、`profile_contract_id_for_author`、`status.profileContractId` を実値に、`sign_profile_with_seed`、IPC `freenet_profile_contract_id` / `freenet_profile_publish`（**署名のみ**）。テスト: 署名 round-trip・改ざん・64 KiB ちょうど/＋1・上限超過・instance id 導出 |
| `src-tauri/Cargo.toml` | `entei-freenet-profile-contract`（`default-features = false`）と `freenet-stdlib` を `[dev-dependencies]` から `[dependencies]` へ（lock 内、新規 crate なし） |
| `plugins/tauri-plugin-database` | `freenet_profiles` テーブル、`FreenetProfileRow`/`FreenetProfileInput`、`get_freenet_profiles`/`upsert_freenet_profile`（base64 → BLOB 復号、**読み出し projection から `avatar` は除外**）、IPC 2 つ + **ACL**（`build.rs` の `COMMANDS` と `permissions/default.toml` に `allow-db-get-freenet-profiles` / `allow-db-upsert-freenet-profile` を追加し、`permissions/autogenerated/`（commands/*.toml・reference.md・schema.json）をビルドで再生成）、テスト 4 件。`base64 = "0.23"`（lock 内） |
| `apps/web/src/features/player/tauri-bridge.ts` | `DbFreenetProfileRow`/`DbFreenetProfileInput`、`dbGetFreenetProfiles`、`dbUpsertFreenetProfile` |
| `apps/web/src/features/timeline/freenet-profile.ts`（新規） | wire 型と fail-closed パーサ、`postDisplay`（未取得は署名済み `handle`）、TTL/version キャッシュ規則、`publicAvatarPayload`（64 KiB 超過はアバターだけ落とす）、`FreenetProfileClient`（GET 直列化・UPDATE）、`resolveFeedProfiles`（キャッシュ→不足/古い分だけ GET、純粋・注入ポート）、`publishOwnProfile`（**契約の現行 version を先に GET** して version = `max(contract, cache)+1`、未解錠/無 identity/契約なしは trace のみ） |
| `apps/web/src/features/timeline/freenet-profile-runtime.ts`（新規） | IPC・SQLite・WS を配線。`loadFeedProfiles`（= `resolveFeedProfiles` に実ポートを渡すだけ）、`storeProfile`（**正規化済みの行を書く**）、`publishLocalProfileToFreenet`（**version 読み→署名→送信を 1 本の queue で直列化**） |
| `apps/web/src/components/home/TimelineFeed.tsx` | 受信 author のプロフィール解決（セッション中 1 author 1 回、**失敗した author は次の通知で再試行**）と、フィード/スレッドの author 表示を `postDisplay` 経由に（呼び出しは 1 行につき 1 回） |
| `apps/web/src/components/player/ProfileDashboard.tsx` | 保存時に `publishLocalProfileToFreenet`（best effort） |
| `apps/web/tests/freenet-profile.test.ts`（新規） | 43 テスト: パーサ fail-closed、未取得フォールバック、TTL/version キャッシュ、avatar 64 KiB ちょうど/＋1、publish の分岐（published / locked / no-identity / no-contract / sign-failed / publish-failed）、**契約 version を優先した `max(contract, cache)+1`（キャッシュ喪失で v1 に戻らない）**、GET 直列化、再接続 |

**instance id の固定値**: `parameters = 0x00..0x1f`（32 バイト）に対する
`9Fv8KMvXZ2QqCNTgny8xqny4Kg4mjRBe7a7ck4Hg7gCf` を `src-tauri` のテストにピン留め。
同じテストがノード自身の `ContractInstanceId::from_params_and_code` と一致することも検証する
（`fdev get-contract-id` は parameters 無しのコード id なのでプロフィールには使えない）。

**実測 E2E（実ノード相当・実 executor）**: `src-tauri` の
`puts_a_profile_instance_with_parameters_then_updates_it_and_rejects_a_replay` が、
temp ディレクトリ上の実 local-mode executor + 同梱 WASM + wasmtime で
① parameters 付き PUT（返った key == アプリが導出した instance id）→ ② GET は `null`（未公開）
→ ③ version 1 の署名済み publish が受理され GET が version 1 を返す → ④ version 2 で置換され
GET が version 2（`display_name = "Yosia Renamed"`）→ ⑤ **version 1 の replay は拒否**され、
state は version 2 のまま、を確認。

**既知の注意（設計どおりの副作用）**:

- `version` が**同じ** update も拒否する（単調性のため）。したがって「ホスト済みの
  プロフィール契約への再 PUT（同じ state）」はエラーになる。起動時の PUT は
  `contract_is_hosted` で先に確認するので踏まないが、**同じ state を再送する経路を将来足すと
  ノードのログに `trying to read an invalid delta` が出る**（state は壊れない）。
- `#[contract]` マクロは `validate_state`/`update_state`/`summarize_state`/`get_state_delta`
  という固定名の `#[no_mangle]` を輸出する。コントラクト crate を 2 つ ABI 有効でリンクすると
  `LNK2005` でリンクできないため、`src-tauri` はプロフィール crate を
  `default-features = false` で使う（WASM ビルドは既定 feature なので ABI は artifact にだけ入る）。
- WASM を再ビルドすると `code_hash` が変わり、**全員のプロフィール instance id が変わる**。
  旧キーのプロフィールは未取得扱いになり、署名済み `handle` 表示へフォールバックする。
- **共有 target dir の型衝突は解消済み（根因は `crate-type` の `cdylib`）**: ルートの
  `.cargo/config.toml` が `target/` を全 crate で共有するため、
  `cargo test --manifest-path crates/entei-freenet-profile-contract/Cargo.toml` の後で
  `cargo test --manifest-path src-tauri/Cargo.toml --lib` を回すと
  `mismatched types` / `ProfileState: Serialize is not satisfied`（同じ
  `freenet-crypto` が 2 インスタンス）で落ちていた。実測した根因は **lock の版ずれではなく、
  `crate-type = ["cdylib", "rlib"]` が rlib をハッシュ無しの名前
  （`libentei_freenet_profile_contract.rlib`）で出力させること**だった。スタンドアロン
  ビルド（この crate は root として既定 feature、src-tauri は `default-features = false` の
  依存として）が同じファイルを別々の内容で書き、最後に走った方が他方を静かに壊す。
  対策として `crate-type = ["rlib"]` にし、WASM は
  `cargo rustc --crate-type cdylib` でビルドする（app 側の成果物はハッシュ付き
  `libentei_freenet_profile_contract-<hash>.rlib` になり衝突しない）。**clean なしの
  連続実行を実測済み**。あわせて lock の版も src-tauri の解決結果に揃えた
  （`serde` 1.0.230 → 1.0.229 等、`cargo metadata` で剪定）。最終手段としては
  従来どおり `cd crates/entei-freenet-profile-contract && cargo clean -p
  entei-freenet-profile-contract`（`cargo clean -p` はルートでは実行できない — 各 crate が
  独立した workspace のため）。
- **タイムライン crate（①）は同じ cdylib の性質を残している**: あちらは `cdylib` を
  `crate-type` に残したまま（WASM とピン留めキーを動かさないため）なので、§10.9 の
  `cargo clean -p entei-freenet-contract` の注意はそのまま有効。
- プロフィールの保存は **契約の現行 version を先に GET してから** `max(contract, cache) + 1` で署名する。
  SQLite キャッシュだけを根拠にすると、DB リセットで v1 に戻り、以後の更新が単調性で恒久拒否される。
- `db_get_freenet_profiles` / `db_upsert_freenet_profile` は **capability の ACL 対象**。
  `plugins/tauri-plugin-database/build.rs` の `COMMANDS` と `permissions/default.toml` の両方に
  無いと実行時に拒否され、web 側の catch で握り潰されてキャッシュが空のままになる（無音）。

### 10.12 実装記録（③ アバター共有・2026-12-23）

設計（§10.7 ③）を変更せずに ③ を実装した。**契約（WASM）は一切変えていない** — `avatar` /
`avatar_mime` と 64 KiB 検証は ② で入っており、③ は「上限に収まる画像を作る側」と「届いた
画像を表示する側」だけを足した。したがってコントラクトキーの回転もピン更新も無い。

**層の分担**（§10.5 の「Rust が署名・web が送信」をそのまま延長）:

- **書き出し**: web が Canvas で再エンコードして 64 KiB に収め、`freenet_profile_publish`
  （Rust・署名のみ）→ web の WS クライアントが `Update` を送る。
- **表示**: SQLite キャッシュ（`freenet_profiles.avatar` BLOB）から**専用 IPC 1 本**で
  base64 として読み、`Blob` → `URL.createObjectURL` で `<img>` に渡す。GET は飛ばない。

| 変更ファイル | 内容 |
| --- | --- |
| `apps/web/src/features/timeline/freenet-avatar.ts`（新規） | 上限値は `freenet-limits.ts` の `FREENET_MAX_AVATAR_BYTES`（単一ソース）。`FREENET_AVATAR_MAX_EDGE = 1024`、`FREENET_AVATAR_ATTEMPTS`（1024@0.9 → 1024@0.8 → 1024@0.65 → 1024@0.5 → 1024@0.35 → 768@0.7 → 768@0.5 → 512@0.75 → 512@0.55 → 384@0.75 → 256@0.8 → 256@0.6 → 192@0.8 → 128@0.8 → 128@0.6 → 96@0.8 → 96@0.6 → 64@0.7、**1024px 上限で品質を先に落とし、収まらなければ辺を落とす**）、`fitAvatarToBudget`（**最初に収まった段で停止**、`<=` 判定なので 64 KiB ちょうどは受理・+1 は拒否）、`shareLocalAvatar`（`createImageBitmap` + 2D canvas + `canvas.toBlob`、**正方形センタークロップ・アップスケール禁止**、`imageOrientation: 'from-image'` で EXIF 尊重、`blob.type` が要求形式と違う段は**失敗扱い**＝PNG フォールバックを公開しない、`bitmap.close()` は `finally`）、`bytesToBase64`/`base64ToBytes`（純粋・strict）、`decodeSharedAvatar`（MIME が `image/` 以外・空・非 base64・**64 KiB 超過は null**＝fail-closed）、`FreenetAvatarUrls`（authorId→`blob:` URL、**version が同じなら同じ URL を再利用**、version が上がったら旧 URL を **revoke** して差し替え、`clear()` で全 revoke、Blob registry 不在でも落ちない）、`applyCachedAvatars`（DB 行 → URL、超過・非画像は URL を作らない） |
| `apps/web/src/features/timeline/freenet-limits.ts` | `FREENET_MAX_AVATAR_BYTES = 64 * 1024`（契約 `MAX_AVATAR_BYTES`）を追加。`freenet-profile.ts` の `FREENET_PROFILE_MAX_AVATAR_BYTES` はこれを参照（既存の公開名は据え置き） |
| `apps/web/src/features/timeline/freenet-profile-runtime.ts` | `loadFeedProfileAvatars(authorIds)`（**「読んだ」ゲートはこのモジュールの `avatarAttempted` 1 本だけ**、`db_get_freenet_profile_avatars` を 1 回、`applyCachedAvatars` で畳む、戻り値は `{ urls: Map<authorId, url \| null>, failed }` で「読み出し失敗＝再試行」と「アバターを共有していない＝確定（null）」を区別し、後者で毎通知 IPC を繰り返さない、失敗は trace のみ）、`invalidateFeedProfileAvatars(authorIds)`（URL を revoke してゲートも落とす）、`storeProfile` は**書き込み成功後に `invalidateFeedProfileAvatars`** を呼ぶ（＝version 上昇で旧 URL を revoke しゲートを落とすので、直後の読み出しが新しい行を拾う）、`readOwnSharedAvatar()`（再エンコード失敗時に再公開する「既存の共有値」をキャッシュ行から読む・失敗時だけの 1 IPC）、`publishLocalProfileToFreenet(profile, publicAvatar?)`（**公開用に再エンコード済みの data URL を渡す口**。ローカルの 200 KiB 画像はそのまま） |
| `plugins/tauri-plugin-database` | `FreenetProfileAvatarRow`、`store::get_freenet_profile_avatars`（`avatar IS NOT NULL AND length(avatar) > 0` **かつ `length(avatar) <= 65536`** の行だけ＝破損/旧行を IPC に載せない、BLOB → base64、`author_ids` は **100 件ずつチャンク**して prepare 失敗を防ぐ）、IPC `db_get_freenet_profile_avatars`、`build.rs` の `COMMANDS` と `permissions/default.toml` に ACL 追加（`permissions/autogenerated/**` はビルドで再生成）。**通常のプロフィール解決経路（`db_get_freenet_profiles`）は avatar を含めないまま**なので IPC は軽い |
| `apps/web/src/features/player/tauri-bridge.ts` | `DbFreenetProfileAvatarRow` / `dbGetFreenetProfileAvatars` |
| `apps/web/src/components/player/ProfileDashboard.tsx` | 保存時に `shareLocalAvatar` → `sharedAvatarForPublish` で公開値を決め publish に渡す。`shared` は再エンコード結果、`failed` は**直前に共有した画像を保持**して上書きしない（LWW で復旧不能なため）＋`profile.avatarShareFailed` を**トーストのみ**（3 言語・インラインエラー無し = ルール #2445）、`bundled`（同梱 `/avatars/N.webp`）は「共有するバイト列が無い」ので無音。`shareLocalAvatar` 全体を try/catch で包み、**Canvas 失敗は画像だけを諦めてプロフィール保存を壊さない** |
| `apps/web/src/components/home/TimelineFeed.tsx` | 受信 author のアバター解決（**プロフィール解決の完了後にチェーンして実行**＝version 上昇を同じ通知で拾う、`null` は state から削除、変化が無ければ再レンダーしない）と `avatarFor(post)`＝純粋関数 `resolvePostAvatar`（**フィード行・スレッドの親ポスト**）。**自分の投稿は現在のローカルプロフィール画像**（`selfAvatar`）。プロフィール編集で画像を変えると `entei:profile-changed` 経由で既存行も即時追従する。他人は取得済みの共有アバター、未取得は保存時アバター。**コメント（返信）は identity id を持たない**ため所在で判定し、**ローカルストアの返信は現在のプロフィール**（name / handle / avatar）、同梱 seed 返信は保存済みのまま |
| `apps/web/src/i18n/**` | `profile.avatarShareFailed`（ja/en/id）+ `types.ts` の `Dictionary['profile']` |
| `apps/web/tests/freenet-avatar.test.ts`（新規） | 38 テスト: base64 round-trip/非 base64 拒否、**64 KiB ちょうど受理・+1 拒否**、MIME 正規化、ラダーの「最初に収まった段で停止」「全段で不成立なら null」「辺を先に落とす」「encoder が null の段は飛ばす」、URL キャッシュの再利用（**同じ version で `createUrl` 1 回**）・version 更新での **revoke**・null で破棄・`clear()` 全 revoke・Blob registry 不在、キャッシュ行 → URL（超過・非画像は作らない）、`shareLocalAvatar` の bundled / unsupported（DOM 無し）/ 収まる / 段階縮小（256→192→128 で停止）/ 収まらない / 形式無視（PNG）を失敗扱い / デコード不可 / アップスケール禁止 |
| `apps/web/tests/freenet-avatar-runtime.test.ts`（新規） | 10 テスト: 同一 author の 1 回読み（2 回目は IPC ゼロ）、「共有なし」は `failed: false` の確定、**読み出し失敗は `failed: true` で再試行される**、64 KiB 超過行は `null`、**version 上昇＋invalidate で新しい URL に差し替わる（旧 URL と別・再読込される）**、pending 以外は読まない、非 Tauri / Android では何も読まない、`readOwnSharedAvatar` が既存共有値を返す・無ければ null・拒否されても throw しない |
| `plugins/tauri-plugin-database/tests/database_test.rs` | アバター専用読み出しが**アバターを持つ author だけ**を返すこと（BLOB が base64 で戻る・空 id 列は問い合わせない）、**64 KiB 超過行は出さない（ちょうど 64 KiB は出す）**、**250 件の id でもチャンク分割で成功する** |

**実測（実データ）**: 同梱アバター `public/avatars/1.webp`（6,754 B）と `3.webp`（10,220 B）を
`bytesToBase64` → `decodeSharedAvatar` → `Blob` に通し、デコード後のバイト数が一致
（6,754 / 10,220）、`RIFF…WEBP` マジックが保たれ、`Blob.type = image/webp`、round-trip 一致を
確認。上限は実データ経路でも 64 KiB ちょうど受理・+1 拒否。**ブラウザ実測（Canvas での
再エンコードと `blob:` URL の描画）はこのターンでは未実施** — 開発サーバーを起こさずに
実行できる環境が無いため（コード側は実装済み、残りは実機 E2E のみ）。

**テスト**: `bun run check` 0 errors、`bun test --isolate tests/freenet-*.test.ts
tests/timeline-*.test.ts(x) tests/profile*.test.ts* tests/onboarding*.test.tsx` **299 pass**、
`cargo test --manifest-path plugins/tauri-plugin-database/Cargo.toml` **26 pass**、
`cargo test --manifest-path src-tauri/Cargo.toml --lib` **66 pass**。

**レビュー対応（Request changes → 反映済み）**

| 指摘 | 対応 |
| --- | --- |
| MED 1 `shareProfile` が reject を握れない / `fitAvatarToBudget` の docstring が `null` 戻りしか対象外 | `fitAvatarToBudget` は**各段を `try { await encode() } catch { continue }`** で包み、`shareLocalAvatar` の throw（`drawImage` / `arrayBuffer`）は**その段だけ**を失う。`shareProfile` 全体も try/catch し、失敗は `{ kind: 'failed' }` 相当に落として**従来どおり画像なしで publish**（ローカル画像は無傷）。テスト: 「段が throw しても次へ進む」「全段 throw のときだけ null」 |
| MED 2 二重ゲートで version 差し替え経路が本番到達不能 | **ゲートを 1 本化**: コンポーネント側の `avatarRequestedRef` を廃止し、ランタイムの `avatarAttempted` だけにした。さらに `storeProfile`（version 上昇を検知する唯一の書き込み経路）が**DB 書き込み成功後に `invalidateFeedProfileAvatars`** を呼び、旧 URL を revoke してゲートを落とす。フィードは**プロフィール解決の完了後に**アバター解決をチェーンするので、同じ通知で新しい画像に切り替わる。テスト: 「version 上昇で新しい URL に差し替わる（旧 URL と別・再読込される）」 |
| MED 3 読み出しにサイズ上限が無く IPC が肥大 / `author_ids` の変数上限 | SQL に **`AND length(avatar) <= 65536`**（Rust 定数 `MAX_AVATAR_BYTES`）を追加し、**100 件ずつチャンク**（`AVATAR_QUERY_CHUNK`）で prepare する。テスト: 「64 KiB 超過行は出さない・ちょうどは出す」「250 件の id でも成功」 |
| MED 4 テスト 0 件 | `freenet-avatar-runtime.test.ts`（10 件: failed と「共有なし」の区別・再試行・version 上昇・非 Tauri/Android）と、`freenet-avatar.test.ts` の追加（`resolvePostAvatar` 5 件・`sharedAvatarForPublish` 4 件・段 throw 2 件・MIME allowlist 1 件） |
| LOW `image/svg+xml` が通る | `decodeSharedAvatar` を `image/*` 前方一致から **`FREENET_AVATAR_MIMES`（webp / png / jpeg）allowlist** に変更（SVG はスクリプトを持つ文書なので `<img>` に渡さない） |
| LOW `bytesToBase64` のコメントが実装と違う | 「Built in chunks」→「1 文字ずつ連結（`String.fromCharCode(...)` は 64 KiB で引数上限に当たる）」に修正 |
| LOW インラインエラーとトーストの二重表示 / `shareProfile` の位置 | プロフィール編集の `avatarError` state と**インラインの `role="alert"` 2 か所**、`.entei-profile-avatar-error` の CSS を撤去し、アップロード失敗も共有失敗も**トースト一本**にした（ルール #2445）。`shareProfile` は `saveProfile` より前へ移動 |
| LOW `author` が null の瞬間だけ自投稿に縮小版が出る | `resolvePostAvatar` は `selfAuthorId === null` なら **post 自身の画像を返す**（自分の identity が未判明の間は「自分の行」と断定できないため、他人の行に自画像を代入しない）。`selfAuthorId === 自分` のときだけ `selfAvatar`（現在のローカルプロフィール画像）を使う。テスト済み |
| Q1 `failed` で既存共有画像を消さない | `sharedAvatarForPublish(failed, previous)` が `previous` を返し、publish しない＝上書きしない。`previous` はセッションの ref、無ければ `readOwnSharedAvatar()` が**キャッシュ行から既存の共有値を読み戻す**（再起動後でも消さない）。テスト済み |
| Q2 `bundled` は無音 | 維持（`bundled` は `''` を publish・トースト無し） |

**既知の限界**:

- `shareLocalAvatar` は `canvas.toBlob('image/webp')` を要求する。WebP を無視して PNG を返す
  環境では**公開をスキップ**する（fail-closed）。WebView2 / Chromium / Safari 14+ は WebP 対応。
- 再エンコードは保存のたびに走る（数段の Canvas 描画で数十 ms）。プロフィール保存は
  ユーザー操作なので体感差は無い。
- 受信アバターは**メモリの `blob:` URL キャッシュ**のみ（`freenet_profiles` の BLOB が永続側）。
  ページを閉じれば URL は消え、次回は DB から作り直す。
- **Android ではアバター共有もアバター表示も常に空**: `profileRuntimeAvailable()` は
  `isTauri() && !isAndroid()`（ルール #2694）なので、`loadFeedProfileAvatars` /
  `readOwnSharedAvatar` は Android で即 `{ urls: new Map(), failed: false }` / `null` を返し、
  投稿・コメントは従来どおり既定画像のまま。① のデスクトップ限定 identity と同じ境界で、
  Android 対応は ① の identity 移植と同じターンで扱う。
- ブラウザ実測（Canvas 再エンコードと `blob:` URL の描画）は未実施のまま。コード側は
  実装済みで、残りは実機 E2E のみ。

### 10.13 実装記録（④ ハンドル契約＝1人1つの名前・2026-12-24）

`username` の一意性を **契約（WASM）で強制**する。profile と同じく
**Rust は署名・id 導出・同梱 WASM の提供だけ / Web が WS で GET→PUT→UPDATE 送信**
（§10.5 の「WS クライアントは JS に1実装」を維持。新規依存ゼロ）。

**なぜ別契約か**: profile は「1 identity に 1 レコード」（parameters = identity id）だが、
ハンドルは逆で **「1ハンドルに 1 owner」**。`parameters` = 正規化済みハンドルのバイト列
（`yosiakefas`、`@`なし小文字 ASCII）なので、instance id は
`base58(BLAKE3(code_hash ‖ parameters))` で**ハンドル固有に決まる**。同じ名前の別インスタンス
は作れない＝パラメータ集合が一意性キーそのもの。

**状態**（`HandleState`）:
```json
{ "handle": "yosiakefas", "owner": "<base58 identity id>", "pubkey": "<hex>",
  "sig": "<hex>", "claimed_at": 1730000000000, "released": false }
```
- 署名 domain = `b"entei handle v1"`（Ed25519、`verify_exact`）。payload =
  `u32be len(handle) ‖ handle ‖ u32be len(owner) ‖ owner ‖ u64be claimed_at ‖ u8 released`。
  `released` バイトが payload 内にあるので、release の署名を claim として replay できない。
- `owner == base58(key_set_id(b"entei identity v1", keys))`（タイムラインの `author` /
  プロフィールの parameters と同じ id）。キーをすり替えれば owner が変わる。
- 上限: **handle ≤ 24B**、owner ≤ 64B、pubkey hex ≤ 128B、sig hex ≤ 512B。
  `handle` の上限は profile / timeline の「表示用 64B」とは別物で、**インスタンスキーそのもの**
  （1 バイト増える＝別ハンドル）。2026-12-23 に 64B → **24B** へ変更した（`@yosia_kefasu`
  級の名前を収める上限）。この変更でコントラクトの code hash が変わり、**全ハンドルの
  instance id が変わる**ので、旧コントラクトの claim は新コントラクトでは未 claim 扱いに
  なる（ピン値は `yosiakefas` → `6fS1U4Xqd8g1dmGMTYsST81aDxrKRka8aYzte8pocax5`）。

**更新ルール**（`handle_update_is_acceptable`、すべて契約 `update_state` が強制）:
- 未 claim インスタンス → `released: false` の claim で開始（release では開始できない）。
- claim 済み（`released: false`）→
  - **別 owner の claim は拒否**（ハンドルは取られている）
  - 同 owner の再 claim は no-op／冪等（同一 state は保存バイトを返すだけ）
  - **現 owner 署名付きの release のみ受理**（他人の release は拒否）
- release 済み（`released: true`）→
  - **誰でも新規 claim 可能**（先着順）
  - さらなる release は拒否（現 owner が存在しない）
- 候補はすべて `handle_is_valid`（正準 handle / parameters 一致 / pubkey→owner 束縛 /
  署名検証）を通る必要がある。非正準（`@yosiakefas`、`Yosiakefas`、`yosiakefas_` 等）は
  parameters の時点で拒否。

**層の分担と変更ファイル**

| 変更ファイル | 内容 |
| --- | --- |
| `crates/entei-freenet-handle-contract/src/lib.rs`（新規 539行） | `HandleState`、`handle_is_canonical`、`handle_signing_payload`/`handle_state_payload`、`identity_id_for_keys`、`handle_fields_are_valid`、`handle_is_valid`、`handle_update_is_acceptable`、`handle_instance_id`、`#[contract] impl ContractInterface`（validate_state / update_state / summarize_state / get_state_delta）。`crate-type = ["rlib"]`（cdylib は共有 target で型衝突、`cargo rustc --crate-type cdylib` で別途出力） |
| `crates/entei-freenet-handle-contract/tests/handle.rs`（新規） | **27 テスト**（`the_handle_cap_is_twenty_four_bytes` = 上限 24B をピン留めし、24B 受理／25B 拒否と契約エントリポイントでの拒否を検証）: 正常 claim、別 owner claim 拒否、同一 owner の同値再送は no-op／新 `claimed_at` での再 claim は拒否、release→別 owner claim 可、他人 release 拒否、release 済み再 release 拒否、未 claim への release 拒否、改ざん各フィールド／claim 署名の release 流用、非正準 handle 拒否、上限超過、payload 形式、summary/delta、instance id の固定値（code_hash=`ab`×32, params=`yosiakefas` → `9UbphY4DXETRLEZt1RUgk9iFAg3wLbVFpTJ11G3ToFYY`） |
| `crates/entei-freenet-handle-contract/wasm/entei_handle_contract.wasm`（新規） | `--release` ビルドの生 WASM（`\0asm` マジック、377,054 B）＋`wasm/README.md`（再ビルド手順・キー回転の注意） |
| `src-tauri/build.rs` | `embed_freenet_contract(...)` で `entei_handle_contract.wasm` を `OUT_DIR` へコピー＋ cfg `entei_handle_contract_wasm` |
| `src-tauri/Cargo.toml` | `entei-freenet-handle-contract`（`default-features = false`：`#[contract]` の `#[no_mangle]` 4 シンボル衝突を回避） |
| `src-tauri/src/freenet_node.rs` | `HANDLE_CONTRACT_WASM` / `HANDLE_INITIAL_STATE`、`handle_contract_id(handle)`（`handle_instance_id` を埋め込みコードハッシュで呼ぶ。非正準は `None`）、`handle_contract_wasm()`。テスト: 生モジュール・**ノードの `from_params_and_code` と一致**・固定値（`yosiakefas` → `6fS1U4Xqd8g1dmGMTYsST81aDxrKRka8aYzte8pocax5`、WASM 再ビルドで更新）、実 executor E2E（PUT→claim(A)→別 owner(B) claim 拒否→A release→再 release 拒否→B claim 可） |
| `src-tauri/src/freenet_identity.rs` | `sign_handle_with_seed`（claim/release 共通、`handle_is_canonical` + `handle_fields_are_valid` を通してから署名）、`sign_handle_claim_with_seed` / `sign_handle_release_with_seed`、IPC `freenet_handle_instance_id` / `freenet_handle_contract_wasm`（base64）/ `freenet_handle_sign_claim` / `freenet_handle_sign_release`。テスト: 署名が契約の検証を通る、非正準拒否、locked 拒否、instance id 導出、WASM の base64 |
| `src-tauri/src/lib.rs` | `generate_handler!` に上記 4 コマンドを登録（アプリコマンドは capability エントリ不要。`lib.rs` 176-216 行の注記どおり app ACL manifest を持たないため `COMMANDS`/permissions への追加は**不要**） |
| `apps/web/src/features/timeline/freenet-handle.ts`（新規） | 純粋ルール（`handleIsCanonical`＝契約と同一、**`canonicalizeHandle`**（正準へ整形：24 バイト切り詰め＋末尾区切り除去、ASCII が何も残らない名前は生成フォールバック `entei_xxxx`）、`parseFreenetHandleState`/`parseFreenetHandleStateBytes`（fail-closed、空/`null` は未 claim）、`handleOwnershipOf`）、フロー（`claimHandleWith` / `releaseHandleWith`、注入ポート）、`FreenetHandleClient`（`FreenetProfileClient` と同じ直列化・fail-soft、**PUT を追加**：`putHandleInstance` は code + handle parameters + 初期状態 `null`）。自 owner の active claim は GET の結果をそのまま `claimed` として返し、署名も書込も行わない（`freenet_handle_already_owned` を trace）。非正準 handle の claim/release は `freenet_handle_claim_skipped` / `freenet_handle_release_skipped` を trace（黙って skip しない） |
| `apps/web/src/features/timeline/freenet-handle-runtime.ts`（新規） | IPC 配線（`freenet_handle_instance_id` / `freenet_handle_contract_wasm` / `freenet_handle_sign_claim` / `freenet_handle_sign_release` / `freenet_identity_status`）＋共有クライアント。`fetchHandleOwnership` / `claimFreenetHandle` / `releaseFreenetHandle`。**fail-soft**（ノード不達・未解錠・WASM 非同梱は `null`/`failed` + trace、throw しない）。trace の area は `profile` ではなく **`handle`**（`trace-logger.ts` の `TraceArea` に追加） |
| `apps/web/src/components/onboarding/OnboardingApp.tsx` | **モック定数 `TAKEN_USERNAME = 'yosia'` を廃止**。`submitAccount` は **実効ハンドル**（`effectiveAccountHandle` = 入力 username、空なら表示名から derive した slug）を `submitIdentity('create', …, handle)` に渡す。`create` の順序は ①**実 claim 参照の事前チェック** `fetchHandleOwnership(handle)`（他人の `claimed` なら `taken` ラベルで停止＝**profile も avatar も identity も何も書かない**）、② `prepareProfile()`（profile 行＋avatar 保存）、③ `createFreenetIdentity` + `pinIdentityHandle`、④ `claimFreenetHandle(saved.username || handle)`（`taken` なら同じラベルで停止、それ以外の失敗は fail-soft で先へ）。空 username では derive 後の slug を **`canonicalizeHandle` に通してから** claim し、その同じ値を `setLocalProfileNameAndUsername` に渡して profile の `@username` と claim 値を一致させる（`deriveProfileUsername` は `\p{L}` を残すので日本語だけの名前は非正準になる。放置すると claim が silent に起きない）。置換が起きたら `onboarding_handle_canonicalized` を trace（`source`/`raw`/`handle`/`truncated`）。username input に `maxLength={FREENET_HANDLE_MAX_BYTES}` |
| `apps/web/tests/freenet-handle.test.ts`（新規） | **27 テスト**: 正準ルール（上限 24B のピン留め含む）、`canonicalizeHandle`（正準は不変／24 バイト切り詰め＋末尾区切り除去／日本語名は `entei_xxxx` フォールバック）、パーサ fail-closed、ownership（released は claimed:false）、claim フロー（初回 PUT→publish、自 owner の active claim は署名も書込もせず `claimed`、他人 claim 済みは署名せず `taken`、release 済みは誰でも claim 可、update 拒否後の再読で `taken` 判定、locked/WASM 無し/PUT 拒否は failed、非正準は何も触らず拒否）、release フロー（owner は release、他人は署名せず `not-owner`、未 claim/ release 済みは failed）、クライアント（GET/PUT/UPDATE、拒否は false/null、不正 instance id 拒否、GET 直列化） |
| `apps/web/tests/onboarding-identity.test.tsx` | `freenet-handle-runtime` をモックし、**taken 実 claim で停止（profile 行・identity とも未書込）**、claim 成功で profile→identity→claim の順に進む、claim 時の race で taken 停止、オフライン（claim failed）は fail-soft で完了、username 空欄では derive 後の slug を claim、**日本語ニックネーム `テスト` は正準な `entei_xxxx` に置換され saved/pinned/pre-check/claim が同一値**（trace も確認）、**80 文字ニックネームは 24 バイトに切り詰め**、を追加（計 17 pass） |
| `apps/web/tests/onboarding.test.tsx` | モック taken テストを削除し、「identity runtime が無ければどの username も taken 扱いしない（fail-soft）」に差し替え。live region / 赤ラベル解除のテストはパスワードエラーで代替 |

**テスト結果**: `cargo test --manifest-path crates/entei-freenet-handle-contract/Cargo.toml` **27 pass**、
`cargo test --manifest-path src-tauri/Cargo.toml --lib` **77 pass**（実 executor E2E 含む）、
`bun run check` 0 errors、`bun test --isolate tests/freenet-*.test.ts tests/profile*.test.ts*
tests/onboarding*.test.tsx tests/timeline-*.test.ts*` **408 pass**。

**既知の限界**:

- **ローカルモードのノードは ring に参加しない**ので、claim/owner の GET・PUT・UPDATE が
  見るのはこの端末のノードが持つ契約だけ。ネットワーク越しの他者の claim は
  ring 参加時に初めて競合する（その時点で契約が拒否し、UI 側は `taken` を再表示する）。
- `freenet_handle_contract_wasm` は WASM 全体（376 KB → base64 約 502 KB）を IPC で返す。
  claim は初回 PUT のときだけ呼ぶ。将来キャッシュしてもよいが、今は 1 往復のコストとして許容。
- 事前チェックと claim の間に他人が claim した場合（race）、identity は作成済みで残る。
  その場合の再 submit は `freenet_identity_create` が `identity already exists` で失敗する
  （既知のエッジケース。通常は事前チェックで停止するため実害は小さい）。
- release の UI（プロフィール設定からのハンドル解放）は今回**未実装**。Rust コマンド・
  Web フロー（`releaseFreenetHandle`）・契約ルール・テストは揃っているので、UI を足すだけで
  解放→別 owner の再 claim が使える。
- **実ノード WS 経由の E2E は未実施**。Rust 側は実 executor での E2E（PUT→claim→拒否→release→claim）
  を実行済みだが、Web 層の `FreenetHandleClient` の PUT/GET/UPDATE はスクリプト接続でのテストのみ
  （`freenet-handle.test.ts` 22 pass）。実ノードの WS に `putHandleInstance` を通す経路、とくに
  容器の `codeHash: []`（ノードがコードから再計算する前提）は実機確認が残っている。

### 10.13.1 起動時の自動 claim は行わない（2026-12-27 廃止）

起動時の自動 reclaim（旧 `handle-reclaim.ts`）は撤去した。自動採番 ID でも旧派生 ID でも
毎起動 claim を走らせる複雑さは不要で、自動 claim は古い派生 username（`yoshia_kefasu`）を
再 claim してしまう。handle の正はプロフィール契約だけで、claim はオーナーがプロフィール
保存時に明示的に行う経路（`ProfileDashboard.saveProfile`）のみ維持する。

旧 device-local pin（localStorage `entei.freenet.identity-handle.v1`）は
`migrateLegacyIdentityHandlePin` が起動時 hydration で一度だけ読み、この identity のもので
あればローカル username キャッシュへ移して旧キーを削除する。プロフィール契約が空でローカル
username が表示名由来の旧派生値の場合は、その値を publish せず自動採番 ID へ置き換える。

### 10.14 実装記録（⑤ identity バックアップ＝Discord キーの暗号化 identity・2026-12-24）

Windows で作った Freenet identity を Android 等の別端末で引き継ぐ（従来は「新規作成」に
なっていた）。**暗号化済み `identity.json` を Discord ユーザーID に紐づけて Freenet に預け、
別端末で同じ Discord アカウントでサインイン → 取得 → パスワードで解錠 → 同じ identity に**
する。profile / handle と同じ分担（**Rust は署名・id 導出・同梱 WASM・blob の export/import
だけ / Web が WS で GET→PUT→UPDATE 送信**）。

**なぜ別契約か**: profile は parameters = identity id、handle は parameters = handle slug。
backup は **parameters = 正規化した Discord ユーザーID**（ASCII 数字のみ・先頭 0 なし・
≤ 32B）。instance id = `base58(BLAKE3(code_hash ‖ parameters))` なので **Discord アカウント1つに
つきインスタンスは1つ**。

**状態**（`IdentityBackupState`）:
```json
{ "owner": "<base58 identity id>", "pubkey": "<hex>", "sig": "<hex>",
  "blob": "<base64: 暗号化済み identity.json>", "version": 1, "updated_at": 1730000000000 }
```
- `blob` は既存の `<app_data_dir>/freenet-identity/identity.json` の生バイトを標準 base64 にした
  もの（Argon2id + XChaCha20-Poly1305 の暗号文そのまま。パスワードもシードもコントラクトには
  渡さない）。上限 8 KiB（`MAX_BLOB_B64_BYTES`）。
- 署名 domain = `b"entei identity backup v1"`（Ed25519、`verify_exact`）。payload =
  `u32be len(owner) ‖ owner ‖ u32be len(blob) ‖ blob ‖ u64be version ‖ u64be updated_at`。
- `owner == base58(key_set_id(b"entei identity v1", keys))`。上限: discord id ≤ 32B、
  owner ≤ 64B、pubkey hex ≤ 128B、sig hex ≤ 512B、`version >= 1`。
- **更新ルール**: 初回は先着（誰でも有効な署名付き state を publish できる）。既存バックアップは
  **同一 owner のみ**、かつ `version` が厳密に増加する時だけ上書き可。同一 state の再送は
  no-op。別 owner の上書き・同一 version で内容が違う state・古い version の replay は拒否。
- `parameters`（Discord id）は state に含めない（owner は pubkey から自己証明され、インスタンスは
  先着で決まる。同じ署名済み state を別 Discord id に置いても同じ暗号文を指すだけで、他人の
  identity は開けない）。

**層の分担と変更ファイル**

| 変更ファイル | 内容 |
| --- | --- |
| `crates/entei-freenet-identity-backup-contract/`（新規） | `Cargo.toml` / `freenet.toml` / `initial_state.json`（`null`）/ `src/lib.rs`（`IdentityBackupState`、`discord_id_is_canonical`、`identity_backup_signing_payload` / `identity_backup_state_payload`、`identity_backup_fields_are_valid`、`identity_backup_is_valid`、`identity_backup_update_is_acceptable`、`identity_backup_instance_id`、`#[contract] ContractInterface`）/ `tests/identity_backup.rs`（**24 pass**）/ `wasm/entei_identity_backup_contract.wasm`（`--release`、`\0asm`、375,682 B）/ `wasm/README.md` |
| `src-tauri/build.rs` | `embed_freenet_contract("entei_identity_backup_contract.wasm", …, "entei_identity_backup_contract_wasm", …)` |
| `src-tauri/Cargo.toml` | `entei-freenet-identity-backup-contract`（`default-features = false`） |
| `src-tauri/src/freenet_node.rs` | `IDENTITY_BACKUP_CONTRACT_WASM` / `IDENTITY_BACKUP_INITIAL_STATE`、`identity_backup_contract_id(discord_id)`（非正準は `None`）、`identity_backup_contract_wasm()`。テスト: 生モジュール、ノードの `from_params_and_code` と一致、固定値 `80351110224678912` → **`7kJL9RxdN2AzJc7W5aLFT2aErk13FAEEAXu1iyMPchz`**、実 executor E2E（PUT→publish(A v1)→B 上書き拒否→A v2→v1 replay 拒否） |
| `src-tauri/src/freenet_identity.rs` | `write_identity_bytes`（既存 `write_identity_file` を共有）、`export_identity_blob`（暗号化済み `identity.json` の生バイトを base64）、`decode_identity_backup` / `import_identity_blob`（base64→identity file→`open_identity`、既存ファイルがあれば上書き拒否）、`sign_identity_backup_with_seed`。IPC: `freenet_identity_backup_instance_id` / `freenet_identity_backup_contract_wasm` (base64) / `freenet_identity_backup_sign` / `freenet_identity_export_backup`（解錠済みのみ） / `freenet_identity_import_backup`（**パスワード付き → raw invoke**、既存ファイル上書き拒否、成功でローカル保存＋解錠）。テスト: 署名が契約検証を通る、非正準 discord id 拒否、locked 拒否、instance id / WASM、export→import 往復（正パスワードで開く・誤パスワード拒否・既存ファイル拒否） |
| `src-tauri/src/lib.rs` | 上記 5 コマンドを `generate_handler!` に登録（app ACL manifest が無いので capability 追加は不要） |
| `apps/web/src/features/onboarding/discord-user-id.ts`（新規） | `entei.discord.user-id.v1`（localStorage）。`discordIdIsCanonical`（契約と同一）、`normalizeDiscordUserId`（trim・数字のみ・先頭 0 除去）、`saveDiscordUserId` / `readDiscordUserId` / `clearDiscordUserId` |
| `apps/web/src/features/timeline/freenet-identity.ts` | `exportFreenetIdentityBackup`（raw invoke）、`importFreenetIdentityBackup`（raw invoke、パスワード） |
| `apps/web/src/features/timeline/freenet-identity-backup.ts`（新規） | 純粋ルール（`parseFreenetIdentityBackupState` fail-closed、`identityBlobAuthorId`）、`publishIdentityBackupWith`（GET→別 owner なら `foreign-owner`／同一 blob なら `unchanged`／version+1 署名→初回は PUT→UPDATE）、`restoreIdentityBackupWith`（GET→blob の `author_id` と `owner` 一致確認→`import`）、`FreenetIdentityBackupClient`（`FreenetHandleClient` と同じ直列化・fail-soft、GET/PUT/UPDATE） |
| `apps/web/src/features/timeline/freenet-identity-backup-runtime.ts`（新規） | IPC 配線（`freenet_identity_backup_instance_id` / `_contract_wasm` / `_sign` / export / import / `freenet_identity_status`）。`fetchIdentityBackup` / `publishStoredIdentityBackup` / `restoreIdentityFromBackup`。trace area は新設の **`identity`**。**fail-soft**（throw しない） |
| `apps/web/src/components/onboarding/OnboardingApp.tsx` | Discord サインイン成功で `saveDiscordUserId(profile.id)`。`enterByIdentityStatus`: ローカル identity 無し＋Discord キーのバックアップあり → 「おかえり」パスワードステップ（`cloudRestore`）へ。submit は `restoreIdentityFromBackup` で解錠・保存（誤パスワードは既存の unlock トースト、バックアップ消滅時は新規作成フォームへフォールバック）。create/unlock 成功後は `publishStoredIdentityBackup()` を fail-soft で 1 回実行 |
| `apps/web/src/features/trace/trace-logger.ts` | `TraceArea` に `identity` を追加 |
| `apps/web/tests/freenet-identity-backup.test.ts`（新規・**22 pass**） | discord id 正準／保存、state パーサ fail-closed、`identityBlobAuthorId`、publish フロー（初回 PUT+publish、同一 blob skip、version+1、別 owner 拒否、各 fail-soft）、restore フロー（成功／missing／blob owner 不一致／誤パスワード／非正準）、クライアント GET/PUT/UPDATE・拒否は false/null |
| `apps/web/tests/onboarding-identity.test.tsx` | backup runtime をモックし、**create 後 publish＋Discord id 保存**、unlock 後 publish、**fresh device でバックアップあり→restore step→restore 呼び出し**、バックアップ無し→account step、誤パスワード→トーストで停滞、submit 時に消滅→account step へ、を追加（計 **24 pass**） |
| `apps/web/tests/onboarding-discord-oauth.test.tsx` | identity 無しのサインインで backup lookup が 1 回走る（fail-soft）ことを期待呼び出しに反映 |

**テスト結果**: `cargo test --manifest-path crates/entei-freenet-identity-backup-contract/Cargo.toml`
**24 pass**、`cargo test --manifest-path src-tauri/Cargo.toml --lib` **86 pass**（実 executor
E2E 含む）、`cargo test --manifest-path plugins/tauri-plugin-modules/Cargo.toml` 既存 pass、
`bun run check` 0 errors、`bun test --isolate tests/onboarding*.test.tsx tests/freenet-*.test.ts`
**336 pass**。

**既知の限界**:

- **ローカルモードのノードは ring に参加しない**ので、backup の GET/PUT/UPDATE が見るのは
  この端末のノードが持つ契約だけ。端末をまたぐ実取得は ring 参加時に初めて成立する。
- 実機ビルド・インストール・実ノード WS 経由の E2E は未実施（Rust 側は実 executor E2E 済み、
  Web 層はスクリプト接続のテストのみ）。
- バックアップは **identity（鍵）だけ**。表示名・bio・avatar・handle の復元は profile / handle
  契約側の役割で、今回の onboarding では復元しない。
- `identity.json` の `created_at` は Windows 作成時のまま保持される（blob をそのまま運ぶため）。

## 11. 合言葉ゲート（フォーク `entei-freenet` ・設計・2026-12-24 追加）

**目的**: 自前ゲートウェイ（kasou）を外（インターネット）に開く必要が出たとき、
**Entei アプリを持つ端末だけを参加させ、無関係な Freenet ノードを締め出す**。
Freenet のプロトコルにはアプリ識別が無いため、フォーク側に「合言葉（join passphrase）」の
検証を足す。純正クライアントは合言葉を出せないので、つながり次第「違うなら帰れ」で切断する。

**方針（ユーザー指示 2026-12-24）**: 安定リリースごとに**新しい合言葉を追加**し、
**古い順からサポートを手放す**（ゲートウェイは複数世代を同時に受け付け、猶予後に古いものを削除）。

### 11.1 現状のハンドシェイク（コードの事実）

| 場所 | 内容 |
| --- | --- |
| `crates/core/src/transport/connection_handler.rs` | UDP ハンドシェイク。`pub(crate) mod native_version` が**このビルドの 8 バイト版数 `OWN`** を定義し、`check()` / `rejected_by()` で相手の版数を判定。互換でなければ `VERSION_INCOMPATIBLE`（理由=相手の8バイト）で閉じる。`rejection_signals_mismatch()` が「ゲートウェイの拒否だけ」を版不整合シグナルに数える |
| `crates/core/src/transport/quic.rs` | QUIC 版（#5940）。`EndpointCore` / `QuicSettings` が `hello_version: [u8; 8]` を持ち、未設定なら `native_version::OWN` に落ちる |
| `crates/core/src/node/network_bridge/handshake.rs` | `HandshakeHandler::new(..., _is_gateway: bool, ...)` と `GatewayJoinPolicy::of(&connection_manager)`。受信の期待登録と突き合わせ（`ExpectedInbound` / `EXPECTED_INBOUND_WINDOW`）を行う |
| `crates/core/src/transport/join_versions.rs` | **ゲートウェイ参加の成功は「ハンドシェイク完了時」に数える**（intro 受信では数えない＝詐称可能だから） |
| `crates/core/src/config.rs` | `is_gateway` / `skip_load_from_network`。`skip_load_from_network=true` のゲートウェイは**孤立モード**（`config.rs:1696` 付近）で他ゲートウェイに繋がらない。CLI `--gateway` は `skip_load_from_network` 下で厳格モード（on-disk の `gateways.toml` を無視） |

→ 版数（8 バイト）は**すでにハンドシェイクで売り合い、不一致なら切断する**仕組みが存在する。
合言葉は**この仕組みの隣に並べる**のが最小変更。

### 11.2 合言葉の表現と検証位置（提案）

- **合言葉 = 32 バイトの固定鍵 `G_i`**（世代 `i` は単調増加の u16）。Entei のバイナリに同梱
  （Rust 側の crate。Web には渡さない）。
- **所持証明はチャレンジ応答**: セッション鍵が確立したあと（QUIC ハンドシェイク完了後、
  UDP では intro 交換で鍵ができたあと）に、接続する側（joiner）が

  ```
  GateProof { generation: u16, tag: [u8; 32] }
  tag = HMAC-SHA256(G_i, "entei-join-gate-v1" ‖ transcript_hash ‖ peer_static_pubkey)
  ```

  を送る。`transcript_hash` はそのセッションのハンドシェイク transcript（エフェメラル鍵を含む）。
  **送信でなく HMAC** なので盗聴されても合言葉そのものは出ない。transcript に束縛するので
  **リプレイは通らない**（別セッションでは transcript が違う）。
- **検証する側（受け入れ）**: ゲートウェイだけでなく**通常ノードも**同じ `join-gate`（許可世代
  リスト）設定を持ち、inbound / accept 側のハンドシェイクで proof を検証する
  （QUIC: `accept_native` と `establish_gateway_join`、UDP: `gateway_connection` と
  `traverse_nat` の `RemoteInbound` 腕）。`generation` が許可世代のどれかで `tag` が一致すれば
  継続、一致しなければ **`JOIN_REFUSED`（専用の切断理由）で即切断**し、trace/metric に 1 行残す
  （版不整合のカウンタと混ぜない）。UDP には close 理由が無いので、検証側は接続を成立させず、
  joiner 側は 11.4 の既知制約どおり。
- **提示する側（接続する側）**: joiner は**接続相手がゲートウェイでも通常ノードでも** proof を
  提示する（QUIC: Hello の TLV、UDP: 完了パケット）。gate-accept バイトも相手の種類を問わず
  待つ。
- **置き場所**: 検証はハンドシェイク（Hello 交換 / 完了パケット）が済んだ地点で行う。
  `join-gate` が空・未設定のノードは従来どおり誰でも受け入れる。

### 11.3 世代とローテーション

- ゲートウェイの設定（`config.toml` か専用ファイル）:
  ```toml
  join-gate = ["v3:<base64 32B>", "v2:<base64 32B>"]   # 先頭が現行、後ろが猶予中の旧世代
  ```
- **アプリノードの `config.toml` にも保存される**: Entei は起動時に `join-gate`（許可
  世代リスト）と `join-gate-credential` を `ConfigArgs` で渡すが、フォークの `config.rs` で
  `join-gate` は `serde(skip)` でないため、freenet の設定永続化でノードの `config.toml` に
  `join-gate` が書き戻される（`join-gate-credential` は `serde(skip)` で保存されない）。
  ファイルはユーザー専用（Unix では 0600 想定）として扱う。
- **Entei のリリース**: `entei-freenet` の定数 `JOIN_GATE: (u16, [u8; 32])`
  （世代, 32 バイト鍵のペア1箇所）を上げて同梱。**安定版リリース単位**で世代を進める。
  世代と鍵が別定数だと片方だけ更新する事故が起きるため、1つのタプルに束ねている。
- **鍵の受け渡し**: Entei は `ConfigArgs`（ライブラリ内プロセス）経由で
  `join-gate-credential` を渡すので、コマンドラインや `ps` には現れない。
  ただしフォークの CLI `--join-gate-credential <vN:BASE64>` は手動テスト用の入口で、
  シェルから使うと `ps` で引数が見える（§11.5）。
- **運用手順**:
  1. 新リリースで新しい世代の鍵を追加（Entei 側の定数を差し替え、ゲートウェイ設定の先頭へ）
  2. 猶予（例: 旧版が一定期間残る想定の 2〜4 週間）のあと、旧世代を設定から削除
  3. 旧 Entei はゲートウェイに拒否される → 更新を促す（版不整合の既存の更新通知経路に乗せられる）
- **世代はハンドシェイクで送る**ので、ゲートウェイ側のログに「どの世代のクライアントが何台」
  が見える（旧世代の残存確認に使う）。

### 11.4 互換性

| クライアント | ゲートウェイ（gate 有効・当社フォーク） |
| --- | --- |
| Entei（同世代 or 許可世代） | 参加可（QUIC は gate-accept バイトで確認、UDP も完了） |
| Entei（拒否された旧世代） | QUIC: `JOIN_REFUSED`（更新を促す）。UDP: 下記の既知制約 |
| 純正 Freenet / 無関係なノード | QUIC: `JOIN_REFUSED`。UDP: ゲートウェイが接続を完了しない（下記） |

| クライアント | 純正ゲートウェイ（gate 無し） |
| --- | --- |
| フォーク joiner | **不可（当社フォークの 804 ゲートウェイのみ）**。フォーク joiner は
  ゲートウェイの gate-accept バイト（1 バイトの uni ストリーム）を待って接続を
  使うので、純正ゲートウェイ相手では join がタイムアウトする。互換は狙わない。 |

- ゲート設定が空なら**従来どおり誰でも参加可**（開発・LAN 内テスト用の逃げ道）。
- **互換性は切る**: 旧 Entei（ゲートを知らない版）は、ゲート設定済みのゲートウェイにも
  通常ノードにも proof を提示できず `JOIN_REFUSED`（UDP は接続不成立）になる。
  **全端末の更新が必要**。ゲートを知る版同士は同じ版数なら通る。
- **ノード間（ゲートウェイ以外の通常ピア接続）も同じゲートを要求する**。ノード自身の
  `join-gate` と credential は Entei が起動時に必ず設定する（§11.6）ので、ゲートウェイを
  経ない端末同士の接続（QUIC native の accept_native、UDP の RemoteInbound 腕）でも
  合言葉の一致が必須。ノードの `join-gate` が未設定なら従来どおり開放。
- **既知制約: UDP 経路の joiner 側拒否通知** — UDP の join は、joiner が完了パケット
  （`JoinGateProof`）を送った時点で joiner 側のハンドシェイクが `Ok` で完了する。
  このプロトコルには完了パケットへの返信が無いため、ゲートウェイが proof を拒否して
  接続を確立しなくても、joiner は拒否を即座には知らない（最初のデータパケットが
  無応答になって初めて失敗する）。QUIC 経路は `JOIN_REFUSED` の close が joiner に
  届くので即座に失敗する。UDP 側の拒否通知は既知の制約として残し、
  `connection_handler/tests/udp_join_gate.rs` が現状（joiner は Ok、gateway は
  handed=false）を固定している。

### 11.5 攻撃面

- **アプリからの鍵抽出**: バイナリから `G_i` を抜かれたら終わる（難読化は抑止でしかない）→
  **世代を進めて旧を捨てる**ことで、漏れた世代の寿命を短くする。
- **リプレイ / 盗聴**: transcript 束縛の HMAC なので通らない（11.2）。旧セッションの proof を
  新セッションの Hello TLV に載せても `JOIN_REFUSED` になる
  （`quic/tests.rs` の `a_quic_join_gate_refuses_a_proof_replayed_from_an_earlier_session`）。
- **ダウングレード**: 旧世代を許す猶予中は旧世代の持ち主が入れる（＝漏れた鍵の寿命）。
- **DoS**: 検証はセッション鍵確立後なので、接続自体は張られる。拒否は 1 フレームで切る。
  既存の intro レート制限（`GwIntroEvent::*`）が上流にあるので影響は小さい。
  拒否ログは `REFUSAL_INFO_WINDOW`（60 秒）ごとに最初の `REFUSAL_INFO_LIMIT`（10）件を `info`、以降は `debug` に落ちる（窓が替わった最初の拒否で、前窓で抑えた件数を `info` で 1 行サマる）。受け入れログは毎回 `debug`。
  join の窓は `MIN_GATE_ACCEPT_WINDOW`（500ms）だけ延長され、Hello 交換が窓終端付近に終わっても gate-accept バイトまで間に合う。
- **ログへの漏洩**: `join_gate` の設定エラーは entry の位置（`#index`）だけを出し、鍵は含めない。
  `JoinGateCredential` / `JoinGate` / `GateSettings` / `QuicSettings` および
  `NetworkApiConfig` / `NetworkArgs` の `Debug` は鍵を `<redacted>` に置き換える。
- **`ps` からの見え方**: CLI 引数 `--join-gate-credential` は `ps` / `/proc/*/cmdline` で
  見える。Entei は `ConfigArgs` に直接渡す（プロセス起動引数には出ない）ので通常運用では
  露出しない。CLI で手動起動する場合のみ前提として `ps` 可視を許容する（鍵自体が
  漏れ前提のクライアント側合言葉であることは変わらない）。
- **ゲートウェイの秘密**: `G_i` は「合言葉」なので秘密扱い（`config.toml` は 600、リポジトリに
  置かない。Entei 側に同梱するのは**アプリが自分で使う公開クライアント側の鍵**という位置づけで、
  漏れ前提の設計）。ただしアプリノードでは同じ値が `join-gate` 許可リストとして
  ノードの `config.toml` にも書き戻される（§11.3、保存先はユーザー専用ファイル）。

### 11.6 実装計画（フォーク側と Entei 側）

| 場所 | 変更 |
| --- | --- |
| `crates/freenet-core/crates/core/src/transport/join_gate.rs` | proof の表現・HMAC・検証・世代重複/不正 entry の fail-closed・鍵を伏せた `Debug`・拒否ログのレート制限 |
| `crates/freenet-core/crates/core/src/transport/connection_handler.rs` | UDP 経路の `GateProof` フレーム、ゲートウェイ受け入れ（`gateway_connection`）とノード間 `RemoteInbound` 腕での検証、接続する側は相手の種類を問わず proof を提示、拒否時の接続不成立（joiner 側通知は 11.4 の既知制約） |
| `crates/freenet-core/crates/core/src/transport/quic/native/setup.rs` | QUIC joiner（`connect_native` / `join_native`）が Hello TLV に proof を載せ、gate-accept バイトを待つ。受け入れ側（`accept_native`）が `verify_join_gate` で検証し、ゲートの有無を問わず gate-accept バイトを送る（共通ヘルパー `verify_join_gate` / `send_gate_accepted` は gateway 経路と共有） |
| `crates/freenet-core/crates/core/src/transport/quic/upgrade/driver.rs` | QUIC ゲートウェイの join（`establish_gateway_join`）が共通ヘルパーで検証・`JOIN_REFUSED` close・gate-accept バイト送信 |
| `crates/freenet-core/crates/core/src/config.rs` | `join-gate` 設定の読み込み（世代つき配列）、`join-gate-credential` は `serde(skip)`、鍵を伏せる `Debug` |
| `crates/freenet-core`（submodule） | テスト: 同世代で参加可 / 旧世代で参加可 / 未知世代・誤鍵・proof 無しで `JOIN_REFUSED` / 旧セッション proof の新セッション Hello リプレイで `JOIN_REFUSED` / transcript 不一致 / Hello が窓終端付近でも gate-accept を読める / 設定 fail-closed / entry エラーに鍵が現れない / **ノード間（非ゲートウェイ）の QUIC native: proof 無し・誤鍵で `JOIN_REFUSED`、正しい proof で接続成功、未設定なら誰でも可** / **ノード間 UDP: proof 無し・誤鍵で不成立、正しい proof で接続成功、未設定なら誰でも可** |
| `src-tauri/src/freenet_node.rs` | `JOIN_GATE: (u16, [u8; 32])` 定数（1箇所）、joiner として proof を提示し、ノード自身の `join-gate`（許可世代リスト）にも同じ値を設定（全受信接続を検証） |
| `docs/` | この節、運用手順、`kasou` の設定例 |

**完了条件**: 実测で (1) Entei 同士は参加できる、(2) ゲートを持たない接続が `JOIN_REFUSED` で
切られる、(3) 旧世代を許可した状態では旧 Entei も入れる、(4) kasou のログに世代が残る。

### 11.7 未決・スコープ外

- ~~ゲートウェイ以外のノード（端末同士のピア接続）にも同じゲートを要求するか~~ →
  **全ノードで要求する**（2026-12 決定・実装済み）。ゲートウェイ参加時だけでなく、
  通常ノード同士の接続（QUIC native / UDP）でも inbound 側が proof を検証し、
  接続する側は相手の種類を問わず proof を提示する。これにより P2P ネットワークには
  Entei 端末（合言葉を知る版）以外は一切入れない。旧 Entei は更新が必要（§11.4）。
- 世代の自動配布（サーバから新鍵を取る仕組み）は今回のスコープ外（リリース同梱で進める）

### 11.8 入口リスト配布（Supabase → kasou）・ハートビート（2026-12 追加）

**目的**: ゲートウェイが kasou 1 台だけだと、kasou が落ちたときに新規端末が
参加できない。端末自身がオンラインを宣言し、公開可能な入口（addr + 公開鍵）を
住所録に集めて配る。**住所録は Supabase（PostgREST 直接、`public.gateways`）のみ**。
取得・announce の層は **L0 キャッシュ → L1 Supabase → stale キャッシュ → kasou**。
既存の Cloudflare Worker（`https://entei-fnaddress.gorakudo.org`、リポジトリ内
`workers/entei-gateway-directory/`）は**当面不使用**（リソースは残すがアプリの配線からは外す）。

#### Supabase 住所録（メイン）

- Project URL `https://ushjtekmysswkumzqvwn.supabase.co`、REST base は `{URL}/rest/v1`。
  認証は publishable anon key（公開可・コード埋め込み前提）。RLS は anon/authenticated に
  SELECT / INSERT / UPDATE を許可し **DELETE は不許可**（GRANT も select/insert/update のみ）。
  テーブル・RLS・GRANT・インデックス・トリガーの DDL は
  `supabase/migrations/20261225000000_gateways.sql` に固定（2026-12 に本番へ適用済み）。
- テーブル `public.gateways`：`pubkey text PK`（小文字 hex64＝ノードの生 Ed25519 公開鍵）、
  `addr text`、`ts bigint`（epoch ms）、`sig text`（hex128）、
  `last_seen timestamptz`（default now()、インデックスあり）。
- **サーバー側ガード（`gateways_guard` トリガー）**: INSERT/UPDATE 時に
  `pubkey` 64 小文字 hex / `sig` 128 小文字 hex / `addr` 3..300 文字 / `ts > 0` を検査し、
  `last_seen` を常に `to_timestamp(ts/1000)` で上書きする（`last_seen` だけを偽装した並び替え不可）。
  UPDATE で `pubkey` の変更を拒否し、`ts` の巻き戻しは old が鮮度内（24h 以内）の時だけ拒否する
  （鮮度内の行を anon が沈めるのは不可、時計巻き戻し後の正規 upsert は old が古くなれば通る）。
  `ts` が現在より 5 分超未来も拒否する。関数は `set search_path = pg_catalog` で固定する。
- **announce（upsert）**: `POST {REST}/gateways`、
  headers `apikey: <anon>` / `Authorization: Bearer <anon>` /
  `content-type: application/json` / `Accept-Encoding: gzip` /
  `Prefer: resolution=merge-duplicates,return=minimal`。
  body は `{ pubkey, addr, ts, sig, last_seen }`（`last_seen` は `ts` の RFC 3339 UTC 表記）。
  署名はドメイン `entei-gateway-directory:v1` の `"<pubkey>|<addr>|<ts>"`
  （freenet-crypto フレーミング）。
- **取得**: `GET {REST}/gateways?select=pubkey,addr,ts,sig,last_seen&order=last_seen.desc&limit=50`。
  headers は同じ（`apikey` / `Authorization` / `Accept-Encoding: gzip`）。
  50 行取得し、検証と許可リストを通った先頭 **4 件**だけを採用する（フィルタしてから 4 枠で打ち切るので、攻撃者の行が 4 枠を埋めて信頼済みエントリを押し出すことはできない）。
- **信頼境界はゲートウェイ公開鍵の許可リスト**: Supabase は anon 書込みをサーバー検証しないため、
  取得した各行について (1) `pubkey` 64 小文字 hex・`sig` 128 小文字 hex・`addr` 形状、
  (2) **`ts` 鮮度窓**（`now - 24h <= ts <= now + 5min`、古い行は棄却）、
  (3) **`last_seen` と `ts` の整合**（RFC 3339 を ms に直して差 2 秒以内。announce は同じ ms から
  `last_seen` を書く）、(4) Ed25519 署名検証（`freenet_identity::verify_gateway_announcement`）を
  すべて通した行だけを採用する。不正な署名・鮮度外・`last_seen` 不一致・小文字 hex 以外はスキップ。
  **ただし署名は自己署名であり「行を書いたのが行の中の鍵」しか証明しない**ため、最終的な信頼境界は
  `TRUSTED_GATEWAY_PUBKEYS`（現状 kasou の `GATEWAY_PUBLIC_KEY` のみ、将来は追記）であり、
  許可リスト外の pubkey の行は署名が正しくても破棄される。同じフィルタは採用上限（4 件）適用の
  **前**と、`merge_gateway_entries`（キャッシュ経由を含む最終境界）の両方で適用する。
- **24h ローカルキャッシュ**: 取得結果を `app_data_dir/freenet-gateway-cache.json` に
  永続化し（プロセス内メモリコピーも併用）、24h 以内はキャッシュを優先する
  （L0 キャッシュ）。キャッシュの各エントリには `ts` / `sig` も保存し、**読み出し時にも
  形状と Ed25519 署名を再検証**して改ざんキャッシュを弾く。期限切れ・キャッシュ無し・
  失敗時に再取得。失敗はキャッシュしない。
  TTL 判定は `0 <= now - fetched_at < 24h`（時計巻き戻しは fresh 扱いしない）。

#### Cloudflare Worker（当面不使用）

`workers/entei-gateway-directory/` と `https://entei-fnaddress.gorakudo.org` は当面使わない。
アプリの取得・announce は Supabase のみで、Worker へのフォールバックは行わない
（ディレクトリ・DNS・設定のリソース自体は削除せず残す）。

#### アプリ側（`src-tauri/src/freenet_node.rs`）

- **住所録の優先順位（L0 → L1 → stale → kasou）**: **L0 ローカルキャッシュ（メモリ→ディスク、24h TTL）をまず同期で即参照**し、期限内ならネットワークを一切叩かない。無い/期限切れなら **L1 Supabase（800ms タイムアウト）**、失敗または検証後 0 件なら **stale キャッシュ**、キャッシュも無ければ **kasou のみ**。**失敗はキャッシュしない**（次の機会に再取得）。HTTP クライアントはプロセス共有で `Accept-Encoding: gzip` を常時送信（reqwest の `gzip` feature で自動展開）、応答は 64 KiB 上限。
- **起動をブロックしない取得**: ノード起動時は L0 キャッシュだけを同期で見て即座にゲートウェイ一覧を確定する。キャッシュ無し/期限切れなら stale キャッシュ（無ければ kasou のみ）で今回の起動を進め、**バックグラウンドで 1 回だけ** L1 Supabase の更新を走らせて L0 キャッシュへ永続化する。更新結果は次回接続（次回のノード起動試行）から使う。ユーザーを待たせない。
- **順序（kasou は最後尾）**: `merge_gateway_entries` は **住所録のエントリ（最大 4 件）→ 最後尾に kasou** の順に並べる（`TRUSTED_GATEWAY_PUBKEYS` に無い pubkey のエントリはここでも除外、kasou と同一 addr の住所録エントリは kasou に一本化、重複・不正エントリは除去、合計最大 **5 件**）。freenet の `maintenance_gateway_bootstrap` は先頭から **3 件同時**に接続を試み（`BASE_CONCURRENT_CONNECTIONS = 3`）、`select_bootstrap_gateway` は先頭の非除外を選ぶ。そのため **住所録に 3 件以上あると kasou はそのラウンドでは試されない** — 「アプリはオンラインなら常に自分を入口として宣言し、kasou は最後の助け役」という意図どおりの挙動。住所録が全滅なら kasou のみで従来どおり起動する。
- **kasou の外部到達用住所（自宅 WiFi 外からでも届く）**: 組み込みゲートウェイは `entei-fn.gorakudo.org:33702`（Cloudflare A レコード → router の UDP/TCP 33702 転送 → `192.168.100.46`）を第一に、LAN フォールバック `192.168.100.46:33702` を併記する。freenet の `--gateway` は `SocketAddr` 必須でホスト名を拒否するため、Entei が起動時に DNS 解決した IPv4 を第一エントリ、LAN フォールバックを第二エントリとして渡す（解決失敗時は LAN のみ）。
- **ハートビート（既定 ON・オンライン時のみ・5 分間隔維持）**: オンライン = ノードが loopback API に応答し、接続ピアが 1 以上（リングに参加済み）。オンラインの間は 5 分ごと（`HEARTBEAT_SECS = 300`）に **Supabase へ upsert**（`POST {REST}/gateways`）で **`reachable: true` の入口として自分を宣言**する（Worker フォールバックはしない：失敗は記録のみ）。オフライン（ノード未起動／ピア 0）、identity 無し、identity がロックされている（署名鍵がメモリに無い）間は送信せず、15 秒ごとにローカルで再確認してオンラインになったらすぐ宣言する（`HEARTBEAT_OFFLINE_RETRY_SECS`）。identity の Ed25519 公開鍵を `pubkey` にし、`ts` と署名を送る。**合言葉・秘密鍵・マスタシードは送らない**。失敗・成功は **状態が変わった時だけ** trace に 1 行（`gateway_announce_failed` / `gateway_announce_ok`）出し、UI には出ない。
- **`addr` の決め方（届くか不明でも常に宣言）**: ノードが ObservedAddress で自分の公開 IPv4 を学習済みなら、その IPv4＋観測ポート（`NodeDiagnostics` の `listening_address`）。公開 IPv4 が得られない（プライベート／ループバック／IPv6 等）ときはそのティックを送らない。NAT 越しで実際には届かない `addr` でも「オンラインなら常に宣言」し、接続はハンドシェイク・合言葉ゲート（§11.2）で検証される。
- **合言葉**: 入口が増えても同じ `join-gate` / `join-gate-credential` が全接続に効く（§11.2）。偽の入口は `JOIN_REFUSED` になるだけ。
- **プライバシー**: 既定で ON。`pubkey`（= identity の Ed25519 公開鍵）、`addr`、タイムスタンプ、署名が Supabase に渡る。完全に止めたい場合は環境変数 `ENTEI_GATEWAY_DIRECTORY=off`（または空）を設定する（住所録機能を完全に無効化し kasou のみ）。
- **kasou 全落ち時**: 住所録（Supabase）を引き続き使えるのは、**許可リストに載ったゲートウェイ**（現状は kasou のみ）の登録が生きている場合だけ。許可リスト外のオンライン端末は偽エントリ対策として接続先リストから破棄されるため、kasou が落ちて許可リストに追加のゲートウェイが無ければ接続不可（従来どおり）。将来、許可リストへ別ゲートウェイの公開鍵を追記すればその登録は使われる。

#### kasou の入口自己申告（announcer）

- 小さな Rust バイナリ `entei-gateway-announcer`（`crates/entei-gateway-announcer/`）。kasou 上ではビルドせず、Windows で `cargo zigbuild --release --target x86_64-unknown-linux-musl` して `~/.local/bin/entei-gateway-announcer` に置く。
- **鍵**: `~/.config/entei-gateway-announcer/key.hex`（32 バイト Ed25519 seed の 64 文字小文字 hex。無ければ初回に生成し、ディレクトリ 0700・ファイル 0600、値はログに出さない）。住所録用の Ed25519 鍵であり、合言葉（§11）の鍵とは無関係。公開鍵 hex がそのまま `nodeId`。
- **addr**: 既定 `entei-fnaddress.gorakudo.org:33702`（DNS 名で告知。Cloudflare A レコード → router の 33702 転送 → 192.168.100.46）。`--addr` / `--key` / `--url` で上書き可。
- **実行**: systemd user timer `entei-gateway-announcer.timer`（`OnBootSec=30s`、`OnUnitActiveSec=5min`）＋ oneshot service `entei-gateway-announcer.service`（lingering 有効）。1 回の署名付き `POST /announce`（`reachable:true`）で、成功/失敗を stderr に 1 行、終了コードで成否。
- **TTL**: Supabase 住所録のクライアント採用は `ts` 鮮度窓 24h。5 分間隔で更新するため鮮度内に維持される。
- **役割**: kasou は住所録の**最後尾**に載る最後の助け役の入口。通常はオンラインなアプリ端末どうしが住所録の上位で先に選ばれる。

### 10.15 実装記録（タイムライン契約 v3 — 返信と LikeSet 共有）

> **⚠️ この節は履歴（v3 世代）です。** 現行のタイムラインは不変論理ID v4・`comments_enabled`/`extra` 封筒・EB2 ブロック・Board/Chunk 日別構成へ移行済みです。正本は `docs/FREENET_PRODUCTION_ARCHITECTURE.md`。

v2 契約（`crates/entei-freenet-contract`）をベースに、**返信（コメント）といいねを端末間で共有**するための v3 を実装した。後方互換は持たない（wire 形式と署名ドメインが変わり、キーが回転する）。契約の実装・検証・WASM 同梱に加え、Web UI 配線（返信 = `parent` 付き署名投稿の publish とスレッド統合、いいね = LikeSet の更新→署名→publish と全 LikeSet からの件数/押下状態導出）まで完了している。端末間の実機 E2E は未実施。

### 10.15.1 新コントラクトキー

```
E6ZhdbNVqbiRHgV77hxgo8jS49WNNB7SCQ147P9mXyoJ
```

- `crates/entei-freenet-contract/wasm/entei_freenet_contract.wasm`（`--release`、`cargo rustc --crate-type cdylib`）
- `src-tauri/src/freenet_node.rs` 当時の `TIMELINE_CONTRACT_ID` ＋テストのピン値（現行は固定キー定数なし）
- `apps/web/src/features/timeline/freenet-timeline.ts` 当時の `FREENET_TIMELINE_CONTRACT_ID`（現行は `FREENET_TIMELINE_CURRENT_CHUNK_CODE_HASH` / `FREENET_TIMELINE_CURRENT_BOARD_CODE_HASH`）
- `apps/web/tests/freenet-timeline.test.ts` 期待値
- `crates/entei-freenet-contract/wasm/README.md`

**retired（当時のリスト。現行はさらに8世代分の chunk code hash と固定インスタンス一覧を保持）**: `E9wbp7DrGjqxeGpz1VkkWxbe6C6etdTUqAxiCYeQ9mHu` / `2CPEvAEPAWFLcwFEyFynbLZB741qSPnUUugjghXbQLby` / `97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C` / `CLjrNoEsQjCZTwnxDVk8iArfBhCCxxP4yXW9ydUEQbPi`（v2）。現行の `RETIRED_TIMELINE_CONTRACT_IDS` / `RETIRED_TIMELINE_CODE_HASHES` に全世代が列挙されている。起動時は削除しない（`retired_contracts_kept` trace のみ）。削除は `freenet_retired_contract_purge(contract_id)` で明示的に要求された id のみ、次回起動時に適用される。

### 10.15.2 State / wire 形式

State は 1 つの JSON オブジェクト（v2 の裸の配列は廃止。`parse_state` は `[]` を拒否する）。**delta も同じ封筒**で、空でない方の配列だけを載せる（例: `{"posts":[post]}` / `{"likes":[like_set]}`）。

```json
{
  "posts": [{
    "id": "<hex: 履歴 v3 式 blake3(author ‖ created_at_be ‖ u32be len(parent) ‖ parent ‖ message)。現行 v4 は INV-1 の不変論理ID>",
    "author": "<base58(key_set_id(\"entei identity v1\", keys))>",
    "handle": "@yosia",
    "message": "...",
    "created_at": 1730000000000,
    "parent": null,
    "pubkey": "<hex: VerifyingKeySet::to_bytes()>",
    "sig": "<hex: SignatureSet::to_bytes()>"
  }],
  "likes": [{
    "author": "<base58 identity id>",
    "liked_post_ids": ["<64 lowercase hex post id>", "..."],
    "updated_at": 1730000000000,
    "version": 1,
    "pubkey": "<hex>",
    "sig": "<hex>"
  }]
}
```

- **返信**は `EnteiPost.parent: Option<String>`。`None` / 空文字 = トップレベル。`parent` は canonical id と署名 payload の両方に含まれる（再親付け不可）。
- `initial_state.json` は `{"posts":[],"likes":[]}`。

### 10.15.3 署名対象（Rust 1 実装）

- `post_signing_payload(id, created_at, author, handle, parent, message)`（domain `entei timeline post v3`）
  - `u32be len(id)‖id ‖ u64be created_at ‖ u32be len(author)‖author ‖ u32be len(handle)‖handle ‖ u32be len(parent)‖parent ‖ u32be len(message)‖message`
- `like_set_signing_payload(author, updated_at, version, liked_post_ids)`（domain `entei timeline likes v3`）
  - `u32be len(author)‖author ‖ u64be updated_at ‖ u64be version ‖ u32be len(ids) ‖ 各 id を u32be len‖id`
- どちらも契約 crate の 1 関数だけが定義し、`src-tauri` の署名コマンドが同じ関数を呼ぶ。JS は canonical 化も署名も実装しない。
- `canonicalize_liked_post_ids` が liked ids を昇順・重複除去に正準化する（署名側がこれを通し、契約は既に正準であることを要求する）。
- `canonical_like_set_id(author, updated_at, version, liked_post_ids)` と `post_digest(post)` が summary 用の内容ダイジェスト。

### 10.15.4 検証ルール（fail-closed）

**Post / 返信**
1. `pubkey` が canonical `VerifyingKeySet`、`author == base58(key_set_id("entei identity v1", keys))`
2. `sig` が canonical `SignatureSet`、`verify_exact(ED25519, POST_DOMAIN, payload, sigs)` が成功
3. `id == canonical_post_id(author, created_at, parent, message)`
4. 上限: `message <= 360B` / `handle <= 64B` / `author <= 64B` / `pubkey <= 128 hex` / `sig <= 512 hex`、すべて非空
5. `parent` は `None`/空 OR **64 文字小文字 hex の canonical post id** かつ **自分の id でない**（自己参照禁止）。
   - **親が state に存在するかは検証しない（孤児返信を許容）**。grow-set の順序非依存（返信が親より先に届く／親が window から落ちる）を壊さないため。ツリー表示側の責務。
6. 1 delta あたり `posts <= MAX_POSTS (200)`。`validate_state` はさらに id 一意性を要求。

**LikeSet**
1. `pubkey` canonical、`author == base58(key_set_id("entei identity v1", keys))`（他人の LikeSet は書けない）
2. `sig` canonical、`verify_exact(ED25519, LIKE_SET_DOMAIN, payload, sigs)` が成功
3. 上限: `author <= 64B` / `pubkey <= 128 hex` / `sig <= 512 hex`、`liked_post_ids.len() <= MAX_LIKES_PER_SET (200)`
4. `liked_post_ids` の各要素は 64 文字小文字 hex、**厳密昇順（ソート済み・重複なし）**
5. `updated_at` / `version` は任意の u64（上限なし）。1 delta あたり `likes <= MAX_LIKE_SETS (200)`。`validate_state` は author 一意性を要求。

**超過時の扱い**
- delta / state の検証で上限超過は **fail-closed で拒否**（`ContractError::InvalidDelta` / `ValidateResult::Invalid`）。
- 複数 delta を畳んだ結果の件数超過は、現行 v4 Chunk 契約では **fail-closed で拒否**する（切り捨て・剪定はしない）。これは履歴 v3 の「古いものから剪定」記述を撤回したもの（`FREENET_PRODUCTION_ARCHITECTURE.md` INV-5）。

### 10.15.5 収束（LWW / winner 規則）

- **Post の同一 id 競合**: 全フィールドの全順序 `(created_at, author, message, parent, handle, sig, pubkey)` の大きい方が勝つ。`handle` だけ／`sig` だけが違う 2 レコードでも全レプリカで勝者が一致する。JS の `postWins`（`freenet-timeline.ts`）も同じキー列を比較する（`authorId` = wire `author`、`parentId`、`authorHandle`、`sig`、`pubkey`。文字列は UTF-8 バイト順）。
- **LikeSet の LWW**: `author` ごとに 1 件。**`version` が主キー**（同一 identity の単調増加カウンタ）、`updated_at` は表示用メタデータで副キー、さらに `liked_post_ids` / `sig` を全順序タイブレークに使う。`(version, updated_at, liked_post_ids, sig)` の大きい方が勝つ。
  - `version` 主キーなので、時計がずれても更新不能にならず、未来の `updated_at` を持つレコードが他人の LikeSet を追い出せない（そもそも author ごとに独立）。
  - **unlike** は `liked_post_ids` から外した新しい `version` を publish するだけで表現できる。
  - 古い `version` の replay は LWW で無視される（状態は変わらない）。
- **summary / delta**: `summarize_state` は posts の `(id, post_digest)` と likes の `(author, like_set_digest)` を返す。`get_state_delta` は id/author が未知 **または内容ダイジェストが異なる** レコードを返す。内容差（例: 同一 id で handle だけ違う）も検出でき、収束済みなら 0 バイト。

### 10.15.6 src-tauri 署名コマンド

- `freenet_timeline_sign_post(created_at, handle, message, parent?: string | null)` — parent 込みで canonical id / payload を作って署名（空/null はトップレベル）。
- `freenet_timeline_sign_like_set(liked_post_ids, updated_at, version)` — liked ids を正準化して LikeSet を署名。上限超過・不正 id は Err。**署名のみ**で、WS 送信は既存方針どおり JS（`FreenetTimelineClient.publishPost` / `publishLikeSet`）が行う。
- `lib.rs` の `generate_handler!` に両方登録済み。

### 10.15.7 移行経路

- 既存の `apps/web/src/features/timeline/freenet-migration.ts` をそのまま踏襲: ローカル投稿を現在の契約 id 向けに Rust で再署名し、永続 publish キューへ渡す。marker は `contractId` 単位なので、（当時の）`FREENET_TIMELINE_CONTRACT_ID` が v3 に変わった時点で全ローカル投稿が一度だけ再署名・再 publish される。現行は固定キーではなく code hash（`FREENET_TIMELINE_CURRENT_CHUNK_CODE_HASH` / `..._BOARD_CODE_HASH`）と日付ラベルから導出する。
- **旧契約の自動移行**（`migrateLegacyContractsToCurrent`）: オンライン時に retired 契約（`E6Zh…` v3 / `CLjr…` v2 等）の state を読み、旧 v3 の post/LikeSet は同一署名ドメイン・形式のまま現行シャードへ verbatim 再 publish（既存 id/author はスキップ、他者の投稿も保持）。旧 v2（裸配列）は自端末の投稿のみ v3 再署名して移行し、他者投稿は再署名不可のため lost として trace する。成功分だけ `entei.freenet.migration.legacy.v1` marker に記録し、失敗・未読は未記録で次回起動に再試行する。注: Rust の起動時は旧契約を削除せず保持するため、web からは全 retired 契約（`E6Zh…` を含む）が読み取り可能（削除は上記の明示 purge のみ）。
- 返信のローカル UI データ（`TimelineComment`）は v3 投稿への旧データ再署名対象外（既存 migration はローカル posts のみ）。新規返信は `publishTimelineReply` が `parent` = 親の canonical id で署名・publish し、ローカルにも保存する。リモート投稿（canonical id）への返信はローカル `timeline_posts` に行が無いため SQLite の `parent_id` FK を避け、localStorage の comments に保存して `loadTimelineState` が SQLite 分と id マージする。返信のスレッド表示はローカル返信 + 契約の `parent` 付き投稿 + dev seeds を統合し（自分返信の echo は `wireId`/自己author+時刻+本文で重複排除）、フィードのコメント件数も同じ導出を共有する。
- **LikeSet の version 導出**: 署名前に契約の現行 LikeSet を GET（`fetchLikeSets`）し、契約側とローカルキャッシュの新しい方を採用して `version = max(contract, local) + 1`、`updated_at = max(now, previous.updated_at)` で署名する。GET 失敗時は publish を諦めてローカル fallback に戻す。
- **LikeSet の押下状態**: UI の望む状態（`liked: boolean`）を `setLikedPostId` で add/clear する（盲目 toggle しない）。移行未完了の旧 `likedIds` のうち canonical な id は base に畳み込んでから適用し、publish 成功後にローカル fallback から剪定する。`MAX_LIKES_PER_SET` (200) 超過は `too-many-likes` で署名・publish せず拒否する。
- **返信の durable queue**: クライアント不在（`client === null`）で署名した返信は `enqueuePendingFreenetPost` で永続 publish キュー（`entei.freenet.pending-publishes.v2`）に積む。`wireId` は publish 成功時のみローカル返信に刻み、queued 分はネットワーク echo で付与・重複排除される。
- **新規永続キー**: `entei.timeline.canonical-ids.v1` に local post id → canonical post id のマップを保存する（返信・いいねが canonical id を要求するため。publish 署名時とネットワーク echo 検出時に学習）。旧ローカルいいね（`timeline:likedIds` kv / localStorage `likedIds`）は起動後オンライン + identity unlock 時に LikeSet へ移行し、canonical な移行済み id を剪定する。
- **永続 publish キューは `entei.freenet.pending-publishes.v2` に更新**（旧 `.v1` は旧ドメイン署名投稿を含み、v3 契約で永久拒否されて `flushPending` の先頭詰まりを起こすため読み捨てる）。
- **`verifySaved` は id だけでなく全 wire フィールドの一致を確認**（同 id 異内容の敗者を `saved: true` と誤判定しない）。
- **`postWins` は生の wire handle（`wireHandle`）で比較**（`@` 付与・trim 後の表示用 `authorHandle` は契約と順序がズレるため）。

### 10.15.8 テスト

- `crates/entei-freenet-contract/tests/timeline.rs`: **57 pass**（既存の収束・上限・署名テストを v3 に更新し、返信 parent の改ざん/不正形式/自己参照/孤児許容、LikeSet の署名不正・改ざん・他人 author 詐称・version 主キー LWW・replay 無効・unlike・ids 正準形・件数上限/剪定、同一 id で handle だけ違う winner の決定性、内容ダイジェストによる delta 検出、v2 裸配列拒否を追加）。
- `apps/web/tests/freenet-timeline.test.ts` / `freenet-identity.test.ts` / `freenet-migration.test.ts`: **111 pass**（v3 封筒パース、返信 parent、LikeSet パース/publish/LWW、JS `postWins` の契約一致、契約 id ピン、署名コマンド引数）。
- `src-tauri`: `cargo check` pass、`cargo test --manifest-path src-tauri/Cargo.toml --lib freenet` **85 pass**（実 executor E2E 含む）。
- Web: `bun test --isolate tests/freenet-*.test.ts tests/timeline-*.test.ts*` **370 pass**、`bun run check` **0 errors**。
- WASM の決定性: 同一ソース・同一 `--release` 設定で再ビルドし SHA-256 が一致することを確認（`1f8f24695803d8b55708b7d44224ccb4dda12bd91b0b0e7058507e645e462289`）。

### 10.16 実装記録（人の箱＝1人1コントラクト・person bundle contract）

**方針**: 「1人（1アカウント）= 1つのコントラクト（人の箱）」。その人のデータを全部1つの state に内包し、単一 `bundle_version` で丸ごと置換する。既存のタイムライン v3・プロフィール・ハンドル・identity バックアップの各コントラクトは**触らず残す**。契約 crate は完了し、`src-tauri` は起動時 PUT（host）と署名コマンド `freenet_person_sign_bundle` / `freenet_person_instance_id`、および起動後の identity 作成/解錠向けの host コマンド `freenet_identity_host_contracts` を配線済み、`apps/web` も §10.16.8 の通り配線済み。

#### 10.16.1 契約 crate / キー

- 新 crate: `crates/entei-freenet-person-contract`（`crate-type=["rlib"]`、WASM は `cargo rustc --target wasm32-unknown-unknown --release --crate-type cdylib` で別途ビルド）
- 同梱 WASM: `crates/entei-freenet-person-contract/wasm/entei_person_contract.wasm`（`--release`、`\0asm` マジック）
- `parameters` = 持ち主の 32 バイト identity id（`key_set_id(b"entei identity v1", keys)`）。**単一の固定公開キーは無く、1 identity = 1 instance**（プロフィール契約と同じ導出）。
- instance id = `base58(BLAKE3(code_hash ‖ parameters))`
  - code hash (hex): `b04c0a27d11ed7842e6415236d26756dfccd30cde11a02e7b555cb39b72b6c40`
  - code hash (base58, params 無し): `2wCWzub9HZvSsnpUcB1GKo8DaNduG4L89Kjbw2UnWAcC`
  - 固定 instance id（parameters = `0x00..0x1f`）: `4PbSceXCUThwECdcyxaHPdNJfoxSLHD5F8XNyJwp9J1E`
  - 固定 instance id（parameters = `0x33` × 32）: `vgoonTeUkppk23rJBcHXTJTu86grq21VU1aV6dRcPh4`
  - `tests/person.rs` の `the_committed_wasm_code_hash_and_instance_id_are_pinned` にピン留め。**WASM 再ビルドで全員の instance id が変わる**。
- `src-tauri` 配線: `freenet_node.rs` の `person_contract_id`（埋め込み WASM の code hash で導出）、起動時ホスト `host_person_contract`（profile と同じく identity file があれば `null` 初期 state で PUT）、`freenet_identity.rs` の `freenet_person_sign_bundle`（`bundle_fields_are_valid` で上限検証 → `bundle_signing_payload` で署名 → `bundle_is_valid` で自己検証）と `freenet_person_instance_id`。起動時ホストは起動前に identity file が存在する場合しか拾えないため、起動後に identity を作成/解錠したセッション向けに **`freenet_identity_host_contracts`**（起動中ノードの loopback WS API 経由で profile と person の両 instance を冪等に PUT、parameters は identity id）を追加。web の onboarding は create/unlock 後にこれを呼ぶ。

#### 10.16.2 State / wire 形式

State は 1 つの JSON オブジェクト（未 publish は `null` / 空 bytes）。セクション別 version や差分機構は持たない。

```json
{
  "bundle_version": 3,
  "updated_at": 1730000000000,
  "handle": "@yosia",
  "discord_id": "80351110224678912",
  "identity_backup": "<base64 | null>",
  "profile": {
    "display_name": "Yosia",
    "bio": "...",
    "avatar": "<base64 | null>",
    "avatar_mime": "image/webp"
  },
  "likes": { "liked_post_ids": ["<64 lowercase hex>"] },
  "posts": [{
    "id": "<64 lowercase hex>",
    "author": "<base58 identity id>",
    "handle": "@yosia",
    "message": "...",
    "created_at": 1730000000000,
    "parent": null,
    "pubkey": "<hex: VerifyingKeySet::to_bytes()>",
    "sig": "<hex: SignatureSet::to_bytes()>"
  }],
  "pubkey": "<hex: VerifyingKeySet::to_bytes()>",
  "sig": "<hex: SignatureSet::to_bytes()>"
}
```

- `posts[]` は既存タイムライン v3 `EnteiPost` とフィールド互換（`id/author/handle/message/created_at/parent/pubkey/sig`）。返信は `parent`（`None`/空 = トップレベル）。
- `profile` は表示名・bio・アバター（base64）と MIME。`avatar` と `avatar_mime` は整合必須（`avatar` が `null` なら `avatar_mime` は空、`Some` なら `image/webp` | `image/png` | `image/jpeg` の allowlist のみ）。`likes.liked_post_ids` は 64 小文字 hex の配列で、v3 `LikeSet` と同じ**厳密昇順（ソート済み・重複なし）**の正準形。
- `identity_backup` は暗号化済み identity blob の base64（既存 identity-backup 契約と同じ blob）。`discord_id` は任意（空可）。
- `handle` は現在の `@username` 文字列（プロフィール内に重複して持たない）。セクション別 version は持たず、単一 `bundle_version` のみ。

#### 10.16.3 署名対象（Rust 1 実装）

- `bundle_signing_payload(state)`（domain `b"entei person bundle v1"`、Ed25519、`verify_exact`）
  - 箱全体を長さ前置で連結: `handle` / `discord_id` / `identity_backup`（null は長さ0） / `display_name` / `bio` / `avatar`（null は長さ0） / `avatar_mime` / `n_likes` と各 id / `n_posts` と各 post（id, author, handle, message, created_at, parent, pubkey, sig） / `bundle_version` / `updated_at`。
- `pubkey` は payload に含めない: 契約が `pubkey` から identity id を再計算し `parameters` と比較するため、鍵の差し替えは別 instance のものになる。
- 署名は**箱全体に1つ**（セクション別署名なし）。各 post はインデックスミラー用に自身の v3 `pubkey`/`sig` を保持するが、契約は post 単位の署名検証はしない（箱署名が全投稿内容を認証している）。
- 契約 crate のこの1関数が唯一の正準化で、`src-tauri` の署名コマンドも同じ関数を呼ぶ想定。JS は payload を組み立てない。

#### 10.16.4 検証ルール（fail-closed）

検証は「owner 一致・署名・version 単調・上限」だけ:

1. `parameters` は 32 バイト。`pubkey` は canonical `VerifyingKeySet`、`identity_id(pubkey) == parameters`。
2. `sig` は canonical `SignatureSet`、`verify_exact(REQUIRED_ALGS, BUNDLE_DOMAIN, payload, sigs)` が成功。
3. `bundle_version >= 1`。更新は単一 version の単調増加（§10.16.5）。
4. 上限/形状: `handle<=64B` / `display_name<=64B` / `bio<=360B` / `avatar<=64KiB`（base64 text は `MAX_AVATAR_B64_BYTES`）/ `avatar_mime<=64B`（`avatar` が `None` なら空、`Some` なら `image/webp` | `image/png` | `image/jpeg` のみ）/ `discord_id<=32B`（空可）/ `identity_backup` base64 text <= 8KiB / `likes<=200`（各 64 小文字 hex、**厳密昇順＝ソート済み・重複なし**）/ `posts<=200`（`id` は 64 小文字 hex かつ**一意**、`author` は owner の identity id と一致、`message<=360B`、`parent` は空 or 64 小文字 hex で自己参照不可、`pubkey` は canonical `VerifyingKeySet` かつ author を導出、`sig` は canonical `SignatureSet`、`pubkey<=128` hex、`sig<=512` hex）/ `pubkey<=128` hex / `sig<=512` hex。`avatar`/`identity_backup` は base64 が decode 可能かつ非空。
5. 保存時（圧縮後）の生バイトが `MAX_STATE_BYTES`（50 MiB）、展開後 JSON が `MAX_DECOMPRESSED_BYTES`（128 MiB、bomb guard。wasmtime の 256 MiB メモリ上限内に収める。directory のみ stored 16 KiB / decompressed 256 KiB）を超えたら拒否（`validate_state` は Invalid、`update_state` は InvalidDelta）。JSON 長は `bundle_fields_are_valid` でも見るので、signer の事前検査と契約の判定は同じ（エスケープ膨張で食い違わない）。`update_state` は raw payload スライスを借用したまま長さ判定してから parse する。保存形式は `b"EB1"` + brotli(JSON)（品質5/lgwin22）で、旧非圧縮 JSON も読める。
- 上限超過・不正形式はすべて fail-closed（切り詰めない）。`bundle_fields_are_valid` は署名前に上限/owner/JSON 長を検証するための別関数（signer が署名を消費する前に拒否できる）。post 単位の署名検証はしない（箱署名が全投稿内容を認証する）が、post の `pubkey`/`sig` は v3 と同じ canonical hex 検証を行う。

###### 10.16.4.1 2026-12 cap 統一ローテーションの retired キー

decompressed cap を 128 MiB に統一（directory は 256 KiB）した WASM 再ビルドで、
非タイムライン 6 契約の code hash / instance id が回転した。旧キーは
`src-tauri/src/freenet_node.rs` の `RETIRED_NON_TIMELINE_CONTRACT_IDS` と各 crate の
`wasm/README.md` に明示列挙している（当時はテストデータのみだったため自動移行は行わない）:

- board: `T2AYVvJVj136wHGhcpyaDVJtewnKEHEUZgsNpyHVLkT` / `5c4Dnk8zhY39jUTB2D4vWc5HwrEFS2hMMxNPs7eLiESs`
- directory: `4TNBWeZ6uujxjfUbXGPM7KpMkBneZvQHG9hNv3hWDx1G` / `AhXM1YEahWhsD5QciwW1zKFGs3BiCpap1H45wNZ9v5Bu`
- profile: `Cz5t5Pt4BnAaCtBRSoEMc35NJ2xYxtmZi6aZ6Xb2kTTC` / `GU5MujsfWHc7DWJMTsfKAta5qKYQ2JRqzAQSkjKJKgwK` / `BP9LjQ1HFc8Xms9HjabPP4SUGpphJVoaySgSNkhAi4jw`
- person: `45vLbwtC3MrVg1576iS26JQquxQNgWkRtCeTn2wUqTpm` / `8hJS6cPgCnSWgHmsj9m3i2To8UgypkRtm1Aknb5yhuuZ` / `AUYZpp7SSoE1UBg3mU54BTs4u7ffHh8mmXc2hFDBcZov`
- handle: `DYzwu5xFW7oRAfFJJmzRB3ZWhYcZyn6CpELnsmtuN9jJ`
- identity-backup: `CzD9pUQS2kKxsSuC3B87AwSwXKMmKfuBQf968ETyvTnP`

## 10.16.5 収束（LWW / 全体置換）

- **単一 `bundle_version` の全体置換**。部分更新は「現在 state を読む → メモリでマージ → 新 `bundle_version` で箱ごと再署名 → publish」。
- 受理規則 `bundle_update_is_acceptable(current, candidate)`:
  - 未 publish → 任意の有効 state（先着）。
  - 同一 state の再送 → no-op（保存バイトをそのまま返す）。
  - それ以外は `candidate.bundle_version > current.bundle_version` の時だけ受理。同 version 別内容・古い version の replay は拒否。
- owner は `pubkey` から再計算され `parameters` に束縛されるので、他人は有効な更新を作れない（他人の上書き不可）。
- **再インストール/復元時の復旧手順**: 端末を入れ替えた・ローカル state を失った場合は、まず person instance を GET して現在の箱（＝既知の最大 `bundle_version`）を取得する。取得できたら `bundle_version = max(取得値, ローカル既知値) + 1` で箱全体を再署名して publish する。取得できない（未 publish）なら `bundle_version = 1` から始める。既知の最大値より小さい/同値の署名を作ると LWW で拒否されるため、復元側は必ず GET → +1 で再署名する。
- summary は `bundle_version` の 8 バイト big-endian のみ。`get_state_delta` は要求者の summary より新しければ箱全体を返し、そうでなければ空 delta。

#### 10.16.6 索引（タイムライン v3）との関係・移行方針

公開タイムライン v3 は**発見用ミラー**として現行のまま残す。人の箱が正（source of truth）で、索引は投稿・いいねの公開集計用ミラー。箱の `posts[]` は v3 `EnteiPost` とフィールド互換、`likes.liked_post_ids` は v3 `LikeSet` の `liked_post_ids` と同じ id 空間なので、箱から索引へは同じ id/同じ署名のまま写せる。両者が矛盾した場合も投稿 id と署名は同一（同一 identity の署名）なので、索引側の既存 LWW（`post_wins` / `like_set_wins`）がそのまま決着させる。移行は、既存のローカルデータ・プロフィール・バックアップ・いいねを新しい person instance へ1つの `bundle_version=1` として初回 publish し、以降は箱→索引へミラーする経路を `src-tauri` / Web 側で配線する（Web 側の箱の GET/publish 配線は §10.16.8 で実施済み、既存ローカルデータの明示的な一括移行 publish は未実施）。旧プロフィール/ハンドル/identity-backup 契約は残置し、person 契約が正になった後も参照用に読み取り可能。

#### 10.16.7 テスト

- `src-tauri` (`cargo test -p entei --lib freenet`): person 署名が契約の `bundle_is_valid` を通る/他 identity では落ちる/各セクション改ざんで落ちる、上限超過・空 backup・不整合 mime・非昇順 likes の署名拒否、locked 時の `freenet_person_sign_bundle` 拒否、`freenet_person_instance_id` 導出、埋め込み WASM とノード自身の `ContractInstanceId::from_params_and_code` の一致＋固定値ピン、実 local executor での E2E（PUT→v1 publish→別 identity の上書き拒否→v2→v1 replay 拒否）、`freenet_identity_host_contracts` の計画関数（profile+person 両 instance・parameters=identity id・`null` 初期 state）。
- `crates/entei-freenet-person-contract/tests/person.rs`: **36 pass**（owner 一致・他鍵/他 instance 拒否、全署名フィールド改ざん検知、パラメータ長、null avatar/backup、avatar/backup 上限の境界、各フィールド上限、likes/posts 件数・形状・parent 自己参照、likes の厳密昇順・重複拒否、avatar と avatar_mime の整合/allowlist、post の pubkey/sig canonical hex 検証と author==owner/鍵導出、post id 一意性、生 wire サイズ上限と signer の JSON 長一致の fail-closed、初回 publish・厳密増加の全体置換・同 version 別内容拒否・同一再送 no-op・旧 version replay 拒否・他人/改ざん/上限超過 delta 拒否、state ペイロード受理、空更新 no-op、未 publish 検証、summary/delta、instance id 導出、base58/base64 往復、WASM code hash/instance id ピン）。

#### 10.16.8 Web 配線の現状

`apps/web/src/features/timeline/person-bundle.ts`（純粋ルール＋契約クライアント）と `person-bundle-runtime.ts`（IPC/localStorage/WS グルー）で Web 側の人の箱（likes/posts/identity_backup/discord_id のミラー）を配線済み。契約クライアントは既存 `FreenetProfileClient` の直列化・fail-soft WS トランスポートに汎用 `getState`/`publishState` を足して再利用し、instance id は `freenet_person_instance_id`、署名は `freenet_person_sign_bundle`（JS は payload を組まない、`bundle_version = max(契約側, ローカル既知) + 1`、GET 失敗や契約 state 不正時は publish を諦めて次回再試行）。取得は解錠時（`OnboardingApp`）と Home mount/identity 到着時（`TimelineFeed`）に自動実行し、検証済み bundle を反映する: **箱はプロフィールの正ではない**（プロフィール契約が唯一の正で、箱の `handle`/`profile` は後方互換のミラー書き込みのみ。反映時は likes/posts だけを採用し、profile 契約への自動 publish は行わない — 書き込みはローカル編集時のみ）。likes は箱の `bundle_version`/`updated_at`/`pubkey`/`sig` を流用した LikeSet として `adoptLikeSets`、posts は `freenetPostToTimelinePost` 経由で `adoptRemotePosts` にマージ。公開はプロフィール保存成功（`publishLocalProfileToFreenet`）、いいね publish/legacy 移行成功、投稿/返信 publish 成功の各フックから呼び、ローカル現在値（profile、likedIds/own LikeSet、自分の署名済み投稿（localStorage `entei.freenet.own-signed-posts.v1` に記録した wire post）、handle、discord_id、identity_backup）を1つの箱にまとめて署名・publish する（既存の profile/timeline v3 契約への publish は索引ミラーとして残置）。すべての失敗は trace（area `profile`、event `person_bundle_*`）のみの fail-soft で、既存動作を壊さない。`apps/web/tests/person-bundle.test.ts` が encode/decode・版規則・GET→反映・署名引数一致・GET 失敗時の publish 中止・fail-soft・クライアントをカバーする。**未確認**: 実ノード WS 経由の実契約 E2E（モック/スクリプト接続のみ）と、複数端末間での箱→索引ミラーの実挙動。
