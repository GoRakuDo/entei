/**
 * Tests for local / retired timeline migration to the daily Board+chunk
 * contracts: posts are routed to the UTC day of their created_at, only this
 * identity's posts can be re-signed, others are counted/traced.
 */
import { describe, expect, it } from 'bun:test';
import {
  FREENET_DAILY_MIGRATION_BUCKET,
  FREENET_MIGRATION_KEY,
  FREENET_RETIRED_TIMELINE_CONTRACT_IDS,
  createLocalStorageMigrationStore,
  migrateLegacyContractsToCurrent,
  migrateLocalPostsToContract,
  parseLegacyContractState,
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

describe('legacy contract parsing + replay', () => {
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

  it('pins the retired ids including the previous single contracts', () => {
    expect(FREENET_RETIRED_TIMELINE_CONTRACT_IDS).toContain(
      'GhEZUH46iFuRVC1qMXrUr9MWaJX33bucazcq9coqoU8j',
    );
    expect(FREENET_RETIRED_TIMELINE_CONTRACT_IDS).toContain(
      'CLjrNoEsQjCZTwnxDVk8iArfBhCCxxP4yXW9ydUEQbPi',
    );
  });

  it('re-signs own legacy post to its created_at day and reports other authors lost', async () => {
    const store = memoryStore();
    const published: Array<{ record: FreenetTimelineRecord; day: string }> = [];
    const legacyId = 'LEGACY';
    const own = wirePost(ID('1'), { author: AUTHOR });
    const other = wirePost(ID('2'), { author: 'stranger' });
    const result = await migrateLegacyContractsToCurrent({
    readOwnDisplay: async () => ({ name: 'Yoshia Kefasu', handle: '@yosiakefas' }),
      legacyContractIds: [legacyId],
      readContractBytes: async (id) =>
        id === legacyId ? encodeJson({ posts: [own, other], likes: [{ author: AUTHOR }] }) : null,
      readExistingRecords: async () => [],
      publishRecord: async (rec, day) => {
        published.push({ record: rec, day });
        return true;
      },
      fetchStatus: async () => ({ unlocked: true, authorId: AUTHOR }),
      signRecord: async (input) =>
        record(ID('f'), {
          created_at: input.created_at,
          message: input.message,
        }),
      markerStore: store,
    });
    expect(result.migratedPosts).toBe(1);
    expect(result.lostOtherAuthors).toBe(1);
    expect(result.lostLikes).toBe(1);
    expect(published[0]?.day).toBe('2026-12-25');
    expect(store.saved.at(-1)?.postIds).toContain(`legacy:${legacyId}:post:${ID('1')}`);
    expect(store.saved.at(-1)?.postIds ?? []).not.toContain(
      `legacy:${legacyId}:post:${ID('2')}`,
    );
  });

  it('signs legacy posts with the current profile display, not the old handle', async () => {
    const store = memoryStore();
    const legacyId = 'LEGACY';
    const inputs: SignTimelineRecordInput[] = [];
    const own = wirePost(ID('1'), { author: AUTHOR });
    await migrateLegacyContractsToCurrent({
      readOwnDisplay: async () => ({ name: 'Yoshia Kefasu', handle: '@yosiakefas' }),
      legacyContractIds: [legacyId],
      readContractBytes: async (id) =>
        id === legacyId ? encodeJson({ posts: [own], likes: [] }) : null,
      readExistingRecords: async () => [],
      publishRecord: async () => true,
      fetchStatus: async () => ({ unlocked: true, authorId: AUTHOR }),
      signRecord: async (input) => {
        inputs.push(input);
        return record(ID('f'), { created_at: input.created_at, message: input.message });
      },
      markerStore: store,
    });
    expect(inputs[0]?.name).toBe('Yoshia Kefasu');
    expect(inputs[0]?.handle).toBe('@yosiakefas');
  });

  it('skips posts already present and aborts unmarked when existing state is unreadable', async () => {
    const store = memoryStore();
    const legacyId = 'LEGACY';
    const existing = [record(ID('a'))];
    const skipped = await migrateLegacyContractsToCurrent({
    readOwnDisplay: async () => ({ name: 'Yoshia Kefasu', handle: '@yosiakefas' }),
      legacyContractIds: [legacyId],
      readContractBytes: async (id) =>
        id === legacyId ? encodeJson([wirePost(ID('a'))]) : null,
      readExistingRecords: async () => existing,
      publishRecord: async () => {
        throw new Error('must not republish existing');
      },
      fetchStatus: async () => ({ unlocked: true, authorId: AUTHOR }),
      signRecord: async () => record(ID('a')),
      markerStore: store,
    });
    expect(skipped.migratedPosts).toBe(0);

    const aborted = await migrateLegacyContractsToCurrent({
    readOwnDisplay: async () => ({ name: 'Yoshia Kefasu', handle: '@yosiakefas' }),
      legacyContractIds: [legacyId],
      readContractBytes: async () => encodeJson([wirePost(ID('a'))]),
      readExistingRecords: async () => null,
      publishRecord: async () => {
        throw new Error('must not publish when state unreadable');
      },
      fetchStatus: async () => ({ unlocked: true, authorId: AUTHOR }),
      signRecord: async () => record(ID('a')),
      markerStore: memoryStore(),
    });
    expect(aborted.migratedPosts).toBe(0);
  });
});
