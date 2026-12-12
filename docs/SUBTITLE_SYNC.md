# Subtitle Sync — JimakuSync 統合（字幕タイミング自動同期）

> Entei の字幕タイミングズレ問題を解決する機能。字幕同期エンジン **JimakuSync**（Rust・`plugins/tauri-plugin-subtitles` 内蔵・kaegi 論文ベースの alass クリーンルーム再実装）を Entei に統合し、字幕のタイミングを**音声**または**動画内字幕（参照）**に自動で合わせる。
>
> 状態: **実装完了**。エンジンは **Rust（IPC・インプロセス）** で動作し、ブラウザ内の WASM / Web Worker は**廃止（2026-11 DEBLOAT）**しました。旧 WASM 構成の歴史は §3・§4・§9 に「旧: WASM」として残しています。

## 0. 現行実装（JimakuSync・Rust）

同期はすべて `plugins/tauri-plugin-subtitles`（**Rust・インプロセス・IPC**）が担います。ブラウザ側に WASM / Worker / 同期ロジックはありません。

| コマンド (`plugin:subtitles|*`) | 引数 | 戻り値 |
| --- | --- | --- |
| `jimaku_sync_to_reference` | `drift_cues`, `ref_cues`（各 `{id, start, end, text}`・秒 f64） | `Vec<SubtitleCue>`（再タイミング済み cue 列） |
| `jimaku_sync_to_audio` | `drift_cues`, `pcm_f32le`（**little-endian f32 モノラル**の生バイト列）, `sample_rate`（Hz・>0）, `vad`（`None`/`""`/`"earshot"`=既定 EarshotVad、`"energy"`=EnergyVad） | `Vec<SubtitleCue>` |

- **戻り値は cue 列（テキストではない）**: 各 cue の `text` は入力の生テキスト（ASS なら `{...}` 上書きタグ込み）が**完全保持**されます。再パース/再シリアライズを挟まないためスタイルタグが崩れません。フロントは `applySyncedCues(cues)` で cue を直接差し替えます。
- **進捗イベント** `jimaku-sync:progress`、ペイロード `{ stage: "vad" | "align", fraction: 0..1 }`（1% 間引き）。`jimaku_sync_to_reference` は `align` のみ、`jimaku_sync_to_audio` は `vad` → `align` の順で発行。
- **フロント契約**: `apps/web/src/features/player/jimaku-sync-client.ts`（IPC クライアント）→ `subtitle-sync.ts`（薄いラッパー・`syncSubtitleToReference` / `syncSubtitleToAudio` は cue ベース）→ `PlayerApp.tsx#applySyncedCues`。
- **進捗 UI**: 既存の `isSyncingSubtitle`（`Processing...`）表示のみ。進捗バーは新設しない。
- **Tauri 外**: `jimaku-sync-client.ts` は明示的に `"subtitle sync requires the Entei app"` を投げる（Worker フォールバックは廃止）。

## 1. 目的

ユーザーがインポート・選択した字幕（SRT/VTT/ASS等）が動画のタイミングとズレている問題を、**手動調整なし**で解決する。2つの同期モードを提供する:

- **sub-to-audio**: 字幕を動画の**音声**（人の声の活動）に合わせる。
- **sub-to-sub**: 字幕を**動画内の字幕**（参照トラック・例: 英語字幕）に合わせる。ユーザーが選択・インポートした字幕を、動画に内蔵された字幕のタイミングに自動で揃える。

## 2. 確定スペック（ユーザー確定・2026-08-13）

> **旧: WASM** — 本書は 2026-08-13 時点の確定記録です。WASM エンジン前提の項目（③・④・⑩）は **retired** で、現行は §0 の Rust（JimakuSync）です。

1. **同期モードは両方実装する**（sub-to-audio + sub-to-sub）。
2. **sub-to-sub の参照ソース**は**動画に入った字幕**（= 動画に内蔵/紐づく字幕トラック）。例: 動画内の英語字幕を参照として、ユーザーが選択・インポートした字幕を自動でタイミング合わせする。
3. **エンジン**: subomatic（Apache-2.0・クリーンルーム実装・kaegi論文ベース・alass の GPL ソース不使用）のアルゴリズムを採用。アップロードなし・ローカル完結（**retired**: 旧「WASM でブラウザ内実行」は廃止、現行は §0 の Rust JimakuSync・インプロセス）。
4. **クレジット追加機能は除去する**: subomatic の WASM バインディングは出力字幕の末尾に「Synced with subomatic.github.io」クレジットを追加するが（`lib.rs:19`・web アプリ用）、**統合側ではこの Function を使わない**（**retired**: WASM バインディング自体が削除済み。Rust 移植版はクレジットを付けない）。
5. **音声デコード**: sub-to-audio は WebAudio API（`AudioContext` + `decodeAudioData`）でモノラル f32 PCM にし、**エンジンへ渡す**（旧: WASM → 現行: Rust IPC）。物理パスを持つローカルファイルは libmpv が PCM を出すため WebAudio は使わない（§12.5）。WebAudio 経路は物理パス無しのフォールバックとして現役。
6. **ライセンス**: Apache-2.0・`NOTICE` 保存義務あり（§4(d)）。Entei への統合は問題なし。サードパーティ（libav 等）は CLI のみで、ブラウザ側のデコードには不使用。
7. **Sync モード（設定モーダルの 3 トグル・排他選択）**: **字幕 / 音声 / 自動** の 3 モード。**デフォルトは自動モード**（2026-09-06 変更: 従来字幕モード）。
8. **字幕モードの挙動**: 動画内字幕（参照）がない場合、Toast 通知「この動画のベース字幕はないため同期されない」を表示し、**以降何もしない**（= 自動で音声モードにフォールバックしない。ユーザーは手動で音声モードへ切り替えられる）。
9. **自動モードの挙動**: **sub-to-sub を優先**し、動画内字幕がない場合に**自動で sub-to-audio** へフォールバックする。
10. **実装順**: ①エンジン（**retired**: 旧 WASM カスタムビルド + Worker → 現行 Rust JimakuSync）→ ②データフロー（同期処理の流れ）→ ③設定トグル UI → ④同期ボタン等のフロント UI（**フロント UI は最後**）。
11. **ソース種別ごとの対応（2026-08-13 確定）**:
    - **YouTube 動画**: 検知して**同期ボタンを出さない**（= YouTube の自動字幕タイミングはほぼ正確なため同期不要）。
    - **ローカルファイル**: `decodeAudioData` で高速フルデコード（EizouDendenshi 不要）。
    - **companion 動画（Magnet）の sub-to-sub**: **高速処理可**（字幕ファイル数十 KB の DL だけで完了・動画本体の DL 完了は待たない）。参照字幕は companion の `fetchMagnetSubtitle` で内蔵字幕ファイルを取得（実装済み）。
    - **ローカル動画の sub-to-sub**: MKV 内蔵トラックはブラウザの `video.textTracks` に公開されないため（実測確認）、**参照用の字幕ファイルをユーザーが選択**する。
    - **companion 動画（Magnet）の sub-to-audio**: **無効化（2026-08-17 確定）**。音声ベースは DL 完了 + 全編 PCM 変換 + VAD が必要で、ストリーミング中の即時同期に不向き。詳細は §10.4。
12. **Magnet での音声ベース無効化（2026-08-17 確定・§10.4 に詳細）**: Magnet 再生中は音声ベースの字幕同期（sub-to-audio）を使えない:
    - 音声モード選択時: Toast「Magnet では音声ベースの同期は利用できません。字幕モードを使用してください」（ローカルは従来どおり）。
    - 自動モード（Magnet 再生中）: 字幕 LazySync（§10）を優先・音声フォールバックなし。
    - 旧仕様の「DL 待ち AlertDialog（2026-08-13）」は**廃止**。

## 3. subomatic 調査結果（2026-08-13・ローカル `A:\subomatic` + GitHub 確認）

> **旧: WASM** — 当初は subomatic を **WASM でブラウザ内実行**する構成でした。現在この WASM / Worker は**廃止・削除済み**で、コアエンジンは Rust（§0）として取り込まれています。以下は歴史的記録です。

### 3.1 プロジェクト構成

| クレート | 役割 |
|---|---|
| `subomatic-core` | 純 Rust・`#![forbid(unsafe_code)]`・ネイティブ/WASM 両対応。字幕モデル・フォーマットアダプタ・VAD・同期エンジン |
| `subomatic-cli` | CLI（libav FFI リンクで音声デコード） |
| `subomatic-wasm` | wasm-bindgen バインディング（ブラウザ向け） |
| `web/` | ブラウザアプリ（static HTML/JS + WASM） |

### 3.2 同期エンジン（コア）

- **1つの統一動的計画法（DP）**。`split_penalty` で 1 つのグローバルシフト（= ffsubsync 相当）とピースワイズシフト（= alass 相当・広告/カット吸収）を切り替え。
- fps ドリフトスキャン（23.976/24/25/29.97）でフレームレート差も吸収。
- 入力は**区間集合**（参照の活動スパン + 字幕の各行スパン）。エンジンは PCM を直接見ない（VAD は外側）。

### 3.3 VAD（音声活動検出・sub-to-audio 用）

| VAD | 特徴 |
|---|---|
| `EnergyVad`（`vad: "energy"`） | 依存なし RMS エネルギー検出・高速・簡易。音楽/効果音が多い音声では誤検出しやすい |
| `EarshotVad`（`vad: ""` または `"earshot"`） | 純 Rust のニューラル音声検出（FFT + mel 特徴）。**既定**・より高精度 |

### 3.4 WASM API（`lib.rs` 確認済み）

```js
// sub-to-sub: 字幕を参照字幕に合わせる
sync_to_reference(input, format, referenceText, referenceFormat, fps, outFormat, onProgress)

// sub-to-audio: 字幕を音声 PCM に合わせる
sync_to_audio(input, format, samples: Float32Array, sampleRate, fps, outFormat, vad, onProgress)
// vad: "energy"（高速） / "" or "earshot"（高精度・既定）
// onProgress(stage, fraction): "speech" → "align" の 2 フェーズ・0.0〜1.0
```

- `format` / `outFormat`: `"srt"` / `"vtt"` / `"sub"` / `"ass"` / `"ssa"`（大文字小文字不問・`""` で入力形式を維持）
- `fps`: MicroDVD 用（`is_valid_fps` チェック）
- **クレジット**: 出力末尾に `Synced with subomatic.github.io` を 1 秒ギャップ + 3 秒間で追加（`lib.rs:19-22,132,157`）→ **Entei では除去**

### 3.5 Web 側の音声デコード（`web/app.js` 確認済み）

```js
const Ctx = window.AudioContext || window.webkitAudioContext;
const audio = await ctx.decodeAudioData(bytes);   // ブラウザがデコード
const channel = audio.getChannelData(c);           // f32 PCM
// → モノラル化して Worker へ転送 → WASM 実行
```

### 3.6 Worker 構成（`web/worker.js` 確認済み）

- WASM はメインスレッドで動かさず **Worker で実行**（同期・数秒の可能性があるためページ応答性維持）。
- `AudioContext` は Worker で使えないため、**デコードはメインスレッド**・PCM のみ Worker へ転送。
- `init()` を即時実行して WASM を事前ロード。

## 4. Entei 統合アーキテクチャ

> **【廃止】旧: WASM 構成** — 以下は 2026-08〜2026-11 に使われていた**旧**構成です。現在は §0 の JimakuSync（Rust・IPC）がエンジンで、`public/wasm/`・Worker・`subtitle-sync-types.ts` は**削除済み**です。歴史的記録としてのみ残します。

```text
[Entei /player/]
  SubtitlePanel
    └─ 「同期」ボタン（字幕選択時・動画再生中）
         ├─ モード: 字幕 / 音声 / 自動（§2 の 7-9 参照）
         ├─ ソース種別で分岐（§2 の 11-12）:
         │    ├─ YouTube → 同期ボタン非表示
         │    ├─ ローカル → WebAudio デコード → モノラル f32 PCM
         │    ├─ Magnet sub-to-sub → companion 字幕 DL（数十 KB・DL 完了不要）→ 直接 sync_to_reference
         │    └─ Magnet sub-to-audio → 無効化（§10.4・Toast 案内のみ）
         └─ sync-worker（Web Worker）
              └─ subomatic WASM（custom build・クレジット除去）
                   ├─ sync_to_audio / sync_to_reference
                   └─ onProgress("speech"/"align") → プログレス表示
    └─ 結果: 同期済み字幕を表示・必要なら保存（i18n 済み）
```

### 4.1 資産配置

- `apps/web/public/wasm/` — カスタムビルドした `subomatic_wasm.js` / `.wasm` / `.worker.js` 等
- Worker コードは React 側（`src/`）に配置

### 4.2 カスタムビルド（クレジット除去）

subomatic の `crates/subomatic-wasm/src/lib.rs` をフォーク・変更:

- `CREDIT_TEXT` / `CREDIT_GAP_MS` / `CREDIT_DURATION_MS` 定数と `append_credit()` 呼び出し（`sync_to_reference_impl` / `sync_to_audio_impl`）を削除
- ビルド: `wasm-pack build crates/subomatic-wasm --target web --out-dir <Entei>/apps/web/public/wasm`
- ライセンス遵守: Apache-2.0 の `NOTICE` を Entei 内に保持（`THIRD_PARTY_NOTICES` 等）

## 5. UI 仕様

### 5.1 Sync モード設定（設定モーダル・優先実装は UI の中でも後）

- 設定モーダル（SettingsTabs）に **Sync モード**の 3 トグル（排他）を追加:
  - **字幕** — sub-to-sub
  - **音声** — sub-to-audio
  - **自動**（デフォルト）— sub-to-sub 優先 → 動画内字幕なければ自動で sub-to-audio
- 既定は**自動モード**（2026-09-06 変更: 従来字幕モード）（localStorage に永続化、既存の設定パターンに倣う）。
- 字幕モードで動画内字幕がない場合: Toast 通知「**この動画のベース字幕はないため同期されない**」（i18n 3 言語）→ 以降何もしない。
- 自動モード: 動画内字幕があるなら sub-to-sub、なければ sub-to-audio を自動選択。

- **場所**: SubtitlePanel（字幕パネル）に「同期」ボタン/アクションを追加（= ④フロント UI・最後に実装）。
- **sub-to-sub の参照選択**: **Magnet** は companion 経由で取得した内蔵字幕ファイルの一覧から参照を選ぶ。**ローカル**は参照用の字幕ファイルをユーザーが選択（MKV 内蔵トラックはブラウザから読めないため）。ユーザーがロードした字幕が参照に合わせて同期される。
- **プログレス**: `onProgress` を表示（TypewriterLoading 等の既存パターン）。フェーズはモードで異なる: **sub-to-audio** は `"speech"` → `"align"` の2フェーズ、**sub-to-sub** は `"align"` の1フェーズのみ。
- **結果**: 同期済み字幕でプレイヤー字幕を差し替え。保存は「適用」ボタン（メモリ内 or エクスポート）。
- **エラー時**: 既存のエラートースト/フォールバック表示。
- **Magnet + 音声モード**: **無効化（§10.4）**。音声モード選択時は Toast 案内のみ（旧「DL 待ち AlertDialog」は廃止）。ローカルは従来どおり sub-to-audio。
- スタイルは既存デザイントークン（OKLCH・DESIGN.md）準拠・DevTools 実測（静的 CSS テストは作らない — プロジェクトルール）。

## 6. 実装手順

> **旧: WASM** — 手順①②は廃止され、Rust（JimakuSync・§0）に置き換わっています。以下は 2026-08-13 時点の計画記録です。

**実装順（ユーザー確定・2026-08-13）: ①エンジン → ②データフロー → ③設定トグル UI → ④フロント UI（最後）**

1. **カスタム WASM ビルド**: `A:\subomatic` をフォーク（Entei 配下にコピー or git submodule 判断）→ クレジット除去 → `wasm-pack build` → `apps/web/public/wasm/` へ配置。`NOTICE` を Entei に保持。
2. **Worker**: `sync-worker.ts`（subomatic の `worker.js` パターン踏襲・`onmessage` で `sync_to_audio` / `sync_to_reference` 実行・progress relay）。
3. **音声デコード**: ローカル音声ソースから `AudioContext.decodeAudioData` → モノラル f32 PCM（`app.js:119-130` パターン）。Magnet での sub-to-audio は無効化（§10.4）のため、companion 側 PCM 変換は不要。
4. **sub-to-sub 参照取得**: Magnet → companion 経由で内蔵字幕取得（`fetchMagnetSubtitle`）。ローカル → 参照用字幕ファイルのユーザー選択 UI。
5. **モード解決ロジック**: 設定モード（字幕/音声/自動）× ソース種別（YouTube/ローカル/Magnet）から実行モードを決定（YouTube → 同期ボタン非表示。字幕モードで参照字幕なし → Toast「この動画のベース字幕はないため同期されない」で中断。自動モード → sub-to-sub 優先・なければ sub-to-audio。Magnet + 字幕 → LazySync（§10・DL 済み cue から同期）。Magnet + 音声 → 無効化（§10.4・Toast「Magnet では音声ベースの同期は利用できません。字幕モードを使用してください」）。ローカル + 音声 → sub-to-audio 従来どおり）。
6. **設定トグル UI**: 設定モーダルに Sync モード 3 トグル（字幕/音声/自動・デフォルト自動・localStorage 永続化・i18n 3言語）。
7. **フロント UI（最後）**: SubtitlePanel に同期ボタン・プログレス・結果反映（i18n 3言語）。
8. **テスト**: ロジック（PCM 変換・モード解決・エラー経路）のみユニットテスト。エンジン本体は Rust 側（`plugins/tauri-plugin-subtitles`）のテストで担保。
9. **ドキュメント同期**: 本ドキュメント + PLAYER_PHASES.md 等。

## 7. 未確定事項（要確認）

- [x] **sub-to-sub の「動画内字幕」の取得手段 — 確定（2026-08-13・実測済み）**: **Magnet 動画**は companion の `fetchMagnetSubtitle`（実装済み）で内蔵字幕ファイルを取得。**ローカル動画**は MKV 内蔵の字幕トラックが `video.textTracks` に公開されないことを実測確認（Chromium は Matroska の字幕トラックを無視）→ **参照用の字幕ファイルをユーザーが選択**する形にフォールバック。
- [ ] 同期結果の保存方法（プレイヤーセッション内のみ / ファイル書き出し）— 現状はセッション内反映のみ
- [ ] ~~subomatic のフォーク配置（Entei リポジトリ内コピー / 別リポジトリ）~~ — **retired**: アルゴリズムは Rust へ移植済みで、配置判断は不要になった。
- [x] earshot（ニューラル VAD）のサイズ — **実測済み: 234,656 bytes（0.22 MB）**（旧 WASM ビルド時）。実行時間は実機テストで 3 分音声が数十秒で完了（VAD + align フェーズ）を確認。

## 8. ライセンス・禁止事項

- subomatic は **Apache-2.0**（`NOTICE` の保持義務）。Entei への統合は許可。`NOTICE` を必ず同梱する。
- **alass の GPL ソースは使用しない**（subomatic はクリーンルーム実装・Entei 側でも踏襲）。
- libav は CLI 専用（ブラウザ側のデコード経路では不使用）。
- 音声・字幕データを外部にアップロードしない（ローカル完結・インプロセス実行）。

## 9. 実装記録（2026-08-14・ブランチ `feature/subtitle-sync`）

> **旧: WASM** — 以下のステージ①（WASM エンジン + Worker）はその後 JimakuSync（Rust・IPC）に**置き換えられ、資産は削除済み**です（§0 参照）。歴史として残します。

### 9.1 実装済み（コミット一覧・`feature/subtitle-sync` ブランチ上の履歴・PR #1 で main へ squash マージ済み）

| コミット | 内容 |
|---|---|
| `4f98f77` | Sync モード仕様（字幕/音声/自動・実装順）をドキュメント化 |
| `78c47fa` | ソース種別対応（YouTube/ローカル/Magnet）と DL 待ちダイアログ仕様 |
| `e948a9a` | **ステージ①**: subomatic WASM エンジン + Worker + クライアントヘルパー |
| `2ad53e2` | **ステージ2a**: 音声デコード（16kHz モノラル）+ モード解決ロジック |
| `46b51df` | **ステージ2b**: companion PCM エンドポイント + Magnet ヘルパー |
| `07a4f7b` | **ステージ③**: Sync モード設定トグル + 字幕設定の永続化バグ修正 |
| `1abebad` | 参照字幕の取得手段確定（Magnet=companion / ローカル=ユーザー選択） |
| `d3c2d88` | **ステージ4a**: 同期ボタン UI（RotateCwFadingClock）+ lucide-react 更新 |
| `809df1d` | **ステージ4b**: 同期ロジック接続（plan 分岐・Toast・DL 待ち Dialog） |
| `45fec29` | **WASM バグ修正**: init 呼び出し・fps デフォルト 25・キャッシュバスター |

### 9.2 実機テストで発見・修正したバグ（2026-08-14・`45fec29`）

1. **`__wbindgen_free` エラー** — Worker の `loadWasm()` が WASM 初期化（`__wbg_init`）を呼ばず、生の wasm インスタンスのエクスポートを直接呼んでいた。wasm-bindgen のラッパーは初期化後に**トップレベルのラッパー関数**（`sync_to_audio` / `sync_to_reference`）を使う必要がある（生インスタンスを呼ぶと戻り値が `[0,0,1028,1]` のような配列になり文字列が壊れる）。
2. **`fps must be positive and finite, got 0`** — fps 未指定時に Worker が 0 を渡し、Rust の `check_fps` が拒否。デフォルト 25 に設定（クライアント `subtitle-sync.ts` と Worker の二重バリデーション）。
3. **ブラウザキャッシュ** — public/ 配下の raw JS（worker）がブラウザにキャッシュされ、修正が反映されなかった。`?v=2` キャッシュバスター（`SUBTITLE_SYNC_WORKER_VERSION` 定数・BUMP コメント付き）を追加（**retired**: `public/wasm/` と worker.js は削除済み。この注意は現行では無効）。
4. **字幕設定の永続化バグ（副産物）** — `SettingsTabs` が `SubtitleAppearanceSettings`（`fontSize` 等）を `PlayerPreferences`（`subtitleFontSize` 等）に**キー名変換せずスプレッド**していたため、字幕設定が一切保存されていなかった。明示的マッピングで修正（`07a4f7b` に含む）。

### 9.3 実機検証結果（2026-08-14・ローカル動画 + 実際のドラマクリップ）

- **エンジン動作**: Worker 直接テストで reference / audio 両モードが正常動作（progress フェーズ完走・同期済み字幕の文字列が返る）。
- **実動画（Meitantei・人の声入り・3 分クリップ）での sub-to-audio**: +5 秒ずらした字幕を読み込み → 同期ボタン → **字幕タイミングが音声に合わせて修正された**（cue 3570→3558・最初の cue が 00:11→00:00 に移動）。
- **earshot（ニューラル VAD）**: speech → align フェーズが動作。WASM サイズ 234KB。
- テスト用の一時ファイル（public/ の mp4/srt）は削除済み。

### 9.4 残タスク（4c・任意）

- onProgress の詳細表示（speech/align フェーズを UI に表示）
- ローカル参照字幕の選択 UI（sub-to-sub・ローカル動画用）
- 同期結果の保存（現状はセッション内反映のみ）

## 10. LazySync（Magnet 専用・DL 済み部分から即座に同期）

### 10.1 コンセプト

Magnet ストリーミング再生中に、動画の内蔵字幕トラックの「**DL 済み部分**」の cue を
即座に取得して字幕同期を行う方式。字幕全体の DL 完了を待たずに同期を開始できる。

- 対象: **Magnet（torrent）動画のみ**。ローカル動画は従来方式のまま（変更なし）。
- 前提: MKV の字幕クラスタは**時系列（再生順）にインターリーブ**されているため、
  DL 済みの先頭部分から順次 cue が読める。
- 目的: 「同期ボタン → DL 完了待ち → 同期」という待ち時間をなくし、
  再生と並行して段階的に同期を進める。

### 10.2 フロー

```
Magnet で動画選択 → 再生開始（既存・progressive・serveTorrentMedia）
  └─ probe で内蔵字幕トラックの存在を確認（先頭メタデータ + Cues・数 MB）
  └─ 字幕同期ボタン押下 → LazySync 開始
       1. companion: 「DL 済み字幕 cue」を抽出
          （Cues から字幕クラスタ位置を特定 → piece 優先 DL → DL 済み範囲の cue のみ）
       2. web: cue を取得 → ズレ字幕の対応 cue と比較 → オフセット推定
       3. オフセットを字幕全体に適用（setCues でシフト表示）
       4. DL が進む → より多くの cue でオフセットを更新（累積的に精度向上）
  └─ オフセットが安定したら完了（Magnet は成功 Toast を出さない・静かに同期）
```

### 10.3 技術詳細

**companion（Go・eizoudendenshi）**

- 既存の mkvgo 内蔵トラック抽出（`SubtitleContent`・Cues ベース直接ジャンプ）を
  「**DL 済み範囲の cue のみ**」に拡張する:
  - `AvailablePrefix()`（SHA-1 検証済み prefix）までを抽出対象とする。
  - `SelectedComplete()` の全完了ゲートは使わず、DL 済み prefix の cue を返す。
- **字幕トラックの piece を優先 DL**:
  - Cues から字幕クラスタの位置を特定し、該当 piece を `PiecePriorityHigh` に昇格。
  - 再生用 Reader とは別に「字幕 piece を要求する Reader」を設ける（DL を引き寄せる）。
  - 字幕 piece はビデオ/オーディオと混在するため、優先 DL しても字幕全体には
    ほぼ全編の piece が必要。ただし**ビデオ piece より先行して揃う**ため、
    DL 完了待ちの体感を大きく減らせる（※ torrent クライアントの
    rarest-first 等の piece 選択ポリシーにより、優先 DL の効果は環境依存）。
- 字幕が 0 cue（DL 済み部分に字幕なし）の場合は cue なし（従来の 404 相当）→
  web が待機状態（DL 進行中）を表示。

**web（apps/web）**

- **オフセット推定は単一アルゴリズム（プレフィックス一貫性 inlier マッチング・
  仮説投票 + 微調整中央値・2026-09 確定）**:
  - **動機（2026-09 変更）**: ランクペアリング中央値は ref に **余分な cue**
    （サイン・テロップ・タイトル・歌詞）がミッドトラックに挿入されると
    即座に壊れる（実例: K-ON! 第1話・drift=397 / ref=663・01:30 付近の
    サイン cue を境に以降の k 番目ペアが 1・2・3... ずれ、中央値が完全に
    ゴミになり、集中度チェックが 1% を見て永遠に null を返し続け、
    LazySync が永久に +10 s オフセットを適用できない）。
  - **アルゴリズム**（`estimateMedianOffset`）:
    1. **プレフィックス抽出**: `driftSample = drift[0..min(30, drift.length)]`、
       `refSample = ref[0..min(60, ref.length)]`。長い DL の影響を固定
       し（`N_DRIFT_MAX = 30`、`N_REF_MAX = 60`）、余計な cue は投票母
       集団に入らない（サイン cue が 100 個あっても最初の 60 ref cue に
       しか参加しない）。
    2. **仮説シードの生成**: 先頭ペアの交差（`driftSample[0..10] ×
       refSample[0..20]`）を開始時刻の差（ref − drift）に変換、25 ms ビン
       に丸めてクラスタ化（`Math.round(diffMs / 25) * 25`）し、`Map` で重複
       排除。1 時間超（`LAZY_SYNC_MAX_OFFSET_MS`）は候補から除外。
    3. **inlier 投票**: 各候補について、`driftSample` 全 cue をスキャン
       し `d.start + cand` に最も近い ref cue を探す。距離 ≤
       `MATCH_TOLERANCE_SEC = 0.5` s なら inlier、その正確な差
       `(matchedRef.start - d.start) * 1000` を記録。
    4. **最多 inlier 採用**: 同点の場合は先に評価された候補（小さな差）。
    5. **fail-closed**: `maxInliers / min(N_DRIFT, N_REF) ≤ 0.5`
       （`LAZY_SYNC_MIN_CONCENTRATION`）で null を返す。
       - 二峰分布（±1.5 s 混在）: どの候補も inlier 0（各ターゲットが
         1.5 s 以上離れている）→ 0/N_DRIFT = 0 → **拒否** ✅
       - K-ON! ケース: 正解候補（+10 s）が 30 inlier、不正解は ≤ 5 → 強い
         優位 → **適用** ✅（旧アルゴリズムはここで詰んでいた）
       - 余分な cue（サイン等）が ref に散在しても、正解候補の inlier
         カウントは減らない（drift 側に存在しないので、ターゲット位置には
         ref の dialogue cue が常にある）→ **ロバスト** ✅
    6. **微調整中央値**: 最優秀 inlier 群の中央値（`Math.round` で整数 ms）
       を `offsetMs` として返す。中央値 0 = 完全同期（null ではない・
       PlayerApp の `|offset| < LAZY_SYNC_MIN_OFFSET_MS` 分岐で無言収束）。
  - **テキスト一致・ヒストグラム・マージンゲート・品質ゲートは一切不要**で、
    オフセット量・言語に依存しない。
  - **旧集中度チェック（2026-08-18 で導入・2026-09 で廃止）**:
    `LAZY_SYNC_CONCENTRATION_BAND_MS` / `LAZY_SYNC_CONCENTRATION_BAND_MAX_MS` の
    中央値周辺集中度バンドは、プレフィックス inlier 投票にとって代わられ
    た（バンド内の diff 比率を測る代わりに、各候補を inlier 集合全体の
    大きさで比較する）。定数は後方互換のためエクスポートを維持（テストの
    値は変えない）。
  - **ゲート撤去の経緯（2026-08-17〜18）**: 旧二段階設計（テキスト一致 →
    時間ベース・ヒストグラムピーク + マージンゲート + 品質ゲート）は、
    ①ユーザー実ケース（言語違い・+8.7 秒）でゲートを通過できない、
    ②マージンゲート撤去後は二峰分布（±1.5 s 混在）を誤適用する回帰を
    起こした。中央値方式は順番対応でラップせず、外れ値に頑健なため、
    単一パスに置き換えた。
  - **中央値 0 = すでに同期済み（null にしない・2026-08-18 修正）**:
    プレフィックス inlier の中央値 0 は「完全同期」を意味するため
    `{ offsetMs: 0 }` を返し、±100ms 未満（`LAZY_SYNC_MIN_OFFSET_MS`）の
    分岐で「同期済み」として無言収束させる。**旧実装は null を返して
    おり**、PlayerApp が待機状態に入り 12 分後に「字幕が読み込まれて
    いません」Toast を出していた（回帰）。
  - **プレフィックスサイズ上限**（`N_DRIFT_MAX = 30`、`N_REF_MAX = 60`）:
    長い DL 進行による影響と、ref に余分に存在するサイン・テロップ cue の
    影響を両方抑える（古い `LAZY_SYNC_MAX_PAIRS = 100` 定数はランク
    ペアリング時代のストライドキャップで、現アルゴリズムでは
    使わないが後方互換のためエクスポート維持）。
  - **1 時間キャップ**（`LAZY_SYNC_MAX_OFFSET_MS = 3600000`）: 微調整
    中央値または候補生成時の差が 1 時間を超える場合は壊れた推定として
    null（既存挙動）。
- **同期タイミング**:
  - 初回同期: DL 済み cue が **5 個以上**（`LAZY_SYNC_MIN_REF_CUES`）に達したら。
  - オフセット閾値: **±100ms 未満**（`LAZY_SYNC_MIN_OFFSET_MS`）は「すでに
    同期済み」として適用しない（中央値 0 を含む・Magnet は成功 Toast を
    出さない・ffsubsync `--suppress-output-if-offset-less-than` 相当）。
- オフセット適用: ズレ字幕全体をオフセットでシフト（`setCues` で再表示・毎回
  ORIGINAL ベース cue に適用し累積ドリフトを防ぐ）。
- 更新: ポーリング（3 秒）で DL 済み cue が増えるたびに再計算（ffsubsync の
  multi-segment 相当・増えた行でオフセット更新）。待機の上限は 12 分
  （`LAZY_SYNC_MAX_WAIT_POLLS = 240`・超過時は Toast）。
- 適用判定: オフセットの変化が `LAZY_SYNC_STABLE_THRESHOLD_MS`（50ms）以下なら
  再適用しない。
- 完了: **Magnet は成功 Toast を出さない**（毎回出ると邪魔なため・2026-08-17 確定）・
  以後も静かに更新を継続。ローカル（従来のボタン同期・applySyncedSubtitle）は
  成功 Toast「字幕同期成功!」を維持。

### 10.4 Magnet での音声ベース（2026-02 更新・無効化を撤去）

> **旧仕様（〜2026-01）**: Magnet 再生では sub-to-audio を無効化し、音声モード選択時に
> Toast「Magnet では音声ベースの同期は利用できません」を出していた。理由は
> 「DL 完了 + 全編 PCM 変換 + VAD」が必要という前提だった。
>
> **現仕様**: この前提は解消済み。libmpv は relay URL（`http://127.0.0.1:<port>/…`）を
> 直接開けるので PCM 変換は Rust 内で完結し、さらに窓サンプリングで**全編デコードはしない**。
> torrent では **head 窓のみ**（`max_windows = Some(1)`）を読むため、DL 未完のファイル後半を
> relay が取りに行かない。詳細は **§14**。

- 挙動:
  - 音声モード選択時（Magnet 再生中）: **sub-to-audio**（head 窓のみ）。
  - 自動モード（Magnet 再生中）: 参照字幕（ユーザー選択 or torrent のサイドカー字幕）が
    あれば **sub-to-sub**、無ければ **sub-to-audio**。
  - 字幕モード選択時で参照字幕が無い場合のみ Toast「参照字幕なし」
    （`playerUI.subtitleSyncNoReference`）。
- ローカル動画は従来どおり音声ベース（sub-to-audio・3 窓）を使用可能。

### 10.5 ローカル動画（2026-11 更新・libmpv 抽出へ移行）

- **音声ベース**: 絶対パスを持つローカルファイルは **libmpv の窓サンプリング抽出**（`jimaku_sync_to_audio_from_file` → `extract_audio_windows`）で 16 kHz モノ f32 PCM を抽出する（MKV / FLAC / Opus も対応）。全編ではなく head / middle / tail の **3 窓（各 180 秒）** だけをデコードするので、デコードコストは尺に依存しない。窓は `start` / `length` を **base option** で渡して 1 窓 = 1 `loadfile`。`blob:` / `asset:` URL のみのときは従来の WebAudio 経路にフォールバック（§10.8 参照）。
  - **証拠の非対称を作らない（2026-12 修正）**: オフセット推定に参加する cue は「窓から両端 60 秒（60 秒未満の窓は `length/4`）を削った core の内側に完全に入るもの」だけ、という制約を **参照スパン側にも同じだけ適用** する（`cues_within_window` + `spans_within_window`）。片側だけ削ると、margin に食い込む長いスパン（OP/ED の音楽ブロック等）が「どのオフセットでも滑り込ませられる証拠」として残り、投票 cue が減った分だけ真値（≈0 秒）のスコアが負けてしまう。実測（`Yani Neko - 01` / `Akane-banashi - 02`）で未対称のままだと全体オフセットが **+55.76 秒 / −34.26 秒**、対称化後は **+0.08 秒 / +0.02 秒**。align エンジン（`align.rs`）と VAD（`earshot`）の数値には一切触らない。
- **字幕ベース**: 内蔵字幕は **libmpv `mpv_extract_subtitle_cues` で自動取得**（ユーザー選択はフォールバック）。ユーザーが字幕ファイルを選んだ場合はそれを優先。
- LazySync は Magnet 専用（ローカルには適用しない）——同期エンジンの話で、音声/内蔵字幕の**抽出**はローカルも libmpv を使う（§12）。

### 10.6 実装ステップ

1. **companion**: DL 済み字幕 cue の抽出（ウィンドウ抽出・piece 優先・別 Reader）。
2. **web**: LazySync フロー（cue 取得・オフセット推定・適用・更新）+
   Magnet の音声ベース無効化（音声モード Toast・自動モードの音声フォールバック除去）。
3. **テスト**: companion（DL 済み prefix の cue 抽出・piece 優先）+ web
   （オフセット推定・適用・更新・Magnet 音声無効化）。
4. **レビュー → リリース → 実機確認**。

### 10.7 Rust 移行: オフセット適用コマンド `subtitles_shift_cues_by_offset`

LazySync の「推定」は Rust（`plugins/tauri-plugin-subtitles`）に移植済みだったが、「適用（cue シフト）」が TS に残っていた。本節はその適用を Rust に移植した際の契約を記す（追記のみ・既存記述は変更なし）。

**配置**

- ロジック: `plugins/tauri-plugin-subtitles/src/lazy_sync.rs` — `pub fn shift_cues_by_offset(cues: &[SubtitleCue], offset_ms: i64) -> Vec<SubtitleCue>`
- コマンド: `plugins/tauri-plugin-subtitles/src/lib.rs` — `subtitles_shift_cues_by_offset(cues: Vec<SubtitleCue>, offset_ms: i64) -> Result<Vec<SubtitleCue>, String>`（`invoke_handler` に登録済み）

既存の `subtitles_estimate_lazy_sync` と同じ流儀（DTO なしで `SubtitleCue` を直接、`tauri::async_runtime::spawn_blocking` でブロッキングスレッド実行）に統一。`SubtitleCue` の serde は `rename_all` 等なしの snake_case フィールド（`id`/`start`/`end`/`text`）を踏襲。

**単位と型**

| 項目 | 単位 | Rust 型 | TS 対応 |
| --- | --- | --- | --- |
| cue `start`/`end` | 秒 | `f64` | `SubtitleCue.start/end`（秒） |
| `offset_ms` | ミリ秒 | `i64` | `offsetMs: number` |
| 戻り値 cue | 秒 | `Vec<SubtitleCue>` | `SubtitleCue[]` |

**TS との等価性（`apps/web/src/features/player/lazy-sync.ts` の `shiftCuesByOffset`）**

以下を 1 つも変えずに再現している:

1. **計算順序・丸め**: `offsetSec = offsetMs / 1000.0`（`i64` → `f64` 変換後に 1 回の除算）してから cue ごとに `start + offsetSec` / `end + offsetSec` を 1 回だけ加算。TS と同じ IEEE-754 の演算順序なので端数 ms（80/250/830ms など）で丸め差が出ない。
2. **0ms は恒等**: `offset_ms == 0` の早期リターンで cue を ID 再採番したままコピー（TS の `offsetMs === 0` 分岐と同じ。`Number.isFinite` ガードは `i64` が常に有限なため不要）。
3. **クランプ**: `start = max(0, start + offsetSec)`、`end = max(start, end + offsetSec)`（負値 start は 0 にクランプ、end はクランプ後の start を下回らない）。
4. **崩壊 cue の除去**: `end <= start` の cue はスキップ（パーサと同じ規則）。部分クランプ（start=0、end>0）は残る。
5. **ID 再採番・順序保持**: 戻り値の `id` は位置で振り直し（`shifted.len()`）、入力順序は保持（再ソートしない）。
6. **非破壊**: `&[SubtitleCue]` を取るため入力スライスは変更されず、戻り値は独立した `Vec`（テストで clone 照合）。

**テスト**

`plugins/tauri-plugin-subtitles/tests/lazy_sync.rs` に TS スイート（`apps/web/tests/lazy-sync.test.ts` の `shiftCuesByOffset` describe）と同一入力・同一期待値で移植。カバー: 正/負/0ms、負値 start のクランプ境界、崩壊 cue の除去、ID 再採番・text 保持、空配列、端数 ms の浮動小数一致、順序保持、入力非破壊。lazy_sync テストは全 28 件（推定 18 + shift 系 10）が `cargo test` でパス。

> 注: web 側（`apps/web/**`）は本タスクでは変更していない。`tracedInvoke` 側の呼び出し追加は別タスク。

## 10.8 ローカル動画の音声同期 OOM 対策（2026-11）

実機で「Sinkron Subtitle（LazySync）」ボタンを押すと `Processing...` が 1 分続き、その後 webview がクラッシュする事象が確認された。原因は `handleSyncSubtitle` の sub-to-audio 経路が `fetch(mediaUrl)` → `response.arrayBuffer()` でローカル MKV（1.4 GB 級）を丸ごとメモリに載せ、さらに `decodeAudioData(arrayBuffer.slice(0))` が**複製**するため OOM に至っていたこと。

`apps/web/src/features/player/audio-decoder.ts` に以下を追加し、`handleSyncSubtitle` は決定表 (`features/player/subtitle-sync-gate.ts`) を経由するよう変更した。

### 10.8.1 コンテナ判定ゲート `isWebAudioDecodableFile(nameOrUrl)`

> **2026-11 更新**: このゲートは **WebAudio フォールバック経路にのみ**適用されるようになった。絶対パスを持つローカルファイルは libmpv が MKV / TS / AVI 等も直接デコードするため、ゲートはスキップされる（`routeSubtitleSync` の `hasPhysicalPath: true`）。ゲート自体は `blob:` / `asset:` URL しか持たない（Android `content://` リレー、ブラウザ pick）ケースで生きている。

Chromium の `decodeAudioData` は Matroska/MPEG-TS 系を開けない。デコード不能が確定しているのに全量 read するのは二重に無駄なので、**拡張子ベースで事前ゲート**する（小文字化、`?query` / `#hash` は無視）。

- **可**: `.mp4` `.m4a` `.webm` `.ogg` `.oga` `.opus` `.wav` `.mp3` `.aac` `.flac`
- **不可**: `.mkv` `.ts` `.m2ts` `.avi` `.mov` `.wmv` `.flv` `.rmvb` `.vob`
- **不明**は **fail-closed**（= 不可扱い）で音声同期しない。

`auto` モードで不可のとき:

1. 参照字幕があれば **sub-to-sub にフォールバック**（`syncSubtitleToReference`）。
2. 参照字幕がなければ既存キー `playerUI.subtitleSyncAudioUnavailable` の Toast を出す（新規文言は追加しない）。

`audio` 明示モードで不可のときも同じ Toast。

### 10.8.2 全量読み禁止 `readCappedPrefix(response, maxBytes)`

`AUDIO_SYNC_MAX_BYTES = 24 * 1024 * 1024`（24 MiB）を上限に `response.body.getReader()` でストリーム読みし、上限到達で `reader.cancel()`。`body` が無い環境のみ `arrayBuffer()` にフォールバックし、そこでも `byteLength` を `maxBytes` で `slice` する。切り捨てが起きても処理は続行する（既存 VAD は先頭のみで動作）。推定が成立しない場合は既存の fail-closed Toast に落ちる。

### 10.8.3 ネイティブ推定器の診断トレース

本番呼び出し 0 だった `estimateLazySyncOffsetDirect(refCues, driftCues)`（`tauri-bridge.ts:2299`、Rust `subtitles_estimate_lazy_sync`）を sub-to-sub 経路で 1 回呼び、結果を `trace('player', 'lazysync_native_estimate', { offsetMs, refCues, driftCues })` に 1 行残す。**JimakuSync の同期結果が従来どおり優先**（挙動は変えない・ネイティブが `null` でも同期は続行）。まずは計測のみ。

### 10.8.4 失敗時の Toast 化

音声経路のあらゆる例外（decode 不能・fetch 失敗・途中キャンセル・OOM 直前の巨大読み回避）は `runSync` の catch → 既存の `notifySubtitleSyncError(err.message)` に到達する。`Processing...` を残さない（`finally` の `setIsSyncingSubtitle(false)` を必ず通す）。

### 10.8.5 テスト

`apps/web/tests/subtitle-sync-oom-guard.test.ts`（22 件）: 拡張子判定・URL クエリ/ハッシュ・fail-closed、prefix 読みの切り捨て/未満/`body` 無し/上限到達で早期 cancel、`routeSubtitleSync` の決定表（auto×MKV×参照有無、auto×MP4、audio×MKV、torrent+audio → sub-to-audio、torrent+auto×参照有無、subtitle モード）、`estimateLazySyncOffsetDirect` の戻り値形状と `lazysync_native_estimate` trace ペイロード。

## 11. YouTube ASR Rolling Caption Dedup（2026-08-21）

YouTube 自動生成字幕（ASR）は**ローリングウィンドウ**で Cue を生成する。 同一文が 2-3 個の連続 Cue に同一テキストで出現し、時間のみずれて拡張される（これが 字幕パネルの表示を埋める。実機確認: 2026-08-21 、YouTube が提供する VTT から。ただし ASR のタイミング行には `align:start position:` が含まれる。

### 11.1 処理

`parseSubtitle()` 内の `parseVTT()` から呼び出される `dedupRollingCues()` が、パース結果を sort + normalize の前に実行する。ルールは前後Cue（A）と現在のCue（B）の連続ペアに適用する:

1. **空白または空文字列** → B を削除する。
2. **同一テキスト（正規化後）** → 更長い時間スパンの方を保持し、A の end を max(A.end, B.end) に拡張して B を削除する。
3. **B がA の接頭テキスト（ASR の単語分割）** → 0.5s 以内の重なり合いなら B のテキストと end を保持して B を削除する。
3'. **A がB の接頭テキスト（ローリングウィンドウ先頭落とし）** → 0.5s 以内の重なり合いなら A を保持し end を拡張して B を削除する。
4. **それ以外** → 変換しない。

### 11.2 影響

- **YouTube ASR 字幕** (デフォルト): 連続同一テキストの Cue が組み込まれ、字幕パネルの表示が清潔になる。
- **トーレント/VTT/ASS 字幕**: 全て変換されず、後ついている既存操作と同じ挙動を組む。
- **判定基準**: タイミング行には `align:start position` が含まれること。
- **テスト**: `tests/subtitle-reader.test.ts`の "YouTube ASR rolling-caption dedup" describe ブロック内に 10 つのテストあり、実機シナリオを含む。

## 12. 内蔵字幕・音声の抽出は libmpv で行う（2026-11）

内蔵字幕の cue 抽出と音声 PCM 抽出は **libmpv** で行う。**EBML パーサは持たない**（旧 `embedded.rs` は破棄）。libmpv がデマックスした結果を標準プロパティ／コマンドで読む方が、ordered chapter・PGS・codec delay などデマックス層の実装詳細を libmpv に任せられて正確。

実装は `plugins/tauri-plugin-mpv/src/extract.rs`（desktop のみ。Android は Kotlin 側が唯一の mpv を持つため対象外）。再生用の `mpv_handle` とは**別の一時 `mpv_handle`** を呼び出しごとに作り、Drop で `mpv_terminate_destroy` するため、再生中プレイヤーの状態は一切壊さない。

### 12.1 コマンド契約

| コマンド (`plugin:mpv|*`) | 引数 | 戻り値 |
| --- | --- | --- |
| `mpv_list_subtitle_tracks` | `path` | `Vec<EmbeddedTrack>`（`{id, lang?, title?, codec?}`・`track-list` の `sub` のみ） |
| `mpv_extract_subtitle_cues` | `path`, `track_id?` | `Vec<ExtractedCue>`（`{start, end, text}`・秒 f64） |
| `mpv_extract_audio_pcm` | `path`, `track_id?` | `AudioPcm { sample_rate: 16000, samples: Vec<f32> }`（16 kHz モノラル f32） |

- `track_id = None` は **日本語優先**（`lang` が `ja` / `jpn`）。無ければ最初の `sub` / `audio` トラック。
- 3 コマンドとも `spawn_blocking` で実行（重い）。失敗は `Err(String)`（panic させない）。
- ACL: `plugins/tauri-plugin-mpv/build.rs` の `COMMANDS` と `permissions/default.toml` に登録済み（`mpv:default` 経由で capability に反映）。

### 12.2 字幕 cue 抽出の方式

headless 一時インスタンス（`vo=null`, `ao=null`, `pause=yes`, `force-window=no`）で `sid` を **`mpv_initialize` 前**に `mpv_set_option_string` で指定し、`loadfile` → `seek 0 absolute` → `sub-step 1` を繰り返しながら `sub-start` / `sub-end` / `sub-text` を読む。`sub-start` が不変（EOF）になったら打ち切り。実ファイル `Yani Neko - 01` では英語トラックの cue を1秒未満で取得。

### 12.3 音声 PCM 抽出の方式（`ao=pcm` 実測）

`ao=pcm` はこのビルド（v0.42.0・エンコーダ非搭載）でも **使用可能**（実測: `current-ao=pcm`、`end-file` 到達、5.7分音声を約9秒で 48 kHz stereo f32 WAV 生成）。ポイントは `ao-pcm-file` を **base option として `mpv_initialize` 前に設定**すること。`loadfile` の per-file option 文字列に渡すと `loadfile` が `-4 invalid parameter` で失敗する（実測で確認）。

`mpv_get_property` では PCM は取れないため、`ao=pcm` + `ao-pcm-file` が唯一の経路。抽出した WAV をデインターリーブしてモノラル化し、16 kHz にダウンサンプルして返す（同期計算はエンベロープ/タイミング特徴のみ使うため線形デシメーションで十分）。

### 12.4 ASS 装飾は失われる

`sub-text` が返すのは**平文テキストのみ**。位置 / 色 / フォント等の ASS 装飾タグは libmpv が剥がすため**保持されない**。これは同期計算に影響しない: 同期は timing（start / end）のみを使い、テキストは照合の材料に過ぎないため。

### 12.5 Web 側統合（2026-11・WebAudio デコードからの差し替え）

Rust 側コマンド（§12.1）を Web から叩くためのクライアント `apps/web/src/features/player/mpv-extract-client.ts` を追加。`tracedInvoke` 流儀を踏襲し、Rust の snake_case 引数（`path`, `track_id`）をそのまま送る。`mpv_extract_audio_pcm` の `samples: number[]` は `Float32Array` に変換して返す。**Tauri 外では明示エラー**（`subtitle extraction requires the Entei app`）。

`handleSyncSubtitle`（`PlayerApp.tsx`）の変更:

- **物理パスの保持**: `mediaPhysicalPathRef`（`PlayerApp.tsx` の新規 ref）に、Desktop の絶対パス（`selectLocalMedia` の `rawPhysicalPath`、Android `content://` は除外）を保存。torrent / YouTube は `null` にリセット。
- **内蔵字幕の自動取得**: `handleSyncSubtitle` の**冒頭**で `physicalPath && !torrent` なら `mpvListSubtitleTracks` → 日本語優先で `mpvExtractSubtitleCues` を呼び、得た cue 列を参照字幕として使う。これで `auto` が字幕ベース（sub-to-sub）に自然に流れる。内蔵字幕が無い/画像字幕のみなら従来の音声ベース or Toast。
- **音声経路の差し替え**: 物理パスがあるなら `mpvExtractAudioPcm(path)`（MKV でも動く）。`isWebAudioDecodableFile` のゲートは**この経路では撤去**。物理パスが無い場合のみ従来の `fetch` + `readCappedPrefix` + `decodeToMono16k` にフォールバック（安全側）。
- ユーザーが字幕ファイルを選んだ場合は内蔵字幕より**優先**（`referenceText` があればそちらを使う）。

### 12.6 `routeSubtitleSync` の新シグネチャ（後方互換）

```ts
routeSubtitleSync(args: {
  mode: 'subtitle' | 'audio' | 'auto';
  torrentSessionActive: boolean;
  hasReferenceText: boolean;
  mediaUrl: string | null;
  hasPhysicalPath?: boolean;      // 既定 false
  hasEmbeddedSubtitle?: boolean;  // 既定 false
}): SubtitleSyncRoute
```

- `hasEmbeddedSubtitle` は `hasReferenceText || hasEmbeddedSubtitle` を新たな「参照あり」とみなす。
- **物理パスあり**の場合は Chromium コンテナゲートを**スキップ**（libmpv が全部開けるため）。
- **物理パスなし**の場合は従来どおりゲートを通し、MKV / TS は `sub-to-sub` or `audio-unavailable` Toast。
- 新規フラグは両方既定 `false` なので、既存呼び出し（テスト含む）は**完全に同一の決定表**を保つ（`tests/subtitle-sync-oom-guard.test.ts` の既存 12 ケースは無修正で通る）。

### 12.7 テスト

- `tests/mpv-extract-client.test.ts`（7 件）: IPC コマンド id と snake_case 引数、`track_id` の既定 null / 明示値、`Float32Array` 変換、Tauri 外の明示エラー、異常応答の throw。
- `tests/subtitle-sync-oom-guard.test.ts` に 5 件追加: 物理パスありで MKV → sub-to-audio（ゲート撤去）、物理パス + 内蔵字幕 → sub-to-sub、内蔵字幕のみ → sub-to-sub、audio モードで物理パスあり → sub-to-audio、物理パスなし MKV は従来 Toast。
- 既存の `subtitle-sync.test.ts` / `subtitle-sync-oom-guard.test.ts`（旧分）/ `tauri-subtitles-bridge.test.ts` / `tauri-mpv-bridge.test.ts` は全て通過。

## 13. libmpv `sub-text` の限界と薄い内蔵字幕のフォールバック（2026-12）

### 13.1 `sub-text` は重なった ASS イベントの最上位 1 件しか返さない

libmpv の `sub-text` プロパティは、同一時間帯に `Layer` で積み重なった ASS `Dialogue:` のうち
**レンダリング対象の最上位 1 件**しか文字列として公開しない。ASS では複数の `Dialogue:` が
同じ時間帯に重なるのが普通なので、構造的に重なった行は libmpv 経由では参照できない。

実測（`[Erai-raws] Yani Neko - 01` track 9・23.7 分）:

| 手段 | 抽出件数 | 所要時間 |
| --- | --- | --- |
| ffmpeg で `.ass` ダンプ（ground truth） | **261** Dialogue events | ~0.36 s |
| libmpv `sub-start` / `sub-end` / `sub-text` を `sub-step 1` で送る | **73–98**（実行ごとに非決定的） | < 1 s |

取り分は全体の約 35%。さらにこの libmpv ビルド（Entei 同梱 `libmpv-2.dll`・v0.42.0・encoder なし）
では `--o` / `encode-begin` が `invalid parameter` を返すため、`dump-subs` 相当の全イベント取得
ルートも使えない。ffmpeg サブプロセスは一時的に実装したが、**「新しい外部依存を増やさない」方針
により撤去**した（`plugins/tauri-plugin-mpv/src/ffmpeg_extract.rs` と `src/bin/probe.rs` は削除、
`lib.rs` の `pub mod ffmpeg_extract;` も削除）。上記の 261 vs 73-98 の実測値は、このモジュールが
存在した期間に得られた知見としてここに残す。

### 13.2 薄い場合は音声ベース同期へ自動フォールバック

内蔵字幕を参照として使うかは Web 側の純関数
`shouldUseEmbeddedAsReference(cueCount, durationSec)`
（`apps/web/src/features/player/subtitle-sync-gate.ts`）が判定する。

- 判定: `cueCount >= 30 && cueCount >= durationSec / 30`
  - 1422 s（23.7 分）なら **47.4 件以上**必要（実際の境界は 47=false / 48=true）。
- `durationSec` が `0` / 非有限なら `cueCount >= 30` のみで判定（duration 未確定でも dense な
  トラックを弾かない安全側）。
- `false` の場合、`PlayerApp.tsx#handleSyncSubtitle` は **内蔵字幕を参照に使わず**
  `jimaku_sync_to_audio_from_file`（音声ベース同期）へ回し、**トーストで理由を明示**する
  （i18n キー `subtitleSyncEmbeddedTooSparse`・`ja` / `en` / `id` の 3 言語で追加）。

`routeSubtitleSync` には「疎な内蔵字幕は存在しないものとして扱う」フラグ
（`hasEmbeddedSubtitle: embeddedCues.length > 0 && embeddedUsableAsReference`）を渡し、router が
自然に音声経路へ誘導するようにしている。

### 13.3 ffmpeg は同梱しない方針

字幕の完全抽出が必要になった場合の選択肢として:

- (a) EBML パーサを自前で書く（MKV の `Segments` → `Tracks` → `BlockGroup` を直接読む）
- (b) ffmpeg を同梱する

の 2 つがあるが、いずれも**新しい外部依存を増やす**ため現時点では採用しない。libmpv で抽出できる
cue が薄い場合は音声ベース同期へフォールバックする方が、依存を増やさずに同期品質を保てる。

### 13.4 音声 PCM は Rust 内で閉じ、ピークメモリは尺に比例しない

`jimaku_sync_to_audio_from_file`（`plugins/tauri-plugin-subtitles/src/lib.rs`）は PCM を
**Rust 内に閉じ込めて** VAD → align まで通し、Web 側には再タイミング済み cue 列だけを返す。
旧 `mpv_extract_audio_pcm`（IPC で PCM を JSON として往復）は 4 時間尺で ~920 MB の `Vec<f32>` を
確保し Android では OOM していたが、現行経路では PCM が IPC を跨がないため尺に比例しない。

**本タスクでの実測**: 上記の PCM 経路について 4 時間相当の連結 WAV を用いたピークメモリ測定は
**未計測**（外部計測 crate の build が 5 分でタイムアウト）。`extract.rs` の module doc に残る
既知の実測（5.7 分トラックを ~9 秒で WAV 化）のみが参考値。

## 14. Torrent 動画の音声ベース同期（head 窓のみ・2026-02）

### 14.1 撤去した制限

`routeSubtitleSync` は以前 `torrentSessionActive && mode === 'audio'` を
`{ kind: 'toast', reason: 'audio-unavailable' }` で塞いでいた（memory #1823: 「Magnet の
sub-to-audio はストリーミング中の全 DL 負荷回避のため無効化」）。この前提は**技術的に解消済み**:

1. 音声抽出は libmpv が **URL を直接開ける**。`jimaku_sync_to_audio_from_file` は
   `loadfile` に渡すだけなので、torrent の relay URL（`http://127.0.0.1:<port>/…`）は
   ローカルファイルと同じ経路でデコードできる。
2. 音声同期は**窓サンプリング**（head/middle/tail × `SYNC_PROBE_SECS = 180` 秒）に変更され、
   全編デコードはしない。

ただし middle / tail を読むと relay が**ファイル後半を取りに行く**（DL 未完なら待ちが発生）。
そこで torrent では**head 窓だけ**をサンプリングする。

### 14.2 `max_windows`（新引数）

`jimaku_sync_to_audio_from_file(path, drift_cues, track_id, vad, max_windows)`:

| `max_windows` | 挙動 | 用途 |
| --- | --- | --- |
| `None`（既定） | 従来どおり head / middle / tail（短尺は全体 1 窓） | ローカルファイル / 物理パスあり |
| `Some(1)` | `[0, probe]` の head 窓のみ | **torrent（relay URL）** |
| `Some(0)` | `Some(1)` にクランプ（サンプリング無効化は不可） | — |

実装は純関数 `tauri_plugin_mpv::extract::limit_windows(windows, max_windows)`
（`sync_windows` は昇順を返すので truncate で head が残る）。head だけでも実害が小さい理由:
既定の `JimakuSyncParams` は `split_penalty = i64::MAX` で**全体シフト 1 本**を強制するため、
middle/tail は精度を上げるのではなく fps 比判定にしか寄与せず、その比も捨てられる。

### 14.3 Web 側の経路

`handleSyncSubtitle` の sub-to-audio 分岐:

```ts
const nativeTarget = physicalPath ?? (isTorrent ? torrentSession.mediaUrl : null);
if (nativeTarget) {
  await syncSubtitleToAudioFromFile(nativeTarget, parsed.cues, null,
    physicalPath ? undefined : { maxWindows: 1 });
  return;
}
```

- 物理パスあり（Desktop ローカル）→ 物理パス + 3 窓（従来どおり）。
- torrent（物理パスなし）→ `torrentSession.mediaUrl`（relay URL）+ 1 窓。
- どちらも無い `blob:` / `asset:` は従来の `fetch` + `readCappedPrefix` + `decodeToMono16k`。

### 14.4 ルーティング（`routeSubtitleSync`）

- `torrentSessionActive` のブロックは撤去。torrent では
  - `mode === 'audio'` → **`sub-to-audio`**（明示 audio は参照字幕を無視。ローカルと同一契約）
  - それ以外 → 参照字幕（ユーザー選択 or 内蔵）があれば **`sub-to-sub`**、無ければ **`sub-to-audio`**
- 残る `audio-unavailable` Toast は **torrent ではない**ケースのみ（物理パスも無く、かつ
  `blob:` / `asset:` の MKV 等デコード不能コンテナ）。文言から torrent への言及を撤去し、
  `playerUI.subtitleSyncAudioUnavailable` を「このファイルでは音声ベースの同期は利用できません」
  に変更（ja / en / id 3 言語、キー数は不変）。
- `no-reference` Toast（参照字幕も内蔵字幕も無い）は**そのまま残す**。

### 14.5 テスト

- `apps/web/tests/subtitle-sync-oom-guard.test.ts`: torrent + audio → `sub-to-audio`、
  torrent + auto + 参照 → `sub-to-sub`、torrent + auto + 内蔵 → `sub-to-sub`、
  torrent + auto + 参照なし → `sub-to-audio`、torrent + subtitle モード + 参照なし →
  `no-reference` Toast。
- Rust: `plugins/tauri-plugin-mpv/src/extract.rs` に `limit_windows` の単体テスト
  （`Some(1)` で 1 窓・`None` で 3 窓・`Some(0)` は 1 窓・過大な上限は無変化・空入力は空）。
