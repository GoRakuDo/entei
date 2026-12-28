/**
 * v1 database migration — remote-parent replies survive the batch.
 * ---------------------------------------------------------------------------
 * A reply to a remote (canonical hex) post has no local parent row. Wave 1E
 * dropped the `parent_id` foreign key from `timeline_posts`, so `dbMigrateV1`
 * must receive that reply with its canonical `parentId` intact — never skipped
 * and never rejected for a missing parent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { runDatabaseMigrationV1 } from '../src/features/database/migration';
import { resetTraceState } from '../src/features/trace/trace-logger';

interface InternalsWindow {
  __TAURI_INTERNALS__?: {
    invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
}

type Handler = (command: string, args?: Record<string, unknown>) => unknown;

function installTauri(handler: Handler = () => null): Array<{
  command: string;
  args: Record<string, unknown> | undefined;
}> {
  const calls: Array<{ command: string; args: Record<string, unknown> | undefined }> = [];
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

describe('runDatabaseMigrationV1 remote-parent replies', () => {
  it('imports replies whose canonical parent has no local row', async () => {
    const remoteParentId = 'a'.repeat(64);
    localStorage.setItem(
      'entei.timeline.v1',
      JSON.stringify({
        schemaVersion: 1,
        posts: [],
        likedIds: [],
        comments: [
          {
            id: 'reply-remote-1',
            postId: remoteParentId,
            author: { name: 'Y', handle: '@y', avatar: '/avatars/7.webp' },
            text: 'reply to remote post',
            createdAt: 101,
            authorId: 'AUTHOR_Y',
            wireId: 'b'.repeat(64),
          },
          {
            id: 'reply-local-2',
            postId: 'local-1',
            author: { name: 'Y', handle: '@y', avatar: '/avatars/7.webp' },
            text: 'reply to local post',
            createdAt: 102,
          },
        ],
      }),
    );

    const calls = installTauri(() => null);
    await runDatabaseMigrationV1();

    const migrate = calls.find((c) => c.command === `${DB}db_migrate_v1`);
    expect(migrate).toBeDefined();
    const payload = migrate!.args!.payload as {
      posts: Array<Record<string, unknown>>;
    };
    const reply = payload.posts.find((p) => p.id === 'reply-remote-1');
    expect(reply).toBeDefined();
    expect(reply).toMatchObject({
      id: 'reply-remote-1',
      parentId: remoteParentId,
      content: 'reply to remote post',
      authorId: 'AUTHOR_Y',
      wireId: 'b'.repeat(64),
      commentsEnabled: true,
    });
    // The local reply is imported too; nothing is dropped.
    expect(payload.posts.find((p) => p.id === 'reply-local-2')).toMatchObject({
      parentId: 'local-1',
    });
    // Completion flag written only after the batch.
    const flag = calls.find((c) => c.command === `${DB}db_kv_set`);
    expect(flag!.args).toEqual({ key: 'migration:v1:completed', value: 'true' });
  });

  it('keeps only the first row per duplicate wireId (UNIQUE index guard)', async () => {
    const sharedWireId = 'c'.repeat(64);
    localStorage.setItem(
      'entei.timeline.v1',
      JSON.stringify({
        schemaVersion: 1,
        posts: [
          {
            id: 'local-first',
            authorName: 'A',
            authorHandle: '@a',
            avatar: '/avatars/1.webp',
            message: 'first',
            createdAt: 10,
            wireId: sharedWireId,
          },
          {
            id: 'local-duplicate',
            authorName: 'B',
            authorHandle: '@b',
            avatar: '/avatars/2.webp',
            message: 'duplicate',
            createdAt: 11,
            wireId: sharedWireId,
          },
        ],
        likedIds: [],
        comments: [
          {
            id: 'reply-duplicate',
            postId: 'remote-parent',
            author: { name: 'C', handle: '@c', avatar: '/avatars/3.webp' },
            text: 'duplicate reply',
            createdAt: 12,
            wireId: sharedWireId,
          },
        ],
      }),
    );

    const calls = installTauri(() => null);
    await runDatabaseMigrationV1();

    const migrate = calls.find((c) => c.command === `${DB}db_migrate_v1`);
    const payload = migrate!.args!.payload as { posts: Array<Record<string, unknown>> };
    expect(payload.posts.map((p) => p.id)).toEqual(['local-first']);
    expect(payload.posts[0]!.wireId).toBe(sharedWireId);
  });
});
