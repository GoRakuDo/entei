/**
 * Profile editor — username input lock / owner editing.
 * ---------------------------------------------------------------------------
 * - General users: the username input is prefilled with the automatic profile
 *   ID (`YYYYMMDD.NNNNNN`) and locked (readOnly) — no ownership GET / claim.
 * - Discord OAuth app owner: the input stays editable and the old claim flow
 *   (ownership pre-check, claim, taken error) runs; the profile contract is the
 *   only handle source.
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
  setLocalProfileAvatar,
  setLocalProfileNameAndUsername,
} from '@/features/player/profile/profile-store';
import { FREENET_HANDLE_MAX_BYTES } from '@/features/timeline/freenet-handle';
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

const handleRuntime = vi.hoisted(() => ({
  fetchHandleOwnership: vi.fn(async (_handle: string) => null as
    | { owner: string; claimed: boolean }
    | null),
  claimFreenetHandle: vi.fn(async (handle: string) => ({
    status: 'claimed' as const,
    owner: 'SELF',
    state: { handle } as never,
  })),
  renameFreenetHandle: vi.fn(
    async (oldHandle: string, newHandle: string, authorId?: string | null) =>
      oldHandle === newHandle
        ? {
            status: 'failed' as const,
            reason: 'same-handle',
            previousHandlePreserved: true,
          }
        : {
            status: 'renamed' as const,
            previousHandle: oldHandle,
            handle: newHandle,
            owner: authorId ?? 'SELF',
          },
  ),
}));
vi.mock('@/features/timeline/freenet-handle-runtime', () => ({
  fetchHandleOwnership: handleRuntime.fetchHandleOwnership,
  claimFreenetHandle: handleRuntime.claimFreenetHandle,
  renameFreenetHandle: handleRuntime.renameFreenetHandle,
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

const profileRuntime = vi.hoisted(() => ({
  publishLocalProfileToFreenet: vi.fn(async () => ({ status: 'skipped' as const })),
  readOwnSharedAvatar: vi.fn(async () => null),
  hydrateLocalProfileFromFreenet: vi.fn(async () => false),
  loadFeedProfiles: vi.fn(async () => new Map()),
}));
vi.mock('@/features/timeline/freenet-profile-runtime', () => profileRuntime);

const SELF = 'SELF';
const AUTO_ID = '20261226.000123';

function seedProfile(username = AUTO_ID): void {
  setLocalProfileNameAndUsername('Yoshia Kefasu', username);
}

function makeOwner(): void {
  localStorage.setItem(DISCORD_USER_ID_STORAGE_KEY, OWNER_DISCORD_USER_ID);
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
  handleRuntime.fetchHandleOwnership.mockImplementation(async () => null);
  handleRuntime.claimFreenetHandle.mockImplementation(async (handle: string) => ({
    status: 'claimed' as const,
    owner: SELF,
    state: { handle } as never,
  }));
  handleRuntime.renameFreenetHandle.mockImplementation(
    async (oldHandle: string, newHandle: string, authorId?: string | null) => ({
      status: 'renamed' as const,
      previousHandle: oldHandle,
      handle: newHandle,
      owner: authorId ?? SELF,
    }),
  );
  identity.fetchFreenetIdentityStatus.mockImplementation(async () => ({
    exists: true,
    unlocked: true,
    authorId: SELF,
    pubkeyHex: 'aa'.repeat(38),
    profileContractId: null,
  }));
  profileRuntime.hydrateLocalProfileFromFreenet.mockImplementation(async () => false);
  profileRuntime.loadFeedProfiles.mockImplementation(async () => new Map());
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
  resetTraceState();
  document.documentElement.lang = '';
});

describe('profile editor — general user (locked automatic ID)', () => {
  it('rolls back a cancelled edit and clears the dirty marker', async () => {
    markLocalProfileSynced(readLocalProfile());
    const before = readLocalProfile();
    const editedAtBefore = localAvatarEditedAt();
    render(<ProfileDashboard />);
    openEditor();
    setLocalProfileAvatar('data:image/webp;base64,AAAA');
    markLocalProfileDirty();
    expect(hasUnpublishedLocalProfileChanges()).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '編集を閉じる' }));

    expect(readLocalProfile()).toEqual(before);
    expect(hasUnpublishedLocalProfileChanges()).toBe(false);
    expect(localAvatarEditedAt()).toBe(editedAtBefore);
  });

  it('shows the prefilled automatic profile ID locked (readOnly)', () => {
    render(<ProfileDashboard />);
    openEditor();

    const field = screen.getByLabelText('ユーザー名') as HTMLInputElement;
    expect(field.value).toBe(AUTO_ID);
    expect(field.readOnly).toBe(true);
    expect(field).toHaveAttribute('data-locked', 'true');
    fireEvent.change(field, { target: { value: 'someone_else' } });
    expect(field.value).toBe(AUTO_ID);
    expect(screen.getByText('ID はアカウント登録時に自動で決まります。変更はできません。')).toBeInTheDocument();
  });

  it('saves the display name and keeps the username without any claim call', async () => {
    seedProfile('yoshia_kefasu');
    render(<ProfileDashboard />);
    openEditor();
    fireEvent.change(screen.getByLabelText('名前'), { target: { value: 'Renamed Person' } });
    clickSave();

    await waitFor(() => expect(readLocalProfile().name).toBe('Renamed Person'));
    expect(readLocalProfile().username).toBe('yoshia_kefasu');
    expect(screen.getByText('@yoshia_kefasu')).toBeInTheDocument();
    expect(handleRuntime.fetchHandleOwnership).not.toHaveBeenCalled();
    expect(handleRuntime.claimFreenetHandle).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('shows the saved local values optimistically when the publish does not land (old contract cache never overrides them)', async () => {
    seedProfile('yoshia_kefasu');
    // The contract cache still returns the OLD row (TTL) on every read.
    profileRuntime.loadFeedProfiles.mockImplementation(async (authorIds: readonly string[]) =>
      new Map(authorIds.map((id) => [id, { name: 'Old Contract Name', handle: '@old_contract' }])),
    );
    // Publish skipped (e.g. locked identity): no contract re-resolution may run.
    profileRuntime.publishLocalProfileToFreenet.mockImplementation(
      async () => 'skipped-locked',
    );
    render(<ProfileDashboard />);
    await waitFor(() => expect(screen.getByText('@old_contract')).toBeInTheDocument());

    openEditor();
    fireEvent.change(screen.getByLabelText('名前'), { target: { value: 'Renamed Person' } });
    clickSave();

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Renamed Person' })).toBeInTheDocument();
      expect(screen.getByText('@yoshia_kefasu')).toBeInTheDocument();
    });
    expect(screen.queryByText('@old_contract')).toBeNull();
    expect(screen.queryByText('Old Contract Name')).toBeNull();
  });

  it('re-resolves the contract display only after the publish actually lands', async () => {
    seedProfile('yoshia_kefasu');
    profileRuntime.publishLocalProfileToFreenet.mockImplementation(async () => 'published');
    let calls = 0;
    profileRuntime.loadFeedProfiles.mockImplementation(async (authorIds: readonly string[]) => {
      calls += 1;
      if (calls === 1) {
        // Mount-time contract row: the previous handle.
        return new Map(
          authorIds.map((id) => [id, { name: 'Old Contract Name', handle: '@old_contract' }]),
        );
      }
      // After the publish the contract cache row carries the published value.
      const current = readLocalProfile();
      return new Map(
        authorIds.map((id) => [id, { name: current.name, handle: `@${current.username}` }]),
      );
    });
    render(<ProfileDashboard />);
    await waitFor(() => expect(screen.getByText('@old_contract')).toBeInTheDocument());
    expect(calls).toBe(1);

    openEditor();
    fireEvent.change(screen.getByLabelText('名前'), { target: { value: 'Renamed Person' } });
    clickSave();

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Renamed Person' })).toBeInTheDocument();
      expect(screen.getByText('@yoshia_kefasu')).toBeInTheDocument();
    });
    await waitFor(() => expect(calls).toBeGreaterThan(1));
    expect(screen.queryByText('@old_contract')).toBeNull();
  });

  it('drops a late contract response that lands after a local save (sequence token)', async () => {
    seedProfile('yoshia_kefasu');
    let releaseFirst: (value: Map<string, { name: string; handle: string }>) => void = () =>
      undefined;
    const firstResponse = new Promise<Map<string, { name: string; handle: string }>>(
      (resolve) => {
        releaseFirst = resolve;
      },
    );
    let calls = 0;
    profileRuntime.loadFeedProfiles.mockImplementation(async (authorIds: readonly string[]) => {
      calls += 1;
      if (calls === 1) return firstResponse;
      return new Map(authorIds.map((id) => [id, { name: 'Renamed Person', handle: '@yoshia_kefasu' }]));
    });
    render(<ProfileDashboard />);
    await waitFor(() => expect(calls).toBe(1));

    openEditor();
    fireEvent.change(screen.getByLabelText('名前'), { target: { value: 'Renamed Person' } });
    clickSave();
    await waitFor(() => expect(readLocalProfile().name).toBe('Renamed Person'));

    // The mount-time contract read lands late with the OLD row: it must be dropped.
    releaseFirst(
      new Map([[SELF, { name: 'Old Contract Name', handle: '@old_contract' }]]),
    );
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Renamed Person' })).toBeInTheDocument(),
    );
    expect(screen.queryByText('@old_contract')).toBeNull();
    expect(screen.getByText('@yoshia_kefasu')).toBeInTheDocument();
  });

  it('keeps the automatic profile ID when saving a new user profile', async () => {
    seedProfile(AUTO_ID);
    render(<ProfileDashboard />);
    openEditor();
    fireEvent.change(screen.getByLabelText('名前'), { target: { value: 'Yoshia Kefasu' } });
    clickSave();

    await waitFor(() => expect(readLocalProfile().name).toBe('Yoshia Kefasu'));
    expect(readLocalProfile().username).toBe(AUTO_ID);
    expect(screen.getByText(`@${AUTO_ID}`)).toBeInTheDocument();
  });
});

describe('profile editor — Discord OAuth app owner (editable username)', () => {
  beforeEach(() => {
    makeOwner();
    seedProfile('old_handle');
  });

  it('lets the owner edit, validate and rename the username', async () => {
    render(<ProfileDashboard />);
    openEditor();

    const field = screen.getByLabelText('ユーザー名') as HTMLInputElement;
    expect(field.readOnly).toBe(false);
    expect(field).not.toHaveAttribute('data-locked');
    expect(field).toHaveAttribute('maxLength', String(FREENET_HANDLE_MAX_BYTES));
    typeUsername('@Yosiakefas');
    clickSave();

    await waitFor(() => expect(readLocalProfile().username).toBe('yosiakefas'));
    expect(readLocalProfile().name).toBe('Yoshia Kefasu');
    expect(handleRuntime.renameFreenetHandle).toHaveBeenCalledWith(
      'old_handle',
      'yosiakefas',
      SELF,
    );
    // The publish receives the renamed username (never the old contract handle).
    await waitFor(() =>
      expect(profileRuntime.publishLocalProfileToFreenet).toHaveBeenCalledWith(
        expect.objectContaining({ username: 'yosiakefas', name: 'Yoshia Kefasu' }),
        expect.anything(),
      ),
    );
    expect(screen.getByText('@yosiakefas')).toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('refuses a handle owned by someone else and saves nothing', async () => {
    handleRuntime.renameFreenetHandle.mockImplementation(async () => ({
      status: 'taken' as const,
      owner: 'OTHER',
    }));
    render(<ProfileDashboard />);
    openEditor();
    typeUsername('yosiakefas');
    clickSave();

    await waitFor(() =>
      expect(screen.getByText('ユーザー名は既に使用されています')).toBeInTheDocument(),
    );
    expect(readLocalProfile().username).toBe('old_handle');
    expect(profileRuntime.publishLocalProfileToFreenet).not.toHaveBeenCalled();
  });

  it('stops before the profile publish when the rename claim fails and keeps the old handle', async () => {
    handleRuntime.renameFreenetHandle.mockImplementation(async () => ({
      status: 'failed' as const,
      reason: 'claim-failed',
      previousHandlePreserved: true,
    }));
    render(<ProfileDashboard />);
    openEditor();
    typeUsername('yosiakefas');
    clickSave();

    await waitFor(() =>
      expect(
        screen.getByText('ユーザー名を変更できませんでした。もう一度お試しください。'),
      ).toBeInTheDocument(),
    );
    expect(readLocalProfile().username).toBe('old_handle');
    expect(profileRuntime.publishLocalProfileToFreenet).not.toHaveBeenCalled();
  });

  it('rejects an empty or non-canonical owner username', async () => {
    render(<ProfileDashboard />);
    openEditor();
    typeUsername('   ');
    clickSave();
    await waitFor(() =>
      expect(screen.getByText('ユーザー名を入力してください')).toBeInTheDocument(),
    );

    typeUsername('a'.repeat(25));
    clickSave();
    await waitFor(() =>
      expect(
        screen.getByText('ユーザー名は半角英数字・_・.で24バイト以内にしてください'),
      ).toBeInTheDocument(),
    );
    expect(readLocalProfile().username).toBe('old_handle');
    expect(handleRuntime.fetchHandleOwnership).not.toHaveBeenCalled();
    expect(handleRuntime.renameFreenetHandle).not.toHaveBeenCalled();
  });

  it('skips the ownership GET and claim for an unchanged owner username', async () => {
    render(<ProfileDashboard />);
    openEditor();
    typeUsername('@OLD_HANDLE');
    clickSave();

    await waitFor(() => expect(readLocalProfile().username).toBe('old_handle'));
    expect(handleRuntime.fetchHandleOwnership).not.toHaveBeenCalled();
    expect(handleRuntime.claimFreenetHandle).not.toHaveBeenCalled();
    expect(handleRuntime.renameFreenetHandle).not.toHaveBeenCalled();
  });

});
