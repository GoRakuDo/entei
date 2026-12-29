/**
 * Onboarding — Nakama identity backup restore + non-blocking account publish.
 * (Tauri runtime, deterministic fake handlers.)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OnboardingApp } from '@/components/onboarding/OnboardingApp';
import {
  DISCORD_USER_ID_STORAGE_KEY,
} from '@/features/onboarding/discord-user-id';
import {
  PROFILE_AUTHOR_STORAGE_KEY,
  PROFILE_STORAGE_KEY,
  PROFILE_SYNC_STORAGE_KEY,
  readLocalProfile,
} from '@/features/player/profile/profile-store';
import { resetNakamaAvatarCacheForTest } from '@/features/nakama/entei-nakama-client';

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

const toast = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
}));
vi.mock('sonner', () => ({ toast }));

const DISCORD = {
  id: '80351110224678912',
  username: 'yosia_id',
  globalName: 'Yosia Kefas',
  avatarPath: '',
};
const MISSING = {
  exists: false,
  unlocked: false,
  authorId: null,
  pubkeyHex: null,
  profileContractId: null,
};

type Handler = (args: Record<string, unknown>) => unknown;

function installTauri(handlers: Record<string, Handler>) {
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

beforeEach(() => {
  document.documentElement.lang = 'ja';
  window.history.replaceState({}, '', '/onboarding/');
  localStorage.clear();
  resetNakamaAvatarCacheForTest();
  toast.error.mockClear();
});

afterEach(() => {
  cleanup();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.clearAllMocks();
  localStorage.removeItem(DISCORD_USER_ID_STORAGE_KEY);
  localStorage.removeItem(PROFILE_AUTHOR_STORAGE_KEY);
  localStorage.removeItem(PROFILE_STORAGE_KEY);
  localStorage.removeItem(PROFILE_SYNC_STORAGE_KEY);
  resetNakamaAvatarCacheForTest();
});

describe('OnboardingApp — Nakama backup restore + publish', () => {
  it('finds the Discord-keyed backup, imports it on password and syncs the remote profile', async () => {
    const navigate = vi.fn();
    const { calls } = installTauri({
      discord_oauth_start: () => DISCORD,
      freenet_identity_status: () => MISSING,
      'plugin:entei-nakama|nakama_sync_now': () => [SYNC_REPORT],
      'plugin:entei-nakama|nakama_backup_fetch': () => ({
        discordId: DISCORD.id,
        encryptedBlobB64: 'YmFzZTY0LWJsb2I=',
        version: 1,
        updatedAtMs: 10,
      }),
      freenet_identity_import_backup: () => ({
        exists: true,
        unlocked: true,
        authorId: 'restored-author',
        pubkeyHex: 'bb'.repeat(32),
        profileContractId: null,
      }),
      'plugin:entei-nakama|nakama_get_profile': () => ({
        authorId: 'restored-author',
        displayName: 'Yosia Restored',
        handle: '@yosia_restored',
        bio: 'restored bio',
        blobHash: null,
        version: 3,
        updatedAtMs: 50,
      }),
    });
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument(),
    );

    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'password123' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(calls).toContainEqual({
      command: 'plugin:entei-nakama|nakama_sync_now',
      args: {},
    });
    const syncIndex = calls.findIndex(
      (call) => call.command === 'plugin:entei-nakama|nakama_sync_now',
    );
    const fetchIndex = calls.findIndex(
      (call) => call.command === 'plugin:entei-nakama|nakama_backup_fetch',
    );
    expect(syncIndex).toBeGreaterThanOrEqual(0);
    expect(fetchIndex).toBeGreaterThan(syncIndex);
    expect(calls).toContainEqual({
      command: 'freenet_identity_import_backup',
      args: { blob: 'YmFzZTY0LWJsb2I=', password: 'password123' },
    });
    expect(calls).toContainEqual({
      command: 'plugin:entei-nakama|nakama_get_profile',
      args: { authorId: 'restored-author' },
    });
    const local = readLocalProfile();
    expect(local.name).toBe('Yosia Restored');
    expect(local.username).toBe('yosia_restored');
    expect(local.bio).toBe('restored bio');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('shows the processing spinner only after one second of backup probe wait', async () => {
    let resolveBackup: (value: unknown) => void = () => {};
    installTauri({
      discord_oauth_start: () => DISCORD,
      freenet_identity_status: () => MISSING,
      'plugin:entei-nakama|nakama_sync_now': () => [SYNC_REPORT],
      'plugin:entei-nakama|nakama_backup_fetch': () =>
        new Promise((resolve) => {
          resolveBackup = resolve;
        }),
    });
    render(<OnboardingApp onNavigate={vi.fn()} />);
    fireEvent.click(screen.getByTestId('onboarding-discord-button'));

    // Immediately after sign-in: the pill still says waiting, never the spinner.
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-discord-button')).toBeInTheDocument(),
    );
    expect(screen.queryByTestId('onboarding-account-processing')).toBeNull();

    // After 1 second the pill is replaced by the processing spinner indicator.
    const processing = await screen.findByTestId('onboarding-account-processing', {}, {
      timeout: 1600,
    });
    expect(processing.textContent).toContain('アカウント処理中');

    await act(async () => {
      resolveBackup(null);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
  });

  it('blocks new-account creation when no peer was reached and offers retry / explicit continue', async () => {
    let syncReachable = false;
    installTauri({
      discord_oauth_start: () => DISCORD,
      freenet_identity_status: () => MISSING,
      'plugin:entei-nakama|nakama_sync_now': () => (syncReachable ? [SYNC_REPORT] : []),
      'plugin:entei-nakama|nakama_backup_fetch': () => null,
    });
    render(<OnboardingApp onNavigate={vi.fn()} />);
    fireEvent.click(screen.getByTestId('onboarding-discord-button'));

    // No peer reached + no local backup => three-way error step, NOT account.
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-backup-failed')).toBeInTheDocument(),
    );
    expect(screen.queryByTestId('onboarding-step-account')).toBeNull();
    expect(screen.getByTestId('onboarding-backup-continue-warning')).toBeTruthy();

    // Retry with a reachable peer and a real "no backup" answer opens account.
    syncReachable = true;
    fireEvent.click(screen.getByTestId('onboarding-backup-retry'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
  });

  it('only opens the new-account form when the reader explicitly continues without a backup', async () => {
    installTauri({
      discord_oauth_start: () => DISCORD,
      freenet_identity_status: () => MISSING,
      'plugin:entei-nakama|nakama_sync_now': () => [],
      'plugin:entei-nakama|nakama_backup_fetch': () => {
        throw new Error('ipc down');
      },
    });
    render(<OnboardingApp onNavigate={vi.fn()} />);
    fireEvent.click(screen.getByTestId('onboarding-discord-button'));

    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-backup-failed')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId('onboarding-backup-continue'));
    expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument();
  });

  it('creates the account, navigates immediately and publishes profile + encrypted backup in the background', async () => {
    const navigate = vi.fn();
    let resolvePublish: (value: unknown) => void = () => {};
    const { calls } = installTauri({
      discord_oauth_start: () => DISCORD,
      freenet_identity_status: () => MISSING,
      'plugin:entei-nakama|nakama_sync_now': () => [SYNC_REPORT],
      'plugin:entei-nakama|nakama_backup_fetch': () => null,
      freenet_identity_create: () => ({
        exists: true,
        unlocked: true,
        authorId: 'new-author',
        pubkeyHex: 'cc'.repeat(32),
        profileContractId: null,
      }),
      'plugin:database|db_upsert_profile': () => null,
      'plugin:database|db_kv_set': () => undefined,
      'plugin:entei-nakama|nakama_publish_profile': () =>
        new Promise((resolve) => {
          resolvePublish = resolve;
        }),
      freenet_identity_export_backup: () => 'YmFzZTY0LWJsb2I=',
      'plugin:entei-nakama|nakama_backup_export_publish': () => ({
        id: 'backup-1',
        schemaVersion: 1,
        caseId: 'case:identity-backups',
        binderId: null,
        kind: 'entei.identity.backup',
        policy: 'mutable_lww',
        authorId: 'new-author',
        parentId: null,
        createdAtMs: 1,
        version: 1,
        body: {},
        blobHash: null,
      }),
    });
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    await waitFor(() =>
      expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('パスワード'), {
      target: { value: 'password123' },
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    // Navigation is not blocked by the Nakama publish round trip.
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(
      calls.some((call) => call.command === 'plugin:entei-nakama|nakama_publish_profile'),
    ).toBe(true);
    await act(async () => {
      resolvePublish({
        id: 'profile-1',
        schemaVersion: 1,
        caseId: 'case:profiles',
        binderId: 'binder:profile:new-author',
        kind: 'entei.profile.core',
        policy: 'mutable_lww',
        authorId: 'new-author',
        parentId: null,
        createdAtMs: 1,
        version: 1,
        body: {},
        blobHash: null,
      });
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(
        calls.some(
          (call) => call.command === 'plugin:entei-nakama|nakama_backup_export_publish',
        ),
      ).toBe(true),
    );
    const backupCall = calls.find(
      (call) => call.command === 'plugin:entei-nakama|nakama_backup_export_publish',
    );
    expect(backupCall?.args.discordId).toBe(DISCORD.id);
    expect(backupCall?.args.encryptedBlobB64).toBe('YmFzZTY0LWJsb2I=');
    const publishCall = calls.find(
      (call) => call.command === 'plugin:entei-nakama|nakama_publish_profile',
    );
    expect(publishCall?.args.displayName).toBe('Yosia Kefas');
    expect(String(publishCall?.args.handle)).toMatch(/^@[a-z0-9_.]+$/);
    expect(String(publishCall?.args.handle).length).toBeLessThanOrEqual(25);
  });
});
