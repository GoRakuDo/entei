// SPDX-License-Identifier: Apache-2.0
//
// IPC client for the libmpv extraction commands (`mpv-extract-client.ts`).
// Pins two contracts the LazySync embedded-subtitle path depends on:
//
// 1. exact command ids and camelCase argument names — a typo fails silently
//    against a Tauri v2 command that reads a missing optional key as `None`;
// 2. outside Tauri every wrapper rejects with an explicit error and never
//    touches `window.__TAURI_INTERNALS__`.
//
// The whole-file PCM command (and its `mpvExtractAudioPcm` wrapper) was removed:
// nothing called it, and it shipped a multi-hour `Vec<f32>` through JSON IPC.

import { describe, it, expect, vi, afterEach } from 'bun:test';
import { getTraceRecent, resetTraceState } from '@/features/trace/trace-logger';
import {
  mpvExtractSubtitleCues,
  mpvListSubtitleTracks,
} from '../src/features/player/mpv-extract-client';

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
  impl: (cmd: string, args?: Record<string, unknown>) => unknown = () => null,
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

function uninstallTauri(): void {
  delete internals().__TAURI_INTERNALS__;
}

afterEach(() => {
  uninstallTauri();
});

describe('mpv-extract-client — outside Tauri', () => {
  it('rejects every wrapper with the Entei-app error', async () => {
    await expect(mpvListSubtitleTracks('Z:\\a.mkv')).rejects.toThrow(
      'subtitle extraction requires the Entei app',
    );
    await expect(
      mpvExtractSubtitleCues('Z:\\a.mkv'),
    ).rejects.toThrow('subtitle extraction requires the Entei app');
    expect(internals().__TAURI_INTERNALS__).toBeUndefined();
  });
});

describe('mpv-extract-client — inside Tauri', () => {
  it('calls mpv_list_subtitle_tracks with a path arg', async () => {
    const calls = installTauri(() => [
      { id: 1, lang: 'jpn', title: 'JP', codec: 'ass' },
    ]);
    const tracks = await mpvListSubtitleTracks('Z:\\a.mkv');
    expect(tracks).toEqual([
      { id: 1, lang: 'jpn', title: 'JP', codec: 'ass' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd).toBe('plugin:mpv|mpv_list_subtitle_tracks');
    expect(calls[0]?.args).toEqual({ path: 'Z:\\a.mkv' });
  });

  it('sends trackId null when trackId is undefined', async () => {
    const calls = installTauri(() => []);
    await mpvExtractSubtitleCues('Z:\\a.mkv');
    expect(calls[0]?.cmd).toBe('plugin:mpv|mpv_extract_subtitle_cues');
    expect(calls[0]?.args).toEqual({ path: 'Z:\\a.mkv', trackId: null });
  });

  it('forwards a numeric trackId as a camelCase trackId arg', async () => {
    const calls = installTauri(() => [
      { start: 0, end: 1, text: 'hi' },
    ]);
    const cues = await mpvExtractSubtitleCues('Z:\\a.mkv', 2);
    expect(cues).toEqual([{ start: 0, end: 1, text: 'hi' }]);
    expect(calls[0]?.args).toEqual({ path: 'Z:\\a.mkv', trackId: 2 });
  });

  // Regression guard: no snake_case key may reach the plugin. `trackId` is
  // `Option<i64>`, so Tauri silently reads a missing optional key as `None`.
  it('never sends snake_case IPC keys', async () => {
    const calls = installTauri(() => []);
    await mpvListSubtitleTracks('Z:\\a.mkv');
    await mpvExtractSubtitleCues('Z:\\a.mkv', 3);
    for (const call of calls) {
      for (const key of Object.keys(call.args ?? {})) {
        expect(key.includes('_')).toBe(false);
      }
    }
  });

  it('returns [] for a missing track list instead of throwing', async () => {
    installTauri(() => null);
    expect(await mpvListSubtitleTracks('Z:\\a.mkv')).toEqual([]);
  });
});

describe('mpv-extract-client — the absolute path never reaches the journal', () => {
  it('records nothing for a successful extraction (raw invoke, not tracedInvoke)', async () => {
    resetTraceState();
    const calls = installTauri(() => [
      { id: 1, lang: 'jpn', title: 'JP', codec: 'ass' },
    ]);

    await mpvListSubtitleTracks('Z:\\Anime\\ep01.mkv');
    await mpvExtractSubtitleCues('Z:\\Anime\\ep01.mkv', 1);

    // The IPC really happened — this is not a "no call, therefore no row" pass.
    expect(calls).toHaveLength(2);
    // `tracedInvoke` would have journalled both calls WITH their path argument.
    // The extraction wrappers bypass it, so the 24 h trace file stays clean.
    expect(getTraceRecent()).toHaveLength(0);
    expect(JSON.stringify(getTraceRecent())).not.toContain('Anime');
  });

  it('records nothing for a failed extraction either', async () => {
    resetTraceState();
    installTauri(() => {
      throw new Error('failed to open Z:\\Anime\\ep01.mkv');
    });

    await expect(mpvExtractSubtitleCues('Z:\\Anime\\ep01.mkv')).rejects.toThrow(
      'failed to open',
    );

    // The wrapper throws to the caller (which decides how to report it); it
    // never journals the rejection itself, so the path is not persisted.
    expect(getTraceRecent()).toHaveLength(0);
  });
});
