/**
 * Unit tests for the MSE dual-stream player's pure parsing helpers.
 * These build synthetic fMP4 byte layouts and assert the box walker, sidx
 * segment-table parser, codec detector, time→segment mapping, and the
 * `loadStreamIndex` container guards — no MediaSource or network needed.
 */
import { afterEach, describe, expect, it, vi } from 'bun:test';
import {
  detectStreamCodecs,
  fetchRange,
  findSegmentForTime,
  loadStreamIndex,
  parseSidx,
  walkBoxes,
} from '@/features/player/mse-stream-player';

// --- byte-building helpers -------------------------------------------------

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function box(type: string, ...payload: Uint8Array[]): Uint8Array {
  const body = concat(...payload);
  const out = new Uint8Array(8 + body.length);
  new DataView(out.buffer).setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  return out;
}

function u8(n: number): Uint8Array {
  return new Uint8Array([n]);
}
function u16(n: number): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, n);
  return b;
}
function u32(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b;
}
function fourcc(s: string): Uint8Array {
  return new Uint8Array([...s].map((c) => c.charCodeAt(0)));
}

/** ftyp + moov with a video (avc1/avcC High@L4.0) and an audio (mp4a) track. */
function buildInitRegion(): Uint8Array {
  const avcC = box('avcC', u8(1), u8(0x64), u8(0x00), u8(0x28));
  const avc1Entry = box('avc1', new Uint8Array(78), avcC);
  const stsdVideo = box('stsd', u32(0), u32(1), avc1Entry);
  const hdlrVideo = box(
    'hdlr',
    u32(0),
    u32(0),
    fourcc('vide'),
    u32(0),
    u32(0),
    u32(0),
    u8(0),
  );
  const videoTrak = box(
    'trak',
    box('mdia', hdlrVideo, box('minf', box('stbl', stsdVideo))),
  );

  const mp4aEntry = box('mp4a', new Uint8Array(20));
  const stsdAudio = box('stsd', u32(0), u32(1), mp4aEntry);
  const hdlrAudio = box(
    'hdlr',
    u32(0),
    u32(0),
    fourcc('soun'),
    u32(0),
    u32(0),
    u32(0),
    u8(0),
  );
  const audioTrak = box(
    'trak',
    box('mdia', hdlrAudio, box('minf', box('stbl', stsdAudio))),
  );

  const moov = box('moov', videoTrak, audioTrak);
  const ftyp = box('ftyp', fourcc('isom'), u32(0), fourcc('isom'), fourcc('mp42'));
  return concat(ftyp, moov);
}

/** ftyp + moov with ONLY a video track (YouTube video-only DASH init). */
function buildVideoOnlyInitRegion(): Uint8Array {
  const avcC = box('avcC', u8(1), u8(0x64), u8(0x00), u8(0x28));
  const avc1Entry = box('avc1', new Uint8Array(78), avcC);
  const stsdVideo = box('stsd', u32(0), u32(1), avc1Entry);
  const hdlrVideo = box(
    'hdlr',
    u32(0),
    u32(0),
    fourcc('vide'),
    u32(0),
    u32(0),
    u32(0),
    u8(0),
  );
  const videoTrak = box(
    'trak',
    box('mdia', hdlrVideo, box('minf', box('stbl', stsdVideo))),
  );
  const moov = box('moov', videoTrak);
  const ftyp = box('ftyp', fourcc('isom'), u32(0), fourcc('isom'), fourcc('mp42'));
  return concat(ftyp, moov);
}

/** ftyp + moov with ONLY an audio track (YouTube audio-only DASH init). */
function buildAudioOnlyInitRegion(): Uint8Array {
  const mp4aEntry = box('mp4a', new Uint8Array(20));
  const stsdAudio = box('stsd', u32(0), u32(1), mp4aEntry);
  const hdlrAudio = box(
    'hdlr',
    u32(0),
    u32(0),
    fourcc('soun'),
    u32(0),
    u32(0),
    u32(0),
    u8(0),
  );
  const audioTrak = box(
    'trak',
    box('mdia', hdlrAudio, box('minf', box('stbl', stsdAudio))),
  );
  const moov = box('moov', audioTrak);
  const ftyp = box('ftyp', fourcc('isom'), u32(0), fourcc('isom'), fourcc('mp42'));
  return concat(ftyp, moov);
}

/** A version-0 sidx with two references (timescale 1000). */
function buildSidx(): Uint8Array {
  return box(
    'sidx',
    u32(0), // version 0 + flags
    u32(1), // reference_ID
    u32(1000), // timescale
    u32(0), // earliest_presentation_time
    u32(0), // first_offset
    u16(0), // reserved
    u16(2), // reference_count
    u32(5000), u32(2000), u32(0), // ref 0: 5000 bytes, 2s
    u32(6000), u32(2000), u32(0), // ref 1: 6000 bytes, 2s
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('walkBoxes', () => {
  it('iterates sibling boxes with correct offsets and sizes', () => {
    const a = box('ftyp', u32(0));
    const b = box('moov', u32(0), u32(0));
    const buffer = concat(a, b);
    const view = new DataView(buffer.buffer);
    const boxes = [...walkBoxes(view, 0, buffer.length)];
    expect(boxes.map((b) => b.type)).toEqual(['ftyp', 'moov']);
    expect(boxes[0]!.start).toBe(0);
    expect(boxes[0]!.size).toBe(a.length);
    expect(boxes[1]!.start).toBe(a.length);
    expect(boxes[1]!.size).toBe(b.length);
  });

  it('stops cleanly when the last box would run past the end', () => {
    const a = box('ftyp', u32(0));
    const truncated = concat(a, new Uint8Array(3)); // 3 trailing bytes < header
    const view = new DataView(truncated.buffer);
    const boxes = [...walkBoxes(view, 0, truncated.length)];
    expect(boxes).toHaveLength(1);
    expect(boxes[0]!.type).toBe('ftyp');
  });
});

describe('parseSidx', () => {
  it('builds a segment table with cumulative offsets and times', () => {
    const sidx = buildSidx();
    const buffer = concat(sidx);
    const view = new DataView(buffer.buffer);
    const sidxBox = [...walkBoxes(view, 0, buffer.length)][0]!;
    const firstFragmentOffset = sidxBox.start + sidxBox.size;
    const table = parseSidx(
      view,
      sidxBox.body,
      sidxBox.start + sidxBox.size,
      firstFragmentOffset,
    );

    expect(table.earliestPresentationTime).toBe(0);
    expect(table.references).toHaveLength(2);

    const [ref0, ref1] = table.references;
    expect(ref0!.offset).toBe(firstFragmentOffset);
    expect(ref0!.size).toBe(5000);
    expect(ref0!.startTime).toBe(0);
    expect(ref0!.duration).toBe(2);

    // ref1 starts right after ref0's bytes and 2s later.
    expect(ref1!.offset).toBe(firstFragmentOffset + 5000);
    expect(ref1!.size).toBe(6000);
    expect(ref1!.startTime).toBe(2);
    expect(ref1!.duration).toBe(2);
  });
});

describe('detectStreamCodecs', () => {
  it('detects avc1 (with avcC profile/level) and mp4a from the init region', () => {
    const init = buildInitRegion();
    const codecs = detectStreamCodecs(init.buffer as ArrayBuffer);
    expect(codecs.video).toBe('avc1.640028');
    expect(codecs.audio).toBe('mp4a.40.2');
  });

  it('returns nulls when there is no moov', () => {
    const ftyp = box('ftyp', fourcc('isom'), u32(0));
    const codecs = detectStreamCodecs(ftyp.buffer as ArrayBuffer);
    expect(codecs.video).toBeNull();
    expect(codecs.audio).toBeNull();
  });
});

describe('findSegmentForTime', () => {
  const table = {
    earliestPresentationTime: 0,
    references: [
      { offset: 0, size: 5000, startTime: 0, duration: 2 },
      { offset: 5000, size: 6000, startTime: 2, duration: 2 },
      { offset: 11000, size: 4000, startTime: 4, duration: 2 },
    ],
  };

  it('maps a timestamp to the containing segment index', () => {
    expect(findSegmentForTime(table, 0)).toBe(0);
    expect(findSegmentForTime(table, 1.5)).toBe(0);
    expect(findSegmentForTime(table, 2)).toBe(1);
    expect(findSegmentForTime(table, 3.9)).toBe(1);
    expect(findSegmentForTime(table, 4)).toBe(2);
  });

  it('clamps beyond the last segment', () => {
    expect(findSegmentForTime(table, 100)).toBe(2);
  });

  it('returns 0 before the first segment', () => {
    expect(findSegmentForTime(table, -5)).toBe(0);
  });
});

describe('loadStreamIndex', () => {
  it('parses init segment bounds, codecs, and the segment table', async () => {
    const init = buildInitRegion();
    const sidx = buildSidx();
    const full = concat(init, sidx, new Uint8Array(64)); // trailing moof bytes
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 206,
        arrayBuffer: async () => full.buffer,
      })),
    );

    const index = await loadStreamIndex('http://127.0.0.1:1/stream/v', 'video');
    // init segment is ftyp + moov only (excludes sidx).
    expect(index.initStart).toBe(0);
    expect(index.initEnd).toBe(init.length);
    expect(index.codecs.video).toBe('avc1.640028');
    expect(index.codecs.audio).toBe('mp4a.40.2');
    expect(index.table.references).toHaveLength(2);
    // First fragment lands right after the sidx box.
    expect(index.table.references[0]!.offset).toBe(init.length + sidx.length);
  });

  it('accepts a video-only single-track init for kind video', async () => {
    const init = buildVideoOnlyInitRegion();
    const sidx = buildSidx();
    const full = concat(init, sidx, new Uint8Array(64));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 206,
        arrayBuffer: async () => full.buffer,
      })),
    );

    const index = await loadStreamIndex('http://127.0.0.1:1/stream/v', 'video');
    expect(index.initEnd).toBe(init.length);
    expect(index.codecs.video).toBe('avc1.640028');
    expect(index.codecs.audio).toBeNull();
    expect(index.table.references).toHaveLength(2);
  });

  it('accepts an audio-only single-track init for kind audio', async () => {
    const init = buildAudioOnlyInitRegion();
    const sidx = buildSidx();
    const full = concat(init, sidx, new Uint8Array(64));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 206,
        arrayBuffer: async () => full.buffer,
      })),
    );

    const index = await loadStreamIndex('http://127.0.0.1:1/stream/a', 'audio');
    expect(index.initEnd).toBe(init.length);
    expect(index.codecs.audio).toBe('mp4a.40.2');
    expect(index.codecs.video).toBeNull();
    expect(index.table.references).toHaveLength(2);
  });

  it('rejects a video-only init when kind audio is requested', async () => {
    const init = buildVideoOnlyInitRegion();
    const sidx = buildSidx();
    const full = concat(init, sidx, new Uint8Array(64));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 206,
        arrayBuffer: async () => full.buffer,
      })),
    );
    await expect(
      loadStreamIndex('http://127.0.0.1:1/stream/a', 'audio'),
    ).rejects.toThrow(/could not detect audio codec/i);
  });

  it('accepts a 200 whole-body response only for a zero-offset fetch', async () => {
    // loadStreamIndex fetches bytes 0..N; a 200 (whole body) is valid there.
    const init = buildInitRegion();
    const sidx = buildSidx();
    const full = concat(init, sidx, new Uint8Array(64));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => full.buffer,
      })),
    );
    const index = await loadStreamIndex('http://127.0.0.1:1/stream/v', 'video');
    expect(index.codecs.video).toBe('avc1.640028');
  });

  it('rejects a 200 whole-body response to a non-zero range', async () => {
    // A relay that ignores Range and returns the whole body for a non-zero
    // offset would corrupt the append — fail closed.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => new Uint8Array(64).buffer,
      })),
    );
    await expect(fetchRange('http://127.0.0.1:1/stream/v', 4096, 8191)).rejects.toThrow(
      /HTTP 200/,
    );
  });

  it('accepts a 206 for a non-zero range', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 206,
        arrayBuffer: async () => new Uint8Array(64).buffer,
      })),
    );
    const bytes = await fetchRange('http://127.0.0.1:1/stream/v', 4096, 8191);
    expect(bytes.byteLength).toBe(64);
  });

  it('rejects a WebM/EBML container', async () => {
    const ebml = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 206,
        arrayBuffer: async () => ebml.buffer,
      })),
    );
    await expect(
      loadStreamIndex('http://127.0.0.1:1/stream/v', 'video'),
    ).rejects.toThrow(/WebM\/EBML/);
  });

  it('rejects an fMP4 stream with no sidx', async () => {
    const init = buildInitRegion();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 206,
        arrayBuffer: async () => init.buffer,
      })),
    );
    await expect(
      loadStreamIndex('http://127.0.0.1:1/stream/v', 'video'),
    ).rejects.toThrow(/no sidx/i);
  });
});
