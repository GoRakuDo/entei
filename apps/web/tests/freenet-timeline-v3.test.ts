/**
 * Regression tests for the v3 timeline wiring helpers (replies + LikeSets):
 * LWW winner resolution, cross-device like aggregation, like/reply publish
 * functions (sign + publish mocked), legacy liked-id migration, and thread
 * reply merging. No real network or Tauri IPC is touched.
 */

import { describe, expect, it, jest } from 'bun:test';
import {
  countLikeSetsForPost,
  isPostLikedBy,
  mergeLikeSets,
  mergeThreadComments,
  migrateLegacyLikeSet,
  publishTimelineLike,
  publishTimelineReply,
  repliesForPost,
  resolveWinningLikeSets,
  toggleLikedId,
  type FreenetLikeSet,
  type FreenetPost,
  type TimelinePublishIdentity,
} from '@/features/timeline/freenet-timeline';
import type { TimelineComment, TimelinePost } from '@/features/timeline/timeline-store';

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

describe('LikeSet winner resolution (version-primary LWW)', () => {
  it('keeps the highest version per author even with an older updated_at', () => {
    const older = likeSet(PEER_A, 1, [POST_A], 9_999);
    const newer = likeSet(PEER_A, 2, [POST_B], 1_000);
    const winners = resolveWinningLikeSets([older, newer]);
    expect(winners).toEqual([newer]);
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

  it('aggregates like counts from other devices LikeSets', () => {
    const likes = [
      likeSet(PEER_A, 1, [POST_A, POST_B]),
      likeSet(PEER_B, 4, [POST_A]),
      likeSet(PEER_B, 3, [POST_C]),
    ];
    expect(countLikeSetsForPost(likes, POST_A)).toBe(2);
    expect(countLikeSetsForPost(likes, POST_B)).toBe(1);
    // PEER_B's version 3 is superseded by version 4.
    expect(countLikeSetsForPost(likes, POST_C)).toBe(0);
    expect(isPostLikedBy(likes, PEER_A, POST_A)).toBe(true);
    expect(isPostLikedBy(likes, PEER_B, POST_C)).toBe(false);
  });

  it('toggles a like id in canonical sorted order', () => {
    expect(toggleLikedId([], POST_B)).toEqual([POST_B]);
    expect(toggleLikedId([POST_B], POST_A)).toEqual([POST_A, POST_B]);
    expect(toggleLikedId([POST_A, POST_B], POST_A)).toEqual([POST_B]);
  });
});

describe('publishTimelineLike (sign + publish, mocked)', () => {
  it('toggles the post in the author LikeSet, signs the full list and publishes it', async () => {
    const client = fakeClient();
    const signLikeSet = jest.fn(
      async (input: { liked_post_ids: string[]; updated_at: number; version: number }) =>
        likeSet(SELF, input.version, input.liked_post_ids, input.updated_at, 'ef'.repeat(32)),
    );
    const result = await publishTimelineLike(
      { postId: POST_A, likeSets: [likeSet(SELF, 3, [POST_B])], now: 10_000 },
      { client, fetchStatus: async () => unlocked, signLikeSet },
    );
    expect(result.published).toBe(true);
    expect(signLikeSet).toHaveBeenCalledTimes(1);
    const signedInput = signLikeSet.mock.calls[0]![0];
    expect(signedInput.liked_post_ids).toEqual([POST_A, POST_B]);
    expect(signedInput.version).toBe(4);
    expect(signedInput.updated_at).toBe(10_000);
    expect(client.likeSets).toHaveLength(1);
    expect(client.likeSets[0]?.liked_post_ids).toEqual([POST_A, POST_B]);
    // Aggregating the published set reflects the press.
    expect(countLikeSetsForPost([result.likeSet!], POST_A)).toBe(1);
  });

  it('removes the id on unlike and never mutates the previous ordering', async () => {
    const client = fakeClient();
    const signLikeSet = jest.fn(
      async (input: { liked_post_ids: string[]; updated_at: number; version: number }) =>
        likeSet(SELF, input.version, input.liked_post_ids, input.updated_at),
    );
    const result = await publishTimelineLike(
      {
        postId: POST_A,
        likeSets: [likeSet(SELF, 1, [POST_A, POST_B])],
        now: 11_000,
      },
      { client, fetchStatus: async () => unlocked, signLikeSet },
    );
    expect(result.published).toBe(true);
    expect(signLikeSet.mock.calls[0]![0].liked_post_ids).toEqual([POST_B]);
    expect(signLikeSet.mock.calls[0]![0].version).toBe(2);
    expect(countLikeSetsForPost([result.likeSet!], POST_A)).toBe(0);
  });

  it('reports failure reasons and does not publish when signing/publishing cannot happen', async () => {
    const client = fakeClient();
    const signLikeSet = jest.fn(async () => likeSet(SELF, 1, [POST_A]));
    const locked = await publishTimelineLike(
      { postId: POST_A, likeSets: [], now: 1 },
      { client, fetchStatus: async () => ({ unlocked: false, authorId: null }), signLikeSet },
    );
    expect(locked).toEqual({ likeSet: null, published: false, reason: 'no-identity' });
    expect(signLikeSet).not.toHaveBeenCalled();

    const invalid = await publishTimelineLike(
      { postId: 'local-1', likeSets: [], now: 1 },
      { client, fetchStatus: async () => unlocked, signLikeSet },
    );
    expect(invalid.reason).toBe('invalid-id');

    const offline = await publishTimelineLike(
      { postId: POST_A, likeSets: [], now: 1 },
      { client: null, fetchStatus: async () => unlocked, signLikeSet },
    );
    expect(offline.published).toBe(false);
    expect(offline.reason).toBe('offline');

    const rejected = await publishTimelineLike(
      { postId: POST_A, likeSets: [], now: 1 },
      {
        client: { publishLikeSet: async () => false },
        fetchStatus: async () => unlocked,
        signLikeSet,
      },
    );
    expect(rejected.published).toBe(false);
    expect(rejected.reason).toBe('publish-failed');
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
  it('unions canonical legacy ids into the signed LikeSet and drops non-canonical ones', async () => {
    const client = fakeClient();
    const signLikeSet = jest.fn(
      async (input: { liked_post_ids: string[]; updated_at: number; version: number }) =>
        likeSet(SELF, input.version, input.liked_post_ids, input.updated_at),
    );
    const result = await migrateLegacyLikeSet(
      {
        legacyIds: [POST_A, 'seed-1', POST_A],
        likeSets: [likeSet(SELF, 2, [POST_B])],
        now: 20_000,
      },
      { client, fetchStatus: async () => unlocked, signLikeSet },
    );
    expect(result.migrated).toBe(true);
    expect(result.dropped).toBe(2);
    expect(signLikeSet.mock.calls[0]![0].liked_post_ids).toEqual([POST_A, POST_B]);
    expect(signLikeSet.mock.calls[0]![0].version).toBe(3);
    expect(client.likeSets).toHaveLength(1);
  });

  it('skips publishing when legacy ids are already in the LikeSet', async () => {
    const client = fakeClient();
    const signLikeSet = jest.fn(async () => likeSet(SELF, 1, []));
    const result = await migrateLegacyLikeSet(
      { legacyIds: [POST_A], likeSets: [likeSet(SELF, 2, [POST_A])], now: 1 },
      { client, fetchStatus: async () => unlocked, signLikeSet },
    );
    expect(result.migrated).toBe(true);
    expect(signLikeSet).not.toHaveBeenCalled();
    expect(client.likeSets).toHaveLength(0);
  });

  it('does not report migrated when no identity is unlocked', async () => {
    const result = await migrateLegacyLikeSet(
      { legacyIds: [POST_A], likeSets: [], now: 1 },
      {
        client: fakeClient(),
        fetchStatus: async () => ({ unlocked: false, authorId: null }),
        signLikeSet: async () => likeSet(SELF, 1, [POST_A]),
      },
    );
    expect(result.migrated).toBe(false);
    expect(result.reason).toBe('no-identity');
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

  it('matches replies by parent id or the local post canonical id', () => {
    const replies = repliesForPost([remotePost()], 'local-42', POST_A);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.text).toBe('返信');
    expect(replies[0]?.postId).toBe('local-42');
    expect(replies[0]?.wireId).toBe(POST_B);
    expect(repliesForPost([remotePost()], 'local-42', null)).toHaveLength(0);
  });

  it('dedupes the network echo of our own reply and enriches the local copy', () => {
    const local: TimelineComment = {
      id: 'reply-local',
      postId: POST_A,
      author: { name: 'Me', handle: '@me', avatar: '/a.webp' },
      text: '自分の返信',
      createdAt: 3_000,
    };
    const echo = repliesForPost(
      [
        remotePost({
          id: POST_C,
          authorId: SELF,
          message: '自分の返信',
          createdAt: 3_000,
          parentId: POST_A,
        }),
      ],
      POST_A,
    );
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
    const remote = repliesForPost(
      [remotePost({ id: POST_B, createdAt: 1_000, parentId: POST_A })],
      POST_A,
    );
    const merged = mergeThreadComments([local], remote, {
      postId: POST_A,
      selfAuthorId: SELF,
    });
    expect(merged.map((comment) => comment.text)).toEqual(['返信', '自分の返信']);
  });
});
