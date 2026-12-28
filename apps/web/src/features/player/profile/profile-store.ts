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
  dbKvGet,
  dbKvSet,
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
 * The identity (`authorId`) that owns the device-local profile cache.
 *
 * Every local profile key (profile cache, unpublished-dirty marker, avatar
 * edit timestamp) carries or is checked against this binding: switching to a
 * different identity must never adopt the previous account's name, avatar or
 * dirty state as its own. Unbound legacy records (written before this key
 * existed) are adopted by the first identity bound on the device.
 */
export const PROFILE_AUTHOR_STORAGE_KEY = 'entei.profile.author.v1';
/** SQLite KV key recording which authorId owns the `user_profile` row. */
const DB_PROFILE_AUTHOR_KEY = 'profile.author.v1';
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
  /** Identity that reserved the ID when it was derived from the authorId. */
  authorId?: string;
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
    return {
      date: record.date,
      next: record.next,
      id: record.id,
      ...(typeof record.authorId === 'string' && record.authorId.length > 0
        ? { authorId: record.authorId }
        : {}),
    };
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
  const store = readAutoIdStore();
  if (store === null) return null;
  // An author-derived reservation belongs to that identity only; a different
  // bound identity must not adopt it as its fallback.
  const author = currentProfileAuthorId();
  if (author !== null && store.authorId !== undefined && store.authorId !== author) {
    return null;
  }
  return store.id;
}

/**
 * Automatic profile ID derived from the identity: `YYYYMMDD.<6-char hash>`.
 *
 * Two devices that register on the same day must not collide on
 * `YYYYMMDD.000001`: the suffix is a deterministic hash of the `authorId`, so
 * the same identity keeps the same automatic ID on every device while two
 * different identities get different suffixes.
 */
export function formatAutoProfileIdForAuthor(
  createdAtMs: number,
  authorId: string,
): string {
  const seed = authorId.trim();
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  hash = (hash ^ seed.length) >>> 0;
  hash = Math.imul(hash ^ (hash >>> 16), 0x45d9f3b) >>> 0;
  hash = Math.imul(hash ^ (hash >>> 16), 0x45d9f3b) >>> 0;
  hash = (hash ^ (hash >>> 16)) >>> 0;
  const suffix = hash.toString(36).padStart(6, '0').slice(-6);
  return `${utcDateKey(createdAtMs)}.${suffix}`;
}

/**
 * Preview the next automatic profile ID WITHOUT consuming the counter.
 *
 * Onboarding shows the ID in a read-only field; merely visiting and leaving
 * the account step must not burn a sequence number. The counter is only
 * advanced by an explicit reservation at submit time.
 */
export function peekAutoProfileUsername(now: number = Date.now()): string {
  const date = utcDateKey(now);
  const store = readAutoIdStore();
  const next = store !== null && store.date === date ? store.next + 1 : 1;
  return formatAutoProfileId(now, next);
}

/**
 * Reserve an automatic profile ID.
 *
 * With a known `authorId`, the ID is derived from it (`YYYYMMDD.<hash>`), so
 * two devices creating accounts on the same day never collide on
 * `YYYYMMDD.000001`. Without an `authorId` (legacy callers / browser mock) it
 * falls back to the device-local daily sequence.
 */
export function reserveAutoProfileUsername(
  now: number = Date.now(),
  authorId?: string | null,
): string {
  const date = utcDateKey(now);
  if (typeof authorId === 'string' && authorId.trim().length > 0) {
    const normalizedAuthor = authorId.trim();
    const id = formatAutoProfileIdForAuthor(now, normalizedAuthor);
    const record: AutoProfileIdStore = { date, next: 1, id, authorId: normalizedAuthor };
    try {
      localStorage.setItem(PROFILE_AUTO_ID_STORAGE_KEY, JSON.stringify(record));
    } catch {
      // Storage unavailable: the returned ID still works for this session.
    }
    return id;
  }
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

/** Current identity that owns the device-local profile cache (`null` = unbound legacy). */
function currentProfileAuthorId(): string | null {
  try {
    const raw = localStorage.getItem(PROFILE_AUTHOR_STORAGE_KEY);
    const id = typeof raw === 'string' ? raw.trim() : '';
    return id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

/**
 * Claim unbound legacy records for the first identity bound on this device.
 *
 * Older builds stored the profile cache / dirty marker / avatar edit timestamp
 * without an `authorId`. Claiming them ONCE at the first bind prevents a second
 * identity from later reading the first account's leftovers.
 */
function claimLegacyProfileRecords(author: string): void {
  try {
    const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
    if (raw !== null) {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if (profileOwnerId(record) === null && parseLocalProfile(parsed) !== null) {
          localStorage.setItem(
            PROFILE_STORAGE_KEY,
            JSON.stringify({ ...record, authorId: author }),
          );
        }
      }
    }
  } catch {
    // Malformed / unavailable record: leave it untouched.
  }
  try {
    const raw = localStorage.getItem(PROFILE_SYNC_STORAGE_KEY);
    if (raw !== null) {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if (profileOwnerId(record) === null && typeof record.dirty === 'boolean') {
          localStorage.setItem(
            PROFILE_SYNC_STORAGE_KEY,
            JSON.stringify({ ...record, authorId: author }),
          );
        }
      }
    }
  } catch {
    // Malformed / unavailable record: leave it untouched.
  }
  try {
    const raw = localStorage.getItem(PROFILE_AVATAR_EDIT_STORAGE_KEY);
    if (raw !== null) {
      const legacy = Number(raw);
      if (Number.isFinite(legacy) && legacy > 0) {
        localStorage.setItem(
          PROFILE_AVATAR_EDIT_STORAGE_KEY,
          JSON.stringify({ authorId: author, editedAt: legacy }),
        );
      } else {
        const parsed = JSON.parse(raw) as unknown;
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          const record = parsed as Record<string, unknown>;
          if (
            profileOwnerId(record) === null &&
            typeof record.editedAt === 'number' &&
            Number.isFinite(record.editedAt) &&
            record.editedAt > 0
          ) {
            localStorage.setItem(
              PROFILE_AVATAR_EDIT_STORAGE_KEY,
              JSON.stringify({ ...record, authorId: author }),
            );
          }
        }
      }
    }
  } catch {
    // Malformed / unavailable record: leave it untouched.
  }
}

/** Associate the local profile cache with one identity (or clear the binding). */
export function bindLocalProfileAuthor(authorId: string | null): void {
  const current = currentProfileAuthorId();
  const id =
    typeof authorId === 'string' && authorId.trim().length > 0 ? authorId.trim() : null;
  try {
    if (id === null) localStorage.removeItem(PROFILE_AUTHOR_STORAGE_KEY);
    else localStorage.setItem(PROFILE_AUTHOR_STORAGE_KEY, id);
  } catch {
    // Storage unavailable: the session keeps the in-memory defaults.
  }
  // First bind on a legacy device: claim unbound records for this identity so
  // they can never leak to a second identity later.
  if (current === null && id !== null) claimLegacyProfileRecords(id);
  if (current !== id) memoryInitialProfile = null;
}

/** The identity currently owning the local profile cache, if bound. */
export function activeLocalProfileAuthor(): string | null {
  return currentProfileAuthorId();
}

function profileOwnerId(record: Record<string, unknown>): string | null {
  return typeof record.authorId === 'string' && record.authorId.length > 0
    ? record.authorId
    : null;
}

/** True when a stored record belongs to the current bound identity (or is legacy unbound). */
function recordMatchesCurrentAuthor(ownerId: string | null): boolean {
  if (ownerId === null) return true;
  const current = currentProfileAuthorId();
  return current === null || ownerId === current;
}

/** In-memory fallback used when no valid cache exists (never persisted by a read). */
let memoryInitialProfile: LocalProfile | null = null;

function initialProfileForRead(): LocalProfile {
  if (memoryInitialProfile === null) memoryInitialProfile = createInitialProfile();
  return { ...memoryInitialProfile };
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
  // instead of the old display-name-derived slug. Reading must not consume a
  // daily reservation: use the already-active ID or a non-persisted preview.
  const storedUsername = typeof profile.username === 'string' ? profile.username : '';
  const derived =
    profile.name.trim().length > 0
      ? (readActiveAutoProfileUsername() ?? peekAutoProfileUsername())
      : '';
  const username = normalizeProfileUsername(storedUsername) || derived;
  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    name: profile.name,
    username,
    bio: profile.bio,
    avatar,
  };
}

/** Parse a stored profile record only when it belongs to the current identity. */
function parseStoredProfile(value: unknown): LocalProfile | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  if (!recordMatchesCurrentAuthor(profileOwnerId(record))) return null;
  return parseLocalProfile(value);
}

/** Write only the synchronous localStorage cache (with its authorId binding). */
function writeProfileCache(profile: LocalProfile): void {
  try {
    const author = currentProfileAuthorId();
    const payload = author === null ? profile : { ...profile, authorId: author };
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Storage may be unavailable or full; keep the in-memory profile usable.
  }
}

/**
 * Serialized SQLite profile write queue. Fire-and-forget upserts used to race:
 * a slow earlier write could resolve after a later one and roll SQLite back to
 * the old profile. Every profile write now appends to this single chain so the
 * order of edits is the order SQLite observes.
 */
let profileDbQueue: Promise<void> = Promise.resolve();

function enqueueProfileDbUpsert(profile: LocalProfile): void {
  if (!isTauri()) return;
  const input = profileToDb(profile);
  const author = currentProfileAuthorId();
  profileDbQueue = profileDbQueue.then(async () => {
    try {
      await dbUpsertProfile(input, undefined, author ?? undefined);
      // Record which identity owns the durable SQLite row so another identity
      // on this device can never adopt the old owner's row via hydration.
      if (author !== null) await dbKvSet(DB_PROFILE_AUTHOR_KEY, author);
    } catch {
      // Profile data is non-secret and non-blocking; a failed DB write is ignored.
    }
  });
}

/** Wait until all queued SQLite profile writes settled (tests / shutdown helpers). */
export function whenProfileDbQueueIdle(): Promise<void> {
  return profileDbQueue;
}

/** Persist a profile; storage failures are safe for this local-only preference. */
export function writeLocalProfile(profile: LocalProfile): void {
  const parsed = parseLocalProfile(profile);
  if (parsed === null) return;
  writeProfileCache(parsed);
  // Desktop: the embedded SQLite `user_profile` row is the durable store, and
  // the localStorage copy above is the synchronous cache the UI reads directly.
  // Both are written together so they never diverge on desktop. Profile data is
  // non-secret and non-blocking, so the DB write is serialized in the background.
  enqueueProfileDbUpsert(parsed);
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
    const record = parsed as Record<string, unknown>;
    if (!recordMatchesCurrentAuthor(profileOwnerId(record))) return false;
    return record.dirty === true;
  } catch {
    return false;
  }
}

function setProfileDirty(dirty: boolean): void {
  try {
    const author = currentProfileAuthorId();
    const record = author === null ? { dirty } : { dirty, authorId: author };
    localStorage.setItem(PROFILE_SYNC_STORAGE_KEY, JSON.stringify(record));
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
      // A durable row recorded for ANOTHER identity must not be promoted into
      // the newly bound identity; fall back to this identity's cache instead.
      const storedRaw = await dbKvGet(DB_PROFILE_AUTHOR_KEY);
      const storedAuthor =
        typeof storedRaw === 'string' && storedRaw.trim().length > 0
          ? storedRaw.trim()
          : null;
      const currentAuthor = currentProfileAuthorId();
      if (storedAuthor === null || storedAuthor === currentAuthor) {
        const profile = dbToProfile(row);
        writeProfileCache(profile);
        // First adoption of an unrecorded legacy DB row: stamp the current
        // author so a later identity switch cannot adopt it again.
        if (storedAuthor === null && currentAuthor !== null) {
          try {
            await dbKvSet(DB_PROFILE_AUTHOR_KEY, currentAuthor);
          } catch {
            // Best effort: the fallback cache still carries the bound author.
          }
        }
        return profile;
      }
    }
  } catch {
    // DB unavailable — fall back to the synchronous cache below.
  }
  return readLocalProfile();
}

/**
 * Read the profile from the synchronous cache. This is a PURE read: an empty
 * or malformed cache returns a stable in-memory initial profile WITHOUT ever
 * writing localStorage or SQLite. Leftover caches owned by another identity are
 * treated as absent. Persistence happens only on an explicit save / hydrate.
 */
export function readLocalProfile(): LocalProfile {
  const cached = readCachedProfile();
  if (cached !== null) return cached;
  return initialProfileForRead();
}

/** The cached profile if one exists, is valid and belongs to the current identity. */
function readCachedProfile(): LocalProfile | null {
  try {
    const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
    return raw === null ? null : parseStoredProfile(JSON.parse(raw) as unknown);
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
      const author = currentProfileAuthorId();
      const payload =
        author === null
          ? String(now)
          : JSON.stringify({ authorId: author, editedAt: now });
      localStorage.setItem(PROFILE_AVATAR_EDIT_STORAGE_KEY, payload);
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
    const legacy = Number(raw);
    if (Number.isFinite(legacy) && legacy > 0) return legacy;
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return 0;
    const record = parsed as Record<string, unknown>;
    if (!recordMatchesCurrentAuthor(profileOwnerId(record))) return 0;
    const value = record.editedAt;
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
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
