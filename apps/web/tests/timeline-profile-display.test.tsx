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
  setLocalProfileAvatar,
  setLocalProfileNameAndUsername,
  setLocalProfileUsername,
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
}));

function storePost(overrides: Partial<TimelinePost> = {}): TimelinePost {
  const post: TimelinePost = {
    id: 'local-past',
    authorName: 'Yosia Kefasu',
    // The handle that was signed into the post BEFORE the rename.
    authorHandle: '@yoshia_kefasu',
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
  vi.clearAllMocks();
  localStorage.clear();
  document.documentElement.lang = '';
});

describe('TimelineFeed — own posts follow the current profile', () => {
  it('renders the new @username and avatar for a post signed with the old handle', async () => {
    setLocalProfileNameAndUsername('Yosia Kefasu', 'yoshia_kefasu');
    setLocalProfileAvatar('/avatars/5.webp');
    storePost();

    render(<TimelineFeed />);
    await screen.findByText('過去の投稿');

    const row = rowFor('過去の投稿');
    expect(row.textContent).toContain('@yoshia_kefasu');
    expect(row.textContent).not.toContain('@old_handle');
    // The stored picture (`/avatars/1.webp`) is only what it looked like at
    // write time; the row shows the current local profile picture.
    expect(avatarSrc(row)).toBe('/avatars/5.webp');
  });

  it('updates an already-rendered row when the profile is saved', async () => {
    setLocalProfileNameAndUsername('Yosia Kefasu', 'yoshia_kefasu');
    setLocalProfileAvatar('/avatars/1.webp');
    storePost({ authorHandle: '@yoshia_kefasu' });

    render(<TimelineFeed />);
    await screen.findByText('過去の投稿');
    expect(rowFor('過去の投稿').textContent).toContain('@yoshia_kefasu');

    // The profile editor saves a rename + a new picture while the feed is
    // mounted: `writeLocalProfile` announces it and the feed re-reads it.
    act(() => {
      setLocalProfileUsername('renamed_handle');
      setLocalProfileAvatar('/avatars/9.webp');
    });

    await waitFor(() => {
      const row = rowFor('過去の投稿');
      expect(row.textContent).toContain('@renamed_handle');
      expect(avatarSrc(row)).toBe('/avatars/9.webp');
    });
  });

  it('keeps the signed fallback for another author without a fetched profile', async () => {
    setLocalProfileNameAndUsername('Yosia Kefasu', 'yoshia_kefasu');
    // A row written by someone else on this device's store: it is not ours, so
    // the signed values stay until their profile is fetched.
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
    expect(avatarSrc(row)).toBe('/avatars/3.webp');
  });
});
