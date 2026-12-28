/**
 * Tests for the local activity record helpers: the three database commands are
 * called with the observed IDs/kinds, and every helper is fail-soft outside
 * Tauri or when the command is missing/rejects (docs FREENET_ACTIVITY_AND_DECAY
 * §2.3).
 */

import { describe, expect, it } from 'bun:test';
import {
  recordTimelineReactionDb,
  recordTimelineViewDb,
  recordWireIdMapDb,
} from '@/features/timeline/freenet-activity';

describe('local activity record (fail-soft)', () => {
  it('calls db_record_timeline_view with the post id', async () => {
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const ok = await recordTimelineViewDb('post-1', {
      runtimeAvailable: () => true,
      invokeCommand: async (command, args) => {
        calls.push({ command, args });
        return null;
      },
    });
    expect(ok).toBe(true);
    expect(calls).toEqual([
      {
        command: 'plugin:database|db_record_timeline_view',
        args: { postId: 'post-1' },
      },
    ]);
  });

  it('calls db_record_reaction with kind/direction/author/createdAt', async () => {
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const ok = await recordTimelineReactionDb(
      {
        targetWireId: 'post-1',
        kind: 'comment',
        direction: 'received',
        authorId: 'peer',
        createdAt: 1234,
      },
      {
        runtimeAvailable: () => true,
        invokeCommand: async (command, args) => {
          calls.push({ command, args });
          return null;
        },
      },
    );
    expect(ok).toBe(true);
    expect(calls).toEqual([
      {
        command: 'plugin:database|db_record_reaction',
        args: {
          targetWireId: 'post-1',
          kind: 'comment',
          direction: 'received',
          authorId: 'peer',
          createdAt: 1234,
        },
      },
    ]);
  });

  it('calls db_upsert_wire_id_map when a canonical id is learned', async () => {
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const ok = await recordWireIdMapDb('local-1', 'aa'.repeat(32), 'me', {
      runtimeAvailable: () => true,
      invokeCommand: async (command, args) => {
        calls.push({ command, args });
        return null;
      },
    });
    expect(ok).toBe(true);
    expect(calls).toEqual([
      {
        command: 'plugin:database|db_upsert_wire_id_map',
        args: { localId: 'local-1', wireId: 'aa'.repeat(32), authorId: 'me' },
      },
    ]);
  });

  it('fails soft outside Tauri and when the command rejects or is missing', async () => {
    let called = 0;
    expect(
      await recordTimelineViewDb('post-1', {
        runtimeAvailable: () => false,
        invokeCommand: async () => {
          called += 1;
          return null;
        },
      }),
    ).toBe(false);
    expect(called).toBe(0);

    expect(
      await recordTimelineReactionDb(
        { targetWireId: 'post-1', kind: 'like', direction: 'given' },
        {
          runtimeAvailable: () => true,
          invokeCommand: async () => {
            throw new Error('Command db_record_reaction not found');
          },
        },
      ),
    ).toBe(false);

    expect(
      await recordWireIdMapDb('local-1', 'wire-1', null, {
        runtimeAvailable: () => true,
        invokeCommand: async () => {
          throw new Error('Command not found');
        },
      }),
    ).toBe(false);
  });
});

import { deriveLastActivityFromRecords } from '@/features/timeline/freenet-activity';

describe('deriveLastActivityFromRecords (timeline activity for 30-day decay)', () => {
  const now = 1_800_000_000_000;

  it('takes the newest created_at per author across posts, replies and likes', () => {
    const map = deriveLastActivityFromRecords(
      [
        { author: 'a', kind: 'post', created_at: 1000 },
        { author: 'a', kind: 'reply', created_at: 3000 },
        { author: 'a', kind: 'like', created_at: 2000 },
        { author: 'b', kind: 'post', created_at: 2500 },
        // Web feed row shape (authorId / createdAt).
        { authorId: 'c', createdAt: 4000 },
      ],
      now,
    );
    expect(map.get('a')).toBe(3000);
    expect(map.get('b')).toBe(2500);
    expect(map.get('c')).toBe(4000);
    expect(map.size).toBe(3);
  });

  it('ignores delete/purge records, missing authors and invalid timestamps', () => {
    const map = deriveLastActivityFromRecords(
      [
        { author: 'a', kind: 'delete', created_at: 9000 },
        { author: 'a', kind: 'purge', created_at: 9500 },
        { author: '', kind: 'post', created_at: 1000 },
        { kind: 'post', created_at: 1000 },
        { author: 'b', kind: 'post', created_at: Number.NaN },
        { author: 'b', kind: 'like' },
      ],
      now,
    );
    expect(map.size).toBe(0);
  });

  it('clamps future (clock-skewed) timestamps to now so a skewed record cannot pin Active', () => {
    const map = deriveLastActivityFromRecords(
      [{ author: 'a', kind: 'post', created_at: now + 86_400_000 }],
      now,
    );
    expect(map.get('a')).toBe(now);
    // Without a clamp argument the raw timestamp is kept (no silent corruption).
    const raw = deriveLastActivityFromRecords([
      { author: 'a', kind: 'post', created_at: now + 86_400_000 },
    ]);
    expect(raw.get('a')).toBe(now + 86_400_000);
  });
});
