/**
 * `mpv_load` — the absolute path stays out of the trace journal.
 * ---------------------------------------------------------------------------
 * The desktop Player hands libmpv the media's ABSOLUTE local path
 * (`Z:\Anime\ep01.mkv`, a UNC share, or a POSIX path). That path identifies the
 * user's private file layout, so the module promises it is never persisted —
 * and the 24 h JSONL trace file is persistence.
 *
 * `tracedInvoke`'s `sanitize()` only redacts secret-like keys (token, cookie,
 * api_key, …) and deliberately KEEPS `url`, so routing `mpv_load` through the
 * journal would write the path to disk. This file pins the contract that made
 * it bypass the journal instead:
 *
 * - the command still reaches the engine with the REAL path (mpv cannot open a
 *   basename), so nothing is "fixed" by mangling the argument;
 * - a SUCCESS records nothing at all;
 * - a FAILURE is recorded, but with the command name only.
 * ---------------------------------------------------------------------------
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { getTraceRecent, resetTraceState } from '@/features/trace/trace-logger';
import { mpvLoad } from '@/features/player/tauri-bridge';

interface Internals {
  __TAURI_INTERNALS__?: {
    invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
}

const internals = (): Internals => globalThis as unknown as Internals;

const ABSOLUTE_PATH = 'Z:\\Anime\\ep01.mkv';

type InvokeSpy = ReturnType<typeof vi.fn>;

function installTauri(
  impl: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>,
): InvokeSpy {
  const invoke = vi.fn(impl);
  internals().__TAURI_INTERNALS__ = { invoke };
  return invoke;
}

/** Every string the journal ever held, flattened for a substring search. */
function journaledText(): string {
  return JSON.stringify(getTraceRecent());
}

beforeEach(() => {
  resetTraceState();
});

afterEach(() => {
  resetTraceState();
  delete internals().__TAURI_INTERNALS__;
  vi.restoreAllMocks();
});

describe('mpvLoad — the engine gets the real path', () => {
  it('sends the absolute path to `plugin:mpv|mpv_load`', async () => {
    const invoke = installTauri(async () => null);

    await mpvLoad(ABSOLUTE_PATH);

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0]).toEqual([
      'plugin:mpv|mpv_load',
      { url: ABSOLUTE_PATH },
    ]);
  });

  it('refuses a `blob:` object URL without any IPC', async () => {
    const invoke = installTauri(async () => null);

    await mpvLoad('blob:http://localhost/1234');

    expect(invoke).not.toHaveBeenCalled();
    expect(getTraceRecent()).toHaveLength(0);
  });
});

describe('mpvLoad — the path never reaches the journal', () => {
  it('records nothing on a successful load', async () => {
    installTauri(async () => null);

    await mpvLoad(ABSOLUTE_PATH);

    expect(getTraceRecent()).toHaveLength(0);
    expect(journaledText()).not.toContain('Anime');
  });

  it('records a failed load with the command name only', async () => {
    installTauri(async () => {
      throw new Error('libmpv missing');
    });

    await mpvLoad(ABSOLUTE_PATH);

    const rows = getTraceRecent();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.event).toBe('invoke_error');
    expect(rows[0]?.data.cmd).toBe('plugin:mpv|mpv_load');
    // The failure must still be diagnosable — but without the path.
    expect(journaledText()).toContain('libmpv missing');
    expect(journaledText()).not.toContain('Anime');
    expect(journaledText()).not.toContain('.mkv');
  });
});
