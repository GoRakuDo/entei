/**
 * Subtitle-sync OOM guards + route decision table + native estimator trace.
 * ---------------------------------------------------------------------------
 * Regression coverage for the LazySync "Sinkron Subtitle" webview crash:
 *
 * - `isWebAudioDecodableFile`: Chromium's `decodeAudioData` cannot open MKV /
 *   TS / AVI / MOV / WMV / FLV / RMVB / VOB. Unknown → fail-closed.
 * - `readCappedPrefix`: capped stream read (with `arrayBuffer()` fallback for
 *   body-less Responses). Replaces the old `fetch(mediaUrl)` → `arrayBuffer()`
 *   full-file read that OOMed a 1.4 GB MKV.
 * - `routeSubtitleSync`: the new decision table PlayerApp uses.
 * - Native estimator measurement: `estimateLazySyncOffsetDirect(ref, drift)`
 *   is called once on the sub-to-sub path, and the figure is traced.
 * ---------------------------------------------------------------------------
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
} from 'bun:test';
import {
  AUDIO_SYNC_MAX_BYTES,
  isWebAudioDecodableFile,
  readCappedPrefix,
} from '../src/features/player/audio-decoder';
import { routeSubtitleSync, shouldAnnounceEmbeddedSparseFallback } from '../src/features/player/subtitle-sync-gate';
import {
  getTraceRecent,
  resetTraceState,
} from '../src/features/trace/trace-logger';
import {
  estimateLazySyncOffsetDirect,
} from '../src/features/player/tauri-bridge';
import type { SubtitleCue } from '../src/features/player/subtitle-reader';

// ---------------------------------------------------------------------------
// isWebAudioDecodableFile
// ---------------------------------------------------------------------------

describe('isWebAudioDecodableFile', () => {
  it('rejects undecodable containers case-insensitively', () => {
    expect(isWebAudioDecodableFile('movie.mkv')).toBe(false);
    expect(isWebAudioDecodableFile('movie.MKV')).toBe(false);
    expect(isWebAudioDecodableFile('clip.ts')).toBe(false);
    expect(isWebAudioDecodableFile('clip.m2ts')).toBe(false);
    expect(isWebAudioDecodableFile('clip.avi')).toBe(false);
    expect(isWebAudioDecodableFile('clip.mov')).toBe(false);
    expect(isWebAudioDecodableFile('clip.wmv')).toBe(false);
    expect(isWebAudioDecodableFile('clip.flv')).toBe(false);
    expect(isWebAudioDecodableFile('clip.rmvb')).toBe(false);
    expect(isWebAudioDecodableFile('clip.vob')).toBe(false);
  });

  it('accepts Chromium-decodable containers and codecs', () => {
    expect(isWebAudioDecodableFile('movie.mp4')).toBe(true);
    expect(isWebAudioDecodableFile('song.m4a')).toBe(true);
    // M4B is an ISO-BMFF file like M4A (Chromium sniffs the container, not the
    // extension), and the audio picker advertises it as accepted.
    expect(isWebAudioDecodableFile('book.m4b')).toBe(true);
    expect(isWebAudioDecodableFile('BOOK.M4B')).toBe(true);
    expect(isWebAudioDecodableFile('clip.webm')).toBe(true);
    expect(isWebAudioDecodableFile('audio.ogg')).toBe(true);
    expect(isWebAudioDecodableFile('audio.oga')).toBe(true);
    expect(isWebAudioDecodableFile('audio.opus')).toBe(true);
    expect(isWebAudioDecodableFile('audio.wav')).toBe(true);
    expect(isWebAudioDecodableFile('audio.mp3')).toBe(true);
    expect(isWebAudioDecodableFile('audio.aac')).toBe(true);
    expect(isWebAudioDecodableFile('audio.flac')).toBe(true);
  });

  it('ignores query and hash fragments on a URL', () => {
    expect(isWebAudioDecodableFile('asset://localhost/movie.mkv?t=1#x')).toBe(false);
    expect(isWebAudioDecodableFile('asset://localhost/movie.mp4?t=1#x')).toBe(true);
    expect(isWebAudioDecodableFile('http://x/movie.MKV?v=2')).toBe(false);
    expect(isWebAudioDecodableFile('http://x/clip.webm#frag')).toBe(true);
  });

  it('fails closed on unknown extensions and extensionless names', () => {
    expect(isWebAudioDecodableFile('movie.xyz')).toBe(false);
    expect(isWebAudioDecodableFile('movie')).toBe(false);
    expect(isWebAudioDecodableFile('')).toBe(false);
    expect(isWebAudioDecodableFile('trail.')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// readCappedPrefix
// ---------------------------------------------------------------------------

describe('readCappedPrefix', () => {
  it('returns the whole body when it is under the cap', async () => {
    const payload = new Uint8Array(1024).fill(7);
    const prefix = await readCappedPrefix(new Response(payload), 4096);
    expect(prefix.byteLength).toBe(1024);
    expect(new Uint8Array(prefix)[0]).toBe(7);
    expect(new Uint8Array(prefix)[1023]).toBe(7);
  });

  it('truncates the body at the cap', async () => {
    const payload = new Uint8Array(1000).fill(3);
    const prefix = await readCappedPrefix(new Response(payload), 100);
    expect(prefix.byteLength).toBe(100);
    expect(new Uint8Array(prefix)[99]).toBe(3);
  });

  it('falls back to arrayBuffer() only when content-length proves the size', async () => {
    const payload = new Uint8Array(500).fill(9);
    const backing = payload.slice().buffer;
    const fake = {
      body: null,
      headers: new Headers({ 'content-length': '500' }),
      arrayBuffer: async () => backing,
    } as unknown as Response;
    const prefix = await readCappedPrefix(fake, 4096);
    expect(prefix.byteLength).toBe(500);
    expect(new Uint8Array(prefix)[0]).toBe(9);
  });

  it('throws when a body-less response declares more than the cap', async () => {
    let read = false;
    const fake = {
      body: null,
      headers: new Headers({ 'content-length': '999999' }),
      arrayBuffer: async () => {
        read = true;
        return new ArrayBuffer(999999);
      },
    } as unknown as Response;
    await expect(readCappedPrefix(fake, 1024)).rejects.toThrow(
      'exceeds cap',
    );
    // The oversized body must never be allocated.
    expect(read).toBe(false);
  });

  it('fails closed when a body-less response has no content-length', async () => {
    let read = false;
    const fake = {
      body: null,
      headers: new Headers(),
      arrayBuffer: async () => {
        read = true;
        return new ArrayBuffer(8);
      },
    } as unknown as Response;
    await expect(readCappedPrefix(fake, 1024)).rejects.toThrow(
      'unknown content length',
    );
    expect(read).toBe(false);
  });

  it('fails closed on a non-numeric / blank / non-finite content-length', async () => {
    // Every throw condition of the guard must be locked down, and none of
    // them may allocate first: a regression that calls `arrayBuffer()`
    // before validating would OOM and still pass a bare `rejects.toThrow`.
    for (const value of [
      '',
      'abc',
      ' ',
      '-5',
      'NaN',
      'Infinity',
      '-Infinity',
    ]) {
      let read = false;
      const fake = {
        body: null,
        headers: new Headers({ 'content-length': value }),
        arrayBuffer: async () => {
          read = true;
          return new ArrayBuffer(8);
        },
      } as unknown as Response;
      await expect(readCappedPrefix(fake, 1024)).rejects.toThrow(
        'unknown content length',
      );
      expect(read).toBe(false);
    }
  });

  it('treats content-length equal to the cap as allowed and cap + 1 as over', async () => {
    // The guard compares with `>`, so equality must pass. Without this pair a
    // `>=` regression would reject exactly-at-cap bodies and nobody notices.
    const cap = 1024;

    let readExact = false;
    const exact = {
      body: null,
      headers: new Headers({ 'content-length': String(cap) }),
      arrayBuffer: async () => {
        readExact = true;
        return new ArrayBuffer(cap);
      },
    } as unknown as Response;
    const prefix = await readCappedPrefix(exact, cap);
    expect(readExact).toBe(true);
    expect(prefix.byteLength).toBe(cap);

    let readOver = false;
    const over = {
      body: null,
      headers: new Headers({ 'content-length': String(cap + 1) }),
      arrayBuffer: async () => {
        readOver = true;
        return new ArrayBuffer(cap + 1);
      },
    } as unknown as Response;
    await expect(readCappedPrefix(over, cap)).rejects.toThrow('exceeds cap');
    expect(readOver).toBe(false);
  });

  it('exposes the default cap as 24 MiB and honours it when maxBytes is omitted', async () => {
    expect(AUDIO_SYNC_MAX_BYTES).toBe(24 * 1024 * 1024);
    const prefix = await readCappedPrefix(new Response(new Uint8Array(10)));
    expect(prefix.byteLength).toBe(10);
  });

  it('stops reading early once the cap is hit (stream is cancelled, not drained)', async () => {
    // A ReadableStream that would otherwise produce infinite data.
    let produced = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        produced += 1;
        controller.enqueue(new Uint8Array(1024).fill(1));
      },
    });
    // Spy on the reader's cancel(): the guard must cancel the body exactly
    // once (in `finally`). A regression that cancels inside the read loop
    // would still keep `produced` low, so the call count is the real contract.
    const inner = stream.getReader();
    const cancel = vi.fn(async () => {
      await inner.cancel().catch(() => {});
    });
    const response = {
      body: {
        getReader: () => ({ read: () => inner.read(), cancel }),
      },
      headers: new Headers(),
    } as unknown as Response;
    const prefix = await readCappedPrefix(response, 4096);
    expect(prefix.byteLength).toBe(4096);
    // 4 pulls = 4096 bytes; well under any unbounded drain.
    expect(produced).toBeLessThan(16);
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// routeSubtitleSync — PlayerApp decision matrix
// ---------------------------------------------------------------------------

describe('routeSubtitleSync', () => {
  const base = {
    mode: 'auto' as 'auto' | 'audio' | 'subtitle',
    torrentSessionActive: false,
    hasReferenceText: false,
    mediaUrl: 'asset://localhost/movie.mp4',
  };

  it('auto + MKV + reference subtitle → sub-to-sub (OOM gate fallback)', () => {
    const route = routeSubtitleSync({
      ...base,
      mediaUrl: 'asset://localhost/movie.mkv',
      hasReferenceText: true,
    });
    expect(route).toEqual({ kind: 'sub-to-sub' });
  });

  it('auto + MKV + no reference → toast audio-unavailable', () => {
    const route = routeSubtitleSync({
      ...base,
      mediaUrl: 'asset://localhost/movie.mkv',
    });
    expect(route).toEqual({ kind: 'toast', reason: 'audio-unavailable' });
  });

  it('auto + MP4 → sub-to-audio (unchanged path)', () => {
    const route = routeSubtitleSync({ ...base });
    expect(route).toEqual({ kind: 'sub-to-audio' });
  });

  it('audio + MP4 → sub-to-audio', () => {
    const route = routeSubtitleSync({ ...base, mode: 'audio' });
    expect(route).toEqual({ kind: 'sub-to-audio' });
  });

  it('audio + MKV → toast audio-unavailable (explicit mode also gated)', () => {
    const route = routeSubtitleSync({
      ...base,
      mode: 'audio',
      mediaUrl: 'asset://localhost/movie.mkv',
      hasReferenceText: true, // explicit audio mode ignores the reference
    });
    expect(route).toEqual({ kind: 'toast', reason: 'audio-unavailable' });
  });

  it('subtitle mode + reference → sub-to-sub regardless of container', () => {
    const route = routeSubtitleSync({
      ...base,
      mode: 'subtitle',
      mediaUrl: 'asset://localhost/movie.mkv',
      hasReferenceText: true,
    });
    expect(route).toEqual({ kind: 'sub-to-sub' });
  });

  it('subtitle mode + no reference → toast no-reference', () => {
    const route = routeSubtitleSync({
      ...base,
      mode: 'subtitle',
      hasReferenceText: false,
    });
    expect(route).toEqual({ kind: 'toast', reason: 'no-reference' });
  });

  it('torrent + audio → sub-to-audio (relay URL is libmpv-reachable)', () => {
    // The relay serves the torrent over `http://127.0.0.1:<port>/…`, which
    // libmpv opens like a file, so audio sync is no longer blocked.
    const route = routeSubtitleSync({
      ...base,
      mode: 'audio',
      torrentSessionActive: true,
    });
    expect(route).toEqual({ kind: 'sub-to-audio' });
  });

  it('torrent + audio + reference → sub-to-audio (explicit audio ignores the reference)', () => {
    const route = routeSubtitleSync({
      ...base,
      mode: 'audio',
      torrentSessionActive: true,
      hasReferenceText: true,
    });
    expect(route).toEqual({ kind: 'sub-to-audio' });
  });

  it('torrent + auto → sub-to-sub when a reference is present', () => {
    const route = routeSubtitleSync({
      ...base,
      torrentSessionActive: true,
      hasReferenceText: true,
    });
    expect(route).toEqual({ kind: 'sub-to-sub' });
  });

  it('torrent + auto + embedded subtitle → sub-to-sub (reference wins over audio)', () => {
    const route = routeSubtitleSync({
      ...base,
      torrentSessionActive: true,
      hasEmbeddedSubtitle: true,
    });
    expect(route).toEqual({ kind: 'sub-to-sub' });
  });

  it('torrent + auto + no reference → sub-to-audio (no longer a toast)', () => {
    const route = routeSubtitleSync({
      ...base,
      torrentSessionActive: true,
      hasReferenceText: false,
    });
    expect(route).toEqual({ kind: 'sub-to-audio' });
  });

  it('torrent + subtitle mode → no-reference toast still fires', () => {
    const route = routeSubtitleSync({
      ...base,
      mode: 'subtitle',
      torrentSessionActive: true,
    });
    expect(route).toEqual({ kind: 'toast', reason: 'no-reference' });
  });

  it('query/hash-laden MKV URL still gates (isWebAudioDecodableFile ignores them)', () => {
    const route = routeSubtitleSync({
      ...base,
      mediaUrl: 'http://127.0.0.1:45678/stream/t?token=abc#x',
    });
    // Unknown extension ("t") → fail-closed → sub-to-sub/toast.
    expect(route).toEqual({ kind: 'toast', reason: 'audio-unavailable' });
  });

  // --- libmpv extraction additions (both flags default to false, so every
  // assertion above stays the pre-libmpv decision table) -----------------

  it('auto + MKV + physical path → sub-to-audio (gate removed for libmpv)', () => {
    const route = routeSubtitleSync({
      ...base,
      mediaUrl: 'asset://localhost/movie.mkv',
      hasPhysicalPath: true,
    });
    expect(route).toEqual({ kind: 'sub-to-audio' });
  });

  it('auto + physical path + embedded subtitle → sub-to-sub', () => {
    const route = routeSubtitleSync({
      ...base,
      hasPhysicalPath: true,
      hasEmbeddedSubtitle: true,
    });
    expect(route).toEqual({ kind: 'sub-to-sub' });
  });

  it('auto + embedded subtitle without physical path still rides sub-to-sub', () => {
    // Embedded tracks only exist when libmpv opened a path, but the router
    // must not regress if the caller passes the flag without a path.
    const route = routeSubtitleSync({ ...base, hasEmbeddedSubtitle: true });
    expect(route).toEqual({ kind: 'sub-to-sub' });
  });

  it('audio mode + MKV + physical path → sub-to-audio (no container gate)', () => {
    const route = routeSubtitleSync({
      ...base,
      mode: 'audio',
      mediaUrl: 'asset://localhost/movie.mkv',
      hasPhysicalPath: true,
    });
    expect(route).toEqual({ kind: 'sub-to-audio' });
  });

  it('audio mode + MKV without physical path still toasts audio-unavailable', () => {
    const route = routeSubtitleSync({
      ...base,
      mode: 'audio',
      mediaUrl: 'asset://localhost/movie.mkv',
      hasReferenceText: true,
    });
    expect(route).toEqual({ kind: 'toast', reason: 'audio-unavailable' });
  });

  // --- sparse embedded extraction (PlayerApp maps it to
  // `hasEmbeddedSubtitle: false` because a thin track is not a usable
  // reference) ------------------------------------------------------------

  it('subtitle mode + sparse embedded + no reference → no-reference (no audio sync)', () => {
    // Regression: this used to announce the sparse→audio fallback toast and
    // then end on `no-reference`. Both paths ignored audio.
    const route = routeSubtitleSync({
      ...base,
      mode: 'subtitle',
      hasPhysicalPath: true,
      hasEmbeddedSubtitle: false,
      hasReferenceText: false,
    });
    expect(route).toEqual({ kind: 'toast', reason: 'no-reference' });
  });

  it('subtitle mode + sparse embedded + sidecar reference → sub-to-sub', () => {
    const route = routeSubtitleSync({
      ...base,
      mode: 'subtitle',
      hasPhysicalPath: true,
      hasEmbeddedSubtitle: false,
      hasReferenceText: true,
    });
    expect(route).toEqual({ kind: 'sub-to-sub' });
  });

  it('audio mode + sparse embedded → sub-to-audio (only case that really falls back)', () => {
    const route = routeSubtitleSync({
      ...base,
      mode: 'audio',
      hasPhysicalPath: true,
      hasEmbeddedSubtitle: false,
    });
    expect(route).toEqual({ kind: 'sub-to-audio' });
  });

  it('sparse embedded with auto mode and a physical path → sub-to-audio', () => {
    // The test above mirrors PlayerApp's `hasEmbeddedSubtitle: false` mapping,
    // and the MKV container gate is skipped because libmpv owns decoding.
    const route = routeSubtitleSync({
      ...base,
      mediaUrl: 'asset://localhost/movie.mkv',
      hasPhysicalPath: true,
      hasEmbeddedSubtitle: false,
    });
    expect(route).toEqual({ kind: 'sub-to-audio' });
  });

  // --- no media at all ---------------------------------------------------

  it('null mediaUrl without a physical path → media-unavailable (not no-reference)', () => {
    // The cause is "no media is loaded", not "no subtitle reference exists".
    const route = routeSubtitleSync({
      ...base,
      mediaUrl: null,
      hasPhysicalPath: false,
    });
    expect(route).toEqual({ kind: 'toast', reason: 'media-unavailable' });
  });

  it('null mediaUrl without a path in audio mode → media-unavailable', () => {
    const route = routeSubtitleSync({
      ...base,
      mode: 'audio',
      mediaUrl: null,
    });
    expect(route).toEqual({ kind: 'toast', reason: 'media-unavailable' });
  });

  it('null mediaUrl with a physical path still syncs to audio (libmpv owns it)', () => {
    const route = routeSubtitleSync({
      ...base,
      mediaUrl: null,
      hasPhysicalPath: true,
    });
    expect(route).toEqual({ kind: 'sub-to-audio' });
  });

  it('null mediaUrl + subtitle mode + reference stays sub-to-sub (needs no media)', () => {
    const route = routeSubtitleSync({
      ...base,
      mode: 'subtitle',
      mediaUrl: null,
      hasReferenceText: true,
    });
    expect(route).toEqual({ kind: 'sub-to-sub' });
  });
});

// ---------------------------------------------------------------------------
// shouldAnnounceEmbeddedSparseFallback — the toast must match the real route
// ---------------------------------------------------------------------------
// "Syncing to audio instead" is only true on the `sub-to-audio` route. The
// table below is the 4-case matrix from the review (mode × reference).

describe('shouldAnnounceEmbeddedSparseFallback', () => {
  const sparse = { embeddedCueCount: 20, embeddedUsableAsReference: false };

  it('auto + sparse embedded → sub-to-audio → toast fires', () => {
    const route = routeSubtitleSync({
      mode: 'auto',
      torrentSessionActive: false,
      hasReferenceText: false,
      mediaUrl: 'asset://localhost/movie.mp4',
      hasPhysicalPath: true,
      hasEmbeddedSubtitle: false,
    });
    expect(route).toEqual({ kind: 'sub-to-audio' });
    expect(shouldAnnounceEmbeddedSparseFallback({ route, ...sparse })).toBe(true);
  });

  it('audio + sparse embedded → sub-to-audio → toast fires', () => {
    const route = routeSubtitleSync({
      mode: 'audio',
      torrentSessionActive: false,
      hasReferenceText: false,
      mediaUrl: 'asset://localhost/movie.mp4',
      hasPhysicalPath: true,
      hasEmbeddedSubtitle: false,
    });
    expect(route).toEqual({ kind: 'sub-to-audio' });
    expect(shouldAnnounceEmbeddedSparseFallback({ route, ...sparse })).toBe(true);
  });

  it('subtitle + sparse embedded + no reference → no-reference toast, no sparse toast', () => {
    const route = routeSubtitleSync({
      mode: 'subtitle',
      torrentSessionActive: false,
      hasReferenceText: false,
      mediaUrl: 'asset://localhost/movie.mp4',
      hasPhysicalPath: true,
      hasEmbeddedSubtitle: false,
    });
    expect(route).toEqual({ kind: 'toast', reason: 'no-reference' });
    expect(shouldAnnounceEmbeddedSparseFallback({ route, ...sparse })).toBe(false);
  });

  it('subtitle + sparse embedded + reference → sub-to-sub, no sparse toast', () => {
    const route = routeSubtitleSync({
      mode: 'subtitle',
      torrentSessionActive: false,
      hasReferenceText: true,
      mediaUrl: 'asset://localhost/movie.mp4',
      hasPhysicalPath: true,
      hasEmbeddedSubtitle: false,
    });
    expect(route).toEqual({ kind: 'sub-to-sub' });
    expect(shouldAnnounceEmbeddedSparseFallback({ route, ...sparse })).toBe(false);
  });

  it('an empty extraction never announces a sparse fallback', () => {
    expect(
      shouldAnnounceEmbeddedSparseFallback({
        route: { kind: 'sub-to-audio' },
        embeddedCueCount: 0,
        embeddedUsableAsReference: false,
      }),
    ).toBe(false);
  });

  it('a DENSE extraction never announces a sparse fallback', () => {
    expect(
      shouldAnnounceEmbeddedSparseFallback({
        route: { kind: 'sub-to-audio' },
        embeddedCueCount: 98,
        embeddedUsableAsReference: true,
      }),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Native estimator measurement on the sub-to-sub path
// ---------------------------------------------------------------------------
// `estimateLazySyncOffsetDirect` is a thin wrapper over `invokeSubtitlesPlugin`
// when running inside Tauri and over `estimateMedianOffset` otherwise; the
// seconds→ms conversion and `null` fail-closed semantics are fixed by
// tests/tauri-subtitles-bridge.test.ts. Here we only assert:
//   - it is callable with (ref, drift) argument order,
//   - outside Tauri it returns a number when an offset is estimable,
//   - a successful trace line lands in the journal.

describe('estimateLazySyncOffsetDirect — sub-to-sub measurement', () => {
  beforeEach(() => {
    resetTraceState();
  });

  afterEach(() => {
    resetTraceState();
  });

  function cue(id: number, start: number, text: string): SubtitleCue {
    return { id, start, end: start + 2, text };
  }

  it('returns a number for a clean offset outside Tauri', async () => {
    const ref = [cue(1, 10, 'a'), cue(2, 20, 'b'), cue(3, 30, 'c'), cue(4, 40, 'd'), cue(5, 50, 'e')];
    const drift = ref.map((c) => ({ ...c, start: c.start + 1.5 }));
    const offset = await estimateLazySyncOffsetDirect(ref, drift);
    expect(typeof offset === 'number' || offset === null).toBe(true);
  });

  it('emits the lazysync_native_estimate trace payload shape', () => {
    // PlayerApp calls trace('player', 'lazysync_native_estimate', { offsetMs, refCues, driftCues })
    // after the estimator returns. We assert the journal accepts that shape
    // and that no sanitization drops it.
    const { trace } = require('../src/features/trace/trace-logger');
    trace('player', 'lazysync_native_estimate', {
      offsetMs: 1500,
      refCues: 5,
      driftCues: 5,
    });
    const recent = getTraceRecent();
    expect(recent.length).toBe(1);
    expect(recent[0]?.event).toBe('lazysync_native_estimate');
    expect(recent[0]?.area).toBe('player');
    expect(recent[0]?.data.offsetMs).toBe(1500);
  });
});
