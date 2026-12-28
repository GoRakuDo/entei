/**
 * Tests for the daily Board + chunk timeline transport and pure helpers.
 * No real socket/node is started: the WS client runs against a scripted
 * in-memory connection and a fake contract-id resolver.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  ContractKey,
  DeltaUpdate,
  UpdateData,
  UpdateDataType,
  type ResponseHandler,
  type GetRequest,
  type SubscribeRequest,
  type UpdateRequest,
  type DisconnectRequest,
} from '@freenetorg/freenet-stdlib';
import {
  FREENET_PENDING_PUBLISHES_KEY,
  FREENET_PENDING_PUBLISHES_QUARANTINE_KEY,
  FREENET_TIMELINE_CURRENT_BOARD_CODE_HASH,
  FREENET_TIMELINE_CURRENT_CHUNK_CODE_HASH,
  FREENET_TIMELINE_DEFAULT_RECENT_DAYS,
  FREENET_TIMELINE_MAX_STATE_BYTES,
  FreenetTimelineClient,
  canPublishTopLevelPost,
  chunkLabelForMs,
  createLocalStoragePendingStore,
  createLocalStoragePendingStore as createPending,
  enqueuePendingFreenetRecord,
  extractUpdateBytes,
  freenetRecordToTimelinePost,
  freenetReconnectDelay,
  freenetErrorReason,
  initialChunkLabel,
  isChunkCapError,
  isContractMissingError,
  isValidChunkLabel,
  isValidDayLabel,
  mergeFeedPosts,
  mergeThreadComments,
  mergeTimelineRecords,
  nextChunkLabel,
  parseFreenetBoardStateDetailed,
  parseFreenetTimelineRecord,
  parseFreenetTimelineStateDetailed,
  parseReplyToCopy,
  effectiveFreenetRecords,
  freenetDeleteIsAuthorized,
  FREENET_OWNER_AUTHOR_ID,
  publishDelete,
  publishTimelineDelete,
  publishTimelineLike,
  publishTimelinePost,
  publishTimelinePurge,
  freenetPurgeIsAuthorized,
  publishTimelineReply,
  readPendingFreenetPublishes,
  recentUtcDays,
  repliesByParent,
  summarizeRecordLikes,
  utcDayLabel,
  type FreenetConnection,
  type FreenetTimelineRecord,
  type TimelineContractResolver,
} from '@/features/timeline/freenet-timeline';
import {
  enqueueTimelineOutbox,
  listTimelineOutbox,
  TIMELINE_OUTBOX_FALLBACK_KEY,
  updateTimelineOutboxState,
} from '@/features/timeline/timeline-store';

function rustConstant(name: string): number {
  const source = readFileSync(
    new URL('../../../crates/entei-freenet-contract/src/lib.rs', import.meta.url),
    'utf8',
  );
  const match = new RegExp(`pub const ${name}: usize = ([\\d *]+);`).exec(source);
  if (match === null) throw new Error(`${name} not found`);
  return Number(match[1]!.split('*').reduce((a, b) => a * Number(b.trim()), 1));
}

const ID = (c: string) => c.repeat(64);
const AUTHOR = '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C';
const AUTHOR_B = '2bNn7B5kKGmcgMMC9XGRbEux3RMqo8NXxv1RcXD142L3';
const PUBKEY = 'aa'.repeat(38);
const SIG = 'bb'.repeat(70);

function encode(value: unknown): number[] {
  return Array.from(new TextEncoder().encode(JSON.stringify(value)));
}

function isPublished(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  return (value as { published?: boolean }).published === true;
}

function record(over: Partial<FreenetTimelineRecord> = {}): FreenetTimelineRecord {
  const kind = over.kind ?? 'post';
  return {
    id: over.id ?? ID('a'),
    kind,
    author: over.author ?? AUTHOR,
    name: over.name ?? 'Yosia',
    handle: over.handle ?? '@yosia',
    message: over.message ?? (kind === 'like' ? 'like' : 'hello'),
    created_at: over.created_at ?? 1_766_100_000_000,
    parent: over.parent ?? null,
    reply_to_copy: over.reply_to_copy ?? null,
    ...(over.comments_enabled !== undefined
      ? { comments_enabled: over.comments_enabled }
      : {}),
    ...(over.extra !== undefined ? { extra: over.extra } : {}),
    pubkey: over.pubkey ?? PUBKEY,
    sig: over.sig ?? SIG,
  };
}

function replyRecord(over: Partial<FreenetTimelineRecord> = {}): FreenetTimelineRecord {
  return record({
    id: ID('c'),
    kind: 'reply',
    parent: ID('a'),
    reply_to_copy: {
      id: ID('a'),
      author: AUTHOR,
      name: 'Yosia',
      handle: '@yosia',
      message: 'hello',
      created_at: 1_766_100_000_000,
    },
    ...over,
  });
}

function likeRecord(over: Partial<FreenetTimelineRecord> = {}): FreenetTimelineRecord {
  return record({
    id: ID('d'),
    kind: 'like',
    message: 'like',
    parent: ID('a'),
    ...over,
  });
}

function deleteRecord(over: Partial<FreenetTimelineRecord> = {}): FreenetTimelineRecord {
  return record({
    id: ID('e'),
    kind: 'delete',
    message: 'delete',
    parent: ID('a'),
    ...over,
  });
}

function purgeRecord(over: Partial<FreenetTimelineRecord> = {}): FreenetTimelineRecord {
  return record({
    id: ID('f'),
    kind: 'purge',
    message: 'purge',
    parent: ID('e'),
    ...over,
  });
}

describe('UTC day + chunk label helpers', () => {
  it('formats UTC day and 23-char chunk labels', () => {
    const ms = Date.UTC(2026, 11, 26, 13, 45, 1, 23);
    expect(utcDayLabel(ms)).toBe('2026-12-26');
    expect(chunkLabelForMs(ms)).toBe('2026-12-26 13:45:01.023');
    expect(initialChunkLabel('2026-12-26')).toBe('2026-12-26 00:00:00.000');
    expect(isValidDayLabel('2024-02-29')).toBe(true);
    expect(isValidDayLabel('2023-02-29')).toBe(false);
    // Contract v2 requires the space-separated 23-char label (no `T`).
    expect(isValidChunkLabel('2026-12-26 23:59:59.999')).toBe(true);
    expect(isValidChunkLabel('2026-12-26T23:59:59.999')).toBe(false);
    expect(isValidChunkLabel('2026-12-26 24:00:00.000')).toBe(false);
  });

  it('next chunk label is strictly after the last label', () => {
    const now = Date.UTC(2026, 11, 26, 13, 45, 1, 123);
    // Same-millisecond collision uses the branch suffix `-1`, `-2`, ...
    expect(nextChunkLabel('2026-12-26', '2026-12-26 13:45:01.123', now)).toBe(
      '2026-12-26 13:45:01.123-1',
    );
    expect(
      nextChunkLabel('2026-12-26', '2026-12-26 13:45:01.123-1', now),
    ).toBe('2026-12-26 13:45:01.123-2');
    // 23:59:59.999 saturation still produces a strictly later branch label.
    expect(
      nextChunkLabel(
        '2026-12-25',
        '2026-12-25 23:59:59.999',
        Date.UTC(2026, 11, 26, 0, 0, 0, 0),
      ),
    ).toBe('2026-12-25 23:59:59.999-1');
    expect(
      nextChunkLabel(
        '2026-12-25',
        '2026-12-25 23:59:59.999-2',
        Date.UTC(2026, 11, 26, 0, 0, 0, 0),
      ),
    ).toBe('2026-12-25 23:59:59.999-3');
    // Branch labels validate strictly like the contract.
    expect(isValidChunkLabel('2026-12-26 13:45:01.123-1')).toBe(true);
    expect(isValidChunkLabel('2026-12-26 13:45:01.123-9999')).toBe(true);
    expect(isValidChunkLabel('2026-12-26 13:45:01.123-0')).toBe(false);
    expect(isValidChunkLabel('2026-12-26 13:45:01.123-01')).toBe(false);
    expect(isValidChunkLabel('2026-12-26 13:45:01.123-10000')).toBe(false);
    // Exhausting the last label of a UTC day fails explicitly (never same value).
    expect(
      nextChunkLabel(
        '2026-12-25',
        '2026-12-25 23:59:59.999-9999',
        Date.UTC(2026, 11, 26, 0, 0, 0, 0),
      ),
    ).toBeNull();
  });

  it('lists tomorrow (+1) plus today and previous UTC days newest first', () => {
    const now = Date.UTC(2026, 0, 1, 0, 30, 0);
    expect(recentUtcDays(now, 3)).toEqual([
      '2026-01-02',
      '2026-01-01',
      '2025-12-31',
      '2025-12-30',
    ]);
  });

  it('guard: top-level posts only allowed on today UTC day', () => {
    const now = Date.UTC(2026, 11, 26, 12, 0, 0);
    expect(canPublishTopLevelPost(Date.UTC(2026, 11, 26, 0, 0, 0), now)).toBe(true);
    expect(canPublishTopLevelPost(Date.UTC(2026, 11, 25, 23, 59, 59, 999), now)).toBe(false);
    // Boundary: 00:00:00 UTC is the new day.
    const boundary = Date.UTC(2026, 11, 27, 0, 0, 0);
    expect(canPublishTopLevelPost(boundary, now)).toBe(false);
  });
});

describe('record parsing', () => {
  it('parses post/reply/like records and rejects shape violations', () => {
    expect(parseFreenetTimelineRecord(record())?.kind).toBe('post');
    expect(parseFreenetTimelineRecord(replyRecord())?.reply_to_copy?.id).toBe(ID('a'));
    expect(parseFreenetTimelineRecord(likeRecord())?.message).toBe('like');
    // v2: reply_to_copy.id must equal the reply's parent id.
    const wrongCopy = replyRecord();
    if (wrongCopy.reply_to_copy) {
      wrongCopy.reply_to_copy = { ...wrongCopy.reply_to_copy, id: ID('z') };
    }
    expect(parseFreenetTimelineRecord(wrongCopy)).toBeNull();

    // post must not carry parent or copy
    expect(parseFreenetTimelineRecord(record({ parent: ID('a') }))).toBeNull();
    // reply requires parent + copy
    expect(parseFreenetTimelineRecord(record({ kind: 'reply', parent: ID('a') }))).toBeNull();
    // like must have message "like" and parent
    expect(parseFreenetTimelineRecord(likeRecord({ message: 'nope' }))).toBeNull();
    expect(parseFreenetTimelineRecord(likeRecord({ parent: null }))).toBeNull();
    // caps and empty fields
    expect(parseFreenetTimelineRecord(record({ name: 'n'.repeat(65) }))).toBeNull();
    expect(parseFreenetTimelineRecord(record({ message: 'm'.repeat(361) }))).toBeNull();
    expect(parseFreenetTimelineRecord(record({ id: 'nothex' }))).toBeNull();
    expect(parseFreenetTimelineRecord(record({ sig: 'zz' }))).toBeNull();
    expect(parseReplyToCopy({ ...replyRecord().reply_to_copy, id: 'x' })).toBeNull();
  });
});

describe('state + board parsing', () => {
  it('parses chunk state and treats legacy {posts,likes} as invalid (never empty)', () => {
    const ok = parseFreenetTimelineStateDetailed(
      encode({ schema_version: 1, records: [record()] }),
    );
    expect(ok.kind).toBe('ok');
    expect(ok.state.records).toHaveLength(1);
    expect(parseFreenetTimelineStateDetailed([]).kind).toBe('empty');
    // null is the contract's initial state (empty, not invalid).
    expect(parseFreenetTimelineStateDetailed(encode(null)).kind).toBe('empty');
    expect(parseFreenetTimelineStateDetailed(encode('null')).kind).toBe('invalid');
    expect(parseFreenetTimelineStateDetailed(encode({ posts: [], likes: [] })).kind).toBe('invalid');
    expect(parseFreenetTimelineStateDetailed(encode([])).kind).toBe('invalid');
    // Duplicate ids / invalid record fail closed.
    expect(
      parseFreenetTimelineStateDetailed(
        encode({ schema_version: 1, records: [record(), record()] }),
      ).kind,
    ).toBe('invalid');
    // Forward-compatible envelope: a future positive schema_version keeps its
    // valid records readable (rollback resilience).
    const future = parseFreenetTimelineStateDetailed(
      encode({ schema_version: 2, records: [record()] }),
    );
    expect(future.kind).toBe('ok');
    expect(future.state.records).toHaveLength(1);
    // Corrupt explicit envelopes stay fail-closed (0, negative, fractional,
    // string, null).
    for (const bad of [0, -1, 1.5, '1', null]) {
      expect(
        parseFreenetTimelineStateDetailed(
          encode({ schema_version: bad, records: [] }),
        ).kind,
      ).toBe('invalid');
    }
    // Missing schema_version is legacy-compatible and defaults to 1 (mirrors
    // Rust #[serde(default = "default_schema_version")]).
    const legacy = parseFreenetTimelineStateDetailed(
      encode({ records: [record()] }),
    );
    expect(legacy.kind).toBe('ok');
    expect(legacy.state.records).toHaveLength(1);
  });

  it('parses board state {chunks} and rejects duplicate or wrong-day labels', () => {
    const bytes = encode({
      chunks: ['2026-12-26 00:00:00.000', '2026-12-26 13:45:01.123'],
    });
    const board = parseFreenetBoardStateDetailed(bytes, '2026-12-26');
    expect(board.kind).toBe('ok');
    expect(board.state.chunks).toHaveLength(2);
    expect(parseFreenetBoardStateDetailed(bytes, '2026-12-25').kind).toBe('invalid');
    // Duplicates are refused; order is free (board order is unconstrained).
    expect(
      parseFreenetBoardStateDetailed(
        encode({ chunks: ['2026-12-26 00:00:00.000', '2026-12-26 00:00:00.000'] }),
        '2026-12-26',
      ).kind,
    ).toBe('invalid');
    expect(
      parseFreenetBoardStateDetailed(
        encode({ chunks: ['2026-12-26 13:45:01.123', '2026-12-26 00:00:00.000'] }),
        '2026-12-26',
      ).kind,
    ).toBe('ok');
    expect(parseFreenetBoardStateDetailed([], '2026-12-26').kind).toBe('empty');
    // Board schema_version: absent is legacy-valid, future positive integer is
    // read forward-compatibly, corrupt values fail closed.
    expect(
      parseFreenetBoardStateDetailed(
        encode({ schema_version: 2, chunks: ['2026-12-26 00:00:00.000'] }),
        '2026-12-26',
      ).kind,
    ).toBe('ok');
    expect(
      parseFreenetBoardStateDetailed(
        encode({ schema_version: 1, chunks: ['2026-12-26 00:00:00.000'] }),
        '2026-12-26',
      ).kind,
    ).toBe('ok');
    for (const bad of [0, -1, 1.5, '1', null]) {
      expect(
        parseFreenetBoardStateDetailed(
          encode({ schema_version: bad, chunks: [] }),
          '2026-12-26',
        ).kind,
      ).toBe('invalid');
    }
    // Board PUT initial state is `null` → empty.
    expect(
      parseFreenetBoardStateDetailed(
        Array.from(new TextEncoder().encode('null')),
        '2026-12-26',
      ).kind,
    ).toBe('empty');
    // A JSON string "null" is NOT the null initial state: invalid.
    expect(
      parseFreenetBoardStateDetailed(
        Array.from(new TextEncoder().encode('"null"')),
        '2026-12-26',
      ).kind,
    ).toBe('invalid');
    expect(
      parseFreenetBoardStateDetailed(
        Array.from(new TextEncoder().encode('123')),
        '2026-12-26',
      ).kind,
    ).toBe('invalid');
  });

  it('matches the chunk contract byte cap (10 MiB)', () => {
    expect(FREENET_TIMELINE_MAX_STATE_BYTES).toBe(rustConstant('MAX_STATE_BYTES'));
  });
});

describe('merging, likes, replies', () => {
  it('merges records by id (dedupe) newest first', () => {
    const a = record({ id: ID('a'), created_at: 100 });
    const b = record({ id: ID('b'), created_at: 200 });
    const merged = mergeTimelineRecords([a], [b, a]);
    expect(merged.map((r) => r.id)).toEqual([ID('b'), ID('a')]);
  });

  it('summarizes likes by unique author and active flag', () => {
    const likeByA = likeRecord({ id: ID('1'), author: AUTHOR });
    const likeByADup = likeRecord({ id: ID('2'), author: AUTHOR });
    const likeByB = likeRecord({ id: ID('3'), author: AUTHOR_B });
    const otherTarget = likeRecord({ id: ID('4'), author: AUTHOR_B, parent: ID('z'), message: 'like' });
    const records = [likeByA, likeByADup, likeByB, otherTarget];
    expect(summarizeRecordLikes(records, ID('a'), AUTHOR)).toEqual({ count: 2, active: true });
    expect(summarizeRecordLikes(records, ID('a'), AUTHOR_B)).toEqual({ count: 2, active: true });
    expect(summarizeRecordLikes(records, ID('a'), 'someone')).toEqual({ count: 2, active: false });
    expect(summarizeRecordLikes(records, ID('z'), AUTHOR_B)).toEqual({ count: 1, active: true });
  });

  it('projects records to feed posts (never likes) and keeps reply parent ids', () => {
    const post = freenetRecordToTimelinePost(record());
    expect(post.id).toBe(ID('a'));
    expect(post.authorName).toBe('Yosia');
    expect(post.authorHandle).toBe('@yosia');
    const reply = freenetRecordToTimelinePost(replyRecord());
    expect(reply.parentId).toBe(ID('a'));
  });

  it('groups replies by parent even when the parent record is absent (reply_to_copy)', () => {
    const map = repliesByParent([replyRecord()]);
    const list = map.get(ID('a')) ?? [];
    expect(list).toHaveLength(1);
    expect(list[0]?.replyToCopy?.message).toBe('hello');
  });

  it('merges local and remote comments oldest first', () => {
    const local = [
      {
        id: 'local-1',
        postId: ID('a'),
        author: { name: 'me', handle: '@me', avatar: '/avatars/1.webp' },
        text: 'mine',
        createdAt: 100,
      },
    ];
    const remote = repliesByParent([replyRecord({ created_at: 50 })]).get(ID('a')) ?? [];
    const merged = mergeThreadComments(local, remote, { postId: ID('a') });
    expect(merged.map((c) => c.text)).toEqual(['hello', 'mine']);
  });

  it('parses a delete marker and validates its shape', () => {
    const good = parseFreenetTimelineRecord(deleteRecord());
    expect(good?.kind).toBe('delete');
    expect(good?.parent).toBe(ID('a'));
    expect(parseFreenetTimelineRecord(deleteRecord({ message: 'bye' }))).toBeNull();
    expect(parseFreenetTimelineRecord(deleteRecord({ parent: null }))).toBeNull();
    expect(
      parseFreenetTimelineRecord(
        deleteRecord({
          reply_to_copy: {
            id: ID('a'),
            author: AUTHOR,
            name: 'Yosia',
            handle: '@yosia',
            message: 'hello',
            created_at: 1,
          },
        }),
      ),
    ).toBeNull();
  });

  it('delete removes the target record from the merged feed (own author)', () => {
    const post = record({ id: ID('a'), message: 'secret body' });
    const other = record({ id: ID('b'), message: 'keep me' });
    const del = deleteRecord({ parent: ID('a'), author: AUTHOR });
    const merged = mergeTimelineRecords([post, other], [del]);
    expect(merged.map((r) => r.id)).toEqual([ID('e'), ID('b')]);
    expect(merged.some((r) => r.message === 'secret body')).toBe(false);
    // A delete arriving before its target still hides the target.
    const mergedReverse = mergeTimelineRecords([del], [post, other]);
    expect(mergedReverse.some((r) => r.id === ID('a'))).toBe(false);
    // Raw effective view mirrors the contract.
    expect(
      effectiveFreenetRecords([post, other, del]).map((r) => r.id),
    ).toEqual([ID('b'), ID('e')]);
  });

  it('a third party cannot delete another author\'s record, the owner can', () => {
    const post = record({ id: ID('a'), author: AUTHOR, message: 'secret' });
    const thirdParty = deleteRecord({ parent: ID('a'), author: AUTHOR_B });
    expect(freenetDeleteIsAuthorized(AUTHOR, AUTHOR_B)).toBe(false);
    const merged = mergeTimelineRecords([post], [thirdParty]);
    expect(merged.map((r) => r.id)).toContain(ID('a'));
    // The unauthorized marker is dropped (mirror of the contract merge).
    expect(merged.map((r) => r.id)).not.toContain(ID('e'));

    expect(FREENET_OWNER_AUTHOR_ID).toBe(
      '63iTh6HKfjp9i2XFbmKauPLzU2wyFEQuEGYb4EDvygyr',
    );
    expect(freenetDeleteIsAuthorized(AUTHOR, FREENET_OWNER_AUTHOR_ID)).toBe(true);
    const ownerDelete = deleteRecord({
      parent: ID('a'),
      author: FREENET_OWNER_AUTHOR_ID,
    });
    const ownerMerged = mergeTimelineRecords([post], [ownerDelete]);
    expect(ownerMerged.map((r) => r.id)).toEqual([ID('e')]);
    expect(ownerMerged.some((r) => r.message === 'secret')).toBe(false);
  });

  it('publishDelete signs a delete marker and publishes to the target day', async () => {
    const published: Array<{ record: FreenetTimelineRecord; day?: string }> = [];
    const result = await publishDelete(
      {
        targetId: ID('a'),
        targetCreatedAt: Date.UTC(2026, 11, 25, 10, 0, 0),
        name: 'Yosia',
        handle: '@yosia',
        createdAt: Date.UTC(2026, 11, 26, 10, 0, 0),
      },
      {
        client: {
          async publishRecord(rec: FreenetTimelineRecord, day?: string) {
            published.push({ record: rec, day });
            return true;
          },
        } as unknown as Pick<FreenetTimelineClient, 'publishRecord'>,
        fetchStatus: async () => ({ unlocked: true, authorId: AUTHOR }),
        signRecord: async (input) => {
          expect(input.kind).toBe('delete');
          expect(input.message).toBe('delete');
          expect(input.parent).toBe(ID('a'));
          return deleteRecord({
            id: ID('e'),
            created_at: input.created_at,
            message: 'delete',
            parent: ID('a'),
          });
        },
      },
    );
    expect(result.published).toBe(true);
    expect(result.record?.kind).toBe('delete');
    expect(published).toHaveLength(1);
    expect(published[0]?.day).toBe('2026-12-25');
    expect(publishDelete).toBe(publishTimelineDelete);
  });


  it('parses a purge record and validates its shape', () => {
    const good = parseFreenetTimelineRecord(purgeRecord());
    expect(good?.kind).toBe('purge');
    expect(good?.message).toBe('purge');
    expect(good?.parent).toBe(ID('e'));
    expect(parseFreenetTimelineRecord(purgeRecord({ message: 'delete' }))).toBeNull();
    expect(parseFreenetTimelineRecord(purgeRecord({ parent: null }))).toBeNull();
    expect(
      parseFreenetTimelineRecord(
        purgeRecord({
          reply_to_copy: {
            id: ID('a'),
            author: AUTHOR,
            name: 'Yosia',
            handle: '@yosia',
            message: 'hello',
            created_at: 1,
          },
        }),
      ),
    ).toBeNull();
  });

  it('purge removes the delete marker but keeps the target hidden and the purge live', () => {
    const post = record({ id: ID('a'), message: 'secret body' });
    const del = deleteRecord({ parent: ID('a'), author: AUTHOR });
    const purge = purgeRecord({ parent: del.id, author: AUTHOR });
    const merged = mergeTimelineRecords([post, del], [purge]);
    expect(merged.map((r) => r.id)).toEqual([ID('f')]);
    expect(merged.some((r) => r.message === 'secret body')).toBe(false);

    // Order independence: purge arriving before delete converges.
    const purgeFirst = mergeTimelineRecords([post, purge], [del]);
    expect(purgeFirst.map((r) => r.id)).toEqual([ID('f')]);

    // Raw effective view mirrors the contract.
    expect(effectiveFreenetRecords([post, del, purge]).map((r) => r.id)).toEqual([
      ID('f'),
    ]);
  });

  it('a third party cannot purge a delete marker, the owner can', () => {
    const post = record({ id: ID('a'), message: 'secret' });
    const del = deleteRecord({ parent: ID('a'), author: AUTHOR });
    const thirdParty = purgeRecord({ parent: del.id, author: AUTHOR_B });
    expect(freenetPurgeIsAuthorized(AUTHOR, AUTHOR_B)).toBe(false);
    expect(freenetPurgeIsAuthorized(AUTHOR, FREENET_OWNER_AUTHOR_ID)).toBe(true);
    const merged = mergeTimelineRecords([post, del], [thirdParty]);
    // Forged purge is dropped; the delete marker and its tombstone survive.
    expect(merged.map((r) => r.id)).toEqual([ID('e')]);
    expect(merged.some((r) => r.message === 'secret')).toBe(false);

    const ownerPurge = purgeRecord({
      parent: del.id,
      author: FREENET_OWNER_AUTHOR_ID,
    });
    const ownerMerged = mergeTimelineRecords([post, del], [ownerPurge]);
    expect(ownerMerged.map((r) => r.id)).toEqual([ID('f')]);
  });

  it('a purge naming an existing non-delete record is dropped', () => {
    const post = record({ id: ID('a'), message: 'body' });
    const bogus = purgeRecord({ parent: post.id, author: AUTHOR });
    const merged = mergeTimelineRecords([post], [bogus]);
    expect(merged.map((r) => r.id)).toEqual([ID('a')]);
  });

  it('publishTimelinePurge is owner-only and publishes to the given day', async () => {
    const published: Array<{ record: FreenetTimelineRecord; day?: string }> = [];
    const deps = {
      client: {
        async publishRecord(rec: FreenetTimelineRecord, day?: string) {
          published.push({ record: rec, day });
          return true;
        },
      } as unknown as Pick<FreenetTimelineClient, 'publishRecord'>,
      fetchStatus: async () => ({ unlocked: true, authorId: AUTHOR }),
      signRecord: async (input: {
        kind: string;
        message: string;
        parent?: string | null;
        created_at: number;
      }) =>
        purgeRecord({
          created_at: input.created_at,
          message: input.message,
          parent: input.parent ?? null,
        }),
    };
    // Non-owner identity is refused before signing.
    const denied = await publishTimelinePurge(
      {
        deleteRecordId: ID('e'),
        day: '2026-12-25',
        name: 'Yosia',
        handle: '@yosia',
        createdAt: Date.UTC(2026, 11, 26, 10, 0, 0),
      },
      deps,
    );
    expect(denied.published).toBe(false);
    expect(denied.reason).toBe('not-owner');
    expect(published).toHaveLength(0);

    const ownerDeps = {
      ...deps,
      fetchStatus: async () => ({
        unlocked: true,
        authorId: FREENET_OWNER_AUTHOR_ID,
      }),
      signRecord: async (input: {
        kind: string;
        message: string;
        parent?: string | null;
        created_at: number;
      }) => {
        expect(input.kind).toBe('purge');
        expect(input.message).toBe('purge');
        expect(input.parent).toBe(ID('e'));
        return purgeRecord({ created_at: input.created_at, parent: ID('e') });
      },
    };
    const result = await publishTimelinePurge(
      {
        deleteRecordId: ID('e'),
        day: '2026-12-25',
        name: 'Yosia',
        handle: '@yosia',
        createdAt: Date.UTC(2026, 11, 26, 10, 0, 0),
      },
      ownerDeps,
    );
    expect(result.published).toBe(true);
    expect(result.record?.kind).toBe('purge');
    expect(published).toHaveLength(1);
    expect(published[0]?.day).toBe('2026-12-25');
  });

  it('mergeFeedPosts keeps local copy and dedupes own echo', () => {
    const local = [
      {
        id: 'local-1',
        authorName: 'Yosia',
        authorHandle: '@yosia',
        authorId: AUTHOR,
        avatar: '/avatars/1.webp',
        message: 'hello',
        createdAt: 100,
      },
    ];
    const remote = [
      {
        id: ID('a'),
        authorName: 'Yosia',
        authorHandle: '@yosia',
        authorId: AUTHOR,
        avatar: '/avatars/1.webp',
        message: 'hello',
        createdAt: 100,
      },
    ];
    const merged = mergeFeedPosts(local, remote, { selfAuthorId: AUTHOR });
    expect(merged.map((p) => p.id)).toContain('local-1');
    expect(merged.map((p) => p.id)).not.toContain(ID('a'));
  });
});

describe('publish helpers + pending store', () => {
  it('publishTimelineLike signs a like record and publishes to target day', async () => {
    const published: Array<{ record: FreenetTimelineRecord; day?: string }> = [];
    const result = await publishTimelineLike(
      {
        targetId: ID('a'),
        targetCreatedAt: Date.UTC(2026, 11, 25, 10, 0, 0),
        name: 'Yosia',
        handle: '@yosia',
        createdAt: Date.UTC(2026, 11, 26, 10, 0, 0),
      },
      {
        client: {
          async publishRecord(rec: FreenetTimelineRecord, day?: string) {
            published.push({ record: rec, day });
            return true;
          },
        } as unknown as Pick<FreenetTimelineClient, 'publishRecord'>,
        fetchStatus: async () => ({ unlocked: true, authorId: AUTHOR }),
        signRecord: async (input) =>
          likeRecord({ id: ID('9'), created_at: input.created_at, message: 'like' }),
      },
    );
    expect(result.published).toBe(true);
    expect(published[0]?.day).toBe('2026-12-25');
  });

  it('publishTimelineReply includes reply_to_copy and rejects missing parent/sign failure', async () => {
    const result = await publishTimelineReply(
      {
        parentCanonicalId: ID('a'),
        replyToCopy: {
          id: ID('a'),
          author: AUTHOR,
          name: 'Yosia',
          handle: '@yosia',
          message: 'hello',
          created_at: Date.UTC(2026, 11, 25, 10, 0, 0),
        },
        message: 'nice',
        name: 'Yosia',
        handle: '@yosia',
        createdAt: Date.UTC(2026, 11, 26, 10, 0, 0),
      },
      {
        client: null,
        fetchStatus: async () => ({ unlocked: true, authorId: AUTHOR }),
        signRecord: async (input) => replyRecord({ reply_to_copy: input.reply_to_copy ?? null }),
        queueRecord: (entry) => {
          const map = new Map<string, string>();
          const kv = {
            getItem: (k: string) => map.get(k) ?? null,
            setItem: (k: string, v: string) => void map.set(k, v),
          };
          return enqueuePendingFreenetRecord(
            entry.record,
            entry.day,
            createPending(kv),
          );
        },
      },
    );
    expect(result.queued).toBe(true);
    expect(result.signed?.reply_to_copy?.id).toBe(ID('a'));
  });

  function memoryStorage() {
    const map = new Map<string, string>();
    return {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => void map.set(key, value),
      removeItem: (key: string) => void map.delete(key),
    };
  }

  it('pending store round-trips new record entries and quarantines old shapes', () => {
    const storage = memoryStorage();
    const store = createLocalStoragePendingStore(storage);
    const rec = record({ id: ID('e') });
    expect(enqueuePendingFreenetRecord(rec, '2026-12-26', store)).toBe(true);
    expect(readPendingFreenetPublishes(store)).toEqual([{ record: rec, day: '2026-12-26' }]);

    storage.setItem(
      FREENET_PENDING_PUBLISHES_KEY,
      JSON.stringify([{ id: 'old-post', author: AUTHOR }]),
    );
    const store2 = createLocalStoragePendingStore(storage);
    expect(readPendingFreenetPublishes(store2)).toEqual([]);
    expect(storage.getItem(FREENET_PENDING_PUBLISHES_QUARANTINE_KEY)).toContain('old-post');
  });
});

/* ------------------------------------------------------------------------ */
/* Client with fake contracts                                                */
/* ------------------------------------------------------------------------ */

function hexKey(key: ContractKey): string {
  return Array.from(key.bytes())
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function makeHarness(options: {
  now: number;
  boards?: Map<string, { chunks: string[] }>;
  chunks?: Map<string, FreenetTimelineRecord[]>;
  failCapLabels?: Set<string>;
  putHook?: (kind: 'board' | 'chunk', id: string) => Promise<boolean | void> | boolean | void;
  updateRejectOnce?: Set<string>;
  boardErrorUntilPut?: boolean;
}) {
  let boardPutDone = false;
  const boards = options.boards ?? new Map<string, { chunks: string[] }>();
  const chunks = options.chunks ?? new Map<string, FreenetTimelineRecord[]>();
  const keyToTarget = new Map<string, { kind: 'board' | 'chunk'; id: string }>();
  const register = (kind: 'board' | 'chunk', id: string): string => {
    const contractId = fakeInstanceId(`${kind}:${id}`);
    keyToTarget.set(hexKey(ContractKey.fromInstanceId(contractId)), { kind, id });
    return contractId;
  };
  const events: string[] = [];
  const resolver: TimelineContractResolver = {
    async boardContractId(day) {
      return register('board', day);
    },
    async chunkContractId(label) {
      return register('chunk', label);
    },
    requestBoardPut: async (day) => {
      events.push(`board-put:${day}`);
      const result = await options.putHook?.('board', day);
      if (result !== false) boardPutDone = true;
      return result;
    },
    requestChunkPut: async (label) => {
      events.push(`chunk-put:${label}`);
      return options.putHook?.('chunk', label);
    },
    appendBoardChunks: async (day, labels) => {
      events.push(`board-append:${day}`);
      const current = boards.get(day)?.chunks ?? [];
      const merged = [...new Set([...current, ...labels])].sort((a, b) => {
        const ta = a.slice(0, 23);
        const tb = b.slice(0, 23);
        if (ta !== tb) return ta < tb ? -1 : 1;
        const ba = a.includes('-') ? Number(a.slice(a.indexOf('-') + 1)) : 0;
        const bb = b.includes('-') ? Number(b.slice(b.indexOf('-') + 1)) : 0;
        return ba - bb;
      });
      boards.set(day, { chunks: merged });
      return true;
    },
  };
  const updates: Array<{ kind: 'board' | 'chunk'; id: string; payload: unknown }> = [];
  const rejectedOnce = new Set<string>();
  const connection: FreenetConnection = {
    async get(req: GetRequest) {
      const target = keyToTarget.get(
        hexKey((req as unknown as { key: ContractKey }).key),
      );
      if (!target) throw new Error('unknown contract');
      events.push(`${target.kind}-get:${target.id}`);
      if (target.kind === 'board') {
        if (options.boardErrorUntilPut && !boardPutDone) {
          throw new Error('host error: contract not yet hosted');
        }
        const board = boards.get(target.id);
        if (!board) throw new Error('not found');
        return { state: encode(board) } as never;
      }
      const records = chunks.get(target.id);
      if (!records) throw new Error('not found');
      return { state: encode({ schema_version: 1, records }) } as never;
    },
    async subscribe(_req: SubscribeRequest) {
      return undefined as never;
    },
    async update(req: UpdateRequest) {
      const rawReq = req as unknown as {
        key: ContractKey;
        updateData?: UpdateData;
        data?: UpdateData;
      };
      const target = keyToTarget.get(hexKey(rawReq.key));
      const data = rawReq.updateData ?? rawReq.data;
      if (!target || !data) throw new Error('invalid update');
      events.push(`${target.kind}-update:${target.id}`);
      const rejectKey = `${target.kind}:${target.id}`;
      if (
        options.updateRejectOnce?.has(rejectKey) &&
        !rejectedOnce.has(rejectKey)
      ) {
        rejectedOnce.add(rejectKey);
        throw new Error('originator missing contract code');
      }
      const raw = extractUpdateBytes(data)?.bytes ?? [];
      const parsed = JSON.parse(new TextDecoder().decode(Uint8Array.from(raw)));
      updates.push({ kind: target.kind, id: target.id, payload: parsed });
      if (target.kind === 'board') {
        const current = boards.get(target.id)?.chunks ?? [];
        const candidate: string[] = parsed.chunks;
        if (
          candidate.length < current.length ||
          !current.every((label, i) => candidate[i] === label)
        ) {
          throw new Error('InvalidDelta: not an append');
        }
        boards.set(target.id, { chunks: candidate });
        return undefined as never;
      }
      if (options.failCapLabels?.has(target.id)) {
        throw new Error('InvalidState: CHUNK_CAPACITY_EXCEEDED: max_state_bytes exceeded');
      }
      const current = chunks.get(target.id) ?? [];
      const incoming: FreenetTimelineRecord[] = parsed.records;
      const byId = new Map(current.map((r) => [r.id, r]));
      for (const rec of incoming) byId.set(rec.id, rec);
      chunks.set(target.id, [...byId.values()]);
      return undefined as never;
    },
    async disconnect(_req: DisconnectRequest) {},
  } as FreenetConnection;
  const client = new FreenetTimelineClient({
    createConnection: (_url: string, handler: ResponseHandler) => {
      handler.onOpen();
      return connection;
    },
    resolveContracts: resolver,
    now: () => options.now,
  });
  return { client, boards, chunks, updates, connection, events };
}

/** Deterministic valid 32-byte base58 contract id per label. */
function fakeInstanceId(label: string): string {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let hash = 2166136261;
  const bytes: number[] = [];
  for (let i = 0; i < 32; i += 1) {
    hash ^= label.charCodeAt(i % Math.max(1, label.length));
    hash = Math.imul(hash, 16777619) >>> 0;
    bytes.push(hash & 0xff);
  }
  const digits: number[] = [];
  for (const byte of bytes) {
    let carry = byte;
    for (let j = 0; j < digits.length; j += 1) {
      carry += (digits[j] as number) << 8;
      digits[j] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  let out = '';
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    out += alphabet[digits[i] as number];
  }
  return out;
}

describe('FreenetTimelineClient — Board + chunks', () => {
  const NOW = Date.UTC(2026, 11, 26, 12, 0, 0);

  it('reads today Board, follows chunk labels and merges records', async () => {
    const day = '2026-12-26';
    const boards = new Map([[day, { chunks: [`${day} 00:00:00.000`, `${day} 01:00:00.000`] }]]);
    const chunks = new Map([
      [`${day} 00:00:00.000`, [record({ id: ID('a'), created_at: NOW - 10_000 })]],
      [`${day} 01:00:00.000`, [record({ id: ID('b'), created_at: NOW - 5_000 })]],
    ]);
    const { client } = makeHarness({ now: NOW, boards, chunks });
    expect(await client.connect()).toBe(true);
    const state = await client.loadFullState();
    expect(state.records.map((r) => r.id).sort()).toEqual([ID('a'), ID('b')].sort());
  });

  it('publishes a post to the last chunk of today Board (creating initial chunk when empty)', async () => {
    const { client, boards, chunks } = makeHarness({ now: NOW });
    await client.connect();
    const rec = record({ id: ID('f'), created_at: NOW });
    expect(isPublished(await client.publishRecord(rec))).toBe(true);
    expect(boards.get('2026-12-26')?.chunks).toEqual(['2026-12-26 00:00:00.000']);
    expect(chunks.get('2026-12-26 00:00:00.000')?.map((r) => r.id)).toEqual([ID('f')]);
  });

  it('publishes a top-level post to its created_at day Board (never discarded)', async () => {
    const { client, boards, chunks } = makeHarness({ now: NOW });
    await client.connect();
    const past = Date.UTC(2026, 11, 25, 12, 0, 0);
    const rec = record({ id: ID('e'), created_at: past });
    expect(isPublished(await client.publishRecord(rec))).toBe(true);
    expect(boards.get('2026-12-25')?.chunks).toEqual(['2026-12-25 00:00:00.000']);
    expect(chunks.get('2026-12-25 00:00:00.000')?.map((r) => r.id)).toEqual([ID('e')]);
    expect(client.pendingPublishCount).toBe(0);
  });

  it('writes replies/likes to the parent day Board override', async () => {
    const day = '2026-12-25';
    const boards = new Map([[day, { chunks: [`${day} 00:00:00.000`] }]]);
    const { client, chunks } = makeHarness({ now: NOW, boards });
    await client.connect();
    const like = likeRecord({ id: ID('9'), created_at: NOW });
    expect(isPublished(await client.publishRecord(like, day))).toBe(true);
    expect(chunks.get(`${day} 00:00:00.000`)?.map((r) => r.id)).toEqual([ID('9')]);
  });

  it('10 MiB overflow rejection re-GETs Board, appends a new branch-safe chunk label and retries', async () => {
    const day = '2026-12-26';
    const first = `${day} 00:00:00.000`;
    const boards = new Map([[day, { chunks: [first] }]]);
    const { client, chunks, events } = makeHarness({
      now: NOW,
      boards,
      chunks: new Map([[first, []]]),
      failCapLabels: new Set([first]),
    });
    await client.connect();
    const rec = record({ id: ID('7'), created_at: NOW });
    expect(isPublished(await client.publishRecord(rec))).toBe(true);
    const expectedNew = chunkLabelForMs(NOW);
    expect(boards.get(day)?.chunks).toEqual([first, expectedNew]);
    expect(chunks.get(expectedNew)?.map((r) => r.id)).toEqual([ID('7')]);
    expect(events).toContain(`board-append:${day}`);
    // Latest Board GET precedes the append command, which precedes the new chunk write.
    const appendIdx = events.indexOf(`board-append:${day}`);
    const getBeforeAppend = events.findIndex(
      (event, index) => index < appendIdx && event.startsWith('board-get:'),
    );
    expect(getBeforeAppend).toBeGreaterThan(-1);
    expect(events.indexOf(`chunk-update:${expectedNew}`)).toBeGreaterThan(appendIdx);
  });

  it('awaits Board PUT before any Board update (never updates while PUT pending)', async () => {
    let releasePut!: (ok: boolean) => void;
    const putPending = new Promise<boolean>((resolve) => {
      releasePut = resolve;
    });
    const { client, updates, events } = makeHarness({
      now: NOW,
      putHook: (kind) => (kind === 'board' ? putPending : true),
    });
    await client.connect();
    const rec = record({ id: ID('8'), created_at: NOW });
    const publishing = client.publishRecord(rec);
    // Give the async chain a chance: update must NOT have run yet.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(updates).toHaveLength(0);
    expect(events).toEqual(['board-put:2026-12-26']);
    // No Board GET (which would subscribe/read) before the PUT resolved.
    expect(events.some((e) => e.startsWith('board-get'))).toBe(false);
    releasePut(true);
    expect(isPublished(await publishing)).toBe(true);
    expect(updates.some((u) => u.kind === 'chunk')).toBe(true);
    expect(events.indexOf('board-put:2026-12-26')).toBeLessThan(
      events.indexOf('board-get:2026-12-26'),
    );
    expect(events.indexOf('board-get:2026-12-26')).toBeLessThan(
      events.indexOf('board-append:2026-12-26'),
    );
  });

  it('awaits chunk PUT before the chunk update and retries a rejected update once', async () => {
    const day = '2026-12-26';
    const label = `${day} 00:00:00.000`;
    const { client, events, updates } = makeHarness({
      now: NOW,
      boards: new Map([[day, { chunks: [label] }]]),
      chunks: new Map([[label, []]]),
      updateRejectOnce: new Set([`chunk:${label}`]),
    });
    await client.connect();
    const rec = record({ id: ID('9'), created_at: NOW });
    expect(isPublished(await client.publishRecord(rec))).toBe(true);
    expect(events).toContain(`chunk-put:${label}`);
    expect(events.indexOf(`chunk-put:${label}`)).toBeLessThan(
      events.indexOf(`chunk-update:${label}`),
    );
    expect(events.indexOf(`chunk-put:${label}`)).toBeLessThan(
      events.indexOf(`chunk-get:${label}`),
    );
    // First chunk update was rejected, the one-shot retry succeeded.
    expect(
      events.filter((event) => event === `chunk-update:${label}`),
    ).toHaveLength(2);
    expect(updates.filter((u) => u.kind === 'chunk')).toHaveLength(1);
  });

  it('does not send any update when Board or chunk PUT fails', async () => {
    const boardFailed = makeHarness({
      now: NOW,
      putHook: (kind) => kind !== 'board',
    });
    await boardFailed.client.connect();
    expect(
      isPublished(
        await boardFailed.client.publishRecord(record({ id: ID('6'), created_at: NOW })),
      ),
    ).toBe(false);
    expect(boardFailed.updates).toHaveLength(0);

    const day = '2026-12-26';
    const label = `${day} 00:00:00.000`;
    const chunkFailed = makeHarness({
      now: NOW,
      boards: new Map([[day, { chunks: [label] }]]),
      putHook: (kind) => kind !== 'chunk',
    });
    await chunkFailed.client.connect();
    expect(
      isPublished(
        await chunkFailed.client.publishRecord(record({ id: ID('5'), created_at: NOW })),
      ),
    ).toBe(false);
    expect(chunkFailed.updates.filter((u) => u.kind === 'chunk')).toHaveLength(0);
  });

  it('defaults to reading today + the previous 6 UTC days (7-day window)', async () => {
    expect(FREENET_TIMELINE_DEFAULT_RECENT_DAYS).toBe(7);
    const boards = new Map<string, { chunks: string[] }>();
    const chunks = new Map<string, FreenetTimelineRecord[]>();
    const targetDays = [0, 6, 7];
    targetDays.forEach((offset, index) => {
      const day = utcDayLabel(NOW - offset * 24 * 60 * 60 * 1000);
      const label = `${day} 00:00:00.000`;
      boards.set(day, { chunks: [label] });
      chunks.set(label, [
        record({
          id: ID(String(index + 1)),
          created_at: NOW - offset * 24 * 60 * 60 * 1000,
        }),
      ]);
    });
    const { client } = makeHarness({ now: NOW, boards, chunks });
    await client.connect();
    const state = await client.loadFullState();
    // Today (offset 0) + day-6 are read; day-7 is outside the 7-day window.
    expect(state.records.map((r) => r.id).sort()).toEqual(
      [ID('1'), ID('2')].sort(),
    );
  });

  it('partial success: emits records from ok days when another day is invalid', async () => {
    const today = '2026-12-26';
    const yesterday = '2026-12-25';
    const label = `${today} 00:00:00.000`;
    const boards = new Map([
      [today, { chunks: [label] }],
      [yesterday, { chunks: ['not-a-chunk-label'] }],
    ]);
    const chunks = new Map([
      [label, [record({ id: ID('a'), created_at: NOW - 1_000 })]],
    ]);
    const { client } = makeHarness({ now: NOW, boards, chunks });
    await client.connect();
    const result = await client.loadFullStateDetailed();
    expect(result.kind).toBe('ok');
    expect(result.state.records.map((r) => r.id)).toEqual([ID('a')]);
  });

  it('does not report a failed read with no ok records as empty success', async () => {
    const boards = new Map([
      ['2026-12-26', { chunks: [] }],
      ['2026-12-25', { chunks: ['not-a-chunk-label'] }],
    ]);
    const { client } = makeHarness({ now: NOW, boards });
    await client.connect();
    expect((await client.loadFullStateDetailed()).kind).toBe('invalid');
  });

  it('write path treats an unhosted Board read error as empty and creates the first chunk', async () => {
    const { client, boards, events } = makeHarness({
      now: NOW,
      boardErrorUntilPut: true,
    });
    await client.connect();
    const rec = record({ id: ID('3'), created_at: NOW });
    // Read path still reports the error distinctly.
    expect((await client.loadFullStateDetailed()).kind).toBe('error');
    expect(isPublished(await client.publishRecord(rec))).toBe(true);
    expect(boards.get('2026-12-26')?.chunks).toEqual(['2026-12-26 00:00:00.000']);
    // The read above happened first; inside the write, PUT precedes its GET,
    // and that GET precedes the Board append command.
    const putIdx = events.indexOf('board-put:2026-12-26');
    const appendIdx = events.indexOf('board-append:2026-12-26');
    const getAfterPut = events.findIndex(
      (event, index) => index > putIdx && event.startsWith('board-get:'),
    );
    expect(putIdx).toBeGreaterThan(-1);
    expect(getAfterPut).toBeGreaterThan(putIdx);
    expect(getAfterPut).toBeLessThan(appendIdx);
    expect(boards.get('2026-12-26')?.chunks).toHaveLength(1);
    expect(events).toContain('board-append:2026-12-26');
  });

  it('write path still rejects an invalid Board state (never appends)', async () => {
    const { client, updates } = makeHarness({
      now: NOW,
      boards: new Map([['2026-12-26', { chunks: ['not-a-chunk-label'] }]]),
    });
    await client.connect();
    expect(
      isPublished(
        await client.publishRecord(record({ id: ID('4'), created_at: NOW })),
      ),
    ).toBe(false);
    expect(updates).toHaveLength(0);
    expect((await client.loadFullStateDetailed()).kind).toBe('invalid');
  });

  it('decodes EB1 compressed Board state through the board decoder (separate from chunk)', async () => {
    const day = '2026-12-26';
    const label = `${day} 00:00:00.000`;
    const boardId = fakeInstanceId(`board:${day}`);
    const chunkId = fakeInstanceId(`chunk:${label}`);
    const keyToTarget = new Map<string, string>([
      [hexKey(ContractKey.fromInstanceId(boardId)), 'board'],
      [hexKey(ContractKey.fromInstanceId(chunkId)), 'chunk'],
    ]);
    const eb1Board = Array.from(new TextEncoder().encode('EB1board-garbage')) as number[];
    const connection: FreenetConnection = {
      async get(req: GetRequest) {
        const target = keyToTarget.get(hexKey((req as unknown as { key: ContractKey }).key));
        if (target === 'board') return { state: eb1Board } as never;
        return {
          state: encode({
            schema_version: 1,
            records: [record({ id: ID('b'), created_at: NOW })],
          }),
        } as never;
      },
      async subscribe() { return undefined as never; },
      async update() { return undefined as never; },
      async disconnect() {},
    } as FreenetConnection;
    const resolver: TimelineContractResolver = {
      async boardContractId(d) { return d === day ? boardId : null; },
      async chunkContractId(l) { return l === label ? chunkId : null; },
    };
    const boardDecodeCalls: number[] = [];
    const chunkDecodeCalls: number[] = [];
    const client = new FreenetTimelineClient({
      createConnection: (_u: string, handler: ResponseHandler) => {
        handler.onOpen();
        return connection;
      },
      resolveContracts: resolver,
      now: () => NOW,
      recentDays: 1,
      decodeBoardStateBytes: async (bytes) => {
        boardDecodeCalls.push(bytes.length);
        return JSON.stringify({ chunks: [label] });
      },
      decodeStateBytes: async (bytes) => {
        chunkDecodeCalls.push(bytes.length);
        return null;
      },
    });
    await client.connect();
    const state = await client.loadFullState();
    // Board went through the board decoder; chunk was plain JSON.
    expect(boardDecodeCalls).toEqual([eb1Board.length]);
    expect(chunkDecodeCalls).toEqual([]);
    expect(state.records.map((r) => r.id)).toEqual([ID('b')]);
  });

  it('decodes EB1 compressed chunk state through the injected decoder', async () => {
    const day = '2026-12-26';
    const label = `${day} 00:00:00.000`;
    const boards = new Map([[day, { chunks: [label] }]]);
    const eb1 = Array.from(new TextEncoder().encode('EB1')) as number[];
    const json = JSON.stringify({ schema_version: 1, records: [record({ id: ID('c'), created_at: NOW })] });
    const keyToTarget = new Map<string, string>();
    const register = (id: string) => fakeInstanceId(id);
    const boardId = register(`board:${day}`);
    const chunkId = register(`chunk:${label}`);
    keyToTarget.set(hexKey(ContractKey.fromInstanceId(boardId)), `board:${day}`);
    keyToTarget.set(hexKey(ContractKey.fromInstanceId(chunkId)), `chunk:${label}`);
    const connection: FreenetConnection = {
      async get(req: GetRequest) {
        const target = keyToTarget.get(hexKey((req as unknown as { key: ContractKey }).key));
        if (target === `board:${day}`) {
          return { state: encode(boards.get(day)) } as never;
        }
        return { state: eb1 } as never;
      },
      async subscribe() { return undefined as never; },
      async update() { return undefined as never; },
      async disconnect() {},
    } as FreenetConnection;
    const resolver: TimelineContractResolver = {
      async boardContractId(d) { return d === day ? boardId : null; },
      async chunkContractId(l) { return l === label ? chunkId : null; },
    };
    const decoded: number[] = [];
    const client = new FreenetTimelineClient({
      createConnection: (_u: string, handler: ResponseHandler) => {
        handler.onOpen();
        return connection;
      },
      resolveContracts: resolver,
      now: () => NOW,
      recentDays: 1,
      decodeStateBytes: async (bytes) => {
        decoded.push(bytes.length);
        return json;
      },
    });
    await client.connect();
    const state = await client.loadFullState();
    expect(decoded).toEqual([3]);
    expect(state.records.map((r) => r.id)).toEqual([ID('c')]);
  });

  it('treats undecodable EB1 bytes as invalid (fail-soft, never empty)', async () => {
    const day = '2026-12-26';
    const label = `${day} 00:00:00.000`;
    const boardId = fakeInstanceId(`board:${day}`);
    const chunkId = fakeInstanceId(`chunk:${label}`);
    const keyToTarget = new Map<string, string>([
      [hexKey(ContractKey.fromInstanceId(boardId)), 'board'],
      [hexKey(ContractKey.fromInstanceId(chunkId)), 'chunk'],
    ]);
    const connection: FreenetConnection = {
      async get(req: GetRequest) {
        const target = keyToTarget.get(hexKey((req as unknown as { key: ContractKey }).key));
        if (target === 'board') {
          return { state: encode({ chunks: [label] }) } as never;
        }
        return { state: Array.from(new TextEncoder().encode('EB1garbage')) } as never;
      },
      async subscribe() { return undefined as never; },
      async update() { return undefined as never; },
      async disconnect() {},
    } as FreenetConnection;
    const resolver: TimelineContractResolver = {
      async boardContractId(d) { return d === day ? boardId : null; },
      async chunkContractId(l) { return l === label ? chunkId : null; },
    };
    const client = new FreenetTimelineClient({
      createConnection: (_u: string, handler: ResponseHandler) => {
        handler.onOpen();
        return connection;
      },
      resolveContracts: resolver,
      now: () => NOW,
      recentDays: 1,
      decodeStateBytes: async () => null,
    });
    await client.connect();
    const result = await client.loadFullStateDetailed();
    expect(result.kind).toBe('invalid');
  });
});

describe('transport misc', () => {
  it('reconnect delay grows and respects ceiling/jitter', () => {
    expect(freenetReconnectDelay(0, () => 0)).toBe(1_000);
    expect(freenetReconnectDelay(5, () => 0)).toBe(32_000);
    expect(freenetReconnectDelay(99, () => 1)).toBe(150_000);
  });
  it('describes errors for trace', () => {
    expect(freenetErrorReason(new Error('boom'))).toBe('boom');
    expect(freenetErrorReason('x')).toBe('x');
  });
});

describe('EB2 chunk deltas (plugin-encoded brotli blocks)', () => {
  const NOW = Date.UTC(2026, 11, 26, 12, 0, 0);

  it('publishes the plugin-encoded EB2 block bytes verbatim as the chunk delta', async () => {
    const day = '2026-12-26';
    const label = `${day} 00:00:00.000`;
    const boardId = fakeInstanceId(`board:${day}`);
    const chunkId = fakeInstanceId(`chunk:${label}`);
    const keyToTarget = new Map<string, string>([
      [hexKey(ContractKey.fromInstanceId(boardId)), 'board'],
      [hexKey(ContractKey.fromInstanceId(chunkId)), 'chunk'],
    ]);
    const rec = record({ id: ID('e'), created_at: NOW });
    const published: FreenetTimelineRecord[] = [];
    const rawUpdates: number[][] = [];
    const connection: FreenetConnection = {
      async get(req: GetRequest) {
        const target = keyToTarget.get(
          hexKey((req as unknown as { key: ContractKey }).key),
        );
        if (target === 'board') {
          return { state: encode({ chunks: [label] }) } as never;
        }
        return {
          state: encode({ schema_version: 1, records: published }),
        } as never;
      },
      async subscribe() {
        return undefined as never;
      },
      async update(req: UpdateRequest) {
        const rawReq = req as unknown as {
          key: ContractKey;
          updateData?: UpdateData;
          data?: UpdateData;
        };
        const data = rawReq.updateData ?? rawReq.data;
        const raw = extractUpdateBytes(data!)?.bytes ?? [];
        rawUpdates.push(Array.from(raw));
        const target = keyToTarget.get(hexKey(rawReq.key));
        expect(target).toBe('chunk');
        // The delta is the EB2 blob the encoder produced, sent verbatim.
        expect(Array.from(raw).slice(0, 3)).toEqual([0x45, 0x42, 0x32]);
        published.push(rec);
        return undefined as never;
      },
      async disconnect() {},
    } as FreenetConnection;
    const resolver: TimelineContractResolver = {
      async boardContractId(d) {
        return d === day ? boardId : null;
      },
      async chunkContractId(l) {
        return l === label ? chunkId : null;
      },
    };
    const encodedInputs: number[] = [];
    const eb2 = [0x45, 0x42, 0x32, 0, 0, 0, 1];
    const client = new FreenetTimelineClient({
      createConnection: (_u: string, handler: ResponseHandler) => {
        handler.onOpen();
        return connection;
      },
      resolveContracts: resolver,
      now: () => NOW,
      recentDays: 1,
      encodeDeltaBytes: async (records) => {
        encodedInputs.push(records.length);
        return eb2;
      },
    });
    await client.connect();
    expect(isPublished(await client.publishRecord(rec))).toBe(true);
    expect(encodedInputs).toEqual([1]);
    expect(rawUpdates).toEqual([eb2]);
    expect(published.map((r) => r.id)).toEqual([rec.id]);
  });

  it('reads EB2 compressed chunk state through the injected decoder', async () => {
    const day = '2026-12-26';
    const label = `${day} 00:00:00.000`;
    const boardId = fakeInstanceId(`board:${day}`);
    const chunkId = fakeInstanceId(`chunk:${label}`);
    const keyToTarget = new Map<string, string>([
      [hexKey(ContractKey.fromInstanceId(boardId)), 'board'],
      [hexKey(ContractKey.fromInstanceId(chunkId)), 'chunk'],
    ]);
    const eb2 = [0x45, 0x42, 0x32, 0, 0, 0, 0];
    const json = JSON.stringify({
      schema_version: 1,
      records: [record({ id: ID('f'), created_at: NOW })],
    });
    const connection: FreenetConnection = {
      async get(req: GetRequest) {
        const target = keyToTarget.get(
          hexKey((req as unknown as { key: ContractKey }).key),
        );
        if (target === 'board') {
          return { state: encode({ chunks: [label] }) } as never;
        }
        return { state: eb2 } as never;
      },
      async subscribe() {
        return undefined as never;
      },
      async update() {
        return undefined as never;
      },
      async disconnect() {},
    } as FreenetConnection;
    const resolver: TimelineContractResolver = {
      async boardContractId(d) {
        return d === day ? boardId : null;
      },
      async chunkContractId(l) {
        return l === label ? chunkId : null;
      },
    };
    const decoded: number[] = [];
    const client = new FreenetTimelineClient({
      createConnection: (_u: string, handler: ResponseHandler) => {
        handler.onOpen();
        return connection;
      },
      resolveContracts: resolver,
      now: () => NOW,
      recentDays: 1,
      decodeStateBytes: async (bytes) => {
        decoded.push(bytes.length);
        return json;
      },
    });
    await client.connect();
    const state = await client.loadFullState();
    expect(decoded.length).toBeGreaterThan(0);
    expect(new Set(decoded)).toEqual(new Set([eb2.length]));
    expect(state.records.map((r) => r.id)).toEqual([ID('f')]);
  });
});

describe('delete targets the chunk that holds the target record', () => {
  const NOW = Date.UTC(2026, 11, 26, 12, 0, 0);
  const day = '2026-12-26';
  const first = `${day} 00:00:00.000`;
  const later = `${day} 01:00:00.000`;

  it('publishes the delete into the target record chunk, not the latest chunk', async () => {
    const target = record({ id: ID('a'), created_at: NOW - 60_000, message: 'to delete' });
    const boards = new Map([[day, { chunks: [first, later] }]]);
    const chunks = new Map<string, FreenetTimelineRecord[]>([
      [first, [target]],
      [later, [record({ id: ID('b'), created_at: NOW - 1_000 })]],
    ]);
    const { client, updates } = makeHarness({ now: NOW, boards, chunks });
    await client.connect();
    // Reading the state learns `recordChunk` for every record.
    await client.loadFullState();
    const before = updates.length;
    const del = record({
      id: ID('d'),
      kind: 'delete',
      message: 'delete',
      parent: target.id,
      created_at: NOW,
    });
    expect(isPublished(await client.publishRecord(del))).toBe(true);
    const chunkUpdates = updates.slice(before).filter((u) => u.kind === 'chunk');
    expect(chunkUpdates.map((u) => u.id)).toEqual([first]);
    expect(chunks.get(first)?.some((r) => r.id === del.id)).toBe(true);
    expect(chunks.get(later)?.some((r) => r.id === del.id)).toBe(false);
  });

  it('falls back to the latest chunk when the target chunk is unknown', async () => {
    const boards = new Map([[day, { chunks: [first, later] }]]);
    const chunks = new Map<string, FreenetTimelineRecord[]>([
      [first, []],
      [later, []],
    ]);
    const { client, updates } = makeHarness({ now: NOW, boards, chunks });
    await client.connect();
    const del = record({
      id: ID('e'),
      kind: 'delete',
      message: 'delete',
      parent: ID('a'),
      created_at: NOW,
    });
    expect(isPublished(await client.publishRecord(del))).toBe(true);
    const chunkUpdates = updates.filter((u) => u.kind === 'chunk');
    expect(chunkUpdates.map((u) => u.id)).toEqual([later]);
  });
});

describe('Wave 2B-1 regressions', () => {
  const NOW = Date.UTC(2026, 11, 26, 12, 0, 0);

  it('parses v4 comments_enabled and extra, and projects commentsEnabled correctly', () => {
    const noFlag = parseFreenetTimelineRecord(record());
    expect(noFlag?.comments_enabled).toBeUndefined();
    expect(freenetRecordToTimelinePost(noFlag!).commentsEnabled).toBe(true);

    const explicitFalse = parseFreenetTimelineRecordSafe(record({ comments_enabled: false }));
    expect(explicitFalse?.comments_enabled).toBe(false);
    expect(freenetRecordToTimelinePost(explicitFalse!).commentsEnabled).toBe(false);

    const withExtra = parseFreenetTimelineRecord(
      record({ extra: { source: 'entei', nested: { ok: true } } }),
    );
    expect(withExtra?.extra).toEqual({ source: 'entei', nested: { ok: true } });
    // Non-post records may not carry comments_enabled=true.
    expect(parseFreenetTimelineRecord(likeRecord({ comments_enabled: true }))).toBeNull();
    // Extra keys must be printable non-space ASCII; an empty key is valid like the contract.
    expect(parseFreenetTimelineRecord(record({ extra: { 'bad key': 1 } }))).toBeNull();
    expect(parseFreenetTimelineRecord(record({ extra: { '': 1 } }))).not.toBeNull();
  });

  it('detects only the structured CHUNK_CAPACITY_EXCEEDED code', () => {
    expect(isChunkCapError(new Error('InvalidState: CHUNK_CAPACITY_EXCEEDED: too big'))).toBe(true);
    expect(isChunkCapError(new Error('InvalidState: max_state_bytes exceeded'))).toBe(false);
  });

  it('never classifies EmptyRing / peer-not-joined errors as contract-missing', () => {
    expect(isContractMissingError(new Error('EmptyRing'))).toBe(false);
    expect(isContractMissingError(new Error('PeerNotJoined'))).toBe(false);
    expect(
      isContractMissingError(new Error('peer has not joined the network yet')),
    ).toBe(false);
    expect(
      isContractMissingError(
        new Error('EmptyRing: contract not found (ring not ready)'),
      ),
    ).toBe(false);
    expect(isContractMissingError(new Error('contract not found'))).toBe(true);
    expect(isContractMissingError(new Error('contract is not hosted'))).toBe(true);
  });

  it('sorts Board labels by (time prefix, numeric branch) ascending', () => {
    const parsed = parseFreenetBoardStateDetailed(
      encode({
        chunks: [
          '2026-12-26 01:00:00.000-10',
          '2026-12-26 01:00:00.000-2',
          '2026-12-26 01:00:00.000',
        ],
      }),
      '2026-12-26',
    );
    expect(parsed.kind).toBe('ok');
    expect(parsed.state.chunks).toEqual([
      '2026-12-26 01:00:00.000',
      '2026-12-26 01:00:00.000-2',
      '2026-12-26 01:00:00.000-10',
    ]);
  });

  it('reads tomorrow (+1 day) and loads arbitrary past days on demand (union merge)', async () => {
    const today = '2026-12-26';
    const tomorrow = '2026-12-27';
    const past = '2026-11-01';
    const todayLabel = `${today} 00:00:00.000`;
    const tomorrowLabel = `${tomorrow} 00:00:00.000`;
    const pastLabel = `${past} 00:00:00.000`;
    const boards = new Map([
      [today, { chunks: [todayLabel] }],
      [tomorrow, { chunks: [tomorrowLabel] }],
      [past, { chunks: [pastLabel] }],
    ]);
    const chunks = new Map([
      [todayLabel, [record({ id: ID('1'), created_at: NOW })]],
      [tomorrowLabel, [record({ id: ID('2'), created_at: NOW + 86_400_000 })]],
      [pastLabel, [record({ id: ID('3'), created_at: Date.UTC(2026, 10, 1, 5) })]],
    ]);
    const { client } = makeHarness({ now: NOW, boards, chunks });
    await client.connect();
    const initial = await client.loadFullState();
    expect(initial.records.map((r) => r.id).sort()).toEqual([ID('1'), ID('2')].sort());
    const loaded = await client.loadDay(past);
    expect(loaded.map((r) => r.id)).toEqual([ID('3')]);
    // Union-merged into the client's accumulated state.
    const all = await client.loadFullState();
    expect(all.records.map((r) => r.id).sort()).toEqual([ID('1'), ID('2'), ID('3')].sort());
    expect(await client.loadDay('bad-day')).toEqual([]);
    const loadedAgain = await client.loadDays([past]);
    expect(loadedAgain.map((r) => r.id)).toEqual([ID('3')]);
  });

  it('does not report published/cleared when verifySaved is unknown (GET error)', async () => {
    const day = '2026-12-26';
    const label = `${day} 00:00:00.000`;
    const boardId = fakeInstanceId(`board:${day}`);
    const chunkId = fakeInstanceId(`chunk:${label}`);
    const keyToTarget = new Map<string, string>([
      [hexKey(ContractKey.fromInstanceId(boardId)), 'board'],
      [hexKey(ContractKey.fromInstanceId(chunkId)), 'chunk'],
    ]);
    let updated = false;
    const connection: FreenetConnection = {
      async get(req: GetRequest) {
        const target = keyToTarget.get(hexKey((req as unknown as { key: ContractKey }).key));
        if (target === 'board') {
          return { state: encode({ chunks: [label] }) } as never;
        }
        if (updated) throw new Error('host error: get failed');
        return { state: encode({ schema_version: 1, records: [] }) } as never;
      },
      async subscribe() { return undefined as never; },
      async update() {
        updated = true;
        return undefined as never;
      },
      async disconnect() {},
    } as FreenetConnection;
    const resolver: TimelineContractResolver = {
      async boardContractId(d) { return d === day ? boardId : null; },
      async chunkContractId(l) { return l === label ? chunkId : null; },
    };
    const client = new FreenetTimelineClient({
      createConnection: (_u: string, handler: ResponseHandler) => {
        handler.onOpen();
        return connection;
      },
      resolveContracts: resolver,
      now: () => NOW,
      recentDays: 1,
    });
    await client.connect();
    const outcome = await client.publishRecord(record({ id: ID('8'), created_at: NOW }));
    expect(typeof outcome).toBe('object');
    expect(isPublished(outcome)).toBe(false);
    expect((outcome as { queued?: boolean }).queued).toBe(true);
    expect(client.pendingPublishCount).toBe(1);
  });

  it('retains previous records when a day/chunk read fails later (never empty wipe)', async () => {
    const day = '2026-12-26';
    const label = `${day} 00:00:00.000`;
    const boards = new Map([[day, { chunks: [label] }]]);
    const chunks = new Map([[label, [record({ id: ID('a'), created_at: NOW })]]]);
    const { client } = makeHarness({ now: NOW, boards, chunks });
    await client.connect();
    expect((await client.loadFullStateDetailed()).state.records).toHaveLength(1);
    chunks.delete(label);
    const afterFailure = await client.loadFullStateDetailed();
    expect(afterFailure.kind).toBe('ok');
    expect(afterFailure.state.records.map((r) => r.id)).toEqual([ID('a')]);
  });

  it('transparently propagates queued:true from publishRecord through wrappers', async () => {
    const result = await publishTimelineDelete(
      {
        targetId: ID('a'),
        targetCreatedAt: Date.UTC(2026, 11, 25, 10),
        name: 'Yosia',
        handle: '@yosia',
        createdAt: Date.UTC(2026, 11, 26, 10),
      },
      {
        client: {
          async publishRecord() {
            return { published: false, queued: true, reason: 'offline' };
          },
        } as unknown as Pick<FreenetTimelineClient, 'publishRecord'>,
        fetchStatus: async () => ({ unlocked: true, authorId: AUTHOR }),
        signRecord: async (input) =>
          deleteRecord({
            id: ID('e'),
            created_at: input.created_at,
            parent: input.parent ?? null,
          }),
      },
    );
    expect(result.published).toBe(false);
    expect(result.queued).toBe(true);
    expect(result.reason).toBe('queued');

    const postResult = await publishTimelinePost(
      { message: 'hello', name: 'Yosia', handle: '@yosia', createdAt: NOW },
      {
        client: {
          async publishRecord() {
            return { published: false, queued: true, reason: 'offline' };
          },
        } as unknown as Pick<FreenetTimelineClient, 'publishRecord'>,
        fetchStatus: async () => ({ unlocked: true, authorId: AUTHOR }),
        signRecord: async (input) => record({ id: ID('9'), created_at: input.created_at }),
      },
    );
    expect(postResult.published).toBe(false);
    expect(postResult.queued).toBe(true);
  });

  it('quarantines a broken legacy queue and removes the source key', () => {
    const storage = memoryStorage();
    storage.setItem(FREENET_PENDING_PUBLISHES_KEY, '{broken');
    const store = createLocalStoragePendingStore(storage);
    expect(store?.load()).toEqual([]);
    expect(storage.getItem(FREENET_PENDING_PUBLISHES_KEY)).toBeNull();
    expect(storage.getItem(FREENET_PENDING_PUBLISHES_QUARANTINE_KEY)).toContain('{broken');
  });

  it('uses SQLite outbox, serializes flush, does not head-block, backs off, and cancels', async () => {
    const storage = memoryStorage();
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
    });
    try {
      const failedDay = '2026-12-24';
      const okDay = '2026-12-25';
      const { client, chunks } = makeHarness({
        now: NOW,
        putHook: (kind, id) => !(kind === 'board' && id === failedDay),
      });
      const first = record({ id: ID('1'), created_at: Date.UTC(2026, 11, 24, 12) });
      const second = record({ id: ID('2'), created_at: Date.UTC(2026, 11, 25, 12) });
      // Queue while offline.
      await client.publishRecord(first);
      await client.publishRecord(second);
      expect(client.pendingPublishCount).toBe(2);
      expect(await listTimelineOutbox({ includeFailedPermanent: true })).toHaveLength(2);

      await client.connect();
      // Two concurrent flushes must be serialized (one shared Promise).
      await Promise.all([client.flushPending(), client.flushPending()]);
      const rows = await listTimelineOutbox({ includeFailedPermanent: true });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.recordId).toBe(first.id);
      expect(rows[0]?.state).toBe('pending');
      expect(rows[0]?.attempts).toBe(1);
      expect(rows[0]?.nextRetryAt).toBeGreaterThan(NOW);
      // Second entry was not head-blocked by the first failure.
      expect(chunks.get(`${okDay} 00:00:00.000`)?.map((r) => r.id)).toEqual([second.id]);

      // cancelPendingRecord removes unsent queued rows immediately.
      const canceled = await client.cancelPendingRecord(first.id);
      expect(canceled).toBe(1);
      expect(await listTimelineOutbox({ includeFailedPermanent: true })).toHaveLength(0);
      expect(client.pendingPublishCount).toBe(0);
      client.disconnect();
      expect(TIMELINE_OUTBOX_FALLBACK_KEY.length).toBeGreaterThan(0);
    } finally {
      if (previous === undefined) {
        delete (globalThis as Record<string, unknown>).localStorage;
      } else {
        Object.defineProperty(globalThis, 'localStorage', previous);
      }
    }
  });

  it('decodes chunk notifications through the decoder and follows new chunks', async () => {
    const day = '2026-12-26';
    const first = `${day} 00:00:00.000`;
    const next = `${day} 01:00:00.000`;
    const boardId = fakeInstanceId(`board:${day}`);
    const chunkId = fakeInstanceId(`chunk:${first}`);
    const keyToTarget = new Map<string, string>([
      [hexKey(ContractKey.fromInstanceId(boardId)), 'board'],
      [hexKey(ContractKey.fromInstanceId(chunkId)), 'chunk'],
    ]);
    let capturedHandler: ResponseHandler | null = null;
    const subscribeKeys: string[] = [];
    const boards = new Map([[day, { chunks: [first] }]]);
    const chunks = new Map([[first, [] as FreenetTimelineRecord[]]]);
    const connection: FreenetConnection = {
      async get(req: GetRequest) {
        const target = keyToTarget.get(hexKey((req as unknown as { key: ContractKey }).key));
        if (target === 'board') return { state: encode(boards.get(day)) } as never;
        const records = chunks.get(first) ?? [];
        return { state: encode({ schema_version: 1, records }) } as never;
      },
      async subscribe(req: SubscribeRequest) {
        const key = (req as unknown as { key: ContractKey }).key;
        subscribeKeys.push(hexKey(key));
        return undefined as never;
      },
      async update() { return undefined as never; },
      async disconnect() {},
    } as FreenetConnection;
    const resolver: TimelineContractResolver = {
      async boardContractId(d) { return d === day ? boardId : null; },
      async chunkContractId(l) {
        return l === first ? chunkId : fakeInstanceId(`chunk:${l}`);
      },
    };
    const eb2 = [0x45, 0x42, 0x32, 0, 0, 0, 1];
    const decoded: number[] = [];
    const client = new FreenetTimelineClient({
      createConnection: (_u: string, handler: ResponseHandler) => {
        capturedHandler = handler;
        handler.onOpen();
        return connection;
      },
      resolveContracts: resolver,
      now: () => NOW,
      recentDays: 1,
      decodeStateBytes: async (bytes) => {
        decoded.push(bytes.length);
        return JSON.stringify({
          schema_version: 1,
          records: [record({ id: ID('7'), created_at: NOW })],
        });
      },
    });
    const emitted: FreenetTimelineRecord[][] = [];
    await client.subscribe((records) => emitted.push([...records]));
    expect(subscribeKeys).toContain(hexKey(ContractKey.fromInstanceId(chunkId)));
    const notification = {
      key: ContractKey.fromInstanceId(chunkId),
      update: new UpdateData(
        UpdateDataType.DeltaUpdate,
        new DeltaUpdate(Array.from(eb2)),
      ),
    };
    capturedHandler!.onContractUpdateNotification(notification as never);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(decoded.length).toBeGreaterThan(0);
    expect(emitted.at(-1)?.map((r) => r.id)).toContain(ID('7'));
    // Board notification with a new chunk label subscribes to that new chunk.
    boards.set(day, { chunks: [first, next] });
    capturedHandler!.onContractUpdateNotification({
      key: ContractKey.fromInstanceId(boardId),
      update: new UpdateData(
        UpdateDataType.DeltaUpdate,
        new DeltaUpdate(encode({ chunks: [first, next] })),
      ),
    } as never);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(subscribeKeys).toContain(hexKey(ContractKey.fromInstanceId(fakeInstanceId(`chunk:${next}`))));
  });

  it('converges same-id mutable metadata by contract record_order_key (order independent)', async () => {
    const base = record({ id: ID('a'), name: 'Aosia' });
    const renamed = record({ id: ID('a'), name: 'Zosia' });
    const aThenB = mergeTimelineRecords([base], [renamed]);
    const bThenA = mergeTimelineRecords([renamed], [base]);
    expect(aThenB.map((r) => r.name)).toEqual(['Zosia']);
    expect(bThenA.map((r) => r.name)).toEqual(['Zosia']);
    // mergeKnownDay (client day merge) uses the same deterministic rule.
    const day = '2026-12-26';
    const first = `${day} 00:00:00.000`;
    const later = `${day} 01:00:00.000`;
    const boards = new Map([[day, { chunks: [first, later] }]]);
    const chunks = new Map([
      [first, [base]],
      [later, [renamed]],
    ]);
    const { client } = makeHarness({ now: NOW, boards, chunks });
    await client.connect();
    const state = await client.loadFullState();
    expect(state.records.map((r) => r.name)).toEqual(['Zosia']);
  });

  it('stores wireId in outbox rows and cancels by localId or wireId', async () => {
    const storage = memoryStorage();
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
    });
    try {
      const { client } = makeHarness({ now: NOW });
      const rec = record({ id: ID('b'), created_at: NOW });
      const localId = 'local-post-b';
      await client.publishRecord(rec, undefined, localId);
      const rows = await listTimelineOutbox({ includeFailedPermanent: true });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.recordId).toBe(localId);
      expect(rows[0]?.wireId).toBe(rec.id);
      expect(await client.cancelPendingRecord(localId)).toBe(1);
      expect(await listTimelineOutbox({ includeFailedPermanent: true })).toEqual([]);

      // Also cancel by canonical wireId.
      await client.publishRecord(rec, undefined, localId);
      expect(await client.cancelPendingRecord(rec.id)).toBe(1);
      expect(await listTimelineOutbox({ includeFailedPermanent: true })).toEqual([]);
      expect(client.pendingPublishCount).toBe(0);
      client.disconnect();
    } finally {
      if (previous === undefined) {
        delete (globalThis as Record<string, unknown>).localStorage;
      } else {
        Object.defineProperty(globalThis, 'localStorage', previous);
      }
    }
  });

  it('resets a failed_permanent outbox row to pending on re-enqueue', async () => {
    const storage = memoryStorage();
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
    });
    try {
      const { client } = makeHarness({ now: NOW });
      const rec = record({ id: ID('c'), created_at: NOW });
      const localId = 'local-post-c';
      await enqueueTimelineOutbox({
        recordId: localId,
        wireId: rec.id,
        kind: rec.kind,
        authorId: rec.author,
        targetDay: '2026-12-26',
        payloadJson: JSON.stringify(rec),
        createdAt: NOW,
      });
      await updateTimelineOutboxState({
        recordId: localId,
        state: 'failed_permanent',
        attempts: 3,
        lastError: 'invalid',
        nextRetryAt: 999,
      });
      await client.publishRecord(rec, undefined, localId);
      const rows = await listTimelineOutbox({ includeFailedPermanent: true });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.state).toBe('pending');
      expect(rows[0]?.attempts).toBe(0);
      expect(rows[0]?.nextRetryAt).toBe(0);
      expect(rows[0]?.wireId).toBe(rec.id);
      client.disconnect();
    } finally {
      if (previous === undefined) {
        delete (globalThis as Record<string, unknown>).localStorage;
      } else {
        Object.defineProperty(globalThis, 'localStorage', previous);
      }
    }
  });

  it('passes dueBefore to outbox list and does not retry a backed-off row early', async () => {
    const storage = memoryStorage();
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
    });
    try {
      const failedDay = '2026-12-24';
      const { client } = makeHarness({
        now: NOW,
        putHook: (kind, id) => !(kind === 'board' && id === failedDay),
      });
      const rec = record({ id: ID('d'), created_at: Date.UTC(2026, 11, 24, 12) });
      await client.publishRecord(rec);
      await client.connect();
      await client.flushPending();
      let rows = await listTimelineOutbox({ includeFailedPermanent: true });
      expect(rows[0]?.attempts).toBe(1);
      // Immediate second flush must skip the backed-off row (dueBefore=now).
      await client.flushPending();
      rows = await listTimelineOutbox({ includeFailedPermanent: true });
      expect(rows[0]?.attempts).toBe(1);
      client.disconnect();
    } finally {
      if (previous === undefined) {
        delete (globalThis as Record<string, unknown>).localStorage;
      } else {
        Object.defineProperty(globalThis, 'localStorage', previous);
      }
    }
  });

  it('forgetPending removes both wireId and localId outbox rows after online direct publish', async () => {
    const storage = memoryStorage();
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
    });
    try {
      const { client } = makeHarness({ now: NOW });
      const rec = record({ id: ID('e'), created_at: NOW });
      const day = '2026-12-26';
      // Queue offline under a local row id.
      await client.publishRecord(rec, day, 'local-1');
      let rows = await listTimelineOutbox({ includeFailedPermanent: true });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.recordId).toBe('local-1');
      expect(rows[0]?.wireId).toBe(rec.id);

      // Online recovery publishes the same record directly (no localId).
      await client.connect();
      const outcome = await client.publishRecord(rec, day);
      expect(isPublished(outcome)).toBe(true);
      rows = await listTimelineOutbox({ includeFailedPermanent: true });
      expect(rows).toEqual([]);
      expect(client.pendingPublishCount).toBe(0);
      client.disconnect();
    } finally {
      if (previous === undefined) {
        delete (globalThis as Record<string, unknown>).localStorage;
      } else {
        Object.defineProperty(globalThis, 'localStorage', previous);
      }
    }
  });

  it('cleans up the old wireId-keyed outbox row when re-enqueued under a localId', async () => {
    const storage = memoryStorage();
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
    });
    try {
      const { client } = makeHarness({ now: NOW });
      const rec = record({ id: ID('f'), created_at: NOW });
      await client.publishRecord(rec);
      let rows = await listTimelineOutbox({ includeFailedPermanent: true });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.recordId).toBe(rec.id);

      await client.publishRecord(rec, undefined, 'local-2');
      rows = await listTimelineOutbox({ includeFailedPermanent: true });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.recordId).toBe('local-2');
      expect(rows[0]?.wireId).toBe(rec.id);
      client.disconnect();
    } finally {
      if (previous === undefined) {
        delete (globalThis as Record<string, unknown>).localStorage;
      } else {
        Object.defineProperty(globalThis, 'localStorage', previous);
      }
    }
  });

  it('forwards optional localId through publish wrappers to client.publishRecord', async () => {
    const calls: Array<{ day?: string; localId?: string }> = [];
    const client = {
      async publishRecord(
        _record: FreenetTimelineRecord,
        day?: string,
        localId?: string,
      ) {
        calls.push({ day, localId });
        return true;
      },
    } as unknown as Pick<FreenetTimelineClient, 'publishRecord'>;
    const status = async () => ({ unlocked: true, authorId: AUTHOR });

    await publishTimelinePost(
      {
        message: 'hello',
        name: 'Yosia',
        handle: '@yosia',
        createdAt: NOW,
        localId: 'local-post',
      },
      {
        client,
        fetchStatus: status,
        signRecord: async (input) => record({ id: ID('1'), created_at: input.created_at }),
      },
    );
    await publishTimelineReply(
      {
        parentCanonicalId: ID('a'),
        replyToCopy: {
          id: ID('a'),
          author: AUTHOR,
          name: 'Yosia',
          handle: '@yosia',
          message: 'hello',
          created_at: NOW,
        },
        message: 'nice',
        name: 'Yosia',
        handle: '@yosia',
        createdAt: NOW,
        localId: 'local-reply',
      },
      {
        client,
        fetchStatus: status,
        signRecord: async (input) =>
          replyRecord({
            id: ID('2'),
            parent: input.parent ?? ID('a'),
            reply_to_copy: input.reply_to_copy ?? null,
            created_at: input.created_at,
          }),
      },
    );
    await publishTimelineDelete(
      {
        targetId: ID('a'),
        targetCreatedAt: NOW,
        name: 'Yosia',
        handle: '@yosia',
        createdAt: NOW,
        localId: 'local-delete',
      },
      {
        client,
        fetchStatus: status,
        signRecord: async (input) =>
          deleteRecord({
            id: ID('3'),
            parent: input.parent ?? ID('a'),
            created_at: input.created_at,
          }),
      },
    );
    expect(calls.map((call) => call.localId)).toEqual([
      'local-post',
      'local-reply',
      'local-delete',
    ]);
  });

  it('pins the current v4 chunk/board code hashes', () => {
    expect(FREENET_TIMELINE_CURRENT_CHUNK_CODE_HASH).toBe(
      '1bf56d444b3d6c2fa393ecdd939bd8e70c50efc8b21eba837ecae5642a2aaaa4',
    );
    expect(FREENET_TIMELINE_CURRENT_BOARD_CODE_HASH).toBe(
      '8a4e0e29bad16592888b9312c12d80ba55609f1f61e75d667e369cd8b5a1648f',
    );
  });
});

describe('FreenetTimelineClient — progressive read + startup speed', () => {
  const NOW = Date.UTC(2026, 11, 26, 12, 0, 0);
  const TODAY = '2026-12-26';

  type GetGate = { release: () => void; promise: Promise<void> };
  function makeGatedClient(options: {
    todayRecords: FreenetTimelineRecord[];
    invalidDay?: string;
    gateNonToday: boolean;
  }) {
    const resolver: TimelineContractResolver = {
      async boardContractId(day) {
        return fakeInstanceId(`board:${day}`);
      },
      async chunkContractId(label) {
        return fakeInstanceId(`chunk:${label}`);
      },
    };
    const todayLabel = `${TODAY} 00:00:00.000`;
    const getsByTarget = new Map<string, number>();
    let gate: GetGate | null = null;
    if (options.gateNonToday) {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      gate = { release, promise };
    }
    const keyKind = new Map<string, { kind: 'board' | 'chunk'; id: string }>();
    const register = (kind: 'board' | 'chunk', id: string) => {
      keyKind.set(hexKey(ContractKey.fromInstanceId(fakeInstanceId(`${kind}:${id}`))), {
        kind,
        id,
      });
    };
    register('board', TODAY);
    register('chunk', todayLabel);
    for (const day of recentUtcDays(NOW, FREENET_TIMELINE_DEFAULT_RECENT_DAYS)) {
      register('board', day);
    }
    if (options.invalidDay !== undefined) register('board', options.invalidDay);
    const connection: FreenetConnection = {
      async get(req: GetRequest) {
        const target = keyKind.get(
          hexKey((req as unknown as { key: ContractKey }).key),
        );
        if (!target) throw new Error('not found');
        const targetKey = `${target.kind}:${target.id}`;
        getsByTarget.set(targetKey, (getsByTarget.get(targetKey) ?? 0) + 1);
        if (target.kind === 'board') {
          if (target.id === TODAY) {
            return { state: encode({ chunks: [todayLabel] }) } as never;
          }
          if (target.id === options.invalidDay) {
            return { state: encode({ chunks: ['not-a-chunk-label'] }) } as never;
          }
          if (gate !== null) await gate.promise;
          throw new Error('Contract not found');
        }
        if (target.id === todayLabel) {
          return {
            state: encode({ schema_version: 1, records: options.todayRecords }),
          } as never;
        }
        throw new Error('Contract not found');
      },
      async subscribe() {
        return undefined as never;
      },
      async update() {
        return undefined as never;
      },
      async disconnect() {},
    } as FreenetConnection;
    const client = new FreenetTimelineClient({
      createConnection: (_url, handler) => {
        handler.onOpen();
        return connection;
      },
      resolveContracts: resolver,
      now: () => NOW,
    });
    return {
      client,
      getsByTarget,
      releaseGate: () => gate?.release(),
    };
  }

  it('emits the first valid day before the remaining 7 days finish (progressive)', async () => {
    const { client, releaseGate } = makeGatedClient({
      todayRecords: [record({ id: ID('a'), created_at: NOW - 1_000 })],
      invalidDay: '2026-12-25',
      gateNonToday: true,
    });
    await client.connect();
    const emitted: Array<readonly FreenetTimelineRecord[]> = [];
    // Attach the live listener the same way subscribe does internally.
    (client as unknown as {
      listener: (records: readonly FreenetTimelineRecord[]) => void;
    }).listener = (records) => emitted.push(records);
    const pending = client.loadFullStateDetailed();
    // Wait for the first progressive emission while other days are still gated.
    for (let i = 0; i < 100 && emitted.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(emitted.length).toBeGreaterThan(0);
    expect(emitted[0]?.map((r) => r.id)).toEqual([ID('a')]);
    // Every progressive emission is non-empty (a failed read never wipes).
    for (const snapshot of emitted) expect(snapshot.length).toBeGreaterThan(0);
    releaseGate();
    const result = await pending;
    expect(result.kind).toBe('ok');
    expect(result.state.records.map((r) => r.id)).toEqual([ID('a')]);
  });

  it('fails closed on a per-GET timeout (error, never empty) and dedupes same-key in-flight GETs', async () => {
    const resolver: TimelineContractResolver = {
      async boardContractId(day) {
        return fakeInstanceId(`board:${day}`);
      },
      async chunkContractId(label) {
        return fakeInstanceId(`chunk:${label}`);
      },
    };
    let getCalls = 0;
    const connection: FreenetConnection = {
      async get() {
        getCalls += 1;
        // Never resolves: only the per-GET timeout can finish the read.
        return await new Promise<never>(() => undefined);
      },
      async subscribe() {
        return undefined as never;
      },
      async update() {
        return undefined as never;
      },
      async disconnect() {},
    } as FreenetConnection;
    const client = new FreenetTimelineClient({
      createConnection: (_url, handler) => {
        handler.onOpen();
        return connection;
      },
      resolveContracts: resolver,
      now: () => NOW,
      recentDays: 1,
      getTimeoutMs: 15,
    });
    await client.connect();
    const startedAt = Date.now();
    const result = await client.loadFullStateDetailed();
    // A timeout is an error, never a fake "empty" result.
    expect(result.kind).toBe('error');
    expect(Date.now() - startedAt).toBeLessThan(1_000);

    // Same contract key shares ONE in-flight GET (no retry race after timeout).
    getCalls = 0;
    const [a, b] = await Promise.all([
      client.getContractRawState(fakeInstanceId('raw-timeout-key')),
      client.getContractRawState(fakeInstanceId('raw-timeout-key')),
    ]);
    expect(a.kind).toBe('error');
    expect(b.kind).toBe('error');
    expect(getCalls).toBe(1);
  });

  it('emits published records immediately without a full-window re-read', async () => {
    const day = '2026-12-26';
    const label = `${day} 00:00:00.000`;
    const { client, events } = makeHarness({
      now: NOW,
      boards: new Map([[day, { chunks: [label] }]]),
      chunks: new Map([[label, []]]),
    });
    await client.connect();
    const emitted: Array<readonly FreenetTimelineRecord[]> = [];
    (client as unknown as {
      listener: (records: readonly FreenetTimelineRecord[]) => void;
    }).listener = (records) => emitted.push(records);
    events.length = 0;
    const published = await client.publishRecord(
      record({ id: ID('e'), created_at: NOW }),
    );
    expect(isPublished(published)).toBe(true);
    expect(emitted.at(-1)?.map((r) => r.id)).toEqual([ID('e')]);
    expect(client.getKnownRecords().map((r) => r.id)).toEqual([ID('e')]);
    // No full-window board re-read was issued by publishing.
    expect(
      events.filter((event) => event.startsWith('board-get:')),
    ).toHaveLength(1);
  });
});

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

function parseFreenetTimelineRecordSafe(value: unknown): FreenetTimelineRecord | null {
  return parseFreenetTimelineRecord(value);
}
