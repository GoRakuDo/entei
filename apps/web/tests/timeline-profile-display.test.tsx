/**
 * Home timeline — display follows the CURRENT local profile.
 * ---------------------------------------------------------------------------
 * A post's stored `authorHandle` / name / avatar are what it looked like at
 * write time, so a rename or a new picture reaches the screen by resolving the
 * local profile at display time:
 * - a past post stored with the old handle renders the new `@username`,
 * - a past post keeps the old picture in storage but shows the current one,
 * - a profile save while the feed is mounted updates every own row immediately,
 * - another author keeps its stored display values.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import TimelineFeed, {
  resetTimelineSessionCacheForTest,
} from '@/components/home/TimelineFeed';
import {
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
}));

function storePost(overrides: Partial<TimelinePost> = {}): TimelinePost {
  const post: TimelinePost = {
    id: 'local-past',
    authorName: 'Yosia Kefasu',
    // The handle that was stored into the post BEFORE the rename.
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
});

afterEach(() => {
  cleanup();
  resetTimelineSessionCacheForTest();
  vi.clearAllMocks();
  localStorage.clear();
  document.documentElement.lang = '';
});

describe('TimelineFeed — author display resolves the local profile', () => {
  it('renders the current local profile name/username and avatar for a post stored with an old handle', async () => {
    setLocalProfileNameAndUsername('Yosia Kefasu', 'yoshia_kefasu');
    setLocalProfileAvatar('/avatars/5.webp');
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
    // write time; the row shows the current local profile picture.
    expect(avatarSrc(rowFor('過去の投稿'))).toBe('/avatars/5.webp');
  });

  it('re-resolves the own profile display when the profile is saved', async () => {
    setLocalProfileNameAndUsername('Yosia Kefasu', 'yoshia_kefasu');
    setLocalProfileAvatar('/avatars/1.webp');
    storePost({ authorId: SELF, authorHandle: '@old_handle' });

    render(<TimelineFeed />);
    await screen.findByText('過去の投稿');
    await waitFor(() =>
      expect(rowFor('過去の投稿').textContent).toContain('@yoshia_kefasu'),
    );

    // The profile editor saves a rename + a new picture while the feed is
    // mounted: `writeLocalProfile` announces it and the feed updates.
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

  it('keeps the stored handle fallback for another author', async () => {
    setLocalProfileNameAndUsername('Yosia Kefasu', 'yoshia_kefasu');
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
    expect(
      row.querySelector('.entei-timeline-author-name')?.textContent,
    ).toBe('Peer');
    expect(
      row.querySelector('.entei-timeline-author-handle')?.textContent,
    ).toBe('@peer_signed');
    expect(avatarSrc(row)).toBe('/avatars/3.webp');
  });

  it('does not repeat the @handle on the name line when an own post has no display profile', async () => {
    setLocalProfileNameAndUsername('Yoshia Kefasu', 'yoshia_kefasu');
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

  it('shows the own display name and handle without duplication', async () => {
    setLocalProfileNameAndUsername('Yoshia Kefasu', 'yoshia_kefasu');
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

  it('falls back to the stored handle when the local profile is a legacy Kitsune placeholder (still no Kitsune)', async () => {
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
});
