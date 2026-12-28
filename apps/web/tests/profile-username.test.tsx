/**
 * Profile editor — username input lock / owner editing (local profile).
 * ---------------------------------------------------------------------------
 * - General users: the username input is prefilled with the automatic profile
 *   ID (`YYYYMMDD.NNNNNN`) and locked (readOnly).
 * - Discord OAuth app owner: the input stays editable; canonical validation
 *   runs before saving the local profile.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ProfileDashboard from '@/components/player/ProfileDashboard';
import {
  hasUnpublishedLocalProfileChanges,
  localAvatarEditedAt,
  markLocalProfileDirty,
  PROFILE_HANDLE_MAX_BYTES,
  readLocalProfile,
  restoreLocalProfile,
  setLocalProfileAvatar,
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
    restoreLocalProfile(readLocalProfile(), { dirty: false });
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

  it('saves the display name and keeps the username', async () => {
    seedProfile('yoshia_kefasu');
    render(<ProfileDashboard />);
    openEditor();
    fireEvent.change(screen.getByLabelText('名前'), { target: { value: 'Renamed Person' } });
    clickSave();

    await waitFor(() => expect(readLocalProfile().name).toBe('Renamed Person'));
    expect(readLocalProfile().username).toBe('yoshia_kefasu');
    expect(screen.getByText('@yoshia_kefasu')).toBeInTheDocument();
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

  it('lets the owner edit, validate and rename the username', async () => {
    render(<ProfileDashboard />);
    openEditor();

    const field = screen.getByLabelText('ユーザー名') as HTMLInputElement;
    expect(field.readOnly).toBe(false);
    expect(field).not.toHaveAttribute('data-locked');
    expect(field).toHaveAttribute('maxLength', String(PROFILE_HANDLE_MAX_BYTES));
    typeUsername('@Yosiakefas');
    clickSave();

    await waitFor(() => expect(readLocalProfile().username).toBe('yosiakefas'));
    expect(readLocalProfile().name).toBe('Yoshia Kefasu');
    expect(screen.getByText('@yosiakefas')).toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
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
  });

  it('saves an unchanged owner username', async () => {
    render(<ProfileDashboard />);
    openEditor();
    typeUsername('@OLD_HANDLE');
    clickSave();

    await waitFor(() => expect(readLocalProfile().username).toBe('old_handle'));
  });
});
