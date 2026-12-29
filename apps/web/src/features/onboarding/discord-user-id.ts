/**
 * The signed-in Discord user id — device-local 1:1 binding of
 * "this identity (`authorId`) is linked to Discord account X".
 * ---------------------------------------------------------------------------
 * Used as the key for the Freenet identity backup (the encrypted identity file
 * stored under `parameters = Discord user id`). Onboarding saves it when a
 * Discord sign-in succeeds so a later identity create/unlock knows which backup
 * instance to publish to, and a fresh device after the same Discord sign-in
 * knows which backup to look up.
 *
 * ## Storage formats
 *
 * - Bound/pending record (current): `{ "authorId": string|null, "discordId": string }`.
 *   `authorId: null` is a pending sign-in on a fresh device (identity not created
 *   yet); the binding is attached when the identity exists.
 * - Legacy raw string (`"8035…"`): written by older builds without an `authorId`.
 *   It is only trusted/migrated for an identity once the `authorId` is confirmed
 *   (existing identity status / successful unlock); no-arg reads remain for
 *   display-only owner checks.
 *
 * The id is public (it is the Discord snowflake from `/users/@me`), so
 * localStorage is fine — nothing secret is stored here.
 * ---------------------------------------------------------------------------
 */

export const DISCORD_USER_ID_STORAGE_KEY = 'entei.discord.user-id.v1';

/**
 * Discord user id of the Discord OAuth application owner (Yosia).
 *
 * The owner is the Discord account that owns the Entei Discord OAuth app. When
 * the OAuth sign-in user id matches this constant, the profile ID input stays
 * editable and the owner-only handle claim is allowed; every other user gets a
 * locked automatic profile ID.
 */
export const OWNER_DISCORD_USER_ID = '209310690643673088';

/**
 * Embedded app-owner identity id (the owner's local identity `authorId`).
 * Used to gate owner-only moderation (delete) in the local timeline.
 */
export const OWNER_AUTHOR_ID = 'BNwTnAmE32gsbvEDjS91te9C6PX3dWW6MNksPF2YKhdK';

/** True when `id` is the Discord OAuth application owner. */
export function isOwnerDiscordUserId(id: string | null | undefined): boolean {
  if (id === null || id === undefined) return false;
  return normalizeDiscordUserId(id) === OWNER_DISCORD_USER_ID;
}

/** Contract cap on a canonical Discord id (`MAX_DISCORD_ID_BYTES`). */
export const DISCORD_ID_MAX_BYTES = 32;

/**
 * Canonical Discord user id: 1..=32 ASCII digits with no leading zero — the
 * SAME rule as `discord_id_is_canonical` in the identity backup contract. A
 * value the contract would refuse has no instance at all, so it is never stored.
 */
export function discordIdIsCanonical(id: string): boolean {
  if (id.length === 0 || id.length > DISCORD_ID_MAX_BYTES) return false;
  if (!/^[0-9]+$/.test(id)) return false;
  return !id.startsWith('0');
}

/** Normalize a raw Discord id: trim, digits only, no leading zeros. */
export function normalizeDiscordUserId(value: string): string {
  return value
    .trim()
    .replace(/[^0-9]/g, '')
    .replace(/^0+/, '');
}

/** One stored 1:1 binding (or pending sign-in with `authorId: null`). */
export interface DiscordUserBinding {
  authorId: string | null;
  discordId: string;
}

type StoredDiscordState =
  | { kind: 'record'; record: DiscordUserBinding }
  | { kind: 'legacy'; discordId: string }
  | { kind: 'none' };

function readStoredDiscordState(): StoredDiscordState {
  try {
    const raw = localStorage.getItem(DISCORD_USER_ID_STORAGE_KEY);
    if (raw === null) return { kind: 'none' };
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (typeof parsed !== 'object' || parsed === null) return { kind: 'none' };
        const record = parsed as Record<string, unknown>;
        if (typeof record.discordId !== 'string') return { kind: 'none' };
        const discordId = normalizeDiscordUserId(record.discordId);
        if (!discordIdIsCanonical(discordId)) return { kind: 'none' };
        const authorId =
          typeof record.authorId === 'string' && record.authorId.trim().length > 0
            ? record.authorId.trim()
            : null;
        return { kind: 'record', record: { authorId, discordId } };
      } catch {
        return { kind: 'none' };
      }
    }
    const id = normalizeDiscordUserId(trimmed);
    return discordIdIsCanonical(id)
      ? { kind: 'legacy', discordId: id }
      : { kind: 'none' };
  } catch {
    return { kind: 'none' };
  }
}

function writeDiscordRecord(record: DiscordUserBinding): boolean {
  try {
    localStorage.setItem(DISCORD_USER_ID_STORAGE_KEY, JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

/** The bound/pending record (new format), or `null` for legacy raw/none. */
export function readDiscordUserBinding(): DiscordUserBinding | null {
  const state = readStoredDiscordState();
  return state.kind === 'record' ? state.record : null;
}

/**
 * Save the signed-in Discord user id.
 *
 * - With `authorId`: stores/keeps the bound record `{ authorId, discordId }`.
 *   Never overwrites a binding held by a DIFFERENT author.
 * - Without `authorId`: keeps a pending record (`authorId: null`) on a fresh
 *   device, but refuses to overwrite a bound record or migrate a legacy raw
 *   string without a confirmed authorId.
 */
export function saveDiscordUserId(
  value: string,
  authorId?: string | null,
): string | null {
  const id = normalizeDiscordUserId(value);
  if (!discordIdIsCanonical(id)) return null;
  const targetAuthor =
    typeof authorId === 'string' && authorId.trim().length > 0 ? authorId.trim() : null;
  const state = readStoredDiscordState();
  if (state.kind === 'record') {
    const existing = state.record;
    if (existing.authorId !== null) {
      // A binding owned by an identity can only be saved for that same identity.
      if (targetAuthor !== existing.authorId) return null;
    }
    const next: DiscordUserBinding = {
      authorId: targetAuthor ?? existing.authorId,
      discordId: id,
    };
    writeDiscordRecord(next);
    return id;
  }
  if (state.kind === 'legacy') {
    // Legacy raw only migrates when the authorId is confirmed AND matches.
    if (targetAuthor === null || state.discordId !== id) return null;
    writeDiscordRecord({ authorId: targetAuthor, discordId: id });
    return id;
  }
  writeDiscordRecord({ authorId: targetAuthor, discordId: id });
  return id;
}

/**
 * Attach the current pending / legacy Discord id to a confirmed `authorId`.
 * Returns the resulting binding, or `null` when the device is already bound to
 * a different identity (never silently re-target).
 */
export function bindDiscordUserIdToAuthor(
  authorId: string,
  fallbackDiscordId?: string | null,
): DiscordUserBinding | null {
  const author = authorId.trim();
  if (author.length === 0) return null;
  const state = readStoredDiscordState();
  if (state.kind === 'record') {
    const existing = state.record;
    if (existing.authorId !== null && existing.authorId !== author) return null;
    const next: DiscordUserBinding = { authorId: author, discordId: existing.discordId };
    if (existing.authorId !== author) writeDiscordRecord(next);
    return next;
  }
  if (state.kind === 'legacy') {
    const next: DiscordUserBinding = { authorId: author, discordId: state.discordId };
    writeDiscordRecord(next);
    return next;
  }
  if (typeof fallbackDiscordId === 'string') {
    const id = normalizeDiscordUserId(fallbackDiscordId);
    if (!discordIdIsCanonical(id)) return null;
    const next: DiscordUserBinding = { authorId: author, discordId: id };
    writeDiscordRecord(next);
    return next;
  }
  return null;
}

/**
 * The stored Discord user id.
 *
 * With `authorId`: a record bound to a DIFFERENT author returns `null`; legacy
 * raw is readable only because the `authorId` is confirmed.
 * Without `authorId`: returns the stored id for display-only owner checks
 * (record or legacy raw).
 */
export function readDiscordUserId(authorId?: string | null): string | null {
  const state = readStoredDiscordState();
  if (state.kind === 'record') {
    if (
      typeof authorId === 'string' &&
      authorId.length > 0 &&
      state.record.authorId !== null &&
      state.record.authorId !== authorId
    ) {
      return null;
    }
    return state.record.discordId;
  }
  if (state.kind === 'legacy') {
    return state.discordId;
  }
  return null;
}

/** True when a legacy raw (unbound) value is stored and not yet migrated. */
export function hasLegacyUnboundDiscordUserId(): boolean {
  return readStoredDiscordState().kind === 'legacy';
}

/** Result of resolving a Discord sign-in against the local identity state. */
export type DiscordSignInBindingResolution =
  | { status: 'ok'; discordId: string | null; authorId: string | null }
  | { status: 'mismatch'; boundDiscordId: string; authorId: string | null };

/**
 * Check a Discord sign-in against the device's existing 1:1 binding and write
 * the safe pending/attached record.
 *
 * Rules:
 * - An existing identity (`status.exists === true`) bound to another Discord
 *   id → `mismatch` (never overwrite the binding / occupy another slot).
 * - Existing identity with confirmed `authorId`: legacy raw migrates only now,
 *   and a pending record is attached to that `authorId`.
 * - Fresh device (no identity): store a pending record (`authorId: null`).
 * - Unknown identity status (`null`): fail-closed when a record bound to a
 *   different Discord id exists.
 */
export function resolveDiscordBindingForSignIn(
  signedInDiscordId: string,
  identityStatus: { exists: boolean; authorId: string | null } | null,
): DiscordSignInBindingResolution {
  const canonical = normalizeDiscordUserId(signedInDiscordId);
  if (!discordIdIsCanonical(canonical)) {
    return { status: 'ok', discordId: null, authorId: identityStatus?.authorId ?? null };
  }
  const state = readStoredDiscordState();
  const record = state.kind === 'record' ? state.record : null;
  const legacy = state.kind === 'legacy' ? state.discordId : null;
  const exists = identityStatus?.exists === true;
  const authorId = identityStatus?.authorId ?? null;

  // What Discord id does this device already bind? Legacy raw is only trusted
  // when an authorId is confirmed (existing identity) or when status is unknown
  // (fail-closed: still do not silently replace another Discord account).
  let boundDiscord: string | null = null;
  let boundAuthor: string | null = null;
  // A pending sign-in (authorId: null) on a device with NO existing identity
  // is free to be replaced by another Discord sign-in; only an existing
  // identity (or a bound record) locks a different Discord id out.
  const pendingFresh =
    record !== null &&
    record.authorId === null &&
    identityStatus !== null &&
    identityStatus.exists === false;
  if (record !== null && !pendingFresh) {
    boundDiscord = record.discordId;
    boundAuthor = record.authorId;
  } else if (legacy !== null && record === null) {
    if ((exists && authorId !== null) || identityStatus === null) {
      boundDiscord = legacy;
      boundAuthor = authorId;
    }
  }
  if (boundDiscord !== null && boundDiscord !== canonical) {
    return { status: 'mismatch', boundDiscordId: boundDiscord, authorId: boundAuthor };
  }

  if (exists && authorId !== null) {
    if (record !== null && record.authorId !== null && record.authorId !== authorId) {
      // Same Discord id, but the device binding belongs to another identity.
      return { status: 'mismatch', boundDiscordId: record.discordId, authorId: record.authorId };
    }
    writeDiscordRecord({ authorId, discordId: canonical });
    return { status: 'ok', discordId: canonical, authorId };
  }

  if (exists) {
    // Identity file exists but the author id is unreadable: keep the pending
    // record only when it cannot clobber another identity's binding.
    if (record === null && legacy === null) {
      writeDiscordRecord({ authorId: null, discordId: canonical });
    } else if (record !== null && record.authorId === null) {
      writeDiscordRecord({ authorId: null, discordId: canonical });
    }
    return { status: 'ok', discordId: canonical, authorId: null };
  }

  if (identityStatus === null && legacy !== null) {
    // Probe failed and a legacy raw exists with the same id: leave it unmigrated
    // (the authorId is not confirmed yet).
    return { status: 'ok', discordId: canonical, authorId: null };
  }

  if (record !== null && record.authorId !== null) {
    // Status is confirmed "no identity": reset a stale bound record to pending.
    if (identityStatus !== null) {
      writeDiscordRecord({ authorId: null, discordId: canonical });
    }
    return { status: 'ok', discordId: canonical, authorId: null };
  }

  if (legacy !== null && identityStatus === null) {
    return { status: 'ok', discordId: canonical, authorId: null };
  }

  writeDiscordRecord({ authorId: null, discordId: canonical });
  return { status: 'ok', discordId: canonical, authorId: null };
}

/** Forget the linked Discord account. */
export function clearDiscordUserId(): void {
  try {
    localStorage.removeItem(DISCORD_USER_ID_STORAGE_KEY);
  } catch {
    // Storage unavailable; nothing to clear.
  }
}
