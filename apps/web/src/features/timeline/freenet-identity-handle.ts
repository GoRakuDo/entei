/**
 * The Freenet identity's signed display handle — device-local, keyed by identity.
 * ---------------------------------------------------------------------------
 * Docs: `docs/FREENET_SOCIAL_TIMELINE.md` §10.4.
 *
 * ## Why the handle is fixed instead of always derived from the profile
 *
 * The handle travels INSIDE the signed payload (§10.3), so it is part of what
 * the network attests. Two options existed:
 *
 *   (a) derive the handle from the current profile on every post, or
 *   (b) fix it once per identity and keep using it.
 *
 * (a) silently breaks identity continuity: renaming the profile would make the
 * same `author` (same key, same id) post under a new name, so a reader holding
 * an old signed post and a new one could not tell whether the rename was the
 * author's choice or someone else's key — the contract only guarantees the
 * handle belongs to that key, not that it is the only one. It also makes the
 * feed show two names for one person.
 *
 * (b) is what §10.5 relies on: the profile contract is a last-write-wins record
 * of `handle` + `display_name`, so a rename becomes a PROFILE UPDATE (which can
 * be verified against the identity id) instead of a new timeline name. Until ②
 * ships, the timeline handle is therefore pinned to the identity at first
 * publish and reused verbatim, keeping every post from one identity under one
 * name.
 *
 * Storage is localStorage, next to the other local-only preferences, and is
 * keyed by the identity id so a new identity (a restored or replaced file)
 * never inherits the previous handle. Nothing here is secret.
 * ---------------------------------------------------------------------------
 */

export const IDENTITY_HANDLE_STORAGE_KEY = 'entei.freenet.identity-handle.v1';

/** One stored handle, tagged with the identity it belongs to. */
interface StoredIdentityHandle {
  authorId: string;
  handle: string;
}

function readStoredHandle(): StoredIdentityHandle | null {
  try {
    const raw = localStorage.getItem(IDENTITY_HANDLE_STORAGE_KEY);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    const { authorId, handle } = record;
    if (typeof authorId !== 'string' || authorId.length === 0) return null;
    if (typeof handle !== 'string' || handle.trim().length === 0) return null;
    return { authorId, handle };
  } catch {
    return null;
  }
}

/**
 * The handle already pinned to `authorId`, or `null` when this identity has not
 * published yet (or the stored record belongs to another identity).
 */
export function readIdentityHandle(authorId: string | null): string | null {
  if (authorId === null || authorId.length === 0) return null;
  const stored = readStoredHandle();
  return stored !== null && stored.authorId === authorId ? stored.handle : null;
}

/**
 * Pin `handle` to `authorId` on first use; returns the handle to sign with.
 *
 * An existing pin WINS: the stored handle is returned and the incoming one is
 * ignored, so a profile rename never changes what a signed post claims. An
 * empty incoming handle is refused rather than stored (the contract rejects an
 * empty `handle`, and a blank pin would wedge this identity for good).
 */
export function pinIdentityHandle(authorId: string, handle: string): string {
  const trimmed = handle.trim();
  if (authorId.length === 0 || trimmed.length === 0) return trimmed;
  const stored = readStoredHandle();
  if (stored !== null && stored.authorId === authorId) return stored.handle;
  try {
    localStorage.setItem(
      IDENTITY_HANDLE_STORAGE_KEY,
      JSON.stringify({ authorId, handle: trimmed } satisfies StoredIdentityHandle),
    );
  } catch {
    // Storage unavailable: the handle still works for this publish; the next
    // one re-derives it from the profile.
  }
  return trimmed;
}

/**
 * Handle for a post about to be signed: the pinned one for this identity, else
 * the profile-derived candidate (which is then pinned).
 */
export function resolveIdentityHandle(
  authorId: string | null,
  profileHandle: string,
): string {
  if (authorId === null || authorId.length === 0) return profileHandle.trim();
  const pinned = readIdentityHandle(authorId);
  if (pinned !== null) return pinned;
  return pinIdentityHandle(authorId, profileHandle);
}
