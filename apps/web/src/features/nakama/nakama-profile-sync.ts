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
  clearLocalProfileDirty,
  hasUnpublishedLocalProfileChanges,
  isPlaceholderProfileName,
  normalizeProfileUsername,
  readLocalProfile,
  truncateProfileBio,
  writeLocalProfile,
  type LocalProfile,
} from '@/features/player/profile/profile-store';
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

/** Build the exact `nakama_publish_profile` argument payload, or null if invalid. */
export function localProfileToNakamaPayload(
  profile: LocalProfile,
): NakamaPublishProfileArgs | null {
  const displayName = profile.name.trim();
  if (displayName.length === 0 || isPlaceholderProfileName(displayName)) return null;
  if (utf8ByteLength(displayName) > MAX_DISPLAY_NAME_BYTES) return null;
  const uid = normalizeProfileUsername(profile.username);
  if (uid.length === 0 || utf8ByteLength(uid) > MAX_UID_BYTES) return null;
  if (!/^[a-z0-9_.]+$/.test(uid)) return null;
  const handle = `@${uid}`;
  const avatarWebp = avatarDataUrlToWebpBytes(profile.avatar);
  return {
    displayName,
    handle,
    ...(profile.bio.length > 0 ? { bio: truncateProfileBio(profile.bio) } : {}),
    ...(avatarWebp !== undefined ? { avatarWebp } : {}),
  };
}

let profilePublishInflight: Promise<boolean> | null = null;

/**
 * Publish one local profile to the Nakama network. Concurrent callers join the
 * same in-flight request (Home retry + onboarding background never double
 * publish). Marks/clears the local retry flag; never throws.
 */
export function publishLocalProfileToNakama(profile: LocalProfile): Promise<boolean> {
  if (!isTauri()) return Promise.resolve(false);
  const args = localProfileToNakamaPayload(profile);
  if (args === null) {
    // Permanently invalid profile (placeholder/empty/oversize): never raise a
    // retry flag that could loop forever on every Home mount.
    clearPendingFlag(PENDING_PROFILE_PUBLISH_KEY);
    return Promise.resolve(false);
  }
  setPendingFlag(PENDING_PROFILE_PUBLISH_KEY);
  const previous = profilePublishInflight;
  const run = (async () => {
    if (previous !== null) await previous.catch(() => false);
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
  })();
  profilePublishInflight = run;
  void run.then(() => {
    if (profilePublishInflight === run) profilePublishInflight = null;
  });
  return run;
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
