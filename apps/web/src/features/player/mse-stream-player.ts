/**
 * MSE dual-stream player — YouTube 1080p video+audio DASH (fMP4).
 * ---------------------------------------------------------------------------
 * yt-dlp resolves a separate video-only MP4 (avc1) and audio-only M4A (AAC)
 * DASH stream. Both are fragmented MP4: `ftyp | moov | sidx | moof mdat …`.
 * A single `<video>` element can play both in sync through the browser's
 * MediaSource Extensions: append each track's init segment to its own
 * SourceBuffer, then append media fragments ahead of the playhead.
 *
 * The loopback relay (`ytdlp/relay.rs`) forwards `Range` requests upstream and
 * exposes `Accept-Ranges` / `Content-Range` / CORS, so every fragment is fetched
 * with a pinpoint byte range. Seeking maps a timestamp → fragment via the `sidx`
 * segment table and starts appending from that fragment, which is what keeps
 * seeks fast without re-resolving the stream.
 *
 * Scope (YAGNI): only fMP4 (sidx-based) DASH is supported — the selector's first
 * choice is `bestvideo[ext=mp4]+bestaudio[ext=m4a]`, which every normal YouTube
 * video satisfies. A WebM/EBML source fails closed with a typed error rather
 * than half-working, because WebM seeking needs a different (EBML Cues) parser.
 * ---------------------------------------------------------------------------
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Buffer this many seconds ahead of the playhead before pausing fetches. */
const AHEAD_SECONDS = 30;

/** Keep this many seconds of already-played buffer behind the playhead. */
const KEEP_BEHIND_SECONDS = 30;

/** First byte-range fetch: must cover `ftyp` + `moov` + `sidx`. */
const INIT_FETCH_BYTES = 262144; // 256 KiB

/** How often the housekeeping tick runs (buffer-ahead + old-buffer removal). */
const TICK_MS = 1000;

// ---------------------------------------------------------------------------
// MP4 box parsing (pure — unit tested)
// ---------------------------------------------------------------------------

export interface Mp4Box {
  type: string;
  /** Absolute byte offset of the box header. */
  start: number;
  /** Total box size, including the header. */
  size: number;
  /** Byte offset just past the header (start of the box body). */
  body: number;
}

function boxType(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset + 4),
    view.getUint8(offset + 5),
    view.getUint8(offset + 6),
    view.getUint8(offset + 7),
  );
}

/** Read an unsigned 64-bit value as a JS number (safe: offsets are < 2^53). */
function getUint64(view: DataView, offset: number): number {
  const hi = view.getUint32(offset);
  const lo = view.getUint32(offset + 4);
  return hi * 0x100000000 + lo;
}

/**
 * Iterate the top-level (or sibling) MP4 boxes spanning `[start, end)`.
 * Handles 32-bit sizes, the 64-bit `largesize` form, and the "size==0 → to end"
 * form. Stops at the first box that would run past `end`.
 */
export function* walkBoxes(
  view: DataView,
  start: number,
  end: number,
): Generator<Mp4Box> {
  let offset = start;
  while (offset + 8 <= end) {
    let size = view.getUint32(offset);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > end) return;
      size = getUint64(view, offset + 8);
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < header || offset + size > end) return;
    yield {
      type: boxType(view, offset),
      start: offset,
      size,
      body: offset + header,
    };
    offset += size;
  }
}

/** Find the first box of `type` among the siblings in `[start, end)`. */
function findBox(
  view: DataView,
  start: number,
  end: number,
  type: string,
): Mp4Box | null {
  for (const box of walkBoxes(view, start, end)) {
    if (box.type === type) return box;
  }
  return null;
}

/** Walk a nested box path (e.g. `['moov','trak']`) from a container box. */
function findBoxPath(
  view: DataView,
  container: Mp4Box,
  path: string[],
): Mp4Box | null {
  let current = container;
  for (const type of path) {
    const next = findBox(view, current.body, current.start + current.size, type);
    if (!next) return null;
    current = next;
  }
  return current;
}

// ---------------------------------------------------------------------------
// sidx (segment index) parsing
// ---------------------------------------------------------------------------

export interface SidxReference {
  /** Absolute byte offset of the fragment (`moof`) in the stream. */
  offset: number;
  /** Fragment size in bytes (`moof` + `mdat`). */
  size: number;
  /** Fragment start time in seconds. */
  startTime: number;
  /** Fragment duration in seconds. */
  duration: number;
}

export interface SidxTable {
  /** `earliest_presentation_time` in seconds (start of the first fragment). */
  earliestPresentationTime: number;
  references: SidxReference[];
}

/**
 * Parse an `sidx` box body into a segment table.
 *
 * `sidxBody` is the byte offset of the sidx body, `sidxEnd` the offset just
 * past the whole sidx box, and `firstFragmentOffset` the absolute stream offset
 * of the first referenced fragment (`sidx.start + sidx.size + first_offset`).
 */
export function parseSidx(
  view: DataView,
  sidxBody: number,
  sidxEnd: number,
  firstFragmentOffset: number,
): SidxTable {
  let offset = sidxBody;
  const version = view.getUint8(offset);
  offset += 4; // version(1) + flags(3)
  offset += 4; // reference_ID
  const timescale = view.getUint32(offset) || 1;
  offset += 4;
  const ept = version === 0 ? view.getUint32(offset) : getUint64(view, offset);
  offset += version === 0 ? 4 : 8;
  const firstOffset =
    version === 0 ? view.getUint32(offset) : getUint64(view, offset);
  offset += version === 0 ? 4 : 8;
  offset += 2; // reserved
  const referenceCount = view.getUint16(offset);
  offset += 2;

  const references: SidxReference[] = [];
  let fragmentOffset = firstFragmentOffset + firstOffset;
  let time = ept;
  // Guard against a truncated fetch: stop before running off the buffer.
  const limit = Math.min(sidxEnd, view.byteLength);
  for (let i = 0; i < referenceCount && offset + 12 <= limit; i++) {
    const referencedSize = view.getUint32(offset) & 0x7fffffff;
    const subsegmentDuration = view.getUint32(offset + 4);
    offset += 12; // size(4) + duration(4) + SAP flags(4)
    const duration = subsegmentDuration / timescale;
    references.push({
      offset: fragmentOffset,
      size: referencedSize,
      startTime: time / timescale,
      duration,
    });
    fragmentOffset += referencedSize;
    time += subsegmentDuration;
  }

  return { earliestPresentationTime: ept / timescale, references };
}

// ---------------------------------------------------------------------------
// Codec detection (pure — unit tested)
// ---------------------------------------------------------------------------

export interface DetectedCodecs {
  video: string | null;
  audio: string | null;
}

function readFourcc(view: DataView, offset: number): string {
  return boxType(view, offset - 4);
}

/**
 * Parse the H.264 `avcC` payload inside an `avc1` sample entry to build the
 * precise codec string (`avc1.PPCCLL`), e.g. `avc1.640028` for High@L4.0.
 * Returns null when `avcC` is not found.
 */
function avcCodecString(
  view: DataView,
  entryStart: number,
  entryEnd: number,
): string | null {
  // Scan the sample entry for the `avcC` box signature.
  for (let i = entryStart; i + 8 <= entryEnd; i++) {
    if (
      view.getUint8(i + 4) === 0x61 && // 'a'
      view.getUint8(i + 5) === 0x76 && // 'v'
      view.getUint8(i + 6) === 0x63 && // 'c'
      view.getUint8(i + 7) === 0x43 // 'C'
    ) {
      const profile = view.getUint8(i + 8 + 1);
      const compat = view.getUint8(i + 8 + 2);
      const level = view.getUint8(i + 8 + 3);
      const hex = (n: number) => n.toString(16).padStart(2, '0');
      return `avc1.${hex(profile)}${hex(compat)}${hex(level)}`;
    }
  }
  return null;
}

/**
 * Detect the video/audio codec strings from an fMP4 init region
 * (`ftyp` + `moov`). Walks each `trak`'s `hdlr` (vide/soun) and `stsd` sample
 * entry fourcc. Returns null for a track it cannot identify.
 */
export function detectStreamCodecs(init: ArrayBuffer): DetectedCodecs {
  const view = new DataView(init);
  let video: string | null = null;
  let audio: string | null = null;

  const ftyp = findBox(view, 0, init.byteLength, 'ftyp');
  if (!ftyp) return { video: null, audio: null };
  const moov = findBox(view, 0, init.byteLength, 'moov');
  if (!moov) return { video: null, audio: null };
  const moovEnd = moov.start + moov.size;

  for (const trak of walkBoxes(view, moov.body, moovEnd)) {
    if (trak.type !== 'trak') continue;
    const hdlr = findBoxPath(view, trak, ['mdia', 'hdlr']);
    if (!hdlr) continue;
    // handler_type is the 4 bytes at hdlr.body + 8 (after version/flags + pre_defined).
    const handler = String.fromCharCode(
      view.getUint8(hdlr.body + 8),
      view.getUint8(hdlr.body + 9),
      view.getUint8(hdlr.body + 10),
      view.getUint8(hdlr.body + 11),
    );
    const stsd = findBoxPath(view, trak, ['mdia', 'minf', 'stbl', 'stsd']);
    if (!stsd) continue;
    // stsd body: version/flags(4) + entry_count(4), then sample entries.
    const firstEntry = stsd.body + 8;
    if (firstEntry + 8 > init.byteLength) continue;
    const fourcc = readFourcc(view, firstEntry + 4);
    const entryEnd = firstEntry + view.getUint32(firstEntry);

    if (handler === 'vide') {
      if (fourcc === 'avc1' || fourcc === 'avc3') {
        video = avcCodecString(view, firstEntry, entryEnd) ?? 'avc1.640028';
      } else if (fourcc === 'hvc1' || fourcc === 'hev1') {
        video = `${fourcc}.1.6.L150.90`;
      } else if (fourcc === 'vp09') {
        video = 'vp09.00.10.08';
      } else if (fourcc === 'av01') {
        video = 'av01.0.08M.08';
      } else {
        video = fourcc;
      }
    } else if (handler === 'soun') {
      if (fourcc === 'mp4a') {
        // YouTube audio is AAC-LC (object type 2) — mp4a.40.2.
        audio = 'mp4a.40.2';
      } else if (fourcc === 'opus') {
        audio = 'opus';
      } else if (fourcc === 'ec-3') {
        audio = 'ec-3';
      } else {
        audio = fourcc;
      }
    }
  }

  return { video, audio };
}

// ---------------------------------------------------------------------------
// Stream index (init segment + segment table)
// ---------------------------------------------------------------------------

export interface StreamIndex {
  /** Byte range `[start, end)` of the init segment (`ftyp` + `moov`). */
  initStart: number;
  initEnd: number;
  codecs: DetectedCodecs;
  table: SidxTable;
}

export class MseStreamError extends Error {
  constructor(
    public code:
      | 'unsupported_container'
      | 'no_sidx'
      | 'no_codecs'
      | 'codec_unsupported'
      | 'fetch_failed'
      | 'mse_unavailable'
      | 'append_failed',
    message: string,
  ) {
    super(message);
    this.name = 'MseStreamError';
  }
}

/**
 * Build a `StreamIndex` from the first `INIT_FETCH_BYTES` of a relay URL.
 *
 * `kind` selects which track's codec is required: a YouTube DASH stream is a
 * single-track init (video-only MP4 or audio-only M4A), so requiring both
 * codecs would fail on every real stream. The other track is simply absent
 * from the init region and reported as null.
 *
 * Throws `MseStreamError` for a non-fMP4 container, a missing `sidx`, or a
 * missing codec for the requested track.
 */
export async function loadStreamIndex(
  url: string,
  kind: 'video' | 'audio',
  signal?: AbortSignal,
): Promise<StreamIndex> {
  const head = await fetchRange(url, 0, INIT_FETCH_BYTES - 1, signal);
  const view = new DataView(head);

  // Container check: fMP4 starts with a `ftyp` box; EBML (WebM/MKV) starts with
  // the magic 0x1A45DFA3. We only implement fMP4 seeking (sidx).
  if (
    head.byteLength >= 4 &&
    view.getUint8(0) === 0x1a &&
    view.getUint8(1) === 0x45 &&
    view.getUint8(2) === 0xdf &&
    view.getUint8(3) === 0xa3
  ) {
    throw new MseStreamError(
      'unsupported_container',
      'WebM/EBML dual-stream is not supported (fMP4 only)',
    );
  }

  const moov = findBox(view, 0, head.byteLength, 'moov');
  if (!moov) {
    throw new MseStreamError('no_sidx', 'init region has no moov box');
  }
  const sidx = findBox(view, 0, head.byteLength, 'sidx');
  if (!sidx) {
    throw new MseStreamError('no_sidx', 'no sidx box — not a seekable DASH stream');
  }

  const firstFragmentOffset = sidx.start + sidx.size;
  const table = parseSidx(view, sidx.body, sidx.start + sidx.size, firstFragmentOffset);
  if (table.references.length === 0) {
    throw new MseStreamError('no_sidx', 'sidx has no references');
  }

  const codecs = detectStreamCodecs(head);
  const required = kind === 'video' ? codecs.video : codecs.audio;
  if (!required) {
    throw new MseStreamError(
      'no_codecs',
      `could not detect ${kind} codec in a single-track init`,
    );
  }

  return {
    initStart: 0,
    initEnd: moov.start + moov.size, // ftyp + moov only (exclude sidx)
    codecs,
    table,
  };
}

// ---------------------------------------------------------------------------
// Range fetch
// ---------------------------------------------------------------------------

/**
 * Fetch `[start, end]` bytes from a relay URL. Exported for unit testing the
 * range-status guard.
 */
export async function fetchRange(
  url: string,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Range: `bytes=${start}-${end}` },
      signal,
    });
  } catch (err) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    throw new MseStreamError('fetch_failed', `range fetch failed: ${String(err)}`);
  }
  if (response.status !== 206 && !(response.status === 200 && start === 0)) {
    // A 200 to a non-zero offset means the relay ignored the Range header and
    // returned the whole body — appending those bytes would corrupt the stream.
    throw new MseStreamError(
      'fetch_failed',
      `range fetch ${start}-${end} → HTTP ${response.status}`,
    );
  }
  return response.arrayBuffer();
}

/** Pick the first `mimeType` the browser's MSE can actually decode. */
function resolveMimeType(
  kind: 'video' | 'audio',
  codec: string,
): string | null {
  const candidates =
    kind === 'video'
      ? [`video/mp4; codecs="${codec}"`, 'video/mp4']
      : [`audio/mp4; codecs="${codec}"`, 'audio/mp4'];
  for (const mimeType of candidates) {
    if (
      typeof MediaSource !== 'undefined' &&
      MediaSource.isTypeSupported(mimeType)
    ) {
      return mimeType;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Player
// ---------------------------------------------------------------------------

export interface MseStreamUrls {
  video: string;
  audio: string;
}

interface StreamState {
  url: string;
  index: StreamIndex;
  sb: SourceBuffer | null;
  /** Next fragment index to consider appending. */
  next: number;
  /** An `appendBuffer` is in flight — no new append until `updateend`. */
  busy: boolean;
  /** AbortController for the fragment fetch currently being appended. */
  inFlight: AbortController | null;
  /** Incremented on seek: async continuations from a stale epoch are dropped. */
  epoch: number;
}

export interface MseStreamPlayerOptions {
  /** Total media duration in seconds, when known (e.g. from yt-dlp metadata).
   *  Set on the MediaSource so the element reports a finite `duration` and the
   *  seek bar / total-time display work before the first fragments land. */
  duration?: number;
}

/**
 * Drives one MediaSource with a video + audio fMP4 DASH pair.
 *
 * Lifecycle:
 *  1. `new MseStreamPlayer(urls, options?)` — creates the MediaSource + blob URL.
 *  2. Set the blob URL as the `<video>` `src` (React renders it).
 *  3. `attach(el)` once the element is mounted — starts the pipeline on
 *     `sourceopen` (or immediately if the source is already open). Idempotent
 *     for the same element; a replacement element (layout swap / fullscreen
 *     remount) re-seats the feed on the new node.
 *  4. `destroy()` — abort fetches, clear buffers, revoke the blob URL.
 */
export class MseStreamPlayer {
  readonly blobUrl: string;
  private ms: MediaSource;
  private urls: MseStreamUrls;
  private duration: number | null;
  private headAbortVideo = new AbortController();
  private headAbortAudio = new AbortController();
  private video: HTMLVideoElement | null = null;
  private videoStream: StreamState | null = null;
  private audioStream: StreamState | null = null;
  private tick: ReturnType<typeof setInterval> | null = null;
  private destroyed = false;
  private ended = false;
  private started = false;
  /** A `sourceopen` listener is registered or `start()` is in flight — a
   *  second `attach()` for the same element must not queue another start. */
  private pending = false;
  private onError: ((error: MseStreamError) => void) | null = null;

  constructor(urls: MseStreamUrls, options: MseStreamPlayerOptions = {}) {
    if (typeof MediaSource === 'undefined') {
      throw new MseStreamError('mse_unavailable', 'MediaSource is not available');
    }
    this.urls = urls;
    this.duration =
      typeof options.duration === 'number' && Number.isFinite(options.duration)
        ? options.duration
        : null;
    this.ms = new MediaSource();
    this.blobUrl = URL.createObjectURL(this.ms);
  }

  /** Register the error sink (typed, surfaced as a toast by the caller). */
  setOnError(handler: (error: MseStreamError) => void): void {
    this.onError = handler;
  }

  /**
   * Bind to the mounted `<video>` element (whose `src` is `blobUrl`) and start
   * feeding once the MediaSource opens. Idempotent per element: calling it
   * again with the same element while a start is pending or running is a
   * no-op, and with a replacement element (layout swap / fullscreen remount)
   * it re-seats the feed on the new element.
   */
  attach(video: HTMLVideoElement): void {
    if (this.destroyed) return;
    // Same element and a start is already pending or running: nothing to do.
    // This is the common double-attach (callback ref + effect) on first mount.
    if (this.video === video && (this.started || this.pending)) return;
    if (this.video && this.video !== video) {
      // A different element owns the MediaSource now. A MediaSource attaches to
      // exactly one element, so the old element must release it (otherwise the
      // new element cannot open the same blob URL) and the feed must be
      // re-seated from scratch on the replacement.
      this.reattach(video);
      return;
    }
    this.video = video;

    const start = () => {
      this.pending = false;
      if (this.destroyed) return;
      void this.start();
    };
    if (this.started) {
      // Feed already running — just rebind the element listeners.
      video.addEventListener('seeking', this.handleSeeking);
      video.addEventListener('timeupdate', this.handleTick);
      this.applyDuration();
    } else if (this.ms.readyState === 'open') {
      start();
    } else {
      this.pending = true;
      this.ms.addEventListener('sourceopen', start, { once: true });
    }
  }

  /**
   * Move the feed to a replacement `<video>` element. The old element is
   * paused and detached (freeing the MediaSource); the stream state is reset
   * so `start()` rebuilds the SourceBuffers once the new element opens the
   * source. The blob URL is unchanged, so the new element (rendered with the
   * same `src`) opens it and fires `sourceopen`.
   */
  private reattach(video: HTMLVideoElement): void {
    const old = this.video;
    if (old) {
      old.removeEventListener('seeking', this.handleSeeking);
      old.removeEventListener('timeupdate', this.handleTick);
      try {
        old.pause();
      } catch {
        // ignore
      }
      old.removeAttribute('src');
      try {
        old.load();
      } catch {
        // ignore
      }
    }
    // Drop the old SourceBuffers — they belong to the MediaSource we just
    // detached, and `start()` recreates them on the new element's sourceopen.
    for (const stream of [this.videoStream, this.audioStream]) {
      stream?.inFlight?.abort();
      try {
        if (stream?.sb) this.ms.removeSourceBuffer(stream.sb);
      } catch {
        // The source may already be closing — nothing to do.
      }
    }
    this.videoStream = null;
    this.audioStream = null;
    if (this.tick !== null) clearInterval(this.tick);
    this.tick = null;
    this.started = false;
    this.ended = false;
    this.pending = false;
    this.video = video;

    const start = () => {
      this.pending = false;
      if (this.destroyed) return;
      void this.start();
    };
    if (this.ms.readyState === 'open') {
      start();
    } else {
      this.pending = true;
      this.ms.addEventListener('sourceopen', start, { once: true });
      // The replacement element renders with the same blob URL in its `src`,
      // but its automatic load may have stalled (or errored) while the old
      // element still held the MediaSource. Re-trigger the load now that the
      // source is free — this is what fires `sourceopen` and lets `start()`
      // rebuild the SourceBuffers on the new element.
      try {
        video.load();
      } catch {
        // ignore
      }
    }
  }

  /** Publish the known total duration onto the MediaSource (best effort). */
  private applyDuration(): void {
    if (this.duration === null || this.ms.readyState !== 'open') return;
    try {
      if (!Number.isFinite(this.ms.duration) || Math.abs(this.ms.duration - this.duration) > 0.5) {
        this.ms.duration = this.duration;
      }
    } catch {
      // Setting duration can throw if the source closed concurrently — ignore.
    }
  }

  private fail(error: MseStreamError): void {
    if (this.destroyed) return;
    this.onError?.(error);
  }

  private async start(): Promise<void> {
    const video = this.video;
    if (!video) return;
    try {
      const [videoIndex, audioIndex] = await Promise.all([
        loadStreamIndex(this.urls.video, 'video', this.headAbortVideo.signal),
        loadStreamIndex(this.urls.audio, 'audio', this.headAbortAudio.signal),
      ]);
      // The awaits above give a reattach/destroy a window to close the source;
      // addSourceBuffer on a non-open MediaSource throws InvalidStateError and
      // would surface as a spurious error toast.
      if (this.destroyed || this.ms.readyState !== 'open') return;

      const videoCodec = videoIndex.codecs.video;
      const audioCodec = audioIndex.codecs.audio;
      if (!videoCodec || !audioCodec) {
        throw new MseStreamError(
          'no_codecs',
          'dual-stream init is missing a required track codec',
        );
      }
      const videoMime = resolveMimeType('video', videoCodec);
      const audioMime = resolveMimeType('audio', audioCodec);
      if (!videoMime || !audioMime) {
        throw new MseStreamError(
          'codec_unsupported',
          `MSE cannot decode ${videoCodec}/${audioCodec}`,
        );
      }

      this.videoStream = this.makeStream(this.urls.video, videoIndex, videoMime);
      this.audioStream = this.makeStream(this.urls.audio, audioIndex, audioMime);

      // Append both init segments, then start the feed loop.
      this.appendInit(this.videoStream);
      this.appendInit(this.audioStream);

      video.addEventListener('seeking', this.handleSeeking);
      video.addEventListener('timeupdate', this.handleTick);
      this.started = true;
      this.pending = false;
      this.tick = setInterval(this.handleTick, TICK_MS);
      this.applyDuration();
    } catch (err) {
      if (err instanceof MseStreamError) this.fail(err);
      else this.fail(new MseStreamError('fetch_failed', String(err)));
    }
  }

  private makeStream(
    url: string,
    index: StreamIndex,
    mimeType: string,
  ): StreamState {
    const sb = this.ms.addSourceBuffer(mimeType);
    sb.mode = 'segments';
    return {
      url,
      index,
      sb,
      next: 0,
      busy: false,
      inFlight: null,
      epoch: 0,
    };
  }

  private appendInit(stream: StreamState): void {
    const { sb, index } = stream;
    if (!sb) return;
    const onEnd = () => {
      sb.removeEventListener('updateend', onEnd);
      sb.removeEventListener('error', onErr);
      this.pump(stream);
    };
    const onErr = () => {
      sb.removeEventListener('updateend', onEnd);
      sb.removeEventListener('error', onErr);
      this.fail(
        new MseStreamError('append_failed', 'init segment append failed'),
      );
    };
    sb.addEventListener('updateend', onEnd);
    sb.addEventListener('error', onErr);
    void fetchRange(stream.url, index.initStart, index.initEnd - 1).then(
      (bytes) => {
        // Destroy may have removed the buffer mid-fetch — appending then would
        // throw InvalidStateError as an unhandled rejection.
        if (!this.destroyed) sb.appendBuffer(bytes);
      },
      (err) => {
        if (!this.destroyed) this.fail(toMseError(err));
      },
    );
  }

  /** Append fragments ahead of the playhead, one at a time, in order. */
  private pump(stream: StreamState): void {
    if (this.destroyed || !stream.sb || stream.busy) return;
    const references = stream.index.table.references;
    if (stream.next >= references.length) {
      this.maybeEndOfStream();
      return;
    }
    const video = this.video;
    if (!video) return;
    const ref = references[stream.next];
    if (!ref) return;
    if (ref.startTime >= video.currentTime + AHEAD_SECONDS) return; // enough ahead

    // Skip a fragment that is already fully buffered (e.g. after a backward seek).
    if (isBufferedAt(stream.sb, ref.startTime)) {
      stream.next++;
      this.pump(stream);
      return;
    }

    stream.busy = true;
    const epoch = stream.epoch;
    const controller = new AbortController();
    stream.inFlight = controller;
    const sb = stream.sb;
    if (!sb) return;
    void fetchRange(
      stream.url,
      ref.offset,
      ref.offset + ref.size - 1,
      controller.signal,
    ).then(
      (bytes) => {
        // A seek (or destroy) superseded this fetch: a newer append now owns
        // the SourceBuffer, so drop these bytes and its bookkeeping. Listeners
        // are only registered once we know we will append, so nothing leaks.
        if (this.destroyed || stream.inFlight !== controller) return;
        const onEnd = () => {
          sb.removeEventListener('updateend', onEnd);
          sb.removeEventListener('error', onErr);
          stream.busy = false;
          stream.inFlight = null;
          // A seek during the append bumped the epoch — drop the stale advance.
          if (epoch === stream.epoch) stream.next++;
          this.pump(stream);
          this.maybeEndOfStream();
        };
        const onErr = () => {
          sb.removeEventListener('updateend', onEnd);
          sb.removeEventListener('error', onErr);
          stream.busy = false;
          stream.inFlight = null;
          this.fail(
            new MseStreamError('append_failed', 'fragment append failed'),
          );
        };
        sb.addEventListener('updateend', onEnd);
        sb.addEventListener('error', onErr);
        sb.appendBuffer(bytes);
      },
      (err) => {
        // Aborted mid-fetch (seek/destroy) or a superseded fetch: only unwind
        // if this controller still owns the stream.
        if (stream.inFlight !== controller) return;
        stream.busy = false;
        stream.inFlight = null;
        if (controller.signal.aborted || this.destroyed) return;
        this.fail(toMseError(err));
      },
    );
  }

  private maybeEndOfStream(): void {
    if (this.ended || this.destroyed) return;
    const v = this.videoStream;
    const a = this.audioStream;
    if (!v || !a) return;
    // Calling endOfStream() while a SourceBuffer is still updating throws
    // InvalidStateError, which would swallow the EOS transition and leave the
    // element waiting forever — wait until both buffers are idle.
    if (v.sb?.updating || a.sb?.updating) return;
    const vDone = v.next >= v.index.table.references.length;
    const aDone = a.next >= a.index.table.references.length;
    if (vDone && aDone && this.ms.readyState === 'open') {
      try {
        this.ms.endOfStream();
        // Only latch once the transition actually succeeded, so a concurrent
        // close (which throws) leaves the flag unset and retryable.
        this.ended = true;
      } catch {
        // endOfStream can throw if the source closed concurrently — ignore.
      }
    }
  }

  private handleSeeking = (): void => {
    const video = this.video;
    if (!video || this.destroyed) return;
    const target = video.currentTime;
    for (const stream of [this.videoStream, this.audioStream]) {
      if (!stream || !stream.sb) continue;
      // Invalidate any in-flight append from the previous position.
      stream.epoch++;
      stream.inFlight?.abort();
      if (!stream.sb.updating) {
        stream.inFlight = null;
        stream.busy = false;
      }
      const idx = findSegmentForTime(stream.index.table, target);
      stream.next = idx;
      this.removeBufferedOutside(stream, target);
      this.pump(stream);
    }
  };

  private handleTick = (): void => {
    if (this.destroyed) return;
    for (const stream of [this.videoStream, this.audioStream]) {
      if (!stream) continue;
      this.pump(stream);
      this.removeOldBuffer(stream);
    }
  };

  /**
   * Drop buffered ranges entirely before `target - KEEP_BEHIND` so the
   * SourceBuffer never grows without bound on a long session.
   */
  private removeOldBuffer(stream: StreamState): void {
    const video = this.video;
    if (!stream.sb || stream.sb.updating || !video) return;
    const keepFrom = video.currentTime - KEEP_BEHIND_SECONDS;
    const buffered = stream.sb.buffered;
    for (let i = 0; i < buffered.length; i++) {
      const start = buffered.start(i);
      const end = buffered.end(i);
      if (end <= keepFrom) {
        try {
          stream.sb.remove(start, end);
        } catch {
          // remove() throws if the buffer became updating concurrently — skip.
        }
        return; // one removal per tick; sb.updating is now true
      }
    }
  }

  /**
   * On seek, drop buffered ranges that are far from the target so the decoder
   * does not hold stale data across the whole timeline.
   */
  private removeBufferedOutside(stream: StreamState, target: number): void {
    if (!stream.sb || stream.sb.updating) return;
    const buffered = stream.sb.buffered;
    const keepStart = Math.max(0, target - KEEP_BEHIND_SECONDS);
    for (let i = 0; i < buffered.length; i++) {
      const start = buffered.start(i);
      const end = buffered.end(i);
      // Remove any range that ends before the keep window opens.
      if (end <= keepStart) {
        try {
          stream.sb.remove(start, end);
        } catch {
          // ignore concurrent update
        }
        return;
      }
    }
  }

  /** Tear down: abort fetches, detach listeners, revoke the blob URL. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.tick !== null) clearInterval(this.tick);
    this.tick = null;
    this.headAbortVideo?.abort();
    this.headAbortAudio?.abort();
    for (const stream of [this.videoStream, this.audioStream]) {
      stream?.inFlight?.abort();
      if (stream?.sb) {
        try {
          this.ms.removeSourceBuffer(stream.sb);
        } catch {
          // The source may already be closing — nothing to do.
        }
      }
    }
    this.video?.removeEventListener('seeking', this.handleSeeking);
    this.video?.removeEventListener('timeupdate', this.handleTick);
    URL.revokeObjectURL(this.blobUrl);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toMseError(err: unknown): MseStreamError {
  if (err instanceof MseStreamError) return err;
  return new MseStreamError('fetch_failed', String(err));
}

function isBufferedAt(sb: SourceBuffer, time: number): boolean {
  const buffered = sb.buffered;
  for (let i = 0; i < buffered.length; i++) {
    if (time >= buffered.start(i) && time < buffered.end(i)) return true;
  }
  return false;
}

/** Index of the fragment containing `time` (binary search over the table). */
export function findSegmentForTime(table: SidxTable, time: number): number {
  const references = table.references;
  if (references.length === 0) return 0;
  let lo = 0;
  let hi = references.length - 1;
  let result = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const ref = references[mid];
    if (!ref) break;
    if (time < ref.startTime) {
      hi = mid - 1;
    } else if (time >= ref.startTime + ref.duration) {
      lo = mid + 1;
      result = Math.min(mid + 1, references.length - 1);
    } else {
      return mid;
    }
  }
  return result;
}
