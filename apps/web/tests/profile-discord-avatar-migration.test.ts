/**
 * Discord avatar adoption — one-time startup migration.
 * ---------------------------------------------------------------------------
 * A profile that still shows a bundled default avatar (`/avatars/N.webp`)
 * adopts the newest Discord avatar a previous sign-in already saved under
 * `<app_data_dir>/avatars/`. Covers:
 * - bundled default + a saved Discord avatar → the data URL is adopted
 * - a data URL avatar is already chosen and is left untouched (no IPC at all)
 * - a missing avatar path (`null`) leaves the bundled default
 * - an unreadable avatar file or a failing command stays silent (default kept)
 * - plain browsers and Android (Tauri too) do nothing
 * - the once-per-session wrapper runs the migration exactly once
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import {
  adoptSavedDiscordAvatar,
  adoptSavedDiscordAvatarOnce,
} from '@/features/player/profile/discord-avatar-migration';
import {
  PROFILE_STORAGE_KEY,
  hasUnpublishedLocalProfileChanges,
  isProfileAvatar,
  readLocalProfile,
} from '@/features/player/profile/profile-store';
import { bytesToBase64 } from '@/features/player/profile/avatar-image';

const AVATAR_PATH =
  'C:\\Users\\yosia\\AppData\\Roaming\\org.gorakudo.entei\\avatars\\discord-209310690643673088.png';
const AVATAR_SRC = `asset://localhost/${encodeURIComponent(AVATAR_PATH)}`;
const AVATAR_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const AVATAR_DATA_URL = `data:image/png;base64,${bytesToBase64(AVATAR_BYTES)}`;
const BUNDLED_AVATAR = '/avatars/3.webp';
const USER_CHOSEN_AVATAR = 'data:image/webp;base64,AAAA';

const originalFetch = globalThis.fetch;

function storeProfile(avatar: string): void {
  localStorage.setItem(
    PROFILE_STORAGE_KEY,
    JSON.stringify({
      schemaVersion: 1,
      name: 'Kitsune-AB12',
      username: 'kitsune_ab12',
      bio: '',
      avatar,
    }),
  );
}

/** Fake Tauri runtime: records every command the web layer invokes. */
function installTauri(handlers: Record<string, (args: Record<string, unknown>) => unknown>) {
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    const payload = args ?? {};
    calls.push({ command, args: payload });
    const handler = handlers[command];
    if (!handler) throw new Error(`unexpected command ${command}`);
    return handler(payload);
  });
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
    invoke,
    convertFileSrc: (path: string) => `asset://localhost/${encodeURIComponent(path)}`,
  };
  return { calls, invoke };
}

function removeTauri(): void {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
}

function installAndroidUserAgent(): void {
  Object.defineProperty(window.navigator, 'userAgent', {
    configurable: true,
    value: 'Mozilla/5.0 (Linux; Android 11; Entei) AppleWebKit/537.36',
  });
}

function removeAndroidUserAgent(): void {
  delete (window.navigator as unknown as Record<string, unknown>).userAgent;
}

/** Minimal Response shape `readAvatarFileDataUrl` consumes. */
function fakeResponse(bytes: Uint8Array): Response {
  return {
    ok: true,
    status: 200,
    arrayBuffer: async () => bytes.slice().buffer,
  } as unknown as Response;
}

function stubFetch(impl: (url: string) => Promise<Response> | Response) {
  const fetchSpy = vi.fn(async (input: unknown) => impl(String(input)));
  globalThis.fetch = fetchSpy as unknown as typeof fetch;
  return fetchSpy;
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  // Clear module-level latches (e.g. the once-per-session avatar adoption)
  // so another test file in the same bun worker does not inherit this state.
  vi.resetModules();
  globalThis.fetch = originalFetch;
  removeTauri();
  removeAndroidUserAgent();
  localStorage.clear();
});

describe('adoptSavedDiscordAvatar', () => {
  it('adopts the saved Discord avatar when the profile still shows a bundled default', async () => {
    const { calls } = installTauri({
      discord_latest_avatar_path: () => AVATAR_PATH,
      // `setLocalProfileAvatar` writes the profile row to SQLite on desktop;
      // the store fires that off without waiting, so answer it quietly.
      'plugin:database|db_upsert_profile': () => null,
    });
    const fetchSpy = stubFetch(() => fakeResponse(AVATAR_BYTES));
    storeProfile(BUNDLED_AVATAR);

    const adopted = await adoptSavedDiscordAvatar();

    expect(adopted).toBe(AVATAR_DATA_URL);
    expect(isProfileAvatar(adopted)).toBe(true);
    expect(
      calls.filter((call) => call.command === 'discord_latest_avatar_path'),
    ).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(AVATAR_SRC);
    expect(readLocalProfile().avatar).toBe(AVATAR_DATA_URL);
    // Adoption is not a user edit: it must not mark the profile dirty (dirty
    // would block hydration until a publish succeeds).
    expect(hasUnpublishedLocalProfileChanges()).toBe(false);
  });

  it('never overwrites an avatar that is already a data URL (and makes no IPC call)', async () => {
    const { calls } = installTauri({
      discord_latest_avatar_path: () => AVATAR_PATH,
    });
    const fetchSpy = stubFetch(() => fakeResponse(AVATAR_BYTES));
    storeProfile(USER_CHOSEN_AVATAR);

    const adopted = await adoptSavedDiscordAvatar();

    expect(adopted).toBeNull();
    expect(calls).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readLocalProfile().avatar).toBe(USER_CHOSEN_AVATAR);
  });

  it('does nothing when no Discord avatar path is saved', async () => {
    const { calls } = installTauri({
      discord_latest_avatar_path: () => null,
    });
    const fetchSpy = stubFetch(() => fakeResponse(AVATAR_BYTES));
    storeProfile(BUNDLED_AVATAR);

    const adopted = await adoptSavedDiscordAvatar();

    expect(adopted).toBeNull();
    expect(
      calls.filter((call) => call.command === 'discord_latest_avatar_path'),
    ).toHaveLength(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readLocalProfile().avatar).toBe(BUNDLED_AVATAR);
  });

  it('stays silent when the avatar file cannot be read or the command fails', async () => {
    installTauri({ discord_latest_avatar_path: () => AVATAR_PATH });
    stubFetch(() => ({ ok: false, status: 404 } as unknown as Response));
    storeProfile(BUNDLED_AVATAR);

    expect(await adoptSavedDiscordAvatar()).toBeNull();
    expect(readLocalProfile().avatar).toBe(BUNDLED_AVATAR);

    // A rejecting command (e.g. IPC unavailable mid-call) is also silent.
    installTauri({
      discord_latest_avatar_path: () => {
        throw new Error('ipc down');
      },
    });
    expect(await adoptSavedDiscordAvatar()).toBeNull();
    expect(readLocalProfile().avatar).toBe(BUNDLED_AVATAR);
  });

  it('does nothing in a plain browser (no Tauri runtime)', async () => {
    const fetchSpy = stubFetch(() => fakeResponse(AVATAR_BYTES));
    storeProfile(BUNDLED_AVATAR);

    expect(await adoptSavedDiscordAvatar()).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readLocalProfile().avatar).toBe(BUNDLED_AVATAR);
  });

  it('does nothing on Android, even though Android is Tauri too', async () => {
    const { calls } = installTauri({
      discord_latest_avatar_path: () => AVATAR_PATH,
    });
    installAndroidUserAgent();
    const fetchSpy = stubFetch(() => fakeResponse(AVATAR_BYTES));
    storeProfile(BUNDLED_AVATAR);

    expect(await adoptSavedDiscordAvatar()).toBeNull();
    expect(calls).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readLocalProfile().avatar).toBe(BUNDLED_AVATAR);
  });
});

describe('adoptSavedDiscordAvatarOnce', () => {
  it('runs the migration at most once per session and shares the result', async () => {
    installTauri({ discord_latest_avatar_path: () => AVATAR_PATH });
    storeProfile(BUNDLED_AVATAR);
    const latestAvatarPath = vi.fn(async () => AVATAR_PATH);
    const readAvatarFile = vi.fn(async () => AVATAR_DATA_URL);

    const first = adoptSavedDiscordAvatarOnce({ latestAvatarPath, readAvatarFile });
    const second = adoptSavedDiscordAvatarOnce({ latestAvatarPath, readAvatarFile });

    expect(await first).toBe(AVATAR_DATA_URL);
    expect(await second).toBe(AVATAR_DATA_URL);
    expect(latestAvatarPath).toHaveBeenCalledTimes(1);
    expect(readAvatarFile).toHaveBeenCalledTimes(1);
  });
});
