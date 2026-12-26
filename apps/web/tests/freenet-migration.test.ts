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
