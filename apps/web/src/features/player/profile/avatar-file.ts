/**
 * Native avatar file → the data URL the local profile stores.
 * ---------------------------------------------------------------------------
 * On onboarding the native Discord sign-in saves the avatar under
 * `<app_data_dir>/avatars/discord-<id>.<ext>` and hands the web layer only that
 * local path. The local profile (`profile-store.ts`) accepts a bundled
 * `/avatars/N.webp` path or an image data URL up to 200 KiB, so the file is
 * read back through Tauri's asset protocol (`convertFileSrc` — the same URL the
 * account step already mounts in its `<img>`, which the asset protocol serves
 * with `Access-Control-Allow-Origin: <window origin>`) and encoded as a data
 * URL.
 *
 * Anything unexpected (no path, unreadable file, non-raster extension, a file
 * even the browser encoder cannot shrink under the cap) resolves to `null` so
 * the caller keeps the default avatar — the sign-in itself already succeeded.
 */
import { convertFileSrc } from '@tauri-apps/api/core';
import {
  PROFILE_AVATAR_MAX_BYTES,
  isProfileAvatar,
  type LocalProfileAvatar,
} from '@/features/player/profile/profile-store';
import {
  avatarDataUrl,
  bytesToBase64,
  shareLocalAvatar,
} from '@/features/player/profile/avatar-image';

/** The raster formats the native side saves (`AVATAR_FORMATS` in discord_oauth.rs). */
const AVATAR_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

function avatarMimeFromPath(avatarPath: string): string | null {
  const extension = /\.([A-Za-z0-9]+)$/.exec(avatarPath)?.[1];
  if (extension === undefined) return null;
  return AVATAR_MIME_BY_EXTENSION[extension.toLowerCase()] ?? null;
}

/**
 * Read a native-saved avatar file into a profile avatar, or `null` when the
 * file cannot be turned into one the profile accepts.
 */
export async function readAvatarFileDataUrl(
  avatarPath: string,
): Promise<LocalProfileAvatar | null> {
  if (avatarPath === '') return null;
  const mime = avatarMimeFromPath(avatarPath);
  if (mime === null) return null;
  try {
    const response = await fetch(convertFileSrc(avatarPath));
    if (!response.ok) return null;
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length === 0) return null;
    const dataUrl = avatarDataUrl(mime, bytesToBase64(bytes));
    if (isProfileAvatar(dataUrl)) return dataUrl;
    // Over the 200 KiB local cap: re-encode through the browser's own encoder
    // ladder (the same one the profile editor shares). `shared` is the only
    // outcome that yields a data URL; give up on anything else.
    const shared = await shareLocalAvatar(dataUrl, PROFILE_AVATAR_MAX_BYTES);
    return shared.kind === 'shared' && isProfileAvatar(shared.dataUrl)
      ? shared.dataUrl
      : null;
  } catch {
    return null;
  }
}
