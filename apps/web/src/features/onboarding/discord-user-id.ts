/**
 * The signed-in Discord user id — device-local memory of "this device is
 * linked to Discord account X".
 * ---------------------------------------------------------------------------
 * Used as the key for the Freenet identity backup (the encrypted identity file
 * stored under `parameters = Discord user id`). Onboarding saves it right after
 * `discord_oauth_start` succeeds, so a later identity create/unlock knows which
 * backup instance to publish to, and a fresh device after the same Discord
 * sign-in knows which backup to look up.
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

/** Save the signed-in Discord user id; returns the stored canonical id or `null`. */
export function saveDiscordUserId(value: string): string | null {
  const id = normalizeDiscordUserId(value);
  if (!discordIdIsCanonical(id)) return null;
  try {
    localStorage.setItem(DISCORD_USER_ID_STORAGE_KEY, id);
  } catch {
    // Storage unavailable: the backup simply will not run this session.
  }
  return id;
}

/** The stored Discord user id, or `null` when none is stored (or it is invalid). */
export function readDiscordUserId(): string | null {
  try {
    const raw = localStorage.getItem(DISCORD_USER_ID_STORAGE_KEY);
    if (raw === null) return null;
    const id = normalizeDiscordUserId(raw);
    return discordIdIsCanonical(id) ? id : null;
  } catch {
    return null;
  }
}

/** Forget the linked Discord account (not wired to UI yet). */
export function clearDiscordUserId(): void {
  try {
    localStorage.removeItem(DISCORD_USER_ID_STORAGE_KEY);
  } catch {
    // Storage unavailable; nothing to clear.
  }
}
