# Entei Torrent Streaming Engine — Tiramisu (Tentacle) Rust 1:1 移植設計書 (v2)

- **作成日**: 2026-12-07（v2: 独立設計レビューの BLOCKER 5 件・HIGH 7 件・KISS 整理を全反映）
- **対象**: `plugins/tauri-plugin-modules/src/torrent/` および `crates/librqbit/`（最小ローカルフォーク）
- **参照元**: `MrRobotoGit/tiramisu` (`HEAD 2949797`, `internal/piecestore`, `internal/streamer`, `internal/bridge`, `internal/app`, `internal/anacrolix-torrent`)
- **ライセンス方針**: Tiramisu は GPLv3 のため Go コードの直接流用・`cgo` 同梱は行わず、**クリーンルームでアルゴリズム・定数・状態遷移のみを Rust へ移植**する。基盤の `librqbit 9.1.0` は Apache-2.0。

---

## 1. 目的と背景

Entei の動画プレイヤー（Windows / Android 共通）で、Magnet URI 再生の **即時開始（目標：プリウォーム有効時 Android でも < 1.0s、コールド時 2〜4s）・任意シーク 1 秒未満・Torrent データのディスク書き込みゼロ（RAM-only）** を実現する。

### 現行 `librqbit 9.1.0`（無改造）の限界（実ソース調査で確定）
1. **RAM-only + LRU 退避が構造的に不可能**: `StorageFactory` / `TorrentStorage` は公開されているが、ピースを RAM から退避した際に `chunk_tracker` の `have` ビットを 0 へ戻す API が存在しない（`mark_piece_broken_if_not_have` は `have == true` で即 `return`）。退避済みピースへ再シークすると `FileStream::poll_read` が永久エラーになる。
2. **先読み窓と優先度が固定**: `PER_STREAM_BUF_DEFAULT`（`streaming.rs:29`）が 32 MiB 固定であり、Android 64 MiB 予算下で 3 ストリーム（head + tail + player）を開くと保護窓が予算を超過し退避不能になる。
3. **シーク時の旧 HTTP ストリーム残留**: mpv が新 `Range` を送っても旧レスポンスの `FileStream` がソケット閉鎖まで生き残り帯域を奪う。
4. **未検証チャンク即返し（Responsive）と PEXChurn が欠落**: `FileStream` は SHA-1 完了（`on_piece_completed`）まで起きず、役立たずピアを 3 秒で切る積極的なスロット解放がない。

### アーキテクチャ選択（トレードオフ）
| 案 | 概要 | 判定 |
|---|---|---|
| (A) `librqbit` 無改造＋外部ラッパー | LRU 退避＝再シーク時の永久データロス（Android 64 MiB で成立不可） | ❌ 却下 |
| (B) **`crates/librqbit` 最小ローカルフォーク（4 パッチ）＋ Rust `tentacle` モジュール** | BT プロトコル実装（DHT/PEX/uTP/choke/既存 steal）を再利用しつつ不足点のみパッチ。単一 Rust ビルド・Android/Windows 完全統一・ライセンス安全 | ✅ **採用** |
| (C) BT プロトコルごとゼロから Rust 自作 | 保守負債が過大（KISS 違反） | ❌ 却下 |
| (D) Go 製 Tentacle を共有ライブラリ（`cgo`）同梱 | GPLv3 感染・クロスビルド肥大化・APK 増加 | ❌ 却下 |

#### `crates/librqbit` のフォーク管理方式
- `librqbit 9.1.0` のコアソースのみ（`webui/`・`examples/`・`desktop/` は除外）を `crates/librqbit/` へ配置。
- `plugins/tauri-plugin-modules/Cargo.toml` でバージョンレンジ指定（`"9.1"`）をやめ、**明示的 path 依存** `librqbit = { path = "../../crates/librqbit", default-features = false, features = ["rust-tls"] }` で固定する（9.2 公開時に静かに上流へ戻る事故を防止）。

---

## 2. 全体アーキテクチャ

Tiramisu の FUSE 層（Linux/Plex 向け）は不要。**Entei 既存のローカルループバック HTTP Range（`relay.rs`）＋ MKV 仮想 Void スキップへ置き換え、内側の制御ロジックを Rust で移植**する。

```mermaid
flowchart TD
    MPV["mpv (Windows / Android :mpv)<br/>Range: bytes=start-"] -->|"127.0.0.1 HTTP Range"| RELAY["relay.rs<br/>SeekSession + VoidAwareReader<br/>(MKV 巨大 Attachments 0ms スキップ)"]

    RELAY -->|"Read / Seek / Cancel"| STREAMER["tentacle::streamer<br/>Kind (Stream/Demand/Prefetch)<br/>Priority 順序 / Stall-Risk / Pin"]

    STREAMER -->|"Control (優先度順序 / Pressure)"| RQBIT["crates/librqbit (最小 4 パッチ)<br/>disable_upload = true<br/>Patch 1: mark_piece_evicted + hashing flag<br/>Patch 2: StreamOptions + readable_run + chunk wake<br/>Patch 3: PEXChurn (3s probe / 30s cooldown)<br/>Patch 4: セッション内 Peer Ban (累積 N 回)"]

    STREAMER -->|"mode 判定 (FAST/STRICT)"| SHIELD["tentacle::AdaptiveShield<br/>FAST (既定) ↔ STRICT (2回目破損)<br/>30s→+30s→最大30m クリーン復帰"]
    RQBIT -->|"on_corruption コールバック"| SHIELD

    RQBIT <-->|"TorrentStorage + readable_run + mark_piece_evicted"| STORE["tentacle::RamPieceStore<br/>256 KiB ChunkPool (フリーリスト)<br/>1 KiB UnitSet ビットマップ<br/>Verified-only LRU 退避 (Global 64/256 MiB)"]
```

*(責務分離: `Responsive` の可否判定は `Streamer` が `AdaptiveShield` を参照して行い、`RamPieceStore` 自体は純粋なメモリ格納・`readable_run` 報告・退避に専念する。)*

---

## 3. コンポーネント詳細設計

### 3.1 RAM-only `RamPieceStore`（`internal/piecestore` 移植）

#### データ構造
- **固定チャンクプール（`ChunkPool`）**: `CHUNK_SIZE = 256 KiB` の `Vec<u8>` フリーリスト。保持上限 `max_free = 8`（= 2 MiB 固定。旧 `max(2, (budget / 4) / CHUNK_SIZE)` 式では Android 64 MiB 予算で最大 16 MiB が pool に滞留し RSS 目標を圧迫するため、再生中の acquire/release 循環には 2 MiB で十分として固定上限へ変更）。ピース到達時に遅延確保。
- **1 KiB 単位ビットマップ（`UnitSet`）**: `UNIT_SIZE = 1024`。任意オフセット書き込みの完全被覆 1 KiB unit のみを `1` とし、`run_from(unit_idx)` で連続書き込み済みバイト長を算出する。
- **ピース状態（`PieceState`）**: `Empty → Partial → Written → Verified`。`write_count: u64` と `last_accessed: Instant` を保持。
- **グローバルメモリ予算（Entei 補正）**:
  - 本家は per-torrent `128 MiB` だが、Entei では OOM 防止のため **プロセス全体のグローバル予算** を強制する（Android: `64 MiB` / Desktop: `256 MiB`）。
  - ストリーミングセッションは **`SessionOptions.disable_upload = true`** で運用する（退避済みピースに対する外部ピアからのアップロード要求で `on_download_request` が `bail!` してピアが落ちる事故を構造的に防止し、帯域・メモリも節約）。
  - `Session::new_with_opts` のストレージファクトリに `RamPieceStoreFactory` を渡し、**Torrent データのディスク書き込みを 0 バイト**にする（※DHT ルーティング保存の `dht.json` は極小メタデータのため別扱いとし、必要なら `dht.persistence = None` で完全 0 バイト化可能）。

#### 退避アルゴリズム（`SelectEvictions` + `StrandedPartials`）
1. **通常 LRU 退避（Verified ピース限定）**:
   - 条件: `filled >= budget * 90 / 100`、定期スイープ `5s`（通知時は `50ms` デバウンス）。
   - 候補: `allocated > 0 && state == Verified && !in_protected_windows(piece_idx)`（未完成ピースは通常 LRU 対象外）。
   - 順序: `last_accessed` 昇順 → `piece_idx` 昇順。`released > filled - budget` で停止。
   - **退避時の必須不変条件（`Patch 1` で原子実行）**:
     1. `piece_tracker` 側で `inflight` および `hashing` でないことを確認。
     2. `have[piece] = false`、`chunk_status` クリア、**`queue_pieces[piece] = false` を明示**（Entei は `only_files = Some(vec![])` 運用。ここで `queue_pieces` を立てると窓外ピースが即再取得され「退避→再DL→退避」の無限ループになるため絶対に立てない。再取得は stream 窓 `priority_pieces` 経由のみ）。
     3. 統計の整合更新: `hns.have_bytes -= piece_len`（`selected` なら `needed_bytes += piece_len`）、`stats.have_bytes -= piece_len`、`per_file_bytes[file] -= size_in_file`（完了側 `update_file_have_on_piece_completed` も先頭で `have` ビットを確認して冪等化し、再取得・競合時でも二重加算を防止）。※累積メトリクス `downloaded_and_checked_bytes` は減算しない。
     4. `RamPieceStore` が 256 KiB チャンクを `ChunkPool` へ返却し `state = Empty`。
2. **保護ウィンドウ（`protected_windows`）と予算計算（Entei 補正を明記）**:
   - 本家式 `protected = budget / max(n, 1) * 85 / 100` の動的保護上限は Phase 4（Streamer 統合）で導入予定。Phase 1B 時点の `compute_protected_windows` は、Edge 保護（先頭・末尾の `edge_zone`）＋各アクティブストリームの可変 `readahead_bytes`（player 主導リレー: `clamp(budget / 4, 4 MiB, 32 MiB)`＝Android `16 MiB`／Desktop `32 MiB`、背景 head/tail prefetch: `8 MiB`）で制御する。
   - **Edge 保護**: 先頭 `edge_zone`（MKV 巨大 Attachments 検出時は `void.end` 起点）＋末尾 `edge_zone`。単一定義として `edge_zone = min(max(piece_len, base_edge), budget / 4)`（Desktop `base_edge = 8 MiB`、Android `base_edge = 4 MiB`）。
   - **Demand 保護**: 本家 `plan.go:91-96` 準拠で、ブロック中の Range 要求範囲（必要に応じ最大 `readahead` でクランプ）を保護（Phase 2 で本格導入）。
   - **退避頻度**: 定期スイープ `5s` 周期 ＋ `on_piece_completed` 閾値超過時の `Notify::notify_one` 即時起床（`50ms` デバウンス）。
3. **取り残し未完成ピース回収（`StrandedPartials`）**:
   - 本家 `torrent.go:16` / `evict.go:79-84` 準拠の **2 段判定**: 窓外かつ `last_accessed` が `STRANDED_IDLE = 20s` 超過の `Partial`/`Written` を候補抽出 → `write_count` スナップショット → `librqbit` 側で **`!inflight && !hashing`** を確認（ハッシュ検証中の解放による偽破損を完全防止）→ `write_count` 不変ならチャンク返却。

---

### 3.2 Adaptive Shield & Peer Ban（`piecestore/shield.go` 移植）

- **モード管理（`AdaptiveShield`）**:
  - 既定 `FAST`（Responsive ON）。`SHIELD_STEP_SECS = 30`、`SHIELD_CAP_SECS = 1800`（30 分）。
  - **2 回目破損遷移**: 1 回目のハッシュ不一致は監視（FAST 維持）、**2 回目（`count > 1`）で `STRICT` 遷移**（`Verified` のみ返却、idle タイムアウト `15s → 30s` へ 2 倍化）。
  - 1 秒周期 watchdog がクリーン連続時間 `clamp(30 * cycle, 30, 1800)` 秒で `FAST` 復帰（`count = 0, cycle = 0`）。シーク時の `reset()` は `active = false, count = 0` としつつ **`cycle` は維持**。
  - ピース単位で `responsive` 判定を固定（同一ピース途中で揺らさない）。
- **Peer Ban（`Patch 4` — KISS 縮小）**:
  - `librqbit` はハッシュ失敗時に既に当該ピアを切断・ピース再キューする（`live/mod.rs:2140-2185`）。単独犯判定の再発明や 30 日永続 BAN（プライバシー・掃除負債）は採らず、**セッション内メモリ限定で IP ごとの破損累積 `>= 3` 回で再接続拒否する軽量 BAN**（30 分 TTL 減衰＆上限 4096 IP、`to_canonical()` 正規化）に絞る。

---

### 3.3 Streamer & Piece Priority（`internal/streamer` 移植）

- **`StreamKind`**:
  - `Kind::Stream`: 本再生 HTTP Range。可変 `readahead_bytes`（本家式 `min(max(min_ra, total/n), total, protected)`、`total = max(min_ra, budget * 75 / 100)`。Android 64 MiB・`n=1` で最大 48 MiB、`n=3` で各 18 MiB に自動スケーリング）。
  - `Kind::Demand`: ブロック中のシーク先・末尾 Cues 読み。最優先ピン。
  - `Kind::Prefetch`: 先頭/末尾の事前ウォームアップ。ピンなし、Stall-Risk ON で即時一時停止。
- **Deadline の扱い（`librqbit` 統合方針）**:
  - `librqbit` には独立した deadline マップがないため、消費者 EWMA レート（`alpha = 0.3`、下限 `64 KiB/s`、2 秒更新・15 秒停止クリア）から算出した緊急度は **`priority_pieces` の優先順位ソートへ直接畳み込む**（`Demand pin > Stream Now/Next/Readahead > Prefetch`）。
- **非活動タイムアウト（固定タイムアウトとの明確な区別）**:
  - `IDLE_TIMEOUT_FAST = 15s` / `STRICT = 30s`（最終チャンク受信からの経過でストール判定）、`PARK_AFTER = 60s`。
- **Stall-Risk ヒステリシス（`streamer.rs` — `StallRisk` 構造体）**:
  - 直近 30 秒のリング（最小 5 サンプル）から goodput 分位点（buffer `10s..60s → q 0.10..0.50` 線形補間）を計算。`runway < 10s` で risk ON、`> 20s` で OFF。risk ON 中は背景 Prefetch を停止。
  - リングが空（15 秒非ゼロ goodput 無し）でもプレイヤーが消費中（`consume_idle == false`）なら、runway を 0 に強制して risk を ON に維持。goodput サンプル間隔は 900 ms（1 秒 tick のジッタによるサンプル欠落を防止）。

---

### 3.4 Seek-Master（HTTP Range 向け再構成）＋ MKV 仮想 Void 統合

| 要素 | Entei HTTP Range (`SeekSession`) での実装 |
|---|---|
| **Eager offset update** | 新 `Range: bytes=start-` 到着時、ヘッダ/テールプローブを除き `session.playhead_off` を原子更新 |
| **Atomic stream interrupt** | `|start - prev| > readahead`（ヘッダ/テール除く）検知時、旧 HTTP レスポンスの `CancellationToken` をキャンセル → 旧 `FileStream` が即 `Drop` され全ピアが新位置へ一瞬で切替 |
| **Tail probe detection** | 本家準拠で `tail_zone = clamp(file_len / 20, 64 MiB, 2 GiB)`（小ファイルは `file_len / 4` 上限）内の小範囲 Range（または `void` 後の末尾 Cues 位置）をテールプローブと判定し、`Kind::Demand` で処理して **`playhead_off` を動かさず本再生ストリームを切らない** |
| **MKV 71MB 巨大 Attachments 0ms スキップ** | Phase 0 で実装済みの `VoidAwareReader`（8 バイト VINT `0xEC 0x01 ...` 置換＋`watch` 待ち合わせ）を統合し、先頭 `edge_zone` と head bootstrap を自動的に `void.end` 起点へアンカー |

---

### 3.5 PEXChurn（`Patch 3` — KISS 方針）

- `librqbit 9.1.0` は既に `10x steal → reserve → 3x steal`＋`cancel_inflight_requests_for_piece` を備えている（`piece_tracker.rs:123-165`）。また `write_to_disk`（`live/mod.rs:1985-1993`）は非所有者ピアからの複製チャンクを破棄するため、本家式の「raw hedge 複製＋勝敗カウント」はそのまま移植できない。
- **KISS 判断**: Patch 3 は実益が明確な **PEXChurn（初回立ち上げ時の 3 秒プローブ → 必要 32 ピース窓を 1 つも持たない役立たずピアを切断＋ホスト単位 30 秒クールダウン・初回のみ 1 回 second-chance）** のみに絞る。TailHedge（`try_steal` の wall-clock ETA 化）は Phase 4 実測でストールが残る場合のみ追加検討（Phase 5）とする。

---

### 3.6 Android サブ秒（< 1.0s）再生開始と選択時 1 ファイル Warmup Cache（ユーザー確定仕様）

実機（Infinix X693 / Android 11）で「Streaming Sekarang」押下から **1 秒未満** で 1 フレーム目を表示するための 3 施策（すべて実装承認済み）：

1. **`:mpv` サービスの `/player/` 事前ウォームアップ**:
   - `/player/` マウント時に裏で `:mpv` サービスを `bindService` ＋ `MPVLib.create/init`（GPU `norm16` プローブ含む）まで完了させて待機し、再生ボタン押下時の起動遅延（約 180 ms）を **0 ms** に削減。`onPause` で再生停止して負荷を抑え、`/player/` 離脱時は即 `mpv_release` で libmpv/VO/EGL エンジン資源を即時破棄してバッテリー・メモリ負荷ゼロにする（`:mpv` サービスプロセス自体は Android OS の empty-service 回収に委ね、直後の再入場で kill 競合が起きない設計）。
2. **Responsive 即返し ＋ MKV 71MB 仮想 Void スキップ ＋ mpv 最小プローブ（Phase 0〜3）**:
   - 71.5 MB フォント待ちと SHA-1 完了待ちを排除。
3. **選択中 1 ファイル限定 Warmup Cache（L2 Head + L3 Tail・チェック時作成・切替時即置換）**（実装実態に同期）:
   - **モーダル一覧表示（`list_only` / 未チェック状態）**: **ダウンロード 0 バイト**を維持。`warmup_torrent_file` は空 `only_files = Some(vec![])` で session に追加するため、ピースは 1 つも通常 DL キューに入らない。
   - **動画 1 本にチェックを入れた瞬間**: その 1 ファイル分のみに限定し、空 `only_files` のまま短命 `FileStream`（`StreamKind::Prefetch`・`PREFETCH_STREAM_READAHEAD_BYTES`）で **先頭 Head ゾーン（`WARMUP_HEAD_BYTES` = 4 MiB）＋ 末尾 Tail ゾーン（`WARMUP_TAIL_BYTES` = 4 MiB）** を先行取得（45 s タイムアウト `WARMUP_PULL_TIMEOUT`）し、RAM（共有 `RamPieceStore`）およびアプリキャッシュ配下の `warmup/<info_hash>/<video_index>/`（`head.bin` / `tail.bin` ミラー）へ保存する。
   - **保護窓**: チェック時 `promote_warmup_pending` は warmed ファイルの `SelectedFileRange`（`offset_in_torrent` / `len`）を RAM registry に渡し、Head/Tail ピースが LRU 退避で消えないよう固定する。
   - **別の動画ファイルへチェックを切り替えた瞬間**: 前のファイルの `WarmupGuard` を drop し、pull を abort ＋ `warmup/` ディレクトリを **同 1 call で削除** して新ファイルへ切替（常に最大 1 ファイル分のみ保持）。pull は `CancellationToken` を持ち、teardown 競合時は `write_warmup_mirror` を呼ばずに即 return するため、削除後にキャッシュが復活しない。
   - **チェック解除（`cancel_torrent_warmup`）**: pull を abort ＋ cache dir を削除するが、entry 自体は保持する（`set_warmup(None)` のみ）。チェック ON → OFF → 再 ON や ON → OFF → そのまま再生（`select_torrent_files`）が同じハンドルを再利用でき、`UnknownTorrent` で行き止まりにならない。空 `only_files` で pull していたため、ディスク占有は cache dir 削除で 0 に戻る（0 バイト契約維持）。
   - **モーダルキャンセル・再生停止・アプリ終了・次回起動時**: 既存の自動クリーンアップ方針に従い、残存する Warmup Cache をすべて削除する（`on_exit` の `warmup::purge_root` ＋起動時 sweep）。

---

## 4. `crates/librqbit` 最小ローカルパッチ仕様（精査済み見積り）

| Patch | 対象ファイル | 追加・変更内容 | 規模目安 |
|---|---|---|---|
| **Patch 1** | `src/chunk_tracker.rs`, `src/piece_tracker.rs`, `src/torrent_state/live/mod.rs` | `mark_piece_evicted(piece)`（`inflight`/`hashing` ガード、`have=false`、`queue_pieces=false`、`chunk_status` クリア、`hns`/`stats`/`per_file_bytes` 減算）＋ `check_piece` 前後の `hashing: bool` フラグ管理 | ~90–120 行 |
| **Patch 2** | `src/storage/mod.rs`, `src/torrent_state/streaming.rs`, `src/torrent_state/live/mod.rs` | `TorrentStorage::readable_run(&self, file_id, offset) -> Option<u64>`（診断・クエリ API）、`TorrentStorage::pread_available(&self, file_id, offset, buf) -> anyhow::Result<Option<usize>>`（TOCTOU 安全な単一ロック原子読み出し）、`TorrentStorage::on_piece_hash_failed(piece)`（+ `Box<U>`/ミドルウェア転送）、`StreamOptions { readahead_bytes, kind, responsive }`（ピース単位ラッチ＋途中破損 `InvalidData` 防御）、`write_to_disk` 直後の `wake_streams_for_piece_progress` 発火 | ~250–320 行 |
| **Patch 3** | `src/torrent_state/live/mod.rs`, `src/torrent_state/live/peers/mod.rs` | `set_warmup_active(bool)` フック ＋ **PEXChurn**（3s プローブ → 32 ピース窓未所持ピア切断 ＋ ホスト単位 30s クールダウン） | ~120–150 行 |
| **Patch 4** | `src/session.rs`, `src/torrent_state/mod.rs`, `src/torrent_state/live/mod.rs` | ハッシュ検証失敗時の `on_corruption` コールバック通知 ＋ `PeerBanTracker`（セッション内メモリ限定・IP 正規化 `to_canonical()`・累積 3 回で inbound/outbound 再接続拒否・30 分 TTL 減衰＆上限 4096 IP） | ~140–180 行 |

---

## 5. 段階的実装ロードマップと検証計画（依存順序を整合済み）

| Phase | スコープ | 完了条件（検証基準） |
|---|---|---|
| **Phase 0（完了・実機確認へ）** | MKV 71MB 仮想 Void スキップ ＋ Android GPU `norm16` 動的判定 ＋ Desktop 透け防止 | ① 100 テスト通過・Clean APPROVE ② Infinix X693 実機で『けいおん！』10-bit HEVC が黒画面なし・71MB フォント 0ms スキップで再生 |
| **Phase 1（RAM-only 基盤）** | `crates/librqbit` ローカル化 ＋ **Patch 1 (`mark_piece_evicted` / `hashing`)** ＋ **Patch 2 前半（可変 `readahead_bytes` のみ）** ＋ `disable_upload = true` ＋ `RamPieceStore`（Global 64/256 MiB Verified-only LRU） | ① Torrent データのディスク書込 0 バイト ② 退避済みピースへ再シークして 100% 再取得＋`per_file_bytes`/`hns` 整合ユニットテスト通過 ③ Android 実機 RSS が 64 MiB 予算内に収束 |
| **Phase 2（Seek-Master・実装＋レビュー完了）** | `SeekSession`（旧 HTTP Range 強制中断・Tail/Header probe 非干渉・`HEAD` 非接触）＋ **Patch 2 後半（`StreamKind::Demand`/`Stream`/`Prefetch`）** ＋ `:mpv` `/player/` プレウォーム・離脱時 `mpv_release` | ① `relay.rs` 強制中断 & waker 発火・`Demand` ピン等テスト全 pass ② `librqbit` ティア順 21 テスト pass ③ `:mpv` warmup/release 37 テスト pass（実機ランダムシーク実測は次工程で併せて確認） |
| **Phase 3（Responsive & Shield・実装完了）** | **Patch 2 残（`readable_run` / `pread_available` / `write_chunk` wake / `on_piece_hash_failed`）** ＋ `AdaptiveShield`（1回目破損 watchdog 起動・2回目 STRICT・継続破損時タイマー延長・シーク `reset()`・`notify` 直列化）＋ **Patch 4（`on_corruption` / セッション内 Peer Ban）** | ① `shield.rs`（30s 境界 / 継続攻撃 / reset 後回復 / race 検証）＆ `piece_store`（チャンク跨ぎ `pread_available` / 短ピース / 破損破棄）pass ② `librqbit` 実ピア RAM fast-path 決定論的検証（`test_responsive_fast_path_serves_every_byte_when_have_stays_false`）＋ 途中破損 `InvalidData` アボート ＋ 再取得 `seq + 1` 誤アボート防止テスト pass（Android 実機 TTFF 計測は APK ビルド時） |
| **Phase 4（Streamer & PEXChurn・実装完了）** | `Streamer`（EWMA 消費速度・Stall-Risk ヒステリシス・Prefetch 抑制）＋ **Patch 3（PEXChurn 3s プローブ・30s クールダウン・second-chance・`set_warmup_active`）** | ① PEXChurn ユニットテスト 8 件 pass（3s プローブ、second-chance、30s クールダウン、ホスト単位性）② Streamer / EWMA / Stall-Risk ユニットテスト 17 件 pass（ヒステリシス、goodput=0 即 ON、クロスピース `readable_run`、`consume_idle` ガード）③ `tauri-plugin-modules` 206 テスト ＋ `librqbit` 110 テスト全緑通過 |
| **Phase 5（Warmup Cache・サブ秒確定）** | 動画チェック時・選択中 1 ファイル限定 `WarmupCache`（L2 Head + L3 Tail ストレージ保存／別動画チェックで即削除・切替／キャンセル時 entry 保持・終了時全消去）＋ 必要時 `try_steal` ETA 化 | ① コード実装済み・単体テスト pass（別動画切替時に旧 warmup ファイルが即削除されること・チェック解除後に再チェック／再生が `UnknownTorrent` にならないこと）② Infinix X693 実機で「Streaming Sekarang」→ 初回フレーム **< 1.0s** を 5 回中央値で実測達成（**コード実装済み／Infinix 実機未測定** — ルール #1742 準拠） |

---

## 6. 受容リスクと既知の留意事項

1. **Responsive モードの破損バイト送出リスク（受容事項）**: `FAST` モードでは SHA-1 完了前に mpv へバイトを返すため、初回破損チャンクが mpv のデコーダへ渡り一瞬のブロックノイズまたはフレームスキップが起き得る（2 回目で `STRICT` へ遷移し再発防止）。致命的な再生停止が発生した場合は `SeekSession` 側で自動シーク復帰する。
2. **Android 64 MiB 予算と 16 MiB ピース**: `edge_zone = min(max(piece_len, 4 MiB), budget / 4)` でクランプし、巨大ピース Torrent でも再生ウィンドウを圧迫しない。
3. **Android メモリ圧迫（`onTrimMemory`）**: バックグラウンド移行・再生停止時に `RamPieceStore` と `ChunkPool` を即時解放する。
4. **Phase 0 & Phase 1B レビューの既知の軽微指摘（LOW・非ブロッキング）**:
   - `mkv.rs:353-359`: 旧 `0xFF >> len` のコメント表現（`len == 8` は underflow ではなく 0 になる等価表現）。
   - `mkv.rs:319`: `start + VOID_HEADER_LEN <= end` は `end <= file_len` 検証後だが `saturating_sub` に統一可能。
   - `torrent.rs:94-98`: `HEADER_PROBE_TIMEOUT`（10s）の計測起点は `stream()` open 後（最悪 70s、GET 側は 15s で安全側タイムアウト）。
   - `torrent.rs:1278-1287`: 連続する同一趣旨のコメント段落の統合余地。
   - `tentacle` 新規分の一部行（`piece_store.rs`, `unit_set.rs`, `torrent.rs`）に `cargo fmt` 相当の微整形余地、および `pwrite_all_vectored` の 32 KiB 固定スタック化余地・`pwrite_impl` 上書き時の `Verified` 維持判定・`disable-upload` 下での prefetch 終了〜初回 GET 間のピア獲得待機（実セッション E2E で検証予定）あり（いずれも非ブロッキング）。
