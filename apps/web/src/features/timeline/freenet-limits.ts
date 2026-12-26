/**
 * Freenet timeline byte caps — the ONE source of the post size budget.
 * ---------------------------------------------------------------------------
 * The contract (`crates/entei-freenet-contract/src/lib.rs`) rejects a delta
 * fail-closed when `message` exceeds `MAX_MESSAGE_BYTES` or `author` exceeds
 * `MAX_AUTHOR_BYTES` **UTF-8 bytes**, so the client has to measure in bytes too.
 *
 * Measuring in characters instead (the old UI rule) let a 360-character
 * Japanese post — 1,080 bytes — pass the composer, then arrive at every peer
 * cut down to 120 characters, while the local feed kept the full text: the
 * post silently lost two thirds of itself on the wire.
 *
 * This module lives below both the local store (`timeline-store.ts`, which owns
 * the composer budget) and the transport (`freenet-timeline.ts`, which writes
 * the deltas), so neither has to import the other. `tests/freenet-timeline.test.ts`
 * checks these numbers against the Rust source.
 * ---------------------------------------------------------------------------
 */

/** Contract cap for `message` (`MAX_MESSAGE_BYTES`). */
export const FREENET_MAX_MESSAGE_BYTES = 360;

/** Contract cap for `author` (`MAX_AUTHOR_BYTES`). */
export const FREENET_MAX_AUTHOR_BYTES = 64;

/** Contract cap for `handle` (`MAX_HANDLE_BYTES`) — the signed display name. */
export const FREENET_MAX_HANDLE_BYTES = 64;

/** Contract cap for the hex `pubkey` (`MAX_PUBKEY_HEX_BYTES`). */
export const FREENET_MAX_PUBKEY_HEX_BYTES = 128;

/** Contract cap for the hex `sig` (`MAX_SIG_HEX_BYTES`). */
export const FREENET_MAX_SIG_HEX_BYTES = 512;

/** Contract cap for a reply parent id (`MAX_PARENT_BYTES`) — 64 lowercase hex. */
export const FREENET_MAX_PARENT_BYTES = 64;

/** Contract cap for one LikeSet's `liked_post_ids` (`MAX_LIKES_PER_SET`). */
export const FREENET_MAX_LIKES_PER_SET = 200;

/** Contract cap for stored LikeSets (`MAX_LIKE_SETS`), one per identity. */
export const FREENET_MAX_LIKE_SETS = 200;

/** Length of one canonical post id (`MAX_LIKED_POST_ID_BYTES`) in bytes. */
export const FREENET_MAX_LIKED_POST_ID_BYTES = 64;

/**
 * Contract cap for the DECODED avatar (`MAX_AVATAR_BYTES`) of a profile state.
 *
 * Lives here rather than in `freenet-profile.ts` so the avatar encoder
 * (`freenet-avatar.ts`) can use it without importing the transport module.
 */
export const FREENET_MAX_AVATAR_BYTES = 64 * 1024;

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
