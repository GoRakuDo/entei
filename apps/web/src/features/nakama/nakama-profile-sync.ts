/**
 * nakama-profile-sync — profile/identity bridge between the local profile
 * store, the encrypted identity backup and the Nakama IPC client.
 * ---------------------------------------------------------------------------
 * - Publishing: local profile save / onboarding creation pushes
 *   `nakama_publish_profile` (name, `@uid`, bio, raw WebP bytes when present)
 *   and, on onboarding, `nakama_backup_export_publish` (encrypted identity
 *   backup keyed by Discord id). Both are non-blocking for onboarding and
 *   persist a local retry flag first, so a failure or early navigation is
 *   retried from Home (`retryPendingNakamaPublishes`).
 * - Syncing: `syncLocalProfileFromNakama` reads `nakama_get_profile` and
 *   hydrates the local profile (name / `@uid` / bio / downloaded WebP avatar)
 *   only when there are no real unpublished local edits.
 * ---------------------------------------------------------------------------
 */

import { isTauri } from '@/features/player/tauri-bridge';
import { trace } from '@/features/trace/trace-logger';
import {
  activeLocalProfileAuthor,
  clearLocalProfileDirty,
  hasUnpublishedLocalProfileChanges,
  isPlaceholderProfileName,
  normalizeProfileUsername,
  readLocalProfile,
  truncateProfileBio,
  writeLocalProfile,
  type LocalProfile,
} from '@/features/player/profile/profile-store';
import {
  shareLocalAvatar,
  type AvatarShareResult,
} from '@/features/player/profile/avatar-image';
import { exportFreenetIdentityBackup } from '@/features/timeline/freenet-identity';
import {
  discordIdIsCanonical,
  readDiscordUserId,
} from '@/features/onboarding/discord-user-id';
import {
  nakamaBackupExportPublish,
  nakamaGetProfile,
  nakamaPublishProfile,
  resolveNakamaAvatar,
  type NakamaPublishProfileArgs,
} from './entei-nakama-client';

/** localStorage retry flags (non-secret: only "there is something to retry"). */
export const PENDING_PROFILE_PUBLISH_KEY = 'entei.nakama.pending-profile.v1';
export const PENDING_BACKUP_PUBLISH_KEY = 'entei.nakama.pending-backup.v1';

/** Raw WebP avatar limits (mirror schema.rs `MAX_AVATAR_BYTES`). */
const MAX_AVATAR_WEBP_BYTES = 64 * 1024;
const MAX_DISPLAY_NAME_BYTES = 64;
const MAX_UID_BYTES = 24;

function setPendingFlag(key: string): void {
  try {
    localStorage.setItem(key, '1');
  } catch {
    // Storage unavailable: the in-flight attempt still runs.
  }
}

function clearPendingFlag(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Storage unavailable: nothing persisted to clear.
  }
}

function hasPendingFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

/**
 * Decode a local profile avatar (`data:image/webp;base64,...`) into the raw
 * WebP byte array `nakama_publish_profile` expects. Non-WebP data URLs, the
 * bundled `/avatars/N.webp` defaults and invalid bytes return `undefined` so
 * the publish keeps the previous avatar untouched (Rust `None`).
 */
export function avatarDataUrlToWebpBytes(value: string): number[] | undefined {
  if (!value.startsWith('data:image/webp;base64,')) return undefined;
  const payload = value.slice('data:image/webp;base64,'.length);
  let binary: string;
  try {
    binary = atob(payload);
  } catch {
    return undefined;
  }
  if (binary.length < 16 || binary.length > MAX_AVATAR_WEBP_BYTES) return undefined;
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const ascii = (start: number, end: number) =>
    String.fromCharCode(...bytes.subarray(start, end));
  if (ascii(0, 4) !== 'RIFF' || ascii(8, 12) !== 'WEBP') return undefined;
  const fourcc = ascii(12, 16);
  if (fourcc !== 'VP8 ' && fourcc !== 'VP8L' && fourcc !== 'VP8X') return undefined;
  const riffSize =
    (bytes[4] ?? 0) |
    ((bytes[5] ?? 0) << 8) |
    ((bytes[6] ?? 0) << 16) |
    ((bytes[7] ?? 0) << 24);
  if (riffSize + 8 > bytes.length) return undefined;
  return Array.from(bytes);
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** Encoder shape accepted by [`encodeAvatarForNakama`] (DI for tests). */
export type NakamaAvatarEncoder = (
  avatar: string,
  maxBytes?: number,
) => Promise<AvatarShareResult>;

/**
 * Produce raw WebP bytes for `nakama_publish_profile` from any local avatar.
 *
 * A small, already-valid WebP data URL is returned directly (no canvas).
 * Anything else that is a `data:image/*` (Discord OAuth PNG, large WebP,
 * JPEG) is re-encoded through [`shareLocalAvatar`] under the 64 KiB Nakama
 * cap. Failures are traced once and yield `undefined` so the text profile
 * still publishes.
 */
export async function encodeAvatarForNakama(
  avatar: string,
  encodeFn: NakamaAvatarEncoder = shareLocalAvatar,
): Promise<number[] | undefined> {
  if (typeof avatar !== 'string') return undefined;
  const direct = avatarDataUrlToWebpBytes(avatar);
  if (direct !== undefined) return direct;
  if (!avatar.trim().toLowerCase().startsWith('data:image/')) {
    return undefined;
  }
  let result: AvatarShareResult;
  try {
    result = await encodeFn(avatar, MAX_AVATAR_WEBP_BYTES);
  } catch (error) {
    trace('profile', 'nakama_avatar_encode_failed', {
      reason: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
  if (result.kind !== 'shared') {
    trace('profile', 'nakama_avatar_encode_failed', {
      reason: result.kind === 'failed' ? result.reason : result.kind,
    });
    return undefined;
  }
  const encoded = avatarDataUrlToWebpBytes(result.dataUrl);
  if (encoded === undefined) {
    trace('profile', 'nakama_avatar_encode_failed', { reason: 'invalid-webp' });
  }
  return encoded;
}

/** Validated text fields shared by profile payload building and publishing. */
interface ValidatedProfileText {
  displayName: string;
  handle: string;
  bio?: string;
}

/** Validate only the text fields (name / @uid / bio); no avatar decoding. */
function validateProfileTextFields(
  profile: LocalProfile,
): ValidatedProfileText | null {
  const displayName = profile.name.trim();
  if (displayName.length === 0 || isPlaceholderProfileName(displayName)) return null;
  if (utf8ByteLength(displayName) > MAX_DISPLAY_NAME_BYTES) return null;
  const uid = normalizeProfileUsername(profile.username);
  if (uid.length === 0 || utf8ByteLength(uid) > MAX_UID_BYTES) return null;
  if (!/^[a-z0-9_.]+$/.test(uid)) return null;
  return {
    displayName,
    handle: `@${uid}`,
    ...(profile.bio.length > 0 ? { bio: truncateProfileBio(profile.bio) } : {}),
  };
}

function buildNakamaProfilePayload(
  text: ValidatedProfileText,
  avatarWebp: number[] | undefined,
): NakamaPublishProfileArgs {
  return {
    ...text,
    ...(avatarWebp !== undefined ? { avatarWebp } : {}),
  };
}

/** Build the exact `nakama_publish_profile` argument payload, or null if invalid. */
export function localProfileToNakamaPayload(
  profile: LocalProfile,
): NakamaPublishProfileArgs | null {
  const text = validateProfileTextFields(profile);
  if (text === null) return null;
  return buildNakamaProfilePayload(text, avatarDataUrlToWebpBytes(profile.avatar));
}

/** Serializes every `nakama_publish_profile` so LWW writes cannot overtake. */
let profilePublishChain: Promise<unknown> = Promise.resolve();

function enqueueProfilePublish<T>(task: () => Promise<T>): Promise<T> {
  const previous = profilePublishChain;
  const run = (async () => {
    await previous.catch(() => undefined);
    return task();
  })();
  profilePublishChain = run.catch(() => undefined);
  return run;
}

/**
 * Publish one local profile to the Nakama network. Every publish (explicit save
 * + background avatar repair) runs through one serial chain. Marks/clears the
 * local retry flag; never throws.
 */
export function publishLocalProfileToNakama(profile: LocalProfile): Promise<boolean> {
  if (!isTauri()) return Promise.resolve(false);
  // Validate the text fields synchronously so a permanently invalid profile
  // (placeholder/empty/oversize) never raises a flag that could loop forever.
  const text = validateProfileTextFields(profile);
  if (text === null) {
    clearPendingFlag(PENDING_PROFILE_PUBLISH_KEY);
    return Promise.resolve(false);
  }
  setPendingFlag(PENDING_PROFILE_PUBLISH_KEY);
  return enqueueProfilePublish(async () => {
    const avatarWebp = await encodeAvatarForNakama(profile.avatar);
    const args = buildNakamaProfilePayload(text, avatarWebp);
    try {
      await nakamaPublishProfile(args);
      clearPendingFlag(PENDING_PROFILE_PUBLISH_KEY);
      clearLocalProfileDirty();
      return true;
    } catch (error) {
      trace('profile', 'nakama_profile_publish_failed', {
        reason: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  });
}

let backupPublishInflight = new Map<string, Promise<boolean>>();

/**
 * Publish the encrypted identity backup for one Discord id. The blob is read
 * through the sensitive (untraced) identity export and never logged. Never
 * throws (even the export call is guarded); concurrent calls for the same
 * Discord id join the same in-flight promise. The retry flag stays set on
 * failure.
 */
export function publishIdentityBackupToNakama(discordId: string): Promise<boolean> {
  if (!isTauri()) return Promise.resolve(false);
  if (!discordIdIsCanonical(discordId)) return Promise.resolve(false);
  const existing = backupPublishInflight.get(discordId);
  if (existing !== undefined) return existing;
  setPendingFlag(PENDING_BACKUP_PUBLISH_KEY);
  const run = (async () => {
    try {
      const encryptedBlobB64 = await exportFreenetIdentityBackup();
      if (encryptedBlobB64 === null || encryptedBlobB64.length === 0) return false;
      await nakamaBackupExportPublish({ discordId, encryptedBlobB64 });
      clearPendingFlag(PENDING_BACKUP_PUBLISH_KEY);
      return true;
    } catch (error) {
      trace('identity', 'nakama_backup_publish_failed', {
        reason: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  })().finally(() => {
    backupPublishInflight.delete(discordId);
  });
  backupPublishInflight.set(discordId, run);
  return run;
}

/**
 * Non-blocking onboarding publish: mark the retry flags immediately (survives
 * an immediate navigation / close), then push profile + backup in the
 * background. Failures leave the flags for `retryPendingNakamaPublishes`.
 */
export function beginOnboardingNakamaPublish(discordId: string | null): void {
  if (!isTauri()) return;
  // The profile flag is raised only by publishLocalProfileToNakama AFTER its
  // payload validation passes (invalid profiles clear it instead of looping).
  if (discordId !== null && discordIdIsCanonical(discordId)) {
    setPendingFlag(PENDING_BACKUP_PUBLISH_KEY);
  }
  void (async () => {
    try {
      await publishLocalProfileToNakama(readLocalProfile());
      if (discordId !== null && discordIdIsCanonical(discordId)) {
        await publishIdentityBackupToNakama(discordId);
      }
    } catch {
      // Flags stay set for the Home retry pass.
    }
  })();
}

/** Retry any publish that did not finish during onboarding (Home mount). */
export async function retryPendingNakamaPublishes(): Promise<void> {
  if (!isTauri()) return;
  if (hasPendingFlag(PENDING_PROFILE_PUBLISH_KEY)) {
    await publishLocalProfileToNakama(readLocalProfile());
  }
  if (hasPendingFlag(PENDING_BACKUP_PUBLISH_KEY)) {
    const discordId = readDiscordUserId();
    if (discordId !== null) await publishIdentityBackupToNakama(discordId);
  }
}

export interface SyncLocalProfileOptions {
  /** Explicit author to read (defaults to the service's own author). */
  authorId?: string;
  /** Restore path: accept the remote profile even when the dirty flag is set. */
  ignoreDirty?: boolean;
}

/**
 * Profiles whose missing remote avatar already triggered a background repair
 * publish this session. Keys are short digests, never the raw data URL, and
 * the set is bounded so a session cannot grow memory without limit.
 */
const nakamaAvatarRepairAttempted = new Set<string>();
const MAX_AVATAR_REPAIR_KEYS = 16;

/** Short deterministic digest (length + sampled 32-bit×2 FNV/mix) for the guard. */
function avatarRepairKey(authorId: string, avatar: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const step = avatar.length > 512 ? Math.floor(avatar.length / 256) : 1;
  for (let index = 0; index < avatar.length; index += step) {
    const code = avatar.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x85ebca6b);
  }
  const tail = avatar.length > 0 ? avatar.charCodeAt(avatar.length - 1) : 0;
  h1 = Math.imul(h1 ^ (tail + avatar.length), 0x01000193);
  h2 = Math.imul(h2 ^ (tail ^ avatar.length), 0xc2b2ae35);
  return `${authorId}|${avatar.length}|${(h1 >>> 0).toString(16)}${(h2 >>> 0).toString(16)}`;
}

/** Test-only hook: allow a fresh background repair trigger. */
export function resetNakamaProfileRepairStateForTest(): void {
  nakamaAvatarRepairAttempted.clear();
}

/**
 * Re-publish only the avatar: encode first and skip the network call entirely
 * when no valid WebP bytes are produced (never bump LWW with text only). Runs
 * in the same publish chain as explicit saves so the two can never overtake.
 */
async function repairMissingRemoteAvatar(profile: LocalProfile): Promise<boolean> {
  const text = validateProfileTextFields(profile);
  if (text === null) return false;
  const avatarWebp = await encodeAvatarForNakama(profile.avatar);
  if (avatarWebp === undefined) return false;
  return enqueueProfilePublish(async () => {
    // A fresh local edit arrived while waiting: let that save publish instead.
    if (hasUnpublishedLocalProfileChanges()) return false;
    setPendingFlag(PENDING_PROFILE_PUBLISH_KEY);
    try {
      await nakamaPublishProfile(buildNakamaProfilePayload(text, avatarWebp));
      clearPendingFlag(PENDING_PROFILE_PUBLISH_KEY);
      return true;
    } catch (error) {
      trace('profile', 'nakama_profile_publish_failed', {
        reason: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  });
}

/**
 * Pull the latest remote `profile.core` and hydrate the local profile when it
 * differs. Skips real unpublished local edits (unless `ignoreDirty`), keeps
 * the local avatar when the remote blob is missing or rejected, and returns the
 * updated profile (or `null` when unavailable / unchanged).
 */
export async function syncLocalProfileFromNakama(
  options: SyncLocalProfileOptions = {},
): Promise<LocalProfile | null> {
  if (!isTauri()) return null;
  const current = readLocalProfile();
  const hasRealLocalEdit =
    current.name.trim().length > 0 && !isPlaceholderProfileName(current.name);
  if (
    options.ignoreDirty !== true &&
    hasUnpublishedLocalProfileChanges() &&
    hasRealLocalEdit
  ) {
    return null;
  }
  const remote = await nakamaGetProfile(
    options.authorId !== undefined && options.authorId.length > 0
      ? { authorId: options.authorId }
      : {},
  );
  if (remote === null) return null;

  const remoteBlobHash = typeof remote.blobHash === 'string' ? remote.blobHash : '';
  const remoteName = remote.displayName.trim();
  const remoteUid = normalizeProfileUsername(remote.handle.replace(/^@+/, ''));
  const name =
    remoteName.length > 0 && !isPlaceholderProfileName(remoteName)
      ? remoteName
      : current.name;
  const username = remoteUid.length > 0 ? remoteUid : current.username;
  const bio = truncateProfileBio(remote.bio);
  const remoteAvatar =
    typeof remote.blobHash === 'string' && remote.blobHash.length > 0
      ? await resolveNakamaAvatar(remote.blobHash)
      : '';
  const avatar = remoteAvatar.length > 0 ? remoteAvatar : current.avatar;

  const boundAuthorId = activeLocalProfileAuthor();
  const isSelfProfileSync =
    options.authorId === undefined ||
    options.authorId.length === 0 ||
    (boundAuthorId !== null && options.authorId === boundAuthorId);
  if (
    isSelfProfileSync &&
    remoteBlobHash.length === 0 &&
    current.avatar.trim().toLowerCase().startsWith('data:image/')
  ) {
    const repairKey = avatarRepairKey(options.authorId ?? '', current.avatar);
    if (!nakamaAvatarRepairAttempted.has(repairKey)) {
      if (nakamaAvatarRepairAttempted.size >= MAX_AVATAR_REPAIR_KEYS) {
        const oldest = nakamaAvatarRepairAttempted.values().next().value;
        if (oldest !== undefined) nakamaAvatarRepairAttempted.delete(oldest);
      }
      nakamaAvatarRepairAttempted.add(repairKey);
      // Publish the resolved remote text (never an older local copy) with the
      // missing local avatar so LWW cannot roll back another device's edit.
      void repairMissingRemoteAvatar({
        ...current,
        name,
        username,
        bio,
        avatar: current.avatar,
      }).catch(() => false);
    }
  }
  if (
    name === current.name &&
    username === current.username &&
    bio === current.bio &&
    avatar === current.avatar
  ) {
    return null;
  }
  writeLocalProfile({ ...current, name, username, bio, avatar });
  clearLocalProfileDirty();
  return readLocalProfile();
}
