// SPDX-License-Identifier: Apache-2.0
//
// Subtitle-sync wrapper — thin facade over the JimakuSync IPC client.
// ---------------------------------------------------------------------------
// The sync engine is the Rust `plugins/tauri-plugin-subtitles` (JimakuSync),
// called in-process over IPC. The previous browser-side Web Worker + WASM
// path is RETIRED and its assets deleted.
//
// Both entry points return RE-TIMED CUES (`SubtitleCue[]`), not re-serialized
// subtitle text. A cue's `text` carries the raw source line — for ASS that
// includes `{...}` override tags — which a parse→serialize round trip would
// mangle. Applying cues directly keeps every style tag byte-for-byte.
//
// The caller decodes nothing here: it supplies the drift cues plus either a
// reference subtitle's cues or mono 16 kHz `f32` PCM (the Player's
// `decodeToMono16k` output).
// ---------------------------------------------------------------------------

import {
  jimakuSyncToAudio as syncToAudio,
  jimakuSyncToAudioFromFile as syncToAudioFromFile,
  jimakuSyncToReference as syncToReference,
  type JimakuSyncProgress,
} from './jimaku-sync-client';
import type { SubtitleCue } from './subtitle-reader';

export type { JimakuSyncProgress };

/** Options shared by both sync directions. */
export interface SubtitleSyncOptions {
  /** Sub-to-audio progress: `stage` is "vad" | "align". */
  onProgress?: (stage: string, fraction: number) => void;
  /**
   * `syncSubtitleToAudioFromFile` only: cap the number of sampled windows the
   * engine decodes. Omitted = the default head/middle/tail; `1` = head only.
   * Torrent passes `1` because the relay would otherwise pull the tail of a
   * file that is still downloading.
   */
  maxWindows?: number;
}

/**
 * Align a subtitle's cues to a reference subtitle's timings (sub-to-sub).
 * Returns re-timed drift cues; each cue's `text` is preserved verbatim.
 */
export function syncSubtitleToReference(
  driftCues: SubtitleCue[],
  refCues: SubtitleCue[],
  options: SubtitleSyncOptions = {},
): Promise<SubtitleCue[]> {
  return syncToReference(driftCues, refCues, {
    onProgress: (p) => options.onProgress?.(p.stage, p.fraction),
  });
}

/**
 * Align a subtitle's cues to speech in mono PCM samples (sub-to-audio).
 * The caller decodes audio via the native pipeline (`decodeToMono16k`).
 */
export function syncSubtitleToAudio(
  driftCues: SubtitleCue[],
  samples: Float32Array,
  sampleRate: number,
  options: SubtitleSyncOptions = {},
): Promise<SubtitleCue[]> {
  return syncToAudio(driftCues, samples, sampleRate, {
    onProgress: (p) => options.onProgress?.(p.stage, p.fraction),
  });
}

/**
 * Align a subtitle's cues to speech in a LOCAL FILE's own audio track,
 * decoded in-process on the Rust side (PCM never crosses IPC). Use this for
 * MKV / long files where materialising PCM in the webview is wasteful.
 * `trackId` is an mpv audio track id; `null` lets the engine prefer Japanese.
 * `path` may be a filesystem path or any libmpv-openable URL (torrent relay).
 */
export function syncSubtitleToAudioFromFile(
  path: string,
  driftCues: SubtitleCue[],
  trackId: number | null,
  options: SubtitleSyncOptions = {},
): Promise<SubtitleCue[]> {
  return syncToAudioFromFile(path, driftCues, trackId, {
    onProgress: (p) => options.onProgress?.(p.stage, p.fraction),
    maxWindows: options.maxWindows,
  });
}
