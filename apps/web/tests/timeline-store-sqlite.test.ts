/**
 * Timeline store — SQLite SSOT helpers (Wave 2D-1).
 * ---------------------------------------------------------------------------
 * Covers the five P0/P1 store seams:
 * 1. local delete / rollback / tombstone load via SQLite (+ localStorage merge)
 * 2. `wire_id_map` restore on boot (SQLite wins, survives cleared localStorage)
 * 3. normalized `timeline_likes` + corrupt KV quarantine (fail-closed)
 * 4. `timeline_outbox` bridge (SQLite on Tauri, localStorage in browser dev)
 * 5. keyset paging + DB failure preserving last good state + row field restore
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';

interface OutboxRow {
  recordId: string;
  wireId: string | null;
  kind: string;
  authorId: string;
  targetDay: string;
  payloadJson: string;
  state: string;
  attempts: number;
  lastError: string | null;
  nextRetryAt: number;
  createdAt: number;
}

const state = {
  tauri: true,
  calls: [] as Array<{ fn: string; args: unknown }>,
  failReads: false,
  corruptLikesRaw: null as string | null,
  likesRows: [] as Array<{ targetWireId: string; authorId: string; createdAt: number }>,
  tombstoneRows: [] as Array<Record<string, unknown>>,
  wireRows: [] as Array<{ localId: string; wireId: string; authorId: string | null; updatedAt: number }>,
  topPages: [] as Array<Array<Record<string, unknown>>>,
  topPageCursor: 0,
  replyRows: [] as Array<Record<string, unknown>>,
  deleteResult: null as Record<string, unknown> | null,
  rollbackResult: true,
  outboxRows: [] as OutboxRow[],
  kvSetCalls: [] as Array<{ key: string; value: string }>,
};

mock.module('@/features/player/tauri-bridge', () => ({
  isTauri: () => state.tauri,
  dbGetTimelinePosts: async (opts?: Record<string, unknown>) => {
    state.calls.push({ fn: 'dbGetTimelinePosts', args: opts });
    if (state.failReads) throw new Error('sqlite busy');
    if (opts?.parentId) return state.replyRows;
    const index = state.topPageCursor;
    state.topPageCursor += 1;
    return state.topPages[index] ?? [];
  },
  dbCreateTimelinePost: async (input: unknown) => {
    state.calls.push({ fn: 'dbCreateTimelinePost', args: input });
    const post = input as Record<string, unknown>;
    return {
      id: 'created-1',
      authorHandle: post.authorHandle,
      authorName: post.authorName,
      authorAvatar: post.authorAvatar,
      content: post.content,
      createdAt: post.createdAt,
      likes: 0,
      likedByMe: false,
      replyCount: 0,
      parentId: post.parentId ?? null,
      authorId: post.authorId ?? null,
      wireId: null,
      commentsEnabled: post.commentsEnabled ?? true,
      deletedAt: null,
    };
  },
  dbKvGet: async (key: string) => {
    state.calls.push({ fn: 'dbKvGet', args: key });
    if (state.failReads) throw new Error('sqlite busy');
    if (key === 'timeline:likedIds') return state.corruptLikesRaw;
    return null;
  },
  dbKvSet: async (key: string, value: string) => {
    state.kvSetCalls.push({ key, value });
  },
  dbDeleteTimelineEntry: async (input: unknown) => {
    state.calls.push({ fn: 'dbDeleteTimelineEntry', args: input });
    if (state.failReads) throw new Error('sqlite busy');
    return state.deleteResult;
  },
  dbRollbackTombstone: async (recordId: string, authorId: string) => {
    state.calls.push({ fn: 'dbRollbackTombstone', args: { recordId, authorId } });
    return state.rollbackResult;
  },
  dbListTimelineTombstones: async (authorId?: string | null) => {
    state.calls.push({ fn: 'dbListTimelineTombstones', args: authorId });
    if (state.failReads) throw new Error('sqlite busy');
    return state.tombstoneRows;
  },
  dbGetWireIdMap: async (limit?: number) => {
    state.calls.push({ fn: 'dbGetWireIdMap', args: limit });
    if (state.failReads) throw new Error('sqlite busy');
    return state.wireRows;
  },
  dbUpsertWireIdMap: async (localId: string, wireId: string, authorId?: string | null) => {
    state.calls.push({ fn: 'dbUpsertWireIdMap', args: { localId, wireId, authorId } });
    return { localId, wireId, authorId: authorId ?? null, updatedAt: 1 };
  },
  dbListTimelineLikes: async (opts?: { authorId?: string }) => {
    state.calls.push({ fn: 'dbListTimelineLikes', args: opts });
    if (state.failReads) throw new Error('sqlite busy');
    if (opts?.authorId === undefined) return state.likesRows;
    return state.likesRows.filter((row) => row.authorId === opts.authorId);
  },
  dbUpsertTimelineLike: async (input: unknown) => {
    state.calls.push({ fn: 'dbUpsertTimelineLike', args: input });
    return { targetWireId: 'w', authorId: 'a', createdAt: 1 };
  },
  dbOutboxEnqueue: async (input: unknown) => {
    state.calls.push({ fn: 'dbOutboxEnqueue', args: input });
    return { ...(input as OutboxRow), state: 'pending', attempts: 0, lastError: null, nextRetryAt: 0 };
  },
  dbOutboxList: async (opts: unknown) => {
    state.calls.push({ fn: 'dbOutboxList', args: opts });
    return state.outboxRows;
  },
  dbOutboxUpdateState: async (input: unknown) => {
    state.calls.push({ fn: 'dbOutboxUpdateState', args: input });
    return input;
  },
  dbOutboxRemove: async (recordId: string) => {
    state.calls.push({ fn: 'dbOutboxRemove', args: recordId });
    return true;
  },
  dbOutboxCancelByTarget: async (targetId: string, kinds?: string[]) => {
    state.calls.push({ fn: 'dbOutboxCancelByTarget', args: { targetId, kinds } });
    return 1;
  },
}));

mock.module('@/features/database/migration', () => ({
  ensureDatabaseMigrated: async () => true,
}));

const {
  CANONICAL_ID_MAP_KEY,
  TIMELINE_DELETED_IDS_KEY,
  TIMELINE_LIKED_IDS_QUARANTINE_PREFIX,
  TIMELINE_OUTBOX_FALLBACK_KEY,
  TIMELINE_POSTS_PAGE_LIMIT,
  cancelTimelineOutboxByTarget,
  createPostDb,
  deleteLocalTimelineEntry,
  enqueueTimelineOutbox,
  isTimelineLikedIdsCorrupt,
  isTimelineReadFailed,
  listTimelineOutbox,
  loadCanonicalIdMap,
  loadDeletedTimelineIds,
  loadLikedIds,
  loadLikedIdsFromTimelineLikes,
  loadTimelineCommentsForParents,
  loadTimelineState,
  loadTimelineStateResult,
  loadTimelinePostsPage,
  rememberCanonicalId,
  rememberTimelineLike,
  removeTimelineOutbox,
  resetTimelineReadFailedForTest,
  rollbackLocalTimelineTombstone,
  updateTimelineOutboxState,
  writeLikedIdsDb,
} = await import('@/features/timeline/timeline-store');

function resetState(): void {
  state.tauri = true;
  state.calls = [];
  state.failReads = false;
  state.corruptLikesRaw = null;
  state.likesRows = [];
  state.tombstoneRows = [];
  state.wireRows = [];
  state.topPages = [];
  state.topPageCursor = 0;
  state.replyRows = [];
  state.deleteResult = null;
  state.rollbackResult = true;
  state.outboxRows = [];
  state.kvSetCalls = [];
}

beforeEach(() => {
  localStorage.clear();
  resetState();
  resetTimelineReadFailedForTest();
});

afterEach(() => {
  resetTimelineReadFailedForTest();
});

describe('local delete / tombstones (SQLite SSOT)', () => {
  it('deletes through SQLite and mirrors tombstone ids locally', async () => {
    state.deleteResult = {
      recordId: 'rec-1',
      wireId: 'wire-1',
      authorId: 'author-1',
      deletedAt: 1234,
      published: false,
    };
    const row = await deleteLocalTimelineEntry({
      recordId: 'rec-1',
      wireId: 'wire-1',
      authorId: 'author-1',
    });
    expect(row.recordId).toBe('rec-1');
    expect(state.calls[0]).toEqual({
      fn: 'dbDeleteTimelineEntry',
      args: { recordId: 'rec-1', wireId: 'wire-1', authorId: 'author-1' },
    });
    const stored = JSON.parse(localStorage.getItem(TIMELINE_DELETED_IDS_KEY)!);
    expect(stored).toEqual(['rec-1', 'wire-1']);
  });

  it('rolls back an unpublished tombstone and drops both recordId and wireId', async () => {
    localStorage.setItem(
      TIMELINE_DELETED_IDS_KEY,
      JSON.stringify(['rec-1', 'wire-1', 'other-id']),
    );
    state.tombstoneRows = [
      { recordId: 'rec-1', wireId: 'wire-1', authorId: 'author-1', deletedAt: 1, published: false },
    ];
    const rolledBack = await rollbackLocalTimelineTombstone('rec-1', 'author-1');
    expect(rolledBack).toBe(true);
    expect(state.calls[0]).toEqual({
      fn: 'dbListTimelineTombstones',
      args: 'author-1',
    });
    expect(state.calls[1]).toEqual({
      fn: 'dbRollbackTombstone',
      args: { recordId: 'rec-1', authorId: 'author-1' },
    });
    expect(JSON.parse(localStorage.getItem(TIMELINE_DELETED_IDS_KEY)!)).toEqual(['other-id']);
  });

  it('uses an explicit wireId argument without querying the ledger', async () => {
    localStorage.setItem(TIMELINE_DELETED_IDS_KEY, JSON.stringify(['rec-1', 'wire-1']));
    const rolledBack = await rollbackLocalTimelineTombstone('rec-1', 'author-1', 'wire-1');
    expect(rolledBack).toBe(true);
    expect(state.calls.map((c) => c.fn)).toEqual(['dbRollbackTombstone']);
    expect(JSON.parse(localStorage.getItem(TIMELINE_DELETED_IDS_KEY)!)).toEqual([]);
  });

  it('loads tombstones merging SQLite rows first with localStorage ids', async () => {
    localStorage.setItem(TIMELINE_DELETED_IDS_KEY, JSON.stringify(['local-only', 'rec-1']));
    state.tombstoneRows = [
      { recordId: 'rec-1', wireId: 'wire-1', authorId: 'a', deletedAt: 2, published: false },
    ];
    const ids = await loadDeletedTimelineIds();
    expect(ids).toEqual(['rec-1', 'wire-1', 'local-only']);
    expect(state.calls[0]).toEqual({ fn: 'dbListTimelineTombstones', args: undefined });
  });

  it('fails closed (rejects) when the tombstone ledger cannot be read on Tauri', async () => {
    state.failReads = true;
    await expect(loadDeletedTimelineIds()).rejects.toThrow('sqlite busy');
  });
});

describe('wire_id_map boot restore', () => {
  it('restores the canonical id map from SQLite even if localStorage is empty', async () => {
    state.wireRows = [
      { localId: 'local-1', wireId: 'wire-1', authorId: 'a', updatedAt: 2 },
      { localId: 'local-2', wireId: 'wire-2', authorId: null, updatedAt: 1 },
    ];
    const map = await loadCanonicalIdMap();
    expect(map).toEqual({ 'local-1': 'wire-1', 'local-2': 'wire-2' });
    expect(state.calls[0]).toEqual({ fn: 'dbGetWireIdMap', args: 1000 });
  });

  it('prefers SQLite over localStorage for the same local id', async () => {
    localStorage.setItem(
      CANONICAL_ID_MAP_KEY,
      JSON.stringify({ 'local-1': 'stale-wire', 'local-old': 'wire-old' }),
    );
    state.wireRows = [
      { localId: 'local-1', wireId: 'new-wire', authorId: null, updatedAt: 5 },
    ];
    const map = await loadCanonicalIdMap();
    expect(map).toEqual({ 'local-1': 'new-wire', 'local-old': 'wire-old' });
  });

  it('writes new canonical mappings to SQLite on Tauri (with optional authorId)', async () => {
    rememberCanonicalId('local-9', 'wire-9', 'AUTHOR_9');
    await Promise.resolve();
    await Promise.resolve();
    expect(state.calls.some((c) => c.fn === 'dbUpsertWireIdMap')).toBe(true);
    const call = state.calls.find((c) => c.fn === 'dbUpsertWireIdMap')!;
    expect(call.args).toEqual({
      localId: 'local-9',
      wireId: 'wire-9',
      authorId: 'AUTHOR_9',
    });
  });
});

describe('normalized likes and corrupt KV quarantine', () => {
  it('merges normalized timeline_likes rows into loadTimelineStateResult', async () => {
    state.corruptLikesRaw = JSON.stringify(['seed-1']);
    state.likesRows = [
      { targetWireId: 'wire-1', authorId: 'a', createdAt: 10 },
      { targetWireId: 'seed-1', authorId: 'a', createdAt: 9 },
    ];
    const result = await loadTimelineStateResult();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.state.likedIds).toEqual(['seed-1', 'wire-1']);
    }
  });

  it('quarantines a corrupt timeline:likedIds payload and fails closed', async () => {
    state.corruptLikesRaw = '{not json';
    const result = await loadTimelineStateResult();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.state).toBeNull();
      expect(result.error).toContain('corrupt');
    }
    expect(isTimelineReadFailed()).toBe(true);
    expect(isTimelineLikedIdsCorrupt()).toBe(true);
    const quarantine = state.kvSetCalls.find((c) =>
      c.key.startsWith(TIMELINE_LIKED_IDS_QUARANTINE_PREFIX),
    );
    expect(quarantine?.value).toBe('{not json');

    // While the KV value is quarantined as corrupt, writeLikedIdsDb must
    // refuse to overwrite it with a partial/empty list.
    expect(await writeLikedIdsDb(['seed-1'])).toBe(false);
    expect(await writeLikedIdsDb([])).toBe(false);
    expect(state.kvSetCalls.some((c) => c.key === 'timeline:likedIds')).toBe(false);
  });

  it('rejects a non-array timeline:likedIds value fail-closed', async () => {
    state.corruptLikesRaw = JSON.stringify({ not: 'an array' });
    const result = await loadTimelineStateResult();
    expect(result.ok).toBe(false);
    expect(isTimelineLikedIdsCorrupt()).toBe(true);
  });

  it('provides normalized like read/write helpers and scopes loadLikedIds by authorId', async () => {
    state.likesRows = [
      { targetWireId: 'wire-1', authorId: 'a', createdAt: 1 },
      { targetWireId: 'wire-1', authorId: 'b', createdAt: 2 },
    ];
    expect(await loadLikedIdsFromTimelineLikes('a')).toEqual(['wire-1']);
    await rememberTimelineLike({ targetWireId: 'wire-1', authorId: 'a', createdAt: 5 });
    expect(state.calls.some((c) => c.fn === 'dbUpsertTimelineLike')).toBe(true);

    state.calls = [];
    state.corruptLikesRaw = JSON.stringify(['seed-1']);
    expect(await loadLikedIds('a')).toEqual(['seed-1', 'wire-1']);
    const likeCall = state.calls.find((c) => c.fn === 'dbListTimelineLikes');
    expect(likeCall?.args).toEqual({ authorId: 'a' });
  });
});

describe('timeline_outbox bridge', () => {
  it('delegates every outbox call to SQLite on Tauri', async () => {
    const input = {
      recordId: 'rec-1',
      wireId: null,
      kind: 'post',
      authorId: 'a',
      targetDay: '2026-08-20',
      payloadJson: '{}',
    };
    await enqueueTimelineOutbox(input);
    await listTimelineOutbox({ dueBefore: 100 });
    await updateTimelineOutboxState({
      recordId: 'rec-1',
      state: 'sent',
      attempts: 1,
      nextRetryAt: 0,
    });
    await removeTimelineOutbox('rec-1');
    await cancelTimelineOutboxByTarget('rec-1');
    expect(state.calls.map((c) => c.fn)).toEqual([
      'dbOutboxEnqueue',
      'dbOutboxList',
      'dbOutboxUpdateState',
      'dbOutboxRemove',
      'dbOutboxCancelByTarget',
    ]);
  });

  it('falls back to localStorage in the browser with the same queue semantics', async () => {
    state.tauri = false;
    await enqueueTimelineOutbox({
      recordId: 'rec-1',
      kind: 'post',
      authorId: 'a',
      targetDay: '2026-08-20',
      payloadJson: '{"v":1}',
      createdAt: 10,
    });
    await enqueueTimelineOutbox({
      recordId: 'rec-2',
      kind: 'reply',
      authorId: 'a',
      targetDay: '2026-08-20',
      payloadJson: '{"v":1}',
      createdAt: 20,
    });
    expect(state.calls).toEqual([]);
    expect(JSON.parse(localStorage.getItem(TIMELINE_OUTBOX_FALLBACK_KEY)!)).toHaveLength(2);

    // Pending rows refresh their payload on re-enqueue.
    const refreshed = await enqueueTimelineOutbox({
      recordId: 'rec-1',
      kind: 'post',
      authorId: 'a',
      targetDay: '2026-08-21',
      payloadJson: '{"v":2}',
      createdAt: 30,
    });
    expect(refreshed.payloadJson).toBe('{"v":2}');

    await updateTimelineOutboxState({
      recordId: 'rec-1',
      state: 'failed_permanent',
      attempts: 5,
      lastError: 'bad',
      nextRetryAt: 999,
    });
    // failed_permanent is isolated unless explicitly included.
    expect((await listTimelineOutbox()).map((r) => r.recordId)).toEqual(['rec-2']);
    expect(
      (await listTimelineOutbox({ includeFailedPermanent: true })).map((r) => r.recordId),
    ).toEqual(['rec-1', 'rec-2']);

    // A permanently failed row is never reset by a new enqueue.
    const kept = await enqueueTimelineOutbox({
      recordId: 'rec-1',
      kind: 'post',
      authorId: 'a',
      targetDay: '2026-08-22',
      payloadJson: '{"v":3}',
      createdAt: 40,
    });
    expect(kept.state).toBe('failed_permanent');

    expect(await removeTimelineOutbox('rec-2')).toBe(true);
    expect(await removeTimelineOutbox('rec-2')).toBe(false);

    await enqueueTimelineOutbox({
      recordId: 'rec-3',
      kind: 'post',
      authorId: 'a',
      targetDay: '2026-08-20',
      payloadJson: '{}',
      createdAt: 50,
    });
    expect(await cancelTimelineOutboxByTarget('rec-3')).toBe(1);
    expect((await listTimelineOutbox({ includeFailedPermanent: true })).map((r) => r.recordId)).toEqual([
      'rec-1',
    ]);
  });
});

describe('keyset paging', () => {
  it('advances the cursor through multiple pages instead of truncating at 200', async () => {
    const firstPage = Array.from({ length: TIMELINE_POSTS_PAGE_LIMIT }, (_, i) => ({
      id: `post-${String(i).padStart(3, '0')}`,
      authorHandle: '@a',
      authorName: 'A',
      authorAvatar: '/avatars/1.webp',
      content: `c${i}`,
      createdAt: 10_000 - i,
      likes: 0,
      likedByMe: false,
      replyCount: 0,
      parentId: null,
    }));
    const last = firstPage[firstPage.length - 1]!;
    state.topPages = [
      firstPage,
      [
        {
          ...last,
          id: 'post-final',
          createdAt: (last.createdAt as number) - 1,
          content: 'final',
        },
      ],
    ];

    const result = await loadTimelineStateResult();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.state.posts).toHaveLength(TIMELINE_POSTS_PAGE_LIMIT + 1);
      expect(result.state.posts.at(-1)?.id).toBe('post-final');
    }
    const pageCalls = state.calls.filter((c) => c.fn === 'dbGetTimelinePosts');
    expect(pageCalls[0]!.args).toEqual({ limit: TIMELINE_POSTS_PAGE_LIMIT });
    expect(pageCalls[1]!.args).toEqual({
      limit: TIMELINE_POSTS_PAGE_LIMIT,
      beforeCreatedAt: last.createdAt,
      beforeId: last.id,
    });
  });

  it('exposes loadTimelinePostsPage and returns an empty page outside Tauri', async () => {
    const page = await loadTimelinePostsPage({ limit: 10, beforeCreatedAt: 5, beforeId: 'x' });
    expect(page).toEqual([]);
    expect(state.calls[0]).toEqual({
      fn: 'dbGetTimelinePosts',
      args: { limit: 10, beforeCreatedAt: 5, beforeId: 'x' },
    });
    state.tauri = false;
    expect(await loadTimelinePostsPage({ limit: 10 })).toEqual([]);
  });
});

describe('DB row field restoration', () => {
  it('restores authorId, wireId and commentsEnabled from the DB row', async () => {
    state.topPages = [
      [
        {
          id: 'post-1',
          authorHandle: '@a',
          authorName: 'A',
          authorAvatar: '/avatars/1.webp',
          content: 'hello',
          createdAt: 100,
          likes: 0,
          likedByMe: false,
          replyCount: 1,
          parentId: null,
          authorId: 'AUTHOR_ID',
          wireId: 'WIRE_ID',
          commentsEnabled: false,
          deletedAt: null,
        },
      ],
    ];
    state.replyRows = [
      {
        id: 'reply-1',
        authorHandle: '@b',
        authorName: 'B',
        authorAvatar: '/avatars/2.webp',
        content: 'reply',
        createdAt: 101,
        likes: 0,
        likedByMe: false,
        replyCount: 0,
        parentId: 'post-1',
        authorId: 'AUTHOR_B',
        wireId: 'WIRE_REPLY',
        commentsEnabled: true,
        deletedAt: null,
      },
    ];
    const result = await loadTimelineStateResult();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.posts[0]).toMatchObject({
      id: 'post-1',
      authorId: 'AUTHOR_ID',
      wireId: 'WIRE_ID',
      commentsEnabled: false,
    });
    expect(result.state.comments[0]).toMatchObject({
      id: 'reply-1',
      authorId: 'AUTHOR_B',
      wireId: 'WIRE_REPLY',
    });
  });

  it('loads replies for remote parent ids from SQLite', async () => {
    state.replyRows = [
      {
        id: 'reply-remote',
        authorHandle: '@b',
        authorName: 'B',
        authorAvatar: '/avatars/2.webp',
        content: 'reply to remote',
        createdAt: 101,
        likes: 0,
        likedByMe: false,
        replyCount: 0,
        parentId: 'remote-parent-1',
        authorId: 'AUTHOR_B',
        wireId: 'WIRE_REPLY',
        commentsEnabled: true,
        deletedAt: null,
      },
    ];
    const comments = await loadTimelineCommentsForParents([
      'remote-parent-1',
      'remote-parent-1',
      '',
    ]);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({
      id: 'reply-remote',
      postId: 'remote-parent-1',
      authorId: 'AUTHOR_B',
      wireId: 'WIRE_REPLY',
    });
    expect(state.calls[0]).toEqual({
      fn: 'dbGetTimelinePosts',
      args: { parentId: 'remote-parent-1', limit: TIMELINE_POSTS_PAGE_LIMIT },
    });
    state.tauri = false;
    expect(await loadTimelineCommentsForParents(['remote-parent-1'])).toEqual([]);
  });

  it('createPostDb defaults commentsEnabled to true and accepts an explicit false', async () => {
    const author = { name: 'K', handle: '@k', avatar: '/avatars/1.webp', authorId: 'AUTHOR_K' };
    const created = await createPostDb('hello', author, 1000);
    expect(created?.commentsEnabled).toBe(true);
    expect(state.calls[0]!.args).toMatchObject({ commentsEnabled: true, authorId: 'AUTHOR_K' });
    const disabled = await createPostDb('hello', author, 1001, false);
    expect(disabled?.commentsEnabled).toBe(false);
    expect(state.calls[1]!.args).toMatchObject({ commentsEnabled: false });
  });

  it('preserves lastGoodDesktopState across a later SQLite failure', async () => {
    state.topPages = [
      [
        {
          id: 'post-1',
          authorHandle: '@a',
          authorName: 'A',
          authorAvatar: '/avatars/1.webp',
          content: 'hello',
          createdAt: 100,
          likes: 0,
          likedByMe: false,
          replyCount: 0,
          parentId: null,
        },
      ],
    ];
    expect((await loadTimelineStateResult()).ok).toBe(true);

    state.failReads = true;
    const failed = await loadTimelineStateResult();
    expect(failed.ok).toBe(false);
    const kept = await loadTimelineState();
    expect(kept.posts.map((p) => p.id)).toEqual(['post-1']);

    // While a read failure is latched, writeLikedIdsDb must refuse to
    // overwrite the KV liked-id list (symmetric with writeTimelineState).
    state.kvSetCalls = [];
    expect(await writeLikedIdsDb(['seed-1'])).toBe(false);
    expect(await writeLikedIdsDb([])).toBe(false);
    expect(state.kvSetCalls.some((c) => c.key === 'timeline:likedIds')).toBe(false);
  });

  it('relays the optional authorId into the normalized likes read', async () => {
    state.likesRows = [
      { targetWireId: 'wire-a', authorId: 'AUTHOR_X', createdAt: 1 },
      { targetWireId: 'wire-b', authorId: 'OTHER', createdAt: 2 },
    ];
    const result = await loadTimelineStateResult('AUTHOR_X');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.state.likedIds).toEqual(['wire-a']);
    }
    const likeCall = state.calls.find((c) => c.fn === 'dbListTimelineLikes');
    expect(likeCall?.args).toEqual({ authorId: 'AUTHOR_X' });

    // loadTimelineState relays too (backward compatible without args).
    state.calls = [];
    await loadTimelineState('AUTHOR_Y');
    const relayed = state.calls.find((c) => c.fn === 'dbListTimelineLikes');
    expect(relayed?.args).toEqual({ authorId: 'AUTHOR_Y' });
  });
});
