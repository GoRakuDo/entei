/**
 * Local author display rules — the ONE place that decides what name and
 * `@handle` a profile, post or reply shows.
 * ---------------------------------------------------------------------------
 * Placeholder identities from older builds (`Kitsune-XXXX` / `@kitsune_xxxx`)
 * are never displayed: the empty name falls back to the handle, and a
 * placeholder handle is hidden. The same rules apply to the local feed rows,
 * the post detail thread and the profile dashboard.
 * ---------------------------------------------------------------------------
 */

import { isPlaceholderProfileName } from '@/features/player/profile/profile-store';

/** Legacy placeholder handles (`@kitsune_ljsv`, `kitsune-ljsv`). */
export const PLACEHOLDER_PROFILE_HANDLE_PATTERN = /^@?kitsune[-_][a-z0-9]{4,}$/i;

/** True when `handle` is empty or a legacy placeholder handle. */
export function isPlaceholderHandle(handle: string | null | undefined): boolean {
  const trimmed = (handle ?? '').trim();
  return trimmed.length === 0 || PLACEHOLDER_PROFILE_HANDLE_PATTERN.test(trimmed);
}

/** True when `name` is empty or a placeholder name/handle. */
export function isPlaceholderName(name: string | null | undefined): boolean {
  const trimmed = (name ?? '').trim();
  return isPlaceholderProfileName(trimmed) || isPlaceholderHandle(trimmed);
}

/** `@handle` → bare handle text (trimmed, leading `@` removed, case kept). */
function bareHandle(handle: string | null | undefined): string {
  return (handle ?? '').trim().replace(/^@+/, '');
}

/** The shape the feed and profile screens render: a display name and `@handle`. */
export interface ProfileDisplay {
  name: string;
  handle: string;
}

/**
 * The single display rule for an author's name + handle: a leading `@` never
 * lands in the display name, and a placeholder (`Kitsune-XXXX`) or empty name
 * falls back to the bare handle username.
 */
export function normalizeProfileDisplay(
  name: string | null | undefined,
  handle: string | null | undefined,
): ProfileDisplay {
  const bare = bareHandle(handle);
  const rawName = bareHandle(name);
  const placeholderHandle = isPlaceholderHandle(bare);
  const nameOut = !isPlaceholderName(rawName)
    ? rawName
    : placeholderHandle
      ? ''
      : bare;
  return { name: nameOut, handle: placeholderHandle ? '' : `@${bare}` };
}

/** What to show for one post: the post's own values normalized through the rule. */
export function postDisplay(
  post: { authorId?: string | null; authorName: string; authorHandle: string },
): ProfileDisplay {
  const handle =
    post.authorHandle.trim().length > 0 ? post.authorHandle : post.authorName;
  return normalizeProfileDisplay(post.authorName, handle);
}
