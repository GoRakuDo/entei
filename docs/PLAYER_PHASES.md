# 園庭 Player — 段階プラン

> **状態:** P1 local Player基盤、P1.1 custom controls、P1.2 media admission、P1.3a ASS / selectable captions、P1 same-start cue merge maintenance fix、ANKI_MINERのAM-1〜AM-6c（New / Update latest / inline append panel）はコード完了。DenChou Scenes（code-side自動固定wrapper / payload wrapping）はコード完了。Video Clip（Image/Video ToggleGroup / silent WebM capture）はコード完了。AM-3にDialogクリック伝播防止・Preview duration fallback修正を適用済み。P2.1（Normal / Condensed / Fast-forward + Subtitle Appearance Settings tab）はコード完了、手動browser QA済み。P1.3b（XML/platform subtitle）とP1.4（PGS/SUP image subtitle）は現在のプロダクト範囲として意図的にdeferred — PGS image cuesはtext-selectable/Yomitan-scannableではないため。P6 Tracker（foundation + dashboard）は実装済み。RightPanel は Nadeshiko 統合 PR #3 マージ 2026-09-04・PR #4 マージ 2026-09-05 で `Captions` / `Context` の 2 タブ構成へ移行（`history` タブは削除、`TrackerDashboard.tsx` へ移設）。P2.2-P5・P7はDRAFT。
> **作成日:** 2026-07-20
> **対象:** `Entei/apps/web` の `/player/`。Home Phase 0 は変更しない。
> **P1実装承認:** 2026-07-20にYosiaが明示承認済み。P2以降は各gate通過後に別途承認すること。

---

## 1. まず結論

園庭のPlayerは、**ローカルにある動画と字幕を使って学習するasbplayer相当のPlayer**を目指す。

- asbplayerのstandalone（local media）機能は段階的に含める
- **Streaming Video Integrationだけは最初から入れない**
- Homeは今のAstro + 園庭の独自CSSのまま維持する
- `/player/`だけを、browser-onlyのReact island（「Player部分だけがブラウザで動く部屋」）にする
- shadcn/uiは操作部品の土台として使い、見た目は園庭のOKLCH token・font・game hubらしさで上書きする

これは「asbplayerの画面をそのまま移す」計画ではない。**学習機能の互換性を持ち、園庭のUIで使えるPlayerにする**計画。

---

## 2. 確認済みの根拠

| 事実                                                                | 根拠                                                                                          | 何を意味するか                                                                                          |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| asbplayerはlocal websiteとstreaming extensionを別形態として扱う     | `A:\asbplayer\docs\docs\intro.md:30-32`                                                       | 家でローカル動画を使う道具と、外部サイトへ入るbrowser extensionは、元から別の部屋として切り離せる。     |
| streaming側だけがtab capture・active tab・全URLへのアクセスを求める | `A:\asbplayer\extension\wxt.config.ts:175-215`                                                | 園庭がextensionを持たなければ、これらの強い権限も持たない。                                             |
| local Playerの再生modeは5種類で、独立した状態機械になっている       | `A:\asbplayer\common\src\model.ts:298-304`、`common\app\services\play-mode-manager.ts:13-119` | 再生modeは見た目のtoggleではなく、順番・競合・resetを持つ機能。後回しではなく専用Phaseでテストする。    |
| 字幕はSRT/VTT/ASSからPGS/TTMLまで複数形式を読める                   | `A:\asbplayer\common\subtitle-reader\subtitle-reader.ts:165-432`                              | 初期に日常的な3形式を通し、画像字幕など失敗しやすい形式は別Phaseで安全に足す。                          |
| Anki exportはtextだけでなくaudio/image/WebMと新規・更新modeを扱う   | `A:\asbplayer\common\anki\anki.ts:177-221, 488-595`                                           | 「Ankiへ送る」だけでは完成ではない。メディア・field mapping・更新・失敗時の扱いを順番に作る必要がある。 |
| 現在のEnteiにはReact/Tailwind/shadcnがない                          | `Entei/apps/web/package.json:15-29`                                                           | Player Phase開始時にだけ必要なUI基盤を追加し、Homeを移行しない。                                        |
| AstroはReact componentをclient-only islandとして載せられる          | Astro公式 docs: `client:only="react"`                                                         | DOM API前提のvideo・MediaRecorderをSSRから隔離できる。                                                  |
| shadcn/uiはAstroを公式対応し、Astro componentから利用できる         | shadcn公式 Astro template / installation docs                                                 | dialog・slider・sheetなどのaccessibility土台を再実装しなくてよい。                                      |

---

## 3. プロダクト境界

### 3.1 園庭Playerに入れるもの

| 分類                   | 入れる機能                                                                                                                               | 目標Phase |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------: |
| local media            | ローカルvideo/audio、drag & drop、File System Accessによる再接続                                                                         |   P1 / P5 |
| subtitles              | selectable subtitle、track、offset、subtitle list、cue seek、SRT/VTT/ASSからYouTube字幕形式・Netflix IMSC・PGS/TTML/BBJSONまでの複数形式 |   P1 / P5 |
| learning playback      | Normal / Condensed / Auto-pause / Fast-forward / Repeat、rate、keyboard shortcut                                                         |   P1 / P2 |
| mining                 | screenshot、audio clip、WebM clip、range調整、dialog-less mining、history                                                                |   P3 / P5 |
| Anki                   | connection permission、deck/note type/field mapping、新規・update last・specific update、media upload                                    |        P4 |
| settings               | profile、shortcut、subtitle appearance、import/export、resume preference                                                                 |   P2 / P5 |
| annotation             | Yomitan、local/Anki/WaniKani word status、reading、pitch、frequency                                                                      |        P6 |
| analytics for learning | Word Browser、comprehension/statistics、media内の理解度、local-first視聴・没入記録                                                       |        P6 |
| standalone extras      | copy history、SRT export、WebSocket client、online subtitle sources                                                                      |        P7 |

### 3.2 永久に入れないもの — Streaming Video Integration

これは「後で隠す」ではなく、source・dependency・permissionの境界から持ち込まない。

| 除外するもの                                  | 理由                                                                                  |
| --------------------------------------------- | ------------------------------------------------------------------------------------- |
| Chrome / Firefox extension                    | ローカルPlayerだけなら不要。`tabs`、`activeTab`、`tabCapture`などの権限も不要になる。 |
| Netflix / YouTubeなどのsite注入               | 外部サイトのDOM・CSP・仕様変更へ追従する責務を園庭は持たない。                        |
| streaming video自動検出                       | URL・tab・site adapterを扱うため除外する。                                            |
| extension overlay / context menu              | streaming site上へ出すUIなので除外する。                                              |
| streaming録音のre-record                      | local fileのaudio captureとは別の経路なので除外する。                                 |
| streaming screenshotのcrop / delay workaround | tab captureやsite構造に依存するため除外する。                                         |

**含め続けるもの:** ダウンロード済みのYouTube字幕ファイル、WebSocket client、local file向けCondensed playbackはstreaming integrationではない。名前だけで一緒に捨てない。

### 3.3 mining / Ankiの実装順

mining素材とAnki exportの大枠はP3 / P4に残す。ただし、元MVPへ早く安全に到達するための実装順は`docs/ANKI_MINER.md`を正とする。現在はAM-1〜AM-6cがコード完了している。`addNote` / note更新はMining Preview内の明示した`Ankiへ送信`でのみ実行し、実AnkiConnect書込みの残る手動QAは専用test deckで行う。

### 3.4 original Phase 3 — WebTorrent local peer streaming（withdrawn — ED-1で撤去済み）

original proposalのWebTorrent Phaseは、ここでいうP3 Miningとは別の後続Phase。WT-1はbrowser WebRTC peer向けに実装・検証されたが、EizouDendenshi採用により**ED-1で撤去完了**。browser WebTorrentのcode / dependency / testはrepositoryから削除済み。WT-2、browser cache、PWA、production browser QAへは進まない。YouTube / regular BitTorrentはWindows / Termux localhost companionへ移す。詳細な段階とPoC gateは[EizouDendenshi](./EIZOU_DENDENSHI.md)を正とする。

---

## 4. UIとアーキテクチャ方針

### 4.1 UIの責務分け

```text
Astro shell
├── Home（既存。変更しない）
└── /player/
    └── React client-only island
        ├── 園庭 Player feature code
        ├── shadcn/ui（操作とaccessibilityの土台）
        ├── 園庭のOKLCH CSS variables / fonts
        └── browser APIs（video / IndexedDB / File System Access / MediaRecorder）
```

- **shadcn/ui:** Button、Dialog、Sheet、Tabs、Slider、Tooltip、Select、Switch、Scroll Areaなどを使う。
- **園庭:** color、spacing、font、motion、information hierarchyを決める。shadcnのdefault themeをそのまま出さない。
- **Home:** Tailwind migrationをしない。Player feature内から始め、既存Home CSSへのblast radiusを抑える。
- **再利用:** asbplayerの純粋ロジックは、license確認済みの上で参考・移植候補にする。React/MUI画面全体は移植しない。

### 4.2 初期folder案

```text
apps/web/src/
├── pages/player.astro
├── components/player/          # React UI
│   ├── PlayerApp.tsx
│   ├── PlayerViewport.tsx
│   ├── SubtitlePanel.tsx
│   └── ui/                     # shadcn generated components
├── features/player/
│   ├── media-session.ts
│   ├── subtitle-reader.ts
│   ├── playback/
│   ├── mining/
│   ├── anki/
│   └── annotations/
└── styles/player.css
```

最初から独立npm packageにはしない。Player以外で同じcoreを使う実需が出てから切り出す。これはYAGNIを守るため。

---

## 5. Phase P1 — Local Playerの縦切り

### 人間語でいう完成形

**動画を選ぶ → 字幕を選ぶ → 文章を押す → その場面から再生する**が、local fileだけでできる状態。

### 含めるもの

1. `/player/` routeとReact + Tailwind + shadcn/uiの基盤
2. `client:only="react"`でbrowser-only Playerを起動
3. local video/audio file選択、drag & drop
4. object URLの作成・解除。動画を替えた時に古い大きなfileを保持しない
5. SRT / VTT字幕読込。ASSはasbplayerと同じ`ass-compiler` dependencyのlicense・maintenance・Astro compatibilityをP1開始前に確認してから入れる。確認を通せない場合はP5へ送る。
6. selectable subtitle表示、subtitle list、current cue同期、cue click seek
7. play / pause / seek / volume / playback rate
8. 最小keyboard shortcut（play/pause、前後cue、current cue先頭へseek）
9. localStorageで、UI preferenceだけを保存する
10. Player未対応browser / 壊れた字幕 / unsupported formatを、無言で失敗させず画面に出す

### P1では入れないもの

- AnkiConnect・mining・screenshot・audio clip
- Condensed / Auto-pause / Fast-forward / Repeat
- PGS/SUP、TTML/DFXP、WebM clip
- Yomitan / Anki word status / WaniKani / statistics
- Streaming機能全般

### P1のDone条件

| 種別       | 確認                                                                                                                       |
| ---------- | -------------------------------------------------------------------------------------------------------------------------- |
| unit       | SRT/VTT parsing、cue sorting、offset、object URL cleanupをtestする。ASSはdependency確認を通した時だけ同じPhaseへ追加する。 |
| browser    | 実local `.mp4` + `.srt`、`.vtt`でsubtitle click seekを確認する。ASSはdependency確認を通した時だけ同じPhaseへ追加する。     |
| keyboard   | Mouseなしでplay/pause・cue移動・focus移動ができる                                                                          |
| responsive | desktop / tablet / mobileでvideoとsubtitle listが重ならない                                                                |
| safety     | 選んだlocal mediaは外部uploadしない。network requestをDevToolsで確認する                                                   |
| regression | Homeの57 test、Player test、`astro check`、buildがすべて通る                                                               |

### P1 gate

P1を終えても、「機能を増やす」前に実local mediaで以下が通るまでP2へ進まない。

- 30分以上のvideoを読み込み、seekを繰り返しても操作不能にならない
- subtitle fileを差し替えても前のtrackが残らない
- Playerを離れた時にobject URL / event listenerが解放される
- ページrefresh後、media本体を勝手に復元しようとして失敗しない

---

## 6. Phase P2 — 学習再生と設定

### 目標

「字幕の空白を飛ばす」「一文ごとに止める」「一文を繰り返す」が、再生状態を壊さず使える。

### P2.1 — 最初の実装範囲（3モード）

最初はASBの全5 modeを一度に移植しない。Normal / Condensed / Fast-forwardだけを実装し、Auto-pause / RepeatはP2.2以降へ残す。これによりcue終了時のpause / repeat状態機械を初回scopeから外し、字幕のない区間の扱いを先に安定させる。

| mode         | 契約                                                                                                                  |
| ------------ | --------------------------------------------------------------------------------------------------------------------- |
| Normal       | Condensed / Fast-forwardを解除する。既存の手動playback rateへ戻す。                                                   |
| Condensed    | 再生中に次cueまでのgapが**1,000ms超**なら、次cue開始へseekする。pause中、Mine / media capture中、seek中はjumpしない。 |
| Fast-forward | 字幕が表示中または字幕端から600ms以内は**1x**。字幕のないgapでは**3x**。解除時は既存の手動playback rateへ戻す。       |

- CondensedとFast-forwardは排他。片方を有効にするともう片方を解除する。
- Normalは常に選べるリセット状態。Condensed / Fast-forwardを両方OFFにした時もNormalへ戻す。
- mode stateのlocalStorage保存、shortcut、Auto-pause、RepeatはこのP2.1実装には含めない。必要性を実機確認してからP2.2で決める。

### P2.1のDone条件

- Normal / Condensed / Fast-forwardをそれぞれ実media + subtitleで確認する
- Condensedが1,000ms以下のgapをseekしないこと、Fast-forwardが字幕中に必ず1xへ戻ることをunit testで固定する
- Condensed / Fast-forward同時ONを許さない
- Mine / capture中、pause中にCondensedがseekしない
- Fast-forward解除後に既存の手動playback rateへ戻る

> **実装記録（2026-07-28）:** Shadcn Radio Groupをrate Popoverのrate grid下へ追加。Normal / Condensed / Fast-forwardはsession-only stateで、Condensedは1,000ms超の無音gapをseek、Fast-forwardは字幕中/端600ms以内を1x、その他を3xにする。秒の浮動小数誤差を避けるためgap差はmsへ丸めてstrict `>`比較する。unit test 33件、全test / check / buildは通過。実mediaでの操作・spacing QAはYosia確認済み。

**Subtitle Appearance Settings tab implementation record (2026-07-28):** Third horizontal Settings tab "Subtitle" added between "Player" and "Anki Fields" in `PlayerSettingsDialog.tsx`. `SubtitleAppearanceTab` component renders 6 live-previewing controls: font size (Slider 16–48px, step 1, default 18px), text color (`<input type="color">` → oklch), background color (`<input type="color">` → oklch), background opacity (Slider 0–100%, step 1, default 72%), uniform background padding (Slider 0–32px, step 1, default 8px), and vertical bottom position (Slider 0–200px, step 4, default 96px ≈ `var(--entei-space-96)`). All colors are stored/applied as canonical `oklch(...)` strings with alpha inside the parentheses. Native color input only displays hex; its change is converted to OKLCH while preserving the current opacity. The short-lived legacy `oklch(...) / alpha` format is repaired on read. `SubtitleOverlay` applies appearance via inline styles (bottom offset, padding, background-color, font-size, color) without affecting Yomitan text selection, blur mode, controls z-index, or touch handling. Every control change and Reset immediately writes the merged safe preference to existing `entei.player.prefs.v1`; old payloads without appearance fields load safe defaults, invalid/out-of-range values are repaired or clamped, and localStorage failure does not break player. No media, subtitle text, file/path, Blob, or API credential is stored. 3-language i18n labels (en/id/ja) for all controls. `player.css` styled with Entei OKLCH tokens, 44px touch targets, calm form rhythm. Focused component/preference tests cover rendering, live preview, canonical alpha, immediate persistence, rapid sequential updates, reset, and reload restoration. Manual QA: Yosia確認済み（live slider adjustment、color picker/opacity round-trip、vertical position responsiveness）。

### P2.2以降の拡張候補

### 含めるもの

- Normal / Condensed / Auto-pause / Fast-forward / Repeat
- CondensedとFast-forwardの競合解決
- Auto-pauseの開始/終了設定
- subtitle trackごとの対象指定
- subtitle offsetの保存とreset
- custom keyboard shortcutと競合表示
- subtitle text alignment とtrackごとのappearance設定
- settings profile、settings import/exportの土台
- clipboardへcurrent subtitleをcopyする機能

### Resume Playback — local-only 再生位置の継続

未完了のlocal videoを後で再選択した時、同じvideoだけを最後に止めた位置へ**pauseしたまま**静かに戻す。これはnavigation機能ではなくPlayerのpersistence契約であり、Home / Trackerへのroute離脱は保存を試みる契機の一つに過ぎない。

- identityはIMMERSION_TRACKERと同じinstallation-local sample fingerprint（byte size + first 1MiB + last 1MiB + local salt）だけを使う。filenameはdisplay用であり、判定へ使わない。
- `pause`のたび、現在の`currentTime`を直ちにlocal-onlyへ保存する。manual pause、miningなどのPlayer内pauseを区別せず、最後に止まった位置を正とする。
- 再生中は**1分ごと**にcheckpointを保存する。5秒ごとの頻繁な書込みはしない。route離脱、unmount、`pagehide`でもbest-effortで最後のcheckpointを試みるが、browser終了だけに依存しない。
- userが同じfileを再選択した時、fingerprint計算と`loadedmetadata`の両方が完了してから、保存位置がduration内である場合だけseekする。seek後は必ずpauseを維持し、自動再生、toast、resume dialogは出さない。
- `ended`で再生を完了したvideoはresume checkpointを消す。fingerprint不一致、保存位置が無効、別video、media metadata未取得では先頭から開始する。
- subtitle digestの違いはresume判定へ含めない。file path、File System Access handle、media / subtitle Blobは保存しない。

**Done条件**

1. pause後のsame-file再選択で位置を復元し、playを開始しない。
2. 連続再生中は60秒ごとにだけcheckpointを更新する。
3. route離脱 / refresh / `pagehide`で最後のcheckpointをbest-effort保存する。
4. `ended`後、同じfileは先頭から開始する。
5. fingerprint不一致、破損値、duration外position、storage failureでPlayerが起動不能にならない。
6. sample fingerprint計算とmetadata読込のraceをtestし、早いseekや別fileへの誤適用を防ぐ。

### 根拠と注意

asbplayerではCondensedとFast-forwardが競合する（`play-mode-manager.ts:15-16`）。さらにAuto-pause/Repeat/Condensedはcue終了時に相互作用するため、`playback-mode-effects.test.ts:127-256`のように状態遷移をunit testで固定する。

### P2のDone条件

- 5 modeすべてを単独・組み合わせでtestする
- Condensed / Fast-forward同時ONを許さない
- rateをFast-forward解除時に元へ戻す
- keyboard shortcut変更後もbrowser標準shortcutを不用意に奪わない
- localStorage failure / private modeでもPlayerが起動する

---

## 7. Phase P3 — Mining素材と履歴

### 目標

字幕を選んで、カードに入れる文章・静止画・音声を**ローカルで確認**できる。

### 含めるもの

- mining dialog（shadcn Dialog）— AM-4で基盤完成
- selected rangeのslider — AM-4でactive cue範囲のみ対応。arbitrary sentence selectionは将来
- sentence / track / definition / word / source / tagsの編集 — AM-4ではsentenceはread-only。field editingはStage 2以降
- JPEG screenshot capture — AM-2で完了
- browser-native WebM/Opus audio clip生成とpreview — AM-3/AM-4で完了。downloadは未実装
- surrounding subtitles — 未実装
- IndexedDB mining history — 現在は実装済み。successful Anki exportのfilename / range / sentenceだけをlocal IndexedDBへ記録し、`/tracker/` Dashboard（`apps/web/src/components/player/TrackerDashboard.tsx`）の `MiningHistoryPanel` で読む。P6 IMMERSION_TRACKERの記録は実装切替時から新規開始する。旧Historyの削除方針は2026-07-30にユーザー承認済みだが、実装時も新DB初期化成功後に削除対象を示して直前確認を得てから削除する。以後はTracker内の`mining_archive`をRecent miningの簡易listとして維持し、詳細は`/tracker/` page（実装済み）へ分離する。再選択は未実装
- historyから再選択、audio/image download、SRT section export — 未実装

### 先にJPEG + audioを作る理由

MediaRecorderは比較的広く使えるが、`HTMLMediaElement.captureStream()`はbrowser互換性が限定的。P3は壊れにくいJPEG + browser-native lightweight audioを先に通し、WebM **video** clipだけをP5でcapability check付きにする。MP3再encode（asbplayerの`lamejs`相当）は、余計な低速処理を増やすため園庭では実装しない。

### P3のDone条件

- range変更に応じてsentenceとaudioが更新される
- capture失敗がcard dataを壊さず、再試行できる
- history上限を越えた時の削除順をtestする
- local mediaを外部uploadしない

---

## 8. Phase P4 — AnkiConnect

### 目標

Ankiを明示的に許可した人だけが、preview済みのcardをAnkiへ送れる。

### 接続の順番

```text
Player設定を開く
  → version / reachability確認
  → requestPermission（対応時）
  → API keyの要否（必須かどうか）を確認
  → deck / note type / field一覧を読込
  → userがmappingを確認
  → mining dialogでpreview
  → userがExportを押す
  → media upload + note create/update
  → 成功/失敗を明示表示
```

### 含めるもの

- `requestPermission`、`version`、API keyの扱い
- deck / note type / field mapping
- add note、Open in Anki、update last、update specific
- audio / image / WebM media upload
- duplicate許可ポリシー: 新カードはdeck scopeで重複許可（`allowDuplicate: true`, `duplicateScope: 'deck'`, `checkChildren: false`）。Update modeは重複オプションなし
- duplicate・field mismatch・Anki未起動・CORS denialの表示
- failed exportで生成済みmediaを残さないcleanup
- actual Anki profileを使うintegration test（Yosia承認後のみ）

### 安全ルール

- 設定読込はread-onlyでも、export / updateは必ずuserの明示操作からだけ行う
- API keyはログ・URL・exported settingsへ平文で出さない
- production originでは最初にAnkiConnect permission dialogを出す
- `addNote`成功前に「送信済み」と表示しない

### 根拠

asbplayerはexport時にfield mapping・audio/image encoding・新規/更新modeをまとめて扱う（`anki.ts:488-595`）。AnkiConnect側はorigin permissionを先に要求し、API keyが必須かどうかも返す仕様なので、この順番を崩さない。

---

## 9. Phase P5 — 高度なlocal mediaと復元

### 含めるもの

- PGS/SUP image subtitles
- NFIMSC、DFXP/TTML、BBJSON、downloaded YouTube subtitle formats
- WebM clip capture（`MediaRecorder.isTypeSupported()`で検出）
- browser-native lightweight audioをそのまま維持する。MP3再encode preferenceは作らない。
- audio track selection
- File System Access APIによるsession reconnect
- directory / multi-file drag & drop
- advanced subtitle filters、HTML/ruby処理
- settings profile完成、settings import/export完成

### Browser差分の扱い

WebMを「あるはず」と決め打ちしない。利用可能なcodecをruntimeで確認し、無理なbrowserではJPEG + audioへ自然にfall backする。

### P5のDone条件

- 各formatにfixture testを持つ
- PGS worker failureでUIが固まらない
- File System Accessがないbrowserでも通常file pickerへfall backする
- WebM非対応環境では、機能をdisabled理由付きで出す

---

## 10. Phase P6 — 注釈・単語状態・統計

### 含めるもの

- Yomitan APIとの接続、word lookup
- local word status
- Anki card情報からのknown / learning / unknown表示
- WaniKani sync（tokenはlocalだけに保存）
- reading / pitch accent / frequency annotation
- Word Browser
- media内comprehension / statistics
- statistics generationとlarge subtitle collectionの性能対策

視聴・再生速度・Condensed / Fast-forwardを混ぜないlocal-firstの集計契約は、[IMMERSION_TRACKER.md](./IMMERSION_TRACKER.md)を正とする。v1はlocal fileだけを対象にし、video sample fingerprint + subtitle digest、media / subtitle版 / 日別集計、1秒cellを30秒へまとめるi+1 Moments、Mining archive、privacy、IndexedDB deletion境界をこのPhaseで実装する。Tracker ON/OFF切替とRecent miningの簡易listは`/tracker/` Dashboard（`TrackerDashboard.tsx`、PR #3 の Nadeshiko 統合作業で RightPanel History tab が削除され移設済み）に集約し、詳細分析は`/tracker/` page（実装済み）へ分離する。backup / import、WebTorrent tracking、Passive Listeningはdeferred。

### 注意

このPhaseは一番データ量が増える。Playerが読む字幕を毎回全解析しないよう、IndexedDB cacheのversion・invalidate条件・上限を先に設計する。

---

## 11. Phase P7 — standalone parityと仕上げ

### 含めるもの

- WebSocket client（local external control）
- online subtitle source search/download
- copy historyのSRT export、bulk操作
- light/dark preferenceの必要性を再評価
- 全shortcut一覧とcustomization
- full settings profile migration
- asbplayer standalone feature matrixの最終照合
- 1時間以上のlocal media session、large subtitle file、Anki実データでの回帰QA

### parityの判定方法

「機能数が同じ」ではなく、asbplayerの**local website** feature matrixを1項目ずつ `included / intentionally different / not applicable` にする。`streaming-only`だけが`not applicable`として残る状態を目標にする。

---

## 12. asbplayerのコード利用とlicense

- asbplayerはMIT License（`A:\asbplayer\LICENSE.md:1-13`）。
- sourceを直接移植するfileにはMIT copyright / license noticeを残す。
- 園庭全体のMPL-2.0を勝手にMITへ変えない。
- 最初はtestで守られている純粋ロジック（subtitle parse、playback effects、Anki payload）から比較する。
- React/MUIの画面を丸ごとcopyしない。園庭PlayerのUIは新規に組む。

---

## 13. リスクと先回り

| リスク                             | なぜ起きるか                          | 先回り                                                             |
| ---------------------------------- | ------------------------------------- | ------------------------------------------------------------------ |
| large videoでmemoryが増える        | Blob URLやevent listenerが残る        | P1からdisposeをtestし、route離脱時もcleanupする                    |
| browserごとにWebMが違う            | codec/capture APIの支持が均一ではない | P5まで必須にせずfeature detection + fallbackを持つ                 |
| Ankiへ意図せず書き込む             | UIとexport処理が近すぎる              | previewと明示Exportを分離し、success response後だけ完了表示する    |
| custom shortcutがbrowser操作と衝突 | Player shortcutは多い                 | defaultは少数、衝突検出・reset・editable listをP2で入れる          |
| annotation cacheが肥大化する       | 字幕・token・Anki dataは増える        | IndexedDB schema version、上限、clear UI、migration testをP6で持つ |
| Homeの見た目が壊れる               | Tailwind/shadcn導入がglobalへ漏れる   | Player scopeから導入し、Home screenshot regressionをP1 gateにする  |

---

## 14. 実装開始前の確認項目

P1を始める前に、Yosiaが決めるのはこの2点だけでいい。

1. **互換性の意味**
   推奨は「asbplayer local websiteと同じ学習機能を持つが、UIは園庭」。元のMUI画面をpixel単位で再現する必要はない。

2. **P1の最初のmedia fixture**
   権利的に安全な短い `.mp4` + `.srt` / `.vtt` をtest fixtureとして使う。ASSはdependency確認を通した時だけ追加する。実運用mediaはrepositoryへ入れない。

それ以外はP1の実装中に増やさず、Phaseごとのgateで決める。

---

## 15. P1 実装ログ

> **日付:** 2026-07-20
> **状態:** P1 実装完了 + reviewer findings 修正済み + 手動 browser QA 済み

### 実装サマリー

| 項目                      | 状態 | 備考                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| React integration         | ✅   | `@astrojs/react`, `react`, `react-dom`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Tailwind CSS v4           | ✅   | `@tailwindcss/vite` plugin (scoped via `[data-entei-player-root]`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| shadcn/ui                 | ✅   | Button, Dialog (Radix), ScrollArea, Slider, Popover (Radix)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| PlayerLayout.astro        | ✅   | BaseLayout の desktop grid を持たない full-width layout                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Subtitle parser (SRT/VTT) | ✅   | Single `stripTags` helper (duplicate merged)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Subtitle parser (ASS)     | ✅   | `ass-compiler` v0.1.1 (MIT) — dialogue timing + plain text extraction                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Media URL lifecycle       | ✅   | Simplified: `createMediaUrl(file, prevUrl)` returns string, revokes inline                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Keyboard shortcuts        | ✅   | Shared `HTMLMediaElement` ref for both video/audio                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| React PlayerApp           | ✅   | Full i18n (id/ja/en) via `entei:locale-change` CustomEvent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Player preferences        | ✅   | Typed, schema-validated, exception-safe localStorage for volume/rate                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Panel layout persistence  | ✅   | Typed, schema-validated, exception-safe localStorage for desktop panel widths (main/side %); `entei.player.panel-layout.v1` key; no media/subtitle/anki/credential data stored                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Radix Dialog              | ✅   | KeyboardShortcutsHelp uses `@radix-ui/react-dialog`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Unit tests                | ✅   | 872 tests（37 files：既存Home、Player parser / URL lifecycle / preference / locale event / keyboard cue navigation / control-helpers / caption mode、AnkiConnect read-only / lifecycle / screenshot capture / screenshot integration / audio clip / mining preview / mining integration / slider thumb count / mining viewport / subtitle interval / anki export client / anki export integration / background connection / anki-append-panel tests / denchou-scene tests / anki-miner-preferences tests / video-clip tests / media-mode-switch tests / right-panel-resizable tests / panel-layout tests / file-open-integration tests / player-layout-class tests / subtitle-panel-row-mining tests） |

### Reviewer findings 修正状況

| #   | Finding                  | Status | Evidence                                                                                                                                   |
| --- | ------------------------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Stale unmount cleanup    | ✅     | `activeUrlRef` tracks URL; unmount effect revokes it; `createMediaUrl` revokes old inline                                                  |
| 2   | Cue seek for video+audio | ✅     | `sharedMediaRef` synced to active element; `handleCueClick` uses it; `handleTimeUpdate` clears `activeCueId` via `?? null`                 |
| 3   | Volume for video+audio   | ✅     | `useEffect` applies `volume` to `sharedMediaRef` on `[volume, mediaUrl, mediaType]` change                                                 |
| 4   | No raw SVG               | ✅     | All `<svg>` replaced with lucide-react (`Play`, `Pause`, `Music`, `AlertTriangle`, `Keyboard`, `X`, `BookOpen`)                            |
| 5   | SubtitlePanel a11y       | ✅     | scroll時に`matchMedia`を直接確認し、reduced motionでは`instant`。active cueへ`aria-current="true"`                                         |
| 6   | Radix Dialog             | ✅     | `@radix-ui/react-dialog` Dialog with `DialogOverlay`, `DialogContent`, focus trap, Escape, return focus                                    |
| 7   | Duplicate tag stripping  | ✅     | Single `stripTags()` function used by both SRT and VTT parsers                                                                             |
| 8   | Locale i18n              | ✅     | `playerUI` keys in Dictionary (id/ja/en); `entei:locale-change` CustomEvent; PlayerApp listens with cleanup                                |
| 9   | Player preferences       | ✅     | `features/player/preferences.ts` — schema v1, `readPlayerPreferences()`, `writePlayerPreferences()`, exception-safe                        |
| 10  | Loading state            | ✅     | `setIsLoading(true)` before URL creation; only cleared by `handleLoaded`/`handleError`; unsupported files rejected before `createMediaUrl` |
| 11  | Tailwind scope           | ✅     | `@layer base` scoped to `[data-entei-player-root]`; no body reset; no hex/rgb/hsl colors                                                   |

### 導入したパッケージ

```json
{
  "@astrojs/react": "^6.0.1",
  "react": "^19.x",
  "react-dom": "^19.x",
  "tailwindcss": "^4.x",
  "@tailwindcss/vite": "^4.x",
  "@radix-ui/react-dialog": "^1.x",
  "@radix-ui/react-popover": "^1.x",
  "@radix-ui/react-scroll-area": "^1.x",
  "@radix-ui/react-slider": "^1.x",
  "ass-compiler": "0.1.1",
  "class-variance-authority": "^0.7.x",
  "clsx": "^2.x",
  "tailwind-merge": "^3.x",
  "lucide-react": "^1.25.0"
}
```

### ファイル構成

```text
apps/web/src/
├── layouts/PlayerLayout.astro          # BaseLayout grid 不使用
├── pages/player/index.astro            # React client:only island
├── components/player/
│   ├── PlayerApp.tsx                   # Main React — i18n, refs, lifecycle
│   ├── PlayerControls.tsx              # P1.1: Custom control layer (video+audio)
│   ├── MediaPicker.tsx                 # Video/audio file picker
│   ├── SubtitlePicker.tsx              # Subtitle file picker
│   ├── VideoPlayer.tsx                 # Video element (no native controls)
│   ├── SubtitlePanel.tsx               # Scrollable list, aria-current, reduced-motion
│   ├── KeyboardShortcutsHelp.tsx       # Radix Dialog shortcuts help
│   └── ui/
│       ├── button.tsx                  # shadcn Button
│       ├── dialog.tsx                  # shadcn Dialog (Radix)
│       ├── popover.tsx                 # shadcn Popover (Radix)
│       ├── scroll-area.tsx             # shadcn ScrollArea
│       └── slider.tsx                  # shadcn Slider
├── features/player/
│   ├── subtitle-reader.ts              # SRT/VTT/ASS parser (single stripTags + ass-compiler)
│   ├── media-url.ts                    # Object URL lifecycle (simplified API)
│   ├── preferences.ts                  # Typed localStorage (vol/rate, schema v1)
│   ├── panel-layout.ts                 # Desktop panel width persistence (main/side %, schema v1)
│   ├── control-helpers.ts              # P1.1: formatTime, clampSeek, toggleMute, visibility, fullscreen, isControlTarget
│   └── use-keyboard-shortcuts.ts       # Keyboard shortcut hook (excludes control targets)
├── lib/utils.ts                        # cn() utility
├── scripts/locale-switcher.ts          # Dispatches entei:locale-change CustomEvent
├── i18n/
│   ├── types.ts                        # Dictionary type with playerUI keys
│   └── locales/{id,en,ja}.ts           # 3-language player UI copy
└── styles/player.css                   # Tailwind + Player styles (scoped base)
```

### P1 gate 準備

| 種別       | 結果 | コメント                                                                                      |
| ---------- | ---- | --------------------------------------------------------------------------------------------- |
| format     | ✅   | `npm run format:check` pass                                                                   |
| test       | ✅   | 872 tests pass（37 files）                                                                    |
| type       | ✅   | `npm run check` pass (0 errors, 0 warnings, 0 hints)                                          |
| build      | ✅   | `npm run build` pass（3 pages、最終再実行 13.54s）                                            |
| safety     | ✅   | external network uploadなし。AnkiConnectはuser設定のlocalhost endpointへread-only requestのみ |
| regression | ✅   | Home の 57 test すべて pass                                                                   |
| browser    | ✅   | 実 local media での手動確認完了                                                               |
| ASS QA     | ✅   | 実 .ass ファイルでの browser 確認完了                                                         |

### 手動 QA 完了済み（browser gate）

1. ~~`.mp4` + `.srt` / `.vtt` で再生 → 動作確認~~ ✅
2. ~~`.mp3` + `.srt` で audio プレイヤー → 動作確認~~ ✅
3. ~~30分以上の video → 長時間再生安定性~~ ✅
4. ~~Subtitle file 差し替え → 前の track が残らないか~~ ✅
5. ~~Player 離脱 → object URL が解放されるか~~ ✅
6. ~~Page refresh → media 本体を復元しないか~~ ✅
7. ~~`prefers-reduced-motion` → scroll が即座に実行されるか~~ ✅
8. ~~800px 未満 → single column レイアウト確認~~ ✅
9. ~~locale selector 切り替え → React UI のテキストが切り替わるか~~ ✅
10. ~~44px touch target → ボタンのタップサイズ確認~~ ✅
11. ~~media metadata読込中 → video/audio skeletonとreduced-motion時の静止状態を確認~~ ✅
12. ~~shortcut Dialog → focus trap、Escapeで閉じる、triggerへfocusが戻るか~~ ✅
13. ~~**mobile portrait** → videoがTopBarの下でedge-to-edge表示; picker/subtitle panelはgutter付き。共通navigation実装後はfloating bottom Dockもsafe areaを避けて表示され、contentを覆わない~~ ✅
14. ~~**mobile landscape** (955×400 emulation) → TopBar/footer/picker/subtitle/**floating bottom Dock**非表示; videoが100vw×100dvh表示; portraitに戻すと全要素復帰~~ ✅
15. ~~**long filename** → 長いmedia/subtitleファイル名でhorizontal scrollが発生しない; labelがellipsis表示; button title属性で全名を確認可能~~ ✅
16. ~~**Mineボタン** → active cueなしでdisabled; video/audioで表示; クリックでPlayer pause~~ ✅
17. ~~**Mining Preview** → sentence/source/screenshot/audioが正しく表示; Cancelでsnapshot timeへseek+pause~~ ✅
18. ~~**Range slider** → 0.1秒stepで動作; Update materialsで明示的re-record; 無効rangeでdisabled~~ ✅
19. ~~**Mining Preview 音声** → Play/Pauseがvisible Playerに影響しない; duration fallback表示~~ ✅
20. ~~**Range zoom** → Mine開始時に選択範囲周辺へviewport自動focus; ZoomIn/ZoomOut 44px buttonで半減/倍増; 選択範囲は不変; capture/update中はdisabled~~ ✅
21. ~~**Update materials** → Range変更後のexplicit button動作; sentence/source/screenshot/audio全て更新; definition/word/tagsは保持; unmapped fieldはskip; visible video seek→capture→restore~~ ✅

---

## 16. P1.1 Custom Control Layer

> **決定日:** 2026-07-21
> **状態:** code implementation complete + reviewer APPROVE + 手動 browser QA 済み
> **目的:** browser native controlsを、園庭のlocal-first Player UIへ置き換える。P2の学習playback modeは含めない。

### 16.1 境界

| 含める                                                                     | 今回は含めない                                       |
| -------------------------------------------------------------------------- | ---------------------------------------------------- |
| video/audioの再生・pause、seek、現在/総時間、mute/volume、rate、fullscreen | Condensed / Auto-pause / Fast-forward / Repeat（P2） |
| `Timeline`による字幕panelのshow/hide                                       | video上の字幕overlay（将来設計）                     |
| `Settings`からの字幕差し替え・shortcut参照                                 | Anki、mining、streaming integration                  |
| desktopのcontrol auto-hide、touch/keyboardでの再表示                       | Picture-in-Picture、casting、download menu           |

native `<video controls>`は撤去する。browserが描くcontrol UIをCSSで装飾することは対象にしない。

### 16.2 レイアウト契約

```text
┌ media file name ────────────────────────── [Timeline] [Settings] ┐
│                                                                    │
│                               media                                │
│                                                                    │
│ ─────────────────────── seek timeline ────────────────────────── │
│ [Play/Pause]  04:33 / 48:04              [Volume] [Gauge] [Full] │
└──────────────────────────────────────────────────────────────────┘
```

- 左上: 選択中media名。overflowはellipsis、full nameは`title`で参照可能にする。
- 右上: `Timeline`は`entei-subtitle-panel`の表示を切替える。desktopで隠した時は空白columnを残さずmedia areaを拡幅する。`Settings`はshortcut一覧を表示する。字幕未読込時はSubtitlePanel empty stateの「字幕を選択」buttonから字幕fileを選ぶ。Timelineは無効化せず、empty panelを表示できる。
- 下端: custom seek Slider。pointer/keyboard操作で現在位置を更新し、現在時間とmetadata由来の総時間をtabular numeralで表示する。
- 右下: `Volume2`/`VolumeX`でmute toggle。desktopはhover/focusでvolume Sliderを表示し、touchではicon activationでSliderを開く。`Gauge`は既存shortcut/preferenceと同じ0.25 / 0.5 / 0.75 / 1 / 1.25 / 1.5 / 1.75 / 2xのrate popover。`Maximize2`/`Minimize2`は実fullscreen stateを表す。
- mobile portraitはcontrol layerをvideo内に重ねるが、字幕panelは動画下のまま。共通navigation実装後はfloating bottom Dockがsafe areaを避けて表示される。short-height landscapeは既存immersive規則を維持し、字幕panel toggleとfloating bottom Dockは表示しない。詳細は[`NAVIGATION_BAR.md`](./NAVIGATION_BAR.md)を正とする。

### 16.3 interactionとaccessibility

- pointerが2.5秒動かなければcontrol layerだけをfade-outする（reduced motionでは即時）。touch/mobileでもdesktopと同じタイミングでauto-hideする。hidden時は`pointer-events: none`も同時に付け、video clickを妨げない。paused、pointer hover、touch、keyboard focus、error時は隠さない。`ended`ではtimerを解除してcontrolsを即表示する。opacity/transformだけをanimateし、reduced motionでは即時に切替える。
- **touch/mobile bare surface tap = control visibility toggle。** hidden → show, shown → hide。play/pause toggleは行わない。controls non-visible中にsurface tapでreavealし、visibleなPause buttonでpauseする。paused時もcontrolsは表示状態を維持（unless userがtapでhide）。desktop bare surface clickではcontrol reveal + play/pause toggle。`surfaceClickEffect(isTouchDevice, isVisible)`でpolicyを分岐する。
- control button/Slider操作はevent propagationを止め、意図しないtoggleを防ぐ。window shortcut側も`button`、`role="button"`、`role="slider"`を対象外にし、Space/Enterでcontrolを操作した時にplay/pauseを二重発火させない。
- すべてLucide named importを使う: `Timeline`、`Settings`、`Play`、`Pause`、`Volume2`、`VolumeX`、`Gauge`、`Maximize2`、`Minimize2`。個別importなのでunused iconをbundleへ入れない。
- buttonは44px以上、`type="button"`、localeごとの`aria-label`を持つ。toggleには`aria-pressed` / `aria-expanded`を使う。PopoverはRadixのfocus管理を使う。Settings内のshortcut参照はinline listであり、既存Radix DialogをPopover内へネストしない。
- `requestFullscreen()`はbutton activation内でだけ呼び、`fullscreenchange`で`Minimize2`へ同期する。request failureはinline feedbackで伝え、browserのEsc/F11によるexitも正しく反映する。

### 16.4 実装構造

| 部品                     | 責務                                                                                                                                               |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VideoPlayer`            | native `controls`を外す。wrapper refとmedia eventを上位へ渡す。                                                                                    |
| `PlayerControls`（新規） | video/audio共通のcontrol layer。time、seek、volume、rate、fullscreenを扱う。`isPlaying`をpropで受け、visibility timer/stateはcomponent内で閉じる。 |
| `PlayerApp`              | media/playback stateの唯一の所有者。subtitle panel visibilityとlayout classを管理する。                                                            |
| Radix Popover（追加）    | Settings、volume、rateのkeyboard-safe popover。packageは実装時にnpmで追加する。                                                                    |
| `playerUI` dictionaries  | 追加ラベルをid/ja/enで同時に定義する。                                                                                                             |

audioも同じ`PlayerControls`を使う。video専用はfullscreenとpointer上のplay/pauseだけで、audioにnative UIを残さない。

### 16.5 完了条件

| 検証           | 合格条件                                                                                                                                                 |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| unit           | time format、seek clamp、rate/mute/control visibility、fullscreen state helper、controlへfocusしたSpace/Enterがglobal shortcutを発火しないことをtestする |
| build          | format / test / check / static buildがpass                                                                                                               |
| desktop manual | playback、seek、volume hover/focus、rate、subtitle toggle、settings、fullscreen enter/exit、keyboard shortcutを確認                                      |
| mobile manual  | portrait controls/touch、landscape immersive、no horizontal overflow、字幕panel非overlayを確認                                                           |
| a11y manual    | Tab順、Slider keyboard操作、focus-visible、popover Escape/return focus、reduced-motionを確認                                                             |
| privacy        | local Blob URL以外へmedia/metadataを送らない。panel layoutは2つのpercentage数値のみ保存（media/subtitle/anki/credential dataなし）                       |

### P1.1 実装状況

| 部品                              | 状態 | 備考                                                                                                                                    |
| --------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `PlayerControls` (新規)           | ✅   | video/audio共通のcustom control layer                                                                                                   |
| `VideoPlayer` controls撤去        | ✅   | native `controls`属性削除、custom layerに置換                                                                                           |
| `PlayerApp` subtitle panel toggle | ✅   | `isSubtitlePanelVisible` + layout class (`--no-panel`)                                                                                  |
| Radix Popover (追加)              | ✅   | `@radix-ui/react-popover` Settings/rate popover用                                                                                       |
| `control-helpers.ts` (新規)       | ✅   | formatTime, clampSeek, toggleMute, nextControlsVisibility, isFullscreenAvailable, isDocumentFullscreen, isControlTarget, PLAYBACK_RATES |
| `isControlTarget` keyboard guard  | ✅   | button/slider/switch/role=button等をglobal shortcut対象外に                                                                             |
| i18n playerUI追加                 | ✅   | 22 new keys in id/ja/en (control labels, aria, fullscreen, etc.)                                                                        |
| Control layer CSS                 | ✅   | Gradient overlays, visibility, seek/volume/rate/fullscreen, landscape immersive                                                         |
| No-panel layout                   | ✅   | `.entei-player-layout--no-panel` hides subtitle panel grid column                                                                       |
| Reduced motion                    | ✅   | Transition: none on controls/volume popup; skeleton frozen                                                                              |
| Landscape immersive               | ✅   | Custom controls render inside fullscreen surface                                                                                        |
| Unit tests                        | ✅   | 35 new tests in `control-helpers.test.ts` (format, seek, mute, visibility, fullscreen, control target, rate)                            |
| Verification                      | ✅   | format ✅ / test ✅ (176) / check ✅ (0/0/0) / build ✅（3 pages、最終再実行 13.33s）/ reviewer ✅                                      |

### P1.1 Reviewer Fixes (post-audit)

| Item                           | 状態 | 内容                                                                                                                                                                                   |
| ------------------------------ | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1 media listener reattachment | ✅   | `mediaKey` prop (media URL) added to PlayerControls; listener effect depends on it so listeners reattach on video↔audio switch or new file; `currentTime`/`duration` reset immediately |
| P2 cue click reveals controls  | ✅   | `PlayerControlsHandle` exposed via `forwardRef`/`useImperativeHandle`; `handleCueClick` calls `controlsHandleRef.current?.show()`                                                      |
| P3 ArrowLeft/Right documented  | ✅   | Source comment explains intentional direction-aware behavior: invalid cue → first (Left) / last (Right)                                                                                |

### P1.1 手動 QA 完了済み（browser gate）

1. ~~playback/seek/volume hover→reveal/rate/subtitle toggle → desktop~~ ✅
2. ~~Settings Modal → shortcut一覧。字幕未読込時はSubtitlePanel empty stateの「字幕を選択」button、読込後はtoolbarのFolderOpenDotから字幕を差し替え~~ ✅
3. ~~fullscreen enter/exit (Esc/F11) → icon sync (Maximize2↔Minimize2)~~ ✅
4. ~~keyboard shortcut → Space/Enter on Slider/ボタンでplay/pause二重発火なし~~ ✅
5. ~~portrait controls → video内に重ね表示、subtitle panelは動画下~~ ✅
6. ~~landscape immersive (955×400) → controls visible、subtitle panel非表示、Timeline button非表示~~ ✅
7. ~~subtitle empty state → 「字幕を選択」でSRT / VTT / ASSを選べ、読込後はcue listだけを表示~~ ✅
8. ~~reduced motion → controls fade即時切替、skeleton静止~~ ✅

---

## 17. asbplayer Local File Format Parity Plan

> **決定日:** 2026-07-21
> **状態:** P1.2 code implementation complete + manual browser QA 済み
> **目的:** `app.asbplayer.dev`と同じlocal fileの受け入れ範囲・subtitle readerを園庭へ移植する。Streaming Video Integrationとbrowser内FFmpeg変換は含めない。

### 17.1 先に確定した事実

asbplayer自身はlocal fileをBlob URLとしてnative `<video>`へ渡している（`A:\asbplayer\common\app\components\VideoPlayer.tsx:1912-1920`）。MKVを独自decoderやFFmpegで変換しているわけではない。

| browser / container   | asbplayer公式compatibility             | 園庭の扱い                                                          |
| --------------------- | -------------------------------------- | ------------------------------------------------------------------- |
| Chromium + MP4        | ✓                                      | parity対象                                                          |
| Chromium + MKV        | ✓                                      | parity対象。direct Blob playbackを試す                              |
| Chromium + H.265/HEVC | modern GPU + hardware acceleration時 ✓ | direct Blob playbackを試す。software decodeを約束しない             |
| Firefox + MKV         | 記載なし                               | ファイルは選択可能にするが、native playback failureを正直に表示する |
| AC3 / DTS             | 記載なし                               | codec非対応として扱う。変換はしない                                 |

これは「ファイル拡張子を受け入れる」と「browserがcontainer内codecをdecodeできる」を分ける契約。`canPlayType()`は選択前の補助ヒントに留め、実際の`loadedmetadata` / `error`を最終判定にする。

### 17.2 asbplayerのfile type matrix

asbplayerの実コード`A:\asbplayer\common\app\components\App.tsx:111-130`をsource of truthとする。

| 種別                  | extension                                                        | 園庭のstage |
| --------------------- | ---------------------------------------------------------------- | ----------- |
| video                 | `.mkv`, `.mp4`, `.m4v`, `.avi`, `.webm`                          | P1.2        |
| audio                 | `.mp3`, `.m4a`, `.aac`, `.flac`, `.ogg`, `.wav`, `.opus`, `.m4b` | P1.2        |
| basic text subtitle   | `.srt`, `.ass`, `.vtt`, `.nfvtt`                                 | P1.3a       |
| platform XML subtitle | `.ytxml`, `.ytsrv3`, `.dfxp`, `.ttml2`, `.nfimsc`, `.bbjson`     | P1.3b       |
| image subtitle        | `.sup` (PGS)                                                     | P1.4        |

園庭の現在P1はvideo `.mp4/.webm/.ogv/.ogg/.mkv`、audio `.mp3/.wav/.ogg/.flac/.aac/.m4a`、subtitle `.srt/.vtt`だけ。これはasbplayerと同一ではないため、P1.2-P1.4で追いつける。

### 17.3 P1.2 — Media admission parity

**目的:** asbplayerと同じfile picker / drag-and-drop extension matrixを持ち、Chromiumでdirect MKV playbackを妨げない。

- `media-url.ts`のvideo/audio extension tableと`accept`を17.2へ統一する。MIME typeだけで拒否しない。
- local `File → Blob URL → native media element`経路を維持する。media本体・path・Blob URLをstorageやnetworkへ出さない。
- unsupported extension、native decode failure、metadata failureを別々のlocalized messageで表示する。
- `.mkv`/`.avi`を「全browserで再生できる」とは表示しない。Chromiumのsupported codecなら再生し、非対応codecはnative failureを表示する。
- test: video/audio extension全件、unknown extension、MIMEなしFile、Blob URL cleanup、video→audio→video切替を守る。

**P1.2 Done:** Windows ChromiumでH.264/AAC MKV、MP4、WebM、各audio extensionのselection/playback試験を実施。Firefox / mobileは対応codecに依存することをQA matrixへ記録する。

**P1.2 implementation record (2026-07-21):** code implementation complete. `media-url.ts` now uses typed, case-insensitive video/audio extension sets and derives the picker accept list from them. It preserves existing Entei extensions while adding asbplayer's `.m4v/.avi/.opus/.m4b`; rejected files exit before Blob URL creation. Native video/audio failures map to owner-controlled id/ja/en labels rather than browser `MediaError.message`. 225 automated tests, `astro check` 0 diagnostics, and static build 3 pages passed. Actual MKV/AVI/audio browser QA: Yosia確認済み（2026-08-19）。

### 17.4 P1.3a — Text subtitle parity

**対象:** `.srt/.subrip`, `.vtt/.nfvtt`, `.ass`。

- asbplayerの`SubtitleReader`（`subtitle-reader.ts:165-251`）を、園庭の`SubtitleCue` modelと既存cue panelへ移植する。
- SRTはnumeric timestamp、VTT/NFVTTはcue orderingとclass除去、ASSはdialogue timingと`\\N` linebreakを再現する。
- asbplayer依存の`@qgustavor/srt-parser`、`videojs-vtt.js`、`ass-compiler`は、実装開始時にlicense/versionを確認してnpm経由で追加する。package versionを手編集しない。
- textはDOMへunsafe HTMLとして渡さない。現在のplain text panel契約を維持し、HTML/ruby表示はP6 annotationまで広げない。

**P1.3a implementation record (2026-07-21):** ASS text subtitle parsing implemented. `ass-compiler` v0.1.1 (MIT license, author Zhenye Wei) installed via npm workspace. `subtitle-reader.ts` extended: `detectFormat` recognizes `[Script Info]` header; `parseASS` compiles dialogue timing, extracts plain text from `slices[].fragments[].text`, strips override tags (`{\...}`), normalizes `\\N`/`\\n` linebreaks to spaces, and applies shared whitespace/tag normalization. `SUBTITLE_EXTENSIONS` and `SUBTITLE_ACCEPT` in `media-url.ts` include `.ass` (case-insensitive). Compiler failures and malformed dialogue are caught and returned as `SubtitleParseResult.errors`. 246 automated tests (including 12 ASS-specific tests for timing, linebreaks, tag stripping, sort/id reassign, malformed input, `SUBTITLE_ACCEPT`, and direct `isSubtitleFile`/MIME assertions for ASS), `astro check` 0 diagnostics, and static build 3 pages passed. **Not implemented:** ASS visual typesetting (position/color/outline/shadow/karaoke/border), NFVTT/XML/PGS formats. Actual browser `.ass` file QA: Yosia確認済み（2026-08-19）。

**P1.3a.1 implementation record (2026-07-21):** Selectable subtitle overlay over video implemented. `SubtitleOverlay` component renders active subtitle as normal DOM text inside `.entei-player-surface` with `data-entei-subtitle-overlay` attribute, `user-select: text`, and `pointer-events: auto` — compatible with user-installed Yomitan text scanner. PlayerApp surface click handler ignores events inside `[data-entei-subtitle-overlay]`, preserving document-level event propagation for content scripts. `findActiveCue(cues, time)` extracted as single source of truth for active-cue derivation (inclusive start, exclusive end); used by both `handleTimeUpdate` and the overlay. Overlay uses OKLCH token contrast (semi-transparent black background, white text), positioned bottom-center above controls (z-index 15; controls layer is z-index 10 with `pointer-events:none` container so overlay receives hover/tap/selection). 11 unit tests for `findActiveCue` covering boundary conditions, overlap behavior, and edge cases. 270 total tests, `astro check` 0 diagnostics, build 3 pages passed. **Not implemented:** P6 word-status/dictionary integration, dictionary popup rendering, Anki mining. **Manual QA:** Yosia確認済み（desktop Yomitan scan/selection, touch text selection, fullscreen/landscape overlay）。

**P1.3a.2 implementation record (2026-07-21):** Caption display modes implemented. `CaptionDisplayMode` union type (`'visible' | 'blurred' | 'hidden'`) and `nextCaptionDisplayMode` pure transition function added to `control-helpers.ts`. `SubtitleOverlay` extended to accept `displayMode` — `hidden` renders no DOM, `blurred` applies CSS `filter: blur(6px)` and reveals on hover/tap. `SubtitleControls` cycle button added to top-right (left of Timeline): `ClosedCaption` (visible) → `Captions` (blurred) → `CaptionsOff` (hidden). Desktop: pointer hover reveals overlay text, pointer leave starts 1s restore timer; timer cancelled on re-entry. Mobile: tap blurred overlay pauses media + reveals text + shows controls; blur stays removed while paused; playback resume restores blur immediately. `SubtitleOverlay` filters pointer enter/leave by `event.pointerType === 'mouse'` via `shouldTriggerBlurHover()` — touch/pen events never schedule the 1s restore timer, preventing premature re-blur on mobile. Re-blur uses `isPlaybackResume(wasPlaying, isPlaying)` transition detection — only fires on actual false→true isPlaying transition (user-initiated resume), not during the render where isPlaying is still true after a touch-tap pause. `handleSurfaceClick` continues to ignore `[data-entei-subtitle-overlay]` targets. PlayerApp manages `captionDisplayMode` state and `isOverlayRevealed` with timer cleanup on unmount/mode change. Three locale dictionaries (id/ja/en) extended with `captionModeVisible`/`captionModeBlurred`/`captionModeHidden`. CSS: `.entei-subtitle-overlay--blurred .entei-subtitle-overlay-text` uses `filter: blur(6px)`, revealed state clears filter via `[data-overlay-revealed]` attribute. `prefers-reduced-motion`: blur state changes are instant (no animation). 16 new tests (transition cycle, constant value, pointer-type policy, playback resume detection). 278 total tests, `astro check` 0 diagnostics, build 3 pages passed. **Manual QA:** Yosia確認済み（blurred/revealed text scan, mobile tap-to-reveal, fullscreen overlay, cycle button）。

**P1.3a.3 implementation record (2026-07-21):** Caption display mode persisted to localStorage via existing `entei.player.prefs.v1` schema. `PlayerPreferences` interface extended with `captionDisplayMode: CaptionDisplayMode` field. Schema version retained at v1 — `captionDisplayMode` is optional in persisted JSON for backwards compatibility; old v1 payloads without the field read as `'visible'`; invalid values also fall back to `'visible'`. `PlayerApp` initializes `captionDisplayMode` from `readPlayerPreferences()` at mount. `handleCycleCaptionMode` writes updated mode together with current volume/rate inside the `setCaptionDisplayMode` functional updater, avoiding stale closures. Volume/rate handlers also preserve the current caption mode when writing. Exception-safe: unavailable/throwing localStorage and corrupted JSON return defaults. 10 new tests (defaults, old v1 payload, each valid mode, invalid mode fallback, corrupt/throwing storage, write payload key assertion, no media data). 288 total tests, `astro check` 0 diagnostics, build 3 pages passed. **Manual QA:** Yosia確認済み（mode persistence, reload restoration, old preference fallback）。

**Subtitle selection relocation (2026-07-21):** Moved subtitle file picker from Settings popover into SubtitlePanel. When no subtitles loaded: empty state includes actionable "Choose Subtitles" button. When subtitles loaded: compact "Change" picker in panel header. Removed SubtitlePicker and status dot from Settings popover (Settings retains keyboard shortcut reference only). SubtitlePanel accepts `onSubtitleSelect`, `subtitleAccept`, `chooseSubtitleLabel`, `changeSubtitleLabel` props. i18n: added `changeSubtitle` key (en: "Change", id: "Ganti", ja: "変更"). PlayerControls no longer receives `hasSubtitles` or `onSubtitleSelect` props. **Manual QA:** Yosia確認済み（empty state button, change button, Settings popover）。

**P1 same-start cue merge maintenance fix (2026-07-25):** Two subtitle bugs fixed. (1) `normalizeCues()` added — adjacent source cues sharing the exact same start time are merged into one cue, preserving source order, joining nonempty text with a single space, ending at max(end). This fixes exporter-created `<br>`/multi-cue splits where two lines at the same displayed time (e.g. `お母さん 来てたんだ。` + `ああ…。` at 02:30) produced separate cues, but `findActiveCue()` only returned the first. Applied to all three parsers (SRT/VTT/ASS) after sort. Sort changed from `start || end` to `start` only, preserving source order for equal-start inputs. (2) Literal `<br>`, `<br/>`, `<br />` in SRT/VTT now normalized to a single space BEFORE generic HTML tag stripping, preventing words from gluing together. `stripTags()` now applies `<br>` normalization first (case-insensitive). ASS `\\N`/`\\n` handling unaffected (separate normalizer runs before `stripTags`). 19 new tests (same-start merge × 9, `<br>` normalization × 8, findActiveCue merged text, three-cue merge). 713 total tests, `astro check` 0 diagnostics, build 3 pages passed. **P1.3b/P1.4 deferred** at this gate: XML/platform subtitles and PGS/SUP image subtitles removed from immediate roadmap (see sections 17.5/17.6 for rationale). **Manual QA:** Yosia確認済み（merged cue text in panel and overlay for same-start SRT/VTT）。

**Desktop immersive layout (2026-07-22):** When media is loaded on desktop (≥1024px), `entei-player-immersive` class is applied to `<html>` via `useEffect` + `matchMedia`. CSS hides TopBar/SiteFooter, removes main padding, fills `100dvh`, and removes gap between video and panel. The active two-column grid explicitly places media at `minmax(0, 1fr)` / column 1 and SubtitlePanel at `380px` / column 2; when the panel is hidden, media spans the only column. The full-height chain is `media-area → surface → video-wrapper → video`, with `object-fit: contain`, so controls reach the viewport bottom without cropping the source. SubtitlePanel fills viewport height with independent scroll. Empty picker state remains normal. Cleans up on unmount/no media. Mobile portrait and short-height landscape unaffected. **Manual QA:** Yosia確認済み（desktop viewport fill, panel scroll, no blank footer, fullscreen/overlay）。

### 17.5 P1.3b — XML / platform subtitle parity（deferred）

> **判定:** 2026-07-25 P1 same-start cue merge完了時にdeferred。P1.3bとP1.4は現在のプロダクト範囲から外す。
> **理由:** XML/platform形式（`.ytxml`, `.ytsrv3`, `.dfxp`, `.ttml2`, `.nfimsc`, `.bbjson`）はasbplayerのstreaming ecosystemに依存する形式であり、local file-only Playerの範囲では使用頻度が極めて低い。PGS/SUP（P1.4）は画像字幕であり、text-selectableでもYomitan-scannableでもない。両者とも将来の yt-dlp によるlocal file acquisitionとの組み合わせで再評価する。

**対象:** `.ytxml`, `.ytsrv3`, `.dfxp`, `.ttml2`, `.nfimsc`, `.bbjson`。

- asbplayerのparser分岐（`subtitle-reader.ts:253-430`）をformat単位で移植する。
- `fast-xml-parser` path（YouTube系）とDOMParser path（DFXP/TTML）、Netflix IMSCのtick-rate / ruby token dataを分ける。
- malformed XML / JSONはcueを半端に作らず、file名とformatを含むlocalized errorへ落とす。
- formatごとのfixtureとtimestamp / linebreak / overlapping cue testを追加する。

**将来の再評価条件:** browser-only Playerではyt-dlpを直接呼び出せない。yt-dlpとの連携にはlocal companion / desktop boundaryが必要。具体的なWindows x64 / Android Termux arm64 companionの設計・PoC gateは[EizouDendenshi](./EIZOU_DENDENSHI.md)を正とする。このacquisition pathが確立された時に、対応するsubtitle形式の実装を再開する。

### 17.6 P1.4 — PGS/SUP image subtitle parity（deferred）

> **判定:** 2026-07-25 P1 same-start cue merge完了時にdeferred。PGS image cuesはtext-selectableではなく、Yomitan text scannerのscan対象にもならないため、local text-focused Playerの範囲では実装しない。
> **理由:** PGS/SUPは画像字幕。EnteiのPlayerはtext-selectable subtitle + Yomitan overlay scanを主目的としており、画像字幕はこのuse-caseに合致しない。将来のyt-dlp acquisitionとの組み合わせで再評価する。

**対象:** `.sup`のみ。

- asbplayerと同様に`pgs-parser`をWorker内で実行し、`File.stream()`と`OffscreenCanvas`でPNG image cueへ変換する（`pgs-parser-worker.ts:3-55`）。main threadで大きなPGSをdecodeしない。
- `SubtitleCue`をtext/image unionへ広げる。現在の字幕panelではimage cueをtimeline itemとして表示するが、video overlay字幕は今回追加しない。
- `OffscreenCanvas` / transferable streamがないbrowserは、file全体を黙って読むfallbackを作らず、対応不可を明示する。
- Worker terminate、Blob / data URL cleanup、large file cancellationをtest / manual QAする。

### 17.7 恒久除外と将来候補

| 項目                                     | 判定     | 理由                                                                       |
| ---------------------------------------- | -------- | -------------------------------------------------------------------------- |
| Streaming Video Integration              | 恒久除外 | 園庭のscope外                                                              |
| browser内MKV reencode / FFmpeg           | 今回除外 | asbplayer現行Webの実装でもなく、大容量WASMとmemory costが別featureになる   |
| MKV内部subtitle track extraction         | 今回除外 | asbplayer release noteでもfuture work。external `.sup` supportと混同しない |
| browser extension / native player helper | 恒久除外 | local web Playerの独立性を壊す                                             |

DenChouのmulti-scene card向けHTML wrapperは、字幕format parityや複数profileではなく、Mining / Anki export拡張として別管理する。code-side自動固定wrapper / payload wrapping / testsは実装済み。詳細は[DENCHOU_SCENES.md](./DENCHOU_SCENES.md)を参照。無音WebM Video Clipは[VIDEO_CLIP.md](./VIDEO_CLIP.md)で実装済み（Image/Video ToggleGroup、自動JPEG/WebMキャプチャ）。

### 17.8 移植とlicenseの契約

asbplayerはMIT（`A:\asbplayer\LICENSE.md:1-13`）。純粋parser codeを直接移植する場合は、該当fileにMIT copyright / permission noticeを残す。園庭全体のMPL-2.0を置換しない。

### 17.9 実装順とgate

1. **P1.2:** media extension parity + native capability/error contract
2. **P1.3a:** SRT/VTT/ASS text parity
3. **P1.3b:** XML / platform subtitle parity
4. **P1.4:** PGS/SUP Worker image subtitle parity
5. 各stageでparser unit test、actual file browser QA、Home regression、code reviewer APPROVEを通す

---

## 18. 次のアクション

1. P1.3b / P1.4はdeferred — 現在のプロダクト範囲外。将来のyt-dlp acquisition path確立時に再開。
2. P1 same-start cue merge maintenance fix完了（713 tests）。次のgate通過後にP2実装を明示承認した時だけ学習再生modeと設定へ進む。
3. P1の残るformat QA（SRT/VTT/ASS + cue merge確認）をbrowser gateで実施する。

---

## 19. HEVC H.265 再生制限

> **追加日:** 2026-08-18
> **対象:** apps/web/src/features/player/hevc-detect.ts、PlayerApp.tsx、MagnetInput.tsx

HEVC (H.265) 動画は、Thorium（Chromium fork）とSafariのみブラウザ再生が可能。標準の Chrome / Firefox / Edge は再生できない。

### 実装内容

- **hevc-detect.ts**: ファイル名からHEVCを検出（x265|hevc|h.265 case-insensitive）、MediaSource.isTypeSupported でブラウザのHEVC対応を確認。
- **PlayerApp（ローカル動画）**: ファイル選択時にHEVC検出 → 非対応ブラウザならToast表示 + 再生せずファイル選択画面を維持。
- **MagnetInput（トレント）**: ファイル選択時（「選択して再生」ボタン押下）にHEVC検出 → 非対応ブラウザならToast表示 + DLせず選択画面を維持。
- **i18n**: id / en / ja の3言語でToastメッセージ playerUI.hevcUnsupported を追加。

### 非対応ブラウザでの挙動

1. ユーザーがHEVC動画ファイルを選択
2. isHEVC(filename) が 	rue を返す
3. isHEVCSupported() が alse を返す（標準Chrome等）
4. Toast「H.265 (HEVC) video playback is not supported. Try using the Thorium browser.」を表示
5. プレイヤーに渡さず、ファイル選択画面のまま維持

### 対応ブラウザでの挙動

Thorium / Safari では isHEVCSupported() が 	rue を返し、通常通り再生。

---

## 20. Magnet モーダル ローディング重複削除

> **追加日:** 2026-08-19
> **対象:** MagnetInput.tsx

Magnet モーダル（Buka Streaming Torrent）で、メタデータ取得中にローディングアニメーションが2つ表示される問題。

### 問題
1. ntei-magnet-table-wrap 内の TypewriterLoading（メタデータ確認中）
2. 下部ボタン内の TypewriterLoading（Mulai unduh / Pilih and putar）

これらが同時に表示され、視覚的に重複する。

### 修正方針
- ntei-magnet-table-wrap 内の TypewriterLoading を削除
- ボタン内の TypewriterLoading は維持（操作フィードバックとして有効）

---

## 21. MKV 日本語音声トラック処理

> **追加日:** 2026-08-19
> **更新:** 2026-08-21
> **対象:** companion (Go), Player (React)
> **状態:** 設計確定。未実装。

### 背景

MKVファイルに複数の音声トラック（例: 日本語AC-3 + 英語AAC）が含まれる場合、ChromeはMKV Headerの`Default`フラグが`1`のトラックを自動選択する。 fansub MKVでは英語側に`Default=1`が設定されていることが多く、日本語を再生するためには何らかの対策が必要。

### 試行したアプローチと却下理由

| # | アプローチ | 結果 | 却下理由 |
|---|---|---|---|
| 1 | `audioTracks` API（Web側JS） | 失敗 | Chrome 151ではデフォルト無効（flag裏）。有効にしてもMKV内の音声トラックを列挙しない |
| 2 | EBML Header Default flag書き換え（Go） | 失敗 | 8-byte VINT Segment sizeに対応できず、手作業EBMLパーサーの実装が複雑すぎる |
| 3 | mkvgo ライブラリ（Go） | 失敗 | truncated data（torrent reader）での解析が不安定 |
| 4 | ffmpeg pipe（2MB probe） | 失敗 | ffmpeg matroska demuxerはpipe入力でAttachment読み込み後にストリーム情報を出力。2MBでは不足 |
| 5 | ffmpeg段階的probe（2→64MB） | 失敗 | torrent readerのtiming問題。probe実行時にデータが未到達 |
| 6 | ffmpeg pipe（probe廃止） | 失敗 | ffmpeg `-map 0:m:language:ja` 構文が無効（EINVAL）。`-map 0:m:language:jpn`に修正後も配信時にbyte 0要求が503→error code 4で再生不能 |
| 7 | ffmpeg直接ファイル（SelectedDiskPath） | 成功確認 | ローカルファイル→ffmpeg→日本語音声抽出は動作確認済み。ただしvideo track除外バグあり → 修正済み（`-map 0:v?`追加） |

> **注記（approach #7）:** Local fileでのみ動作確認済み。Companion経由のMKV配信での動作は未検証であり、 torrent reader経由との組み合わせで既知のTiming問題（approach #4/#5）が再発する可能性がある。

### 確定設計：音声分離アプローチ

MKVを直接配信するのではなく、**日本語音声トラックだけをlossless抽出して別途ロード**する方式。

#### フロー

```
companion (Go)
  → SelectedDiskPath() でMKVローカルファイルパスを取得
  → ffmpeg で日本語音声を lossless 抽出（-map 0:a:m:language:jpn -c copy）
  → 抽出された音声ファイルを一時保存 or streaming

Player (React)
  <video muted> — MKV そのまま再生（音声は無視）
  <audio> — 日本語音声のみ（lossless抽出済み）

UI制御:
  音量スライダー → <audio> の volume を制御
  ミュートボタン → <audio> の muted を制御
  Pause → <video> と <audio> 両方 pause
  Play → <video> と <audio> 両方 play

Sentence Mining:
  音声キャプチャ → <audio> から取得（日本語のみ）
  → 英語が混じらない
```

#### 設計判断の根拠

| 判断 | 理由 |
|---|---|
| ffmpeg直接配信ではなく音声分離 | MKV直接配信（`-map 0:v? -map 0:a:m:language:jpn`）は動作確認済みだが、Sentence Miningの音声キャプチャがMKV内の音声トラックを取得してしまい、英語が混じる問題がある |
| 同期不要 | 同じMKVから抽出した音声トラックは、元の動画とほぼ同じ長さ。millisecond単位の同期は学習用途では不要。ただしffmpeg抽出とMKV再生の開始タイミングには数msのズレが生じるため、実MKVでのdrift計測はStage 3で確認する |
| lossless | 音質劣化なし。`-c copy`でエンコードなし |
| `<video>`は必ず`muted` | 音声は`<audio>`から再生。`<video>`の音声を有効にすると英語+日本語が同時再生される |
| `<audio>`要素でロード | HTML5の`<audio>`要素は独立した音声再生が可能。`<video>`と別個に制御できる |
| Miningは`<audio>`から取得 | `<audio>`要素は`captureStream()`でMediaStreamを取得可能（Chrome 53+対応済み）。`<video>`ではなく`<audio>`からキャプチャすることで日本語音声のみを取得 |

#### 実装上の課題（未解決）

| 課題 | 内容 | 解決策候補 |
|---|---|---|
| 音声ファイルの一時保存 | ffmpeg抽出結果をどうEnteiに渡すか | 一時ファイル → HTTP配信 / pipeで直接配信 |
| MKV未完成時の抽出 | torrent再生中にMKVが未完成の場合 | 抽出開始を遅らせる / 完了後に抽出 |
| Sentence Mining連携 | Miningコードが`<audio>`からキャプチャするよう変更が必要 | `useRef`で`<audio>`要素を参照し、`captureStream()`を適用（Chrome 53+対応済み） |
| ミュート/音量のUX | `<video>`の音声と`<audio>`の音声が混在する可能性 | `<video>`は常に`muted`で再生（HARD INVARIANT）。音量スライダーは`<audio>`専用 |
| ffmpeg未インストール時のgraceful degradation | ffmpegがPATHにない場合や`-map`オプションがunsupportedな場合 | ffmpeg存在チェック + `audioTracks` API代替探索（ただしapproach #1で失敗）+ ffmpegなしでも動画単体再生は維持 |
| 日本語音声トラック不在 | MKVに日本語トラックが含まれていない場合 | ffmpegのexit codeで検出し、`<audio>`要素を追加しない。動画の英語音声のみで再生 |

### 将来の実装ステージ

1. **Stage 1:** companionで`SelectedDiskPath()`からffmpegで日本語音声を抽出し、HTTPで配信するエンドポイントを追加
2. **Stage 2:** Player側で`<audio>`要素を追加し、音声をロード。`<video>`の音声は`muted`で再生
3. **Stage 3:** UI制御（音量スライダー、ミュート、Pause）を`<audio>`に接続
4. **Stage 4:** Sentence Miningの音声キャプチャを`<audio>`から取得するよう変更
5. **Stage 5:** torrent再生中のMKV未完成対応、パフォーマンス最適化

---

## 22. Magnet モーダル idle 状態と同意文言の契約

> **追加日:** 2026-08-22
> **対象:** `apps/web/src/components/player/MagnetInput.tsx`, `apps/web/src/styles/player.css`

### 契約

| 項目 | 契約 |
|---|---|
| pairing gate | なし。unpaired でも入力フォームを常時描画し、送信時に pairing-required エラーを返す |
| 同意（consent） | tracker/peer の同意文言・チェックボックス・パラグラフは撤去し、アプリ ToS へ移管。モーダル内に checkbox は存在しない |
| idle 状態 | pure input shell。torrent create 前は breadcrumb・file list・empty state を一切描画しない |
| empty state | 描画されるのは「folder 移動後に対象 file が 0 件」の時だけ。idle 用の空リスト box は持たない |
| dead CSS | `.entei-magnet-empty-body`（idle empty state 用）と `.entei-magnet-consent-text` はセレクタごと撤去し、`tests/magnet-table-css.test.ts` が再混入を検出する |

### 検証

- `tests/magnet-input.test.tsx`: checkbox 不在・同意パラグラフ不在・idle で breadcrumb/file list/empty state が無いことを pin。
- `tests/magnet-table-css.test.ts`: 撤去済みセレクタが player.css に戻っていないことを pin。

---

## 23. Desktop direct torrent: `Initializing` 中の select 失敗を廃止

> **追加日:** 2026-09-05
> **対象:** `plugins/tauri-plugin-torrent/src/lib.rs`, `plugins/tauri-plugin-torrent/src/relay.rs`

### 症状

「Streaming Sekarang（Pilih & putar）」押下時に Magnet モーダルが汎用トースト「Terjadi kesalahan. Coba lagi.」で停止し、先へ進めない。

### 原因（実測済み）

| # | 事実 |
|---|---|
| 1 | `select_torrent_files` の `wait_streamable` が 20 秒（`STREAM_READY_TIMEOUT`）で `Err("torrent file did not become streamable in time")` を返していた |
| 2 | 130 GB / 1372 ファイルの torrent は librqbit の `FileOps::initial_check`（全 piece の初期チェックサム走査）で `initializing` が 2〜3 分継続する |
| 3 | `Initializing` 中は `handle.stream()` が必ず `bail!("invalid state: initializing")`。20 秒では足りずコマンドが失敗 → UI が汎用エラーで停止 |
| 4 | 初期化完了後（`state == live`）は同じコマンドが 28 ms で成功し URL を返す |

### 修正契約

| 項目 | 契約 |
|---|---|
| `select_torrent_files` | `wait_streamable` による失敗を撤去。初期化待ちは `TRACK_SCAN_TIMEOUT`(20 s) の best-effort に格下げし、`Err` を返さない。relay 登録後すぐ URL を返す |
| 初期化待ちの意味 | コンテナヘッダを読んで MKV トラック一覧を返せるかどうかだけを決める。遅い torrent は `mkv_tracks: None` で返り、エンジン既定のトラック選択に任せる |
| `relay::stream_file` | `stream()` が `Err` の時すぐ 503 にせず、`wait_streamable` で `wait_until_initialized` を最大 `STREAM_INIT_TIMEOUT`(5 分) 待ってから再度 `stream()` を開く。準備でき次第 `206 Partial Content` を返す |
| 503 を返す条件 | 5 分待っても初期化しない（`StreamWait::Timeout`）か、エラー状態で回復不能（`StreamWait::Unavailable`）の時だけ。文言は汎用のまま torrent 詳細を出さない |
| 理由 | ブラウザの media element は 503 を再試行せず error code 4 で恒久停止する。リクエストを保持して待てば、Player 側は `readyState < 2` のバッファリングスピナーを出しながら自然に待機できる |

### 検証

- `cargo test --manifest-path plugins/tauri-plugin-torrent/Cargo.toml` → 23 passed（`relay::tests::both_wait_outcomes_answer_service_unavailable` を追加）
- `cargo check --manifest-path src-tauri/Cargo.toml` → 警告なし

### 既知の制限

- 初期化が 5 分を超える torrent では relay が 503 を返す。Player 側の bounded `src` 再設定 + `load()` 復旧が最後の砦。
- 初期化が `TRACK_SCAN_TIMEOUT` を超えた torrent では `selected_audio_track` / `selected_subtitle_track` が返らず、ブラウザの自動選択になる。

---

## 24. プレイヤー枠内ローディング表示の金色・落とし影と実フレーム消去

> **追加日:** 2026-09-06
> **対象:** `apps/web/src/styles/player.css`, `apps/web/src/components/player/PlayerApp.tsx`, `apps/web/tests/companion-start-buffering.test.tsx`

### 症状と課題

1. **視認性:** 明るい映像シーン上で「Menyiapkan video…」のローディング文字が `var(--entei-text-muted)` のグレーで薄く、埋もれて視認不能。
2. **消去タイミング:** 動画の一時停止中（paused）に 1 フレーム目が画面に読み込まれて描画されているにもかかわらず、ローディング表示が真ん中に残り続ける。

### 修正契約

| 項目 | 契約 |
|---|---|
| スタイリング | `.entei-companion-loading` に `var(--entei-status-locked)`（ゴールド）＋黒い 3 層 OKLCH `text-shadow`（硬い 1px 縁＋ぼかし 2 段）を適用。キャレット（`.entei-typewriter-caret`）にも `filter: drop-shadow` を適用し、明るい映像上でもクッキリ可視化 |
| 1 フレーム消去 (rVFC) | Chromium / Tauri 環境では `onFirstFrame` で実ピクセル（`meta.width > 0 && meta.height > 0`）が提示された瞬間に `clearStartBuffering()` で即座に非表示 |
| ラッチ | `startBufferingExhaustedRef`（source キー付き）により、同一動画ソースである限り phase 遷移などの effect 再実行があっても再出現を防止 |
| フォールバック | 非 rVFC ブラウザでは `media.readyState >= 3`（`HAVE_FUTURE_DATA`）または `!media.paused` で消去 |

### 既知の指摘（Known issues / Low findings）

- **待機中の phase 遷移:** 1 フレーム目が描画される前に `jobSession.phase` が遷移した場合、クリーンアップによって一時的にオーバーレイがアンマウントされ再 arm される可能性がある。
- **3 秒安全タイマー:** 動画開始時のローディングオーバーレイの最大表示時間を 15 秒から 3 秒に短縮。細切れの `waiting` イベントが連続する場合にタイマーが延長され得るが、`pointer-events: none` のためプレイヤー操作自体は阻害されない。
- **seek 側の HAVE_FUTURE_DATA 命名:** 同一ファイル内に値 2 の同名定数が残存しているが、HTMLMediaElement の仕様値（2 = HAVE_CURRENT_DATA）と整合しており動作上の問題はない。
- **JIMAKU 行の角丸と区切り線:** `.entei-jimaku-row` は `border-radius: var(--entei-radius-md)` を持ち、Magnet リストと同様に枠線なし（frameless）で運用されている。
- **モバイル Load ボタンの幅:** `@media (max-width: 767px)` で `.entei-jimaku-load` を `width: 100%` に上書きして全幅化している。

## 25. ネイティブ mpv 再生時の壁紙復元とデスクトップ透過の停止

> **追加日:** 2026-11-09
> **対象:** `apps/web/src/styles/player.css`, `apps/web/src/styles/global.css`, `apps/web/src/components/player/PlayerApp.tsx`, `apps/web/src/features/player/native-surface.ts`, `apps/web/tests/native-surface.test.ts`

### 症状と課題

1. **デスクトップの貫通:** ネイティブ mpv モード（`html.entei-native-video`）では `html` / `body` の背景を全面 transparent にしていたため、Tauri ウィンドウ（`transparent: true`）の背面にあるデスクトップ（VS Code 等）がそのまま透けて見えた。壁紙の画像も消えていた。
2. **ネイティブ面の未配線:** `mpv_set_bounds`（bridge / Rust 側）は存在するのに `PlayerApp` からの呼び出しが無く、mpv の子 HWND はウィンドウ全面を覆ったままだった（`mpv_set_bounds` の配線漏れ）。

### 修正契約

| 項目 | 契約 |
|---|---|
| 壁紙の置き場所 | ネイティブモードでは壁紙の描画を `<body>` から固定 `body::before`（`z-index: -1`）へ移し、`clip-path` で映像枠に矩形ホール（`--entei-native-hole`）を開ける |
| ホールの開閉 | ホールはネイティブ映像が画面にある間だけ開く（`nativePictureReady`）。それ以外は壁紙の覆いでデスクトップが透けない |
| 矩形の単一来源 | プラグインへ渡す物理ピクセル矩形と壁紙のホールは同一の `getBoundingClientRect()` 測定から生成（`apps/web/src/features/player/native-surface.ts`）。両者がずれることはない |
| 追従 | `ResizeObserver` / `resize` / `scroll`（capture）で追従。矩形が変わらない場合は IPC を発行しない |
| 壁紙の共有 | 画像・サイズ・位置は `global.css` のカスタムプロパティ（`--entei-bg-image` / `--entei-bg-size` / `--entei-bg-position`）で共有し、ページ背景とネイティブ層が乖離しない |
| レイアウト再マウント | 映像枠は callback ref で追従（分岐切替でメディア領域が作り直されるため）。一時的な detach では映像を隠さない |

### 既知の指摘（Known issues / Low findings）

- **実機 E2E 未実施:** 壁紙の復元とホールの開口は browser（Chrome DevTools）でネイティブ状態を模した描画まで確認済み。Tauri 実窓での libmpv 映像・重なりの確認は未実施（E2E 待ち）。
  - **2026-11-09 更新:** 実機 E2E は実施済み。ただし「デスクトップの貫通」の真因は §25 の想定（壁紙の穴）ではなく、ネイティブ面の `WS_CLIPSIBLINGS` だった。§26 参照。
- **`path(evenodd, …)` 依存:** ホールの矩形は `clip-path: path()` の even-odd ルールで表現している。ネイティブモードは Windows デスクトップ（Tauri WebView2）専用なので対象環境では対応済み。
- **`html` / `body` の透明化はネイティブモード限定:** ブラウザ実行や `blob:` 再生では背景は従来どおり `<body>` が持ち、壁紙はそのまま全线画される。

## 26. ネイティブ面の `WS_CLIPSIBLINGS` による映像の欠落（デスクトップ貫通の真因）

> **追加日:** 2026-11-09
> **対象:** `plugins/tauri-plugin-mpv/src/lib.rs`

### 症状と課題

§25 で壁紙の矩形ホール（`--entei-native-hole`）を入れても、**映像枠には何も映らず、デスクトップ（VS Code 等）がそのまま透けて見えた**。ユーザー報告のスクリーンショットでは映像枠の全面がデスクトップのチャット表示で埋まっていた。

### 真因

`clip-path` のホールではなく、**ネイティブ面のウィンドウスタイル**が原因だった。

- ネイティブ面（`EnteiMpvSurface`）は Tauri ウィンドウの子ウィンドウで、WebView2 より **下** の z-order に置かれる（HTML UI を上に描くため）。
- `WS_CLIPSIBLINGS` は「自分より上にある兄弟ウィンドウに覆われた領域は描画しない」ことを Windows に指示する。WebView2 はクライアント領域全体を覆う兄弟ウィンドウなので、**ネイティブ面（と、その中の libmpv の映像子ウィンドウ）全体が丸ごとクリップされていた**。
- 結果: ネイティブ映像は画面に届かず、WebView2 側は「不透明でない」のでページが透明な映像枠には**デスクトップが透けた**。

### 実測の証拠（2026-11-09 / 実機 Windows）

| 確認 | 手段 | 結果 |
|---|---|---|
| 映像ウィンドウは生成済み | 子ウィンドウ列挙 | `EnteiMpvSurface`（= メディア枠と一致、visible）→ 子 `mpv`（同サイズ、visible、タイトル=ファイル名） |
| スタイル | `GetWindowLongPtr(GWL_STYLE)` | `0x56000000` = `WS_CHILD｜WS_VISIBLE｜WS_CLIPSIBLINGS｜WS_CLIPCHILDREN` |
| 切り分け | 実行中プロセスへ `SetWindowLongPtr` で `WS_CLIPSIBLINGS` だけ除去 → 再描画取得 | **映像が現れ、HTML UI（操作系・字幕パネル）はその上に残存**。原因がスタイルで確定 |
| 対照 | `SetWindowPos(HWND_TOP)` で WebView2 より上へ | 映像は出るが HTML UI（操作系）が隠れる → z-order ではなく clip が原因であることも裏付け |
| 修正後 | 再ビルドした `entei.exe` で実機再生 | `EnteiMpvSurface` style = `0x52000000`（`WS_CLIPSIBLINGS` なし）／映像枠に映像が再生／デスクトップの貫通ゼロ |

### 修正契約

| 項目 | 契約 |
|---|---|
| ネイティブ面のスタイル | `WS_CHILD｜WS_CLIPCHILDREN｜WS_VISIBLE`。**`WS_CLIPSIBLINGS` は付けない**（WebView2 兄弟にクリップされる） |
| z-order | ネイティブ面は `HWND_BOTTOM`（WebView2 の下）。HTML UI はそのまま上に描かれる |
| 壁紙のホール | **撤去しない**。WebView2 が透明である必要があります：不透明だと壁紙の不透明レイヤー（`z-index: -1`）がネイティブ映像を覆い隠れる。ホールは「ネイティブ映像を通すための唯一の手段」であり、**穴の下がデスクトップではなく映像になること**が正解 |
| 回帰テスト | `surface_does_not_clip_against_the_webview_sibling`（`plugins/tauri-plugin-mpv/src/lib.rs`）が `WS_CLIPSIBLINGS` 不在を固定 |

### 既知の指摘（Known issues / Low findings）

- **実機 E2E は実施済み:** 2026-11-09 に再ビルドバイナリで mpv ネイティブ再生を確認し、映像枠への映像表示とデスクトップ貫通ゼロをスクリーンショットで確認した。
- **`WS_CLIPSIBLINGS` は libmpv 側の子ウィンドウには残る:** libmpv が作る `mpv` 子ウィンドウは `WS_CLIPSIBLINGS` を持つが、その兄弟は同一 surface 内の子和のみなので WebView2 には影響しない（実測で映像表示を確認）。
- **1px 未満の段差:** 壁紙のホールは CSS ピクセル、ネイティブ面は物理ピクセル丸めのため、極端な devicePixelRatio で 1 物理ピクセル未満の隙間が生じうる。現状は目視できない مستوى、恒久対応は未実施。


## 27. 壁紙の常設化（背景画像の剥がし撤廃）とネイティブ面 بتاريخ順序バグの修正

> **追加日:** 2026-11-09
> **対象:** `apps/web/src/styles/global.css`, `apps/web/src/styles/player.css`, `apps/web/src/features/player/native-surface.ts`, `apps/web/src/components/player/PlayerApp.tsx`, `apps/web/tests/native-surface.test.ts`

### 症状と課題

ユーザー指示（最優先）: **「アプリの全ページに関係なく、その背景画像を貼ります」「背景画像を剥ぎ取るような例外ルール（`background-image: none` や `background-color: transparent` 等）は完全に根絶してください」**。

実挙動（右パネルの開閉時）: **一瞬だけ背後の Windows デスクトップ（YouTube 画面）が透けて見え**、数ミリ秒遅れて背景画像が出て、その後に映像のサイズが追従した。

### 真因

原因は 2 つ重なっていた。

1. **壁紙の「層」が差し替わっていた。** §25 で壁紙を `<body>` から `html.entei-native-video body::before`（ネイティブモード限定）へ移し、同一モードで `html.entei-native-video body { background-image: none; background-color: transparent; }` として `<body>` の背景を剥がしていた。**モードの切り替えで「描画する層」ごと入れ替わる**ため、切り替えの数ミリ秒は「どの層も描いていない」= 透明 = デスクトップが透ける窓になる。症状の順序（透けて → 数ミリ秒後に背景画像 → その後サイズ）と一致する。
2. **穴が映像より大きい瞬間があった。** `planNativeSurfaceUpdate` の `closeHoleFirst` は**幅と高さの大小だけ**で判定していたため、**枠が「移動」だけした場合**（右パネル開閉でメディア領域が作り直され縦位置がずれる等）は「縮小ではない」と判定され、穴が旧位置に残ったまま映像だけが移動した。移動後は旧穴の位置にネイティブ面が存在せず、**デスクトップが透けた**。

### 修正契約

| 項目 | 契約 |
|---|---|
| 壁紙の常設 | 壁紙は `html::before` の**常設レイヤー**（`position: fixed; top/left/bottom: 0; width: 100vw; z-index: -1`）が常に描く。**ルートと `<body>` は全状態で背景を持たない**（`background-image: none` / `background-color: transparent` の例外ルールは全面削除） |
| モード切替 | `entei-native-video` クラスを付け外しても壁紙の層は作られず消されない → 透明の窓が存在しない（モード切替が透ける原因を消滅） |
| 全ページ | 常設レイヤーは `global.css`（BaseLayout 経由）にあるため、Home / Tracker / Player / チュートリアル等の全ページで同じ壁紙が最背面にある |
| 穴の意味 | 穴は**ネイティブ映像自身の窓**。壁紙の層が映像分だけ切り抜く（`clip-path: var(--entei-native-hole, none)`）。映像が無いときは閉じたまま |
| 穴の順序 | 映像の移動中、穴は**旧映像矩形と新映像矩形の重なり**へ縮む（`intersectRects`）。重なりは旧・新両方の面の内側なので、**移動中の数ミリ秒でも穴が映像より大きくなることはない** |
| 枠の移動 | 旧/new 双方の矩形を保持し、幅/高さの大小判定（`shrinking`）をやめる |
| スクロールバー帯 | 壁紙の層の幅は `100vw`（クラシックスクロールバー幅を含む）。スクロールバーのトラックは意図的に透明なので、層が覆わなければデスクトップが透ける |

### 既知の指摘（Known issues / Low findings）

- **実機 E2E 未実施:** コードと単体テスト（25 件）と型チェックは完了したが、**Tauri 実窓での libmpv 映像・右パネル開閉・デスクトップ貫通ゼロは未確認**（E2E 待ち）。ブラウザでの見た目確認も dev サーバーに依存するため未実施。
- **キャンバスが透明になる:** `<body>` の背景はキャンバスへ伝播しなくなるため、Tauri ウィンドウでは **CSS 読み込み直後**に壁紙の層が描かれるまでの僅かな間、透明（デスクトップ）が見える可能性が残る。壁紙の層は常設なので、以後は二度と生じない。
- **`prefers-contrast: more`:** 旧 `body { background-color: var(--entei-black-950); }` は壁紙の層（`html::before`）の `background-color` に移した。旧仕様と同じ見た目。
- **モバイルの背景変数:** `--entei-bg-size` / `--entei-bg-position` のモバイル上書きは、層が `<body>` の子ではなくなったため `:root` のメディアクエリへ移動した（`<body>` のカスタムプロパティは `html::before` に継承されない）。
- **残る `background-color: transparent`:** `html.entei-native-video .entei-player-*` の透明指定は**ネイティブ映像自身の窓**（壁紙の層は背後に残ったまま透けて見える）であり、背景画像を剥がす例外ルールではない。映像を通すために構造上必須。

## 28. 字幕リストの仮想ウィンドウ化（タブ切替のフリーズ解消）

> **追加日:** 2026-11-10
> **対象:** `apps/web/src/features/player/cue-virtual-window.ts`（新規・純ロジック）, `apps/web/src/features/player/use-cue-virtual-list.ts`（新規）, `apps/web/src/components/player/SubtitlePanel.tsx`, `apps/web/tests/cue-virtual-window.test.ts`（新規）, `apps/web/tests/subtitle-panel-virtual-list.test.tsx`（新規）

### 症状と課題

ユーザー報告: **「そのコンテキストのタブをそのままにして、字幕のタブに戻るとそのような重さ」**。

実挙動: 2 時間の映画（字幕 3 000 行前後）で Konteks タブ → Subtitle タブに戻すと **1〜2 秒フリーズ**。三千行の字幕が `RightPanel` の条件レンダリング（`activeTab === 'captions' && ...`）で **全アンマウント → 全再マウント**され、1 行あたり約 6〜8 個の DOM ノード = **20 000 個超のノード生成**が 1 フレーム目に集中していた。

### 修正契約

| 項目 | 契約 |
|---|---|
| タブの切替 | `RightPanel` の条件マウントは**維持する**（非アクティブタブを DOM に溜め込まない）。重さは「全行レンダリング」側を潰す |
| 描画範囲 | ビューポート周辺（可視行 + 上下 8 行のバッファ）だけを描画する。3 000 行でもマウント済み `<li>` は **約 20〜30 行**に収まる |
| 未描画行の代用 | `<ul>` の `padding-top` / `padding-bottom` をスペーサーとして、マウントしていない行の高さを代替する |
| 行高 | 字幕行の高さは可変（テキストの折り返しで 1 行〜4 行）なので**固定高にしない**。マウント済みの行だけを実測し、実測値の平均を未実測行の推定に使う。**推定値が最終位置を決めることはなく**、最終位置は必ず実 DOM の geometry で補正する |
| アクティブ字幕への追従 | `activeCueId` の行が DOM に無い状態（シーク直後、タブ再マウント直後）でも追従できる。**インデックスから計算した推定位置で即ジャンプ → その行を強制的にマウント → 実測 geometry で厳密に再センタリング**の 3 段で解決する |
| cues 配列 | 仮想化は cues 配列を**読み取り専用**として扱う（並び替え・削除・書き換えをしない）。高さキャッシュは cue id キーで|text 検証つきで保持し、LazySync の再採番（`shiftCuesByOffset` が collapsed cue を落として id を振り直す）と衝突させない |

### LazySync との競合防止（チェックポイント）

1. **配列の長さ・index を狂わせない:** 仮想化は `cues.length` と index のみを参照し、配列自体を変更しない。`shiftCuesByOffset`（id 再採番 + collapsed cue の削除）と `shiftCuesBySubDelay`（timestamp のみ書き換え・id 保持）のどちらでも index ベース描画が成立する。
2. **行高キャッシュの失効:** 高さは cue id キーで保存するが、**cue text が一致する場合だけ再利用**する。id が他 cue に再採番された場合も text 不一致で破棄され、再実測される。
3. **auto-scroll の DOM 非依存:** `scrollIntoView` だけでは DOM に存在しない行を追従できない。`cue-virtual-window.ts` の `buildCueOffsets` が **index → pixel** の写像を Pure 関数として提供し、DOM 非依存でスクロール位置を合成できる。

### 検証

- `bun run check`（apps/web）: **0 errors**
- `bun test --isolate`: **2313 pass / 0 fail**（LazySync 系 54 件を含む: `tests/lazy-sync.test.ts`, `tests/player-lazy-sync.test.tsx`, `tests/sub-delay.test.ts`）

### 既知の指摘（Known issues / Low findings）

- **実機 E2E 未実施:** コードと単体/統合テストは完了したが、**実ブラウザ（Chrome / Tauri）でのフreeze解消・スクロール追従の見た目は未確認**（E2E 待ち）。dev サーバーは Executor が起動しない運用のため、ブラウザ実表示の確認は保留。
- **スクロールバー全長の誤差は残る:** 未実測行の高さは推定値なので、スクロールバーの全長は実寸と数 % ずれる。マウント済み行の実測値が増えるほど収束する。
- **`jsdom` ではスクロールできない:** テスト環境では `window.scrollBy` が no-op のため、補正パスが収束せず強制ウィンドウが維持されたままになる（テストは「cue がマウントされること」で担保）。実ブラウザでは収束して通常ウィンドウへ戻る。

## 29. ネイティブ字幕エンジン（`tauri-plugin-subtitles`）の Web 配線

> **追加日:** 2026-11-10
> **対象:** `plugins/tauri-plugin-subtitles/`（新規 crate）, `src-tauri/src/lib.rs`, `src-tauri/capabilities/default.json`, `apps/web/src/features/player/tauri-bridge.ts`, `apps/web/src/components/player/PlayerApp.tsx`, `apps/web/src/components/player/AudioPlayer.tsx`, `apps/web/src/features/player/use-jimaku-auto-load.ts`, `apps/web/tests/tauri-subtitles-bridge.test.ts`（新規）

### 症状と課題

字幕パース（SRT / VTT / ASS）・メディアファイル名解析・LazySync オフセット推定は、ブラウザのメインスレッドで動く素の TS 実装だった。3 000 cue の字幕をパースする間メインスレッドが塞がれ、字幕パネル・オーバーレイ・トラッカーが固まる。ネイティブ mpv で映像をネイティブ描画するビルドでも、重い JS 計算は WebView2 側のメインスレッドで走ることになる。

`plugins/tauri-plugin-subtitles` は上記 3 関数の Rust 実装（TS からの 1 行ずつ移植。JS と Rust の正規表現差異は明示的に補償済み）で、CPU バウンドな処理を `spawn_blocking` でブロッキングスレッドプールへ逃がす。本節はその**Web フロントエンドからの配線**である。

### 修正契約

| 項目 | 契約 |
|---|---|
| 入口 | `tauri-bridge.ts` の 3 ラッパーのみが IPC する。`parseSubtitleDirect` / `parseMediaFilenameDirect` / `estimateLazySyncOffsetDirect` |
| フォールバック | **Tauri 外（ブラウザ版）・プラグイン欠落・コマンド拒否・不正応答**の 4 ケースすべてで既存の TS 実装へフォールバックする。プラグインが壊れても「遅いが正しい」であり、「字幕が無い」ではない |
| 応答の検証 | cue / error / filename / offset の各フィールドを型検査してから UI へ通す。壊れた応答は TS 実装へ退避し、不正な cue を描画しない |
| 単位 | `subtitles_estimate_lazy_sync` は **秒**（`SubtitleCue.start` と同単位）で返す。Web 層は **ミリ秒**（`LAZY_SYNC_MIN_OFFSET_MS` / `shiftCuesByOffset`）で動くので、bridge で `秒 × 1000` に変換する |
| 引数の順序 | ネイティブ command は `(ref_cues, drift_cues)`、TS 実装は `(driftCues, refCues)`。bridge 内で順序を吸収し、呼び出し側は `estimateLazySyncOffsetDirect(refCues, driftCues)` の 1 系統に統一する |
| format ヒント | `parseSubtitleDirect(content, format)` の `format` はネイティブ経路でのみ効く。TS フォールバックは常に自動判定（差分は既知の指摘） |
| 呼び出し側 | PlayerApp の字幕適用・字幕ファイル読み込み・字幕同期・LazySync ポーリング、jimaku 自動ロードのタイトル抽出、音声プレイヤーの字幕ファイル読み込みを直接版へ接続 |

### 非同期化で発生する競合への対処

- **メディア選択**: ネイティブのファイル名解析は IPC 1 往復なので、選択が 2 回続けて走ると古い結果が後から返り得る。`mediaSelectEpochRef` の世代ガードで、古い選択は watch session を起動しないようにした。
- **jimaku 自動ロード**: 解析中に実行が中断・置換されうるため、解析直後に `signal.aborted` を確認してから検索を開始する。中断済みの実行は検索にもスピナーにも到達しない（スピナーが取り残される穴を塞ぐ）。
- **字幕適用**: 適用の入口は 2 つ（jimaku 自動ロード / 手動 pick）で、非同期化により逆順に解決しうるため、`subtitleEpochRef` の世代ガードで新しい字幕だけが cue を置き換える。

### 検証

- `bun run check`（apps/web）: **0 errors**
- `bun test --isolate`: **2326 pass / 0 fail**（新規 `tests/tauri-subtitles-bridge.test.ts` 13 件を含む）
- `cargo check --manifest-path src-tauri/Cargo.toml`: **OK**

### 既知の指摘（Known issues / Low findings）

- **実機 E2E 未実施:** コードと単体テスト・型チェックは完了したが、**Tauri 実窓でのネイティブ字幕パース（3 000 cue の 1.7 ms 相当）と LazySync 実動作は未確認**（E2E 待ち）。ブラウザ版のフォールバック経路は既存テストで担保している。
- **ファイル名解析はホットパスではない:** 短い名前の正規表現は TS 数十 µs に対し、ネイティブ呼び出しは IPC 往復 1〜2 ms。ファイル名解析をネイティブへ寄せたのは「メインスレッドを完全に空ける」方針の統一であって速度改善ではない（実害は無いが、速度を期待して持たないこと）。
- **LazySync の 100 ms 未満の扱い:** ネイティブ経路は 100 ms 未満を厳密に 0 ms（= 既に同期）として返す。TS 経路は生の median（例: 40 ms）を返す。どちらも `LAZY_SYNC_MIN_OFFSET_MS` 未満なので Player の分岐は同一。
- **jimaku スピナーの開始が 1 マイクロタスク遅れる:** ネイティブ解析が 1 往復のため、検索開始（= スピナー点灯）が 1 tick 遅れる。描画上は同一フレーム内で完了する。

## 30. ネイティブ字幕パーサのバイト境界スライスパニックと音声プレイヤーの字幕世代ガード

> **追加日:** 2026-11-10
> **対象:** `plugins/tauri-plugin-subtitles/src/parser.rs`, `plugins/tauri-plugin-subtitles/tests/subtitle_parser.rs`, `apps/web/src/components/player/AudioPlayer.tsx`, `apps/web/tests/audio-player.test.tsx`

### 症状と課題

ネイティブ字幕パーサ（`plugins/tauri-plugin-subtitles`）は JS 実装からの 1 行ずつ移植で、型式判定と ASS のセクション走査が「先頭 N バイト vs ASCII ヘッダー」を Rust の生スライス `text[..N]` で比較していた。N はヘッダーのバイト長なので、テキストの先頭が日本語などのマルチバイト文字だと**文字の途中でスライスして panic する**（`end byte index is not a char boundary`）。再現条件は 2 つ:

- 自動判定が `trimmed[..13]`（`[script info]` のバイト長）で比較するため、**先頭がマルチバイト文字のファイル**で落ちる
- ASS のセクション走査が全行を `starts_with_ci(line, "[Script Info]")` で判定するため、**行頭がマルチバイト文字の行**（日本語コメント行など）で落ちる

`Title: 日本語タイトル` はバイト位置の都合で落ちないが、同じファイル内の日本語コメント行で落ちる。

音声プレイヤー（`AudioPlayer.tsx`）の字幕ファイル読み込みは、ネイティブ解析が非同期になったことで **2 枚目の字幕を先に選び、直前の解析が後から返ると古い cue が新しい cue を上書きする**競合を抱えていた（`PlayerApp.tsx` には `subtitleEpochRef` の世代ガードがあるが、音声側には無い）。

### 修正契約

| 項目 | 契約 |
|---|---|
| バイト境界 | ヘッダー比較は `str::get(..prefix.len())` の `Option` 経由で行い、文字境界でない場合は「一致しない」（JS の `startsWith` と同じ結果）として扱う。panic しない |
| 判定の単一化 | 自動判定・format ヒント解決・ASS セクション走査の 3 箇所が `starts_with_ci` と `SCRIPT_INFO_HEADER` 定数 1 本を共有する（重複した生スライスを残さない） |
| 世代ガード | 音声プレイヤーの字幕読み込みは `subtitleEpochRef` で世代を採番し、**最新世代の結果だけ**を cue に適用する。失敗（catch）経路も同じ世代チェックを通す（古い失敗が新しい cue を空で潰さない） |
| メディア切替 | 音声プレイヤーの**メディア切替（YouTube ジョブ開始・ローカルファイル選択）**も `subtitleEpochRef` を 1 進める。字幕を破棄するだけでなく**世代を先に進めてから破棄**するため、**前のメディアの字幕パースが後から解決しても新メディアの cue には乗らない** |

### 検証

- `cargo test --manifest-path plugins/tauri-plugin-subtitles/Cargo.toml`: **121 pass / 0 fail**（新規回帰テスト 5 件を含む）
- `bun run check`（apps/web）: **0 errors**
- `bun test --isolate`: **2328 pass / 0 fail**（`tests/audio-player.test.tsx` の世代ガード回帰 1 件＋「メディア切替で飛行中の字幕パースを捨てる」回帰 1 件を含む）
- 旧実装へ一時差し戻して確認: 新規 Rust 回帰テスト 4 件が `end byte index is not a char boundary` で panic し、TS 側は「古い cue が新しい cue を上書き」で失敗する
- 世代ガードの世代進行を外して確認: `subtitleEpochRef.current += 1` の 2 箇所を一時差し戻すと新規回帰テストが「`stale line` の cue ボタンが新メディアに残る」で失敗する（復元後は pass）
- 定数共有: ASS セクション走査に残っていたリテラル `"[Script Info]"` を `SCRIPT_INFO_HEADER` に置換（大小文字無視の比較なので判定結果は同一で、挙動は不変）

### 既知の指摘（Known issues / Low findings）

- **実機 E2E 未実施:** ネイティブパースの Tauri 実窓動作は未確認（ブラウザ版のフォールバック経路と Rust 単体テストで担保している）
- **`starts_with_ci` はバイト比較:** JS の `startsWith` は文字単位だが、比較対象が ASCII ヘッダーのため結果は一致する。ヘッダーに非 ASCII を含める場合は文字単位の比較へ変える必要がある
- **`PlayerApp.tsx` 側はメディア切替で世代が進まない:** `selectLocalMedia` と YouTube ストリーム受諾は `setCues([])` で字幕を破棄するが `subtitleEpochRef` を進めないため、**手動字幕選択や jimaku 自動取得の応答がメディア切替より後に解決すると旧メディアの cue が新メディアへ入る**同型の競合が残る。今回の修正対象は `AudioPlayer.tsx` のみで、PlayerApp 側は要判断

## 31. メディア枠自身の不透明面（ネイティブ映像の貫通とスワイプ時黒フラッシュ）

> **追加日:** 2026-11-11
> **対象:** `apps/web/src/styles/player.css`, `apps/web/tests/native-surface.test.ts`

### 症状と課題

Android 実機（`html.className` = `entei-player-immersive entei-video-loaded`、つまり `entei-native-video` が立ったネイティブ再生中）で、**映像枠の外側に字幕パネルの DOM がにじみ出して見える**。スワイプ中は黒フラッシュが乗る。

### 真因

§27 で壁紙を `html::before`（`position: fixed; inset: 0; z-index: -1`）へ移した結果、**壁紙は「最背面」になった**。`z-index: -1` はすべての DOM より下なので、壁紙が穴を開けていても、**その上に描かれる要素（スティッキーなメディア枠の下をスクロールする字幕リスト、右パネル、モバイルのタブバー）が透明な映像矩形をそのまま通り抜けて見える**。§27 までの設計は「枠の外を塗る不透明面」を壁紙だけに依存していたため、この経路が塞がっていなかった。

さらに、穴を運ぶ `--entei-native-hole` の座標系に制約がある。

- `native-surface.ts` の `buildNativePictureHole` は `getBoundingClientRect()` の結果、つまり **viewport 座標**で path を作る。
- CSS Masking の `clip-path: path()` は**その要素自身の border-box 左上**を原点に取る。
- 現在の読み手 `html::before` は `position: fixed; inset: 0` なので原点が一致して正しい。
- したがって **`.entei-player-media-area` 自身に `clip-path` を貼ると、枠のオフセット分だけ穴がずれて映像が欠ける**（desktop は `--entei-titlebar-offset: 36px` を持つ）。このため「枠の箱」に穴を描かせる方式は採れない。

### 修正契約

| 項目 | 契約 |
|---|---|
| 不透明面の所有者 | メディア枠が**自分専用の不透明面**を持つ（`.entei-player-media-area::after`）。`background-color: var(--entei-bg)` ＋ `clip-path: var(--entei-native-hole, none)` で「枠 − 映像」を塗る |
| 座標系 | 面は `position: absolute; top: 0; left: 0; width: 100vw; height: 100dvh`。**viewport 原点に置いてから**親の `clip-path: inset(0)` で枠まで切り戻す。これで viewport 座標の穴が正確に一致する |
| `fixed` を使わない理由 | `position: fixed` の子は祖先のクリップを**逃げる**（Chrome で実測）。枠に限定できないため `absolute` を使う |
| `overflow` を使わない理由 | `overflow` はスクロールコンテナを作る（`global.css` の `<body>` 契約と同じ理由）。`clip-path: inset(0)` はクリップだけを行う |
| 面の重なり順 | 面は `z-index: -1`。枠自身がスタッキングコンテキスト（`clip-path` ＋ モバイルの `z-index: 25`）なので、**枠の外側ではページ内容より上・枠の内側ではコントロール（z 15）や字幕オーバーレイ（z 1）より下**になる。レターボックスで枠より小さい映像でも操作 UI が隠れない |
| 枠の箱 | `background-color: transparent` のまま。箱の背景は穴を運べず、映像の窓を塞ぐだけ。モバイルのスティッキー壁（`--entei-black-950`）もこれで無効化される |
| 透明化リスト | `container` / `layout` / `media-area` / `surface` をリストから外す。残すのは `video-wrapper`（唯一の不透明背景）と `<video>`（`opacity: 0`）だけ |
| 二重の保険 | `global.css` の壁紙側 `clip-path: var(--entei-native-hole, none)` は**残す** |
| 有効範囲 | 面は**枠が viewport 原点に固定される 3 レイアウトでのみ**有効（`<768px` のスティッキー枠 / landscape immersive / `entei-player-immersive`）。スクロールするレイアウトでは枠が動いて面の箱と穴が食い違うため、従来挙動（壁紙の穴のみ）を維持する |
| 変更しないもの | `native-surface.ts` の穴生成、`PlayerApp.tsx` の `setHole` / `planNativeSurfaceUpdate`、`MainActivity.kt` の WebView 透明化 |

### 検証

- `bun run check`（apps/web）: **0 errors / 0 warnings**
- `bun test --isolate`: **3194 pass / 2 fail** — 失敗は既知の 2 件（壁紙の `width: 100vw` と `background-image: none`）のみ。旧「透明化リスト」を固定していた CSS 契約テストは新契約へ更新した
- `lightningcss` で `player.css` / `global.css` をパースし、構文エラーが無いことを確認
- Chrome 実測（data URL ハーネス）: `clip-path: inset(0)` を貼った祖先は `position: absolute` の子をクリップする／`position: fixed` の子はクリップしない／`z-index: -1` の面は祖先スタッキングコンテキストに閉じ込められ、z-index 無しオーバーレイの下・z 15 のコントロールの下に描かれる

### 既知の指摘（Known issues / Low findings）

- **実機 E2E 未実施:** Android 実機での「字幕パネル貫通ゼロ」「スワイプ時黒フラッシュなし」は未確認（E2E 待ち）。
- **768〜1023px のスクロールレイアウト:** 面を有効化していないため従来挙動のまま（枠がスクロールすると面の箱と viewport 座標の穴が食い違うため）。
- **モバイル縦の前提:** `top: 0; left: 0` はメディア枠が viewport 左上に接する（main padding 0・TopBar 非表示・sticky `top: 0`）ときにのみ成立する。前提が崩れるレイアウトを足す場合は面のオフセットも一緒に見直すこと。

## 32. Android の層順を「UI > mpv（映像＋字幕）> 黒板」に確定し、字幕をエンジン描画へ移管

### 症状（実機スクショ）
Android 実機（ネイティブ mpv 再生）で、字幕の箱「狼は厳しく追い払います」が映像の上に重なって表示されていた。Yosia の指摘は「層順が違う。プレイヤーUI（SVG）が最上位、mpv が中層、字幕は最背面であるべき」。

### なぜ「3 層」がそのままでは作れないか（実測した制約）
`android.R.id.content` の子は `[0] 黒板 / [1] SurfaceView(mpv) / [2] WebView` の 3 つだけ。**WebView は 1 枚**で、プレイヤーUI（`PlayerControls` の SVG）と字幕（`SubtitleOverlay`）は同じ `.entei-player-surface` の中の同じドキュメントにいる（`PlayerApp.tsx` のレンダーツリー）。SurfaceView は自身の描画位置で window のキャンバスに穴を抜き（`punchHole`、DST_OUT/CLEAR）、**後に描かれた兄弟 View だけがその上に合成される**（[SurfaceView API](https://developer.android.com/reference/android/view/SurfaceView): "Sibling views that normally appear on top of the SurfaceView are composited by the view hierarchy"、`setZOrderMediaOverlay` は "他の SurfaceView の上・window の背後"、`setZOrderOnTop` は "window 全体の上で UI が一切見えなくなる"）。つまり前後を決める単位は **View** であって DOM 要素ではない。mpv を WebView の前に出すと動画矩形内の DOM（字幕・左上タイトル・右上 SVG アイコン）が一斉に消え、後ろに置くと字幕が映像を覆う。Z サンドイッチ（UI < mpv < 字幕）は 1 枚の WebView では物理的に作れない。

### 採用した解（B 案）
字幕を DOM からエンジンへ移管した。層は次のとおりで、観測上も要求どおりになる。

```
上  : プレイヤーUI（WebView DOM — コントロール / SVG / パネル）
中  : mpv SurfaceView（映像フレーム＋エンジンが描く字幕）
下  : 黒板（backdrop plate, index 0）
```

- `mpv_sub_add(content, format)` を追加（Kotlin `@Command` → `MpvIpc.MSG_SUB_ADD` → `MpvService.applySubtitle`）。字幕テキストは main プロセスの `cacheDir` に 1 枠だけ書き出し（`entei-native-sub.<srt|ass|vtt>`、上書き・別拡張子は削除）、`:mpv` が **同じアプリ UID の共有 cache** から読む。空 `content` は「字幕なし」（`sub-remove` + `sub-visibility=no`）。
- `loadfile ... replace` はプレイリスト項目を差し替えるため外部字幕は消える。`file-loaded` プロパティ（`MPV_FORMAT_FLAG`）を監視し、**読み込み完了時点で**保持している字幕を再アタッチする。`file-loaded` は mpv のイベントスレッドから来るので `handler.post` で mpv スレッドへ戻してから実行する。
- `sub-ass-override=force` を `BASE_OPTIONS` に追加。ASS のヘッダが持つ位置・スタイルを無視し、常に利用者側の下部スタイルで描く（映像の中央にテキストを置かれる事故を防ぐ）。`sid=no` / `sub-visibility=no` は初期値のまま維持し、字幕を渡されたときだけ有効化する。
- Web 側: `features/player/native-subtitle.ts`（純関数）が形式判定（ASS は `[Script Info]` か ASS 形式の `Dialogue:` 行のみ／WebVTT／SRT）と「cue → SRT」変換を持ち、`PlayerApp` は `isAndroid() && isMpvNative` のときだけ **HTML の `SubtitleOverlay` を描画しない**（`engineOwnsSubtitles`）。右パネルの字幕リストとマイニングは従来どおり `cues` を使う。字幕は `handleSubtitleText` / `applySyncedCues` / メディア変更時のクリア / `loadMpvPaused` の 4 点でエンジンへ送出する。
- 字幕の `sub-delay` は既存の `mpv_set_sub_delay` がそのまま効く（エンジンが自前で時刻をずらすので、渡す SRT にオフセットを焼き込まない）。
- `mpv_screenshot` の `video` モードは mpv 仕様どおり字幕を含まないため、ANKI_MINER のスクショに字幕が焼き込まれる回帰はない。

### ゲート
- `:tauri-plugin-mpv:compileDebugKotlin` 成功（`MpvPlugin.class` / `MpvIpc.class` 再生成を確認）
- `cargo check -p tauri-plugin-mpv` 成功（desktop 側は `mpv_sub_add` を「Android 専用」として明示的に拒否するのみで、Windows の挙動は不変）
- `astro check`: 0 errors / 0 warnings
- `bun test tests/native-subtitle.test.ts tests/tauri-mpv-bridge.test.ts` 全パス（形式判定が「本文が `Dialogue:` で始まる SRT」を ASS と誤認するバグをテストが先に検出し、判定を ASS 時刻形式必須へ修正した）

### 既知のリスク / 次の一手
- **実機未検証:** libass が Android のシステムフォントを解決できるか（fontconfig の有無）は未確認。豆腐（tofu）や字幕非表示になった場合は、`sub-font` / `sub-fonts-dir` の明示、あるいは SRT へ事前変換してから渡す方向で対処する。
- **字幕スタイル設定の一部が無効:** Android ではフォントサイズ・色・背景の見た目設定がエンジン描画に反映されない（`sub-font-size` / `sub-color` へ写像するのは別作業）。「ぼかし」モードも libmpv では再現できず、`visible` と同じ表示になる。
