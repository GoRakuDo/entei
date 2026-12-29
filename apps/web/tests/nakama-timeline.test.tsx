/**
 * TimelineFeed — Nakama P2P wiring (Tauri runtime).
 * Verifies the feed reads `nakama_list_timeline`, resolves authors from the
 * latest FeedView profile, publishes through `nakama_publish_post` and routes
 * the owner delete menu through `nakama_master_drop` (with rollback + toast on
 * failure).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import TimelineFeed from '@/components/home/TimelineFeed';
import { OWNER_AUTHOR_ID } from '@/features/onboarding/discord-user-id';
import { resetNakamaAvatarCacheForTest } from '@/features/nakama/entei-nakama-client';

const toast = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
}));
vi.mock('sonner', () => ({ toast }));

const IDENTITY = {
  exists: true,
  unlocked: true,
  authorId: 'author-a',
  pubkeyHex: 'aa'.repeat(32),
  profileContractId: null,
};

function profile(
  authorId: string,
  displayName: string,
  handle: string,
  blobHash: string | null = null,
) {
  return {
    authorId,
    displayName,
    handle,
    bio: '',
    blobHash,
    version: 1,
    updatedAtMs: 1,
  };
}

function post(
  id: string,
  author: ReturnType<typeof profile>,
  message: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    caseId: 'TimeLineBoard-2026-12-29',
    binderId: 'TimeLine-2026-12-29T03:05:59.123',
    authorId: author.authorId,
    author,
    message,
    commentsEnabled: true,
    createdAtMs: 500,
    likeCount: 0,
    likedByMe: false,
    comments: [],
    ...extra,
  };
}

const PUBLISHED = {
  id: 'published-1',
  schemaVersion: 1,
  caseId: 'TimeLineBoard-2026-12-29',
  binderId: null,
  kind: 'entei.timeline.post',
  policy: 'immutable',
  authorId: 'author-a',
  parentId: null,
  createdAtMs: 900,
  version: 1,
  body: { message: '新しい投稿', comments_enabled: false },
  blobHash: null,
};

function installTauri(handlers: Record<string, (args: Record<string, unknown>) => unknown>) {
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
  localStorage.clear();
  localStorage.setItem('entei.profile.v1', JSON.stringify({
    schemaVersion: 1,
    name: 'Yosia',
    username: 'yosia',
    bio: '',
    avatar: '/avatars/1.webp',
  }));
  document.documentElement.lang = 'id';
  window.history.replaceState({ index: 0 }, '');
  resetNakamaAvatarCacheForTest();
  toast.error.mockClear();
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
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.clearAllMocks();
  localStorage.clear();
  resetNakamaAvatarCacheForTest();
});

describe('TimelineFeed — Nakama feed (Tauri)', () => {
  it('loads the FeedView with latest profile display and fails closed on a bad avatar blob', async () => {
    const { calls } = installTauri({
      freenet_identity_status: () => IDENTITY,
      'plugin:entei-nakama|nakama_get_profile': () => null,
      'plugin:entei-nakama|nakama_list_timeline': () => ({
        generatedAtMs: 1000,
        days: 14,
        posts: [
          post('post-1', profile('author-b', 'Kitsune-A9K2', '@alice', 'bad-blob'), 'こんにちはナカマ'),
        ],
      }),
      'plugin:entei-nakama|nakama_get_blob': () => {
        throw new Error('avatar blob is not a WebP image');
      },
    });
    render(<TimelineFeed />);

    const message = await screen.findByText('こんにちはナカマ');
    const row = message.closest('li') as HTMLElement;
    expect(row).toBeTruthy();
    // Latest profile replaces the legacy placeholder; rejected blob renders
    // "avatar none" without crashing.
    expect(row.textContent).toContain('alice');
    expect(row.textContent).toContain('@alice');
    expect(row.textContent).not.toMatch(/kitsune/i);
    expect(calls).toContainEqual({
      command: 'plugin:entei-nakama|nakama_list_timeline',
      args: { days: 14, limit: 200 },
    });
  });

  it('publishes through nakama_publish_post and reloads the feed', async () => {
    let posts = [post('post-1', profile('author-b', 'Bob', '@bob'), '既存の投稿')];
    const { calls } = installTauri({
      freenet_identity_status: () => IDENTITY,
      'plugin:entei-nakama|nakama_get_profile': () => null,
      'plugin:entei-nakama|nakama_list_timeline': () => ({
        generatedAtMs: 1000,
        days: 14,
        posts: [...posts],
      }),
      'plugin:entei-nakama|nakama_publish_post': (args) => {
        posts = [
          post('published-1', profile('author-a', 'Yosia', '@yosia'), String(args.message)),
          ...posts,
        ];
        return PUBLISHED;
      },
    });
    render(<TimelineFeed />);
    await screen.findByText('既存の投稿');

    fireEvent.change(
      screen.getByPlaceholderText('Tulis di sini untuk membuat pos!'),
      { target: { value: '新しい投稿' } },
    );
    fireEvent.click(screen.getByRole('button', { name: 'Terbitkan pos' }));

    expect(await screen.findByText('新しい投稿')).toBeTruthy();
    expect(calls).toContainEqual({
      command: 'plugin:entei-nakama|nakama_publish_post',
      args: { message: '新しい投稿', commentsEnabled: false },
    });
    expect(
      (screen.getByPlaceholderText('Tulis di sini untuk membuat pos!') as HTMLTextAreaElement)
        .value,
    ).toBe('');
  });

  it('publishes a comment through nakama_publish_comment with the parent replyToCopy summary', async () => {
    const { calls } = installTauri({
      freenet_identity_status: () => IDENTITY,
      'plugin:entei-nakama|nakama_get_profile': () => null,
      'plugin:entei-nakama|nakama_list_timeline': () => ({
        generatedAtMs: 1000,
        days: 14,
        posts: [post('post-1', profile('author-b', 'Bob', '@bob'), '親の投稿')],
      }),
      'plugin:entei-nakama|nakama_publish_comment': () => ({
        ...PUBLISHED,
        id: 'comment-1',
        kind: 'entei.timeline.comment',
        parentId: 'post-1',
        body: { message: '返信', reply_to_copy: '親の投稿' },
      }),
    });
    render(<TimelineFeed />);
    fireEvent.click(await screen.findByText('親の投稿'));
    fireEvent.change(await screen.findByPlaceholderText('Balas dengan pos'), {
      target: { value: '返信' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Kirim balasan' }));

    await waitFor(() =>
      expect(calls).toContainEqual({
        command: 'plugin:entei-nakama|nakama_publish_comment',
        args: {
          parentPostId: 'post-1',
          message: '返信',
          replyToCopy: '親の投稿',
        },
      }),
    );
  });

  it('owner delete calls nakama_master_drop and removes the row on success', async () => {
    installTauri({
      freenet_identity_status: () => ({ ...IDENTITY, authorId: OWNER_AUTHOR_ID }),
      'plugin:entei-nakama|nakama_get_profile': () => null,
      'plugin:entei-nakama|nakama_list_timeline': () => ({
        generatedAtMs: 1000,
        days: 14,
        posts: [post('post-1', profile(OWNER_AUTHOR_ID, 'Yosia', '@yosia'), '消す投稿')],
      }),
      'plugin:entei-nakama|nakama_master_drop': () => ({
        version: 1,
        removedFiles: 1,
        removedBlobs: 0,
        removedOutbox: 0,
        compactionWarning: null,
      }),
    });
    render(<TimelineFeed />);
    const row = (await screen.findByText('消す投稿')).closest('li') as HTMLElement;
    const trigger = within(row).getByRole('button', { name: 'Opsi postingan' });
    fireEvent.pointerDown(trigger, { pointerType: 'mouse', button: 0 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Hapus' }));
    await waitFor(() => {
      expect(screen.queryByText('消す投稿')).toBeNull();
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('owner delete failure restores the row and shows toast.error', async () => {
    installTauri({
      freenet_identity_status: () => ({ ...IDENTITY, authorId: OWNER_AUTHOR_ID }),
      'plugin:entei-nakama|nakama_get_profile': () => null,
      'plugin:entei-nakama|nakama_list_timeline': () => ({
        generatedAtMs: 1000,
        days: 14,
        posts: [post('post-1', profile(OWNER_AUTHOR_ID, 'Yosia', '@yosia'), '失敗する削除')],
      }),
      'plugin:entei-nakama|nakama_master_drop': () => {
        throw new Error('WrongAuthor');
      },
    });
    render(<TimelineFeed />);
    const row = (await screen.findByText('失敗する削除')).closest('li') as HTMLElement;
    const trigger = within(row).getByRole('button', { name: 'Opsi postingan' });
    fireEvent.pointerDown(trigger, { pointerType: 'mouse', button: 0 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Hapus' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('失敗する削除')).toBeTruthy();
  });

  it('falls back to the local avatar only for own posts with an empty Nakama avatar', async () => {
    localStorage.setItem('entei.profile.v1', JSON.stringify({
      schemaVersion: 1,
      name: 'Yosia',
      username: 'yosia',
      bio: '',
      avatar: '/avatars/9.webp',
    }));
    installTauri({
      freenet_identity_status: () => IDENTITY,
      'plugin:entei-nakama|nakama_get_profile': () => null,
      'plugin:entei-nakama|nakama_list_timeline': () => ({
        generatedAtMs: 1000,
        days: 14,
        posts: [
          post('post-own', profile('author-a', 'Yosia', '@yosia', null), '自投稿'),
          post('post-other', profile('author-b', 'Bob', '@bob', null), '他人投稿'),
        ],
      }),
    });
    render(<TimelineFeed />);
    const ownRow = (await screen.findByText('自投稿')).closest('li') as HTMLElement;
    const otherRow = (await screen.findByText('他人投稿')).closest('li') as HTMLElement;
    expect(ownRow.querySelector('img')?.getAttribute('src')).toBe('/avatars/9.webp');
    expect(otherRow.querySelector('img')).toBeNull();
  });

  it('prefers a resolved Nakama avatar over the local avatar for own posts', async () => {
    localStorage.setItem('entei.profile.v1', JSON.stringify({
      schemaVersion: 1,
      name: 'Yosia',
      username: 'yosia',
      bio: '',
      avatar: '/avatars/9.webp',
    }));
    installTauri({
      freenet_identity_status: () => IDENTITY,
      'plugin:entei-nakama|nakama_get_profile': () => null,
      'plugin:entei-nakama|nakama_list_timeline': () => ({
        generatedAtMs: 1000,
        days: 14,
        posts: [post('post-own', profile('author-a', 'Yosia', '@yosia', 'hash-me'), '自投稿')],
      }),
      'plugin:entei-nakama|nakama_get_blob': () => ({
        hash: 'hash-me',
        byteLen: 4,
        dataBase64: 'UklGRg==',
      }),
    });
    render(<TimelineFeed />);
    const ownRow = (await screen.findByText('自投稿')).closest('li') as HTMLElement;
    await waitFor(() => {
      expect(ownRow.querySelector('img')?.getAttribute('src')).toBe(
        'data:image/webp;base64,UklGRg==',
      );
    });
  });
});
