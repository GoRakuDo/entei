/**
 * Profile editor — username input lock / owner editing.
 * ---------------------------------------------------------------------------
 * - General users: the username input is prefilled with the automatic profile
 *   ID (`YYYYMMDD.NNNNNN`) and locked (readOnly) — no ownership GET / claim.
 * - Discord OAuth app owner: the input stays editable and the old claim flow
 *   (ownership pre-check, claim, taken error, identity handle repin) runs.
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
  readIdentityHandle,
  updateIdentityHandle,
} from '@/features/timeline/freenet-identity-handle';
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

const profileRuntime = vi.hoisted(() => ({
  publishLocalProfileToFreenet: vi.fn(async () => ({ status: 'skipped' as const })),
  readOwnSharedAvatar: vi.fn(async () => null),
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
  identity.fetchFreenetIdentityStatus.mockImplementation(async () => ({
    exists: true,
    unlocked: true,
    authorId: SELF,
    pubkeyHex: 'aa'.repeat(38),
    profileContractId: null,
  }));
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

  it('lets the owner edit, validate, claim and repin the username', async () => {
    handleRuntime.fetchHandleOwnership.mockImplementation(async () => ({
      owner: SELF,
      claimed: true,
    }));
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
    expect(handleRuntime.fetchHandleOwnership).toHaveBeenCalledWith('yosiakefas');
    expect(handleRuntime.claimFreenetHandle).toHaveBeenCalledWith('yosiakefas');
    expect(readIdentityHandle(SELF)).toBe('@yosiakefas');
    expect(screen.getByText('@yosiakefas')).toBeInTheDocument();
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
    expect(readLocalProfile().username).toBe('old_handle');
    expect(handleRuntime.claimFreenetHandle).not.toHaveBeenCalled();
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
  });

  it('skips the ownership GET and claim for an unchanged owner username', async () => {
    render(<ProfileDashboard />);
    openEditor();
    typeUsername('@OLD_HANDLE');
    clickSave();

    await waitFor(() => expect(readLocalProfile().username).toBe('old_handle'));
    expect(handleRuntime.fetchHandleOwnership).not.toHaveBeenCalled();
    expect(handleRuntime.claimFreenetHandle).not.toHaveBeenCalled();
  });

  it('does not repin the identity handle when the username is unchanged', async () => {
    updateIdentityHandle(SELF, '@stale_pin');
    render(<ProfileDashboard />);
    openEditor();
    typeUsername('@OLD_HANDLE');
    clickSave();

    await waitFor(() => expect(readLocalProfile().username).toBe('old_handle'));
    expect(readIdentityHandle(SELF)).toBe('@stale_pin');
    expect(identity.fetchFreenetIdentityStatus).not.toHaveBeenCalled();
  });
});
