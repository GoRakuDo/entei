// SPDX-License-Identifier: Apache-2.0
//
// IPC client for the libmpv extraction commands shipped in
// `plugins/tauri-plugin-mpv` (`mpv_list_subtitle_tracks`,
// `mpv_extract_subtitle_cues`, `mpv_extract_audio_pcm`).
//
// Unlike the playback mirrors in `tauri-bridge.ts`, these wrappers are the
// PRIMARY sync path for LazySync — a local file with an absolute path is fed
// straight to libmpv, which decodes MKV / FLAC / Opus that Chromium's
// `decodeAudioData` cannot touch. Failures therefore surface (they throw) so
// `handleSyncSubtitle` can report them, and only the standalone browser build
// is short-circuited with an explicit error.
//
// Argument names are the Tauri v2 wire contract: the Rust commands declare
// `path` / `track_id` with no `rename_all`, so the macro registers them as
// `path` / `trackId` on the JS side. `trackId` is `Option<i64>`, so a WRONG key
// is not an error — Tauri reads a missing optional key as `None` and silently
// falls back to "Japanese preferred", which is why this must stay camelCase.
//
// `mpv_extract_audio_pcm` replies with `AudioPcm { sample_rate, samples }`
// serialized as `#[serde(rename_all = "camelCase")]`, i.e. `sampleRate`.
//
//   mpv_list_subtitle_tracks(path)
//   mpv_extract_subtitle_cues(path, trackId)
//   mpv_extract_audio_pcm(path, trackId)
//
// `track_id = null` means "let libmpv pick" (Japanese preferred), which is the
// default every caller wants.

import { isTauri } from '@/features/player/tauri-bridge';
import { tracedInvoke } from '@/features/trace/trace-logger';

/** One embedded subtitle track as reported by libmpv's `track-list`. */
export interface EmbeddedTrack {
  id: number;
  lang: string | null;
  title: string | null;
  codec: string | null;
}

/** One subtitle cue extracted from an embedded track (plain text, no ASS). */
export interface ExtractedCue {
  /** Seconds from media start. */
  start: number;
  /** Seconds from media start. */
  end: number;
  text: string;
}

/** Decoded primary audio, already downsampled to mono by libmpv. */
export interface MpvAudioPcm {
  sampleRate: number;
  /** PCM samples as `f32`; libmpv hands over a plain array, we wrap it. */
  samples: Float32Array;
}

/**
 * Extracted subtitle/audio content is only reachable through the desktop app's
 * `plugin:mpv` IPC bridge. The browser build has no bridge and no absolute
 * paths, so it hits this error before any IPC call.
 */
const NON_TAURI_ERROR = 'subtitle extraction requires the Entei app';

function requireTauriInvoke(): (cmd: string, args?: Record<string, unknown>) => Promise<unknown> {
  if (!isTauri()) throw new Error(NON_TAURI_ERROR);
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (typeof invoke !== 'function') throw new Error(NON_TAURI_ERROR);
  return invoke;
}

/** List the embedded subtitle tracks of a local file. */
export async function mpvListSubtitleTracks(path: string): Promise<EmbeddedTrack[]> {
  const invoke = requireTauriInvoke();
  const result = (await invoke('plugin:mpv|mpv_list_subtitle_tracks', {
    path,
  })) as EmbeddedTrack[];
  return Array.isArray(result) ? result : [];
}

/** Extract every cue from one embedded subtitle track (`trackId` null = Japanese preferred). */
export async function mpvExtractSubtitleCues(
  path: string,
  trackId?: number,
): Promise<ExtractedCue[]> {
  const invoke = requireTauriInvoke();
  const result = (await invoke('plugin:mpv|mpv_extract_subtitle_cues', {
    path,
    trackId: trackId ?? null,
  })) as ExtractedCue[];
  return Array.isArray(result) ? result : [];
}

/** Extract the primary audio as mono f32 PCM (`trackId` null = Japanese preferred). */
export async function mpvExtractAudioPcm(
  path: string,
  trackId?: number,
): Promise<MpvAudioPcm> {
  const invoke = requireTauriInvoke();
  const raw = (await invoke('plugin:mpv|mpv_extract_audio_pcm', {
    path,
    trackId: trackId ?? null,
  })) as { sampleRate: number; samples: number[] } | null;
  if (!raw || !Array.isArray(raw.samples)) {
    throw new Error('invalid mpv audio pcm reply');
  }
  return { sampleRate: raw.sampleRate, samples: new Float32Array(raw.samples) };
}
