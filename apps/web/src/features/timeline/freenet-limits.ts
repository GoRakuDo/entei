/**
 * Timeline byte caps — the ONE source of the post size budget.
 * ---------------------------------------------------------------------------
 * The composer measures a post in **UTF-8 bytes**, not characters: a
 * 360-character Japanese post is 1,080 bytes, so a character-based rule would
 * let the counter say OK while the stored text is cut down to 120 characters.
 *
 * This module lives below the local store (`timeline-store.ts`, which owns
 * the composer budget) and the feed island (`TimelineFeed.tsx`, which shows
 * the byte counter), so neither has to duplicate the byte math.
 * ---------------------------------------------------------------------------
 */

/** Post message cap, in UTF-8 bytes. */
export const FREENET_MAX_MESSAGE_BYTES = 360;

const textEncoder = new TextEncoder();

/** UTF-8 byte length of `value`. */
export function utf8Length(value: string): number {
  return textEncoder.encode(value).length;
}

/**
 * Cut `value` to at most `maxBytes` UTF-8 bytes without splitting a code point
 * (a broken surrogate would be re-encoded as U+FFFD and change the post).
 */
export function truncateUtf8(value: string, maxBytes: number): string {
  if (utf8Length(value) <= maxBytes) return value;
  let out = '';
  let bytes = 0;
  // `for...of` walks code points, so an astral character (surrogate pair in
  // UTF-16, 4 bytes in UTF-8) is kept or dropped whole.
  for (const char of value) {
    const size = utf8Length(char);
    if (bytes + size > maxBytes) break;
    out += char;
    bytes += size;
  }
  return out;
}
