/**
 * Shared avatars — the bytes side of a Freenet profile (docs §10.7 ③).
 * ---------------------------------------------------------------------------
 * A profile state carries its avatar as base64 with a **64 KiB decoded** cap
 * (`MAX_AVATAR_BYTES` in `crates/entei-freenet-profile-contract/src/lib.rs`).
 * The local profile allows a 200 KiB / 256 px upload, so the two budgets differ
 * and the image has to be re-encoded before it is published — this module owns
 * that re-encode and the reverse trip (cached bytes → a URL the DOM can show).
 *
 * ## Two halves, one cap
 *
 * - **Out** ([`fitAvatarToBudget`] + [`shareLocalAvatar`]): decode the chosen
 *   image, then walk a ladder of (longest edge, quality) attempts, largest and
 *   highest quality first, and keep the FIRST encoding that fits the cap. The
 *   ladder exists because the size of a WebP is not predictable from the pixel
 *   count: a photo and a flat colour at the same 128 px differ by an order of
 *   magnitude, so guessing one fixed setting would either waste the budget or
 *   silently fail for half the images.
 * - **In** ([`decodeSharedAvatar`] + [`FreenetAvatarUrls`]): a received base64
 *   string becomes bytes (fail-closed at the cap) and then one object URL per
 *   author. The URL is cached because the feed re-renders constantly: creating a
 *   new `blob:` URL per render would leak one blob per paint.
 *
 * ## Why no dependency
 *
 * `createImageBitmap` + a 2D canvas + `canvas.toBlob` are the browser's own
 * decoder and encoder; adding an image library to resize one 256 px thumbnail
 * would be a whole dependency for a call the platform already makes.
 *
 * Everything that touches the DOM is behind a `typeof` guard, so importing this
 * module in the test host (and in the browser build) is safe: the pure rules run
 * anywhere, and only the calls that need a canvas report "unsupported".
 * ---------------------------------------------------------------------------
 */

import { FREENET_MAX_AVATAR_BYTES } from './freenet-limits';

/**
 * The encode ladder, tried in order until one attempt fits the cap.
 *
 * The first attempt is the design's "WebP 128 px 程度" budget with room to
 * spare (256 px at high quality fits most portraits under 64 KiB), and each
 * later step drops either the edge or the quality — never both at once, so the
 * result stays as sharp as the budget allows. Seven attempts is a few hundred
 * milliseconds in the worst case and stops a 4K source from being re-encoded
 * forever.
 */
export const FREENET_AVATAR_ATTEMPTS: readonly AvatarAttempt[] = [
  { maxEdge: 256, quality: 0.8 },
  { maxEdge: 192, quality: 0.8 },
  { maxEdge: 128, quality: 0.8 },
  { maxEdge: 128, quality: 0.6 },
  { maxEdge: 96, quality: 0.8 },
  { maxEdge: 96, quality: 0.6 },
  { maxEdge: 64, quality: 0.7 },
];

/** One rung of [`FREENET_AVATAR_ATTEMPTS`]. */
export interface AvatarAttempt {
  /** Longest edge of the encoded image, in px (never upscales). */
  maxEdge: number;
  /** Encoder quality, 0..1. */
  quality: number;
}

/** The format every attempt asks the browser for. */
export const FREENET_AVATAR_MIME = 'image/webp';

/** One successfully encoded avatar. */
export interface FittedAvatar {
  bytes: Uint8Array;
  mime: string;
  /** Longest edge of the encoded image (the rung that fit). */
  edge: number;
}

/**
 * Encode one rung and return its bytes, or `null` when the encoder cannot
 * produce that rung at all (no canvas, a decoder failure, a browser that
 * ignored the requested format).
 */
export type AvatarEncoder = (attempt: AvatarAttempt) => Promise<Uint8Array | null>;

/**
 * Walk `attempts` and return the first encoding that fits `maxBytes`.
 *
 * `<=` is deliberate: the contract accepts 64 KiB exactly and rejects one byte
 * more, and the boundary is pinned by tests on both sides. An attempt that
 * yields nothing is skipped (not a failure) so one bad rung cannot abort the
 * ladder.
 */
export async function fitAvatarToBudget(
  encode: AvatarEncoder,
  maxBytes: number = FREENET_MAX_AVATAR_BYTES,
  attempts: readonly AvatarAttempt[] = FREENET_AVATAR_ATTEMPTS,
): Promise<FittedAvatar | null> {
  for (const attempt of attempts) {
    const bytes = await encode(attempt);
    if (bytes === null || bytes.length === 0) continue;
    if (bytes.length <= maxBytes) {
      return { bytes, mime: FREENET_AVATAR_MIME, edge: attempt.maxEdge };
    }
  }
  return null;
}

/* ------------------------------------------------------------------------ */
/* base64 (pure, no Buffer / no DOM)                                        */
/* ------------------------------------------------------------------------ */

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

/** Standard base64 of `bytes` (the contract's wire form). */
export function bytesToBase64(bytes: Uint8Array): string {
  // Built in chunks: `String.fromCharCode(...bytes)` blows the argument limit
  // at 64 KiB.
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * Decode standard base64; `null` when the string is not base64 at all.
 *
 * Strict on purpose: `atob` happily ignores whitespace, and a lenient decode
 * would turn a truncated avatar into a garbage image that the browser then
 * renders as a broken icon.
 */
export function base64ToBytes(base64: string): Uint8Array | null {
  const text = base64.trim();
  if (text.length === 0 || text.length % 4 !== 0 || !BASE64_PATTERN.test(text)) {
    return null;
  }
  let binary: string;
  try {
    binary = atob(text);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/** The `data:` URL form of an encoded avatar. */
export function avatarDataUrl(mime: string, base64: string): string {
  return `data:${mime};base64,${base64}`;
}

/** One cached avatar row as the database hands it over (docs §10.7 ③). */
export interface CachedAvatarRow {
  authorId: string;
  /** Contract `version` the bytes belong to — the URL cache key. */
  version: number;
  avatarMime: string;
  avatarBase64: string;
}

/**
 * Fold cached rows into the URL cache — the read path of docs §10.7 ③.
 *
 * Each row is decoded fail-closed ([`decodeSharedAvatar`]): a peer that stored
 * an oversized or non-image avatar gets no URL at all, which leaves the default
 * picture in place instead of a broken image.
 */
export function applyCachedAvatars(
  urls: FreenetAvatarUrls,
  rows: readonly CachedAvatarRow[],
  maxBytes: number = FREENET_MAX_AVATAR_BYTES,
): void {
  for (const row of rows) {
    urls.set(
      row.authorId,
      row.version,
      decodeSharedAvatar(row.avatarBase64, row.avatarMime, maxBytes),
    );
  }
}

/** A decoded avatar, ready to become a `Blob`. */
export interface DecodedAvatar {
  bytes: Uint8Array;
  /** Lower-cased `image/…` type. */
  mime: string;
}

/**
 * Turn a wire avatar into bytes, or `null` when it must not be shown.
 *
 * Fail-closed on every axis the contract enforces: a non-image MIME, a missing
 * or non-base64 payload, an empty image, and — the cap that matters — more than
 * 64 KiB decoded. Accepting an oversized one would let a single peer fill the
 * renderer's memory with whatever it liked.
 */
export function decodeSharedAvatar(
  base64: string | null | undefined,
  mime: string | null | undefined,
  maxBytes: number = FREENET_MAX_AVATAR_BYTES,
): DecodedAvatar | null {
  if (typeof base64 !== 'string' || typeof mime !== 'string') return null;
  const type = mime.trim().toLowerCase();
  if (!type.startsWith('image/')) return null;
  const bytes = base64ToBytes(base64);
  if (bytes === null || bytes.length === 0 || bytes.length > maxBytes) return null;
  return { bytes, mime: type };
}

/**
 * A `BlobPart` for `bytes`.
 *
 * TS 5.7 made typed arrays generic over their buffer (`Uint8Array<ArrayBufferLike>`),
 * and `BlobPart` only accepts the `ArrayBuffer` flavour — a plain `Uint8Array`
 * annotation carries `ArrayBufferLike`, which includes `SharedArrayBuffer`. A
 * copy into a fresh array narrows it back and costs nothing at 64 KiB.
 */
function blobPart(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(bytes);
}

/* ------------------------------------------------------------------------ */
/* Object URLs (one per author, revoked when replaced)                      */
/* ------------------------------------------------------------------------ */

/** The two object-URL primitives, injected so tests can count calls. */
export interface AvatarUrlSink {
  createUrl: (blob: Blob) => string;
  revokeUrl: (url: string) => void;
}

const browserSink: AvatarUrlSink = {
  createUrl: (blob) => URL.createObjectURL(blob),
  revokeUrl: (url) => URL.revokeObjectURL(url),
};

/**
 * authorId → `blob:` URL of that author's avatar.
 *
 * A row is keyed by the profile `version` it came from, so a re-read of an
 * unchanged profile reuses the URL instead of creating (and leaking) a second
 * one, and a newer version replaces it — revoking the old URL in the same step,
 * because a `blob:` URL holds its bytes alive until it is revoked.
 */
export class FreenetAvatarUrls {
  private readonly sink: AvatarUrlSink;
  private readonly entries = new Map<string, { url: string; version: number }>();

  constructor(sink: AvatarUrlSink = browserSink) {
    this.sink = sink;
  }

  /** How many authors currently hold a URL. */
  get size(): number {
    return this.entries.size;
  }

  /** Whether this author already has a URL (no re-read needed). */
  has(authorId: string): boolean {
    return this.entries.has(authorId);
  }

  /** The URL for this author, or `null` when none was created. */
  get(authorId: string): string | null {
    return this.entries.get(authorId)?.url ?? null;
  }

  /** Every known URL, keyed by author (for a caller that needs a snapshot). */
  snapshot(): Map<string, string> {
    const out = new Map<string, string>();
    for (const [authorId, entry] of this.entries) out.set(authorId, entry.url);
    return out;
  }

  /**
   * Record the avatar for `authorId` at `version`.
   *
   * Returns the URL to show (the existing one when the version is unchanged, a
   * new one when it moved, `null` when there is nothing displayable). An
   * undecodable or oversized avatar also DELETES the row, so a peer cannot keep
   * an old picture on screen by publishing a broken one.
   */
  set(authorId: string, version: number, avatar: DecodedAvatar | null): string | null {
    const existing = this.entries.get(authorId);
    if (avatar === null) {
      if (existing !== undefined) this.delete(authorId);
      return null;
    }
    if (existing !== undefined && existing.version === version) return existing.url;
    if (existing !== undefined) this.delete(authorId);
    let url: string;
    try {
      url = this.sink.createUrl(new Blob([blobPart(avatar.bytes)], { type: avatar.mime }));
    } catch {
      // A runtime without a Blob registry (a test host): the avatar is simply
      // not shown, which is the same state as "not fetched".
      return null;
    }
    this.entries.set(authorId, { url, version });
    return url;
  }

  /** Forget one author and release its bytes. */
  delete(authorId: string): void {
    const existing = this.entries.get(authorId);
    if (existing === undefined) return;
    this.entries.delete(authorId);
    try {
      this.sink.revokeUrl(existing.url);
    } catch {
      // Already revoked (or never registered): nothing to release.
    }
  }

  /** Release every URL (session teardown). */
  clear(): void {
    for (const authorId of [...this.entries.keys()]) this.delete(authorId);
  }
}

/* ------------------------------------------------------------------------ */
/* Own avatar → publishable bytes (browser)                                 */
/* ------------------------------------------------------------------------ */

/** What the profile editor does with the locally chosen avatar. */
export type AvatarShareResult =
  /** A bundled `/avatars/N.webp` path: local file, no bytes we hold. */
  | { kind: 'bundled' }
  | { kind: 'shared'; dataUrl: string; mime: string; edge: number; bytes: number }
  /** Undecodable, or no attempt fit the cap. */
  | { kind: 'failed'; reason: 'unsupported' | 'decode' | 'over-budget' };

const DATA_URL_PATTERN = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i;

/** The bytes + type of a `data:image/…;base64,…` URL, or `null`. */
function blobFromDataUrl(dataUrl: string): Blob | null {
  const match = DATA_URL_PATTERN.exec(dataUrl.trim());
  if (match === null) return null;
  const mime = (match[1] as string).toLowerCase();
  const bytes = base64ToBytes(match[2] as string);
  if (bytes === null || bytes.length === 0) return null;
  return new Blob([blobPart(bytes)], { type: mime });
}

/** `canvas.toBlob` as a promise (`null` when the encoder refused). */
function canvasToBlob(
  canvas: HTMLCanvasElement,
  mime: string,
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), mime, quality);
    } catch {
      resolve(null);
    }
  });
}

/**
 * Re-encode one rung of the ladder from a decoded bitmap.
 *
 * The image is centre-cropped to a square first (the hexagon clip wants a
 * square source, exactly like the local 256 px avatar) and never upscaled: a
 * 40 px source at "256 px" would only cost bytes for no visible detail.
 */
async function encodeBitmapAttempt(
  bitmap: ImageBitmap,
  attempt: AvatarAttempt,
): Promise<Uint8Array | null> {
  const sourceEdge = Math.min(bitmap.width, bitmap.height);
  if (!(sourceEdge > 0)) return null;
  const edge = Math.min(attempt.maxEdge, sourceEdge);
  const canvas = document.createElement('canvas');
  canvas.width = edge;
  canvas.height = edge;
  const context = canvas.getContext('2d');
  if (context === null) return null;
  context.drawImage(
    bitmap,
    (bitmap.width - sourceEdge) / 2,
    (bitmap.height - sourceEdge) / 2,
    sourceEdge,
    sourceEdge,
    0,
    0,
    edge,
    edge,
  );
  const blob = await canvasToBlob(canvas, FREENET_AVATAR_MIME, attempt.quality);
  if (blob === null) return null;
  // A browser that ignores the requested format silently produces PNG, which is
  // several times larger and would defeat the whole ladder. Treating it as a
  // failed rung makes the publish report honestly ("not shared") instead of
  // shipping an image the contract then rejects.
  if (blob.type !== FREENET_AVATAR_MIME) return null;
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * Fit the locally chosen avatar into the contract's 64 KiB budget.
 *
 * `bundled` means "nothing to share" (a bundled `/avatars/N.webp` path is a
 * local asset, not bytes this device holds) and is NOT an error — the profile
 * still publishes, just without a picture. `failed` is the case the editor
 * reports to the user.
 */
export async function shareLocalAvatar(
  avatar: string,
  maxBytes: number = FREENET_MAX_AVATAR_BYTES,
): Promise<AvatarShareResult> {
  if (typeof avatar !== 'string' || !avatar.trim().toLowerCase().startsWith('data:image/')) {
    return { kind: 'bundled' };
  }
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') {
    return { kind: 'failed', reason: 'unsupported' };
  }
  const blob = blobFromDataUrl(avatar);
  if (blob === null) return { kind: 'failed', reason: 'decode' };

  let bitmap: ImageBitmap;
  try {
    // `from-image` honours EXIF orientation: a phone photo would otherwise be
    // published rotated 90°.
    bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  } catch {
    return { kind: 'failed', reason: 'decode' };
  }
  try {
    const fitted = await fitAvatarToBudget(
      (attempt) => encodeBitmapAttempt(bitmap, attempt),
      maxBytes,
    );
    if (fitted === null) return { kind: 'failed', reason: 'over-budget' };
    const base64 = bytesToBase64(fitted.bytes);
    return {
      kind: 'shared',
      dataUrl: avatarDataUrl(fitted.mime, base64),
      mime: fitted.mime,
      edge: fitted.edge,
      bytes: fitted.bytes.length,
    };
  } finally {
    bitmap.close();
  }
}
