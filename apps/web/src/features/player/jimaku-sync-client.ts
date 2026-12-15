// SPDX-License-Identifier: Apache-2.0
//
// IPC client for the JimakuSync subtitle-sync engine (Rust, in-process).
// ---------------------------------------------------------------------------
// The sync engine is `plugins/tauri-plugin-subtitles`: it aligns a "drift"
// subtitle track onto a reference subtitle (`jimaku_sync_to_reference`) or onto
// speech detected in decoded mono PCM (`jimaku_sync_to_audio`) and returns
// RE-TIMED CUES (not re-serialized text). Returning cues keeps each cue's raw
// `text` byte-for-byte, so ASS override tags survive the round trip.
//
// Progress is published by the plugin on `jimaku-sync:progress` as
// `{ stage, fraction }`. We subscribe per call and ALWAYS unlisten on
// completion or failure, so no listener leaks across repeated syncs.
//
// Every IPC call goes through `tracedInvoke` (same journal as the rest of the
// bridge). Outside Tauri there is no engine — we throw rather than fall back,
// because a silent fallback would mis-sync a subtitle and look like a bug in
// the player. Worker/WASM fallbacks were retired.
//
// Argument names are the Tauri v2 contract: the Rust commands declare those
// parameters in snake_case with no `rename_all`, so the macro registers them as
// **camelCase** on the JS side (`driftCues`, `refCues`, `pcmF32le`,
// `sampleRate`, `trackId`, `maxWindows`). A snake_case key is not translated —
// a required one fails with `missing required key <camelName>`, and an
// `Option<_>` one is silently read as `None`.
// ---------------------------------------------------------------------------

import { listen } from '@tauri-apps/api/event';
import { isTauri } from '@/features/player/tauri-bridge';
import { tracedInvoke } from '@/features/trace/trace-logger';
import type { SubtitleCue } from '@/features/player/subtitle-reader';

/** Progress published by the engine: `stage` is "vad" or "align". */
export interface JimakuSyncProgress {
  stage: string;
  fraction: number;
}

/** Event name the Rust engine emits progress on. */
const JIMAKU_SYNC_PROGRESS_EVENT = 'jimaku-sync:progress';

/** The exact command ids the plugin registers (a typo here fails silently). */
const CMD_SYNC_TO_REFERENCE = 'plugin:subtitles|jimaku_sync_to_reference';
const CMD_SYNC_TO_AUDIO = 'plugin:subtitles|jimaku_sync_to_audio';
const CMD_SYNC_TO_AUDIO_FROM_FILE =
  'plugin:subtitles|jimaku_sync_to_audio_from_file';

/** Coerce one raw IPC cue into a `SubtitleCue`, or null when malformed. */
function normalizeCue(raw: unknown): SubtitleCue | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = raw as Record<string, unknown>;
  if (
    typeof value.start !== 'number' ||
    typeof value.end !== 'number' ||
    typeof value.text !== 'string'
  ) {
    return null;
  }
  return {
    id: typeof value.id === 'number' ? value.id : 0,
    start: value.start,
    end: value.end,
    text: value.text,
  };
}

/** Coerce the plugin's cue array reply, dropping malformed rows. */
function normalizeCues(raw: unknown): SubtitleCue[] {
  if (!Array.isArray(raw)) return [];
  const cues: SubtitleCue[] = [];
  for (const item of raw) {
    const cue = normalizeCue(item);
    if (cue) cues.push(cue);
  }
  return cues;
}

/** Encode one `f32` as little-endian bytes (Web is LE, but be explicit). */
function pushF32Le(out: Uint8Array, offset: number, value: number): void {
  new DataView(out.buffer).setFloat32(offset, value, true);
}

/**
 * Convert mono `f32` samples to the little-endian byte buffer the plugin
 * expects (`pcmF32le`). Copies through a fresh buffer so a caller's
 * `Float32Array` view/offset never leaks into the IPC payload.
 */
export function samplesToPcmF32Le(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 4);
  for (let i = 0; i < samples.length; i += 1) {
    // `samples[i]` is `number | undefined` under noUncheckedIndexedAccess;
    // a trailing hole encodes as 0 (same as a sample value of 0).
    pushF32Le(bytes, i * 4, samples[i] ?? 0);
  }
  return bytes;
}

/** Subscribe to progress for ONE sync call; returns an always-safe unlisten. */
async function subscribeProgress(
  onProgress: (p: JimakuSyncProgress) => void,
): Promise<() => void> {
  return listen<unknown>(JIMAKU_SYNC_PROGRESS_EVENT, (event) => {
    const payload = event.payload;
    if (typeof payload !== 'object' || payload === null) return;
    const { stage, fraction } = payload as Record<string, unknown>;
    if (typeof stage !== 'string' || typeof fraction !== 'number') return;
    onProgress({ stage, fraction: Math.min(1, Math.max(0, fraction)) });
  }).then((stop) => stop);
}

/** Shape a cue for the wire (mirror of the plugin's `SubtitleCue`). */
function toWireCue(cue: SubtitleCue): Record<string, unknown> {
  return { id: cue.id, start: cue.start, end: cue.end, text: cue.text };
}

/**
 * Align a drift subtitle track onto a reference subtitle's timings
 * (subtitle-to-subtitle). Returns re-timed cues; the input text is untouched.
 */
export async function jimakuSyncToReference(
  driftCues: SubtitleCue[],
  refCues: SubtitleCue[],
  opts?: { onProgress?: (p: JimakuSyncProgress) => void },
): Promise<SubtitleCue[]> {
  if (!isTauri()) {
    throw new Error('subtitle sync requires the Entei app');
  }
  let unlisten: (() => void) | null = null;
  try {
    unlisten = await subscribeProgress((p) => opts?.onProgress?.(p));
  } catch {
    /* Progress is best-effort: a missing event bridge must not fail the sync. */
  }
  try {
    const raw = await tracedInvoke(CMD_SYNC_TO_REFERENCE, {
      driftCues: driftCues.map(toWireCue),
      refCues: refCues.map(toWireCue),
    });
    return normalizeCues(raw);
  } finally {
    unlisten?.();
  }
}

/**
 * Align a drift subtitle track onto speech detected in mono PCM
 * (subtitle-to-audio). `samples` is 16 kHz mono (the Player's
 * `decodeToMono16k` output); encoding to little-endian `f32` bytes happens
 * here, so the caller passes samples directly.
 */
export async function jimakuSyncToAudio(
  driftCues: SubtitleCue[],
  samples: Float32Array,
  sampleRate: number,
  opts?: { onProgress?: (p: JimakuSyncProgress) => void },
): Promise<SubtitleCue[]> {
  if (!isTauri()) {
    throw new Error('subtitle sync requires the Entei app');
  }
  let unlisten: (() => void) | null = null;
  try {
    unlisten = await subscribeProgress((p) => opts?.onProgress?.(p));
  } catch {
    /* Progress is best-effort: a missing event bridge must not fail the sync. */
  }
  try {
    const raw = await tracedInvoke(CMD_SYNC_TO_AUDIO, {
      driftCues: driftCues.map(toWireCue),
      // Pass the byte buffer directly (not `Array.from`) so a multi-minute
      // PCM window is not inflated into a JSON number array over IPC.
      pcmF32le: samplesToPcmF32Le(samples),
      sampleRate,
    });
    return normalizeCues(raw);
  } finally {
    unlisten?.();
  }
}

/**
 * Align a drift subtitle track onto speech in a LOCAL FILE's own audio track,
 * decoding the PCM in-process on the Rust side (no PCM crosses IPC). This is
 * the low-memory path: a 4-hour film does not materialise its samples in the
 * webview.
 *
 * `trackId` is an mpv subtitle/audio track id; `null` lets the engine prefer
 * the Japanese audio track. `vad` mirrors `jimakuSyncToAudio`.
 *
 * `path` may be ANY URL libmpv can open — not just a filesystem path. Torrent
 * playback uses the local relay URL (`http://127.0.0.1:<port>/…`), which mpv
 * streams from the same way it opens a file.
 *
 * `maxWindows` caps how many sampled windows the engine decodes (`None` = the
 * default head/middle/tail, `Some(1)` = head only). Head-only is the torrent
 * contract: reading the middle/tail makes the relay fetch the BACK of a file
 * that is still downloading.
 */
export async function jimakuSyncToAudioFromFile(
  path: string,
  driftCues: SubtitleCue[],
  trackId: number | null,
  opts?: {
    onProgress?: (p: JimakuSyncProgress) => void;
    maxWindows?: number;
  },
): Promise<SubtitleCue[]> {
  if (!isTauri()) {
    throw new Error('subtitle sync requires the Entei app');
  }
  let unlisten: (() => void) | null = null;
  try {
    unlisten = await subscribeProgress((p) => opts?.onProgress?.(p));
  } catch {
    /* Progress is best-effort: a missing event bridge must not fail the sync. */
  }
  try {
    const raw = await tracedInvoke(CMD_SYNC_TO_AUDIO_FROM_FILE, {
      path,
      driftCues: driftCues.map(toWireCue),
      trackId,
      // Rust treats `None` / `""` the same (default EarshotVad); omit when
      // unset so the payload stays minimal.
      vad: null,
      // `null` keeps the default three windows; a number caps the sample count.
      // Normalized here as well: a 0 / negative / fractional window cap would
      // make the engine sample nothing (or round unpredictably), so the JS side
      // guarantees a whole number >= 1 before it ever crosses IPC. A non-finite
      // value (NaN / ±Infinity — `Math.max(1, NaN)` is NaN, `Math.floor(Inf)` is
      // Inf) cannot be clamped into that guarantee, so it degrades to `null`
      // (= the engine default) instead of sending garbage.
      maxWindows:
        opts?.maxWindows === undefined || !Number.isFinite(opts.maxWindows)
          ? null
          : Math.max(1, Math.floor(opts.maxWindows)),
    });
    return normalizeCues(raw);
  } finally {
    unlisten?.();
  }
}
