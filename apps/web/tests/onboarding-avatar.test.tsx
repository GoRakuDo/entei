/**
 * Onboarding — the Discord avatar persisted into the local profile.
 * ---------------------------------------------------------------------------
 * The native sign-in saves the Discord avatar under `<app_data_dir>/avatars/`
 * and hands the web layer only that local path. The account step mounts it
 * through the asset protocol; on submit the same file is read back into a data
 * URL and saved with `setLocalProfileAvatar` BEFORE the identity is created
 * (same ordering guarantee as the chosen name) so `/profile/` and the Home
 * composer stop showing the default picture.
 *
 * Covers:
 * - `readAvatarFileDataUrl`: asset URL fetch → data URL accepted by
 *   `isProfileAvatar`; `null` for no path, an unknown format, an unreadable or
 *   empty file, and an image that cannot be fitted under the profile cap
 * - Discord sign-in → account submit saves the avatar before
 *   `freenet_identity_create` and keeps the chosen name
 * - a failing avatar read is fail-soft: the default avatar is kept, the name
 *   is still saved, no toast and the flow still navigates home
 * - the restore (existing identity) path saves the Discord avatar too, without
 *   touching `profile.name`, and does so before the unlock so a wrong password
 *   does not lose it
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OnboardingApp } from '@/components/onboarding/OnboardingApp';
import { readAvatarFileDataUrl } from '@/features/player/profile/avatar-file';
import {
  isProfileAvatar,
  readLocalProfile,
  setLocalProfileName,
} from '@/features/player/profile/profile-store';
import { bytesToBase64 } from '@/features/timeline/freenet-avatar';
import { IDENTITY_HANDLE_STORAGE_KEY } from '@/features/timeline/freenet-identity-handle';

const toast = vi.hoisted(() => ({
  error: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
}));
vi.mock('sonner', () => ({ toast }));

/**
 * The fresh-device identity backup probe is scripted here: these suites drive
 * the Discord sign-in / avatar wiring, not the node probe. "missing" is the
 * no-backup answer that opens the new-account form.
 */
const backupProbe = vi.hoisted(() => ({
  probeIdentityBackup: vi.fn(async (_discordId: string) => ({
    status: 'missing' as const,
  })),
}));
vi.mock('@/features/onboarding/identity-backup-probe', () => backupProbe);

const AVATAR_PATH =
  'C:\\Users\\yosia\\AppData\\Roaming\\org.gorakudo.entei\\avatars\\discord-80351110224678912.png';
const AVATAR_SRC = `asset://localhost/${encodeURIComponent(AVATAR_PATH)}`;
const AVATAR_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const AVATAR_DATA_URL = `data:image/png;base64,${bytesToBase64(AVATAR_BYTES)}`;

const IDENTITY = {
  id: '80351110224678912',
  username: 'agent',
  globalName: 'Agent',
  avatarPath: AVATAR_PATH,
};

const MISSING = {
  exists: false,
  unlocked: false,
  authorId: null,
  pubkeyHex: null,
  profileContractId: null,
};

const EXISTS = {
  exists: true,
  unlocked: false,
  authorId: '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C',
  pubkeyHex: 'aa'.repeat(38),
  profileContractId: null,
};

const CREATED = {
  exists: true,
  unlocked: true,
  authorId: '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C',
  pubkeyHex: 'aa'.repeat(38),
  profileContractId: null,
};

const originalFetch = globalThis.fetch;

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

/** Fake Tauri runtime: records every command the page invokes. */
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

function removeTauri() {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
}

function clickDiscord() {
  fireEvent.click(screen.getByTestId('onboarding-discord-button'));
}

function submitAccount(password: string) {
  fireEvent.change(screen.getByLabelText('パスワード'), { target: { value: password } });
  fireEvent.click(screen.getByTestId('onboarding-submit-account'));
}

beforeEach(() => {
  document.documentElement.lang = 'ja';
  window.history.replaceState({}, '', '/onboarding/');
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  globalThis.fetch = originalFetch;
  localStorage.removeItem(IDENTITY_HANDLE_STORAGE_KEY);
  localStorage.clear();
  removeTauri();
  document.documentElement.lang = '';
});

describe('readAvatarFileDataUrl (native avatar file → profile data URL)', () => {
  it('reads the file through the asset protocol and returns an accepted data URL', async () => {
    installTauri({});
    const fetchSpy = stubFetch(() => fakeResponse(AVATAR_BYTES));

    const avatar = await readAvatarFileDataUrl(AVATAR_PATH);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(AVATAR_SRC);
    expect(avatar).toBe(AVATAR_DATA_URL);
    expect(isProfileAvatar(avatar)).toBe(true);
  });

  it('returns null without touching the file for no path or an unknown format', async () => {
    installTauri({});
    const fetchSpy = stubFetch(() => fakeResponse(AVATAR_BYTES));

    expect(await readAvatarFileDataUrl('')).toBeNull();
    expect(await readAvatarFileDataUrl('C:\\avatars\\discord-1.svg')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns null when the file cannot be read or is empty', async () => {
    installTauri({});
    stubFetch(() => {
      throw new Error('asset protocol down');
    });
    expect(await readAvatarFileDataUrl(AVATAR_PATH)).toBeNull();

    stubFetch(() => ({
      ok: false,
      status: 403,
      arrayBuffer: async () => new ArrayBuffer(0),
    }) as unknown as Response);
    expect(await readAvatarFileDataUrl(AVATAR_PATH)).toBeNull();

    stubFetch(() => fakeResponse(new Uint8Array()));
    expect(await readAvatarFileDataUrl(AVATAR_PATH)).toBeNull();
  });

  it('returns null (keeping the default avatar) when the image cannot fit the cap', async () => {
    installTauri({});
    // Over the 200 KiB profile cap: without a canvas encoder in the test host
    // the re-encode ladder cannot shrink it, so the helper gives up cleanly.
    stubFetch(() => fakeResponse(new Uint8Array(220 * 1024)));

    expect(await readAvatarFileDataUrl(AVATAR_PATH)).toBeNull();
  });
});

describe('onboarding Discord avatar (Tauri runtime)', () => {
  it('saves the Discord avatar into the local profile before creating the identity', async () => {
    installTauri({
      discord_oauth_start: () => IDENTITY,
      freenet_identity_status: () => MISSING,
      'plugin:database|db_upsert_profile': () => null,
      freenet_identity_create: () => {
        // The profile must already hold the Discord avatar when the identity
        // is created — same ordering guarantee as the chosen name.
        expect(readLocalProfile().avatar).toBe(AVATAR_DATA_URL);
        return CREATED;
      },
    });
    stubFetch(() => fakeResponse(AVATAR_BYTES));
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    clickDiscord();
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    submitAccount('correct horse battery');

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    // The store the /profile/ dashboard and the Home composer read now returns
    // the Discord avatar instead of the bundled default.
    const saved = readLocalProfile();
    expect(saved.avatar).toBe(AVATAR_DATA_URL);
    expect(saved.name).toBe('Agent');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('keeps the default avatar and still finishes when the avatar file cannot be read', async () => {
    installTauri({
      discord_oauth_start: () => IDENTITY,
      freenet_identity_status: () => MISSING,
      'plugin:database|db_upsert_profile': () => null,
      freenet_identity_create: () => CREATED,
    });
    stubFetch(() => {
      throw new Error('asset protocol down');
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    clickDiscord();
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    submitAccount('correct horse battery');

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    const saved = readLocalProfile();
    expect(saved.avatar).toMatch(/^\/avatars\/([1-9]|1[0-5])\.webp$/);
    expect(saved.name).toBe('Agent');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('saves the Discord avatar on the restore path without changing the existing name', async () => {
    installTauri({
      discord_oauth_start: () => IDENTITY,
      freenet_identity_status: () => EXISTS,
      'plugin:database|db_upsert_profile': () => null,
      freenet_identity_unlock: () => CREATED,
    });
    // The device already has a profile with its own name and bundled avatar.
    setLocalProfileName('Existing Name');
    const fetchSpy = stubFetch(() => fakeResponse(AVATAR_BYTES));
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    clickDiscord();
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('パスワード'), { target: { value: 'my password' } });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const saved = readLocalProfile();
    // The Discord avatar lands on the local profile...
    expect(saved.avatar).toBe(AVATAR_DATA_URL);
    // ...while the returning reader's name is respected, not overwritten by
    // the Discord global name.
    expect(saved.name).toBe('Existing Name');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('saves the avatar before unlocking so a wrong password does not lose it', async () => {
    installTauri({
      discord_oauth_start: () => IDENTITY,
      freenet_identity_status: () => EXISTS,
      'plugin:database|db_upsert_profile': () => null,
      freenet_identity_unlock: () => {
        throw new Error('wrong password');
      },
    });
    setLocalProfileName('Existing Name');
    stubFetch(() => fakeResponse(AVATAR_BYTES));
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    clickDiscord();
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('パスワード'), { target: { value: 'wrong password' } });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument();
    const saved = readLocalProfile();
    expect(saved.avatar).toBe(AVATAR_DATA_URL);
    expect(saved.name).toBe('Existing Name');
  });
});
