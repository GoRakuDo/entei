/**
 * Home timeline — display follows the CURRENT profile.
 * ---------------------------------------------------------------------------
 * A post's signed `handle`/name/avatar are immutable (the contract verifies
 * them), so a rename or a new picture can only reach the screen by re-resolving
 * the author's profile at display time. This file pins that behaviour on the
 * real island:
 * - a past post signed with the old handle renders the new `@username`,
 * - a past post keeps the old picture in storage but shows the current one,
 * - a profile save while the feed is mounted updates every own row immediately,
 * - another author without a fetched profile keeps the signed fallback.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import TimelineFeed from '@/components/home/TimelineFeed';
import {
  markLocalProfileSynced,
  readLocalProfile,
  setLocalProfileAvatar,
  setLocalProfileNameAndUsername,
} from '@/features/player/profile/profile-store';
import { TIMELINE_STORAGE_KEY, type TimelinePost } from '@/features/timeline/timeline-store';

/** This device's identity id, so the local posts can be recognised as ours. */
const SELF = 'SELF_IDENTITY';

vi.mock('@/features/timeline/freenet-identity', () => ({
  fetchFreenetIdentityStatus: async () => ({
    exists: true,
    unlocked: true,
    authorId: SELF,
    pubkeyHex: null,
    profileContractId: null,
  }),
  identityRuntimeAvailable: () => false,
  signFreenetPost: async () => null,
  signFreenetTimelineRecord: async () => null,
}));

const profileRuntime = vi.hoisted(() => ({
  hydrateLocalProfileFromFreenet: vi.fn(async (_authorId?: string | null) => false),
  serializeProfileSync: vi.fn(<T,>(run: () => Promise<T>) => run()),
  setProfilePublishedHook: vi.fn(),
  loadFeedProfiles: vi.fn(async (_authorIds: readonly string[]) =>
    new Map<string, { name: string; handle: string }>()),
  loadFeedProfileAvatars: vi.fn(async (_authorIds: readonly string[]) => ({
    urls: new Map<string, string | null>(),
    failed: false,
  })),
}));
vi.mock('@/features/timeline/freenet-profile-runtime', () => profileRuntime);

function storePost(overrides: Partial<TimelinePost> = {}): TimelinePost {
  const post: TimelinePost = {
    id: 'local-past',
    authorName: 'Yosia Kefasu',
    // The handle that was signed into the post BEFORE the rename.
    authorHandle: '@old_handle',
    avatar: '/avatars/1.webp',
    message: '過去の投稿',
    createdAt: Date.now(),
    ...overrides,
  };
  localStorage.setItem(
    TIMELINE_STORAGE_KEY,
    JSON.stringify({ schemaVersion: 1, posts: [post], likedIds: [] }),
  );
  return post;
}

/** The rendered feed row for `message`. */
function rowFor(message: string): HTMLElement {
  const node = screen.getByText(message);
  const row = node.closest('li');
  expect(row).not.toBeNull();
  return row as HTMLElement;
}

function avatarSrc(row: HTMLElement): string | null {
  return row.querySelector('img')?.getAttribute('src') ?? null;
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.lang = 'ja';
  window.history.replaceState({ index: 0 }, '');
  profileRuntime.hydrateLocalProfileFromFreenet.mockImplementation(async () => false);
  profileRuntime.loadFeedProfiles.mockImplementation(async () => new Map());
  profileRuntime.loadFeedProfileAvatars.mockImplementation(async () => ({
    urls: new Map<string, string | null>(),
    failed: false,
  }));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
  document.documentElement.lang = '';
});

describe('TimelineFeed — author display resolves the account profile', () => {
  it('renders the Freenet account profile name/username and avatar for a post signed with an old handle', async () => {
    setLocalProfileNameAndUsername('Yosia Kefasu', 'yoshia_kefasu');
    setLocalProfileAvatar('/avatars/5.webp');
    profileRuntime.loadFeedProfiles.mockImplementation(
      async (authorIds: readonly string[]) =>
        new Map(
          authorIds.map((id: string) => [
            id,
            { name: 'Yosia Kefasu', handle: '@yoshia_kefasu' },
          ]),
        ),
    );
    storePost({ authorId: SELF });

    render(<TimelineFeed />);
    await screen.findByText('過去の投稿');

    await waitFor(() => {
      const row = rowFor('過去の投稿');
      expect(row.textContent).toContain('Yosia Kefasu');
      expect(row.textContent).toContain('@yoshia_kefasu');
      expect(row.textContent).not.toContain('@old_handle');
    });
    // The stored picture (`/avatars/1.webp`) is only what it looked like at
    // write time; the row shows the current local mirror picture.
    expect(avatarSrc(rowFor('過去の投稿'))).toBe('/avatars/5.webp');
    expect(profileRuntime.hydrateLocalProfileFromFreenet).toHaveBeenCalledWith(SELF);
  });

  it('re-resolves the own account profile display when the profile is saved', async () => {
    setLocalProfileNameAndUsername('Yosia Kefasu', 'yoshia_kefasu');
    setLocalProfileAvatar('/avatars/1.webp');
    // The account profile follows what the editor published (local mirror).
    profileRuntime.loadFeedProfiles.mockImplementation(
      async (authorIds: readonly string[]) =>
        new Map(
          authorIds.map((id: string) => [
            id,
            { name: 'Yosia Kefasu', handle: `@${readLocalProfile().username}` },
          ]),
        ),
    );
    storePost({ authorId: SELF, authorHandle: '@old_handle' });

    render(<TimelineFeed />);
    await screen.findByText('過去の投稿');
    await waitFor(() =>
      expect(rowFor('過去の投稿').textContent).toContain('@yoshia_kefasu'),
    );

    // The profile editor saves a rename + a new picture while the feed is
    // mounted: `writeLocalProfile` announces it and the feed re-resolves.
    act(() => {
      setLocalProfileNameAndUsername('Yosia Kefasu', 'renamed_handle');
      setLocalProfileAvatar('/avatars/9.webp');
    });

    await waitFor(() => {
      const row = rowFor('過去の投稿');
      expect(row.textContent).toContain('@renamed_handle');
      expect(avatarSrc(row)).toBe('/avatars/9.webp');
    });
  });

  it('keeps the signed handle fallback for another author without a fetched profile', async () => {
    setLocalProfileNameAndUsername('Yosia Kefasu', 'yoshia_kefasu');
    // A row written by someone else: not ours, signed fallback until fetched.
    storePost({
      id: 'local-peer',
      authorName: 'Peer',
      authorHandle: '@peer_signed',
      avatar: '/avatars/3.webp',
      authorId: 'PEER_IDENTITY',
      message: '他人の投稿',
    });

    render(<TimelineFeed />);
    await screen.findByText('他人の投稿');

    const row = rowFor('他人の投稿');
    expect(row.textContent).toContain('@peer_signed');
    // The row's own display name is shown above the handle, never a duplicate
    // `@handle` on both lines.
    expect(
      row.querySelector('.entei-timeline-author-name')?.textContent,
    ).toBe('Peer');
    expect(
      row.querySelector('.entei-timeline-author-handle')?.textContent,
    ).toBe('@peer_signed');
    expect(avatarSrc(row)).toBe('/avatars/3.webp');
  });

  it('does not repeat the @handle on the name line when an own post has no fetched profile', async () => {
    setLocalProfileNameAndUsername('Yoshia Kefasu', 'yoshia_kefasu');
    // Wire echo of our own post (signed authorName is the handle) and no profile
    // resolved yet: the local profile (SSOT) fills name + @UID immediately so
    // the name line is the display name and never duplicates `@handle`.
    storePost({
      authorId: SELF,
      authorName: '@yosiakefas',
      authorHandle: '@yosiakefas',
      message: '自分の投稿',
    });

    render(<TimelineFeed />);
    await screen.findByText('自分の投稿');

    await waitFor(() => {
      const row = rowFor('自分の投稿');
      expect(
        row.querySelector('.entei-timeline-author-name')?.textContent,
      ).toBe('Yoshia Kefasu');
      expect(
        row.querySelector('.entei-timeline-author-handle')?.textContent,
      ).toBe('@yoshia_kefasu');
      expect(row.textContent).not.toContain('@@');
    });
  });

  it('shows the own display name and handle without duplication when the profile is unresolved', async () => {
    setLocalProfileNameAndUsername('Yoshia Kefasu', 'yoshia_kefasu');
    // Own post signed with an older handle: with no fetched contract profile,
    // the latest local profile (SSOT) wins immediately.
    storePost({
      authorId: SELF,
      authorName: 'Yoshia Kefasu',
      authorHandle: '@yosiakefas',
      message: '自分のローカル投稿',
    });

    render(<TimelineFeed />);
    await screen.findByText('自分のローカル投稿');

    await waitFor(() => {
      const row = rowFor('自分のローカル投稿');
      expect(
        row.querySelector('.entei-timeline-author-name')?.textContent,
      ).toBe('Yoshia Kefasu');
      expect(
        row.querySelector('.entei-timeline-author-handle')?.textContent,
      ).toBe('@yoshia_kefasu');
    });
  });

  it('shows the account profile or signed handle — never a legacy Kitsune local placeholder', async () => {
    // Device B: the local profile still holds a legacy random placeholder.
    setLocalProfileNameAndUsername('Kitsune-LJSV', 'kitsune_ljsv');
    storePost({
      authorId: SELF,
      authorName: 'Kitsune-LJSV',
      authorHandle: '@yosiakefas',
      message: '端末Aで作った投稿',
    });

    profileRuntime.loadFeedProfiles.mockImplementation(
      async (authorIds: readonly string[]) =>
        new Map(
          authorIds.map((id: string) => [
            id,
            { name: 'Yosia', handle: '@yosiakefas' },
          ]),
        ),
    );

    render(<TimelineFeed />);
    await screen.findByText('端末Aで作った投稿');

    await waitFor(() => {
      const row = rowFor('端末Aで作った投稿');
      expect(row.textContent).toContain('Yosia');
      expect(row.textContent).toContain('@yosiakefas');
      expect(row.textContent).not.toContain('Kitsune');
    });
  });

  it('falls back to the signed handle when no account profile is available (still no Kitsune)', async () => {
    setLocalProfileNameAndUsername('Kitsune-LJSV', 'kitsune_ljsv');
    storePost({
      authorId: SELF,
      authorName: 'Kitsune-LJSV',
      authorHandle: '@yosiakefas',
      message: 'プロフィール未取得の投稿',
    });

    render(<TimelineFeed />);
    await screen.findByText('プロフィール未取得の投稿');

    await waitFor(() => {
      const row = rowFor('プロフィール未取得の投稿');
      expect(row.textContent).toContain('@yosiakefas');
      expect(row.textContent).not.toContain('Kitsune');
    });
  });

  it('prefers the fetched Freenet profile contract over a clean local profile (cross-device UID)', async () => {
    setLocalProfileNameAndUsername('Yoshia Kefasu', 'old_local_uid');
    const current = readLocalProfile();
    markLocalProfileSynced({
      name: current.name,
      username: current.username,
      bio: current.bio,
      avatar: current.avatar,
    });
    profileRuntime.loadFeedProfiles.mockImplementation(
      async (authorIds: readonly string[]) =>
        new Map(
          authorIds.map((id: string) => [
            id,
            { name: 'Yoshia Kefasu', handle: '@device_a_uid' },
          ]),
        ),
    );
    storePost({ authorId: SELF, authorHandle: '@old_local_uid' });

    render(<TimelineFeed />);
    await screen.findByText('過去の投稿');
    await waitFor(() => {
      expect(rowFor('過去の投稿').textContent).toContain('@device_a_uid');
    });
  });

  it('lets an unpublished local edit override the fetched contract (dirty)', async () => {
    profileRuntime.loadFeedProfiles.mockImplementation(
      async (authorIds: readonly string[]) =>
        new Map(
          authorIds.map((id: string) => [
            id,
            { name: 'Yoshia Kefasu', handle: '@device_a_uid' },
          ]),
        ),
    );
    setLocalProfileNameAndUsername('Yoshia Kefasu', 'fresh_local_uid');
    storePost({ authorId: SELF, authorHandle: '@device_a_uid' });

    render(<TimelineFeed />);
    await screen.findByText('過去の投稿');
    await waitFor(() => {
      expect(rowFor('過去の投稿').textContent).toContain('@fresh_local_uid');
    });
  });

  it('does not treat a legitimate @kitsuneacademy handle as a placeholder', async () => {
    setLocalProfileNameAndUsername('Kitsune Academy', 'kitsuneacademy');
    storePost({ authorId: SELF, authorHandle: '@old_handle' });

    render(<TimelineFeed />);
    await screen.findByText('過去の投稿');
    await waitFor(() => {
      const row = rowFor('過去の投稿');
      expect(row.textContent).toContain('Kitsune Academy');
      expect(row.textContent).toContain('@kitsuneacademy');
    });
  });

  it('falls back to the local profile when the fetched contract entry normalizes to empty', async () => {
    setLocalProfileNameAndUsername('Yoshia Kefasu', 'yosiakefas');
    const current = readLocalProfile();
    markLocalProfileSynced({
      name: current.name,
      username: current.username,
      bio: current.bio,
      avatar: current.avatar,
    });
    // Remote entry exists but carries placeholders only (normalizes to empty).
    profileRuntime.loadFeedProfiles.mockImplementation(
      async (authorIds: readonly string[]) =>
        new Map(
          authorIds.map((id: string) => [
            id,
            { name: 'Kitsune-LJSV', handle: '@kitsune_ljsv' },
          ]),
        ),
    );
    storePost({ authorId: SELF, authorHandle: '@kitsune_ljsv' });

    render(<TimelineFeed />);
    await screen.findByText('過去の投稿');
    await waitFor(() => {
      const row = rowFor('過去の投稿');
      expect(row.textContent).toContain('Yoshia Kefasu');
      expect(row.textContent).toContain('@yosiakefas');
      expect(row.textContent).not.toContain('Kitsune');
      expect(row.textContent).not.toContain('kitsune_ljsv');
    });
  });
});
