/**
 * Profile editor — `@username` handle editing.
 * ---------------------------------------------------------------------------
 * The profile dashboard now edits the handle that onboarding used to set once:
 * - normalizing + saving updates `profile.username` and the displayed `@handle`
 * - a handle held by another identity is refused before any local write
 * - empty / non-canonical handles are inline errors
 * - offline / locked / IPC failures stay fail-soft (local save succeeds, no toast)
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ProfileDashboard from '@/components/player/ProfileDashboard';
import {
  hasUnpublishedLocalProfileChanges,
  localAvatarEditedAt,
  markLocalProfileDirty,
  markLocalProfileSynced,
  readLocalProfile,
  setLocalProfileNameAndUsername,
  setLocalProfileAvatar,
} from '@/features/player/profile/profile-store';
import { FREENET_HANDLE_MAX_BYTES } from '@/features/timeline/freenet-handle';
import {
  readIdentityHandle,
  updateIdentityHandle,
} from '@/features/timeline/freenet-identity-handle';
import { getTraceRecent, resetTraceState } from '@/features/trace/trace-logger';

const toast = vi.hoisted(() => ({
  error: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
}));
vi.mock('sonner', () => ({ toast }));

const handleRuntime = vi.hoisted(() => ({
  fetchHandleOwnership: vi.fn(async (_handle: string) => null as
    | { owner: string; claimed: boolean }
    | null),
  claimFreenetHandle: vi.fn(async (handle: string) => ({
    status: 'claimed' as const,
    owner: 'SELF',
    state: { handle } as never,
  })),
}));
vi.mock('@/features/timeline/freenet-handle-runtime', () => ({
  fetchHandleOwnership: handleRuntime.fetchHandleOwnership,
  claimFreenetHandle: handleRuntime.claimFreenetHandle,
}));

const identity = vi.hoisted(() => ({
  fetchFreenetIdentityStatus: vi.fn(async () => ({
    exists: true,
    unlocked: true,
    authorId: 'SELF',
    pubkeyHex: 'aa'.repeat(38),
    profileContractId: null,
  })),
}));
vi.mock('@/features/timeline/freenet-identity', () => ({
  fetchFreenetIdentityStatus: identity.fetchFreenetIdentityStatus,
}));

vi.mock('@/features/timeline/freenet-profile-runtime', () => ({
  publishLocalProfileToFreenet: vi.fn(async () => ({ status: 'skipped' })),
  readOwnSharedAvatar: vi.fn(async () => null),
}));

const SELF = 'SELF';

function seedProfile(username = 'yoshia_kefasu'): void {
  setLocalProfileNameAndUsername('Yoshia Kefasu', username);
}

function openEditor(): void {
  fireEvent.click(screen.getByRole('button', { name: '編集' }));
}

function typeUsername(value: string): void {
  fireEvent.change(screen.getByLabelText('ユーザー名'), { target: { value } });
}

function clickSave(): void {
  fireEvent.click(screen.getByRole('button', { name: 'プロフィールを保存' }));
}

beforeEach(() => {
  document.documentElement.lang = 'ja';
  localStorage.clear();
  seedProfile();
  identity.fetchFreenetIdentityStatus.mockImplementation(async () => ({
    exists: true,
    unlocked: true,
    authorId: SELF,
    pubkeyHex: 'aa'.repeat(38),
    profileContractId: null,
  }));
  handleRuntime.fetchHandleOwnership.mockImplementation(async () => null);
  handleRuntime.claimFreenetHandle.mockImplementation(async (handle: string) => ({
    status: 'claimed' as const,
    owner: SELF,
    state: { handle } as never,
  }));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
  resetTraceState();
  document.documentElement.lang = '';
});

describe('profile username editing', () => {
  it('rolls back a cancelled edit and clears the dirty marker', async () => {
    // The seeded profile is the already-synced account state (clean).
    markLocalProfileSynced(readLocalProfile());
    const before = readLocalProfile();
    const editedAtBefore = localAvatarEditedAt();
    render(<ProfileDashboard />);
    openEditor();
    // Simulate picking a new avatar while editing (written to the local store
    // immediately), then cancelling instead of saving.
    setLocalProfileAvatar('data:image/webp;base64,AAAA');
    markLocalProfileDirty();
    expect(hasUnpublishedLocalProfileChanges()).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '編集を閉じる' }));

    expect(readLocalProfile()).toEqual(before);
    expect(hasUnpublishedLocalProfileChanges()).toBe(false);
    expect(localAvatarEditedAt()).toBe(editedAtBefore);
  });

  it('caps the username field at the 24-byte handle cap', () => {
    render(<ProfileDashboard />);
    openEditor();

    expect(FREENET_HANDLE_MAX_BYTES).toBe(24);
    expect(screen.getByLabelText('ユーザー名')).toHaveAttribute(
      'maxLength',
      String(FREENET_HANDLE_MAX_BYTES),
    );
  });

  it('saves the normalized username and updates the displayed handle', async () => {
    handleRuntime.fetchHandleOwnership.mockImplementation(async () => ({
      owner: SELF,
      claimed: true,
    }));
    render(<ProfileDashboard />);
    openEditor();
    typeUsername('@Yosiakefas');
    clickSave();

    await waitFor(() => expect(readLocalProfile().username).toBe('yosiakefas'));
    expect(readLocalProfile().name).toBe('Yoshia Kefasu');
    expect(handleRuntime.fetchHandleOwnership).toHaveBeenCalledWith('yosiakefas');
    expect(handleRuntime.claimFreenetHandle).toHaveBeenCalledWith('yosiakefas');
    // Back in view mode, the displayed @handle switched to the new username.
    expect(screen.getByText('@yosiakefas')).toBeInTheDocument();
    expect(screen.queryByText('@yoshia_kefasu')).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('refuses a handle owned by someone else and saves nothing', async () => {
    handleRuntime.fetchHandleOwnership.mockImplementation(async () => ({
      owner: 'OTHER',
      claimed: true,
    }));
    render(<ProfileDashboard />);
    openEditor();
    typeUsername('yosiakefas');
    clickSave();

    await waitFor(() =>
      expect(screen.getByText('ユーザー名は既に使用されています')).toBeInTheDocument(),
    );
    expect(readLocalProfile().username).toBe('yoshia_kefasu');
    expect(handleRuntime.claimFreenetHandle).not.toHaveBeenCalled();
  });

  it('rejects an empty username', async () => {
    render(<ProfileDashboard />);
    openEditor();
    typeUsername('   ');
    clickSave();

    await waitFor(() =>
      expect(screen.getByText('ユーザー名を入力してください')).toBeInTheDocument(),
    );
    expect(readLocalProfile().username).toBe('yoshia_kefasu');
    expect(handleRuntime.fetchHandleOwnership).not.toHaveBeenCalled();
  });

  it('rejects a non-canonical username (over 24 bytes)', async () => {
    render(<ProfileDashboard />);
    openEditor();
    typeUsername('a'.repeat(25));
    clickSave();

    await waitFor(() =>
      expect(
        screen.getByText('ユーザー名は半角英数字・_・.で24バイト以内にしてください'),
      ).toBeInTheDocument(),
    );
    expect(readLocalProfile().username).toBe('yoshia_kefasu');
    expect(handleRuntime.fetchHandleOwnership).not.toHaveBeenCalled();
  });

  it('saves locally when offline (claim fails soft, no toast)', async () => {
    handleRuntime.fetchHandleOwnership.mockImplementation(async () => null);
    handleRuntime.claimFreenetHandle.mockImplementation(async () => ({
      status: 'failed' as const,
      reason: 'unavailable',
    }));
    render(<ProfileDashboard />);
    openEditor();
    typeUsername('yosiakefas');
    clickSave();

    await waitFor(() => expect(readLocalProfile().username).toBe('yosiakefas'));
    expect(handleRuntime.claimFreenetHandle).toHaveBeenCalledWith('yosiakefas');
    expect(toast.error).not.toHaveBeenCalled();
    expect(
      getTraceRecent().some((entry) => entry.event === 'username_claim_failed'),
    ).toBe(true);
  });

  it('saves locally when the ownership/claim IPC throws', async () => {
    handleRuntime.fetchHandleOwnership.mockImplementation(async () => {
      throw new Error('ipc down');
    });
    handleRuntime.claimFreenetHandle.mockImplementation(async () => {
      throw new Error('ipc down');
    });
    render(<ProfileDashboard />);
    openEditor();
    typeUsername('yosiakefas');
    clickSave();

    await waitFor(() => expect(readLocalProfile().username).toBe('yosiakefas'));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('repins the identity handle so new posts sign the new username', async () => {
    // Onboarding pinned `@yoshia_kefasu`; without a repin every later post and
    // the published profile would keep the old name (the claim would be orphaned).
    render(<ProfileDashboard />);
    openEditor();
    typeUsername('yosiakefas');
    clickSave();

    await waitFor(() => expect(readLocalProfile().username).toBe('yosiakefas'));
    await waitFor(() => expect(readIdentityHandle(SELF)).toBe('@yosiakefas'));
  });

  it('skips the ownership GET and the claim when the username is unchanged', async () => {
    // A name/bio/avatar edit must not cost two network round trips.
    render(<ProfileDashboard />);
    openEditor();
    typeUsername('@Yoshia_Kefasu');
    clickSave();

    await waitFor(() => expect(readLocalProfile().username).toBe('yoshia_kefasu'));
    expect(handleRuntime.fetchHandleOwnership).not.toHaveBeenCalled();
    expect(handleRuntime.claimFreenetHandle).not.toHaveBeenCalled();
  });

  it('does not repin the identity handle when the username is unchanged', async () => {
    // A divergent pin must survive a name/bio/avatar save: only a real rename
    // may change what the identity signs with.
    updateIdentityHandle(SELF, '@stale_pin');
    render(<ProfileDashboard />);
    openEditor();
    typeUsername('@Yoshia_Kefasu');
    clickSave();

    await waitFor(() => expect(readLocalProfile().username).toBe('yoshia_kefasu'));
    expect(readIdentityHandle(SELF)).toBe('@stale_pin');
    expect(identity.fetchFreenetIdentityStatus).not.toHaveBeenCalled();
  });
});
