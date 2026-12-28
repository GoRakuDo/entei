/**
 * Local avatar image helpers — the bytes side of a device profile.
 * ---------------------------------------------------------------------------
 * A locally chosen image is clamped to a 1024 px ceiling and walked through an
 * encode ladder until it fits the local profile's byte budget. The ladder tries
 * the largest, highest-quality setting first and keeps the first encoding that
 * fits: dropping quality before edge keeps detailed photos sharp instead of
 * crushing them into thumbnails.
 *
 * Everything that touches the DOM is behind a `typeof` guard, so importing this
 * module in the test host and in the browser build is safe: the pure rules run
 * anywhere, and only the canvas calls need a browser.
 * ---------------------------------------------------------------------------
 */

import { PROFILE_AVATAR_MAX_BYTES } from './profile-store';

/** The longest edge any attempt may request, in px (never upscales). */
export const AVATAR_MAX_EDGE = 1024;

/** One rung of [`AVATAR_ATTEMPTS`]. */
export interface AvatarAttempt {
  /** Longest edge of the encoded image, in px (never upscales). */
  maxEdge: number;
  /** Encoder quality, 0..1. */
  quality: number;
}

/**
 * The encode ladder, tried in order until one attempt fits the cap.
 *
 * The first rungs keep the full 1024 px ceiling and drop quality first
 * (0.9 → 0.35); only when even a low-quality 1024 px encode is over budget
 * does the edge step down (768 → 512 → 384), then the smaller rungs remain as
 * the last resort for stubborn images.
 */
const AVATAR_ATTEMPTS: readonly AvatarAttempt[] = [
  { maxEdge: 1024, quality: 0.9 },
  { maxEdge: 1024, quality: 0.8 },
  { maxEdge: 1024, quality: 0.65 },
  { maxEdge: 1024, quality: 0.5 },
  { maxEdge: 1024, quality: 0.35 },
  { maxEdge: 768, quality: 0.7 },
  { maxEdge: 768, quality: 0.5 },
  { maxEdge: 512, quality: 0.75 },
  { maxEdge: 512, quality: 0.55 },
  { maxEdge: 384, quality: 0.75 },
  { maxEdge: 256, quality: 0.8 },
  { maxEdge: 256, quality: 0.6 },
  { maxEdge: 192, quality: 0.8 },
  { maxEdge: 128, quality: 0.8 },
  { maxEdge: 128, quality: 0.6 },
  { maxEdge: 96, quality: 0.8 },
  { maxEdge: 96, quality: 0.6 },
  { maxEdge: 64, quality: 0.7 },
];

/** The format every attempt asks the browser for. */
export const AVATAR_MIME = 'image/webp';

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
 * A rung that yields nothing OR throws is skipped (not a failure), so one bad
 * rung cannot abort the ladder.
 */
async function fitAvatarToBudget(
  encode: AvatarEncoder,
  maxBytes: number = PROFILE_AVATAR_MAX_BYTES,
  attempts: readonly AvatarAttempt[] = AVATAR_ATTEMPTS,
): Promise<FittedAvatar | null> {
  for (const attempt of attempts) {
    let bytes: Uint8Array | null;
    try {
      bytes = await encode(attempt);
    } catch {
      continue;
    }
    if (bytes === null || bytes.length === 0) continue;
    if (bytes.length <= maxBytes) {
      return { bytes, mime: AVATAR_MIME, edge: attempt.maxEdge };
    }
  }
  return null;
}

/* ------------------------------------------------------------------------ */
/* base64 (pure, no Buffer / no DOM)                                        */
/* ------------------------------------------------------------------------ */

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

/** Standard base64 of `bytes`. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Decode standard base64; `null` when the string is not base64 at all. */
function base64ToBytes(base64: string): Uint8Array | null {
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

/* ------------------------------------------------------------------------ */
/* Own avatar → encoded bytes (browser)                                     */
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
  return new Blob([new Uint8Array(bytes)], { type: mime });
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
 * square source) and never upscaled.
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
  const blob = await canvasToBlob(canvas, AVATAR_MIME, attempt.quality);
  if (blob === null) return null;
  // A browser that ignores the requested format silently produces PNG, which is
  // several times larger and would defeat the ladder.
  if (blob.type !== AVATAR_MIME) return null;
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * Fit the locally chosen avatar into the profile's byte budget.
 *
 * `bundled` means "no image bytes to process" (a bundled `/avatars/N.webp` path
 * is a local asset). `failed` is the case the editor reports to the user.
 */
export async function shareLocalAvatar(
  avatar: string,
  maxBytes: number = PROFILE_AVATAR_MAX_BYTES,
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
    // stored rotated 90°.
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
