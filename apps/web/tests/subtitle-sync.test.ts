// SPDX-License-Identifier: Apache-2.0
// JimakuSync IPC client contract tests. The Rust plugin (`plugin:subtitles`)
// is mocked at the IPC boundary — we capture the `tracedInvoke` command id +
// args and drive progress through the `listen` handler — so we can pin the
// exact wire contract the Player depends on:
//
//   1. the exact command ids and argument names (`driftCues`, `refCues`,
//      `pcmF32le`, `sampleRate` — Tauri v2's camelCase wire contract);
//   2. `Float32Array` → little-endian `f32` byte encoding;
//   3. progress events reach `onProgress`, and the `listen` subscription is
//      ALWAYS torn down (on success and on failure — no listener leak);
//   4. outside Tauri the client throws rather than silently mis-syncing.
// ---------------------------------------------------------------------------

import { describe, expect, it, vi, beforeEach, afterEach } from 'bun:test';

type InvokeCall = { cmd: string; args: Record<string, unknown> | undefined };

const invokeCalls: InvokeCall[] = [];
let invokeImpl: (cmd: string, args?: Record<string, unknown>) => unknown = () => [];

let unlistenCalls = 0;
let progressHandler: ((event: { payload: unknown }) => void) | null = null;

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(
    async (
      _name: string,
      handler: (event: { payload: unknown }) => void,
    ) => {
      progressHandler = handler;
      return () => {
        unlistenCalls += 1;
      };
    },
  ),
}));

vi.mock('@/features/player/tauri-bridge', () => ({
  isTauri: vi.fn(() => true),
}));

vi.mock('@/features/trace/trace-logger', () => ({
  tracedInvoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    invokeCalls.push({ cmd, args });
    return invokeImpl(cmd, args);
  }),
}));

import { isTauri } from '@/features/player/tauri-bridge';
import {
  jimakuSyncToAudio,
  jimakuSyncToReference,
  samplesToPcmF32Le,
} from '../src/features/player/jimaku-sync-client';
import type { SubtitleCue } from '../src/features/player/subtitle-reader';

function cue(id: number, start: number, text: string): SubtitleCue {
  return { id, start, end: start + 2, text };
}

/** Install a fake Tauri runtime + a canned plugin reply. */
function installTauri(impl?: typeof invokeImpl): void {
  vi.mocked(isTauri).mockReturnValue(true);
  if (impl) invokeImpl = impl;
}

beforeEach(() => {
  invokeCalls.length = 0;
  invokeImpl = () => [];
  unlistenCalls = 0;
  progressHandler = null;
  installTauri();
});

afterEach(() => {
  delete (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
});

/** Fire one progress event through the captured `listen` handler. */
function emitProgress(stage: string, fraction: number): void {
  if (!progressHandler) throw new Error('no progress listener registered');
  progressHandler({ payload: { stage, fraction } });
}

/** The single IPC call recorded so far (throws if none). */
function onlyCall(): { cmd: string; args: Record<string, unknown> | undefined } {
  const call = invokeCalls[0];
  if (!call) throw new Error('expected exactly one IPC call, got none');
  return call;
}

describe('samplesToPcmF32Le', () => {
  it('encodes f32 samples as little-endian bytes', () => {
    const bytes = samplesToPcmF32Le(new Float32Array([0.5, -0.5, 1, -1]));
    expect(Array.from(bytes)).toEqual([
      0x00, 0x00, 0x00, 0x3f, // 0.5
      0x00, 0x00, 0x00, 0xbf, // -0.5
      0x00, 0x00, 0x80, 0x3f, // 1
      0x00, 0x00, 0x80, 0xbf, // -1
    ]);
  });

  it('emits an empty buffer for empty input', () => {
    expect(samplesToPcmF32Le(new Float32Array(0)).byteLength).toBe(0);
  });
});

describe('jimakuSyncToReference', () => {
  it('invokes the reference command with correct argument names', async () => {
    const drift = [cue(0, 1, 'a')];
    const ref = [cue(0, 1.5, 'b')];
    invokeImpl = () => [{ id: 0, start: 1.5, end: 3.5, text: 'a' }];
    const result = await jimakuSyncToReference(drift, ref);
    expect(invokeCalls).toHaveLength(1);
    const call = onlyCall();
    expect(call.cmd).toBe('plugin:subtitles|jimaku_sync_to_reference');
    expect(call.args?.driftCues).toEqual([
      { id: 0, start: 1, end: 3, text: 'a' },
    ]);
    expect(call.args?.refCues).toEqual([
      { id: 0, start: 1.5, end: 3.5, text: 'b' },
    ]);
    expect(call.args?.pcmF32le).toBeUndefined();
    expect(result).toEqual([{ id: 0, start: 1.5, end: 3.5, text: 'a' }]);
  });

  it('relays progress and unlistens on completion', async () => {
    const progress: Array<[string, number]> = [];
    const done = jimakuSyncToReference([cue(0, 1, 'a')], [cue(0, 1, 'b')], {
      onProgress: (p) => progress.push([p.stage, p.fraction]),
    });
    emitProgress('align', 0.25);
    emitProgress('align', 0.75);
    await done;
    expect(progress).toEqual([
      ['align', 0.25],
      ['align', 0.75],
    ]);
    expect(unlistenCalls).toBe(1);
  });

  it('clamps out-of-range progress fractions', async () => {
    const progress: Array<[string, number]> = [];
    const done = jimakuSyncToReference([cue(0, 1, 'a')], [cue(0, 1, 'b')], {
      onProgress: (p) => progress.push([p.stage, p.fraction]),
    });
    emitProgress('align', 1.5);
    emitProgress('align', -0.5);
    await done;
    expect(progress).toEqual([
      ['align', 1],
      ['align', 0],
    ]);
  });
});

describe('jimakuSyncToAudio', () => {
  it('invokes the audio command with LE PCM bytes and sampleRate', async () => {
    const drift = [cue(0, 1, 'a')];
    const samples = new Float32Array([0.5]);
    invokeImpl = () => [{ id: 0, start: 1, end: 3, text: 'a' }];
    const result = await jimakuSyncToAudio(drift, samples, 16000);
    const call = onlyCall();
    expect(call.cmd).toBe('plugin:subtitles|jimaku_sync_to_audio');
    expect(call.args?.driftCues).toEqual([
      { id: 0, start: 1, end: 3, text: 'a' },
    ]);
    expect(Array.from(call.args?.pcmF32le as Uint8Array)).toEqual([
      0x00, 0x00, 0x00, 0x3f,
    ]);
    expect(call.args?.sampleRate).toBe(16000);
    expect(result).toEqual([{ id: 0, start: 1, end: 3, text: 'a' }]);
  });

  it('relays vad and align progress phases', async () => {
    const progress: Array<[string, number]> = [];
    const done = jimakuSyncToAudio(
      [cue(0, 1, 'a')],
      new Float32Array([1]),
      16000,
      { onProgress: (p) => progress.push([p.stage, p.fraction]) },
    );
    emitProgress('vad', 0.5);
    emitProgress('align', 1);
    await done;
    expect(progress).toEqual([
      ['vad', 0.5],
      ['align', 1],
    ]);
    expect(unlistenCalls).toBe(1);
  });

  it('rejects on IPC failure and still unlistens', async () => {
    invokeImpl = () => {
      throw new Error('vad exploded');
    };
    await expect(
      jimakuSyncToAudio([cue(0, 1, 'a')], new Float32Array([1]), 16000),
    ).rejects.toThrow('vad exploded');
    expect(unlistenCalls).toBe(1);
  });
});

describe('jimakuSyncToReference failure', () => {
  it('rejects on IPC failure and still unlistens', async () => {
    invokeImpl = () => {
      throw new Error('align failed');
    };
    await expect(
      jimakuSyncToReference([cue(0, 1, 'a')], [cue(0, 1, 'b')]),
    ).rejects.toThrow('align failed');
    expect(unlistenCalls).toBe(1);
  });
});

describe('outside Tauri', () => {
  it('throws instead of mis-syncing', async () => {
    vi.mocked(isTauri).mockReturnValue(false);
    await expect(
      jimakuSyncToReference([cue(0, 1, 'a')], [cue(0, 1, 'b')]),
    ).rejects.toThrow('subtitle sync requires the Entei app');
    await expect(
      jimakuSyncToAudio([cue(0, 1, 'a')], new Float32Array([1]), 16000),
    ).rejects.toThrow('subtitle sync requires the Entei app');
    expect(invokeCalls).toHaveLength(0);
  });
});

describe('cue text preservation', () => {
  it('returns cue text verbatim (ASS override tags intact)', async () => {
    const rawText = '{\\i1}Hello{\\i0} world';
    invokeImpl = () => [{ id: 0, start: 1, end: 3, text: rawText }];
    const result = await jimakuSyncToReference(
      [cue(0, 1, rawText)],
      [cue(0, 1, 'ref')],
    );
    expect(result[0]?.text).toBe(rawText);
  });
});

// Regression guard for the shipped `jimaku_sync_to_reference` failure
// (`invalid args ... missing required key driftCues`): the Rust commands declare
// snake_case parameters with no `rename_all`, so Tauri v2 registers them as
// camelCase. A snake_case key is NOT translated — the required ones fail the
// call, and `Option<_>` ones are silently read as `None` — so the key SET is
// pinned here for every function in the client.
describe('Tauri v2 argument contract (camelCase keys only)', () => {
  // Names that must never appear on the wire.
  const SNAKE_KEYS = [
    'drift_cues',
    'ref_cues',
    'pcm_f32le',
    'sample_rate',
    'track_id',
    'max_windows',
  ];

  function expectNoSnakeKeys(args: Record<string, unknown> | undefined): void {
    for (const key of SNAKE_KEYS) {
      expect(args?.[key]).toBeUndefined();
    }
  }

  it('jimakuSyncToReference sends exactly driftCues + refCues', async () => {
    invokeImpl = () => [];
    await jimakuSyncToReference([cue(0, 1, 'a')], [cue(0, 1, 'b')]);
    const args = onlyCall().args;
    expect(Object.keys(args ?? {}).sort()).toEqual(['driftCues', 'refCues']);
    expectNoSnakeKeys(args);
  });

  it('jimakuSyncToAudio sends exactly driftCues + pcmF32le + sampleRate', async () => {
    invokeImpl = () => [];
    await jimakuSyncToAudio([cue(0, 1, 'a')], new Float32Array([1]), 16000);
    const args = onlyCall().args;
    expect(Object.keys(args ?? {}).sort()).toEqual([
      'driftCues',
      'pcmF32le',
      'sampleRate',
    ]);
    expectNoSnakeKeys(args);
  });
});
