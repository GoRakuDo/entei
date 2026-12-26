/**
 * Discord avatar adoption — one-time startup migration.
 * ---------------------------------------------------------------------------
 * The Discord sign-in saves the avatar under `<app_data_dir>/avatars/`
 * (`discord-<id>.<ext>`), and onboarding reads that file back into the local
 * profile. A device that signed in BEFORE that read-back existed — or whose
 * profile was still holding the bundled default when the avatar file was
 * already on disk — has the image saved but `/avatars/N.webp` on the profile.
 * This migration adopts it once per session:
 *
 * - desktop Tauri only (`isTauri() && !isAndroid()`): the native command and
 *   the asset protocol only exist there, and Android's Tauri runtime is
 *   decided BEFORE `isTauri()` (Rule #2694);
 * - only while the avatar is still a bundled default: a data URL is an avatar
 *   the user (or onboarding) already chose and is never overwritten;
 * - silent: every failure keeps the bundled default (no toast, no throw).
 */
import { tracedInvoke } from '@/features/trace/trace-logger';
import { isAndroid, isTauri } from '@/features/player/tauri-bridge';
import { readAvatarFileDataUrl } from '@/features/player/profile/avatar-file';
import {
  adoptLocalProfileAvatar,
  isBundledProfileAvatar,
  readLocalProfile,
  type LocalProfileAvatar,
} from '@/features/player/profile/profile-store';

/** Injectable pieces so the migration can be unit-tested without the runtime. */
export interface DiscordAvatarAdoptionDeps {
  /** Latest locally saved Discord avatar path, or `null` when there is none. */
  latestAvatarPath?: () => Promise<string | null>;
  /** Native avatar file → profile-accepted data URL. */
  readAvatarFile?: (avatarPath: string) => Promise<LocalProfileAvatar | null>;
}

/**
 * `discord_latest_avatar_path` → the local path, or `null` when there is none
 * or the IPC call failed. The command takes no arguments, so the traced IPC
 * entry carries only its name — never the returned path.
 */
async function latestDiscordAvatarPath(): Promise<string | null> {
  try {
    const result = await tracedInvoke('discord_latest_avatar_path');
    return typeof result === 'string' && result.length > 0 ? result : null;
  } catch {
    return null;
  }
}

/**
 * Adopt the newest Discord avatar already saved on disk onto a profile that
 * still shows a bundled default. Returns the adopted data URL, or `null` when
 * nothing changed.
 */
export async function adoptSavedDiscordAvatar(
  deps: DiscordAvatarAdoptionDeps = {},
): Promise<LocalProfileAvatar | null> {
  if (!isTauri() || isAndroid()) return null;

  // Only a bundled default is adopted over: a data URL is already a chosen
  // avatar (onboarding's Discord read-back or a manual pick) and stays intact.
  if (!isBundledProfileAvatar(readLocalProfile().avatar)) return null;

  const getLatestAvatarPath = deps.latestAvatarPath ?? latestDiscordAvatarPath;
  const avatarPath = await getLatestAvatarPath();
  if (avatarPath === null || avatarPath === '') return null;

  const readAvatarFile = deps.readAvatarFile ?? readAvatarFileDataUrl;
  const avatar = await readAvatarFile(avatarPath);
  if (avatar === null) return null;

  // Re-check right before writing: an avatar chosen while the file read was in
  // flight must not be overwritten by the migration.
  if (!isBundledProfileAvatar(readLocalProfile().avatar)) return null;

  // Adoption is not a user edit: it must never mark the profile dirty (a dirty
  // profile blocks hydration until a publish succeeds).
  adoptLocalProfileAvatar(avatar);
  return avatar;
}

/** Module-level latch: the migration runs at most once per page load. */
let adoptionPromise: Promise<LocalProfileAvatar | null> | null = null;

/**
 * Run {@link adoptSavedDiscordAvatar} at most once per session and hand every
 * caller the same result. Sharing the in-flight promise keeps a StrictMode
 * double-invoke (setup → cleanup → setup) on one IPC call while the second
 * mount still receives the adopted avatar. A failure is remembered too — the
 * next launch gets another chance instead of the session hammering the IPC
 * call on every mount.
 */
export function adoptSavedDiscordAvatarOnce(
  deps: DiscordAvatarAdoptionDeps = {},
): Promise<LocalProfileAvatar | null> {
  adoptionPromise ??= adoptSavedDiscordAvatar(deps).catch(() => null);
  return adoptionPromise;
}
