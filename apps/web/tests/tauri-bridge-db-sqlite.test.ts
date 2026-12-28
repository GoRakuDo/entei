/**
 * `plugin:database` SQLite timeline wrappers — exact camelCase IPC contract.
 * ---------------------------------------------------------------------------
 * Tauri v2 passes command arguments verbatim: a snake_case key is silently
 * read as `None` on the Rust side. These tests pin the exact command name and
 * camelCase argument names for every Wave 1E command (outbox, tombstones,
 * normalized likes, wire_id_map) plus the expanded keyset/profile args.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import {
  dbDeleteTimelineEntry,
  dbGetTimelinePosts,
  dbGetWireIdMap,
  dbListTimelineLikes,
  dbListTimelineTombstones,
  dbMarkTombstonePublished,
  dbOutboxCancelByTarget,
  dbOutboxEnqueue,
  dbOutboxList,
  dbOutboxRemove,
  dbOutboxUpdateState,
  dbRollbackTombstone,
  dbUpsertProfile,
  dbUpsertTimelineLike,
  dbUpsertWireIdMap,
} from '../src/features/player/tauri-bridge';
import { resetTraceState } from '../src/features/trace/trace-logger';

interface Call {
  command: string;
  args: Record<string, unknown> | undefined;
}

interface InternalsWindow {
  __TAURI_INTERNALS__?: {
    invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
}

type Handler = (command: string, args?: Record<string, unknown>) => unknown;

function installTauri(handler: Handler = () => null): Call[] {
  const calls: Call[] = [];
  (globalThis as unknown as InternalsWindow).__TAURI_INTERNALS__ = {
    invoke: vi.fn(async (command: string, args?: Record<string, unknown>) => {
      calls.push({ command, args });
      return handler(command, args);
    }),
  };
  return calls;
}

const DB = 'plugin:database|';

beforeEach(() => {
  delete (globalThis as unknown as InternalsWindow).__TAURI_INTERNALS__;
  localStorage.clear();
});

afterEach(() => {
  delete (globalThis as unknown as InternalsWindow).__TAURI_INTERNALS__;
  resetTraceState();
});

describe('expanded existing commands', () => {
  it('forwards keyset paging args on db_get_timeline_posts', async () => {
    const calls = installTauri(() => []);
    await dbGetTimelinePosts({
      limit: 50,
      parentId: 'parent-1',
      beforeCreatedAt: 1_700_000_000_000,
      beforeId: 'row-9',
    });
    expect(calls[0]).toEqual({
      command: `${DB}db_get_timeline_posts`,
      args: {
        limit: 50,
        parentId: 'parent-1',
        beforeCreatedAt: 1_700_000_000_000,
        beforeId: 'row-9',
      },
    });
  });

  it('keeps db_upsert_profile backward compatible and forwards allowEmptyOverwrite and authorId', async () => {
    const calls = installTauri(() => null);
    const profile = {
      handle: '@k',
      displayName: 'K',
      bio: null,
      avatarUrl: null,
      updatedAt: 1,
    };
    await dbUpsertProfile(profile);
    expect(calls[0]).toEqual({
      command: `${DB}db_upsert_profile`,
      args: { profile },
    });
    await dbUpsertProfile(profile, true);
    expect(calls[1]).toEqual({
      command: `${DB}db_upsert_profile`,
      args: { profile, allowEmptyOverwrite: true },
    });
    await dbUpsertProfile(profile, false, 'AUTHOR_ID');
    expect(calls[2]).toEqual({
      command: `${DB}db_upsert_profile`,
      args: { profile, allowEmptyOverwrite: false, authorId: 'AUTHOR_ID' },
    });
  });
});

describe('timeline_outbox wrappers', () => {
  it('enqueues with exact camelCase args', async () => {
    const calls = installTauri(() => ({}));
    await dbOutboxEnqueue({
      recordId: 'rec-1',
      wireId: 'wire-1',
      kind: 'post',
      authorId: 'author-1',
      targetDay: '2026-08-20',
      payloadJson: '{"a":1}',
      createdAt: 1000,
    });
    expect(calls[0]).toEqual({
      command: `${DB}db_outbox_enqueue`,
      args: {
        recordId: 'rec-1',
        wireId: 'wire-1',
        kind: 'post',
        authorId: 'author-1',
        targetDay: '2026-08-20',
        payloadJson: '{"a":1}',
        createdAt: 1000,
      },
    });
  });

  it('lists with dueBefore and omits undefined options', async () => {
    const calls = installTauri(() => []);
    await dbOutboxList({ authorId: 'a', dueBefore: 2000, limit: 10 });
    expect(calls[0]).toEqual({
      command: `${DB}db_outbox_list`,
      args: { authorId: 'a', dueBefore: 2000, limit: 10 },
    });
    await dbOutboxList();
    expect(calls[1]).toEqual({ command: `${DB}db_outbox_list`, args: {} });
  });

  it('updates state, removes and cancels by target', async () => {
    const calls = installTauri(() => null);
    await dbOutboxUpdateState({
      recordId: 'rec-1',
      state: 'failed_permanent',
      attempts: 2,
      lastError: 'timeout',
      nextRetryAt: 5000,
    });
    expect(calls[0]).toEqual({
      command: `${DB}db_outbox_update_state`,
      args: {
        recordId: 'rec-1',
        state: 'failed_permanent',
        attempts: 2,
        lastError: 'timeout',
        nextRetryAt: 5000,
      },
    });
    await dbOutboxUpdateState({
      recordId: 'rec-2',
      state: 'sent',
      attempts: 1,
      nextRetryAt: 0,
    });
    expect(calls[1]).toEqual({
      command: `${DB}db_outbox_update_state`,
      args: { recordId: 'rec-2', state: 'sent', attempts: 1, nextRetryAt: 0 },
    });
    await dbOutboxRemove('rec-1');
    expect(calls[2]).toEqual({
      command: `${DB}db_outbox_remove`,
      args: { recordId: 'rec-1' },
    });
    await dbOutboxCancelByTarget('target-1', ['post', 'reply']);
    expect(calls[3]).toEqual({
      command: `${DB}db_outbox_cancel_by_target`,
      args: { targetId: 'target-1', kinds: ['post', 'reply'] },
    });
    await dbOutboxCancelByTarget('target-2');
    expect(calls[4]).toEqual({
      command: `${DB}db_outbox_cancel_by_target`,
      args: { targetId: 'target-2' },
    });
  });
});

describe('timeline_tombstones wrappers', () => {
  it('deletes, marks published, rolls back and lists with camelCase args', async () => {
    const calls = installTauri(() => null);
    await dbDeleteTimelineEntry({
      recordId: 'rec-1',
      wireId: 'wire-1',
      authorId: 'author-1',
      deletedAt: 1234,
    });
    expect(calls[0]).toEqual({
      command: `${DB}db_delete_timeline_entry`,
      args: {
        recordId: 'rec-1',
        wireId: 'wire-1',
        authorId: 'author-1',
        deletedAt: 1234,
      },
    });
    await dbMarkTombstonePublished('rec-1');
    expect(calls[1]).toEqual({
      command: `${DB}db_mark_tombstone_published`,
      args: { recordId: 'rec-1' },
    });
    await dbRollbackTombstone('rec-1', 'author-1');
    expect(calls[2]).toEqual({
      command: `${DB}db_rollback_tombstone`,
      args: { recordId: 'rec-1', authorId: 'author-1' },
    });
    await dbListTimelineTombstones('author-1');
    expect(calls[3]).toEqual({
      command: `${DB}db_list_timeline_tombstones`,
      args: { authorId: 'author-1' },
    });
    await dbListTimelineTombstones();
    expect(calls[4]).toEqual({
      command: `${DB}db_list_timeline_tombstones`,
      args: {},
    });
  });
});

describe('timeline_likes wrappers', () => {
  it('upserts with camelCase args', async () => {
    const calls = installTauri(() => ({}));
    await dbUpsertTimelineLike({
      targetWireId: 'wire-1',
      authorId: 'author-1',
      createdAt: 99,
    });
    expect(calls[0]).toEqual({
      command: `${DB}db_upsert_timeline_like`,
      args: { targetWireId: 'wire-1', authorId: 'author-1', createdAt: 99 },
    });
  });

  it('deduplicates targetWireIds before crossing IPC', async () => {
    const calls = installTauri(() => []);
    await dbListTimelineLikes({
      authorId: 'author-1',
      targetWireIds: ['w1', 'w2', 'w1', 'w2', 'w3'],
    });
    expect(calls[0]).toEqual({
      command: `${DB}db_list_timeline_likes`,
      args: {
        authorId: 'author-1',
        targetWireIds: ['w1', 'w2', 'w3'],
      },
    });
    // An explicit empty filter must still be sent (Rust distinguishes Some([])).
    await dbListTimelineLikes({ targetWireIds: [] });
    expect(calls[1]).toEqual({
      command: `${DB}db_list_timeline_likes`,
      args: { targetWireIds: [] },
    });
    await dbListTimelineLikes();
    expect(calls[2]).toEqual({
      command: `${DB}db_list_timeline_likes`,
      args: {},
    });
  });
});

describe('wire_id_map wrappers', () => {
  it('reads and writes with camelCase args', async () => {
    const calls = installTauri(() => null);
    await dbGetWireIdMap(500);
    expect(calls[0]).toEqual({
      command: `${DB}db_get_wire_id_map`,
      args: { limit: 500 },
    });
    await dbGetWireIdMap();
    expect(calls[1]).toEqual({
      command: `${DB}db_get_wire_id_map`,
      args: {},
    });
    await dbUpsertWireIdMap('local-1', 'wire-1', 'author-1');
    expect(calls[2]).toEqual({
      command: `${DB}db_upsert_wire_id_map`,
      args: { localId: 'local-1', wireId: 'wire-1', authorId: 'author-1' },
    });
  });
});

describe('rejection outside Tauri', () => {
  it('rejects every new command without a runtime', async () => {
    await expect(
      dbOutboxEnqueue({
        recordId: 'r',
        kind: 'post',
        authorId: 'a',
        targetDay: '2026-08-20',
        payloadJson: '{}',
      }),
    ).rejects.toThrow('tauri runtime unavailable');
    await expect(dbListTimelineLikes()).rejects.toThrow('tauri runtime unavailable');
    await expect(dbGetWireIdMap()).rejects.toThrow('tauri runtime unavailable');
    await expect(
      dbDeleteTimelineEntry({ recordId: 'r', authorId: 'a' }),
    ).rejects.toThrow('tauri runtime unavailable');
  });
});
