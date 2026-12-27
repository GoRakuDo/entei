/**
 * Tests for the daily Board + chunk timeline transport and pure helpers.
 * No real socket/node is started: the WS client runs against a scripted
 * in-memory connection and a fake contract-id resolver.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  ContractKey,
  type ResponseHandler,
  type GetRequest,
  type SubscribeRequest,
  type UpdateRequest,
  type DisconnectRequest,
  type UpdateData,
} from '@freenetorg/freenet-stdlib';
import {
  FREENET_PENDING_PUBLISHES_KEY,
  FREENET_PENDING_PUBLISHES_QUARANTINE_KEY,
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
    const next = nextChunkLabel('2026-12-26', '2026-12-26 13:45:01.123', now);
    expect(next).toBe('2026-12-26 13:45:01.124');
    // Past-day overflow uses that day's date with current time-of-day.
    const past = nextChunkLabel('2026-12-25', '2026-12-25 23:59:59.999', now);
    expect(past.startsWith('2026-12-25 ')).toBe(true);
  });

  it('lists today and previous UTC days newest first', () => {
    const now = Date.UTC(2026, 0, 1, 0, 30, 0);
    expect(recentUtcDays(now, 3)).toEqual(['2026-01-01', '2025-12-31', '2025-12-30']);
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
    expect(
      parseFreenetTimelineStateDetailed(encode({ schema_version: 2, records: [] })).kind,
    ).toBe('invalid');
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
        throw new Error('InvalidState: max_state_bytes exceeded');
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
    expect(await client.publishRecord(rec)).toBe(true);
    expect(boards.get('2026-12-26')?.chunks).toEqual(['2026-12-26 00:00:00.000']);
    expect(chunks.get('2026-12-26 00:00:00.000')?.map((r) => r.id)).toEqual([ID('f')]);
  });

  it('refuses a top-level post for a past UTC day (not queued)', async () => {
    const { client, boards } = makeHarness({ now: NOW });
    await client.connect();
    const rec = record({ id: ID('e'), created_at: Date.UTC(2026, 11, 25, 12, 0, 0) });
    expect(await client.publishRecord(rec)).toBe(false);
    expect(boards.size).toBe(0);
    expect(client.pendingPublishCount).toBe(0);
  });

  it('writes replies/likes to the parent day Board override', async () => {
    const day = '2026-12-25';
    const boards = new Map([[day, { chunks: [`${day} 00:00:00.000`] }]]);
    const { client, chunks } = makeHarness({ now: NOW, boards });
    await client.connect();
    const like = likeRecord({ id: ID('9'), created_at: NOW });
    expect(await client.publishRecord(like, day)).toBe(true);
    expect(chunks.get(`${day} 00:00:00.000`)?.map((r) => r.id)).toEqual([ID('9')]);
  });

  it('10 MiB overflow rejection appends a new chunk label (now UTC) to Board and retries', async () => {
    const day = '2026-12-26';
    const first = `${day} 00:00:00.000`;
    const boards = new Map([[day, { chunks: [first] }]]);
    const { client, chunks, updates } = makeHarness({
      now: NOW,
      boards,
      chunks: new Map([[first, []]]),
      failCapLabels: new Set([first]),
    });
    await client.connect();
    const rec = record({ id: ID('7'), created_at: NOW });
    expect(await client.publishRecord(rec)).toBe(true);
    const expectedNew = chunkLabelForMs(NOW);
    expect(boards.get(day)?.chunks).toEqual([first, expectedNew]);
    expect(chunks.get(expectedNew)?.map((r) => r.id)).toEqual([ID('7')]);
    expect(updates.some((u) => u.kind === 'board')).toBe(true);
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
    expect(await publishing).toBe(true);
    expect(updates.some((u) => u.kind === 'board')).toBe(true);
    expect(events.indexOf('board-put:2026-12-26')).toBeLessThan(
      events.indexOf('board-get:2026-12-26'),
    );
    expect(events.indexOf('board-get:2026-12-26')).toBeLessThan(
      events.indexOf('board-update:2026-12-26'),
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
    expect(await client.publishRecord(rec)).toBe(true);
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
      await boardFailed.client.publishRecord(record({ id: ID('6'), created_at: NOW })),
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
      await chunkFailed.client.publishRecord(record({ id: ID('5'), created_at: NOW })),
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
    const { client, boards, updates, events } = makeHarness({
      now: NOW,
      boardErrorUntilPut: true,
    });
    await client.connect();
    const rec = record({ id: ID('3'), created_at: NOW });
    // Read path still reports the error distinctly.
    expect((await client.loadFullStateDetailed()).kind).toBe('error');
    expect(await client.publishRecord(rec)).toBe(true);
    expect(boards.get('2026-12-26')?.chunks).toEqual(['2026-12-26 00:00:00.000']);
    // The read above happened first; inside the write, PUT precedes its GET,
    // and that GET precedes the Board update (the later GET is post-update
    // verification).
    const putIdx = events.indexOf('board-put:2026-12-26');
    const updateIdx = events.indexOf('board-update:2026-12-26');
    const getAfterPut = events.findIndex(
      (event, index) => index > putIdx && event.startsWith('board-get:'),
    );
    expect(putIdx).toBeGreaterThan(-1);
    expect(getAfterPut).toBeGreaterThan(putIdx);
    expect(getAfterPut).toBeLessThan(updateIdx);
    expect(boards.get('2026-12-26')?.chunks).toHaveLength(1);
    expect(updates.some((u) => u.kind === 'board')).toBe(true);
  });

  it('write path still rejects an invalid Board state (never appends)', async () => {
    const { client, updates } = makeHarness({
      now: NOW,
      boards: new Map([['2026-12-26', { chunks: ['not-a-chunk-label'] }]]),
    });
    await client.connect();
    expect(
      await client.publishRecord(record({ id: ID('4'), created_at: NOW })),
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
    expect(await client.publishRecord(rec)).toBe(true);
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
    expect(await client.publishRecord(del)).toBe(true);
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
    expect(await client.publishRecord(del)).toBe(true);
    const chunkUpdates = updates.filter((u) => u.kind === 'chunk');
    expect(chunkUpdates.map((u) => u.id)).toEqual([later]);
  });
});
