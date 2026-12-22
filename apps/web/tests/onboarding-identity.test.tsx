/**
 * Onboarding — native Freenet identity wiring (docs §10.4 / §10.7 ①).
 * ---------------------------------------------------------------------------
 * On desktop Tauri the account/restore submit seals or unlocks the local
 * Freenet identity before navigating: `freenet_identity_create` on a new
 * account and `freenet_identity_unlock` on restore, both through the RAW
 * invoke (the password never reaches the trace journal). A failure shows a
 * toast and stays on the step. Plain browsers and Android keep the original
 * mock advance — Android is Tauri too but ① ships desktop only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OnboardingApp } from '@/components/onboarding/OnboardingApp';
import {
  PROFILE_STORAGE_KEY,
  readLocalProfile,
  setLocalProfileNameAndUsername,
} from '@/features/player/profile/profile-store';
import {
  IDENTITY_HANDLE_STORAGE_KEY,
  readIdentityHandle,
} from '@/features/timeline/freenet-identity-handle';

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
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.removeItem(IDENTITY_HANDLE_STORAGE_KEY);
  localStorage.removeItem(PROFILE_STORAGE_KEY);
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
    const { calls } = installTauri({ freenet_identity_unlock: () => STATUS });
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

  it('keeps the mock path on Android, where ① has no identity runtime', async () => {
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

    expect(navigate).toHaveBeenCalledWith('/');
    // No identity command: Android has no identity runtime in ①. (The profile
    // upsert is not an identity call — the chosen name is saved on every
    // platform, see `persistChosenName`.)
    expect(calls.filter((call) => call.command.startsWith('freenet_identity'))).toHaveLength(0);
    expect(calls.filter((call) => call.command === 'freenet_timeline_sign_post')).toHaveLength(0);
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

  it('falls back to the username for both the profile and the pinned handle', async () => {
    // No nickname typed: the profile AND the pin must both come from the same
    // resolved name, or the identity is pinned to a name the profile never had.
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
    // The Discord reply pre-fills the nickname, so clear it first.
    fireEvent.change(screen.getByLabelText('ニックネーム'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('ユーザー名'), { target: { value: 'Kitsune X' } });
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(readLocalProfile().name).toBe('Kitsune X');
    expect(readIdentityHandle(STATUS.authorId)).toBe('@kitsune_x');
  });
});
