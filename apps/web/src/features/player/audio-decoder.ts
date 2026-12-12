// SPDX-License-Identifier: Apache-2.0
//
// OOM guards for the sub-to-audio sync path (LazySync "Sinkron Subtitle").
//
// Three things live here:
//
// 1. `downsampleMono` — linear-interpolation 16 kHz mono downsampler used by
//    `decodeToMono16k` (pre-existing; contract fixed by audio-decoder tests).
//
// 2. `isWebAudioDecodableFile` (new) — container gate. Chromium's
//    `AudioContext.decodeAudioData` only understands a subset of containers
//    (WebM/MP4/OGG + the standalone audio codecs). An MKV that carries Opus or
//    FLAC inside the Matroska container decodes to silence/error, and a full
//    read of it would have been wasted memory anyway. Fail-closed on anything
//    we cannot positively identify.
//
// 3. `readCappedPrefix` (new) — the caller used to `arrayBuffer()` the whole
//    asset URL — a 1.4 GB MKV is not unusual, and
//    `decodeAudioData(arrayBuffer.slice(0))` copies it a second time, OOMing
//    the webview before the sync even starts. We stream at most
//    `AUDIO_SYNC_MAX_BYTES` and cancel the body — VAD + the sync engine only
//    consume the leading window.

const TARGET_SAMPLE_RATE = 16_000;

export interface DecodedAudio {
  samples: Float32Array;
  sampleRate: number;
}

/** Hard upper bound for the audio-sync prefix read (24 MiB). */
export const AUDIO_SYNC_MAX_BYTES = 24 * 1024 * 1024;

/** Extensions whose containers Chromium can hand to `decodeAudioData`.
 *  `m4b` is listed because it is an ISO-BMFF (MOV/MP4) file like `m4a` —
 *  Chromium's `AudioFileReader` + FFmpegGlue sniffs the container bytes
 *  (`container_names::DetermineContainer` → kContainerMOV), not the
 *  extension, so an AAC-in-MP4 audiobook decodes the same way. */
const WEB_AUDIO_DECODABLE = new Set([
  'mp4',
  'm4a',
  'm4b',
  'webm',
  'ogg',
  'oga',
  'opus',
  'wav',
  'mp3',
  'aac',
  'flac',
]);

/** Containers we KNOW Chromium cannot hand to `decodeAudioData`. Explicit
 *  set so the fail-closed default below stays the single source of truth for
 *  "unknown". */
const WEB_AUDIO_UNDECODABLE = new Set([
  'mkv',
  'ts',
  'm2ts',
  'avi',
  'mov',
  'wmv',
  'flv',
  'rmvb',
  'vob',
]);

/** Strip `?query` and `#hash` so an asset/relay URL still resolves. */
function stripUrlSuffix(nameOrUrl: string): string {
  const query = nameOrUrl.indexOf('?');
  const hash = nameOrUrl.indexOf('#');
  const cuts = [query, hash].filter((i) => i >= 0).sort((a, b) => a - b);
  const cut = cuts[0];
  return cut === undefined ? nameOrUrl : nameOrUrl.slice(0, cut);
}

/**
 * Linear-interpolation downsample of a mono f32 buffer to targetRate.
 * Pure function (no Web Audio dependency) so it can be unit-tested.
 * Subomatic's app.js downsample pattern (1-slice ratio + lerp) is followed.
 */
export function downsampleMono(
  mono: Float32Array,
  sourceRate: number,
  targetRate = TARGET_SAMPLE_RATE,
): Float32Array {
  if (sourceRate <= 0 || mono.length === 0) {
    return new Float32Array(0);
  }
  if (sourceRate === targetRate) {
    return mono.slice();
  }
  const ratio = sourceRate / targetRate;
  const outLen = Math.max(1, Math.floor(mono.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    // idx is always in range, but this TS config treats Float32Array index
    // reads as possibly undefined; the ?? 0 is therefore only to satisfy
    // the type system (idx+1 below is the real out-of-range guard).
    const a = mono[idx] ?? 0;
    const b = mono[idx + 1] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

/**
 * Whether a media file (given by name, path, or URL) is expected to decode
 * through Web Audio. Unknown → false (fail-closed): the caller falls back to
 * sub-to-sub or toasts instead of allocating gigabytes for a decode that
 * would fail anyway.
 */
export function isWebAudioDecodableFile(nameOrUrl: string): boolean {
  const cleaned = stripUrlSuffix(nameOrUrl);
  const lastDot = cleaned.lastIndexOf('.');
  if (lastDot === -1 || lastDot === cleaned.length - 1) return false;
  const ext = cleaned.slice(lastDot + 1).toLowerCase();
  if (WEB_AUDIO_DECODABLE.has(ext)) return true;
  if (WEB_AUDIO_UNDECODABLE.has(ext)) return false;
  return false;
}

/**
 * Stream at most `maxBytes` from `response.body`, cancel the reader, and
 * return the prefix as an ArrayBuffer.
 *
 * `maxBytes` is a HARD upper bound: when the runtime gives us no body stream
 * only `content-length` can prove the size, so a body-less response is read
 * through `arrayBuffer()` solely when that header is present and within the
 * cap. An unknown (or oversized) content length throws — allocating an
 * unbounded buffer is exactly the OOM this guard exists to prevent.
 *
 * Never throws on a truncated body — the partial prefix is a legitimate
 * return value; the downstream VAD consumes the leading window only.
 */
export async function readCappedPrefix(
  response: Response,
  maxBytes: number = AUDIO_SYNC_MAX_BYTES,
): Promise<ArrayBuffer> {
  const body = response.body;
  if (!body) {
    // Fail-closed on a size we cannot prove before allocating.
    const header = response.headers?.get('content-length')?.trim() ?? '';
    const declared = header === '' ? Number.NaN : Number(header);
    if (!Number.isFinite(declared) || declared < 0) {
      throw new Error(
        'audio-sync prefix read: unknown content length (fail-closed)',
      );
    }
    if (declared > maxBytes) {
      throw new Error(
        `audio-sync prefix read: content length ${declared} exceeds cap ${maxBytes}`,
      );
    }
    // `content-length` can lie; the slice keeps the returned value capped.
    const full = await response.arrayBuffer();
    return full.byteLength <= maxBytes ? full : full.slice(0, maxBytes);
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      if (remaining <= 0) break;
      if (value.byteLength <= remaining) {
        chunks.push(value);
        total += value.byteLength;
      } else {
        chunks.push(value.slice(0, remaining));
        total += remaining;
        break;
      }
    }
  } finally {
    // Best-effort: an already-cancelled reader rejects harmlessly.
    await reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

/**
 * Decode a media ArrayBuffer to mono 16 kHz f32 PCM via Web Audio API.
 * All channels are averaged, then downsampled to 16 kHz. The AudioContext
 * is closed when done (or on error).
 */
export async function decodeToMono16k(
  arrayBuffer: ArrayBuffer,
): Promise<DecodedAudio> {
  if (typeof AudioContext === 'undefined') {
    throw new Error('Web Audio API is not supported in this browser');
  }
  const ctx = new AudioContext();
  try {
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer.slice(0));
    if (!audioBuffer) {
      throw new Error('decodeAudioData returned no buffer');
    }
    const { numberOfChannels, length, sampleRate } = audioBuffer;
    const mono = new Float32Array(length);
    for (let ch = 0; ch < numberOfChannels; ch++) {
      const data = audioBuffer.getChannelData(ch);
      if (!data) continue;
      for (let i = 0; i < length; i++) {
        const v = data[i] ?? 0;
        const cur = mono[i] ?? 0;
        mono[i] = cur + v / numberOfChannels;
      }
    }
    const samples = downsampleMono(mono, sampleRate, TARGET_SAMPLE_RATE);
    return { samples, sampleRate: TARGET_SAMPLE_RATE };
  } finally {
    await ctx.close().catch(() => {
      // Best-effort release; an already-closed context rejects harmlessly.
    });
  }
}
