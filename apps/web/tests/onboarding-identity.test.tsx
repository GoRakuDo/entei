/**
 * Onboarding — native Freenet identity wiring (docs §10.4 / §10.7 ①).
 * ---------------------------------------------------------------------------
 * On desktop Tauri the account/restore submit seals or unlocks the local
 * Freenet identity before navigating: `freenet_identity_create` on a new
 * account and `freenet_identity_unlock` on restore, both through the RAW
 * invoke (the password never reaches the trace journal). A failure shows a
 * toast and stays on the step. Android is Tauri too and runs the same native
 * identity wiring (the Android welcome shows the same Discord pill and runs the
 * same native OAuth flow); plain browsers keep the original mock advance entirely.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OnboardingApp } from '@/components/onboarding/OnboardingApp';
import {
  PROFILE_STORAGE_KEY,
  PROFILE_SYNC_STORAGE_KEY,
  hasUnpublishedLocalProfileChanges,
  readLocalProfile,
  setLocalProfileNameAndUsername,
} from '@/features/player/profile/profile-store';
import {
  IDENTITY_HANDLE_STORAGE_KEY,
  readIdentityHandle,
} from '@/features/timeline/freenet-identity-handle';
import { FREENET_HANDLE_MAX_BYTES, handleIsCanonical } from '@/features/timeline/freenet-handle';
import { DISCORD_USER_ID_STORAGE_KEY } from '@/features/onboarding/discord-user-id';
import { getTraceRecent, resetTraceState } from '@/features/trace/trace-logger';

const toast = vi.hoisted(() => ({
  error: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
}));
vi.mock('sonner', () => ({ toast }));

/**
 * The handle contract is reached through the handle runtime (`freenet-handle`
 * + the node WS client). Here it is scripted so the onboarding decisions can be
 * tested without a node: `fetchHandleOwnership` is the real taken check and
 * `claimFreenetHandle` the submit-time claim.
 */
const handleRuntime = vi.hoisted(() => ({
  fetchHandleOwnership: vi.fn(async (_handle: string) => null as
    | { owner: string; claimed: boolean }
    | null),
  claimFreenetHandle: vi.fn(async (handle: string) =>
    ({ status: 'claimed' as const, owner: 'OWNER', state: { handle } as never })),
}));
vi.mock('@/features/timeline/freenet-handle-runtime', () => ({
  fetchHandleOwnership: handleRuntime.fetchHandleOwnership,
  claimFreenetHandle: handleRuntime.claimFreenetHandle,
}));

/**
 * The identity backup runtime (Discord-keyed encrypted identity blob on
 * Freenet). Scripted here so onboarding's publish / restore decisions can be
 * tested without a node: `restoreIdentityFromBackup` is the cloud unlock and
 * `publishStoredIdentityBackup` is the after-create/unlock backup push.
 */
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

/**
 * The fresh-device backup probe (three-way: found / missing / failed). Scripted
 * here so the "Welcome back from the backup" vs "new account" vs "probe failed"
 * decisions can be tested without a node.
 */
const backupProbe = vi.hoisted(() => ({
  probeIdentityBackup: vi.fn(async (_discordId: string) =>
    ({ status: 'missing' as const }) as
      | { status: 'missing' }
      | { status: 'failed' }
      | {
          status: 'found';
          state: { owner: string; blob: string; version: number };
        },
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

/** No identity on disk yet: the sign-in auto-detects the new-account step. */
const MISSING = {
  exists: false,
  unlocked: false,
  authorId: null,
  pubkeyHex: null,
  profileContractId: null,
};

/** An identity on disk: the sign-in auto-detects the restore (password) step. */
const EXISTS = { ...STATUS, unlocked: false };

/**
 * Cached account profile row for STATUS.authorId: post-unlock hydration reads
 * the profile cache first, so the account values resolve without a node.
 */
const ACCOUNT_PROFILE_HANDLERS = {
  'plugin:database|db_get_freenet_profiles': () => [
    {
      authorId: STATUS.authorId,
      version: 1,
      handle: '@agent',
      displayName: 'Agent',
      bio: '',
      avatarMime: '',
      avatarBase64: '',
      fetchedAt: Date.now(),
    },
  ],
  'plugin:database|db_get_freenet_profile_avatars': () => [],
  'plugin:database|db_upsert_profile': () => null,
};

const CREATE_FAILED = 'Freenet ID の作成に失敗しました。もう一度お試しください。';
const UNLOCK_FAILED =
  'Freenet ID のロック解除に失敗しました。パスワードを確認してください。';

/** The reply shape `discord_oauth_start` returns; the account step is reachable
 *  in Tauri only through the (real) Discord sign-in, so the fake answers it. */
const DISCORD_IDENTITY = {
  id: '80351110224678912',
  username: 'agent',
  globalName: 'Agent',
  avatarPath: '',
};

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
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke };
  return { calls, invoke };
}

function removeTauri() {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
}

function installAndroidUserAgent() {
  Object.defineProperty(window.navigator, 'userAgent', {
    configurable: true,
    value: 'Mozilla/5.0 (Linux; Android 11; Entei) AppleWebKit/537.36',
  });
}

function removeAndroidUserAgent() {
  delete (window.navigator as unknown as Record<string, unknown>).userAgent;
}

function submitAccountForm(password: string, username = 'agent') {
  fireEvent.change(screen.getByLabelText('ユーザー名'), { target: { value: username } });
  fireEvent.change(screen.getByLabelText('パスワード'), { target: { value: password } });
  fireEvent.click(screen.getByTestId('onboarding-submit-account'));
}

beforeEach(() => {
  document.documentElement.lang = 'ja';
  window.history.replaceState({}, '', '/onboarding/');
  // Default handle runtime: nothing claimed anywhere, claim succeeds.
  handleRuntime.fetchHandleOwnership.mockImplementation(async () => null);
  handleRuntime.claimFreenetHandle.mockImplementation(async (handle: string) => ({
    status: 'claimed' as const,
    owner: 'OWNER',
    state: { handle } as never,
  }));
  // Default backup probe: no backup stored, publish reports published.
  backupProbe.probeIdentityBackup.mockImplementation(async () => ({ status: 'missing' as const }));
  backupRuntime.publishStoredIdentityBackup.mockImplementation(async () => ({
    status: 'published' as const,
    owner: 'OWNER',
    version: 1,
  }));
  backupRuntime.restoreIdentityFromBackup.mockImplementation(async () => ({
    status: 'restored' as const,
    owner: 'OWNER',
  }));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  handleRuntime.fetchHandleOwnership.mockReset();
  handleRuntime.claimFreenetHandle.mockReset();
  backupProbe.probeIdentityBackup.mockReset();
  backupRuntime.publishStoredIdentityBackup.mockReset();
  backupRuntime.restoreIdentityFromBackup.mockReset();
  localStorage.removeItem(IDENTITY_HANDLE_STORAGE_KEY);
  localStorage.removeItem(PROFILE_STORAGE_KEY);
  localStorage.removeItem(PROFILE_SYNC_STORAGE_KEY);
  localStorage.removeItem(DISCORD_USER_ID_STORAGE_KEY);
  resetTraceState();
  removeTauri();
  removeAndroidUserAgent();
  document.documentElement.lang = '';
});

describe('onboarding identity (desktop Tauri)', () => {
  it('creates the identity before navigating home', async () => {
    const { calls } = installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
      freenet_identity_create: () => STATUS,
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    // welcome → account through the native Discord sign-in
    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    submitAccountForm('correct horse battery');

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(calls).toContainEqual({
      command: 'freenet_identity_create',
      args: { password: 'correct horse battery' },
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('shows a toast and stays on the step when creation fails', async () => {
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
      freenet_identity_create: () => {
        throw new Error('identity already exists');
      },
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    submitAccountForm('correct horse battery');

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error.mock.calls[0]?.[0]).toBe(CREATE_FAILED);
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument();
  });

  it('auto-opens the restore step and unlocks the identity after Discord sign-in', async () => {
    // No `?mode=restore`: the existing identity on disk is what routes the
    // signed-in reader to the password-only "Welcome back" step.
    const { calls } = installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => EXISTS,
      freenet_identity_unlock: () => STATUS,
      ...ACCOUNT_PROFILE_HANDLERS,
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    expect(screen.queryByTestId('onboarding-step-account')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'my password' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(calls).toContainEqual({
      command: 'freenet_identity_unlock',
      args: { password: 'my password' },
    });
    expect(calls.filter((call) => call.command === 'freenet_identity_create')).toHaveLength(0);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('unlocks the existing identity on restore', async () => {
    window.history.replaceState({}, '', '/onboarding/?mode=restore');
    const { calls } = installTauri({
      freenet_identity_unlock: () => STATUS,
      ...ACCOUNT_PROFILE_HANDLERS,
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    // In restore mode the Discord pill leads straight to the password step.
    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'my password' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(calls).toContainEqual({
      command: 'freenet_identity_unlock',
      args: { password: 'my password' },
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('shows a toast and stays on restore when the password is wrong', async () => {
    window.history.replaceState({}, '', '/onboarding/?mode=restore');
    installTauri({
      freenet_identity_unlock: () => {
        throw new Error('wrong password');
      },
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'wrong password' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error.mock.calls[0]?.[0]).toBe(UNLOCK_FAILED);
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument();
  });

  it('turns the password label red when the unlock fails', async () => {
    window.history.replaceState({}, '', '/onboarding/?mode=restore');
    installTauri({
      freenet_identity_unlock: () => {
        throw new Error('wrong password');
      },
    });
    render(<OnboardingApp onNavigate={vi.fn()} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'wrong password' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    await waitFor(() =>
      expect(screen.getByLabelText('パスワードが違います')).toBeInTheDocument(),
    );
  });

  it('a second press while unlocking is in flight does not navigate home', async () => {
    window.history.replaceState({}, '', '/onboarding/?mode=restore');
    const gate: { release?: () => void } = {};
    const { calls } = installTauri({
      freenet_identity_unlock: () =>
        new Promise((resolve) => {
          gate.release = () => resolve(STATUS);
        }),
      ...ACCOUNT_PROFILE_HANDLERS,
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'my password' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));
    await waitFor(() =>
      expect(
        calls.filter((call) => call.command === 'freenet_identity_unlock'),
      ).toHaveLength(1),
    );
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    // The duplicate press must not fall through to the mock finish.
    expect(navigate).not.toHaveBeenCalled();
    expect(
      calls.filter((call) => call.command === 'freenet_identity_unlock'),
    ).toHaveLength(1);

    gate.release?.();
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
  });

  it('creates the identity on Android too, same as desktop', async () => {
    installAndroidUserAgent();
    const { calls } = installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
      freenet_identity_create: () => STATUS,
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    // Android shows the same Discord pill and runs the same native OAuth flow;
    // the identity submit right after is the real command.
    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    submitAccountForm('correct horse battery');

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(calls).toContainEqual({
      command: 'freenet_identity_create',
      args: { password: 'correct horse battery' },
    });
    // The same Discord OAuth command runs on Android.
    expect(calls.filter((call) => call.command === 'discord_oauth_start')).toHaveLength(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('saves the chosen name and username to the profile BEFORE creating the identity', async () => {
    const order: string[] = [];
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
      'plugin:database|db_upsert_profile': () => {
        order.push('profile');
        return null;
      },
      freenet_identity_create: () => {
        order.push('identity');
        return STATUS;
      },
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('ユーザー名'), { target: { value: 'agent' } });
    fireEvent.change(screen.getByLabelText('ニックネーム'), { target: { value: 'Agen San' } });
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(order).toEqual(['profile', 'identity']);
    // The saved profile carries the chosen name AND username, and the handle
    // pinned to the new identity is the username (`@agent`), not the
    // name-derived slug (`@agen_san`).
    expect(readLocalProfile().name).toBe('Agen San');
    expect(readLocalProfile().username).toBe('agent');
    expect(readIdentityHandle(STATUS.authorId)).toBe('@agent');
  });

  it('saves the typed username as the handle instead of deriving it from the display name', async () => {
    const { calls } = installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
      'plugin:database|db_upsert_profile': () => null,
      freenet_identity_create: () => STATUS,
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('ニックネーム'), {
      target: { value: 'Yoshia Kefasu' },
    });
    fireEvent.change(screen.getByLabelText('ユーザー名'), { target: { value: 'yosiakefas' } });
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    const saved = readLocalProfile();
    expect(saved.name).toBe('Yoshia Kefasu');
    expect(saved.username).toBe('yosiakefas');
    expect(readIdentityHandle(STATUS.authorId)).toBe('@yosiakefas');
    const upsert = calls
      .filter((call) => call.command === 'plugin:database|db_upsert_profile')
      .at(-1);
    expect(upsert?.args.profile).toMatchObject({
      handle: '@yosiakefas',
      displayName: 'Yoshia Kefasu',
    });
  });

  it('keeps the existing profile username on restore', async () => {
    setLocalProfileNameAndUsername('Existing Name', 'chosen_handle');
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => EXISTS,
      'plugin:database|db_upsert_profile': () => null,
      freenet_identity_unlock: () => STATUS,
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'my password' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    const saved = readLocalProfile();
    expect(saved.name).toBe('Existing Name');
    expect(saved.username).toBe('chosen_handle');
  });

  it('blocks the submit and shows a red nickname label when the display name is emptied', async () => {
    // A new account must have a chosen display name: an empty name is refused
    // instead of falling back to a random placeholder / the username.
    const { calls } = installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
      'plugin:database|db_upsert_profile': () => null,
      freenet_identity_create: () => STATUS,
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    // The Discord reply pre-fills the nickname, so clear it first.
    fireEvent.change(screen.getByLabelText('ニックネーム'), { target: { value: '   ' } });
    fireEvent.change(screen.getByLabelText('ユーザー名'), { target: { value: 'Kitsune X' } });
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() =>
      expect(screen.getByLabelText('ニックネームを入力してください')).toBeInTheDocument(),
    );
    expect(navigate).not.toHaveBeenCalled();
    expect(calls.filter((call) => call.command === 'freenet_identity_create')).toHaveLength(0);
    expect(calls.filter((call) => call.command.includes('db_upsert_profile'))).toHaveLength(0);
    expect(readIdentityHandle(STATUS.authorId)).toBeNull();
  });

  it('replaces a legacy random local profile with the account profile after unlocking', async () => {
    // The local device still has a legacy Kitsune-XXXX profile (or any stale
    // value); unlocking mirrors the ACCOUNT profile into the local cache.
    setLocalProfileNameAndUsername('Kitsune-LJSV', 'kitsune_ljsv');
    // Simulate an already-synced legacy cache (no unpublished local edits).
    localStorage.removeItem(PROFILE_SYNC_STORAGE_KEY);
    const { calls } = installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => EXISTS,
      freenet_identity_unlock: () => STATUS,
      'plugin:database|db_get_freenet_profiles': () => [
        {
          authorId: STATUS.authorId,
          version: 2,
          handle: '@yosiakefas',
          displayName: 'Yosia',
          fetchedAt: Date.now(),
        },
      ],
      'plugin:database|db_get_freenet_profile_avatars': () => [
        {
          authorId: STATUS.authorId,
          version: 2,
          avatarMime: 'image/png',
          avatarBase64: 'AAAA',
        },
      ],
      'plugin:database|db_upsert_profile': () => null,
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'my password' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    await waitFor(() => {
      const saved = readLocalProfile();
      expect(saved.name).toBe('Yosia');
      expect(saved.username).toBe('yosiakefas');
      expect(saved.avatar).toBe('data:image/png;base64,AAAA');
    });
    expect(navigate).toHaveBeenCalledWith('/');
    expect(calls).toContainEqual({
      command: 'plugin:database|db_get_freenet_profiles',
      args: { authorIds: [STATUS.authorId] },
    });
  });

  it('overwrites an existing local name with the account profile on unlock (account is the source of truth)', async () => {
    setLocalProfileNameAndUsername('Old Local Name', 'old_local');
    localStorage.removeItem(PROFILE_SYNC_STORAGE_KEY);
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => EXISTS,
      freenet_identity_unlock: () => STATUS,
      'plugin:database|db_get_freenet_profiles': () => [
        {
          authorId: STATUS.authorId,
          version: 3,
          handle: '@yosiakefas',
          displayName: 'Yosia',
          fetchedAt: Date.now(),
        },
      ],
      'plugin:database|db_get_freenet_profile_avatars': () => [],
      'plugin:database|db_upsert_profile': () => null,
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'my password' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    await waitFor(() => expect(readLocalProfile().name).toBe('Yosia'));
    expect(readLocalProfile().username).toBe('yosiakefas');
    expect(navigate).toHaveBeenCalledWith('/');
  });

  it('hydrates the local profile from the account after a cloud backup restore', async () => {
    // Fresh device (device B): no local profile yet; restoring the identity
    // backup mirrors the SAME display_name / @username / avatar as device A.
    let restored = false;
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => (restored ? STATUS : MISSING),
      'plugin:database|db_get_freenet_profiles': () => [
        {
          authorId: STATUS.authorId,
          version: 4,
          handle: '@yosiakefas',
          displayName: 'Yosia',
          fetchedAt: Date.now(),
        },
      ],
      'plugin:database|db_get_freenet_profile_avatars': () => [
        {
          authorId: STATUS.authorId,
          version: 4,
          avatarMime: 'image/png',
          avatarBase64: 'AAAA',
        },
      ],
      'plugin:database|db_upsert_profile': () => null,
    });
    backupProbe.probeIdentityBackup.mockImplementation(async () => ({
      status: 'found' as const,
      state: { owner: 'OWNER', blob: 'aGVsbG8=', version: 1 },
    }));
    backupRuntime.restoreIdentityFromBackup.mockImplementation(async () => {
      restored = true;
      return { status: 'restored' as const, owner: 'OWNER' };
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'my password' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    await waitFor(() => {
      const saved = readLocalProfile();
      expect(saved.name).toBe('Yosia');
      expect(saved.username).toBe('yosiakefas');
      expect(saved.avatar).toBe('data:image/png;base64,AAAA');
      expect(saved.name.startsWith('Kitsune')).toBe(false);
    });
    expect(navigate).toHaveBeenCalledWith('/');
  });

  it('publishes the chosen account profile to Freenet when a new account is created', async () => {
    const profilePublishes: Array<Record<string, unknown>> = [];
    let created = false;
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      // Before creation there is no identity; after it the status reports the
      // identity + profile contract.
      freenet_identity_status: () =>
        created ? { ...STATUS, profileContractId: 'invalid-contract-id' } : MISSING,
      'plugin:database|db_upsert_profile': () => null,
      freenet_identity_create: () => {
        created = true;
        return STATUS;
      },
      freenet_profile_publish: (input) => {
        profilePublishes.push(input);
        return {
          version: input.version,
          handle: input.handle,
          display_name: input.displayName,
          bio: input.bio,
          avatar: input.avatar,
          avatar_mime: input.avatarMime,
          updated_at: input.updatedAt,
          pubkey: 'aa'.repeat(38),
          sig: 'bb'.repeat(70),
        };
      },
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('ニックネーム'), {
      target: { value: 'Yoshia Kefasu' },
    });
    fireEvent.change(screen.getByLabelText('ユーザー名'), {
      target: { value: 'yosiakefas' },
    });
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(profilePublishes).toHaveLength(1);
    expect(profilePublishes[0]).toMatchObject({
      handle: '@yosiakefas',
      displayName: 'Yoshia Kefasu',
    });
  });

  /* -------------------------------------------------------------------- */
  /* Handle claim (docs §10.13)                                            */
  /* -------------------------------------------------------------------- */

  it('blocks a username that a real claim says is taken, before anything is written', async () => {
    const { calls } = installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
      freenet_identity_create: () => STATUS,
    });
    // Another identity actively holds `yosiakefas`.
    handleRuntime.fetchHandleOwnership.mockImplementation(async () => ({
      owner: 'SOMEONE_ELSE',
      claimed: true,
    }));
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    const before = readLocalProfile();
    const writesBefore = calls.filter((call) =>
      call.command.includes('db_upsert_profile'),
    ).length;
    fireEvent.change(screen.getByLabelText('ニックネーム'), { target: { value: 'Taken Name' } });
    fireEvent.change(screen.getByLabelText('ユーザー名'), {
      target: { value: 'Yosiakefas' },
    });
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() =>
      expect(screen.getByLabelText('ユーザー名は既に使用されています')).toBeInTheDocument(),
    );
    // The check used the NORMALIZED handle (lowercase, no `@`).
    expect(handleRuntime.fetchHandleOwnership).toHaveBeenCalledWith('yosiakefas');
    // Nothing at all was written and nobody moved on: no profile row, no
    // avatar write, no identity file, no claim. The pre-check runs BEFORE the
    // profile write on purpose.
    const writesAfter = calls.filter((call) => call.command.includes('db_upsert_profile')).length;
    expect(writesAfter).toBe(writesBefore);
    expect(readLocalProfile()).toEqual(before);
    expect(calls.filter((call) => call.command === 'freenet_identity_create')).toHaveLength(0);
    expect(handleRuntime.claimFreenetHandle).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('claims the username after creating the identity and then navigates', async () => {
    const order: string[] = [];
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
      'plugin:database|db_upsert_profile': () => {
        order.push('profile');
        return null;
      },
      freenet_identity_create: () => {
        order.push('identity');
        return STATUS;
      },
    });
    handleRuntime.claimFreenetHandle.mockImplementation(async (handle: string) => {
      order.push(`claim:${handle}`);
      return { status: 'claimed' as const, owner: 'OWNER', state: { handle } as never };
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('ユーザー名'), { target: { value: 'agent' } });
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    // profile → identity → claim: the claim needs the seed the identity just made.
    expect(order).toEqual(['profile', 'identity', 'claim:agent']);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('blocks the reader when the claim race is lost (taken reported at claim time)', async () => {
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
      'plugin:database|db_upsert_profile': () => null,
      freenet_identity_create: () => STATUS,
    });
    // The pre-check saw it free; someone claimed it before our update landed.
    handleRuntime.claimFreenetHandle.mockImplementation(async () => ({
      status: 'taken' as const,
      owner: 'SOMEONE_ELSE',
    }));
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('ユーザー名'), { target: { value: 'agent' } });
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() =>
      expect(screen.getByLabelText('ユーザー名は既に使用されています')).toBeInTheDocument(),
    );
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument();
  });

  it('fails soft when the node cannot be reached: the submit still completes', async () => {
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
      'plugin:database|db_upsert_profile': () => null,
      freenet_identity_create: () => STATUS,
    });
    // Offline node: the taken read returns null and the claim cannot land.
    handleRuntime.claimFreenetHandle.mockImplementation(async () => ({
      status: 'failed' as const,
      reason: 'put-failed',
    }));
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('ユーザー名'), { target: { value: 'agent' } });
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('claims the name-derived handle when the username field is left empty', async () => {
    // A reader who types no username still posts under a derived `@handle`, so
    // THAT handle must be claimed — otherwise it would stay unclaimed for
    // anyone else to take first (one handle per person would be broken).
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
      'plugin:database|db_upsert_profile': () => null,
      freenet_identity_create: () => STATUS,
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('ニックネーム'), { target: { value: 'Kitsune' } });
    fireEvent.change(screen.getByLabelText('ユーザー名'), { target: { value: '   ' } });
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    // The saved/pinned handle and the claimed handle are the same value.
    expect(readLocalProfile().username).toBe('kitsune');
    expect(readIdentityHandle(STATUS.authorId)).toBe('@kitsune');
    expect(handleRuntime.fetchHandleOwnership).toHaveBeenCalledWith('kitsune');
    expect(handleRuntime.claimFreenetHandle).toHaveBeenCalledWith('kitsune');
  });

  it('canonicalises a Japanese-only display name so the claim still happens', async () => {
    // `deriveProfileUsername` keeps `\p{L}`: a Japanese nickname derives
    // `テスト`, which is NOT a canonical handle (ASCII only). Claiming that
    // would have been refused silently (`failed/non-canonical`), leaving the
    // handle they post under unclaimed. The fallback must be canonical and the
    // SAME value must be saved, pinned and claimed.
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
      'plugin:database|db_upsert_profile': () => null,
      freenet_identity_create: () => STATUS,
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('ニックネーム'), { target: { value: 'テスト' } });
    fireEvent.change(screen.getByLabelText('ユーザー名'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    const saved = readLocalProfile();
    expect(saved.name).toBe('テスト');
    // A canonical handle that the contract will accept, not `テスト`.
    expect(handleIsCanonical(saved.username)).toBe(true);
    expect(saved.username).toMatch(/^entei_[a-z0-9]{4}$/);
    // Saved, pinned, pre-checked and claimed are all the same value.
    expect(readIdentityHandle(STATUS.authorId)).toBe(`@${saved.username}`);
    expect(handleRuntime.fetchHandleOwnership).toHaveBeenCalledWith(saved.username);
    expect(handleRuntime.claimFreenetHandle).toHaveBeenCalledWith(saved.username);
    // The canonicalisation is traced, never silent.
    const entry = getTraceRecent().find(
      (record) => record.event === 'onboarding_handle_canonicalized',
    );
    expect(entry?.area).toBe('handle');
    expect(entry?.data?.raw).toBe('テスト');
    expect(entry?.data?.handle).toBe(saved.username);
  });

  it('truncates an over-long display-name handle to the contract cap', async () => {
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
      'plugin:database|db_upsert_profile': () => null,
      freenet_identity_create: () => STATUS,
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('ニックネーム'), {
      target: { value: 'K'.repeat(80) },
    });
    fireEvent.change(screen.getByLabelText('ユーザー名'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    const saved = readLocalProfile();
    expect(saved.username.length).toBe(FREENET_HANDLE_MAX_BYTES);
    expect(handleIsCanonical(saved.username)).toBe(true);
    expect(handleRuntime.claimFreenetHandle).toHaveBeenCalledWith(saved.username);
    expect(readIdentityHandle(STATUS.authorId)).toBe(`@${saved.username}`);
    const entry = getTraceRecent().find(
      (record) => record.event === 'onboarding_handle_canonicalized',
    );
    expect(entry?.data?.truncated).toBe(true);
  });

  /* -------------------------------------------------------------------- */
  /* Identity backup (Discord-keyed encrypted identity blob)               */
  /* -------------------------------------------------------------------- */

  it('remembers the Discord id and publishes the backup after creating the identity', async () => {
    const order: string[] = [];
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
      'plugin:database|db_upsert_profile': () => null,
      freenet_identity_create: () => {
        order.push('identity');
        return STATUS;
      },
    });
    backupRuntime.publishStoredIdentityBackup.mockImplementation(async () => {
      order.push('publish');
      return { status: 'published' as const, owner: 'OWNER', version: 1 };
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    submitAccountForm('correct horse battery');

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(localStorage.getItem(DISCORD_USER_ID_STORAGE_KEY)).toBe(DISCORD_IDENTITY.id);
    expect(order).toEqual(['identity', 'publish']);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('publishes the backup after unlocking an existing local identity', async () => {
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => EXISTS,
      freenet_identity_unlock: () => STATUS,
      ...ACCOUNT_PROFILE_HANDLERS,
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'my password' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(backupRuntime.publishStoredIdentityBackup).toHaveBeenCalledTimes(1);
  });

  it('leaves for Home without waiting on a backup publish that never answers', async () => {
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => EXISTS,
      freenet_identity_unlock: () => STATUS,
      ...ACCOUNT_PROFILE_HANDLERS,
    });
    // A node that accepts the publish and never answers it.
    backupRuntime.publishStoredIdentityBackup.mockImplementation(
      () => new Promise(() => {}) as never,
    );
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'my password' },
    });
    const startedAt = Date.now();
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(backupRuntime.publishStoredIdentityBackup).toHaveBeenCalledTimes(1);
  });

  it('stays on the processing indicator while the backup probe is pending (no fixed deadline)', async () => {
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
    });
    // A slow link: the fresh-device backup lookup has not answered yet.
    backupProbe.probeIdentityBackup.mockImplementation(
      () => new Promise(() => {}) as never,
    );
    render(<OnboardingApp onNavigate={vi.fn()} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    // Before a full second the pill is unchanged (no flash for a fast probe).
    await waitFor(() => expect(backupProbe.probeIdentityBackup).toHaveBeenCalled());
    expect(screen.queryByTestId('onboarding-account-processing')).not.toBeInTheDocument();
    expect(screen.getByTestId('onboarding-step-welcome')).toBeInTheDocument();

    // Past the 1 s delay the pill is replaced for as long as the probe runs.
    const processing = await screen.findByTestId(
      'onboarding-account-processing',
      {},
      { timeout: 2000 },
    );
    expect(processing).toHaveTextContent('アカウント処理中…');
    expect(processing).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByTestId('onboarding-step-welcome')).toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-step-account')).not.toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-step-restore')).not.toBeInTheDocument();

    // No screen-side timeout: a stuck probe keeps waiting instead of falling
    // back to the new-account form after some fixed number of seconds.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(screen.getByTestId('onboarding-account-processing')).toBeInTheDocument();
    expect(screen.getByTestId('onboarding-step-welcome')).toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-step-account')).not.toBeInTheDocument();
  });

  it('shows no processing indicator when the backup probe settles inside one second', async () => {
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
    });
    backupProbe.probeIdentityBackup.mockImplementation(async () => ({
      status: 'found' as const,
      state: { owner: 'OWNER', blob: 'aGVsbG8=', version: 1 },
    }));
    render(<OnboardingApp onNavigate={vi.fn()} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    expect(await screen.findByTestId('onboarding-step-restore')).toBeInTheDocument();
    // The 1 s indicator timer was cancelled by the fast answer: even after it
    // would have fired, the indicator never appears.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1100));
    });
    expect(screen.queryByTestId('onboarding-account-processing')).not.toBeInTheDocument();
    expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument();
  });

  it('opens the new-account form as soon as the backup probe reports no backup', async () => {
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
    });
    let resolveBackup: (value: { status: 'missing' }) => void = () => {};
    backupProbe.probeIdentityBackup.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveBackup = resolve;
        }) as never,
    );
    render(<OnboardingApp onNavigate={vi.fn()} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() => expect(backupProbe.probeIdentityBackup).toHaveBeenCalled());
    await act(async () => {
      resolveBackup({ status: 'missing' });
    });

    expect(await screen.findByTestId('onboarding-step-account')).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1100));
    });
    expect(screen.queryByTestId('onboarding-account-processing')).not.toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-step-restore')).not.toBeInTheDocument();
  });

  it('offers retry / continue without backup when the backup probe fails instead of assuming no backup', async () => {
    const { calls } = installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
      freenet_identity_create: () => STATUS,
    });
    backupProbe.probeIdentityBackup.mockImplementation(async () => ({
      status: 'failed' as const,
    }));
    render(<OnboardingApp onNavigate={vi.fn()} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    // A transient failure must NOT open the new-account form (that would let a
    // second identity be created for a Discord id that has a backup).
    expect(await screen.findByTestId('onboarding-step-backup-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-step-account')).not.toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-step-restore')).not.toBeInTheDocument();
    expect(calls.filter((call) => call.command === 'freenet_identity_create')).toHaveLength(0);

    // Retry re-runs the probe and lands on the restore step once it succeeds.
    backupProbe.probeIdentityBackup.mockImplementation(async () => ({
      status: 'found' as const,
      state: { owner: 'OWNER', blob: 'aGVsbG8=', version: 1 },
    }));
    fireEvent.click(screen.getByTestId('onboarding-backup-retry'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    expect(backupProbe.probeIdentityBackup).toHaveBeenCalledTimes(2);
    expect(backupProbe.probeIdentityBackup).toHaveBeenLastCalledWith(DISCORD_IDENTITY.id);
  });

  it('lets the reader continue to the new-account form explicitly after a backup probe failure', async () => {
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
    });
    backupProbe.probeIdentityBackup.mockImplementation(async () => ({
      status: 'failed' as const,
    }));
    render(<OnboardingApp onNavigate={vi.fn()} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    expect(await screen.findByTestId('onboarding-step-backup-failed')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('onboarding-backup-continue'));
    expect(await screen.findByTestId('onboarding-step-account')).toBeInTheDocument();
    // The same Discord profile seeds the account form.
    expect(screen.getByLabelText('ニックネーム')).toHaveValue('Agent');
    expect(backupProbe.probeIdentityBackup).toHaveBeenCalledTimes(1);
  });

  it('shows the processing indicator once the probe passes one second, then flips to restore when a backup arrives', async () => {
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
    });
    let resolveBackup: (
      value:
        | { status: 'found'; state: { owner: string; blob: string; version: number } }
        | { status: 'missing' }
        | { status: 'failed' },
    ) => void = () => {};
    backupProbe.probeIdentityBackup.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveBackup = resolve;
        }) as never,
    );
    render(<OnboardingApp onNavigate={vi.fn()} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    const processing = await screen.findByTestId(
      'onboarding-account-processing',
      {},
      { timeout: 2000 },
    );
    expect(processing).toHaveTextContent('アカウント処理中…');
    expect(processing).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByTestId('onboarding-step-account')).not.toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-step-restore')).not.toBeInTheDocument();

    await act(async () => {
      resolveBackup({
        status: 'found',
        state: { owner: 'OWNER', blob: 'aGVsbG8=', version: 1 },
      });
    });

    expect(await screen.findByTestId('onboarding-step-restore')).toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-account-processing')).not.toBeInTheDocument();
  });

  it('skips the processing indicator when an identity already exists on the device', async () => {
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => EXISTS,
    });
    render(<OnboardingApp onNavigate={vi.fn()} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    expect(screen.queryByTestId('onboarding-account-processing')).not.toBeInTheDocument();
    expect(backupProbe.probeIdentityBackup).not.toHaveBeenCalled();
  });

  it('opens the password step from a Discord-keyed backup on a fresh device and restores it', async () => {
    let restored = false;
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => (restored ? STATUS : MISSING),
      ...ACCOUNT_PROFILE_HANDLERS,
    });
    backupProbe.probeIdentityBackup.mockImplementation(async () => ({
      status: 'found' as const,
      state: { owner: 'OWNER', blob: 'aGVsbG8=', version: 1 },
    }));
    backupRuntime.restoreIdentityFromBackup.mockImplementation(async () => {
      restored = true;
      return { status: 'restored' as const, owner: 'OWNER' };
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    expect(backupProbe.probeIdentityBackup).toHaveBeenCalledWith(DISCORD_IDENTITY.id);
    expect(screen.queryByTestId('onboarding-step-account')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'my password' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(backupRuntime.restoreIdentityFromBackup).toHaveBeenCalledWith(
      DISCORD_IDENTITY.id,
      'my password',
    );
    // The cloud restore does not try to unlock a local file (there is none).
    expect(backupRuntime.publishStoredIdentityBackup).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('keeps the new-account form when no backup exists for the Discord id', async () => {
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
      'plugin:database|db_upsert_profile': () => null,
      freenet_identity_create: () => STATUS,
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    expect(backupProbe.probeIdentityBackup).toHaveBeenCalledWith(DISCORD_IDENTITY.id);
    expect(screen.queryByTestId('onboarding-step-restore')).not.toBeInTheDocument();
    submitAccountForm('correct horse battery');
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
  });

  it('shows the unlock toast and stays on the step when the backup password is wrong', async () => {
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
    });
    backupProbe.probeIdentityBackup.mockImplementation(async () => ({
      status: 'found' as const,
      state: { owner: 'OWNER', blob: 'aGVsbG8=', version: 1 },
    }));
    backupRuntime.restoreIdentityFromBackup.mockImplementation(async () => ({
      status: 'failed' as const,
      reason: 'import-failed',
    }));
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'wrong password' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error.mock.calls[0]?.[0]).toBe(UNLOCK_FAILED);
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument();
  });

  it('falls back to the new-account form when the backup disappears before submit', async () => {
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
      'plugin:database|db_upsert_profile': () => null,
      freenet_identity_create: () => STATUS,
    });
    backupProbe.probeIdentityBackup.mockImplementation(async () => ({
      status: 'found' as const,
      state: { owner: 'OWNER', blob: 'aGVsbG8=', version: 1 },
    }));
    backupRuntime.restoreIdentityFromBackup.mockImplementation(async () => ({
      status: 'missing' as const,
    }));
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'my password' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    expect(navigate).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    // The same Discord profile seeds the account form.
    expect(screen.getByLabelText('ニックネーム')).toHaveValue('Agent');
  });
  /* -------------------------------------------------------------------- */
  /* Regression guards (audit: sync holes)                                 */
  /* -------------------------------------------------------------------- */

  it('refuses a legacy placeholder display name: no identity, pin or claim is written', async () => {
    const { calls } = installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
      freenet_identity_create: () => STATUS,
      ...ACCOUNT_PROFILE_HANDLERS,
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('ニックネーム'), {
      target: { value: 'Kitsune-AB12' },
    });
    fireEvent.change(screen.getByLabelText('ユーザー名'), { target: { value: 'agent' } });
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() =>
      expect(screen.getByLabelText('ニックネームを入力してください')).toBeInTheDocument(),
    );
    expect(navigate).not.toHaveBeenCalled();
    expect(calls.filter((call) => call.command === 'freenet_identity_create')).toHaveLength(0);
    expect(handleRuntime.fetchHandleOwnership).not.toHaveBeenCalled();
    expect(handleRuntime.claimFreenetHandle).not.toHaveBeenCalled();
    expect(readIdentityHandle(STATUS.authorId)).toBeNull();
  });

  it('reuses the identity created by a failed taken attempt when the reader retries with another handle', async () => {
    let created = false;
    const profileUpserts: Array<Record<string, unknown>> = [];
    const { calls } = installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => (created ? STATUS : MISSING),
      freenet_identity_create: () => {
        created = true;
        return STATUS;
      },
      ...ACCOUNT_PROFILE_HANDLERS,
      'plugin:database|db_upsert_profile': (args) => {
        profileUpserts.push(args.profile as Record<string, unknown>);
        return null;
      },
    });
    let attempt = 0;
    handleRuntime.claimFreenetHandle.mockImplementation(async (handle: string) => {
      attempt += 1;
      if (attempt === 1) {
        return { status: 'taken' as const, owner: 'SOMEONE_ELSE' };
      }
      return { status: 'claimed' as const, owner: 'OWNER', state: { handle } as never };
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('ニックネーム'), { target: { value: 'Agent' } });
    fireEvent.change(screen.getByLabelText('ユーザー名'), { target: { value: 'agent' } });
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() =>
      expect(screen.getByLabelText('ユーザー名は既に使用されています')).toBeInTheDocument(),
    );
    expect(navigate).not.toHaveBeenCalled();
    // Rolled back through `restoreLocalProfile`: the lost handle is NOT pinned,
    // the local profile holds the initial (empty) state, and the durable SQLite
    // row was restored too — so `loadLocalProfile` next launch cannot revive
    // the taken handle.
    expect(readIdentityHandle(STATUS.authorId)).toBeNull();
    expect(readLocalProfile().username).not.toBe('agent');
    expect(readLocalProfile().name).toBe('');
    const lastUpsert = profileUpserts.at(-1);
    expect(lastUpsert?.handle).not.toBe('@agent');
    expect(lastUpsert?.displayName).toBe('');
    // The dirty marker is back to what it was before the attempt (initial state).
    expect(hasUnpublishedLocalProfileChanges()).toBe(false);

    // Retry with another handle: the identity already exists and must be
    // reused (a second create would be refused by Rust and trap the reader).
    // The label now shows the taken error, so target the field by id.
    fireEvent.change(screen.getByLabelText('ユーザー名は既に使用されています'), {
      target: { value: 'agent2' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(calls.filter((call) => call.command === 'freenet_identity_create')).toHaveLength(1);
    expect(handleRuntime.claimFreenetHandle).toHaveBeenLastCalledWith('agent2');
    expect(readIdentityHandle(STATUS.authorId)).toBe('@agent2');
    expect(readLocalProfile().username).toBe('agent2');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('stays on restore when the account profile cannot be mirrored on a fresh device, and succeeds on retry', async () => {
    let restored = false;
    let profileAvailable = false;
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => (restored ? STATUS : MISSING),
      'plugin:database|db_get_freenet_profiles': () =>
        profileAvailable
          ? [
              {
                authorId: STATUS.authorId,
                version: 2,
                handle: '@yosiakefas',
                displayName: 'Yosia',
                bio: '',
                avatarMime: '',
                avatarBase64: '',
                fetchedAt: Date.now(),
              },
            ]
          : [],
      'plugin:database|db_get_freenet_profile_avatars': () => [],
      'plugin:database|db_upsert_profile': () => null,
    });
    backupProbe.probeIdentityBackup.mockImplementation(async () => ({
      status: 'found' as const,
      state: { owner: 'OWNER', blob: 'aGVsbG8=', version: 1 },
    }));
    backupRuntime.restoreIdentityFromBackup.mockImplementation(async () => {
      restored = true;
      return { status: 'restored' as const, owner: STATUS.authorId };
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'my password' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    // The profile mirror failed: do NOT land on Home with empty values.
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error.mock.calls[0]?.[0]).toBe(
      'アカウント情報を取得できませんでした。接続を確認してもう一度お試しください。',
    );
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument();

    // Retry after the profile becomes reachable: the already-restored identity
    // is reused (no second backup import) and Home is reached with the values.
    profileAvailable = true;
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(backupRuntime.restoreIdentityFromBackup).toHaveBeenCalledTimes(1);
    expect(readLocalProfile().name).toBe('Yosia');
    expect(readLocalProfile().username).toBe('yosiakefas');
  });

  it('finishes onboarding even when the profile publish to Freenet never answers', async () => {
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
      'plugin:database|db_upsert_profile': () => null,
      freenet_identity_create: () => STATUS,
      // A silent node: the profile PUT never answers.
      freenet_profile_publish: () => new Promise(() => {}) as never,
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('ニックネーム'), { target: { value: 'Yosia' } });
    fireEvent.change(screen.getByLabelText('ユーザー名'), { target: { value: 'yosia' } });
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    // The publish is bounded (PROFILE_SYNC_TIMEOUT_MS = 10 s), so onboarding
    // does not hang forever on a silent node.
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'), { timeout: 14_000 });
  }, 20_000);
  it('does not skip the backup import for a pre-existing identity that this session did not restore', async () => {
    // Cloud restore is chosen on a fresh device (no local identity at the
    // probe), then an identity appears on disk before submit (e.g. another
    // flow): the backup import must still run so the password is verified.
    let identityExists = false;
    installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => (identityExists ? STATUS : MISSING),
      ...ACCOUNT_PROFILE_HANDLERS,
    });
    backupProbe.probeIdentityBackup.mockImplementation(async () => ({
      status: 'found' as const,
      state: { owner: 'OWNER', blob: 'aGVsbG8=', version: 1 },
    }));
    backupRuntime.restoreIdentityFromBackup.mockImplementation(async () => ({
      status: 'failed' as const,
      reason: 'import-failed',
    }));
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    identityExists = true;
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'wrong password' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(backupRuntime.restoreIdentityFromBackup).toHaveBeenCalledWith(
      DISCORD_IDENTITY.id,
      'wrong password',
    );
    expect(toast.error.mock.calls[0]?.[0]).toBe(UNLOCK_FAILED);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('unlocks the session-restored identity again on retry when it is locked (and rejects a wrong password)', async () => {
    let restored = false;
    let locked = false;
    let profileAvailable = false;
    const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
    const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
      const payload = args ?? {};
      calls.push({ command, args: payload });
      if (command === 'discord_oauth_start') return DISCORD_IDENTITY;
      if (command === 'freenet_identity_status') {
        if (!restored) return MISSING;
        return locked ? { ...STATUS, unlocked: false } : STATUS;
      }
      if (command === 'plugin:database|db_get_freenet_profiles') {
        return profileAvailable
          ? [
              {
                authorId: STATUS.authorId,
                version: 1,
                handle: '@agent',
                displayName: 'Agent',
                bio: '',
                avatarMime: '',
                avatarBase64: '',
                fetchedAt: Date.now(),
              },
            ]
          : [];
      }
      if (command === 'plugin:database|db_get_freenet_profile_avatars') return [];
      if (command === 'plugin:database|db_upsert_profile') return null;
      if (command === 'freenet_identity_unlock') {
        if (payload.password !== 'my password') throw new Error('wrong password');
        locked = false;
        return STATUS;
      }
      throw new Error(`unexpected command ${command}`);
    });
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke };

    backupProbe.probeIdentityBackup.mockImplementation(async () => ({
      status: 'found' as const,
      state: { owner: 'OWNER', blob: 'aGVsbG8=', version: 1 },
    }));
    backupRuntime.restoreIdentityFromBackup.mockImplementation(async () => {
      restored = true;
      locked = true; // the identity is locked again before the retry
      return { status: 'restored' as const, owner: STATUS.authorId };
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'my password' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    // First attempt: restore imported the identity, but the profile mirror
    // found nothing (empty fresh-device profile) → stay on the step.
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument();

    // Retry with a WRONG password: the locked session-restored identity must be
    // unlocked (password verified) before anything else — no silent reuse.
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'wrong password' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
    expect(
      calls.filter((call) => call.command === 'freenet_identity_unlock'),
    ).toHaveLength(1);
    expect(navigate).not.toHaveBeenCalled();
    expect(backupRuntime.restoreIdentityFromBackup).toHaveBeenCalledTimes(1);

    // Retry with the right password: unlock succeeds and the already-restored
    // identity is reused without a second backup import.
    profileAvailable = true;
    fireEvent.change(screen.getByLabelText('パスワードが違います'), {
      target: { value: 'my password' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(
      calls.filter((call) => call.command === 'freenet_identity_unlock'),
    ).toHaveLength(2);
    expect(backupRuntime.restoreIdentityFromBackup).toHaveBeenCalledTimes(1);
  });
  it('updates the pinned handle when a claim succeeds for a different username than the existing pin', async () => {
    // An earlier attempt in this flow pinned the first chosen handle (e.g. it
    // claimed, then stayed on the step and the reader changed the username).
    handleRuntime.fetchHandleOwnership.mockImplementation(async () => null);
    handleRuntime.claimFreenetHandle.mockImplementation(async (handle: string) => ({
      status: 'claimed' as const,
      owner: 'OWNER',
      state: { handle } as never,
    }));
    let identityOnDisk = false;
    const { calls } = installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      // Fresh device at the probe; the identity exists by the time the reader
      // re-submits (it was created and pinned by the earlier attempt).
      freenet_identity_status: () => (identityOnDisk ? STATUS : MISSING),
      ...ACCOUNT_PROFILE_HANDLERS,
    });
    const { pinIdentityHandle } = await import(
      '@/features/timeline/freenet-identity-handle'
    );
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    identityOnDisk = true;
    pinIdentityHandle(STATUS.authorId, '@old_handle');
    fireEvent.change(screen.getByLabelText('ニックネーム'), { target: { value: 'Agent' } });
    fireEvent.change(screen.getByLabelText('ユーザー名'), { target: { value: 'new_handle' } });
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(handleRuntime.claimFreenetHandle).toHaveBeenCalledWith('new_handle');
    expect(readIdentityHandle(STATUS.authorId)).toBe('@new_handle');
    // The existing identity was reused, not recreated.
    expect(calls.filter((call) => call.command === 'freenet_identity_create')).toHaveLength(0);
  });
});
