/**
 * Tests for local / retired timeline migration to the daily Board+chunk
 * contracts: posts are routed to the UTC day of their created_at, only this
 * identity's posts can be re-signed, others are counted/traced.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import {
  FREENET_DAILY_MIGRATION_BUCKET,
  FREENET_MIGRATION_KEY,
  createLocalStorageMigrationStore,
  migrateLocalPostsToContract,
  migrateRetiredContractsToCurrent,
  parseLegacyContractState,
  parseRetiredChunkState,
  retiredMigrationKey,
  type FreenetMigrationMarker,
  type FreenetMigrationStore,
} from '@/features/timeline/freenet-migration';
import type {
  FreenetPost,
  FreenetTimelineRecord,
  SignTimelineRecordInput,
} from '@/features/timeline/freenet-timeline';
import type { TimelinePost } from '@/features/timeline/timeline-store';

const AUTHOR = '63iTh6HKfjp9i2XFbmKauPLzU2wyFEQuEGYb4EDvygyr';
const ID = (c: string) => c.repeat(64);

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
      postIds: ['2026-12-25:post_1'],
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
    expect(result.contractsDone).toBe(1);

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

    // Per-retired-contract done marker is written.
    expect(h.store.saved.at(-1)?.postIds).toContain(retiredMigrationKey(RETIRED));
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
    const first = retiredHarness({
      retiredContractIds: [RETIRED],
      states: { [RETIRED]: retiredState() },
      validIds: new Set([newId(2)]),
      markerStore: store,
    });
    await migrateRetiredContractsToCurrent(first.deps);
    expect(first.published).toHaveLength(4);

    const second = retiredHarness({
      retiredContractIds: [RETIRED],
      states: { [RETIRED]: retiredState() },
      validIds: new Set([newId(2)]),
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
    const failing = retiredHarness({
      retiredContractIds: [RETIRED],
      states: { [RETIRED]: retiredState() },
      validIds: new Set([newId(2)]),
      publish: async () => false,
      markerStore: store,
    });
    const first = await migrateRetiredContractsToCurrent(failing.deps);
    expect(first.failed).toBe(4);
    expect(first.contractsDone).toBe(0);
    expect(store.saved).toEqual([]);

    const retry = retiredHarness({
      retiredContractIds: [RETIRED],
      states: { [RETIRED]: retiredState() },
      validIds: new Set([newId(2)]),
      markerStore: store,
    });
    const second = await migrateRetiredContractsToCurrent(retry.deps);
    expect(second.failed).toBe(0);
    expect(second.contractsDone).toBe(1);
    expect(store.saved.at(-1)?.postIds).toContain(retiredMigrationKey(RETIRED));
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
    expect(marker).toContain(retiredMigrationKey('A'));
    expect(marker).toContain(retiredMigrationKey('C'));
    expect(marker).not.toContain(retiredMigrationKey('B'));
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
    expect(h.published).toHaveLength(1);
    expect(h.published[0]?.day).toBe('2026-12-25');
    expect(h.signedInputs[0]?.name).toBe('Yoshia Kefasu');
    expect(h.signedInputs[0]?.handle).toBe('@yosiakefas');
    expect(h.store.saved.at(-1)?.postIds).toContain(retiredMigrationKey('LEGACY'));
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
    expect(h.published).toEqual([]);
    expect(h.store.saved).toEqual([]);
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
