/**
 * Local device profile store.
 *
 * The profile is a local CACHE/MIRROR of the account (Freenet identity)
 * profile: the account is the source of truth and other devices hydrate this
 * store from it (`freenet-profile-runtime.ts` → `hydrateLocalProfileFromFreenet`).
 * The store itself never sends profile data anywhere; it follows the defensive
 * localStorage pattern used by the other Entei preference stores.
 */

import {
  isTauri,
  dbGetProfile,
  dbUpsertProfile,
  type DbUserProfile,
  type DbUserProfileInput,
} from '@/features/player/tauri-bridge';
import { ensureDatabaseMigrated } from '@/features/database/migration';

export const PROFILE_STORAGE_KEY = 'entei.profile.v1';
/**
 * Whether the local profile holds edits that have not reached the account yet.
 *
 * Persisted separately so an offline edit survives an app restart: hydration
 * must not roll a local change back to an older cache-first account value
 * before it was published.
 */
export const PROFILE_SYNC_STORAGE_KEY = 'entei.profile.sync.v1';
/** Epoch ms of the last local avatar edit/publish, persisted across launches. */
export const PROFILE_AVATAR_EDIT_STORAGE_KEY = 'entei.profile.avatar-edit.v1';
/**
 * Device-local automatic profile ID and the daily sequence it came from.
 *
 * Automatic IDs are `YYYYMMDD.<6-digit daily sequence>` (e.g. `20261226.000123`).
 * The date is the device-side registration date (onboarding reserves the ID
 * before the Freenet identity exists; Rust exposes no `created_at`). The
 * reserved ID is persisted so the onboarding prefill, the saved profile and a
 * later launch all read the same value.
 */
export const PROFILE_AUTO_ID_STORAGE_KEY = 'entei.profile.auto-id.v1';
/**
 * Announced after every local profile save (name / `@username` / avatar).
 *
 * Signed posts carry an immutable handle, so a rename can only reach the screen
 * through a DISPLAY re-resolution: the Home timeline listens for this event and
 * re-reads the profile instead of waiting for a remount (or for a navigation
 * back to Home from `/profile/`).
 */
export const PROFILE_CHANGED_EVENT = 'entei:profile-changed';
export const PROFILE_SCHEMA_VERSION = 1 as const;
export const PROFILE_BIO_MAX_LENGTH = 360;
export const PROFILE_AVATAR_COUNT = 15;
export const PROFILE_AVATAR_MAX_BYTES = 200 * 1024;

export type LocalProfileAvatar = string;

export interface LocalProfile {
  schemaVersion: typeof PROFILE_SCHEMA_VERSION;
  name: string;
  /**
   * Handle slug WITHOUT the leading `@`. New accounts get the automatic
   * profile ID (`YYYYMMDD.<6-digit daily sequence>`); existing profiles keep
   * the username they already had. Persisted as `@username` in SQLite
   * `user_profile.handle`.
   */
  username: string;
  bio: string;
  /** A bundled `/avatars/N.webp` path or a processed image data URL. */
  avatar: LocalProfileAvatar;
}

/**
 * Normalize a reader-typed username into the stored slug (`@` removed):
 * lowercase, whitespace → `_`, anything outside `[a-z0-9_.]` dropped, leading
 * and trailing `_`/`.` trimmed. Returns `''` when nothing survives — callers
 * fall back to the automatic profile ID (`deriveAutoProfileUsername`).
 */
export function normalizeProfileUsername(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_.]/g, '')
    .replace(/^[_.]+|[_.]+$/g, '');
}

/** Persisted automatic profile ID state (daily sequence + last reserved ID). */
interface AutoProfileIdStore {
  /** UTC date key `YYYYMMDD`. */
  date: string;
  /** Last sequence number issued on that date. */
  next: number;
  /** Last reserved automatic profile ID. */
  id: string;
}

function utcDateKey(ms: number): string {
  const date = new Date(Number.isFinite(ms) && ms > 0 ? ms : Date.now());
  const yyyy = String(date.getUTCFullYear()).padStart(4, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  return `${yyyy}${mm}${dd}`;
}

function readAutoIdStore(): AutoProfileIdStore | null {
  try {
    const raw = localStorage.getItem(PROFILE_AUTO_ID_STORAGE_KEY);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.date !== 'string' || typeof record.id !== 'string') return null;
    if (typeof record.next !== 'number' || !Number.isInteger(record.next) || record.next < 0) {
      return null;
    }
    if (!isAutoProfileId(record.id)) return null;
    return { date: record.date, next: record.next, id: record.id };
  } catch {
    return null;
  }
}

/**
 * Format the automatic profile ID: `YYYYMMDD.<6-digit daily sequence>` (UTC
 * date so the value does not depend on the device timezone).
 */
export function formatAutoProfileId(createdAtMs: number, sequence: number): string {
  const seq = Number.isInteger(sequence) && sequence > 0 ? sequence : 1;
  return `${utcDateKey(createdAtMs)}.${String(seq).padStart(6, '0').slice(-6)}`;
}

/** True when `value` has the automatic profile ID shape (not a claimed handle). */
export function isAutoProfileId(value: string): boolean {
  return /^\d{8}\.[a-z0-9]{6}$/.test(value.trim().toLowerCase());
}

/** The auto ID most recently reserved on this device, or `null` when none. */
export function readActiveAutoProfileUsername(): string | null {
  return readAutoIdStore()?.id ?? null;
}

/**
 * Reserve the next automatic profile ID for today: `YYYYMMDD.000001`,
 * `YYYYMMDD.000002`, ... (UTC day). The counter is device-local and persisted,
 * so the onboarding prefill and the saved profile share the same value and the
 * next registration on this device gets the next number.
 *
 * Note: the counter is per-device, not global; automatic IDs are not claimed in
 * the handle contract, so a cross-device duplicate is possible but harmless
 * (handles are display names; identity is the authorId).
 */
export function reserveAutoProfileUsername(now: number = Date.now()): string {
  const date = utcDateKey(now);
  const store = readAutoIdStore();
  const next = store !== null && store.date === date ? store.next + 1 : 1;
  const id = formatAutoProfileId(now, next);
  const record: AutoProfileIdStore = { date, next, id };
  try {
    localStorage.setItem(PROFILE_AUTO_ID_STORAGE_KEY, JSON.stringify(record));
  } catch {
    // Storage unavailable: the returned ID still works for this session.
  }
  return id;
}

/**
 * The automatic profile ID for the active profile: reuse the reserved ID when
 * one exists, otherwise reserve (and persist) a new one so the fallback is
 * stable across reads.
 */
export function deriveAutoProfileUsername(): string {
  return readActiveAutoProfileUsername() ?? reserveAutoProfileUsername();
}

function randomInt(maxExclusive: number): number {
  return Math.min(maxExclusive - 1, Math.floor(Math.random() * maxExclusive));
}

/**
 * Legacy placeholder names (`Kitsune-XXXX`) generated by older builds.
 *
 * They are NOT a profile: the name is empty until the account provides one,
 * and author displays never render this placeholder. Kept only so an existing
 * stored placeholder is recognised (and ignored/overwritten) rather than shown.
 */
export const PLACEHOLDER_PROFILE_NAME_PATTERN = /^Kitsune-[A-Z0-9]{4}$/;

/** True when `name` is empty or a legacy random placeholder (`Kitsune-XXXX`). */
export function isPlaceholderProfileName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length === 0 || PLACEHOLDER_PROFILE_NAME_PATTERN.test(trimmed);
}

function bundledAvatarPath(avatar: number): string {
  return `/avatars/${avatar}.webp`;
}

/**
 * A fresh local profile with NO name/username yet: the account profile fills
 * them in (onboarding for a new account, hydration for an existing one).
 * Never invent a random display name — it would leak as an author name.
 */
export function createInitialProfile(): LocalProfile {
  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    name: '',
    username: '',
    bio: '',
    avatar: bundledAvatarPath(randomInt(PROFILE_AVATAR_COUNT) + 1),
  };
}

export function truncateProfileBio(value: string): string {
  return value.slice(0, PROFILE_BIO_MAX_LENGTH);
}

/** Return the decoded payload size of an image data URL in bytes. */
export function getProfileAvatarDataUrlBytes(value: string): number {
  if (!value.startsWith('data:image/')) return Number.POSITIVE_INFINITY;
  const commaIndex = value.indexOf(',');
  if (commaIndex < 0) return Number.POSITIVE_INFINITY;

  const metadata = value.slice(0, commaIndex);
  const payload = value.slice(commaIndex + 1);
  if (/;base64/i.test(metadata)) {
    const normalized = payload.replace(/\s/g, '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
      return Number.POSITIVE_INFINITY;
    }
    const padding = normalized.endsWith('==')
      ? 2
      : normalized.endsWith('=')
        ? 1
        : 0;
    return Math.max(0, Math.floor((normalized.length * 3) / 4) - padding);
  }

  try {
    return new TextEncoder().encode(decodeURIComponent(payload)).byteLength;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** True for a bundled `/avatars/N.webp` default avatar (not a data URL). */
export function isBundledProfileAvatar(value: string): boolean {
  const match = /^\/avatars\/(\d+)\.webp$/.exec(value);
  if (!match) return false;
  const number = Number(match[1]);
  return Number.isInteger(number) && number >= 1 && number <= PROFILE_AVATAR_COUNT;
}

/** Validate the current avatar representation, including the upload cap. */
export function isProfileAvatar(value: unknown): value is LocalProfileAvatar {
  if (typeof value !== 'string') return false;
  if (isBundledProfileAvatar(value)) return true;
  return (
    value.startsWith('data:image/') &&
    getProfileAvatarDataUrlBytes(value) <= PROFILE_AVATAR_MAX_BYTES
  );
}

/** Convert the v1 numeric avatar representation to its bundled path. */
function migrateProfileAvatar(value: unknown): LocalProfileAvatar | null {
  if (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= PROFILE_AVATAR_COUNT
  ) {
    return bundledAvatarPath(value);
  }
  return isProfileAvatar(value) ? value : null;
}

function parseLocalProfile(value: unknown): LocalProfile | null {
  if (typeof value !== 'object' || value === null) return null;
  const profile = value as Record<string, unknown>;
  const avatar = migrateProfileAvatar(profile.avatar);
  if (
    profile.schemaVersion !== PROFILE_SCHEMA_VERSION ||
    typeof profile.name !== 'string' ||
    (profile.username !== undefined && typeof profile.username !== 'string') ||
    typeof profile.bio !== 'string' ||
    profile.bio.length > PROFILE_BIO_MAX_LENGTH ||
    avatar === null
  ) {
    return null;
  }
  // A profile with no stored username (legacy cache) gets the automatic ID
  // instead of the old display-name-derived slug.
  const storedUsername = typeof profile.username === 'string' ? profile.username : '';
  const derived = profile.name.trim().length > 0 ? deriveAutoProfileUsername() : '';
  const username = normalizeProfileUsername(storedUsername) || derived;
  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    name: profile.name,
    username,
    bio: profile.bio,
    avatar,
  };
}

/** Persist a profile; storage failures are safe for this local-only preference. */
export function writeLocalProfile(profile: LocalProfile): void {
  const parsed = parseLocalProfile(profile);
  if (parsed === null) return;
  try {
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(parsed));
  } catch {
    // Storage may be unavailable or full; keep the in-memory profile usable.
  }
  // Desktop: the embedded SQLite `user_profile` row is the durable store, and
  // the localStorage copy above is the synchronous cache the UI reads directly.
  // Both are written together so they never diverge on desktop. Profile data is
  // non-secret and non-blocking, so the DB write is fire-and-forget.
  if (isTauri()) {
    void dbUpsertProfile(profileToDb(parsed)).catch(() => {});
  }
  // Tell every mounted reader (the Home feed) to re-read the profile, so a
  // rename or a new picture reaches already-rendered rows immediately.
  notifyProfileChanged();
}

/** Announce a profile change to mounted readers (the Home feed). */
export function notifyProfileChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(PROFILE_CHANGED_EVENT));
  }
}

/** Whether this device has local profile edits that are not published yet. */
export function hasUnpublishedLocalProfileChanges(): boolean {
  try {
    const raw = localStorage.getItem(PROFILE_SYNC_STORAGE_KEY);
    if (raw === null) return false;
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return false;
    return (parsed as Record<string, unknown>).dirty === true;
  } catch {
    return false;
  }
}

function setProfileDirty(dirty: boolean): void {
  try {
    localStorage.setItem(
      PROFILE_SYNC_STORAGE_KEY,
      JSON.stringify({ dirty }),
    );
  } catch {
    // Storage unavailable: the in-memory flow still works; only the cross-restart
    // protection is lost.
  }
}

/** Mark local profile edits as unpublished (protects them from hydration). */
export function markLocalProfileDirty(): void {
  setProfileDirty(true);
}

/**
 * Clear the unpublished marker after a successful publish, but only if the
 * local profile still matches what was published (an edit made while the
 * publish was in flight must stay protected).
 */
export function markLocalProfileSynced(profile: {
  name: string;
  username?: string;
  bio: string;
  avatar: string;
}): void {
  const current = readCachedProfile();
  if (current === null) return;
  const username =
    normalizeProfileUsername(profile.username ?? '') || deriveAutoProfileUsername();
  if (
    current.name === profile.name &&
    current.username === username &&
    current.bio === truncateProfileBio(profile.bio) &&
    current.avatar === profile.avatar
  ) {
    setProfileDirty(false);
  }
}

/**
 * Restore a pre-edit snapshot (the profile editor's cancel path).
 *
 * Restoring is not a new user edit: the dirty marker and avatar-edit timestamp
 * return to whatever they were when editing started, so cancelling an edit
 * leaves no stray state that would block hydration or keep an old avatar
 * protected. An identical snapshot is a no-op (no SQLite upsert, no notify).
 */
export function restoreLocalProfile(
  snapshot: LocalProfile,
  options: { dirty: boolean; avatarEditedAt?: number },
): LocalProfile | null {
  const parsed = parseLocalProfile(snapshot);
  if (parsed === null) return null;
  const current = readCachedProfile();
  const sameProfile = current !== null && JSON.stringify(current) === JSON.stringify(parsed);
  const sameDirty = hasUnpublishedLocalProfileChanges() === options.dirty;
  const sameAvatarTime =
    options.avatarEditedAt === undefined || localAvatarEditedAt() === options.avatarEditedAt;
  if (sameProfile && sameDirty && sameAvatarTime && current !== null) return current;
  setProfileDirty(options.dirty);
  if (options.avatarEditedAt !== undefined) writeAvatarEditedAt(options.avatarEditedAt);
  writeLocalProfile(parsed);
  return parsed;
}

/* ------------------------------------------------------------------------ */
/* SQLite mapping (desktop Tauri)                                           */
/* ------------------------------------------------------------------------ */

/** Local profile → SQLite `user_profile` row (`@username` handle). */
export function profileToDb(profile: LocalProfile): DbUserProfileInput {
  return {
    handle: `@${profile.username}`,
    displayName: profile.name,
    bio: profile.bio.length > 0 ? profile.bio : null,
    avatarUrl: profile.avatar,
    updatedAt: Date.now(),
  };
}

/**
 * SQLite `user_profile` row → local profile (falls back to a bundled avatar).
 *
 * The stored `@handle` is the account username (existing users keep theirs; new
 * accounts hold the automatic profile ID). A missing/blank handle falls back to
 * the automatic profile ID so legacy data can never produce an empty slug.
 */
export function dbToProfile(row: DbUserProfile): LocalProfile {
  const avatar = row.avatarUrl !== null && isProfileAvatar(row.avatarUrl)
    ? row.avatarUrl
    : createInitialProfile().avatar;
  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    name: row.displayName,
    username:
      normalizeProfileUsername(row.handle) ||
      (row.displayName.trim().length > 0 ? deriveAutoProfileUsername() : ''),
    bio: row.bio ?? '',
    avatar,
  };
}

/**
 * Read the profile with SQLite preferred on desktop.
 *
 * On desktop the DB row wins (it is the durable store); it is mirrored into the
 * synchronous localStorage cache so the rest of the UI — which reads the cache
 * directly — stays consistent. Outside Tauri (or on any DB error) this is the
 * plain localStorage read.
 */
export async function loadLocalProfile(): Promise<LocalProfile> {
  if (!isTauri()) return readLocalProfile();
  try {
    await ensureDatabaseMigrated();
    const row = await dbGetProfile();
    if (row) {
      const profile = dbToProfile(row);
      try {
        localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profile));
      } catch {
        // Cache refresh is best-effort; the DB value is still authoritative.
      }
      return profile;
    }
  } catch {
    // DB unavailable — fall back to the synchronous cache below.
  }
  return readLocalProfile();
}

/**
 * Read the profile, creating and persisting a fresh one on first use or after
 * any malformed value. Numeric v1 avatars are migrated to their bundled path
 * while retaining schemaVersion 1 and the existing storage key.
 */
export function readLocalProfile(): LocalProfile {
  try {
    const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
    if (raw !== null) {
      const parsed = JSON.parse(raw) as unknown;
      const profile = parseLocalProfile(parsed);
      if (profile !== null) {
        if (JSON.stringify(parsed) !== JSON.stringify(profile)) {
          writeLocalProfile(profile);
        }
        return profile;
      }
    }
  } catch {
    // Parse errors and unavailable storage both use the safe initialization path.
  }

  const initial = createInitialProfile();
  writeLocalProfile(initial);
  return initial;
}

/** The cached profile if one exists and is valid, without creating/writing one. */
function readCachedProfile(): LocalProfile | null {
  try {
    const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
    return raw === null ? null : parseLocalProfile(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

export function setLocalProfileName(name: string): LocalProfile {
  const next = { ...readLocalProfile(), name };
  markLocalProfileDirty();
  writeLocalProfile(next);
  return next;
}

/**
 * Save the display name AND username together (onboarding / profile save). The
 * username is normalized to the stored slug; an empty one falls back to the
 * automatic profile ID.
 */
export function setLocalProfileNameAndUsername(
  name: string,
  username: string,
): LocalProfile {
  // Start from the cached profile when there is one, but never persist a
  // throwaway placeholder row first: onboarding writes the chosen name and
  // username in a single store (and single SQLite) write.
  const current = readCachedProfile() ?? createInitialProfile();
  const next: LocalProfile = {
    ...current,
    name,
    username: normalizeProfileUsername(username) || deriveAutoProfileUsername(),
  };
  markLocalProfileDirty();
  writeLocalProfile(next);
  return next;
}

export function setLocalProfileBio(bio: string): LocalProfile {
  const next = { ...readLocalProfile(), bio: truncateProfileBio(bio) };
  markLocalProfileDirty();
  writeLocalProfile(next);
  return next;
}

/**
 * Apply a hydrated account profile in ONE local/SQLite write.
 *
 * Separate name/bio/avatar setters meant three `writeLocalProfile` calls (and
 * three fire-and-forget SQLite upserts) whose completion order was not
 * guaranteed: a slow earlier upsert could overwrite a later one, leaving
 * SQLite and localStorage disagreeing. Hydration also is NOT a local edit, so
 * it clears the unpublished marker instead of setting it.
 */
export function applyHydratedLocalProfile(update: {
  name: string;
  username: string;
  bio?: string;
  avatar?: LocalProfileAvatar;
}): LocalProfile {
  const current = readCachedProfile() ?? createInitialProfile();
  // SSOT guard (dirty only): a local user edit that landed while hydration
  // was awaiting the network (or avatar decode) wins. Avatar freshness is a
  // separate rule enforced by `hydrateOwnLocalProfile` via
  // `accountAvatarSupersedesLocal` (which omits the avatar from the update).
  if (hasUnpublishedLocalProfileChanges()) return current;
  const avatar =
    update.avatar !== undefined && isProfileAvatar(update.avatar)
      ? update.avatar
      : current.avatar;
  const next: LocalProfile = {
    ...current,
    name: update.name,
    username: normalizeProfileUsername(update.username) || deriveAutoProfileUsername(),
    bio: update.bio === undefined ? current.bio : truncateProfileBio(update.bio),
    avatar,
  };
  setProfileDirty(false);
  writeLocalProfile(next);
  return next;
}

/**
 * Retired device-local handle pin key (pre profile-contract-as-source builds).
 * Read ONCE by `migrateLegacyIdentityHandlePin`; never written again.
 */
export const LEGACY_IDENTITY_HANDLE_STORAGE_KEY = 'entei.freenet.identity-handle.v1';

/**
 * Whether `username` is the slug an older build DERIVED from the display name
 * (`Yoshia Kefasu` → `yoshia_kefasu`). Such a value is not a handle the reader
 * ever claimed — it must never be published or claimed as one.
 */
export function isLegacyDerivedUsername(name: string, username: string): boolean {
  const slug = normalizeProfileUsername(username);
  if (slug.length === 0 || isAutoProfileId(slug)) return false;
  const derived = normalizeProfileUsername(name);
  return derived.length > 0 && slug === derived;
}

/**
 * Mirror an authoritative `@username` (the profile contract's handle) into the
 * local profile cache. Only the username changes; the unpublished-edits marker
 * is NOT set (this is not a local edit). Returns the updated profile, or `null`
 * when there was nothing to sync.
 */
export function syncLocalProfileUsername(username: string): LocalProfile | null {
  const slug = normalizeProfileUsername(username);
  if (slug.length === 0) return null;
  const current = readCachedProfile();
  if (current === null || current.username === slug) return null;
  const next: LocalProfile = { ...current, username: slug };
  writeLocalProfile(next);
  return next;
}

/**
 * One-time migration of the retired handle pin into the local profile cache.
 *
 * The old build kept `{ authorId, handle }` under
 * `entei.freenet.identity-handle.v1`. The profile contract is the only handle
 * source now, so when the pin belongs to THIS identity and names a different
 * handle than the local profile cache, the cache adopts it (the next profile
 * contract publish carries it) and the legacy key is deleted. A pin belonging
 * to another identity — or a device with no local profile cache yet — leaves
 * the key untouched so the migration can still land later.
 *
 * Returns the adopted username slug, or `null` when nothing changed.
 */
export function migrateLegacyIdentityHandlePin(
  authorId: string | null,
): string | null {
  if (authorId === null || authorId.length === 0) return null;
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(LEGACY_IDENTITY_HANDLE_STORAGE_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;
  let stored: { authorId?: unknown; handle?: unknown };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return null;
    stored = parsed as { authorId?: unknown; handle?: unknown };
  } catch {
    return null;
  }
  if (typeof stored.authorId !== 'string' || stored.authorId !== authorId) {
    return null;
  }
  // Without a local profile cache there is nowhere to adopt the value yet:
  // keep the legacy key so a later hydration (after the profile exists) can
  // still migrate it.
  if (readCachedProfile() === null) return null;
  const handle = typeof stored.handle === 'string' ? stored.handle : '';
  // The pin belongs to this identity: retire the key once it was adopted.
  const synced = syncLocalProfileUsername(handle);
  try {
    localStorage.removeItem(LEGACY_IDENTITY_HANDLE_STORAGE_KEY);
  } catch {
    // Storage unavailable: the migrated cache value still stands.
  }
  return synced?.username ?? null;
}

/**
 * Replace a legacy display-name-derived local username with the automatic
 * profile ID. Used when the profile contract holds no handle: the derived slug
 * is not a handle, so it must not remain the published/displayed one.
 */
export function replaceLegacyDerivedUsername(): LocalProfile | null {
  if (hasUnpublishedLocalProfileChanges()) return null;
  const current = readCachedProfile();
  if (current === null) return null;
  if (!isLegacyDerivedUsername(current.name, current.username)) return null;
  const next: LocalProfile = {
    ...current,
    username: deriveAutoProfileUsername(),
  };
  writeLocalProfile(next);
  return next;
}

function writeAvatarEditedAt(now: number): void {
  try {
    if (now > 0) {
      localStorage.setItem(PROFILE_AVATAR_EDIT_STORAGE_KEY, String(now));
    } else {
      localStorage.removeItem(PROFILE_AVATAR_EDIT_STORAGE_KEY);
    }
  } catch {
    // Storage unavailable: the grace cannot persist across launches.
  }
}

export function markLocalAvatarEdited(now: number = Date.now()): void {
  writeAvatarEditedAt(now);
}

/** Epoch ms of the last local avatar edit/publish (`0` when none). */
export function localAvatarEditedAt(): number {
  try {
    const raw = localStorage.getItem(PROFILE_AVATAR_EDIT_STORAGE_KEY);
    if (raw === null) return 0;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

/**
 * Adopt a local avatar that is NOT a user edit (e.g. the saved Discord avatar
 * migration or onboarding's Discord read-back). Adoption never sets the dirty
 * marker — a dirty profile blocks hydration until a publish succeeds — but it
 * does stamp the local avatar edit time so an older account row cannot reset it.
 */
export function adoptLocalProfileAvatar(avatar: LocalProfileAvatar): LocalProfile {
  return setLocalProfileAvatar(avatar);
}

export function setLocalProfileAvatar(
  avatar: LocalProfileAvatar,
  options: { hydrated?: boolean } = {},
): LocalProfile {
  const current = readLocalProfile();
  if (!isProfileAvatar(avatar)) return current;
  const next = { ...current, avatar };
  // Default callers are user edits; hydration is not. Callers that write a
  // user-chosen avatar through this setter explicitly mark dirty (the profile
  // editor does), so the adoption path stays clean without needing to change
  // onboarding.
  if (options.hydrated !== true) markLocalAvatarEdited();
  writeLocalProfile(next);
  return next;
}
