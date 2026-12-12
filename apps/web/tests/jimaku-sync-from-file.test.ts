// SPDX-License-Identifier: Apache-2.0
//
// IPC contract for `jimaku_sync_to_audio_from_file` (TORRENT audio sync).
// ---------------------------------------------------------------------------
// The torrent path feeds libmpv the local relay URL instead of a filesystem
// path and caps the sample budget to the HEAD window (`max_windows: 1`), so a
// still-downloading file is never pulled from its tail. These assertions pin
// the three things that would silently break it:
//
// 1. the exact command id and snake_case argument names;
// 2. `max_windows` is sent explicitly (`null` by default = head/middle/tail,
//    `1` = head only) — an omitted key would fail Tauri's arg deserialization;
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
  it('sends the relay URL plus an explicit null max_windows by default', async () => {
    const calls = installTauri(() => [{ start: 1.5, end: 3, text: 'halo' }]);
    const synced = await jimakuSyncToAudioFromFile(RELAY, CUES, null);
    expect(synced).toEqual([{ id: 0, start: 1.5, end: 3, text: 'halo' }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd).toBe(
      'plugin:subtitles|jimaku_sync_to_audio_from_file',
    );
    expect(calls[0]?.args).toEqual({
      path: RELAY,
      drift_cues: [{ id: 3, start: 1.5, end: 3, text: 'halo' }],
      track_id: null,
      vad: null,
      // `null` = engine default (head / middle / tail).
      max_windows: null,
    });
  });

  it('forwards maxWindows as max_windows (torrent = head window only)', async () => {
    const calls = installTauri(() => []);
    await jimakuSyncToAudioFromFile(RELAY, CUES, null, { maxWindows: 1 });
    expect(calls[0]?.args?.max_windows).toBe(1);
  });

  it('keeps the filesystem-path signature untouched (3 windows)', async () => {
    const calls = installTauri(() => []);
    await jimakuSyncToAudioFromFile('Z:\\anime\\ep01.mkv', CUES, 2);
    expect(calls[0]?.args).toMatchObject({
      path: 'Z:\\anime\\ep01.mkv',
      track_id: 2,
      max_windows: null,
    });
  });

  it('syncSubtitleToAudioFromFile forwards maxWindows', async () => {
    const calls = installTauri(() => []);
    await syncSubtitleToAudioFromFile(RELAY, CUES, null, { maxWindows: 1 });
    expect(calls[0]?.cmd).toBe(
      'plugin:subtitles|jimaku_sync_to_audio_from_file',
    );
    expect(calls[0]?.args?.max_windows).toBe(1);
    expect(calls[0]?.args?.path).toBe(RELAY);
  });

  it('rejects outside Tauri without touching the internals', async () => {
    await expect(
      jimakuSyncToAudioFromFile(RELAY, CUES, null),
    ).rejects.toThrow('subtitle sync requires the Entei app');
    expect(internals().__TAURI_INTERNALS__).toBeUndefined();
  });
});
