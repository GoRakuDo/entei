/**
 * Tests for the local-post migration to a rotated timeline contract
 * (`freenet-migration.ts`): re-sign + publish every local post once per
 * contract version, mark only handed-off posts, retry when locked/failed.
 */

import { describe, expect, it } from 'bun:test';
import {
  FREENET_MIGRATION_KEY,
  createLocalStorageMigrationStore,
  migrateLocalPostsToContract,
  type FreenetMigrationMarker,
  type FreenetMigrationStore,
} from '@/features/timeline/freenet-migration';
import type { FreenetPost } from '@/features/timeline/freenet-timeline';
import type { TimelinePost } from '@/features/timeline/timeline-store';

function localPost(over: Partial<TimelinePost> = {}): TimelinePost {
  return {
    id: 'post_1',
    authorName: 'Yoshia Kefasu',
    authorHandle: '@yosiakefas',
    avatar: '/avatars/1.webp',
    message: 'Test post pertama',
    createdAt: 1_798_052_781_116,
    ...over,
  };
}

function wirePost(id: string): FreenetPost {
  return {
    id,
    author: '63iTh6HKfjp9i2XFbmKauPLzU2wyFEQuEGYb4EDvygyr',
    handle: '@yosiakefas',
    message: 'Test post pertama',
    created_at: 1_798_052_781_116,
    parent: null,
    pubkey: 'aa'.repeat(38),
    sig: 'bb'.repeat(70),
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

describe('migrateLocalPostsToContract', () => {
  it('re-signs and publishes every local post once for the current contract', async () => {
    const store = memoryStore();
    const published: FreenetPost[] = [];
    const result = await migrateLocalPostsToContract({
      contractId: 'contract-v2',
      readLocalPosts: async () => [localPost()],
      fetchStatus: async () => ({ unlocked: true, authorId: 'author-1' }),
      signPost: async (input) => {
        expect(input.message).toBe('Test post pertama');
        expect(input.authorId).toBe('author-1');
        return wirePost('wire-1');
      },
      publishPost: async (post) => {
        published.push(post);
        return true;
      },
      markerStore: store,
    });
    expect(result).toEqual({ migrated: 1, failed: 0, skipped: 0 });
    expect(published.map((post) => post.id)).toEqual(['wire-1']);
    expect(store.saved.at(-1)).toEqual({
      contractId: 'contract-v2',
      postIds: ['post_1'],
    });

    // A second run for the same contract is a no-op (nothing re-published).
    const again = await migrateLocalPostsToContract({
      contractId: 'contract-v2',
      readLocalPosts: async () => [localPost()],
      fetchStatus: async () => ({ unlocked: true, authorId: 'author-1' }),
      signPost: async () => {
        throw new Error('must not sign again');
      },
      publishPost: async () => {
        throw new Error('must not publish again');
      },
      markerStore: store,
    });
    expect(again).toEqual({ migrated: 0, failed: 0, skipped: 1 });
  });

  it('re-runs for every local post when the contract id rotates', async () => {
    const store = memoryStore();
    // Marker from the old (v1) contract: must not suppress the v2 migration.
    store.write({ contractId: 'contract-v1', postIds: ['post_1'] });
    const published: string[] = [];
    const result = await migrateLocalPostsToContract({
      contractId: 'contract-v2',
      readLocalPosts: async () => [localPost()],
      fetchStatus: async () => ({ unlocked: true, authorId: 'author-1' }),
      signPost: async () => wirePost('wire-v2'),
      publishPost: async (post) => {
        published.push(post.id);
        return true;
      },
      markerStore: store,
    });
    expect(result.migrated).toBe(1);
    expect(published).toEqual(['wire-v2']);
    expect(store.saved.at(-1)?.contractId).toBe('contract-v2');
  });

  it('does not sign or mark anything when the identity is locked', async () => {
    const store = memoryStore();
    const result = await migrateLocalPostsToContract({
      contractId: 'contract-v2',
      readLocalPosts: async () => [localPost()],
      fetchStatus: async () => ({ unlocked: false, authorId: 'author-1' }),
      signPost: async () => {
        throw new Error('must not sign while locked');
      },
      publishPost: async () => {
        throw new Error('must not publish while locked');
      },
      markerStore: store,
    });
    expect(result).toEqual({ migrated: 0, failed: 0, skipped: 1 });
    expect(store.saved).toEqual([]);
  });

  it('leaves a post unmarked when signing fails so a later launch retries', async () => {
    const store = memoryStore();
    const result = await migrateLocalPostsToContract({
      contractId: 'contract-v2',
      readLocalPosts: async () => [localPost()],
      fetchStatus: async () => ({ unlocked: true, authorId: 'author-1' }),
      signPost: async () => null,
      publishPost: async () => {
        throw new Error('must not publish an unsigned post');
      },
      markerStore: store,
    });
    expect(result).toEqual({ migrated: 0, failed: 1, skipped: 0 });
    expect(store.saved).toEqual([]);
  });

  it('marks a post handed to the durable queue even before the node acknowledges it', async () => {
    const store = memoryStore();
    const result = await migrateLocalPostsToContract({
      contractId: 'contract-v2',
      readLocalPosts: async () => [localPost()],
      fetchStatus: async () => ({ unlocked: true, authorId: 'author-1' }),
      signPost: async () => wirePost('wire-queued'),
      publishPost: async () => false, // queued by the outbox, not yet confirmed
      markerStore: store,
    });
    expect(result.migrated).toBe(1);
    expect(store.saved.at(-1)?.postIds).toEqual(['post_1']);
  });

  it('leaves a post unmarked when publish/queue hand-off fails so a later launch retries', async () => {
    const store = memoryStore();
    const result = await migrateLocalPostsToContract({
      contractId: 'contract-v3',
      readLocalPosts: async () => [localPost()],
      fetchStatus: async () => ({ unlocked: true, authorId: 'author-1' }),
      signPost: async () => wirePost('wire-fail'),
      publishPost: async () => {
        throw new Error('queue storage failed');
      },
      markerStore: store,
    });
    expect(result).toEqual({ migrated: 0, failed: 1, skipped: 0 });
    expect(store.saved).toEqual([]);
  });

  it('re-signs local replies with their resolved canonical parent id', async () => {
    const store = memoryStore();
    const canonicalParent = 'a'.repeat(64);
    const signedInputs: Array<{
      message: string;
      parent?: string | null;
    }> = [];
    const result = await migrateLocalPostsToContract({
      contractId: 'contract-v3',
      readLocalPosts: async () => [localPost()],
      readLocalReplies: async () => [
        {
          id: 'reply-1',
          postId: 'post_1',
          author: {
            name: 'Yoshia Kefasu',
            handle: '@yosiakefas',
            avatar: '/avatars/1.webp',
          },
          text: 'Balasan lokal',
          createdAt: 1_798_052_782_000,
        },
        {
          id: 'reply-unresolved',
          postId: 'remote-unknown',
          author: {
            name: 'Yoshia Kefasu',
            handle: '@yosiakefas',
            avatar: '/avatars/1.webp',
          },
          text: 'Orphan reply',
          createdAt: 1_798_052_783_000,
        },
      ],
      canonicalIds: { post_1: canonicalParent },
      fetchStatus: async () => ({ unlocked: true, authorId: 'author-1' }),
      signPost: async (input) => {
        signedInputs.push({
          message: input.message,
          ...(input.parent !== undefined ? { parent: input.parent } : {}),
        });
        return wirePost(`wire-${input.message}`);
      },
      publishPost: async () => true,
      markerStore: store,
    });
    expect(result.migrated).toBe(2);
    expect(signedInputs).toEqual([
      { message: 'Test post pertama' },
      { message: 'Balasan lokal', parent: canonicalParent },
    ]);
    expect(store.saved.at(-1)?.postIds).toEqual([
      'post_1',
      'reply:reply-1',
    ]);
  });

  it('keeps a reply unmarked when its parent canonical id cannot be resolved', async () => {
    const store = memoryStore();
    const result = await migrateLocalPostsToContract({
      contractId: 'contract-v3',
      readLocalPosts: async () => [],
      readLocalReplies: async () => [
        {
          id: 'reply-orphan',
          postId: 'unknown-parent',
          author: {
            name: 'Yoshia Kefasu',
            handle: '@yosiakefas',
            avatar: '/avatars/1.webp',
          },
          text: 'Orphan reply',
          createdAt: 1_798_052_783_000,
        },
      ],
      fetchStatus: async () => {
        throw new Error('must not query identity when nothing is migratable');
      },
      signPost: async () => {
        throw new Error('must not sign a reply with an unresolved parent');
      },
      publishPost: async () => {
        throw new Error('must not publish');
      },
      markerStore: store,
    });
    expect(result).toEqual({ migrated: 0, failed: 0, skipped: 1 });
    expect(store.saved).toEqual([]);
  });

  it('skips an empty local timeline without calling status/sign', async () => {
    const result = await migrateLocalPostsToContract({
      contractId: 'contract-v2',
      readLocalPosts: async () => [],
      fetchStatus: async () => {
        throw new Error('must not query identity with no posts');
      },
      signPost: async () => null,
      publishPost: async () => false,
      markerStore: null,
    });
    expect(result).toEqual({ migrated: 0, failed: 0, skipped: 0 });
  });

  it('handles a missing storage (memory-only marker) without throwing', async () => {
    const result = await migrateLocalPostsToContract({
      contractId: 'contract-v2',
      readLocalPosts: async () => [localPost()],
      fetchStatus: async () => ({ unlocked: true, authorId: 'author-1' }),
      signPost: async () => wirePost('wire-1'),
      publishPost: async () => true,
      markerStore: null,
    });
    expect(result.migrated).toBe(1);
  });
});

describe('createLocalStorageMigrationStore', () => {
  it('round-trips the marker and rejects corrupt payloads', () => {
    const memory = new Map<string, string>();
    const storage = {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => {
        memory.set(key, value);
      },
    };
    const store = createLocalStorageMigrationStore(storage);
    expect(store).not.toBeNull();
    store?.write({ contractId: 'c2', postIds: ['post_1', 'post_2'] });
    expect(store?.read()).toEqual({ contractId: 'c2', postIds: ['post_1', 'post_2'] });

    memory.set(FREENET_MIGRATION_KEY, '{broken');
    expect(store?.read()).toBeNull();
    memory.set(FREENET_MIGRATION_KEY, JSON.stringify({ contractId: 5 }));
    expect(store?.read()).toBeNull();
  });

  it('returns null when no storage is available', () => {
    expect(createLocalStorageMigrationStore(null)).toBeNull();
  });
});

/* ------------------------------------------------------------------------ */
/* Retired contract → current shard migration                                */
/* ------------------------------------------------------------------------ */

import {
  FREENET_RETIRED_TIMELINE_CONTRACT_IDS,
  migrateLegacyContractsToCurrent,
  parseLegacyContractState,
} from '@/features/timeline/freenet-migration';
import type { FreenetLikeSet } from '@/features/timeline/freenet-timeline';

const LEGACY_V3 = 'E6ZhdbNVqbiRHgV77hxgo8jS49WNNB7SCQ147P9mXyoJ';
const LEGACY_V2 = 'CLjrNoEsQjCZTwnxDVk8iArfBhCCxxP4yXW9ydUEQbPi';

function encodeJson(value: unknown): number[] {
  return Array.from(new TextEncoder().encode(JSON.stringify(value)));
}

function wirePostV3(over: Partial<FreenetPost> = {}): FreenetPost {
  return { ...wirePost('a'.repeat(64)), ...over };
}

function wireLikeSet(over: Partial<FreenetLikeSet> = {}): FreenetLikeSet {
  return {
    author: 'author-1',
    liked_post_ids: ['b'.repeat(64)],
    updated_at: 1_798_052_781_116,
    version: 3,
    pubkey: 'cc'.repeat(38),
    sig: 'dd'.repeat(70),
    ...over,
  };
}

describe('parseLegacyContractState', () => {
  it('parses a v3 envelope and a v2 bare array', () => {
    const v3 = parseLegacyContractState(
      encodeJson({ posts: [wirePostV3()], likes: [wireLikeSet()] }),
    );
    expect(v3?.form).toBe('v3');
    if (v3?.form === 'v3') {
      expect(v3.posts).toHaveLength(1);
      expect(v3.likes).toHaveLength(1);
    }
    const v2 = parseLegacyContractState(encodeJson([wirePostV3()]));
    expect(v2?.form).toBe('v2');
    if (v2?.form === 'v2') expect(v2.posts).toHaveLength(1);
    expect(parseLegacyContractState([])).toBeNull();
    expect(parseLegacyContractState(null)).toBeNull();
  });

  it('pins the retired ids including the previous v3 and v2', () => {
    expect(FREENET_RETIRED_TIMELINE_CONTRACT_IDS).toContain(LEGACY_V3);
    expect(FREENET_RETIRED_TIMELINE_CONTRACT_IDS).toContain(LEGACY_V2);
  });
});

describe('migrateLegacyContractsToCurrent', () => {
  const baseDeps = (store: ReturnType<typeof memoryStore>) => ({
    contractId: 'current-contract',
    readContractBytes: async (id: string): Promise<number[] | null> =>
      id === LEGACY_V3
        ? encodeJson({ posts: [wirePostV3()], likes: [wireLikeSet()] })
        : null,
    readExistingState: async () => ({
      posts: [] as FreenetPost[],
      likes: [] as FreenetLikeSet[],
    }),
    publishPost: async () => true,
    publishLikeSet: async () => true,
    fetchStatus: async () => ({ unlocked: true, authorId: 'author-1' }),
    signPost: async () => null,
    markerStore: store,
    legacyContractIds: [LEGACY_V3],
  });

  it('replays a v3 legacy post and like set, skipping ids already present', async () => {
    const store = memoryStore();
    const publishedPosts: string[] = [];
    const publishedLikes: string[] = [];
    const result = await migrateLegacyContractsToCurrent({
      ...baseDeps(store),
      publishPost: async (post) => {
        publishedPosts.push(post.id);
        return true;
      },
      publishLikeSet: async (likeSet) => {
        publishedLikes.push(likeSet.author);
        return true;
      },
    });
    expect(result).toEqual({
      migratedPosts: 1,
      migratedLikes: 1,
      failed: 0,
      skipped: 0,
      v2LostOtherAuthors: 0,
    });
    expect(publishedPosts).toEqual(['a'.repeat(64)]);
    expect(publishedLikes).toEqual(['author-1']);
    expect(store.saved.at(-1)?.postIds).toContain(`legacy:${LEGACY_V3}:post:${'a'.repeat(64)}`);

    // Second run: marker skips everything (no double migration).
    const again = await migrateLegacyContractsToCurrent({
      ...baseDeps(store),
      publishPost: async () => {
        throw new Error('must not publish twice');
      },
      publishLikeSet: async () => {
        throw new Error('must not publish likes twice');
      },
    });
    expect(again.migratedPosts).toBe(0);
    expect(again.migratedLikes).toBe(0);
  });

  it('skips a legacy post whose id already exists in the current shards', async () => {
    const store = memoryStore();
    const result = await migrateLegacyContractsToCurrent({
      ...baseDeps(store),
      readExistingState: async () => ({
        posts: [wirePostV3({ id: 'a'.repeat(64) })],
        likes: [wireLikeSet()],
      }),
      publishPost: async () => {
        throw new Error('must not republish an existing post');
      },
      publishLikeSet: async () => {
        throw new Error('must not republish an existing like set');
      },
    });
    expect(result.migratedPosts).toBe(0);
    expect(result.migratedLikes).toBe(0);
  });

  it('skips a legacy LikeSet when the current shard already has a newer one', async () => {
    const store = memoryStore();
    const result = await migrateLegacyContractsToCurrent({
      ...baseDeps(store),
      readExistingState: async () => ({
        posts: [],
        likes: [wireLikeSet({ version: 9, updated_at: 1_900_000_000_000 })],
      }),
      publishPost: async () => true,
      publishLikeSet: async () => {
        throw new Error('must not publish an older LikeSet over a newer one');
      },
    });
    expect(result.migratedLikes).toBe(0);
    expect(result.skipped).toBeGreaterThan(0);
  });

  it('aborts unmarked when the current shard state is unreadable, then retries', async () => {
    const store = memoryStore();
    const aborted = await migrateLegacyContractsToCurrent({
      ...baseDeps(store),
      readExistingState: async () => null,
      publishPost: async () => {
        throw new Error('must not publish when existing state is unreadable');
      },
      publishLikeSet: async () => {
        throw new Error('must not publish when existing state is unreadable');
      },
    });
    expect(aborted.migratedPosts).toBe(0);
    expect(aborted.migratedLikes).toBe(0);
    expect(store.saved).toEqual([]);

    const retried = await migrateLegacyContractsToCurrent(baseDeps(store));
    expect(retried.migratedPosts).toBe(1);
    expect(retried.migratedLikes).toBe(1);
  });

  it('does not mark a failed publish so the next run retries', async () => {
    const store = memoryStore();
    const first = await migrateLegacyContractsToCurrent({
      ...baseDeps(store),
      publishPost: async () => false,
      publishLikeSet: async () => false,
    });
    expect(first.failed).toBe(2);
    expect(first.migratedPosts).toBe(0);
    expect(store.saved).toEqual([]);

    const second = await migrateLegacyContractsToCurrent(baseDeps(store));
    expect(second.migratedPosts).toBe(1);
    expect(second.migratedLikes).toBe(1);
  });

  it('re-signs this device own v2 post and reports other-author v2 posts lost', async () => {
    const store = memoryStore();
    const own = wirePostV3({
      id: '1'.repeat(64),
      author: 'author-1',
      message: 'own v2 post',
    });
    const other = wirePostV3({
      id: '2'.repeat(64),
      author: 'stranger',
      message: 'other v2 post',
    });
    const published: string[] = [];
    const result = await migrateLegacyContractsToCurrent({
      ...baseDeps(store),
      legacyContractIds: [LEGACY_V2],
      readContractBytes: async (id) =>
        id === LEGACY_V2 ? encodeJson([own, other]) : null,
      signPost: async (input) => {
        expect(input.message).toBe('own v2 post');
        expect(input.authorId).toBe('author-1');
        return wirePostV3({ id: 'f'.repeat(64), message: 'own v2 post' });
      },
      publishPost: async (post) => {
        published.push(post.id);
        return true;
      },
    });
    expect(published).toEqual(['f'.repeat(64)]);
    expect(result.migratedPosts).toBe(1);
    expect(result.v2LostOtherAuthors).toBe(1);
    expect(result.failed).toBe(0);
    // The other author's v2 post is NOT burned into the marker: another
    // identity unlocked later must be able to migrate its own post.
    expect(store.saved.at(-1)?.postIds ?? []).not.toContain(`legacy:${LEGACY_V2}:post:${'2'.repeat(64)}`);
  });

  it('leaves own v2 post unmarked while the identity is locked', async () => {
    const store = memoryStore();
    const own = wirePostV3({ id: '1'.repeat(64), author: 'author-1' });
    const result = await migrateLegacyContractsToCurrent({
      ...baseDeps(store),
      legacyContractIds: [LEGACY_V2],
      readContractBytes: async () => encodeJson([own]),
      fetchStatus: async () => ({ unlocked: false, authorId: 'author-1' }),
      publishPost: async () => {
        throw new Error('must not publish while locked');
      },
    });
    expect(result.migratedPosts).toBe(0);
    expect(store.saved).toEqual([]);
  });

  it('skips unreadable contracts without marking them', async () => {
    const store = memoryStore();
    const result = await migrateLegacyContractsToCurrent({
      ...baseDeps(store),
      readContractBytes: async () => null,
    });
    expect(result.migratedPosts).toBe(0);
    expect(store.saved).toEqual([]);
  });
});
