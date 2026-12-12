// SPDX-License-Identifier: Apache-2.0
//
// IPC client for the libmpv extraction commands (`mpv-extract-client.ts`).
// Pins three contracts the LazySync audio + embedded-subtitle path depends on:
//
// 1. exact command ids and snake_case argument names — a typo fails silently
//    against a Tauri v2 command that coerces camelCase → snake_case;
// 2. `samples: number[]` from Rust is wrapped into a `Float32Array`;
// 3. outside Tauri every wrapper rejects with an explicit error and never
//    touches `window.__TAURI_INTERNALS__`.

import { describe, it, expect, vi, afterEach } from 'bun:test';
import {
  mpvExtractAudioPcm,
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
    await expect(mpvExtractAudioPcm('Z:\\a.mkv')).rejects.toThrow(
      'subtitle extraction requires the Entei app',
    );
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

  it('wraps the Rust samples array into a Float32Array (camelCase reply)', async () => {
    const calls = installTauri(() => ({
      sampleRate: 16000,
      samples: [0, 0.5, -0.25],
    }));
    const pcm = await mpvExtractAudioPcm('Z:\\a.mkv');
    expect(pcm.sampleRate).toBe(16000);
    expect(pcm.samples).toBeInstanceOf(Float32Array);
    expect(Array.from(pcm.samples)).toEqual([0, 0.5, -0.25]);
    expect(calls[0]?.cmd).toBe('plugin:mpv|mpv_extract_audio_pcm');
    expect(calls[0]?.args).toEqual({ path: 'Z:\\a.mkv', trackId: null });
  });

  // Regression guard: the Rust `AudioPcm` is `#[serde(rename_all = "camelCase")]`,
  // so the wire field is `sampleRate`. A legacy snake_case reply is NOT read.
  it('reads sampleRate only from the camelCase reply field', async () => {
    installTauri(() => ({ sample_rate: 16000, samples: [0.5] }));
    const pcm = await mpvExtractAudioPcm('Z:\\a.mkv');
    expect(pcm.sampleRate).toBeUndefined();
    expect(Number.isFinite(pcm.sampleRate)).toBe(false);
  });

  // Regression guard: no snake_case key may reach the plugin. `trackId` is
  // `Option<i64>`, so Tauri silently reads a missing optional key as `None`.
  it('never sends snake_case IPC keys', async () => {
    const calls = installTauri(() => ({ sampleRate: 16000, samples: [] }));
    await mpvListSubtitleTracks('Z:\\a.mkv');
    await mpvExtractSubtitleCues('Z:\\a.mkv', 3);
    await mpvExtractAudioPcm('Z:\\a.mkv', 4);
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

  it('throws on a malformed audio reply', async () => {
    installTauri(() => ({ sampleRate: 16000 }));
    await expect(mpvExtractAudioPcm('Z:\\a.mkv')).rejects.toThrow(
      'invalid mpv audio pcm reply',
    );
  });
});
