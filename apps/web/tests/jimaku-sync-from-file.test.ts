// SPDX-License-Identifier: Apache-2.0
//
// IPC contract for `jimaku_sync_to_audio_from_file` (TORRENT audio sync).
// ---------------------------------------------------------------------------
// The torrent path feeds libmpv the local relay URL instead of a filesystem
// path and caps the sample budget to the HEAD window (`maxWindows: 1`), so a
// still-downloading file is never pulled from its tail. These assertions pin
// the three things that would silently break it:
//
// 1. the exact command id and camelCase argument names — Tauri v2 registers
//    the Rust `drift_cues` / `track_id` / `max_windows` parameters as
//    `driftCues` / `trackId` / `maxWindows`, and a snake_case key is NOT
//    translated (the required ones fail with `invalid args`, the `Option<_>`
//    ones are silently read as `None`, which silently drops the head-only
//    window cap);
// 2. `maxWindows` is sent explicitly (`null` by default = head/middle/tail,
//    `1` = head only) — an omitted key would fall back to the default too;
// 3. the wrapper in `subtitle-sync.ts` forwards `maxWindows` unchanged.

import { describe, it, expect, vi, afterEach } from 'bun:test';
import {
  jimakuSyncToAudioFromFile,
} from '../src/features/player/jimaku-sync-client';
import { syncSubtitleToAudioFromFile } from '../src/features/player/subtitle-sync';
import type { SubtitleCue } from '../src/features/player/subtitle-reader';

type InvokeCall = { cmd: string; args: Record<string, unknown> | undefined };

interface InternalsWindow {
  __TAURI_INTERNALS__?: {
    invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
}

function internals(): InternalsWindow {
  return globalThis as unknown as InternalsWindow;
}

function installTauri(
  impl: (cmd: string, args?: Record<string, unknown>) => unknown = () => [],
): InvokeCall[] {
  const calls: InvokeCall[] = [];
  internals().__TAURI_INTERNALS__ = {
    invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, args });
      return impl(cmd, args);
    }),
  };
  return calls;
}

afterEach(() => {
  delete internals().__TAURI_INTERNALS__;
});

const CUES: SubtitleCue[] = [{ id: 3, start: 1.5, end: 3, text: 'halo' }];
const RELAY = 'http://127.0.0.1:45678/stream/video.mkv';

describe('jimaku_sync_to_audio_from_file — IPC contract', () => {
  it('sends the relay URL plus an explicit null maxWindows by default', async () => {
    const calls = installTauri(() => [{ start: 1.5, end: 3, text: 'halo' }]);
    const synced = await jimakuSyncToAudioFromFile(RELAY, CUES, null);
    expect(synced).toEqual([{ id: 0, start: 1.5, end: 3, text: 'halo' }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd).toBe(
      'plugin:subtitles|jimaku_sync_to_audio_from_file',
    );
    expect(calls[0]?.args).toEqual({
      path: RELAY,
      driftCues: [{ id: 3, start: 1.5, end: 3, text: 'halo' }],
      trackId: null,
      vad: null,
      // `null` = engine default (head / middle / tail).
      maxWindows: null,
    });
    // No snake_case key may ride along: Tauri would ignore it silently.
    for (const key of [
      'drift_cues',
      'ref_cues',
      'pcm_f32le',
      'sample_rate',
      'track_id',
      'max_windows',
    ]) {
      expect(calls[0]?.args?.[key]).toBeUndefined();
    }
  });

  it('forwards maxWindows as maxWindows (torrent = head window only)', async () => {
    const calls = installTauri(() => []);
    await jimakuSyncToAudioFromFile(RELAY, CUES, null, { maxWindows: 1 });
    expect(calls[0]?.args?.maxWindows).toBe(1);
  });

  it('normalizes maxWindows to a whole number >= 1 before IPC', async () => {
    // A 0 / negative / fractional window cap would make the engine sample
    // nothing (or round unpredictably), so the JS side clamps it first.
    const calls = installTauri(() => []);
    await jimakuSyncToAudioFromFile(RELAY, CUES, null, { maxWindows: 0 });
    await jimakuSyncToAudioFromFile(RELAY, CUES, null, { maxWindows: -3 });
    await jimakuSyncToAudioFromFile(RELAY, CUES, null, { maxWindows: 2.7 });
    expect(calls[0]?.args?.maxWindows).toBe(1);
    expect(calls[1]?.args?.maxWindows).toBe(1);
    expect(calls[2]?.args?.maxWindows).toBe(2);
  });

  it('degrades non-finite maxWindows to null (engine default) instead of NaN/Infinity', async () => {
    // `Math.max(1, Math.floor(NaN))` is NaN and `Math.floor(Infinity)` is
    // Infinity, so the clamp alone does NOT guarantee "whole number >= 1".
    const calls = installTauri(() => []);
    await jimakuSyncToAudioFromFile(RELAY, CUES, null, { maxWindows: Number.NaN });
    await jimakuSyncToAudioFromFile(RELAY, CUES, null, {
      maxWindows: Number.POSITIVE_INFINITY,
    });
    await jimakuSyncToAudioFromFile(RELAY, CUES, null, {
      maxWindows: Number.NEGATIVE_INFINITY,
    });
    expect(calls[0]?.args?.maxWindows).toBeNull();
    expect(calls[1]?.args?.maxWindows).toBeNull();
    expect(calls[2]?.args?.maxWindows).toBeNull();
  });

  it('keeps the filesystem-path signature untouched (3 windows)', async () => {
    const calls = installTauri(() => []);
    await jimakuSyncToAudioFromFile('Z:\\anime\\ep01.mkv', CUES, 2);
    expect(calls[0]?.args).toMatchObject({
      path: 'Z:\\anime\\ep01.mkv',
      trackId: 2,
      maxWindows: null,
    });
  });

  it('syncSubtitleToAudioFromFile forwards maxWindows', async () => {
    const calls = installTauri(() => []);
    await syncSubtitleToAudioFromFile(RELAY, CUES, null, { maxWindows: 1 });
    expect(calls[0]?.cmd).toBe(
      'plugin:subtitles|jimaku_sync_to_audio_from_file',
    );
    expect(calls[0]?.args?.maxWindows).toBe(1);
    expect(calls[0]?.args?.path).toBe(RELAY);
  });

  it('rejects outside Tauri without touching the internals', async () => {
    await expect(
      jimakuSyncToAudioFromFile(RELAY, CUES, null),
    ).rejects.toThrow('subtitle sync requires the Entei app');
    expect(internals().__TAURI_INTERNALS__).toBeUndefined();
  });
});
