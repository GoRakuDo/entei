/**
 * Onboarding — native local identity wiring.
 * ---------------------------------------------------------------------------
 * On desktop Tauri the account/restore submit seals or unlocks the local
 * identity before navigating: `freenet_identity_create` on a new account and
 * `freenet_identity_unlock` on restore, both through the RAW invoke (the
 * password never reaches the trace journal). A failure shows a toast and stays
 * on the step. Android is Tauri too and runs the same native identity wiring;
 * plain browsers keep the original mock advance entirely.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OnboardingApp } from '@/components/onboarding/OnboardingApp';
import {
  PROFILE_AUTHOR_STORAGE_KEY,
  PROFILE_AUTO_ID_STORAGE_KEY,
  PROFILE_STORAGE_KEY,
  PROFILE_SYNC_STORAGE_KEY,
  isAutoProfileId,
  readLocalProfile,
  setLocalProfileNameAndUsername,
} from '@/features/player/profile/profile-store';
import {
  DISCORD_USER_ID_STORAGE_KEY,
  OWNER_DISCORD_USER_ID,
} from '@/features/onboarding/discord-user-id';
import { resetTraceState } from '@/features/trace/trace-logger';

const toast = vi.hoisted(() => ({
  error: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
}));
vi.mock('sonner', () => ({ toast }));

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

const CREATE_FAILED = 'Freenet ID の作成に失敗しました。もう一度お試しください。';
const UNLOCK_FAILED =
  'Freenet ID のロック解除に失敗しました。パスワードを確認してください。';

/** The reply shape `discord_oauth_start` returns. */
const DISCORD_IDENTITY = {
  id: '80351110224678912',
  username: 'agent',
  globalName: 'Agent',
  avatarPath: '',
};

/** Discord OAuth sign-in of the app owner (editable handle). */
const OWNER_DISCORD_IDENTITY = {
  ...DISCORD_IDENTITY,
  id: OWNER_DISCORD_USER_ID,
  username: 'owner_discord',
};

/** Fake Tauri runtime: records every command the page invokes. */
function installTauri(handlers: Record<string, (args: Record<string, unknown>) => unknown>) {
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const defaults: Record<string, (args: Record<string, unknown>) => unknown> = {
    'plugin:entei-nakama|nakama_sync_now': () => [
      {
        peerId: 'peer-1',
        masterControlVersion: 0,
        casesReceived: 0,
        bindersReceived: 0,
        filesReceived: 0,
        blobsReceived: 0,
        casesSent: 0,
        bindersSent: 0,
        filesSent: 0,
        blobsSent: 0,
      },
    ],
    'plugin:entei-nakama|nakama_backup_fetch': () => null,
  };
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    const payload = args ?? {};
    calls.push({ command, args: payload });
    const handler = handlers[command] ?? defaults[command];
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

function submitAccountForm(password: string) {
  fireEvent.change(screen.getByLabelText('パスワード'), { target: { value: password } });
  fireEvent.click(screen.getByTestId('onboarding-submit-account'));
}

/** Assert `value` is the automatic profile ID shape (YYYYMMDD.<6-char>). */
function expectAutomaticId(value: string): string {
  expect(value).toMatch(/^\d{8}\.[a-z0-9]{6}$/);
  expect(isAutoProfileId(value)).toBe(true);
  return value;
}

beforeEach(() => {
  document.documentElement.lang = 'ja';
  window.history.replaceState({}, '', '/onboarding/');
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.removeItem(PROFILE_STORAGE_KEY);
  localStorage.removeItem(PROFILE_SYNC_STORAGE_KEY);
  localStorage.removeItem(PROFILE_AUTO_ID_STORAGE_KEY);
  localStorage.removeItem(PROFILE_AUTHOR_STORAGE_KEY);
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
    const { calls } = installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => EXISTS,
      freenet_identity_unlock: () => STATUS,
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
    expect(calls.filter((call) => call.command === 'discord_oauth_start')).toHaveLength(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('creates the identity before saving the profile with the automatic ID', async () => {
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
    fireEvent.change(screen.getByLabelText('ニックネーム'), { target: { value: 'Agen San' } });
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    // The identity is created BEFORE the profile is persisted.
    expect(order).toEqual(['identity', 'profile']);
    const saved = readLocalProfile();
    expect(saved.name).toBe('Agen San');
    expectAutomaticId(saved.username);
  });

  it('assigns an authorId-derived automatic profile ID for a general user', async () => {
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
    const usernameField = screen.getByLabelText('ユーザー名') as HTMLInputElement;
    expect(usernameField.readOnly).toBe(true);
    expect(usernameField.value).toMatch(/^\d{8}\.\d{6}$/);
    const prefilled = usernameField.value;
    fireEvent.change(screen.getByLabelText('ニックネーム'), {
      target: { value: 'Yoshia Kefasu' },
    });
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    const saved = readLocalProfile();
    expect(saved.name).toBe('Yoshia Kefasu');
    expectAutomaticId(saved.username);
    expect(saved.username).not.toBe(prefilled);
    const upsert = calls
      .filter((call) => call.command === 'plugin:database|db_upsert_profile')
      .at(-1);
    expect(upsert?.args.profile).toMatchObject({
      handle: `@${saved.username}`,
      displayName: 'Yoshia Kefasu',
    });
  });

  it('lets the Discord OAuth app owner edit the username locally', async () => {
    const { calls } = installTauri({
      discord_oauth_start: () => OWNER_DISCORD_IDENTITY,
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
    const usernameField = screen.getByLabelText('ユーザー名') as HTMLInputElement;
    expect(usernameField.readOnly).toBe(false);
    expect(usernameField).not.toHaveAttribute('data-locked');
    fireEvent.change(usernameField, { target: { value: '@Yosiakefas' } });
    fireEvent.change(screen.getByLabelText('ニックネーム'), { target: { value: 'Yosia' } });
    submitAccountForm('correct horse battery');

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    const saved = readLocalProfile();
    expect(saved.name).toBe('Yosia');
    expect(saved.username).toBe('yosiakefas');
    const upsert = calls
      .filter((call) => call.command === 'plugin:database|db_upsert_profile')
      .at(-1);
    expect(upsert?.args.profile).toMatchObject({
      handle: '@yosiakefas',
      displayName: 'Yosia',
    });
    expect(toast.error).not.toHaveBeenCalled();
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
    fireEvent.change(screen.getByLabelText('ニックネーム'), { target: { value: '   ' } });
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() =>
      expect(screen.getByLabelText('ニックネームを入力してください')).toBeInTheDocument(),
    );
    expect(navigate).not.toHaveBeenCalled();
    expect(calls.filter((call) => call.command === 'freenet_identity_create')).toHaveLength(0);
  });

  it('refuses a legacy placeholder display name: no identity is written', async () => {
    const { calls } = installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => MISSING,
      freenet_identity_create: () => STATUS,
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
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() =>
      expect(screen.getByLabelText('ニックネームを入力してください')).toBeInTheDocument(),
    );
    expect(navigate).not.toHaveBeenCalled();
    expect(calls.filter((call) => call.command === 'freenet_identity_create')).toHaveLength(0);
  });

  it('refuses to create over an existing on-disk identity (switches to restore with an explicit error)', async () => {
    const profileUpserts: Array<Record<string, unknown>> = [];
    let identityOnDisk = false;
    const { calls } = installTauri({
      discord_oauth_start: () => DISCORD_IDENTITY,
      freenet_identity_status: () => (identityOnDisk ? STATUS : MISSING),
      'plugin:database|db_upsert_profile': (args) => {
        profileUpserts.push(args.profile as Record<string, unknown>);
        return null;
      },
    });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    // A previous attempt created the identity: create must NOT silently reuse it
    // and overwrite the existing profile with the new form values.
    identityOnDisk = true;
    fireEvent.change(screen.getByLabelText('ニックネーム'), { target: { value: 'Agent' } });
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error.mock.calls[0]?.[0]).toBe(
      'この端末には既にアカウントが存在します。新規作成せず、既存のアカウントをパスワードでロック解除してください。',
    );
    expect(navigate).not.toHaveBeenCalled();
    expect(calls.filter((call) => call.command === 'freenet_identity_create')).toHaveLength(0);
    expect(profileUpserts).toHaveLength(0);
    expect(readLocalProfile().name).toBe('');
  });
});
