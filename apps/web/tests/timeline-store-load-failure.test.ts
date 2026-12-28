/**
 * Timeline store — desktop load failure is fail-closed.
 * ---------------------------------------------------------------------------
 * A SQLite read failure must not be reported as an empty timeline: the caller
 * needs to be able to keep the state it already shows, and no write may
 * overwrite stored data while the read is failing.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';

const state = {
  fail: false,
  rows: [] as Array<Record<string, unknown>>,
  kv: new Map<string, string>(),
};

mock.module('@/features/player/tauri-bridge', () => ({
  isTauri: () => true,
  dbGetTimelinePosts: async () => {
    if (state.fail) throw new Error('sqlite busy');
    return state.rows;
  },
  dbCreateTimelinePost: async () => {
    throw new Error('not used');
  },
  dbKvGet: async (key: string) => {
    if (state.fail) throw new Error('sqlite busy');
    return state.kv.get(key) ?? null;
  },
  dbKvSet: async () => {
    if (state.fail) throw new Error('sqlite busy');
  },
  dbDeleteTimelineEntry: async () => {
    throw new Error('not used');
  },
  dbRollbackTombstone: async () => false,
  dbListTimelineTombstones: async () => [],
  dbGetWireIdMap: async () => [],
  dbUpsertWireIdMap: async () => ({}),
  dbListTimelineLikes: async () => [],
  dbUpsertTimelineLike: async () => ({}),
  dbOutboxEnqueue: async () => ({}),
  dbOutboxList: async () => [],
  dbOutboxUpdateState: async () => ({}),
  dbOutboxRemove: async () => false,
  dbOutboxCancelByTarget: async () => 0,
}));

mock.module('@/features/database/migration', () => ({
  ensureDatabaseMigrated: async () => true,
}));

const {
  TIMELINE_STORAGE_KEY,
  isTimelineReadFailed,
  loadTimelineState,
  loadTimelineStateResult,
  resetTimelineReadFailedForTest,
  writeTimelineState,
} = await import('@/features/timeline/timeline-store');

beforeEach(() => {
  localStorage.clear();
  state.fail = false;
  state.rows = [];
  state.kv.clear();
  resetTimelineReadFailedForTest();
});

afterEach(() => {
  resetTimelineReadFailedForTest();
});

const row = {
  id: 'row-1',
  authorName: 'Yoshia',
  authorHandle: '@yosia',
  authorAvatar: '/avatars/1.webp',
  content: 'persisted post',
  createdAt: 1_798_052_781_116,
  parentId: null,
  replyCount: 0,
};

describe('loadTimelineState failure handling', () => {
  it('reports ok:false/null on a SQLite read failure instead of empty state', async () => {
    state.fail = true;
    const result = await loadTimelineStateResult();
    expect(result).toEqual({ ok: false, state: null, error: 'sqlite busy' });
    expect(isTimelineReadFailed()).toBe(true);
  });

  it('keeps the last loaded state and refuses writes while reads are failing', async () => {
    state.rows = [row];
    const first = await loadTimelineStateResult();
    expect(first.ok).toBe(true);
    const good = await loadTimelineState();
    expect(good.posts.map((post) => post.id)).toEqual(['row-1']);

    state.fail = true;
    const failed = await loadTimelineStateResult();
    expect(failed).toEqual({ ok: false, state: null, error: 'sqlite busy' });
    expect(isTimelineReadFailed()).toBe(true);

    // Existing contract still returns a TimelineState; it must be the last
    // good state, not a fresh empty one.
    const kept = await loadTimelineState();
    expect(kept.posts.map((post) => post.id)).toEqual(['row-1']);

    // Writes are refused while the read failure is active.
    const wrote = writeTimelineState({
      schemaVersion: 1,
      posts: [],
      likedIds: [],
      comments: [],
    });
    expect(wrote).toBe(false);
    expect(localStorage.getItem(TIMELINE_STORAGE_KEY)).toBeNull();
  });
});
