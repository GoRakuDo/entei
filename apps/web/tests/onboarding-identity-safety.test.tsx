/**
 * Wave 2C-1 onboarding identity-safety regressions:
 * 1. Existing identity bound to Discord A refuses a Discord B sign-in.
 * 2. `continueWithoutBackup` marks local-only, warns in UI, and blocks backup publishing.
 * 3. Cloud restore distinguishes identity-exists / network-failed (owner changed).
 * 4. Android cold-start OAuth callback is registered on mount and reports
 *    `OAUTH_SESSION_INTERRUPTED` instead of swallowing it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OnboardingApp } from '@/components/onboarding/OnboardingApp';
import { getDictionary } from '@i18n/index';
import {
  readLocalProfile,
} from '@/features/player/profile/profile-store';
import {
  DISCORD_USER_ID_STORAGE_KEY,
  readDiscordUserBinding,
  saveDiscordUserId,
} from '@/features/onboarding/discord-user-id';
import {
  LOCAL_ONLY_BACKUP_STORAGE_KEY,
  isLocalOnlyBackupBlocked,
} from '@/features/onboarding/identity-backup-policy';
import { PROFILE_AUTHOR_STORAGE_KEY } from '@/features/player/profile/profile-store';

const toast = vi.hoisted(() => ({
  error: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
}));
vi.mock('sonner', () => ({ toast }));

const coreMock = vi.hoisted(() => ({
  listeners: [] as Array<(payload: { url?: unknown }) => void>,
  unregister: vi.fn(async () => undefined),
  addPluginListener: vi.fn(
    async (
      _plugin: string,
      _event: string,
      cb: (payload: { url?: unknown }) => void,
    ) => {
      coreMock.listeners.push(cb);
      return { unregister: coreMock.unregister };
    },
  ),
  invoke: vi.fn(async (command: string, args?: Record<string, unknown>) => {
    const internal = (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ as
      | { invoke?: (cmd: string, a?: Record<string, unknown>) => Promise<unknown> }
      | undefined;
    if (!internal?.invoke) throw new Error('no tauri internals');
    return internal.invoke(command, args ?? {});
  }),
}));
vi.mock('@tauri-apps/api/core', () => ({
  addPluginListener: coreMock.addPluginListener,
  convertFileSrc: (path: string) => `asset://localhost/${encodeURIComponent(path)}`,
  invoke: coreMock.invoke,
}));

const handleRuntime = vi.hoisted(() => ({
  fetchHandleOwnership: vi.fn(async (_handle: string) => null),
  claimFreenetHandle: vi.fn(async (handle: string) => ({
    status: 'claimed' as const,
    owner: 'OWNER',
    state: { handle } as never,
  })),
}));
vi.mock('@/features/timeline/freenet-handle-runtime', () => ({
  fetchHandleOwnership: handleRuntime.fetchHandleOwnership,
  claimFreenetHandle: handleRuntime.claimFreenetHandle,
}));

const backupRuntime = vi.hoisted(() => ({
  publishStoredIdentityBackup: vi.fn(async () => ({
    status: 'published' as const,
    owner: 'OWNER',
    version: 1,
  })),
  restoreIdentityFromBackup: vi.fn(async (_discordId: string, _password: string) => ({
    status: 'restored' as const,
    owner: 'OWNER',
  })),
}));
vi.mock('@/features/timeline/freenet-identity-backup-runtime', () => backupRuntime);

const backupProbe = vi.hoisted(() => ({
  probeIdentityBackup: vi.fn(async (_discordId: string) =>
    ({ status: 'missing' as const }) as
      | { status: 'missing' }
      | { status: 'failed' }
      | { status: 'found'; state: { owner: string; blob: string; version: number } },
  ),
}));
vi.mock('@/features/onboarding/identity-backup-probe', () => backupProbe);

const STATUS = {
  exists: true,
  unlocked: true,
  authorId: '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C',
  pubkeyHex: 'aa'.repeat(38),
  profileContractId: null,
};
const MISSING = {
  exists: false,
  unlocked: false,
  authorId: null,
  pubkeyHex: null,
  profileContractId: null,
};
const DISCORD_A = '80351110224678912';
const DISCORD_B = '111111111111111111';
const discordIdentity = (id: string, username = 'agent') => ({
  id,
  username,
  globalName: 'Agent',
  avatarPath: '',
});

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

function installAndroidUserAgent() {
  Object.defineProperty(window.navigator, 'userAgent', {
    configurable: true,
    value: 'Mozilla/5.0 (Linux; Android 11; Entei) AppleWebKit/537.36',
  });
}

beforeEach(() => {
  document.documentElement.lang = 'ja';
  window.history.replaceState({}, '', '/onboarding/');
  coreMock.listeners.length = 0;
  coreMock.unregister.mockClear();
  coreMock.addPluginListener.mockClear();
  coreMock.invoke.mockClear();
  backupRuntime.publishStoredIdentityBackup.mockImplementation(async () => ({
    status: 'published' as const,
    owner: 'OWNER',
    version: 1,
  }));
  backupRuntime.restoreIdentityFromBackup.mockImplementation(async () => ({
    status: 'restored' as const,
    owner: 'OWNER',
  }));
  backupProbe.probeIdentityBackup.mockImplementation(async () => ({ status: 'missing' as const }));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.removeItem(DISCORD_USER_ID_STORAGE_KEY);
  localStorage.removeItem(LOCAL_ONLY_BACKUP_STORAGE_KEY);
  localStorage.removeItem(PROFILE_AUTHOR_STORAGE_KEY);
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  delete (window.navigator as unknown as Record<string, unknown>).userAgent;
  document.documentElement.lang = '';
});

describe('Wave 2C-1 onboarding identity safety', () => {
  it('refuses a different Discord sign-in when an existing identity is bound to another Discord account', async () => {
    saveDiscordUserId(DISCORD_A, STATUS.authorId);
    installTauri({
      discord_oauth_start: () => discordIdentity(DISCORD_B, 'other_discord'),
      freenet_identity_status: () => STATUS,
    });
    render(<OnboardingApp onNavigate={vi.fn()} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error.mock.calls[0]?.[0]).toBe(
      'この端末のアカウントは別の Discord アカウントに紐付いています。元の Discord アカウントでサインインしてください。',
    );
    // Binding is untouched and the reader stays on welcome (no restore/account step).
    expect(readDiscordUserBinding()).toEqual({ authorId: STATUS.authorId, discordId: DISCORD_A });
    expect(screen.getByTestId('onboarding-step-welcome')).toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-step-restore')).not.toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-step-account')).not.toBeInTheDocument();

    // Copy exists in all three locales.
    for (const locale of ['ja', 'en', 'id'] as const) {
      expect(getDictionary(locale).onboarding.discordAccountMismatch.length).toBeGreaterThan(0);
    }
  });

  it('continueWithoutBackup warns in UI, marks local-only, and never publishes a backup', async () => {
    installTauri({
      discord_oauth_start: () => discordIdentity(DISCORD_A),
      freenet_identity_status: () => MISSING,
      freenet_identity_create: () => STATUS,
      'plugin:database|db_upsert_profile': () => null,
    });
    backupProbe.probeIdentityBackup.mockImplementation(async () => ({ status: 'failed' as const }));
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    expect(await screen.findByTestId('onboarding-step-backup-failed')).toBeInTheDocument();
    expect(screen.getByTestId('onboarding-backup-continue-warning')).toHaveTextContent(
      '別の端末にアカウントがある場合、このまま進めると別アカウントになり、元のアカウントを復元できなくなります。',
    );
    for (const locale of ['ja', 'en', 'id'] as const) {
      expect(getDictionary(locale).onboarding.backupContinueWarning.length).toBeGreaterThan(0);
    }

    fireEvent.click(screen.getByTestId('onboarding-backup-continue'));
    expect(await screen.findByTestId('onboarding-step-account')).toBeInTheDocument();
    expect(isLocalOnlyBackupBlocked({ discordId: DISCORD_A })).toBe(true);

    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(isLocalOnlyBackupBlocked({ authorId: STATUS.authorId })).toBe(true);
    // No publish attempt (not even a background one) for a local-only identity.
    expect(backupRuntime.publishStoredIdentityBackup).not.toHaveBeenCalled();
    expect(readLocalProfile().name).toBe('Agent');
  });

  it('cloud restore shows identity-exists (not wrong-password) when another local identity is on disk', async () => {
    let identityStatus: typeof STATUS | typeof MISSING = MISSING;
    installTauri({
      discord_oauth_start: () => discordIdentity(DISCORD_A),
      freenet_identity_status: () => identityStatus,
      'plugin:database|db_upsert_profile': () => null,
    });
    backupProbe.probeIdentityBackup.mockImplementation(async () => ({
      status: 'found' as const,
      state: { owner: 'OTHER_OWNER_ID', blob: 'aGVsbG8=', version: 1 },
    }));
    render(<OnboardingApp onNavigate={vi.fn()} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    identityStatus = STATUS;
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'my password' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error.mock.calls[0]?.[0]).toBe(
      'この端末には既にアカウントが存在します。新規作成せず、既存のアカウントをパスワードでロック解除してください。',
    );
    expect(backupRuntime.restoreIdentityFromBackup).not.toHaveBeenCalled();
    expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument();
  });

  it('cloud restore shows identity-exists (not wrong-password) when another identity is on disk with no readable authorId', async () => {
    let identityStatus: typeof STATUS | typeof MISSING = MISSING;
    installTauri({
      discord_oauth_start: () => discordIdentity(DISCORD_A),
      freenet_identity_status: () => identityStatus,
      'plugin:database|db_upsert_profile': () => null,
    });
    backupProbe.probeIdentityBackup.mockImplementation(async () => ({
      status: 'found' as const,
      state: { owner: 'BACKUP_OWNER', blob: 'aGVsbG8=', version: 1 },
    }));
    render(<OnboardingApp onNavigate={vi.fn()} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    // Identity file exists but status could not read authorId: fail closed.
    identityStatus = { ...STATUS, authorId: null } as unknown as typeof STATUS;
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'my password' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error.mock.calls[0]?.[0]).toBe(
      'この端末には既にアカウントが存在します。新規作成せず、既存のアカウントをパスワードでロック解除してください。',
    );
    expect(backupRuntime.restoreIdentityFromBackup).not.toHaveBeenCalled();
    expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument();
  });

  it('cloud restore stops with network-failed when the backup owner changes between probe and submit', async () => {
    let owner = 'OWNER_ONE';
    installTauri({
      discord_oauth_start: () => discordIdentity(DISCORD_A),
      freenet_identity_status: () => MISSING,
      'plugin:database|db_upsert_profile': () => null,
    });
    backupProbe.probeIdentityBackup.mockImplementation(async () => ({
      status: 'found' as const,
      state: { owner, blob: 'aGVsbG8=', version: 1 },
    }));
    render(<OnboardingApp onNavigate={vi.fn()} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    owner = 'OWNER_TWO';
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'my password' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error.mock.calls[0]?.[0]).toBe(
      'バックアップを確認できませんでした。接続を確認してもう一度お試しください。',
    );
    expect(backupRuntime.restoreIdentityFromBackup).not.toHaveBeenCalled();
    expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-step-account')).not.toBeInTheDocument();
  });

  it('shows distinct cloud-restore messages for wrong-password vs identity-exists vs network-failed in 3 locales', () => {
    for (const locale of ['ja', 'en', 'id'] as const) {
      const copy = getDictionary(locale).onboarding;
      expect(copy.identityUnlockFailed.length).toBeGreaterThan(0);
      expect(copy.identityExistsError.length).toBeGreaterThan(0);
      expect(copy.restoreNetworkFailed.length).toBeGreaterThan(0);
      expect(new Set([
        copy.identityUnlockFailed,
        copy.identityExistsError,
        copy.restoreNetworkFailed,
      ]).size).toBe(3);
    }
  });

  it('Android cold-start OAuth callback is registered on mount and reports OAUTH_SESSION_INTERRUPTED', async () => {
    installAndroidUserAgent();
    installTauri({
      discord_oauth_start: () => discordIdentity(DISCORD_A),
      freenet_identity_status: () => MISSING,
      freenet_identity_create: () => STATUS,
      'plugin:database|db_upsert_profile': () => null,
      discord_oauth_callback: () => {
        throw new Error('OAUTH_SESSION_INTERRUPTED');
      },
    });
    render(<OnboardingApp onNavigate={vi.fn()} />);

    await waitFor(() => expect(coreMock.addPluginListener).toHaveBeenCalledTimes(1));
    expect(coreMock.addPluginListener.mock.calls[0]?.[1]).toBe('discord-oauth-callback');
    const listener = coreMock.listeners[0];
    expect(listener).toBeDefined();

    await act(async () => {
      listener?.({ url: 'entei://oauth?code=stale' });
      await Promise.resolve();
    });

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error.mock.calls[0]?.[0]).toBe(
      'サインインが中断されました。もう一度ボタンを押してください。',
    );
    expect(coreMock.invoke).toHaveBeenCalledWith('discord_oauth_callback', {
      url: 'entei://oauth?code=stale',
    });
    for (const locale of ['ja', 'en', 'id'] as const) {
      expect(getDictionary(locale).onboarding.signInInterrupted.length).toBeGreaterThan(0);
    }

    // Pressing the sign-in button does not register a second listener.
    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    expect(coreMock.addPluginListener).toHaveBeenCalledTimes(1);
  });

  it('unregisters the Android persistent OAuth listener on unmount', async () => {
    installAndroidUserAgent();
    installTauri({ freenet_identity_status: () => MISSING });
    const { unmount } = render(<OnboardingApp onNavigate={vi.fn()} />);

    await waitFor(() => expect(coreMock.addPluginListener).toHaveBeenCalledTimes(1));
    expect(coreMock.unregister).not.toHaveBeenCalled();

    unmount();
    expect(coreMock.unregister).toHaveBeenCalledTimes(1);
  });
});
