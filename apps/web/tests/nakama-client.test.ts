/**
 * entei-nakama-client — IPC contract + trace discipline + fail-closed avatars.
 * Pure client tests (fast): no React, no DOM rendering.
 */
import { afterEach, describe, expect, it, vi } from 'bun:test';
import {
  NAKAMA_COMMAND_CONTRACT,
  getCachedNakamaAvatar,
  listenNakamaMasterDrop,
  listenNakamaUpdated,
  nakamaBackupExportPublish,
  nakamaBackupFetch,
  nakamaGetBlob,
  nakamaListTimeline,
  nakamaPublishComment,
  nakamaPublishProfile,
  nakamaStatus,
  parseNakamaFeedView,
  prefetchNakamaAvatars,
  resetNakamaAvatarCacheForTest,
  resolveNakamaAvatar,
} from '@/features/nakama/entei-nakama-client';
import {
  PENDING_BACKUP_PUBLISH_KEY,
  PENDING_PROFILE_PUBLISH_KEY,
  beginOnboardingNakamaPublish,
} from '@/features/nakama/nakama-profile-sync';
import { getTraceRecent, resetTraceState } from '@/features/trace/trace-logger';

function removeTauri(): void {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
}

function installTauri(
  handlers: Record<string, (args: Record<string, unknown>) => unknown>,
) {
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

const PROFILE = {
  authorId: 'author-a',
  displayName: 'Alice',
  handle: '@alice',
  bio: '',
  blobHash: 'hash-a',
  version: 2,
  updatedAtMs: 123,
};

const FEED = {
  generatedAtMs: 1000,
  days: 14,
  posts: [
    {
      id: 'post-1',
      caseId: 'TimeLineBoard-2026-12-29',
      binderId: 'TimeLine-2026-12-29T03:05:59.123',
      authorId: 'author-a',
      author: PROFILE,
      message: 'hello nakama',
      commentsEnabled: true,
      createdAtMs: 500,
      likeCount: 3,
      likedByMe: true,
      comments: [
        {
          id: 'comment-1',
          postId: 'post-1',
          authorId: 'author-b',
          author: { ...PROFILE, authorId: 'author-b', displayName: 'Bob', handle: '@bob' },
          message: 'hi',
          replyToCopy: '',
          createdAtMs: 600,
        },
      ],
    },
  ],
};

const PUBLISHED = {
  id: 'new-id',
  schemaVersion: 1,
  caseId: 'TimeLineBoard-2026-12-29',
  binderId: null,
  kind: 'entei.timeline.post',
  policy: 'immutable',
  authorId: 'author-a',
  parentId: null,
  createdAtMs: 999,
  version: 1,
  body: { message: 'hi', comments_enabled: true },
  blobHash: null,
};

afterEach(() => {
  removeTauri();
  resetNakamaAvatarCacheForTest();
  resetTraceState();
  localStorage.clear();
});

function seedLocalProfile(name: string): void {
  localStorage.setItem(
    'entei.profile.v1',
    JSON.stringify({
      schemaVersion: 1,
      name,
      username: 'alice',
      bio: '',
      avatar: '/avatars/1.webp',
    }),
  );
}

async function flushAsync(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe('entei-nakama-client — browser fallback (no Tauri)', () => {
  it('returns safe null/no-op values and never touches IPC', async () => {
    expect(await nakamaStatus()).toBeNull();
    expect(await nakamaListTimeline({ days: 14, limit: 200 })).toBeNull();
    expect(await nakamaBackupFetch({ discordId: '123' })).toEqual({
      status: 'error',
      reason: 'tauri-runtime-unavailable',
    });
    expect(await nakamaGetBlob({ hash: 'h' })).toBeNull();
    expect(await resolveNakamaAvatar('h')).toBe('');
    expect(getCachedNakamaAvatar('h')).toBe('');
    expect(await prefetchNakamaAvatars(['h'])).toBe(false);
    const offUpdated = listenNakamaUpdated(() => {});
    const offDrop = listenNakamaMasterDrop(() => {});
    expect(typeof offUpdated).toBe('function');
    expect(typeof offDrop).toBe('function');
    offUpdated();
    offDrop();
  });
});

describe('entei-nakama-client — Tauri contract', () => {
  it('declares all 12 plugin commands with the plugin prefix', () => {
    const entries = Object.entries(NAKAMA_COMMAND_CONTRACT);
    expect(entries).toHaveLength(12);
    for (const [key, value] of entries) {
      expect(value.command).toBe(`plugin:entei-nakama|${key}`);
    }
  });

  it('calls camelCase argument names and parses camelCase replies', async () => {
    const { calls } = installTauri({
      'plugin:entei-nakama|nakama_status': () => ({
        networkId: 'net',
        role: 'peer',
        authorId: 'author-a',
        ownerRootAuthorId: 'owner',
        endpointId: 'ep',
        knownPeerCount: 2,
        masterControlVersion: 0,
        storageUsageBytes: 1024,
      }),
      'plugin:entei-nakama|nakama_list_timeline': () => FEED,
      'plugin:entei-nakama|nakama_publish_comment': () => PUBLISHED,
    });

    const status = await nakamaStatus();
    expect(status?.knownPeerCount).toBe(2);
    expect(status?.storageUsageBytes).toBe(1024);

    const feed = await nakamaListTimeline({ days: 14, limit: 200 });
    expect(feed?.posts).toHaveLength(1);
    expect(feed?.posts[0]?.author.displayName).toBe('Alice');
    expect(feed?.posts[0]?.comments[0]?.author.handle).toBe('@bob');
    expect(feed?.posts[0]?.likedByMe).toBe(true);

    await nakamaPublishComment({ parentPostId: 'post-1', message: 'reply' });
    expect(calls).toContainEqual({
      command: 'plugin:entei-nakama|nakama_publish_comment',
      args: { parentPostId: 'post-1', message: 'reply' },
    });
  });

  it('keeps backup/blob/profile binary commands out of the trace journal', async () => {
    const { calls } = installTauri({
      'plugin:entei-nakama|nakama_backup_fetch': () => ({
        discordId: '123',
        encryptedBlobB64: 'c2VjcmV0',
        version: 1,
        updatedAtMs: 1,
      }),
      'plugin:entei-nakama|nakama_backup_export_publish': () => PUBLISHED,
      'plugin:entei-nakama|nakama_publish_profile': () => PUBLISHED,
      'plugin:entei-nakama|nakama_get_blob': () => ({
        hash: 'h',
        byteLen: 3,
        dataBase64: 'UklG',
      }),
    });
    resetTraceState();

    await nakamaBackupFetch({ discordId: '123' });
    await nakamaBackupExportPublish({
      discordId: '123',
      encryptedBlobB64: 'c2VjcmV0',
    });
    await nakamaPublishProfile({
      displayName: 'Alice',
      handle: '@alice',
      avatarWebp: [1, 2, 3],
    });
    await nakamaGetBlob({ hash: 'h' });

    const recent = getTraceRecent();
    expect(
      recent.filter((entry) => String(entry.data.cmd ?? '').includes('nakama_')),
    ).toHaveLength(0);
    expect(calls).toContainEqual({
      command: 'plugin:entei-nakama|nakama_backup_export_publish',
      args: { discordId: '123', encryptedBlobB64: 'c2VjcmV0' },
    });
    expect(calls).toContainEqual({
      command: 'plugin:entei-nakama|nakama_get_blob',
      args: { hash: 'h' },
    });
  });

  it('caches raw WebP avatars and fails closed on errors', async () => {
    installTauri({
      'plugin:entei-nakama|nakama_get_blob': (args) => {
        if (args.hash === 'bad') throw new Error('not-webp');
        return { hash: 'good', byteLen: 4, dataBase64: 'UklGRg==' };
      },
    });
    expect(await resolveNakamaAvatar('good')).toBe('data:image/webp;base64,UklGRg==');
    expect(getCachedNakamaAvatar('good')).toBe('data:image/webp;base64,UklGRg==');
    expect(await resolveNakamaAvatar('bad')).toBe('');
    expect(getCachedNakamaAvatar('bad')).toBe('');
  });

  it('rejects malformed feed replies instead of rendering garbage', () => {
    expect(parseNakamaFeedView(null)).toBeNull();
    expect(parseNakamaFeedView({ posts: 'nope' })).toBeNull();
    expect(parseNakamaFeedView({ generatedAtMs: 1, days: 7, posts: [] })?.posts).toEqual([]);
  });
});

describe('beginOnboardingNakamaPublish retry flag semantics', () => {
  it('keeps PENDING_PROFILE_PUBLISH_KEY on a transient IPC failure so Home retries it', async () => {
    seedLocalProfile('Alice');
    let attempts = 0;
    installTauri({
      'plugin:entei-nakama|nakama_publish_profile': () => {
        attempts += 1;
        throw new Error('ipc temporarily down');
      },
    });

    beginOnboardingNakamaPublish(null);
    await flushAsync();

    expect(attempts).toBeGreaterThan(0);
    expect(localStorage.getItem(PENDING_PROFILE_PUBLISH_KEY)).toBe('1');
    expect(localStorage.getItem(PENDING_BACKUP_PUBLISH_KEY)).toBeNull();
  });

  it('clears PENDING_PROFILE_PUBLISH_KEY for a permanently invalid (placeholder) profile', async () => {
    seedLocalProfile('Kitsune-A9K2');
    localStorage.setItem(PENDING_PROFILE_PUBLISH_KEY, '1');
    let attempts = 0;
    installTauri({
      'plugin:entei-nakama|nakama_publish_profile': () => {
        attempts += 1;
        return PUBLISHED;
      },
    });

    beginOnboardingNakamaPublish(null);
    await flushAsync();

    // Invalid payload never reaches IPC and never leaves a retry flag behind.
    expect(attempts).toBe(0);
    expect(localStorage.getItem(PENDING_PROFILE_PUBLISH_KEY)).toBeNull();
  });
});
