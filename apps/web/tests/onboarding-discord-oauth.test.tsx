/**
 * Onboarding — native Discord OAuth2 wiring (`/onboarding/`).
 * ---------------------------------------------------------------------------
 * The Discord pill is the only native call of the onboarding flow:
 * `discord_oauth_start` (Authorization Code + PKCE, see
 * `src-tauri/src/discord_oauth.rs`). Covers:
 * - inside Tauri: the reply fills username / nickname / avatar and opens the
 *   account step; the avatar is mounted from the LOCAL path the native side
 *   saved (asset protocol), never from a remote CDN URL
 * - `globalName: null` falls back to the Discord handle as the nickname
 * - an empty `avatarPath` (the download failed) keeps the bundled placeholder
 *   instead of failing the sign-in
 * - a failed or malformed reply shows the error toast and stays on welcome
 *   (never a silent mock fallback)
 * - the pill is disabled while the flow is open (no double sign-in) and its
 *   label switches to the waiting copy
 * - in a plain browser the mock step advance is untouched and no IPC happens
 * - on Android (Tauri too) the same welcome screen and Discord pill are shown;
 *   the native return code opens the authorize URL in the system browser via
 *   the modules plugin's Intent bridge, and the web layer calls
 *   `discord_oauth_start` exactly like desktop
 * - Android cold-start resume: the orphaned native OAuth callback is consumed
 *   once on mount (`discord_oauth_consume_orphaned_callback`) and reported with
 *   the interrupted toast; false / missing command stays silent, desktop never
 *   calls it
 * - `?mode=restore` never starts OAuth
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OnboardingApp } from '@/components/onboarding/OnboardingApp';
import { DICTIONARY_AUTODOWNLOAD_PROBE_COMMAND } from '@/features/onboarding/dictionary-autodownload';

const toast = vi.hoisted(() => ({
  error: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
}));
vi.mock('sonner', () => ({ toast }));

const AVATAR_PATH =
  'C:\\Users\\yosia\\AppData\\Roaming\\org.gorakudo.entei\\avatars\\discord-80351110224678912.png';
const AVATAR_SRC = `asset://localhost/${encodeURIComponent(AVATAR_PATH)}`;
const IDENTITY = {
  id: '80351110224678912',
  username: 'yosia_id',
  globalName: 'Yosia Kefas',
  avatarPath: AVATAR_PATH,
};
const AUTH_FAILED = 'Discord でのログインに失敗しました。もう一度お試しください。';
const AVATAR_ALT = 'プロフィール画像のプレースホルダー';
const SYNC_REPORT = {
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
};

/** Fake Tauri runtime: records every command the page invokes. */
function installTauri(handlers: Record<string, (args: Record<string, unknown>) => unknown>) {
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const defaults: Record<string, (args: Record<string, unknown>) => unknown> = {
    'plugin:entei-nakama|nakama_sync_now': () => [SYNC_REPORT],
    'plugin:entei-nakama|nakama_backup_fetch': () => null,
    [DICTIONARY_AUTODOWNLOAD_PROBE_COMMAND]: () => ({ ok: false }),
    discord_oauth_consume_orphaned_callback: () => false,
  };
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    const payload = args ?? {};
    calls.push({ command, args: payload });
    const handler = handlers[command] ?? defaults[command];
    if (!handler) throw new Error(`unexpected command ${command}`);
    return handler(payload);
  });
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
    invoke,
    // The real runtime always provides this; the asset URL shape is Tauri's
    // (`asset://localhost/<encoded path>`), so the assertion is meaningful.
    convertFileSrc: (path: string) => `asset://localhost/${encodeURIComponent(path)}`,
  };
  return { calls, invoke };
}

function removeTauri() {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
}

/** Pretend the webview is the Android one (same signal `isAndroid()` reads). */
function installAndroidUserAgent() {
  Object.defineProperty(window.navigator, 'userAgent', {
    configurable: true,
    value: 'Mozilla/5.0 (Linux; Android 11; Entei) AppleWebKit/537.36',
  });
}

function removeAndroidUserAgent() {
  delete (window.navigator as unknown as Record<string, unknown>).userAgent;
}

function clickDiscord() {
  const button = screen.getByTestId('onboarding-discord-button');
  fireEvent.click(button);
  return button as HTMLButtonElement;
}

function fieldValue(label: string) {
  return (screen.getByLabelText(label) as HTMLInputElement).value;
}

beforeEach(() => {
  document.documentElement.lang = 'ja';
  window.history.replaceState({}, '', '/onboarding/');
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  removeTauri();
  removeAndroidUserAgent();
  document.documentElement.lang = '';
});

const IDENTITY_MISSING = {
  exists: false,
  unlocked: false,
  authorId: null,
  pubkeyHex: null,
  profileContractId: null,
};

const IDENTITY_EXISTS = {
  exists: true,
  unlocked: false,
  authorId: '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C',
  pubkeyHex: 'aa'.repeat(38),
  profileContractId: null,
};

describe('onboarding Discord OAuth (Tauri runtime)', () => {
  it('fills the account step from the signed-in Discord identity', async () => {
    const { calls } = installTauri({
      discord_oauth_start: () => IDENTITY,
      freenet_identity_status: () => IDENTITY_MISSING,
    });
    render(<OnboardingApp />);

    clickDiscord();

    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    // The welcome-screen dictionary probe starts right on mount, alongside
    // the boot-cover identity probe (fail-soft), then the sign-in flow: OAuth
    // and the auto-detect status probe. The fresh device then syncs once and
    // probes the Discord-keyed backup (no-backup).
    await waitFor(() =>
      expect(calls).toEqual([
        { command: DICTIONARY_AUTODOWNLOAD_PROBE_COMMAND, args: {} },
        { command: 'freenet_identity_status', args: {} },
        { command: 'discord_oauth_start', args: {} },
        { command: 'freenet_identity_status', args: {} },
        { command: 'plugin:entei-nakama|nakama_sync_now', args: {} },
        {
          command: 'plugin:entei-nakama|nakama_backup_fetch',
          args: { discordId: '80351110224678912' },
        },
      ]),
    );
    expect(screen.getByLabelText('ユーザー名')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('ユーザー名')).toHaveAttribute('data-locked', 'true');
    expect(fieldValue('ニックネーム')).toBe('Yosia Kefas');
    expect(screen.getByAltText(AVATAR_ALT)).toHaveAttribute('src', AVATAR_SRC);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('opens the restore step when an identity already exists on disk', async () => {
    installTauri({
      discord_oauth_start: () => IDENTITY,
      freenet_identity_status: () => IDENTITY_EXISTS,
    });
    render(<OnboardingApp />);

    clickDiscord();

    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );
    // The signed-in Discord profile seeds the Welcome back header instead of
    // the browser mock placeholder — and no account fields are offered.
    expect(screen.getByTestId('onboarding-display-name')).toHaveTextContent('Yosia Kefas');
    expect(screen.getByText('@yosia_id')).toBeInTheDocument();
    expect(screen.queryByLabelText('ニックネーム')).not.toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-step-account')).not.toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-mock-toggle')).not.toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('opens the new-account step when no identity exists yet', async () => {
    installTauri({
      discord_oauth_start: () => IDENTITY,
      freenet_identity_status: () => IDENTITY_MISSING,
    });
    render(<OnboardingApp />);

    clickDiscord();

    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    expect(screen.queryByTestId('onboarding-step-restore')).not.toBeInTheDocument();
  });

  it('falls back to the new-account step when the identity probe fails', async () => {
    installTauri({
      discord_oauth_start: () => IDENTITY,
      freenet_identity_status: () => {
        throw new Error('ipc down');
      },
    });
    render(<OnboardingApp />);

    clickDiscord();

    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('keeps the bundled placeholder when the native avatar download failed', async () => {
    installTauri({
      discord_oauth_start: () => ({ ...IDENTITY, avatarPath: '' }),
      freenet_identity_status: () => IDENTITY_MISSING,
    });
    render(<OnboardingApp />);

    clickDiscord();

    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    expect(screen.getByAltText(AVATAR_ALT)).toHaveAttribute('src', '/avatars/1.webp');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('falls back to the Discord handle when no display name is set', async () => {
    installTauri({
      discord_oauth_start: () => ({ ...IDENTITY, globalName: null }),
      freenet_identity_status: () => IDENTITY_MISSING,
    });
    render(<OnboardingApp />);

    clickDiscord();

    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    expect(fieldValue('ニックネーム')).toBe('yosia_id');
    expect(screen.getByLabelText('ユーザー名')).toHaveAttribute('readonly');
    expect((screen.getByLabelText('ユーザー名') as HTMLInputElement).value).toMatch(
      /^\d{8}\.\d{6}$/,
    );
  });

  it('shows the error toast and stays on welcome when the sign-in fails', async () => {
    installTauri({
      discord_oauth_start: () => {
        throw new Error('access_denied');
      },
    });
    render(<OnboardingApp />);

    clickDiscord();

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error.mock.calls[0]?.[0]).toBe(AUTH_FAILED);
    expect(screen.getByTestId('onboarding-step-welcome')).toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-step-account')).not.toBeInTheDocument();
    // No mock fallback: the account fields were never seeded (they do not exist
    // on the welcome step at all).
    expect(screen.queryByLabelText('ユーザー名')).not.toBeInTheDocument();
  });

  it('treats an unusable reply as a failure instead of a half-filled step', async () => {
    installTauri({ discord_oauth_start: () => null });
    render(<OnboardingApp />);

    clickDiscord();

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('onboarding-step-account')).not.toBeInTheDocument();
  });

  it('disables the pill while the flow is open so it cannot start twice', async () => {
    const deferred: { resolve: (value: unknown) => void } = { resolve: () => {} };
    const { calls } = installTauri({
      discord_oauth_start: () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        }),
      freenet_identity_status: () => IDENTITY_MISSING,
    });
    render(<OnboardingApp />);

    const button = clickDiscord();
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'true');
    // The label says what is actually happening, not "sign in" again.
    expect(button).toHaveTextContent('Discord で確認中…');

    fireEvent.click(button);
    // 1 = the mount-time boot-cover status probe, 1 = the dictionary probe
    // prefetched on the welcome screen, 1 = this click's OAuth start.
    expect(calls).toHaveLength(3);

    await act(async () => {
      deferred.resolve(IDENTITY);
    });
    expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument();
  });

  it('shows the Discord pill on Android and calls discord_oauth_start', async () => {
    // Android runs the same welcome + native Discord OAuth flow as desktop.
    installAndroidUserAgent();
    const { calls } = installTauri({
      discord_oauth_start: () => IDENTITY,
      freenet_identity_status: () => IDENTITY_MISSING,
    });
    render(<OnboardingApp />);

    expect(screen.getByTestId('onboarding-step-welcome')).toBeInTheDocument();
    expect(screen.getByTestId('onboarding-discord-button')).toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-continue-button')).not.toBeInTheDocument();
    expect(screen.getByText(/同意したものとみなされます/)).toBeInTheDocument();
    clickDiscord();

    expect(await screen.findByTestId('onboarding-step-account')).toBeInTheDocument();
    expect(calls.filter((call) => call.command === 'discord_oauth_start')).toHaveLength(1);
    expect(screen.getByLabelText('ユーザー名')).toHaveAttribute('readonly');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('opens the restore step on Android when an identity already exists', async () => {
    installAndroidUserAgent();
    const { calls } = installTauri({
      discord_oauth_start: () => IDENTITY,
      freenet_identity_status: () => IDENTITY_EXISTS,
    });
    render(<OnboardingApp />);

    expect(screen.getByTestId('onboarding-discord-button')).toBeInTheDocument();
    clickDiscord();

    expect(await screen.findByTestId('onboarding-step-restore')).toBeInTheDocument();
    expect(calls.filter((call) => call.command === 'discord_oauth_start')).toHaveLength(1);
  });

  it('keeps the Discord pill on desktop with no Android continue button', () => {
    installTauri({
      discord_oauth_start: () => IDENTITY,
      freenet_identity_status: () => IDENTITY_MISSING,
    });
    render(<OnboardingApp />);

    expect(screen.getByTestId('onboarding-step-welcome')).toBeInTheDocument();
    expect(screen.getByTestId('onboarding-discord-button')).toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-continue-button')).not.toBeInTheDocument();
  });

  it('shows the interrupted toast on Android when an orphaned callback was consumed', async () => {
    installAndroidUserAgent();
    const { calls } = installTauri({
      discord_oauth_consume_orphaned_callback: () => true,
      freenet_identity_status: () => IDENTITY_MISSING,
    });
    render(<OnboardingApp />);

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error.mock.calls[0]?.[0]).toBe(
      'サインインが中断されました。もう一度ボタンを押してください。',
    );
    expect(toast.error.mock.calls[0]?.[1]).toMatchObject({ id: 'onboarding-oauth-interrupted' });
    expect(calls.filter((c) => c.command === 'discord_oauth_consume_orphaned_callback')).toHaveLength(
      1,
    );
    expect(screen.getByTestId('onboarding-step-welcome')).toBeInTheDocument();
  });

  it('shows no toast on Android when no orphaned callback exists', async () => {
    installAndroidUserAgent();
    const { calls } = installTauri({
      discord_oauth_consume_orphaned_callback: () => false,
      freenet_identity_status: () => IDENTITY_MISSING,
    });
    render(<OnboardingApp />);

    await waitFor(() =>
      expect(calls.some((c) => c.command === 'discord_oauth_consume_orphaned_callback')).toBe(true),
    );
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.getByTestId('onboarding-step-welcome')).toBeInTheDocument();
  });

  it('shows no toast on Android when the orphaned-callback command is unavailable', async () => {
    installAndroidUserAgent();
    const { calls } = installTauri({
      discord_oauth_consume_orphaned_callback: () => {
        throw new Error('Command not found');
      },
      freenet_identity_status: () => IDENTITY_MISSING,
    });
    render(<OnboardingApp />);

    await waitFor(() =>
      expect(calls.some((c) => c.command === 'discord_oauth_consume_orphaned_callback')).toBe(true),
    );
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.getByTestId('onboarding-step-welcome')).toBeInTheDocument();
  });

  it('suppresses the orphaned-callback toast when unmounted before the reply lands', async () => {
    installAndroidUserAgent();
    const deferred: { resolve: (value: unknown) => void } = { resolve: () => {} };
    installTauri({
      discord_oauth_consume_orphaned_callback: () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        }),
      freenet_identity_status: () => IDENTITY_MISSING,
    });
    const { unmount } = render(<OnboardingApp />);
    unmount();

    await act(async () => {
      deferred.resolve(true);
      await Promise.resolve();
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('never calls discord_oauth_consume_orphaned_callback on desktop', async () => {
    const { calls } = installTauri({
      discord_oauth_start: () => IDENTITY,
      freenet_identity_status: () => IDENTITY_MISSING,
    });
    render(<OnboardingApp />);

    await waitFor(() =>
      expect(calls.some((c) => c.command === 'freenet_identity_status')).toBe(true),
    );
    expect(calls.some((c) => c.command === 'discord_oauth_consume_orphaned_callback')).toBe(false);
  });

  it('never starts OAuth from the restore variant', () => {
    window.history.replaceState({}, '', '/onboarding/?mode=restore');
    const { calls } = installTauri({ discord_oauth_start: () => IDENTITY });
    render(<OnboardingApp />);

    clickDiscord();

    expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument();
    // Only the mount-time boot-cover status probe and the welcome-screen
    // dictionary prefetch ran — no OAuth start.
    expect(
      calls.filter(
        (call) =>
          call.command !== 'freenet_identity_status' &&
          call.command !== DICTIONARY_AUTODOWNLOAD_PROBE_COMMAND,
      ),
    ).toHaveLength(0);
  });
});

describe('onboarding Discord mock (plain browser)', () => {
  it('keeps the mock step advance and calls no IPC', () => {
    render(<OnboardingApp />);

    clickDiscord();

    expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument();
    expect(screen.getByLabelText('ユーザー名')).toHaveAttribute('readonly');
    expect(screen.getByAltText(AVATAR_ALT)).toHaveAttribute('src', '/avatars/1.webp');
    expect(toast.error).not.toHaveBeenCalled();
  });
});
