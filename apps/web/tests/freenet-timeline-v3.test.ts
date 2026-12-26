/**
 * Regression tests for the v3 timeline wiring helpers (replies + LikeSets):
 * LWW winner resolution, cross-device like aggregation, desired-state like
 * publish (GET-before-sign version, legacy fold), parent-signed reply publish
 * (including the durable queue fallback), legacy liked-id migration, and
 * thread reply merging. No real network or Tauri IPC is touched.
 */

import { describe, expect, it, jest } from 'bun:test';
import {
  FREENET_MAX_LIKES_PER_SET,
  FREENET_PENDING_LIKES_KEY,
  FREENET_PENDING_LIKES_QUARANTINE_KEY,
  canonicalLegacyLikeIds,
  createLocalStoragePendingLikeStore,
  derivePostLikeState,
  enqueuePendingFreenetLike,
  flushPendingTimelineLikes,
  mergeLikeSets,
  mergeThreadComments,
  migrateLegacyLikeSet,
  pruneMigratedLikedIds,
  publishTimelineLike,
  publishTimelineReply,
  removePendingFreenetLike,
  repliesByParent,
  resolveWinningLikeSets,
  setLikedPostId,
  type FreenetLikeSet,
  type FreenetPost,
  type PublishTimelineLikeDeps,
  type TimelinePublishIdentity,
} from '@/features/timeline/freenet-timeline';
import type {
  TimelineComment,
  TimelinePost,
} from '@/features/timeline/timeline-store';

const POST_A = 'a'.repeat(64);
const POST_B = 'b'.repeat(64);
const POST_C = 'c'.repeat(64);
const PEER_A = 'peer-a';
const PEER_B = 'peer-b';
const SELF = 'self-id';
const PUBKEY = 'ab'.repeat(32);
const SIG = 'cd'.repeat(32);

function likeSet(
  author: string,
  version: number,
  ids: string[],
  updatedAt = 1_000,
  sig = SIG,
): FreenetLikeSet {
  return {
    author,
    liked_post_ids: ids,
    updated_at: updatedAt,
    version,
    pubkey: PUBKEY,
    sig,
  };
}

function signedPost(overrides: Partial<FreenetPost> = {}): FreenetPost {
  return {
    id: POST_C,
    author: SELF,
    handle: '@self',
    message: '返信',
    created_at: 5_000,
    parent: POST_A,
    pubkey: PUBKEY,
    sig: SIG,
    ...overrides,
  };
}

const unlocked: TimelinePublishIdentity = { unlocked: true, authorId: SELF };

function countLikes(likes: readonly FreenetLikeSet[], postId: string): number {
  return resolveWinningLikeSets(likes).filter((set) =>
    set.liked_post_ids.includes(postId),
  ).length;
}

function fakeClient() {
  return {
    posts: [] as FreenetPost[],
    likeSets: [] as FreenetLikeSet[],
    async publishPost(post: FreenetPost): Promise<boolean> {
      this.posts.push(post);
      return true;
    },
    async publishLikeSet(set: FreenetLikeSet): Promise<boolean> {
      this.likeSets.push(set);
      return true;
    },
  };
}

function likeDeps(
  overrides: Partial<PublishTimelineLikeDeps> = {},
): PublishTimelineLikeDeps {
  return {
    client: fakeClient(),
    readLikeSets: async () => [],
    fetchStatus: async () => unlocked,
    signLikeSet: async (input) =>
      likeSet(SELF, input.version, input.liked_post_ids, input.updated_at, 'ef'.repeat(32)),
    ...overrides,
  };
}

describe('LikeSet winner resolution (version-primary LWW)', () => {
  it('keeps the highest version per author even with an older updated_at', () => {
    const older = likeSet(PEER_A, 1, [POST_A], 9_999);
    const newer = likeSet(PEER_A, 2, [POST_B], 1_000);
    expect(resolveWinningLikeSets([older, newer])).toEqual([newer]);
  });

  it('uses updated_at as the secondary key on equal versions', () => {
    const early = likeSet(PEER_A, 2, [POST_A], 1_000);
    const late = likeSet(PEER_A, 2, [POST_B], 2_000);
    expect(resolveWinningLikeSets([early, late])).toEqual([late]);
  });

  it('merges incoming like sets without dropping other authors', () => {
    const merged = mergeLikeSets(
      [likeSet(PEER_A, 3, [POST_A])],
      [likeSet(PEER_B, 1, [POST_A]), likeSet(PEER_A, 2, [POST_B])],
    );
    expect(merged).toHaveLength(2);
    expect(merged.find((set) => set.author === PEER_A)?.version).toBe(3);
    expect(merged.find((set) => set.author === PEER_B)?.liked_post_ids).toEqual([
      POST_A,
    ]);
  });

  it('aggregates like counts from other devices LikeSets once per author', () => {
    const likes = [
      likeSet(PEER_A, 1, [POST_A, POST_B]),
      likeSet(PEER_B, 4, [POST_A]),
      likeSet(PEER_B, 3, [POST_C]),
    ];
    expect(countLikes(likes, POST_A)).toBe(2);
    expect(countLikes(likes, POST_B)).toBe(1);
    // PEER_B's version 3 is superseded by version 4.
    expect(countLikes(likes, POST_C)).toBe(0);
  });

  it('sets or clears a like id by desired state in canonical sorted order', () => {
    expect(setLikedPostId([], POST_B, true)).toEqual([POST_B]);
    expect(setLikedPostId([POST_B], POST_A, true)).toEqual([POST_A, POST_B]);
    expect(setLikedPostId([POST_A, POST_B], POST_A, true)).toEqual([
      POST_A,
      POST_B,
    ]);
    expect(setLikedPostId([POST_A, POST_B], POST_A, false)).toEqual([POST_B]);
    expect(setLikedPostId([POST_B], POST_A, false)).toEqual([POST_B]);
  });
});

describe('publishTimelineLike (desired state, GET-before-sign, mocked)', () => {
  it('adds the post to the signed full list using the contract version + 1', async () => {
    const client = fakeClient();
    const signLikeSet = jest.fn(
      async (input: { liked_post_ids: string[]; updated_at: number; version: number }) =>
        likeSet(SELF, input.version, input.liked_post_ids, input.updated_at, 'ef'.repeat(32)),
    );
    const readLikeSets = jest.fn(async () => [likeSet(SELF, 3, [POST_B])]);
    const result = await publishTimelineLike(
      { postId: POST_A, liked: true, likeSets: [], now: 10_000 },
      likeDeps({ client, readLikeSets, signLikeSet }),
    );
    expect(result.published).toBe(true);
    expect(readLikeSets).toHaveBeenCalledTimes(1);
    const signedInput = signLikeSet.mock.calls[0]![0];
    expect(signedInput.liked_post_ids).toEqual([POST_A, POST_B]);
    expect(signedInput.version).toBe(4);
    expect(signedInput.updated_at).toBe(10_000);
    expect(client.likeSets).toHaveLength(1);
    expect(countLikes([result.likeSet!], POST_A)).toBe(1);
  });

  it('clears the post on unlike instead of blindly toggling', async () => {
    const client = fakeClient();
    const signLikeSet = jest.fn(
      async (input: { liked_post_ids: string[]; updated_at: number; version: number }) =>
        likeSet(SELF, input.version, input.liked_post_ids, input.updated_at),
    );
    const result = await publishTimelineLike(
      { postId: POST_A, liked: false, likeSets: [], now: 11_000 },
      likeDeps({
        client,
        readLikeSets: async () => [likeSet(SELF, 1, [POST_A, POST_B])],
        signLikeSet,
      }),
    );
    expect(result.published).toBe(true);
    expect(signLikeSet.mock.calls[0]![0].liked_post_ids).toEqual([POST_B]);
    expect(signLikeSet.mock.calls[0]![0].version).toBe(2);
    expect(countLikes([result.likeSet!], POST_A)).toBe(0);
  });

  it('folds legacyLiked into the base so unlike clears it (no accidental add)', async () => {
    const client = fakeClient();
    const signLikeSet = jest.fn(
      async (input: { liked_post_ids: string[]; updated_at: number; version: number }) =>
        likeSet(SELF, input.version, input.liked_post_ids, input.updated_at),
    );
    // Legacy fallback says POST_A is liked, the contract LikeSet does not know
    // about it yet. The user presses "unlike": the base must include POST_A
    // (legacy fold) and then clear it, and also fold POST_C from legacy.
    const result = await publishTimelineLike(
      {
        postId: POST_A,
        liked: false,
        legacyIds: [POST_A, POST_C, 'seed-1'],
        likeSets: [],
        now: 12_000,
      },
      likeDeps({ client, readLikeSets: async () => [], signLikeSet }),
    );
    expect(result.published).toBe(true);
    expect(signLikeSet.mock.calls[0]![0].liked_post_ids).toEqual([POST_C]);
  });

  it('derives version as max(contract, local) + 1', async () => {
    const signLikeSet = jest.fn(
      async (input: { liked_post_ids: string[]; updated_at: number; version: number }) =>
        likeSet(SELF, input.version, input.liked_post_ids, input.updated_at),
    );
    await publishTimelineLike(
      { postId: POST_A, liked: true, likeSets: [likeSet(SELF, 7, [POST_B])], now: 1 },
      likeDeps({
        readLikeSets: async () => [likeSet(SELF, 5, [POST_B])],
        signLikeSet,
      }),
    );
    expect(signLikeSet.mock.calls[0]![0].version).toBe(8);
  });

  it('skips publishing when the desired state already matches', async () => {
    const client = fakeClient();
    const signLikeSet = jest.fn(async () => likeSet(SELF, 9, []));
    const result = await publishTimelineLike(
      { postId: POST_A, liked: true, likeSets: [], now: 1 },
      likeDeps({
        client,
        readLikeSets: async () => [likeSet(SELF, 2, [POST_A])],
        signLikeSet,
      }),
    );
    expect(result.published).toBe(true);
    expect(signLikeSet).not.toHaveBeenCalled();
    expect(client.likeSets).toHaveLength(0);
  });

  it('refuses to sign when the contract LikeSet read fails', async () => {
    const signLikeSet = jest.fn(async () => likeSet(SELF, 1, []));
    const result = await publishTimelineLike(
      { postId: POST_A, liked: true, likeSets: [], now: 1 },
      likeDeps({ readLikeSets: async () => null, signLikeSet }),
    );
    expect(result).toEqual({
      likeSet: null,
      published: false,
      reason: 'state-unavailable',
    });
    expect(signLikeSet).not.toHaveBeenCalled();
  });

  it('reports too-many-likes instead of signing over MAX_LIKES_PER_SET', async () => {
    const signLikeSet = jest.fn(async () => likeSet(SELF, 1, []));
    const full = Array.from({ length: FREENET_MAX_LIKES_PER_SET }, (_, index) =>
      index.toString(16).padStart(64, '0'),
    );
    const extra = 'f'.repeat(64);
    const result = await publishTimelineLike(
      { postId: extra, liked: true, likeSets: [], now: 1 },
      likeDeps({
        readLikeSets: async () => [likeSet(SELF, 1, full)],
        signLikeSet,
      }),
    );
    expect(result).toEqual({
      likeSet: null,
      published: false,
      reason: 'too-many-likes',
    });
    expect(signLikeSet).not.toHaveBeenCalled();
  });

  it('reports failure reasons for locked identity, bad id, offline and rejected publish', async () => {
    const signLikeSet = jest.fn(async () => likeSet(SELF, 1, [POST_A]));
    const locked = await publishTimelineLike(
      { postId: POST_A, liked: true, likeSets: [], now: 1 },
      likeDeps({
        fetchStatus: async () => ({ unlocked: false, authorId: null }),
        signLikeSet,
      }),
    );
    expect(locked.reason).toBe('no-identity');

    const invalid = await publishTimelineLike(
      { postId: 'local-1', liked: true, likeSets: [], now: 1 },
      likeDeps({ signLikeSet }),
    );
    expect(invalid.reason).toBe('invalid-id');

    const offline = await publishTimelineLike(
      { postId: POST_A, liked: true, likeSets: [], now: 1 },
      likeDeps({ client: null, signLikeSet }),
    );
    expect(offline.published).toBe(false);
    expect(offline.reason).toBe('offline');

    const rejected = await publishTimelineLike(
      { postId: POST_A, liked: true, likeSets: [], now: 1 },
      likeDeps({
        client: { publishLikeSet: async () => false },
        signLikeSet,
      }),
    );
    expect(rejected.published).toBe(false);
    expect(rejected.reason).toBe('publish-failed');
  });
});

describe('legacy liked-id canonicalization (local row → canonical)', () => {
  const canonicalIds = { 'local-42': POST_B };

  it('resolves mapped local rows and drops seeds/unpublished rows', () => {
    expect(
      canonicalLegacyLikeIds(
        [POST_A, 'local-42', 'seed-1', 'local-unmapped'],
        canonicalIds,
      ),
    ).toEqual([POST_A, POST_B]);
    expect(
      canonicalLegacyLikeIds(['local-bad'], { 'local-bad': 'not-hex' }),
    ).toEqual([]);
  });

  it('folds a mapped local-row like into the LikeSet and prunes exactly what was folded', async () => {
    const client = fakeClient();
    const signLikeSet = jest.fn(
      async (input: { liked_post_ids: string[]; updated_at: number; version: number }) =>
        likeSet(SELF, input.version, input.liked_post_ids, input.updated_at),
    );
    const legacy = ['local-42', 'local-unmapped'];
    const result = await publishTimelineLike(
      {
        postId: POST_A,
        liked: true,
        legacyIds: canonicalLegacyLikeIds(legacy, canonicalIds),
        likeSets: [],
        now: 1,
      },
      likeDeps({ client, readLikeSets: async () => [], signLikeSet }),
    );
    expect(result.published).toBe(true);
    // The published LikeSet carries both the requested like and the mapped
    // local row's canonical id folded from the legacy fallback.
    expect(signLikeSet.mock.calls[0]![0].liked_post_ids).toEqual([
      POST_A,
      POST_B,
    ]);
    expect(result.likeSet?.liked_post_ids).toContain(POST_B);
    // Pruning removes exactly the represented ids; the unmapped row stays.
    expect(pruneMigratedLikedIds(legacy, canonicalIds)).toEqual([
      'local-unmapped',
    ]);
  });

  it('prunes only ids represented by the fold-time map snapshot', () => {
    const foldTimeSnapshot = { 'local-42': POST_B };
    const legacy = ['local-42', 'local-99'];
    // An echo mapping for local-99 arrives while the publish is in flight.
    const mapAfterEcho = { ...foldTimeSnapshot, 'local-99': POST_C };
    // Pruning with the SAME snapshot as the fold keeps local-99 (it was never
    // folded into the LikeSet); re-reading the grown map would drop it.
    expect(pruneMigratedLikedIds(legacy, foldTimeSnapshot)).toEqual([
      'local-99',
    ]);
    expect(pruneMigratedLikedIds(legacy, mapAfterEcho)).toEqual([]);
  });
});

describe('publishTimelineReply (parent-signed, mocked)', () => {
  it('signs the reply with the parent canonical id and publishes it', async () => {
    const client = fakeClient();
    const signPost = jest.fn(
      async (_input: {
        created_at: number;
        handle: string;
        message: string;
        parent?: string | null;
        authorId: string | null;
      }) => signedPost({ parent: POST_A }),
    );
    const result = await publishTimelineReply(
      {
        parentCanonicalId: POST_A,
        message: '返信です',
        handle: '@self',
        createdAt: 4_000,
      },
      { client, fetchStatus: async () => unlocked, signPost },
    );
    expect(result.published).toBe(true);
    expect(signPost).toHaveBeenCalledTimes(1);
    const input = signPost.mock.calls[0]![0];
    expect(input.parent).toBe(POST_A);
    expect(input.message).toBe('返信です');
    expect(input.created_at).toBe(4_000);
    expect(input.authorId).toBe(SELF);
    expect(client.posts[0]).toEqual(signedPost({ parent: POST_A }));
  });

  it('queues the signed reply durably when no client instance exists', async () => {
    const queued: FreenetPost[] = [];
    const signPost = jest.fn(async () => signedPost());
    const result = await publishTimelineReply(
      {
        parentCanonicalId: POST_A,
        message: '返信です',
        handle: '@self',
        createdAt: 4_000,
      },
      {
        client: null,
        fetchStatus: async () => unlocked,
        signPost,
        queuePost: (post) => {
          queued.push(post);
          return true;
        },
      },
    );
    expect(result.published).toBe(false);
    expect(result.queued).toBe(true);
    expect(result.reason).toBe('queued');
    expect(queued).toHaveLength(1);
    expect(queued[0]?.parent).toBe(POST_A);
  });

  it('refuses a non-canonical parent and a locked identity without signing', async () => {
    const client = fakeClient();
    const signPost = jest.fn(async () => signedPost());
    const invalid = await publishTimelineReply(
      {
        parentCanonicalId: 'local-xyz',
        message: 'x',
        handle: '@self',
        createdAt: 1,
      },
      { client, fetchStatus: async () => unlocked, signPost },
    );
    expect(invalid).toEqual({
      signed: null,
      published: false,
      reason: 'invalid-parent',
    });
    const locked = await publishTimelineReply(
      {
        parentCanonicalId: POST_A,
        message: 'x',
        handle: '@self',
        createdAt: 1,
      },
      {
        client,
        fetchStatus: async () => ({ unlocked: false, authorId: null }),
        signPost,
      },
    );
    expect(locked.reason).toBe('no-identity');
    expect(signPost).not.toHaveBeenCalled();
  });
});

describe('migrateLegacyLikeSet', () => {
  it('unions canonical legacy ids with the contract set and counts dropped ids once', async () => {
    const client = fakeClient();
    const signLikeSet = jest.fn(
      async (input: { liked_post_ids: string[]; updated_at: number; version: number }) =>
        likeSet(SELF, input.version, input.liked_post_ids, input.updated_at),
    );
    const result = await migrateLegacyLikeSet(
      {
        legacyIds: [POST_A, 'seed-1', POST_A, 'seed-2'],
        likeSets: [],
        now: 20_000,
      },
      likeDeps({
        client,
        readLikeSets: async () => [likeSet(SELF, 2, [POST_B])],
        signLikeSet,
      }),
    );
    expect(result.migrated).toBe(true);
    // Distinct non-canonical ids only ('seed-1', 'seed-2'); duplicates ignored.
    expect(result.dropped).toBe(2);
    expect(signLikeSet.mock.calls[0]![0].liked_post_ids).toEqual([POST_A, POST_B]);
    expect(signLikeSet.mock.calls[0]![0].version).toBe(3);
    expect(client.likeSets).toHaveLength(1);
  });

  it('skips publishing when legacy ids are already in the LikeSet', async () => {
    const client = fakeClient();
    const signLikeSet = jest.fn(async () => likeSet(SELF, 1, []));
    const result = await migrateLegacyLikeSet(
      { legacyIds: [POST_A], likeSets: [], now: 1 },
      likeDeps({
        client,
        readLikeSets: async () => [likeSet(SELF, 2, [POST_A])],
        signLikeSet,
      }),
    );
    expect(result.migrated).toBe(true);
    expect(signLikeSet).not.toHaveBeenCalled();
    expect(client.likeSets).toHaveLength(0);
  });

  it('does not report migrated when no identity is unlocked', async () => {
    const result = await migrateLegacyLikeSet(
      { legacyIds: [POST_A], likeSets: [], now: 1 },
      likeDeps({
        fetchStatus: async () => ({ unlocked: false, authorId: null }),
        signLikeSet: async () => likeSet(SELF, 1, [POST_A]),
      }),
    );
    expect(result.migrated).toBe(false);
    expect(result.reason).toBe('no-identity');
  });
});

describe('derivePostLikeState (LikeSet is the source of truth)', () => {
  const base = {
    postId: POST_A,
    canonicalId: POST_A,
    selfAuthorId: SELF,
    legacyLikedIds: [] as string[],
    seedBaseline: 0,
  };

  it('prefers the v3 LikeSet over a stale person-box likes view', () => {
    // The box still says liked, but the contract LikeSet (newer truth) says
    // not liked: the LikeSet wins and the count does not include us.
    const stale = derivePostLikeState({
      ...base,
      winningLikeSets: [likeSet(SELF, 3, [])],
      bundleLikedPostIds: [POST_A],
    });
    expect(stale).toEqual({ liked: false, count: 0 });

    // Conversely, the box says not liked while the contract LikeSet has it.
    const fresh = derivePostLikeState({
      ...base,
      winningLikeSets: [likeSet(SELF, 4, [POST_A])],
      bundleLikedPostIds: [],
    });
    expect(fresh).toEqual({ liked: true, count: 1 });
  });

  it('uses the person-box view only when no own LikeSet exists', () => {
    const fromBox = derivePostLikeState({
      ...base,
      winningLikeSets: [],
      bundleLikedPostIds: [POST_A],
    });
    expect(fromBox).toEqual({ liked: true, count: 1 });
  });

  it('counts our own like once and other LikeSets + seeds + legacy consistently', () => {
    const state = derivePostLikeState({
      ...base,
      winningLikeSets: [
        likeSet(SELF, 2, [POST_A]),
        likeSet(PEER_A, 1, [POST_A]),
        likeSet(PEER_B, 1, [POST_A, POST_B]),
      ],
      bundleLikedPostIds: [POST_A],
      legacyLikedIds: [POST_A],
      seedBaseline: 5,
    });
    // 5 seeds + 2 other authors + 1 own = 8 (own is not double counted via
    // legacy/box).
    expect(state).toEqual({ liked: true, count: 8 });
  });
});

describe('publishTimelineLike no-change short-circuit', () => {
  it('still publishes when only a newer LOCAL cache matches the desired state', async () => {
    const client = fakeClient();
    const signLikeSet = jest.fn(
      async (input: { liked_post_ids: string[]; updated_at: number; version: number }) =>
        likeSet(SELF, input.version, input.liked_post_ids, input.updated_at),
    );
    // Contract has an older empty set; the local cache already says POST_A is
    // liked at version 5, but that value never reached the contract.
    const result = await publishTimelineLike(
      { postId: POST_A, liked: true, likeSets: [likeSet(SELF, 5, [POST_A])], now: 9_000 },
      likeDeps({
        client,
        readLikeSets: async () => [likeSet(SELF, 1, [])],
        signLikeSet,
      }),
    );
    expect(result.published).toBe(true);
    expect(signLikeSet).toHaveBeenCalledTimes(1);
    expect(signLikeSet.mock.calls[0]![0].liked_post_ids).toEqual([POST_A]);
    expect(signLikeSet.mock.calls[0]![0].version).toBe(6);
    expect(client.likeSets).toHaveLength(1);
  });

  it('skips signing only when the CONTRACT already matches the desired state', async () => {
    const client = fakeClient();
    const signLikeSet = jest.fn(async () => likeSet(SELF, 9, []));
    const result = await publishTimelineLike(
      { postId: POST_A, liked: true, likeSets: [], now: 1 },
      likeDeps({
        client,
        readLikeSets: async () => [likeSet(SELF, 2, [POST_A])],
        signLikeSet,
      }),
    );
    expect(result.published).toBe(true);
    expect(result.likeSet?.version).toBe(2);
    expect(signLikeSet).not.toHaveBeenCalled();
    expect(client.likeSets).toHaveLength(0);
  });
});

describe('migrateLegacyLikeSet failure return', () => {
  it('returns no likeSet when the publish failed (never adopt a failed value)', async () => {
    const result = await migrateLegacyLikeSet(
      { legacyIds: [POST_A], likeSets: [], now: 1 },
      likeDeps({
        client: null,
        readLikeSets: async () => [],
        signLikeSet: async (input) =>
          likeSet(SELF, input.version, input.liked_post_ids, input.updated_at),
      }),
    );
    expect(result.migrated).toBe(false);
    expect(result.likeSet).toBeNull();
    expect(result.reason).toBe('offline');
  });
});

describe('durable pending-like queue', () => {
  function memoryStorage() {
    const map = new Map<string, string>();
    return {
      map,
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    };
  }

  it('persists desired states, keeping the latest press per author+post', () => {
    const storage = memoryStorage();
    const store = createLocalStoragePendingLikeStore(storage);
    expect(store).not.toBeNull();
    expect(
      enqueuePendingFreenetLike(
        { postId: POST_A, liked: true, queuedAt: 1, authorId: SELF },
        store,
      ),
    ).toBe(true);
    expect(
      enqueuePendingFreenetLike(
        { postId: POST_B, liked: true, queuedAt: 2, authorId: SELF },
        store,
      ),
    ).toBe(true);
    // Re-toggle POST_A to unliked: the latest desired state replaces the old one.
    expect(
      enqueuePendingFreenetLike(
        { postId: POST_A, liked: false, queuedAt: 3, authorId: SELF },
        store,
      ),
    ).toBe(true);
    expect(store?.load()).toEqual([
      { postId: POST_B, liked: true, queuedAt: 2, authorId: SELF },
      { postId: POST_A, liked: false, queuedAt: 3, authorId: SELF },
    ]);
    expect(storage.map.has(FREENET_PENDING_LIKES_KEY)).toBe(true);
    expect(removePendingFreenetLike(POST_A, SELF, store)).toBe(true);
    expect(store?.load()).toEqual([
      { postId: POST_B, liked: true, queuedAt: 2, authorId: SELF },
    ]);
    // Non-canonical ids and missing authorId are rejected.
    expect(
      enqueuePendingFreenetLike(
        { postId: 'seed-1', liked: true, queuedAt: 1, authorId: SELF },
        store,
      ),
    ).toBe(false);
    expect(
      enqueuePendingFreenetLike(
        { postId: POST_A, liked: true, queuedAt: 1, authorId: '' },
        store,
      ),
    ).toBe(false);
  });

  it('quarantines a corrupt payload and recovers on the next enqueue', () => {
    const storage = memoryStorage();
    storage.map.set(FREENET_PENDING_LIKES_KEY, '{broken');
    const store = createLocalStoragePendingLikeStore(storage);
    expect(store?.load()).toEqual([]);
    // Enqueue must not silently no-op on a corrupt store.
    expect(
      enqueuePendingFreenetLike(
        { postId: POST_A, liked: true, queuedAt: 1, authorId: SELF },
        store,
      ),
    ).toBe(true);
    expect(store?.load()).toEqual([
      { postId: POST_A, liked: true, queuedAt: 1, authorId: SELF },
    ]);
    // The corrupt original is preserved in the pending-likes quarantine key.
    const quarantine = storage.map.get(FREENET_PENDING_LIKES_QUARANTINE_KEY);
    expect(quarantine).toContain('{broken');
  });

  it('quarantines legacy entries without authorId instead of dropping them silently', () => {
    const storage = memoryStorage();
    // Legacy v1 entry: valid postId/liked but no authorId.
    storage.map.set(
      FREENET_PENDING_LIKES_KEY,
      JSON.stringify([{ postId: POST_A, liked: true, queuedAt: 1 }]),
    );
    const store = createLocalStoragePendingLikeStore(storage);
    expect(store?.load()).toEqual([]);
    const quarantine = storage.map.get(FREENET_PENDING_LIKES_QUARANTINE_KEY);
    expect(quarantine).toContain(POST_A);
    // Recovery: a new valid entry saves normally and the legacy one stays in
    // the quarantine key.
    expect(
      enqueuePendingFreenetLike(
        { postId: POST_B, liked: true, queuedAt: 2, authorId: SELF },
        store,
      ),
    ).toBe(true);
    expect(store?.load()).toEqual([
      { postId: POST_B, liked: true, queuedAt: 2, authorId: SELF },
    ]);
    expect(storage.map.get(FREENET_PENDING_LIKES_QUARANTINE_KEY)).toContain(
      POST_A,
    );
  });

  it('flush publishes queued desired states and removes them only on success', async () => {
    const store = createLocalStoragePendingLikeStore(memoryStorage());
    enqueuePendingFreenetLike(
      { postId: POST_A, liked: true, queuedAt: 1, authorId: SELF },
      store,
    );
    enqueuePendingFreenetLike(
      { postId: POST_B, liked: true, queuedAt: 2, authorId: SELF },
      store,
    );

    // Offline: nothing is removed (no lost like).
    const offline = await flushPendingTimelineLikes(
      { likeSets: () => [], authorId: SELF },
      likeDeps({ client: null }),
      store,
    );
    expect(offline.flushed).toEqual([]);
    expect(offline.remaining).toBe(2);
    expect(offline.remainingForAuthor).toBe(2);
    expect(store?.load()).toHaveLength(2);

    // Online: each entry is published through the desired-state path.
    const client = fakeClient();
    const signLikeSet = jest.fn(
      async (input: { liked_post_ids: string[]; updated_at: number; version: number }) =>
        likeSet(SELF, input.version, input.liked_post_ids, input.updated_at),
    );
    const online = await flushPendingTimelineLikes(
      { likeSets: () => [], authorId: SELF },
      likeDeps({ client, readLikeSets: async () => [], signLikeSet }),
      store,
    );
    expect(online.flushed.map((entry) => entry.postId)).toEqual([POST_A, POST_B]);
    expect(online.remaining).toBe(0);
    expect(online.remainingForAuthor).toBe(0);
    expect(store?.load()).toEqual([]);
    // Both presses are in the last published LikeSet, in order.
    expect(online.likeSets.at(-1)?.liked_post_ids).toEqual([POST_A, POST_B]);
    expect(client.likeSets).toHaveLength(2);
  });

  it('preserves an entry appended while the flush is awaiting', async () => {
    const store = createLocalStoragePendingLikeStore(memoryStorage());
    enqueuePendingFreenetLike(
      { postId: POST_A, liked: true, queuedAt: 1, authorId: SELF },
      store,
    );
    const client = {
      likeSets: [] as FreenetLikeSet[],
      async publishLikeSet(set: FreenetLikeSet): Promise<boolean> {
        this.likeSets.push(set);
        // A new press arrives mid-publish; it must survive the flush's
        // read-modify-write removal of the processed entry.
        enqueuePendingFreenetLike(
          { postId: POST_B, liked: true, queuedAt: 99, authorId: SELF },
          store,
        );
        return true;
      },
    };
    const result = await flushPendingTimelineLikes(
      { likeSets: () => [], authorId: SELF },
      likeDeps({ client, readLikeSets: async () => [] }),
      store,
    );
    expect(result.flushed.map((entry) => entry.postId)).toEqual([POST_A]);
    expect(store?.load()).toEqual([
      { postId: POST_B, liked: true, queuedAt: 99, authorId: SELF },
    ]);
    expect(result.remaining).toBe(1);
    expect(result.remainingForAuthor).toBe(1);
  });

  it('keeps other identities entries untouched and never signs them', async () => {
    const store = createLocalStoragePendingLikeStore(memoryStorage());
    enqueuePendingFreenetLike(
      { postId: POST_A, liked: true, queuedAt: 1, authorId: 'identity-a' },
      store,
    );
    const signLikeSet = jest.fn(
      async (input: { liked_post_ids: string[]; updated_at: number; version: number }) =>
        likeSet(SELF, input.version, input.liked_post_ids, input.updated_at),
    );
    const client = fakeClient();
    // Running as a different identity: A's entry is kept and not published.
    const other = await flushPendingTimelineLikes(
      { likeSets: () => [], authorId: SELF },
      likeDeps({ client, readLikeSets: async () => [], signLikeSet }),
      store,
    );
    expect(other.flushed).toEqual([]);
    expect(other.remaining).toBe(1);
    expect(other.remainingForAuthor).toBe(0);
    expect(signLikeSet).not.toHaveBeenCalled();
    expect(client.likeSets).toHaveLength(0);
    expect(store?.load()).toHaveLength(1);

    // Running as identity-a signs and flushes its own entry only when the
    // current status matches that identity.
    const matching = await flushPendingTimelineLikes(
      { likeSets: () => [], authorId: 'identity-a' },
      likeDeps({
        client,
        fetchStatus: async () => ({ unlocked: true, authorId: 'identity-a' }),
        readLikeSets: async () => [],
        signLikeSet,
      }),
      store,
    );
    expect(matching.flushed.map((entry) => entry.postId)).toEqual([POST_A]);
    expect(store?.load()).toEqual([]);
  });

  it('does not publish when the active identity switched mid-flush', async () => {
    const store = createLocalStoragePendingLikeStore(memoryStorage());
    enqueuePendingFreenetLike(
      { postId: POST_A, liked: true, queuedAt: 1, authorId: SELF },
      store,
    );
    const signLikeSet = jest.fn(
      async (input: { liked_post_ids: string[]; updated_at: number; version: number }) =>
        likeSet(SELF, input.version, input.liked_post_ids, input.updated_at),
    );
    const client = fakeClient();
    // Queue says SELF, but the current identity is now someone else: the
    // guarded status read refuses to sign, entry stays queued.
    const result = await flushPendingTimelineLikes(
      { likeSets: () => [], authorId: SELF },
      likeDeps({
        client,
        fetchStatus: async () => ({ unlocked: true, authorId: 'identity-b' }),
        readLikeSets: async () => [],
        signLikeSet,
      }),
      store,
    );
    expect(result.flushed).toEqual([]);
    expect(result.remaining).toBe(1);
    expect(signLikeSet).not.toHaveBeenCalled();
    expect(client.likeSets).toHaveLength(0);
    expect(store?.load()).toHaveLength(1);
  });

  it('refuses to sign when the identity switches between GET and sign (TOCTOU)', async () => {
    const store = createLocalStoragePendingLikeStore(memoryStorage());
    enqueuePendingFreenetLike(
      { postId: POST_A, liked: true, queuedAt: 1, authorId: SELF },
      store,
    );
    const client = fakeClient();
    const signLikeSet = jest.fn(
      async (input: { liked_post_ids: string[]; updated_at: number; version: number }) =>
        likeSet(SELF, input.version, input.liked_post_ids, input.updated_at),
    );
    // First fetchStatus (publish start) matches SELF; the re-check right before
    // signing sees identity-b (switch during the GET).
    let statusCalls = 0;
    const result = await flushPendingTimelineLikes(
      { likeSets: () => [], authorId: SELF },
      likeDeps({
        client,
        fetchStatus: async () => {
          statusCalls += 1;
          return statusCalls === 1
            ? { unlocked: true, authorId: SELF }
            : { unlocked: true, authorId: 'identity-b' };
        },
        readLikeSets: async () => [],
        signLikeSet,
      }),
      store,
    );
    expect(signLikeSet).not.toHaveBeenCalled();
    expect(client.likeSets).toHaveLength(0);
    expect(result.flushed).toEqual([]);
    expect(result.remaining).toBe(1);
    expect(store?.load()).toHaveLength(1);
  });

  it('folds legacyIds symmetrically so an offline unlike clears a legacy like', async () => {
    const store = createLocalStoragePendingLikeStore(memoryStorage());
    enqueuePendingFreenetLike(
      { postId: POST_A, liked: false, queuedAt: 1, authorId: SELF },
      store,
    );
    const client = fakeClient();
    const signLikeSet = jest.fn(
      async (input: { liked_post_ids: string[]; updated_at: number; version: number }) =>
        likeSet(SELF, input.version, input.liked_post_ids, input.updated_at),
    );
    await flushPendingTimelineLikes(
      { likeSets: () => [], authorId: SELF, legacyIds: [POST_A, POST_C] },
      likeDeps({
        client,
        readLikeSets: async () => [likeSet(SELF, 1, [])],
        signLikeSet,
      }),
      store,
    );
    expect(signLikeSet.mock.calls[0]![0].liked_post_ids).toEqual([POST_C]);
  });
});

describe('remote reply mapping and thread merge', () => {
  const remotePost = (overrides: Partial<TimelinePost> = {}): TimelinePost => ({
    id: POST_B,
    authorName: 'Peer',
    authorHandle: '@peer',
    authorId: PEER_A,
    avatar: '/avatars/1.webp',
    message: '返信',
    createdAt: 2_000,
    parentId: POST_A,
    sig: SIG,
    pubkey: PUBKEY,
    ...overrides,
  });

  it('groups remote replies by parent and skips top-level posts', () => {
    const byParent = repliesByParent([
      remotePost(),
      remotePost({ id: POST_C, parentId: undefined, message: 'top-level' }),
    ]);
    expect(byParent.get(POST_A)).toHaveLength(1);
    expect(byParent.get(POST_A)?.[0]?.text).toBe('返信');
    expect(byParent.get(POST_A)?.[0]?.wireId).toBe(POST_B);
    expect(byParent.size).toBe(1);
  });

  it('dedupes the network echo of our own reply and enriches the local copy', () => {
    const local: TimelineComment = {
      id: 'reply-local',
      postId: POST_A,
      author: { name: 'Me', handle: '@me', avatar: '/a.webp' },
      text: '自分の返信',
      createdAt: 3_000,
    };
    const echo = repliesByParent([
      remotePost({
        id: POST_C,
        authorId: SELF,
        message: '自分の返信',
        createdAt: 3_000,
        parentId: POST_A,
      }),
    ]).get(POST_A) ?? [];
    const merged = mergeThreadComments([local], echo, {
      postId: POST_A,
      selfAuthorId: SELF,
    });
    expect(merged).toHaveLength(1);
    expect(merged[0]?.id).toBe('reply-local');
    expect(merged[0]?.wireId).toBe(POST_C);
    expect(merged[0]?.authorId).toBe(SELF);
  });

  it('keeps other devices replies and sorts oldest first', () => {
    const local: TimelineComment = {
      id: 'reply-local',
      postId: POST_A,
      author: { name: 'Me', handle: '@me', avatar: '/a.webp' },
      text: '自分の返信',
      createdAt: 5_000,
    };
    const remote = repliesByParent([
      remotePost({ id: POST_B, createdAt: 1_000, parentId: POST_A }),
    ]).get(POST_A) ?? [];
    const merged = mergeThreadComments([local], remote, {
      postId: POST_A,
      selfAuthorId: SELF,
    });
    expect(merged.map((comment) => comment.text)).toEqual(['返信', '自分の返信']);
  });
});

describe('like publish identity TOCTOU guard', () => {
  it('refuses to sign when the identity switched during the GET await', async () => {
    let calls = 0;
    const signLikeSet = jest.fn(async () =>
      likeSet(SELF, 1, [POST_A]),
    );
    const result = await publishTimelineLike(
      { postId: POST_A, liked: true, likeSets: [], now: 1 },
      likeDeps({
        fetchStatus: async () => {
          calls += 1;
          // First check: SELF unlocked; after the GET: another identity.
          return calls === 1
            ? { unlocked: true, authorId: SELF }
            : { unlocked: true, authorId: PEER_A };
        },
        readLikeSets: async () => [],
        signLikeSet,
      }),
    );
    expect(result).toEqual({
      likeSet: null,
      published: false,
      reason: 'identity-changed',
    });
    expect(signLikeSet).not.toHaveBeenCalled();
  });
});

describe('pending-like duplicate resolution', () => {
  it('keeps the newest queuedAt when the stored queue holds duplicates', async () => {
    const {
      createLocalStoragePendingLikeStore,
      FREENET_PENDING_LIKES_KEY,
    } = await import('@/features/timeline/freenet-timeline');
    const backing = new Map<string, string>();
    const storage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value);
      },
    };
    backing.set(
      FREENET_PENDING_LIKES_KEY,
      JSON.stringify([
        { postId: POST_A, liked: true, queuedAt: 1, authorId: SELF },
        { postId: POST_A, liked: false, queuedAt: 5, authorId: SELF },
        { postId: POST_A, liked: true, queuedAt: 3, authorId: SELF },
      ]),
    );
    const store = createLocalStoragePendingLikeStore(storage);
    expect(store?.load()).toEqual([
      { postId: POST_A, liked: false, queuedAt: 5, authorId: SELF },
    ]);
  });
});
