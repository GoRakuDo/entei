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
import { mpvLoad, redactLocalPaths } from '@/features/player/tauri-bridge';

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

  // The engine is free to echo the argument it was handed — today's Rust
  // commands do not, but nothing in the contract stops a future one from
  // answering `failed to load <path>`. `traceError` persists `error.message`
  // verbatim (`sanitize()` only strips secrets), so `mpvInvokePath` redacts
  // path-shaped runs BEFORE journalling. These cases pin that redaction.
  it('redacts a path echoed back in the rejection message', async () => {
    installTauri(async () => {
      throw new Error(`failed to load ${ABSOLUTE_PATH}`);
    });

    await mpvLoad(ABSOLUTE_PATH);

    const text = journaledText();
    expect(getTraceRecent()).toHaveLength(1);
    expect(text).not.toContain('Anime');
    expect(text).not.toContain('.mkv');
    expect(text).not.toContain('Z:');
    // Still diagnosable: the failure shape survives, the path does not.
    expect(text).toContain('failed to load');
    expect(text).toContain('<path>');
  });

  it('redacts a POSIX path, a UNC share and a bare file name', async () => {
    const cases = [
      '/mnt/nas/anime/ep01.mkv',
      '\\\\nas\\anime\\ep01.mkv',
      'ep01.mkv',
    ];
    for (const leaked of cases) {
      resetTraceState();
      installTauri(async () => {
        throw new Error(`cannot open ${leaked}`);
      });

      await mpvLoad(ABSOLUTE_PATH);

      const text = journaledText();
      expect(text).toContain('cannot open');
      expect(text).not.toContain('anime');
      expect(text).not.toContain('.mkv');
    }
  });

  it('keeps a host:port URL in the message readable', async () => {
    // The drive-letter rule must not eat `http://` — otherwise every relay /
    // libmpv URL error would lose the only useful part of its message.
    installTauri(async () => {
      throw new Error('cannot open http://127.0.0.1:8765/stream/abc');
    });

    await mpvLoad(ABSOLUTE_PATH);

    expect(journaledText()).toContain('http://127.0.0.1:8765/stream/abc');
  });

  it('keeps a URL that ends in a media extension intact, yet redacts a bare name', async () => {
    // The bare-file-name rule looks behind itself for `[A-Za-z0-9_:/.\-]`, so
    // `https://example.com/ep01.mkv` stays whole while a file name that starts a
    // word (`cannot open ep01.mkv`) is still rewritten. Both halves are pinned
    // here: a look-behind that is too wide leaks a private name, one that is
    // absent mangles the only useful part of a relay/engine URL.
    const cases = [
      { message: 'cannot open https://example.com/ep01.mkv', expectIntact: true },
      { message: 'cannot open ep01.mkv', expectIntact: false },
    ];
    for (const { message, expectIntact } of cases) {
      resetTraceState();
      installTauri(async () => {
        throw new Error(message);
      });

      await mpvLoad(ABSOLUTE_PATH);

      const text = journaledText();
      expect(text).toContain('cannot open');
      if (expectIntact) {
        expect(text).toContain(message);
        expect(text).not.toContain('<path>');
      } else {
        expect(text).toContain('<path>');
        expect(text).not.toContain('ep01.mkv');
      }
    }
  });

  it('leaves a slash-bearing token that is not a path readable', async () => {
    // The relative rule used to panic on any `a/b` run, so an engine message
    // that names a LIBRARY or a CODEC instead of a file lost its diagnostic
    // value: `cannot open lib/mpv` became `cannot open <path>` and
    // `cannot open ffmpeg: video/mkv codec` became
    // `cannot open ffmpeg: <path> codec`. The rule now requires the final
    // segment to end in a media extension, matching the `Anime/ep01.mkv`
    // examples in its own comment.
    const cases = ['cannot open lib/mpv', 'cannot open ffmpeg: video/mkv codec'];
    for (const message of cases) {
      resetTraceState();
      installTauri(async () => {
        throw new Error(message);
      });

      await mpvLoad(ABSOLUTE_PATH);

      const text = journaledText();
      expect(text).toContain(message);
      expect(text).not.toContain('<path>');
    }
  });

  it('still redacts a relative path that ends in a media extension', async () => {
    const cases = ['Anime/ep01.mkv', 'Anime/EP01.MKV', 'sub/dir/日本語.srt'];
    for (const leaked of cases) {
      resetTraceState();
      installTauri(async () => {
        throw new Error(`cannot open ${leaked}`);
      });

      await mpvLoad(ABSOLUTE_PATH);

      const text = journaledText();
      expect(text).toContain('cannot open <path>');
      expect(text).not.toContain('Anime');
      expect(text).not.toContain('sub/dir');
      expect(text).not.toContain('日本語');
    }
  });

  it('keeps a URL intact under the extension-qualified relative rule', () => {
    const cases = ['https://example.com/ep01.mkv', 'blob:http://localhost/1234'];
    for (const intact of cases) {
      expect(redactLocalPaths(`cannot open ${intact}`)).toBe(`cannot open ${intact}`);
    }
  });

  it('redacts a media file that sits directly under the POSIX root', async () => {
    // The directory rule needs one `/dir/`; without the root-level rule the
    // basename of `/a.mkv` survived the redaction.
    installTauri(async () => {
      throw new Error('cannot open /a.mkv');
    });

    await mpvLoad(ABSOLUTE_PATH);

    const text = journaledText();
    expect(text).toContain('cannot open <path>');
    expect(text).not.toContain('a.mkv');
  });

  it('redacts a home-relative path and non-ASCII file names', async () => {
    const cases = [
      { leaked: '~/a.mkv', needles: ['~/a.mkv', 'a.mkv'] },
      { leaked: '日本語.mkv', needles: ['日本語', '.mkv'] },
      { leaked: 'Z:\\アニメ\\第1話.mkv', needles: ['アニメ', '第1話', '.mkv'] },
    ];
    for (const { leaked, needles } of cases) {
      resetTraceState();
      installTauri(async () => {
        throw new Error(`cannot open ${leaked}`);
      });

      await mpvLoad(ABSOLUTE_PATH);

      const text = journaledText();
      expect(text).toContain('cannot open <path>');
      for (const needle of needles) expect(text).not.toContain(needle);
    }
  });
});
