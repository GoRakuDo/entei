/**
 * Tests for local / retired timeline migration to the daily Board+chunk
 * contracts: posts are routed to the UTC day of their created_at, only this
 * identity's posts can be re-signed, others are counted/traced.
 */
import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import {
  FREENET_DAILY_MIGRATION_BUCKET,
  FREENET_MIGRATION_KEY,
  createLocalStorageMigrationStore,
  migrateLocalPostsToContract,
  migrateRetiredContractsToCurrent,
  parseLegacyContractState,
  parseRetiredChunkState,
  retiredChunkLabelCandidates,
  retiredMigrationKey,
  type FreenetMigrationMarker,
  type FreenetMigrationStore,
} from '@/features/timeline/freenet-migration';
import {
  FREENET_TIMELINE_CURRENT_CHUNK_CODE_HASH,
  type FreenetPost,
  type FreenetTimelineRecord,
  type SignTimelineRecordInput,
} from '@/features/timeline/freenet-timeline';
import type { TimelinePost } from '@/features/timeline/timeline-store';

const AUTHOR = '63iTh6HKfjp9i2XFbmKauPLzU2wyFEQuEGYb4EDvygyr';
const ID = (c: string) => c.repeat(64);

/**
 * Deterministic v4 logical id mirroring the Rust `canonical_record_id`
 * contract: the id is derived ONLY from immutable fields (kind, author,
 * parent, created_at, message) and never from display fields (name/handle).
 */
function canonicalIdForTest(input: SignTimelineRecordInput): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.kind,
        input.expectedAuthorId ?? AUTHOR,
        input.parent ?? '',
        input.created_at,
        input.message,
      ]),
    )
    .digest('hex');
}

function localPost(over: Partial<TimelinePost> = {}): TimelinePost {
  return {
    id: 'post_1',
    authorName: 'Yosia',
    authorHandle: '@yosia',
    avatar: '/avatars/1.webp',
    message: 'Test post pertama',
    createdAt: Date.UTC(2026, 11, 25, 10, 0, 0),
    ...over,
  };
}

function record(id: string, over: Partial<FreenetTimelineRecord> = {}): FreenetTimelineRecord {
  return {
    id,
    kind: 'post',
    author: AUTHOR,
    name: 'Yosia',
    handle: '@yosia',
    message: 'Test post pertama',
    created_at: Date.UTC(2026, 11, 25, 10, 0, 0),
    parent: null,
    reply_to_copy: null,
    pubkey: 'aa'.repeat(38),
    sig: 'bb'.repeat(70),
    ...over,
  };
}

function wirePost(id: string, over: Partial<FreenetPost> = {}): FreenetPost {
  return {
    id,
    author: AUTHOR,
    handle: '@yosia',
    message: 'Test post pertama',
    created_at: Date.UTC(2026, 11, 25, 10, 0, 0),
    parent: null,
    pubkey: 'aa'.repeat(38),
    sig: 'bb'.repeat(70),
    ...over,
  };
}

function memoryStore(): FreenetMigrationStore & { saved: FreenetMigrationMarker[] } {
  const saved: FreenetMigrationMarker[] = [];
  return {
    saved,
    read: () => (saved.length === 0 ? null : (saved.at(-1) ?? null)),
    write: (marker) => {
      saved.push(marker);
    },
  };
}

function encodeJson(value: unknown): number[] {
  return Array.from(new TextEncoder().encode(JSON.stringify(value)));
}

describe('migrateLocalPostsToContract', () => {
  it('re-signs a local post and publishes it to the UTC day of created_at', async () => {
    const store = memoryStore();
    const published: Array<{ record: FreenetTimelineRecord; day: string }> = [];
    const result = await migrateLocalPostsToContract({
      readLocalPosts: async () => [localPost()],
      fetchStatus: async () => ({ unlocked: true, authorId: AUTHOR }),
      signRecord: async (input) => {
        expect(input.kind).toBe('post');
        expect(input.message).toBe('Test post pertama');
        expect(input.name).toBe('Yosia');
        return record(ID('a'), { created_at: input.created_at });
      },
      publishRecord: async (rec, day) => {
        published.push({ record: rec, day });
        return true;
      },
      markerStore: store,
    });
    expect(result).toEqual({ migrated: 1, failed: 0, skipped: 0 });
    expect(published).toHaveLength(1);
    expect(published[0]?.day).toBe('2026-12-25');
    expect(store.saved.at(-1)).toEqual({
      contractId: FREENET_DAILY_MIGRATION_BUCKET,
      postIds: [
        `${AUTHOR}:${FREENET_TIMELINE_CURRENT_CHUNK_CODE_HASH}:local-post:2026-12-25:post_1`,
      ],
    });

    // Second run: marker skips (no re-sign/re-publish).
    const again = await migrateLocalPostsToContract({
      readLocalPosts: async () => [localPost()],
      fetchStatus: async () => ({ unlocked: true, authorId: AUTHOR }),
      signRecord: async () => {
        throw new Error('must not sign again');
      },
      publishRecord: async () => {
        throw new Error('must not publish again');
      },
      markerStore: store,
    });
    expect(again).toEqual({ migrated: 0, failed: 0, skipped: 1 });
  });

  it('does not sign or mark when the identity is locked', async () => {
    const store = memoryStore();
    const result = await migrateLocalPostsToContract({
      readLocalPosts: async () => [localPost()],
      fetchStatus: async () => ({ unlocked: false, authorId: AUTHOR }),
      signRecord: async () => {
        throw new Error('must not sign');
      },
      publishRecord: async () => {
        throw new Error('must not publish');
      },
      markerStore: store,
    });
    expect(result).toEqual({ migrated: 0, failed: 0, skipped: 1 });
    expect(store.saved).toEqual([]);
  });

  it('leaves a failed publish unmarked so a later launch retries', async () => {
    const store = memoryStore();
    const first = await migrateLocalPostsToContract({
      readLocalPosts: async () => [localPost()],
      fetchStatus: async () => ({ unlocked: true, authorId: AUTHOR }),
      signRecord: async () => record(ID('a')),
      publishRecord: async () => false,
      markerStore: store,
    });
    expect(first).toEqual({ migrated: 0, failed: 1, skipped: 0 });
    expect(store.saved).toEqual([]);
    const second = await migrateLocalPostsToContract({
      readLocalPosts: async () => [localPost()],
      fetchStatus: async () => ({ unlocked: true, authorId: AUTHOR }),
      signRecord: async () => record(ID('a')),
      publishRecord: async () => true,
      markerStore: store,
    });
    expect(second).toEqual({ migrated: 1, failed: 0, skipped: 0 });
  });

  it('migrates a local reply with reply_to_copy built from the parent post', async () => {
    const store = memoryStore();
    const days: string[] = [];
    const result = await migrateLocalPostsToContract({
      readLocalPosts: async () => [localPost({ id: ID('a') })],
      readLocalReplies: async () => [
        {
          id: 'reply_1',
          postId: ID('a'),
          author: { name: 'Yosia', handle: '@yosia', avatar: '/avatars/1.webp' },
          text: 'nice',
          createdAt: Date.UTC(2026, 11, 25, 11, 0, 0),
        },
      ],
      fetchStatus: async () => ({ unlocked: true, authorId: AUTHOR }),
      signRecord: async (input) => {
        if (input.kind === 'post') return record(ID('a'));
        expect(input.kind).toBe('reply');
        expect(input.reply_to_copy?.message).toBe('Test post pertama');
        return record(ID('b'), {
          kind: 'reply',
          parent: ID('a'),
          reply_to_copy: input.reply_to_copy ?? null,
          created_at: input.created_at,
        });
      },
      publishRecord: async (_rec, day) => {
        days.push(day);
        return true;
      },
      markerStore: store,
    });
    expect(result.migrated).toBe(2);
    expect(days).toEqual(['2026-12-25', '2026-12-25']);
  });
});

describe('createLocalStorageMigrationStore', () => {
  it('round-trips the marker and rejects corrupt payloads', () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => void map.set(key, value),
    };
    const store = createLocalStorageMigrationStore(storage);
    expect(store?.read()).toBeNull();
    store?.write({ contractId: 'bucket', postIds: ['a'] });
    expect(store?.read()).toEqual({ contractId: 'bucket', postIds: ['a'] });
    storage.setItem(FREENET_MIGRATION_KEY, '{bad');
    expect(store?.read()).toBeNull();
  });
});

function newId(n: number): string {
  return n.toString(16).padStart(64, '0');
}

const T = Date.UTC(2026, 11, 25, 10, 0, 0);

/** Mock of the Rust lenient retired-state decoder: plain JSON in this test. */
async function decodePlain(bytes: readonly number[]): Promise<string | null> {
  return new TextDecoder().decode(Uint8Array.from(bytes));
}

interface RetiredHarnessOptions {
  retiredContractIds?: readonly string[];
  states: Record<string, number[] | null>;
  existing?: readonly FreenetTimelineRecord[];
  validIds?: ReadonlySet<string>;
  publish?: (record: FreenetTimelineRecord, day: string) => Promise<boolean>;
  markerStore?: FreenetMigrationStore;
}

function retiredHarness(options: RetiredHarnessOptions) {
  const published: Array<{ record: FreenetTimelineRecord; day: string }> = [];
  const signedInputs: SignTimelineRecordInput[] = [];
  const readIds: string[] = [];
  let counter = 100;
  const validIds = options.validIds ?? new Set<string>();
  const store = (options.markerStore ?? memoryStore()) as ReturnType<typeof memoryStore>;
  const deps = {
    retiredContractIds: options.retiredContractIds ?? ['RETIRED_A'],
    readOwnDisplay: async () => ({ name: 'Yoshia Kefasu', handle: '@yosiakefas' }),
    readContractState: async (id: string) => {
      readIds.push(id);
      const state = options.states[id];
      if (state === undefined || state === null) return { kind: 'empty' as const };
      return { kind: 'ok' as const, bytes: state };
    },
    decodeRetiredStateBytes: decodePlain,
    isRecordValid: async (record: FreenetTimelineRecord) => validIds.has(record.id),
    readExistingRecords: async () => options.existing ?? [],
    publishRecord: async (record: FreenetTimelineRecord, day: string) => {
      published.push({ record, day });
      if (options.publish !== undefined) return options.publish(record, day);
      return true;
    },
    fetchStatus: async () => ({ unlocked: true, authorId: AUTHOR }),
    signRecord: async (input: SignTimelineRecordInput) => {
      signedInputs.push(input);
      counter += 1;
      return record(newId(counter), {
        kind: input.kind,
        author: AUTHOR,
        name: input.name,
        handle: input.handle,
        message: input.message,
        parent: input.parent ?? null,
        reply_to_copy: input.reply_to_copy ?? null,
        created_at: input.created_at,
      });
    },
    markerStore: store,
  };
  return { deps, published, signedInputs, readIds, store };
}

function chunkState(records: FreenetTimelineRecord[]): number[] {
  return encodeJson({ schema_version: 1, records });
}

describe('retired contract parsing', () => {
  it('parses v3 and v2 byte shapes and counts likes as unconvertible', () => {
    const v3 = parseLegacyContractState(
      encodeJson({ posts: [wirePost(ID('a'))], likes: [{ author: AUTHOR }] }),
    );
    expect(v3?.form).toBe('v3');
    if (v3?.form === 'v3') {
      expect(v3.posts).toHaveLength(1);
      expect(v3.likesCount).toBe(1);
    }
    const v2 = parseLegacyContractState(encodeJson([wirePost(ID('b'))]));
    expect(v2?.form).toBe('v2');
    expect(parseLegacyContractState([])).toBeNull();
  });

  it('parses a retired chunk state and drops malformed records', () => {
    const parsed = parseRetiredChunkState(
      JSON.stringify({
        schema_version: 1,
        records: [record(newId(1)), { nope: true }, record(newId(1))],
      }),
    );
    expect(parsed?.records).toHaveLength(1);
    expect(parsed?.dropped).toBe(2);
    expect(parseRetiredChunkState('not json')).toBeNull();
    expect(parseRetiredChunkState('[]')).toBeNull();
  });
});

describe('migrateRetiredContractsToCurrent', () => {
  const RETIRED = 'RETIRED_CHUNK_A';

  function retiredState(): number[] {
    return chunkState([
      // Own post from the old signing domain (invalid under current rules).
      record(newId(1), { message: 'pos lama', created_at: T }),
      // Other author's old-domain post: cannot be re-signed → counted/traced.
      record(newId(3), { author: 'stranger', message: 'orang lain', created_at: T }),
      // Record still valid under the current rules → republished verbatim.
      record(newId(2), { author: 'other', message: 'verbatim', created_at: T - 1000 }),
      // Own like + own delete marker on the own post (old domain → re-signed,
      // and their parent pointer must follow the old→new id rename).
      record(newId(4), {
        kind: 'like',
        message: 'like',
        parent: newId(1),
        created_at: T + 1000,
      }),
      record(newId(5), {
        kind: 'delete',
        message: 'delete',
        parent: newId(1),
        created_at: T + 2000,
      }),
    ]);
  }

  it('moves records across: verbatim, re-signed, likes/replies/markers carried', async () => {
    const h = retiredHarness({
      retiredContractIds: [RETIRED],
      states: { [RETIRED]: retiredState() },
      validIds: new Set([newId(2)]),
    });
    const result = await migrateRetiredContractsToCurrent(h.deps);

    expect(result.recordsRead).toBe(5);
    expect(result.republishedVerbatim).toBe(1);
    expect(result.reSigned).toBe(3);
    expect(result.lostOtherAuthors).toBe(1);
    expect(result.failed).toBe(0);
    // Other-author invalid record remains unmigrated -> NOT marked done.
    expect(result.contractsDone).toBe(0);

    // Nothing is lost: verbatim record + all three own records were published.
    const ids = h.published.map((p) => p.record.id);
    expect(ids).toContain(newId(2));
    expect(h.published).toHaveLength(4);
    expect(h.published.every((p) => p.day === '2026-12-25')).toBe(true);

    // Like and delete marker point at the RE-SIGNED post's new id.
    const resignedPost = h.signedInputs[0];
    expect(resignedPost?.kind).toBe('post');
    const newPostId = h.published.find((p) => p.record.message === 'pos lama')?.record.id;
    expect(newPostId).toBeDefined();
    const like = h.signedInputs.find((i) => i.kind === 'like');
    const del = h.signedInputs.find((i) => i.kind === 'delete');
    expect(like?.parent).toBe(newPostId);
    expect(del?.parent).toBe(newPostId);
    expect(newPostId).not.toBe(newId(1));

    // Unmigrated other-author record prevents the done marker.
    expect(h.store.saved.at(-1)?.postIds ?? []).not.toContain(
      retiredMigrationKey(RETIRED, AUTHOR, FREENET_TIMELINE_CURRENT_CHUNK_CODE_HASH),
    );
  });

  it('carries a reply and keeps its reply_to_copy id equal to the new parent id', async () => {
    const parentOld = newId(11);
    const replyOld = newId(12);
    const h = retiredHarness({
      retiredContractIds: [RETIRED],
      states: {
        [RETIRED]: chunkState([
          record(parentOld, { message: 'induk', created_at: T }),
          record(replyOld, {
            kind: 'reply',
            message: 'balasan',
            parent: parentOld,
            created_at: T + 500,
            reply_to_copy: {
              id: parentOld,
              author: AUTHOR,
              name: 'Yosia',
              handle: '@yosia',
              message: 'induk',
              created_at: T,
            },
          }),
        ]),
      },
    });
    const result = await migrateRetiredContractsToCurrent(h.deps);
    expect(result.reSigned).toBe(2);
    const reply = h.signedInputs.find((i) => i.kind === 'reply');
    const newParentId = h.published.find((p) => p.record.message === 'induk')?.record.id;
    expect(newParentId).toBeDefined();
    expect(reply?.parent).toBe(newParentId);
    expect(reply?.reply_to_copy?.id).toBe(newParentId);
  });

  it('is idempotent: a done instance is never read or republished again', async () => {
    const store = memoryStore();
    const validIds = new Set([newId(2), newId(3)]);
    const first = retiredHarness({
      retiredContractIds: [RETIRED],
      states: { [RETIRED]: retiredState() },
      validIds,
      markerStore: store,
    });
    const firstResult = await migrateRetiredContractsToCurrent(first.deps);
    expect(first.published).toHaveLength(5);
    expect(firstResult.contractsDone).toBe(1);

    const second = retiredHarness({
      retiredContractIds: [RETIRED],
      states: { [RETIRED]: retiredState() },
      validIds,
      markerStore: store,
    });
    const again = await migrateRetiredContractsToCurrent(second.deps);
    expect(second.readIds).toEqual([]);
    expect(second.published).toEqual([]);
    expect(again.recordsRead).toBe(0);
    expect(again.contractsDone).toBe(0);
  });

  it('does not mark done when a publish fails, and retries on the next run', async () => {
    const store = memoryStore();
    const validIds = new Set([newId(2), newId(3)]);
    const failing = retiredHarness({
      retiredContractIds: [RETIRED],
      states: { [RETIRED]: retiredState() },
      validIds,
      publish: async () => false,
      markerStore: store,
    });
    const first = await migrateRetiredContractsToCurrent(failing.deps);
    expect(first.failed).toBe(5);
    expect(first.contractsDone).toBe(0);
    expect(store.saved).toEqual([]);

    const retry = retiredHarness({
      retiredContractIds: [RETIRED],
      states: { [RETIRED]: retiredState() },
      validIds,
      markerStore: store,
    });
    const second = await migrateRetiredContractsToCurrent(retry.deps);
    expect(second.failed).toBe(0);
    expect(second.contractsDone).toBe(1);
    expect(store.saved.at(-1)?.postIds).toContain(
      retiredMigrationKey(RETIRED, AUTHOR, FREENET_TIMELINE_CURRENT_CHUNK_CODE_HASH),
    );
  });

  it('covers EVERY retired id it is given and keeps ids absent from the marker', async () => {
    const h = retiredHarness({
      retiredContractIds: ['A', 'B', 'C'],
      states: {
        A: chunkState([record(newId(1), { message: 'a', created_at: T })]),
        B: null, // missing instance: never marked done (fresh device can retry)
        C: chunkState([record(newId(2), { message: 'c', created_at: T })]),
      },
    });
    const result = await migrateRetiredContractsToCurrent(h.deps);
    expect(h.readIds).toEqual(['A', 'B', 'C']);
    expect(result.contractsDone).toBe(2);
    const marker = h.store.saved.at(-1)?.postIds ?? [];
    expect(marker).toContain(
      retiredMigrationKey('A', AUTHOR, FREENET_TIMELINE_CURRENT_CHUNK_CODE_HASH),
    );
    expect(marker).toContain(
      retiredMigrationKey('C', AUTHOR, FREENET_TIMELINE_CURRENT_CHUNK_CODE_HASH),
    );
    expect(marker).not.toContain(
      retiredMigrationKey('B', AUTHOR, FREENET_TIMELINE_CURRENT_CHUNK_CODE_HASH),
    );
  });

  it('replays a legacy flat v2/v3 state: own posts re-signed, others lost, likes unconvertible', async () => {
    const h = retiredHarness({
      retiredContractIds: ['LEGACY'],
      states: {
        LEGACY: encodeJson({
          posts: [
            wirePost(newId(1), { author: AUTHOR }),
            wirePost(newId(2), { author: 'stranger' }),
          ],
          likes: [{ author: AUTHOR }],
        }),
      },
    });
    const result = await migrateRetiredContractsToCurrent(h.deps);
    expect(result.reSigned).toBe(1);
    expect(result.lostOtherAuthors).toBe(1);
    expect(result.lostLikes).toBe(1);
    expect(result.contractsDone).toBe(0);
    expect(h.published).toHaveLength(1);
    expect(h.published[0]?.day).toBe('2026-12-25');
    // Legacy posts have only `handle`: preserved verbatim, not profile-rewritten.
    expect(h.signedInputs[0]?.name).toBe('@yosia');
    expect(h.signedInputs[0]?.handle).toBe('@yosia');
    expect(h.store.saved.at(-1)?.postIds ?? []).not.toContain(
      retiredMigrationKey('LEGACY', AUTHOR, FREENET_TIMELINE_CURRENT_CHUNK_CODE_HASH),
    );
  });

  it('aborts unmarked when the current state is unreadable', async () => {
    const h = retiredHarness({
      retiredContractIds: ['LEGACY'],
      states: { LEGACY: encodeJson([wirePost(newId(1))]) },
    });
    const aborted = await migrateRetiredContractsToCurrent({
      ...h.deps,
      readExistingRecords: async () => null,
    });
    expect(aborted.recordsRead).toBe(0);
    expect(aborted.existingUnavailable).toBe(true);
    expect(aborted.locked).toBe(false);
    expect(aborted.readErrors).toBe(0);
    expect(h.published).toEqual([]);
    expect(h.readIds).toEqual([]);
    expect(h.store.saved).toEqual([]);
  });

  it('does not sign, publish or mark when the identity is locked', async () => {
    const h = retiredHarness({
      retiredContractIds: [RETIRED],
      states: { [RETIRED]: retiredState() },
    });
    const locked = await migrateRetiredContractsToCurrent({
      ...h.deps,
      fetchStatus: async () => ({ unlocked: false, authorId: AUTHOR }),
    });
    expect(locked.recordsRead).toBe(0);
    expect(locked.locked).toBe(true);
    expect(locked.existingUnavailable).toBe(false);
    expect(h.published).toEqual([]);
    expect(h.store.saved).toEqual([]);
  });

  it('retries after existingUnavailable and restores 2026-12-23 dynamically exactly once', async () => {
    const store = memoryStore();
    const oldPost = record(newId(61), {
      message: 'pulih dari 23 Des',
      created_at: Date.UTC(2026, 11, 23, 12, 34, 5),
    });
    const labels = retiredChunkLabelCandidates(Date.UTC(2026, 11, 28, 14, 0, 0));
    expect(labels).toContain('2026-12-23 00:00:00.000');
    const seenLabels: string[][] = [];
    const newRetiredIds = async (batch: readonly string[]): Promise<string[]> => {
      seenLabels.push([...batch]);
      return batch.includes('2026-12-23 00:00:00.000') ? ['DYN_2026_12_23'] : [];
    };
    const states: Record<string, number[] | null> = {
      DYN_2026_12_23: chunkState([oldPost]),
    };

    // First pass (peers 0): current state unreadable → aborts before deriving.
    const first = retiredHarness({
      retiredContractIds: ['RETIRED_STATIC'],
      states,
      markerStore: store,
    });
    const aborted = await migrateRetiredContractsToCurrent({
      ...first.deps,
      retiredLabelCandidates: labels,
      retiredIdsForLabels: newRetiredIds,
      readExistingRecords: async () => null,
    });
    expect(aborted.existingUnavailable).toBe(true);
    expect(seenLabels).toEqual([]);
    expect(first.published).toEqual([]);
    expect(store.saved).toEqual([]);

    // Retry after a successful sync: derives 2026-12-23 and publishes once.
    const retry = retiredHarness({
      retiredContractIds: ['RETIRED_STATIC'],
      states,
      markerStore: store,
    });
    const second = await migrateRetiredContractsToCurrent({
      ...retry.deps,
      retiredLabelCandidates: labels,
      retiredIdsForLabels: newRetiredIds,
    });
    expect(second.existingUnavailable).toBe(false);
    expect(retry.readIds).toContain('RETIRED_STATIC');
    expect(retry.readIds).toContain('DYN_2026_12_23');
    expect(retry.published).toHaveLength(1);
    expect(retry.published[0]?.day).toBe('2026-12-23');
    expect(retry.published[0]?.record.message).toBe('pulih dari 23 Des');

    // A later pass with the recovered record already current: no duplicate.
    const later = retiredHarness({
      retiredContractIds: ['RETIRED_STATIC'],
      states,
      existing: retry.published.map((entry) => entry.record),
      markerStore: memoryStore(),
    });
    const third = await migrateRetiredContractsToCurrent({
      ...later.deps,
      retiredLabelCandidates: labels,
      retiredIdsForLabels: newRetiredIds,
    });
    expect(third.existingUnavailable).toBe(false);
    expect(later.published).toEqual([]);
    expect(third.skipped).toBeGreaterThanOrEqual(1);
  });

  it('publishes one v4 record when two old blocks share author/created_at/message', async () => {
    const sameCreatedAt = 1798052781116;
    const sameMessage = 'kasou duplicate proof';
    const blockA = record(newId(71), {
      name: 'Yoshia Kefasu',
      handle: '@yosiakefas',
      message: sameMessage,
      created_at: sameCreatedAt,
    });
    const blockB = record(newId(72), {
      name: 'Kitsune-LJSV',
      handle: '@kitsune_ljsv',
      message: sameMessage,
      created_at: sameCreatedAt,
    });
    const h = retiredHarness({
      retiredContractIds: ['OLD_GEN_A', 'OLD_GEN_B'],
      states: {
        OLD_GEN_A: chunkState([blockA]),
        OLD_GEN_B: chunkState([blockB]),
      },
    });
    const result = await migrateRetiredContractsToCurrent({
      ...h.deps,
      // v4 immutable logical ids ignore the display name/handle: both old
      // blocks re-sign to the same canonical id for this identity + created_at
      // + message, so only one of them may be published.
      signRecord: async (input) => {
        h.signedInputs.push(input);
        return record(canonicalIdForTest(input), {
          kind: input.kind,
          author: AUTHOR,
          name: input.name,
          handle: input.handle,
          message: input.message,
          created_at: input.created_at,
          parent: input.parent ?? null,
          reply_to_copy: input.reply_to_copy ?? null,
        });
      },
    });
    expect(h.signedInputs).toHaveLength(2);
    expect(h.signedInputs[0]?.created_at).toBe(sameCreatedAt);
    expect(h.signedInputs[1]?.created_at).toBe(sameCreatedAt);
    expect(h.signedInputs[0]?.name).toBe('Yoshia Kefasu');
    expect(h.signedInputs[1]?.name).toBe('Kitsune-LJSV');
    const idA = canonicalIdForTest(h.signedInputs[0]!);
    const idB = canonicalIdForTest(h.signedInputs[1]!);
    expect(idA).toBe(idB);
    expect(h.published).toHaveLength(1);
    expect(h.published[0]?.record.id).toBe(idA);
    expect(h.published[0]?.day).toBe('2026-12-23');
    expect(result.reSigned).toBe(1);
    expect(result.skipped).toBeGreaterThanOrEqual(1);
  });

  it('never duplicates a post older than 7 days on a later pass', async () => {
    const old = record(newId(81), {
      message: 'lebih dari 7 hari',
      created_at: Date.UTC(2026, 11, 18, 9, 0, 0),
    });
    const first = retiredHarness({
      retiredContractIds: ['R_OLD'],
      states: { R_OLD: chunkState([old]) },
    });
    const firstResult = await migrateRetiredContractsToCurrent(first.deps);
    expect(firstResult.reSigned).toBe(1);
    expect(first.published).toHaveLength(1);
    expect(first.published[0]?.day).toBe('2026-12-18');

    // A later pass with the recovered record already current: no duplicate.
    const later = retiredHarness({
      retiredContractIds: ['R_OLD'],
      states: { R_OLD: chunkState([old]) },
      existing: first.published.map((entry) => entry.record),
    });
    const laterResult = await migrateRetiredContractsToCurrent(later.deps);
    expect(later.published).toEqual([]);
    expect(laterResult.reSigned).toBe(0);
    expect(laterResult.skipped).toBeGreaterThanOrEqual(1);
  });

  it('flags dynamicIdsUnavailable when the label resolver throws', async () => {
    const h = retiredHarness({ retiredContractIds: [], states: {}, existing: [] });
    const result = await migrateRetiredContractsToCurrent({
      ...h.deps,
      retiredLabelCandidates: ['2026-12-23 00:00:00.000'],
      retiredIdsForLabels: async () => {
        throw new Error('ipc unavailable');
      },
    });
    expect(result.dynamicIdsUnavailable).toBe(true);
    expect(result.contractsRead).toBe(0);
  });

  it('flags dynamicIdsUnavailable through the real default resolver when invoke rejects', async () => {
    const win = window as unknown as Record<string, unknown>;
    const had = Object.prototype.hasOwnProperty.call(window, '__TAURI_INTERNALS__');
    const previous = win.__TAURI_INTERNALS__;
    win.__TAURI_INTERNALS__ = {
      invoke: async () => {
        throw new Error('ipc rejected by test');
      },
    };
    try {
      const h = retiredHarness({ retiredContractIds: [], states: {}, existing: [] });
      const result = await migrateRetiredContractsToCurrent({
        ...h.deps,
        retiredLabelCandidates: ['2026-12-23 00:00:00.000'],
        // No retiredIdsForLabels override: exercises the production default.
      });
      expect(result.dynamicIdsUnavailable).toBe(true);
      expect(result.contractsRead).toBe(0);
    } finally {
      if (had) win.__TAURI_INTERNALS__ = previous;
      else delete win.__TAURI_INTERNALS__;
    }
  });

  it('caches NotFound ids only when the ring answered, and skips them on the next pass', async () => {
    const store = memoryStore();
    const recorded: string[][] = [];
    const states = {
      EMPTY_1: null,
      REAL_1: chunkState([record(newId(91), { created_at: T })]),
    };
    const first = retiredHarness({
      retiredContractIds: ['EMPTY_1', 'REAL_1'],
      states,
      markerStore: store,
    });
    const firstResult = await migrateRetiredContractsToCurrent({
      ...first.deps,
      recordEmptyRetiredIds: (ids) => recorded.push([...ids]),
    });
    expect(firstResult.contractsRead).toBe(1);
    expect(recorded).toEqual([['EMPTY_1']]);

    // With the reachable-ring empty cache, EMPTY_1 is not GET again.
    const second = retiredHarness({
      retiredContractIds: ['EMPTY_1', 'REAL_1'],
      states,
      markerStore: store,
    });
    await migrateRetiredContractsToCurrent({
      ...second.deps,
      knownEmptyRetiredIds: new Set(['EMPTY_1']),
    });
    expect(second.readIds).not.toContain('EMPTY_1');

    // Nothing readable this pass -> NotFound ids are NOT cached yet.
    const nothing = retiredHarness({
      retiredContractIds: ['EMPTY_1'],
      states: { EMPTY_1: null },
      existing: [],
    });
    const recordedEmpty: string[][] = [];
    const nothingResult = await migrateRetiredContractsToCurrent({
      ...nothing.deps,
      recordEmptyRetiredIds: (ids) => recordedEmpty.push([...ids]),
    });
    expect(nothingResult.contractsRead).toBe(0);
    expect(nothingResult.skipped).toBeGreaterThan(0);
    expect(recordedEmpty).toEqual([]);
  });
});

describe('rotation guard: no one-off retired lists, migration path wired', () => {
  // `tests/` → `apps/web/` (the web root); the Tauri crate sits two levels up.
  const ROOT = new URL('../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const TAURI = `${ROOT}../../src-tauri/src`;

  it('keeps NO hardcoded retired contract id list in the web timeline source', () => {
    const dir = `${ROOT}src/features/timeline`;
    const files = [
      ...readdirSync(dir)
        .filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'))
        .map((name) => `${dir}/${name}`),
      `${ROOT}src/components/home/TimelineFeed.tsx`,
    ];
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.match(/[1-9A-HJ-NP-Za-km-z]{40,50}/g) ?? []) {
        // The only pinned contract-id-shaped literal allowed is the embedded
        // owner identity id (not a contract instance id).
        if (match === AUTHOR) continue;
        offenders.push(`${file}: ${match}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('exposes the retired list and the migration commands from Rust', () => {
    const node = readFileSync(`${TAURI}/freenet_node.rs`, 'utf8');
    for (const fn of [
      'pub fn freenet_retired_timeline_contract_ids',
      'pub fn freenet_retired_timeline_state_records',
      'pub fn freenet_timeline_record_is_valid',
      'const RETIRED_TIMELINE_CONTRACT_IDS',
    ]) {
      expect(node).toContain(fn);
    }
    const lib = readFileSync(`${TAURI}/lib.rs`, 'utf8');
    for (const handler of [
      'freenet_node::freenet_retired_timeline_contract_ids',
      'freenet_node::freenet_retired_timeline_state_records',
      'freenet_node::freenet_timeline_record_is_valid',
    ]) {
      expect(lib).toContain(handler);
    }
    // The immediately-previous chunk generation stays in the retired list.
    expect(node).toContain('E28QDNsZJdkT6q86YCHMHrqngJDHHdbMd11bYhaSTJa8');
  });
});

describe('Wave 2B-1 migration regressions', () => {
  it('skips local posts whose canonical id already exists in current state (no re-sign)', async () => {
    const store = memoryStore();
    const published: FreenetTimelineRecord[] = [];
    const result = await migrateLocalPostsToContract({
      readLocalPosts: async () => [localPost({ id: ID('a'), wireId: ID('a') })],
      readExistingRecords: async () => [record(ID('a'))],
      fetchStatus: async () => ({ unlocked: true, authorId: AUTHOR }),
      signRecord: async () => {
        throw new Error('must not re-sign existing canonical id');
      },
      publishRecord: async (rec) => {
        published.push(rec);
        return true;
      },
      markerStore: store,
    });
    expect(result).toEqual({ migrated: 0, failed: 0, skipped: 1 });
    expect(published).toEqual([]);
  });

  it('migrates a local reply to a remote parent using replyToCopy (no permanent skip)', async () => {
    const store = memoryStore();
    const parentId = ID('c');
    const parentTime = Date.UTC(2026, 11, 20, 10, 0, 0);
    const published: Array<{ record: FreenetTimelineRecord; day: string }> = [];
    const result = await migrateLocalPostsToContract({
      readLocalPosts: async () => [],
      readLocalReplies: async () => [
        {
          id: 'reply_remote',
          postId: 'unknown-local-parent',
          author: { name: 'Yosia', handle: '@yosia', avatar: '/avatars/1.webp' },
          text: 'balasan remote',
          createdAt: Date.UTC(2026, 11, 21, 11, 0, 0),
          replyToCopy: {
            id: parentId,
            author: AUTHOR,
            name: 'Other',
            handle: '@other',
            message: 'remote post',
            created_at: parentTime,
          },
        },
      ],
      readExistingRecords: async () => [],
      fetchStatus: async () => ({ unlocked: true, authorId: AUTHOR }),
      signRecord: async (input) => {
        expect(input.kind).toBe('reply');
        expect(input.parent).toBe(parentId);
        expect(input.reply_to_copy?.id).toBe(parentId);
        return record(ID('d'), {
          kind: 'reply',
          parent: parentId,
          reply_to_copy: input.reply_to_copy ?? null,
          created_at: input.created_at,
        });
      },
      publishRecord: async (rec, day) => {
        published.push({ record: rec, day });
        return true;
      },
      markerStore: store,
    });
    expect(result.migrated).toBe(1);
    expect(published[0]?.day).toBe('2026-12-20');
  });

  it('scopes local migration markers by identity (different author does not skip)', async () => {
    const store = memoryStore();
    const deps = {
      readLocalPosts: async () => [localPost()],
      readExistingRecords: async () => [],
      signRecord: async () => record(ID('a')),
      publishRecord: async () => true,
      markerStore: store,
    };
    const first = await migrateLocalPostsToContract({
      ...deps,
      fetchStatus: async () => ({ unlocked: true, authorId: AUTHOR }),
    });
    expect(first.migrated).toBe(1);
    const second = await migrateLocalPostsToContract({
      ...deps,
      fetchStatus: async () => ({
        unlocked: true,
        authorId: '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C',
      }),
    });
    expect(second.migrated).toBe(1);
    expect(second.skipped).toBe(0);
  });

  it('re-signs retired records preserving original name/handle/message/reply_to_copy/comments/extra', async () => {
    const parentOld = newId(21);
    const replyOld = newId(22);
    const h = retiredHarness({
      retiredContractIds: ['R'],
      states: {
        R: chunkState([
          record(parentOld, {
            name: 'Old Name',
            handle: '@old_handle',
            message: 'old body',
            comments_enabled: false,
            extra: { source: 'old' },
            created_at: T,
          }),
          record(replyOld, {
            kind: 'reply',
            name: 'Old Replier',
            handle: '@old_replier',
            message: 'old reply',
            parent: parentOld,
            created_at: T + 100,
            reply_to_copy: {
              id: parentOld,
              author: AUTHOR,
              name: 'Copy Parent',
              handle: '@copy_parent',
              message: 'copy body',
              created_at: T,
            },
          }),
        ]),
      },
    });
    await migrateRetiredContractsToCurrent(h.deps);
    const postInput = h.signedInputs.find((i) => i.kind === 'post');
    expect(postInput?.name).toBe('Old Name');
    expect(postInput?.handle).toBe('@old_handle');
    expect(postInput?.message).toBe('old body');
    expect(postInput?.commentsEnabled).toBe(false);
    expect(postInput?.extra).toEqual({ source: 'old' });
    const replyInput = h.signedInputs.find((i) => i.kind === 'reply');
    expect(replyInput?.name).toBe('Old Replier');
    expect(replyInput?.handle).toBe('@old_replier');
    expect(replyInput?.reply_to_copy?.name).toBe('Copy Parent');
    expect(replyInput?.reply_to_copy?.handle).toBe('@copy_parent');
    expect(replyInput?.reply_to_copy?.message).toBe('copy body');
  });

  it('derives dynamic retired ids for target-day labels and migrates them', async () => {
    const seenLabels: string[][] = [];
    const h = retiredHarness({
      retiredContractIds: [],
      states: {
        DYN: chunkState([record(newId(31), { message: 'dynamic', created_at: T })]),
      },
      existing: [record(newId(32), { message: 'existing', created_at: T })],
    });
    const result = await migrateRetiredContractsToCurrent({
      ...h.deps,
      retiredIdsForLabels: async (labels) => {
        seenLabels.push([...labels]);
        return ['DYN'];
      },
    });
    expect(seenLabels.length).toBeGreaterThan(0);
    expect(h.readIds).toContain('DYN');
    expect(result.reSigned).toBe(1);
    expect(h.published.some((p) => p.record.message === 'dynamic')).toBe(true);
  });

  it('fails closed (does not fall back to operation day) when a retired parent is unresolved', async () => {
    const h = retiredHarness({
      retiredContractIds: ['R'],
      states: {
        R: chunkState([
          record(newId(41), {
            kind: 'reply',
            message: 'orphan reply',
            parent: newId(77),
            created_at: T,
            reply_to_copy: {
              id: newId(77),
              author: AUTHOR,
              name: 'Ghost',
              handle: '@ghost',
              message: 'missing',
              created_at: T,
            },
          }),
        ]),
      },
    });
    const result = await migrateRetiredContractsToCurrent(h.deps);
    expect(h.published).toEqual([]);
    expect(result.failed).toBe(1);
    expect(result.contractsDone).toBe(0);
  });

  it('re-signs valid own children when their parent was re-signed (remaps parent and reply_to_copy.id)', async () => {
    const parentOld = newId(51);
    const replyOld = newId(52);
    const h = retiredHarness({
      retiredContractIds: ['R'],
      states: {
        R: chunkState([
          record(parentOld, { message: 'parent old', created_at: T }),
          record(replyOld, {
            kind: 'reply',
            message: 'child valid',
            parent: parentOld,
            created_at: T + 500,
            reply_to_copy: {
              id: parentOld,
              author: AUTHOR,
              name: 'Parent',
              handle: '@parent',
              message: 'parent old',
              created_at: T,
            },
          }),
        ]),
      },
      // The child is valid under current rules, but its parent is re-signed.
      validIds: new Set([replyOld]),
    });
    const result = await migrateRetiredContractsToCurrent(h.deps);
    expect(result.reSigned).toBe(2);
    expect(result.republishedVerbatim).toBe(0);
    const newParentId = h.published.find((p) => p.record.message === 'parent old')?.record.id;
    expect(newParentId).toBeDefined();
    const replyInput = h.signedInputs.find((i) => i.kind === 'reply');
    expect(replyInput?.parent).toBe(newParentId);
    expect(replyInput?.reply_to_copy?.id).toBe(newParentId);
    expect(h.published.some((p) => p.record.message === 'child valid')).toBe(true);
  });

  it('batches dynamic retired id derivation in 512-label chunks (1025 labels -> 512/512/1)', async () => {
    const labels: string[] = [];
    const start = Date.UTC(2020, 0, 1);
    for (let i = 0; i < 1025; i += 1) {
      const day = new Date(start + i * 86_400_000).toISOString().slice(0, 10);
      labels.push(`${day} 00:00:00.000`);
    }
    const batchSizes: number[] = [];
    const h = retiredHarness({
      retiredContractIds: [],
      states: {},
      existing: [],
    });
    const result = await migrateRetiredContractsToCurrent({
      ...h.deps,
      retiredLabelCandidates: labels,
      retiredIdsForLabels: async (batch) => {
        batchSizes.push(batch.length);
        return [];
      },
    });
    expect(batchSizes).toEqual([512, 512, 1]);
    expect(result.contractsDone).toBe(0);
  });

  it('uses resolveCanonicalId for local reply existing-id precheck (no wasted re-sign)', async () => {
    const store = memoryStore();
    const result = await migrateLocalPostsToContract({
      readLocalPosts: async () => [],
      readLocalReplies: async () => [
        {
          id: 'reply_local_1',
          postId: ID('a'),
          author: { name: 'Yosia', handle: '@yosia', avatar: '/avatars/1.webp' },
          text: 'hello',
          createdAt: T,
        },
      ],
      readExistingRecords: async () => [record(ID('c'))],
      resolveCanonicalId: async (localId) => (localId === 'reply_local_1' ? ID('c') : null),
      fetchStatus: async () => ({ unlocked: true, authorId: AUTHOR }),
      signRecord: async () => {
        throw new Error('must not re-sign existing reply');
      },
      publishRecord: async () => true,
      markerStore: store,
    });
    expect(result).toEqual({ migrated: 0, failed: 0, skipped: 1 });
  });
});
