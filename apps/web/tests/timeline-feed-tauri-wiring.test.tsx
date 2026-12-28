/**
 * TimelineFeed — Tauri-mode wiring regressions (Wave 2D-2 follow-up).
 * Covers:
 * - local-row delete rollback restores the row in the UI (syncFromStorage);
 * - syncFromStorage keeps remote-parent SQLite replies merged;
 * - a post created on a past UTC day still publishes (no past-day skip).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import TimelineFeed from '@/components/home/TimelineFeed';
import {
  FREENET_OWNER_AUTHOR_ID,
  FreenetTimelineClient,
  utcDayLabel,
  type FreenetTimelineRecord,
} from '@/features/timeline/freenet-timeline';
import type { TimelinePost, TimelineState } from '@/features/timeline/timeline-store';

const toast = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
}));
vi.mock('sonner', () => ({ toast }));

const OWNER = FREENET_OWNER_AUTHOR_ID;
const REMOTE_POST_ID = 'b'.repeat(64);
const DAY_MS = 24 * 60 * 60 * 1000;

const db = vi.hoisted(() => ({
  state: {
    schemaVersion: 1,
    posts: [] as TimelinePost[],
    likedIds: [] as string[],
    comments: [] as TimelineState['comments'],
  } as TimelineState,
  remoteReplies: [] as TimelineState['comments'],
  loadCommentsCalls: 0,
  deleteCalls: 0,
  rollbackCalls: 0,
}));

vi.mock('@/features/player/tauri-bridge', async () => {
  const actual = await import('@/features/player/tauri-bridge');
  return { ...actual, isTauri: () => true };
});

vi.mock('@/features/player/profile/profile-store', async () => {
  const actual = await import('@/features/player/profile/profile-store');
  return { ...actual, loadLocalProfile: async () => actual.readLocalProfile() };
});

vi.mock('@/features/timeline/timeline-store', async () => {
  const actual = await import('@/features/timeline/timeline-store');
  return {
    ...actual,
    loadCanonicalIdMap: vi.fn(async () => ({})),
    loadDeletedTimelineIds: vi.fn(async () => []),
    loadTimelineStateResult: vi.fn(async () => ({
      ok: true as const,
      state: {
        schemaVersion: 1,
        posts: [...db.state.posts],
        likedIds: [...db.state.likedIds],
        comments: [...db.state.comments],
      },
    })),
    loadTimelineState: vi.fn(async () => ({
      schemaVersion: 1,
      posts: [...db.state.posts],
      likedIds: [...db.state.likedIds],
      comments: [...db.state.comments],
    })),
    loadTimelineCommentsForParents: vi.fn(async () => {
      db.loadCommentsCalls += 1;
      return [...db.remoteReplies];
    }),
    deleteLocalTimelineEntry: vi.fn(async (input: { recordId: string }) => {
      db.deleteCalls += 1;
      db.state = {
        ...db.state,
        posts: db.state.posts.filter((post) => post.id !== input.recordId),
        comments: db.state.comments.filter((comment) => comment.id !== input.recordId),
      };
      return { recordId: input.recordId, wireId: null };
    }),
    rollbackLocalTimelineTombstone: vi.fn(async (recordId: string) => {
      db.rollbackCalls += 1;
      if (recordId === 'local-1') {
        db.state = {
          ...db.state,
          posts: [
            {
              id: 'local-1',
              authorName: 'Me',
              authorHandle: '@me',
              authorId: OWNER,
              wireId: 'd'.repeat(64),
              avatar: '/avatars/1.webp',
              message: 'ローカル投稿',
              createdAt: Date.now(),
            },
          ],
        };
      }
      return true;
    }),
    createPostDb: vi.fn(async (message: string) => {
      const createdAt = Date.now() - 2 * DAY_MS;
      const post: TimelinePost = {
        id: 'local-old-post',
        authorName: 'Me',
        authorHandle: '@me',
        authorId: OWNER,
        avatar: '/avatars/1.webp',
        message,
        createdAt,
      };
      db.state = { ...db.state, posts: [post, ...db.state.posts] };
      return post;
    }),
  };
});

vi.mock('@/features/timeline/freenet-profile-runtime', () => ({
  hydrateLocalProfileFromFreenet: async () => false,
  loadFeedProfileAvatars: async () => ({ urls: new Map(), failed: false }),
  loadFeedProfileLastActive: async () => new Map(),
  loadFeedProfiles: async () => new Map(),
}));

vi.mock('@/features/timeline/freenet-identity-backup-runtime', () => ({
  publishStoredIdentityBackup: async () => ({ status: 'local-only' as const }),
}));

vi.mock('@/features/timeline/freenet-migration', () => ({
  FREENET_LEGACY_MIGRATION_KEY: 'legacy-key',
  createLocalStorageMigrationStore: () => ({}),
  migrateLocalPostsToContract: async () => ({}),
  migrateRetiredContractsToCurrent: async () => ({}),
  retiredChunkLabelCandidates: () => [],
}));

vi.mock('@/features/timeline/person-bundle-runtime', () => ({
  noteOwnLikedPostIds: () => undefined,
  publishOwnPersonBundle: async () => undefined,
  recordOwnSignedPost: () => undefined,
  syncOwnPersonBundle: async () => null,
}));

vi.mock('@/features/timeline/freenet-activity', () => ({
  recordTimelineReactionDb: async () => false,
  recordTimelineViewDb: async () => false,
}));

vi.mock('@/features/player/profile/discord-avatar-migration', () => ({
  adoptSavedDiscordAvatarOnce: async () => null,
}));

const identityStub = vi.hoisted(() => ({
  signed: null as FreenetTimelineRecord | null,
  signInputs: [] as Array<Record<string, unknown>>,
}));
vi.mock('@/features/timeline/freenet-identity', () => ({
  identityRuntimeAvailable: () => false,
  fetchFreenetIdentityStatus: async () => ({
    exists: true,
    unlocked: true,
    authorId: FREENET_OWNER_AUTHOR_ID,
    pubkeyHex: 'aa'.repeat(32),
    profileContractId: null,
  }),
  signFreenetTimelineRecord: async (input: Record<string, unknown>) => {
    identityStub.signInputs.push(input);
    return identityStub.signed;
  },
}));

function stubRemote(records: unknown[]): void {
  vi.spyOn(FreenetTimelineClient.prototype, 'subscribe').mockImplementation(
    async (listener) => {
      (listener as (r: unknown[]) => void)(records);
      return false;
    },
  );
  vi.spyOn(FreenetTimelineClient.prototype, 'disconnect').mockImplementation(
    () => undefined,
  );
}

const remotePost = {
  id: REMOTE_POST_ID,
  kind: 'post' as const,
  author: 'e'.repeat(44),
  name: 'Peer',
  handle: '@peer',
  message: 'リモート投稿',
  created_at: Date.now() - 5_000,
  parent: null,
  reply_to_copy: null,
  pubkey: 'ab'.repeat(32),
  sig: 'cd'.repeat(32),
};

beforeEach(() => {
  localStorage.clear();
  document.documentElement.lang = 'id';
  db.state = { schemaVersion: 1, posts: [], likedIds: [], comments: [] };
  db.remoteReplies = [];
  db.loadCommentsCalls = 0;
  db.deleteCalls = 0;
  db.rollbackCalls = 0;
  identityStub.signed = null;
  identityStub.signInputs = [];
  toast.error.mockClear();
  window.history.replaceState({ index: 0 }, '');
  global.ResizeObserver = vi.fn(function () {
    return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
  }) as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Element.prototype.releasePointerCapture = vi.fn();
  Element.prototype.setPointerCapture = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals?.();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function openDeleteMenu(trigger: HTMLElement): Promise<HTMLElement> {
  fireEvent.pointerDown(trigger, { pointerType: 'mouse', button: 0 });
  return (await screen.findByRole('menuitem', { name: 'Hapus' })) as HTMLElement;
}

describe('TimelineFeed Tauri wiring', () => {
  it('restores the local post in the UI after a failed delete rollback', async () => {
    db.state = {
      schemaVersion: 1,
      posts: [
        {
          id: 'local-1',
          authorName: 'Me',
          authorHandle: '@me',
          authorId: OWNER,
          wireId: 'd'.repeat(64),
          avatar: '/avatars/1.webp',
          message: 'ローカル投稿',
          createdAt: Date.now(),
        },
      ],
      likedIds: [],
      comments: [],
    };
    stubRemote([]);
    identityStub.signed = {
      id: 'f'.repeat(64),
      kind: 'delete',
      author: OWNER,
      name: 'Me',
      handle: '@me',
      message: 'delete',
      created_at: Date.now(),
      parent: 'd'.repeat(64),
      reply_to_copy: null,
      pubkey: 'ab'.repeat(32),
      sig: 'cd'.repeat(32),
    };
    vi.spyOn(FreenetTimelineClient.prototype, 'publishRecord').mockResolvedValue(
      false,
    );

    render(<TimelineFeed />);
    const postText = await screen.findByText('ローカル投稿');
    const row = postText.closest('li') as HTMLElement;
    const trigger = await within(row).findByRole('button', {
      name: 'Opsi postingan',
    });
    fireEvent.click(await openDeleteMenu(trigger));

    await waitFor(() => {
      expect(db.rollbackCalls).toBe(1);
    });
    // The row comes back immediately from SQLite via syncFromStorage.
    expect(await screen.findByText('ローカル投稿')).toBeTruthy();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it('keeps remote-parent SQLite replies after syncFromStorage replaces comments', async () => {
    db.remoteReplies = [
      {
        id: 'local-reply-1',
        postId: REMOTE_POST_ID,
        author: { name: 'Me', handle: '@me', avatar: '/avatars/1.webp' },
        text: 'SQLite返信',
        createdAt: Date.now() - 1_000,
        authorId: OWNER,
      },
    ];
    stubRemote([remotePost]);

    const { container } = render(<TimelineFeed />);
    const postText = await screen.findByText('リモート投稿');
    await waitFor(() => {
      expect(db.loadCommentsCalls).toBeGreaterThan(0);
    });

    // Pull-to-refresh runs syncFromStorage (which replaces comments wholesale);
    // the remote-parent SQLite replies must be merged back in.
    const root = container.querySelector('.entei-timeline-root') as HTMLElement;
    fireEvent.touchStart(root, { touches: [{ clientY: 0 }] });
    fireEvent.touchMove(root, { touches: [{ clientY: 80 }] });
    fireEvent.touchEnd(root);
    await waitFor(() => {
      expect(db.loadCommentsCalls).toBeGreaterThan(1);
    });

    fireEvent.click(postText);
    expect(await screen.findByText('SQLite返信')).toBeTruthy();
  });

  it('publishes a post whose created_at is on a past UTC day (no past-day skip)', async () => {
    const oldDay = utcDayLabel(Date.now() - 2 * DAY_MS);
    identityStub.signed = {
      id: '9'.repeat(64),
      kind: 'post',
      author: OWNER,
      name: 'Me',
      handle: '@me',
      message: '日跨ぎ投稿',
      created_at: Date.now() - 2 * DAY_MS,
      parent: null,
      reply_to_copy: null,
      pubkey: 'ab'.repeat(32),
      sig: 'cd'.repeat(32),
    };
    stubRemote([]);
    const publishSpy = vi
      .spyOn(FreenetTimelineClient.prototype, 'publishRecord')
      .mockResolvedValue(true);

    render(<TimelineFeed />);
    const textarea = await screen.findByPlaceholderText(
      'Tulis di sini untuk membuat pos!',
    );
    fireEvent.change(textarea, { target: { value: '日跨ぎ投稿' } });
    fireEvent.click(screen.getByRole('button', { name: 'Terbitkan pos' }));

    await waitFor(() => {
      expect(publishSpy).toHaveBeenCalledTimes(1);
    });
    expect(
      identityStub.signInputs.some(
        (input) => input.kind === 'post' && input.message === '日跨ぎ投稿',
      ),
    ).toBe(true);
    const [, day] = publishSpy.mock.calls[0]!;
    expect(day).toBe(oldDay);
  });
});
