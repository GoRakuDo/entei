/**
 * Tests for the Freenet timeline transport (docs/FREENET_SOCIAL_TIMELINE.md §7).
 * Pure logic only: wire-state parsing, the wire ↔ feed shape conversion, and
 * the remote-post merge. No socket is opened here — the live E2E run against a
 * local node covers the transport itself.
 */

import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  DeltaUpdate,
  UpdateData,
  UpdateDataType,
  StateUpdate,
  type ResponseHandler,
} from '@freenetorg/freenet-stdlib';
import {
  FREENET_MAX_AUTHOR_BYTES,
  FREENET_MAX_HANDLE_BYTES,
  FREENET_MAX_LIKED_POST_ID_BYTES,
  FREENET_MAX_LIKES_PER_SET,
  FREENET_MAX_LIKE_SETS,
  FREENET_MAX_MESSAGE_BYTES,
  FREENET_MAX_PARENT_BYTES,
  FREENET_MAX_PUBKEY_HEX_BYTES,
  FREENET_MAX_SIG_HEX_BYTES,
  FREENET_PENDING_PUBLISHES_KEY,
  FREENET_REMOTE_AVATAR,
  FREENET_TIMELINE_CONNECT_TIMEOUT_MS,
  FREENET_TIMELINE_CONTRACT_ID,
  FREENET_TIMELINE_RECONNECT_BASE_MS,
  FREENET_TIMELINE_RECONNECT_MAX_MS,
  FREENET_TIMELINE_REFRESH_MS,
  FreenetTimelineClient,
  createLocalStoragePendingStore,
  extractUpdateBytes,
  freenetErrorReason,
  freenetPostToTimelinePost,
  freenetReconnectDelay,
  isCanonicalPostIdHex,
  mergeFeedPosts,
  mergeRemotePosts,
  parseFreenetState,
  parseFreenetTimelineState,
  parseFreenetTimelineStateDetailed,
  FREENET_PENDING_PUBLISHES_QUARANTINE_KEY,
  FREENET_PENDING_PUBLISHES_V1_KEY,
  parseSignedFreenetLikeSet,
  parseSignedFreenetPost,
  readPendingFreenetPublishes,
  resolveFreenetTimelineWsUrl,
  truncateUtf8,
  type FreenetConnection,
  type FreenetConnectionFactory,
  type FreenetConnectionStatus,
  type FreenetLikeSet,
  type FreenetPost,
} from '@/features/timeline/freenet-timeline';
import { getTraceRecent, resetTraceState } from '@/features/trace/trace-logger';
import {
  applyFreenetPublishOutcome,
  clearFreenetTransportStatus,
  readFreenetTransportStatus,
} from '@/features/timeline/freenet-transport-status';
import {
  TIMELINE_POST_MAX_BYTES,
  type TimelinePost,
} from '@/features/timeline/timeline-store';

/**
 * Read a `pub const NAME: usize = N;` out of the contract source. The timeline
 * budget IS the contract's number, so it is checked against the real file
 * rather than a second hard-coded copy that can drift unnoticed.
 */
function rustConstant(name: string): number {
  const source = readFileSync(
    new URL('../../../crates/entei-freenet-contract/src/lib.rs', import.meta.url),
    'utf8',
  );
  const match = new RegExp(`pub const ${name}: usize = (\\d+);`).exec(source);
  if (match === null) {
    throw new Error(`${name} not found in the contract source`);
  }
  return Number(match[1]);
}

/** Encode a JS string exactly as the node sends contract bytes. */
function encode(value: string): number[] {
  return Array.from(new TextEncoder().encode(value));
}

const post = (over: Partial<FreenetPost> = {}): FreenetPost => ({
  id: 'smoke-1',
  // `author` is the identity id (base58 key-set hash), not a display name.
  author: '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C',
  handle: '@yosia',
  message: 'Freenet実証テスト',
  created_at: 1_766_100_000_000,
  parent: null,
  comments_enabled: false,
  // Hex `VerifyingKeySet::to_bytes()` (76 chars for Ed25519) and
  // `SignatureSet::to_bytes()` (140 chars). The JS layer never verifies the
  // cryptography — it only checks shape and caps, exactly as the contract does.
  pubkey: 'aa'.repeat(38),
  sig: 'bb'.repeat(70),
  ...over,
});

const likeSet = (over: Partial<FreenetLikeSet> = {}): FreenetLikeSet => ({
  author: '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C',
  liked_post_ids: ['a'.repeat(64)],
  updated_at: 1_766_100_000_000,
  version: 1,
  pubkey: 'aa'.repeat(38),
  sig: 'bb'.repeat(70),
  ...over,
});

/** Wrap posts/likes in the v3 state envelope. */
const stateBytes = (posts: unknown[], likes: unknown[] = []): number[] =>
  encode(JSON.stringify({ posts, likes }));

describe('parseFreenetTimelineStateDetailed', () => {
  it('distinguishes truly empty bytes from unreadable/invalid bytes', () => {
    expect(parseFreenetTimelineStateDetailed(null).kind).toBe('empty');
    expect(parseFreenetTimelineStateDetailed(undefined).kind).toBe('empty');
    expect(parseFreenetTimelineStateDetailed([]).kind).toBe('empty');
    expect(parseFreenetTimelineStateDetailed(encode('  \u0000')).kind).toBe('empty');

    expect(parseFreenetTimelineStateDetailed(encode('{not json')).kind).toBe(
      'invalid',
    );
    expect(parseFreenetTimelineStateDetailed(encode('null')).kind).toBe('invalid');
    // Retired v2 bare array/object are invalid, not empty.
    expect(
      parseFreenetTimelineStateDetailed(encode(JSON.stringify([post()]))).kind,
    ).toBe('invalid');
    expect(
      parseFreenetTimelineStateDetailed(encode(JSON.stringify(post()))).kind,
    ).toBe('invalid');
    // An object with neither collection is not a v3 envelope either.
    expect(
      parseFreenetTimelineStateDetailed(encode(JSON.stringify({ x: 1 }))).kind,
    ).toBe('invalid');
  });

  it('returns ok with the parsed envelope for valid v3 bytes', () => {
    const result = parseFreenetTimelineStateDetailed(stateBytes([post()]));
    expect(result.kind).toBe('ok');
    expect(result.state.posts).toEqual([post()]);
  });
});

describe('parseFreenetState', () => {
  it('returns an empty list for the empty v3 contract state', () => {
    expect(parseFreenetState(stateBytes([]))).toEqual([]);
  });

  it('returns an empty list for missing bytes', () => {
    expect(parseFreenetState(null)).toEqual([]);
    expect(parseFreenetState(undefined)).toEqual([]);
    expect(parseFreenetState([])).toEqual([]);
  });

  it('parses posts out of the v3 state envelope', () => {
    expect(parseFreenetState(stateBytes([post()]))).toEqual([post()]);
  });

  it('parses multiple posts and keeps their order', () => {
    const state = [
      post({ id: 'smoke-2', message: 'JSからの投稿' }),
      post(),
    ];
    expect(parseFreenetState(stateBytes(state))).toEqual(state);
  });

  it('rejects the retired v2 bare array and bare post object', () => {
    // v2 stored a bare array of posts / sent a bare post delta. The v3 contract
    // rotates the key and only emits the object envelope.
    expect(parseFreenetState(encode(JSON.stringify([post()])))).toEqual([]);
    expect(parseFreenetState(encode(JSON.stringify(post())))).toEqual([]);
  });

  it('returns an empty list for broken JSON', () => {
    expect(parseFreenetState(encode('{not json'))).toEqual([]);
    expect(parseFreenetState(encode('null'))).toEqual([]);
    expect(parseFreenetState(encode('"a string"'))).toEqual([]);
  });

  it('strips the NUL padding some node payloads carry', () => {
    const padded = encode(`${JSON.stringify({ posts: [post()], likes: [] })}\u0000\u0000`);
    expect(parseFreenetState(padded)).toEqual([post()]);
  });

  it('drops only the posts with unusable fields', () => {
    const valid = post({ id: 'ok' });
    const state = [
      valid,
      { ...valid, id: '' },
      { ...valid, id: 'no-author', author: '' },
      { ...valid, id: 'no-message', message: '' },
      { ...valid, id: 'blank-message', message: '   ' },
      { ...valid, id: 'bad-time', created_at: 'nope' },
      { ...valid, id: 'null-time', created_at: null },
      null,
      'nope',
    ];
    expect(parseFreenetState(stateBytes(state))).toEqual([valid]);
  });

  it('rejects the pre-signature wire format (missing handle/pubkey/sig)', () => {
    const legacy = {
      id: 'smoke-1',
      author: '@yosia',
      message: 'old format',
      created_at: 1_766_100_000_000,
    };
    expect(parseFreenetState(stateBytes([legacy]))).toEqual([]);
    expect(
      parseFreenetState(stateBytes([{ ...post(), sig: '' }])),
    ).toEqual([]);
    expect(
      parseFreenetState(stateBytes([{ ...post(), pubkey: '' }])),
    ).toEqual([]);
    expect(
      parseFreenetState(stateBytes([{ ...post(), handle: '' }])),
    ).toEqual([]);
  });

  it('rejects a post that exceeds the contract byte caps instead of truncating it', () => {
    const overCap = [
      post({ id: 'long-message', message: 'あ'.repeat(FREENET_MAX_MESSAGE_BYTES / 3 + 1) }),
      post({ id: 'long-handle', handle: 'a'.repeat(FREENET_MAX_HANDLE_BYTES + 1) }),
      post({ id: 'long-author', author: 'a'.repeat(FREENET_MAX_AUTHOR_BYTES + 1) }),
      post({ id: 'long-pubkey', pubkey: 'aa'.repeat(FREENET_MAX_PUBKEY_HEX_BYTES / 2 + 1) }),
      post({ id: 'long-sig', sig: 'bb'.repeat(FREENET_MAX_SIG_HEX_BYTES / 2 + 1) }),
    ];
    expect(parseFreenetState(stateBytes(overCap))).toEqual([]);
  });

  it('rejects malformed pubkey/sig hex and keeps valid posts', () => {
    const good = post({ id: 'good' });
    const state = [
      good,
      post({ id: 'odd-hex', sig: 'abc' }),
      post({ id: 'upper-hex', pubkey: 'AA'.repeat(38) }),
      post({ id: 'not-hex', pubkey: 'zz'.repeat(38) }),
    ];
    expect(parseFreenetState(stateBytes(state))).toEqual([good]);
  });

  it('accepts a reply with a canonical parent id and maps parentId', () => {
    const parent = 'c'.repeat(64);
    const reply = post({ id: 'd'.repeat(64), parent, message: 'reply' });
    expect(parseFreenetState(stateBytes([reply]))).toEqual([reply]);
    expect(freenetPostToTimelinePost(reply).parentId).toBe(parent);
    // Top-level posts carry no parentId field.
    expect('parentId' in freenetPostToTimelinePost(post())).toBe(false);
  });

  it('rejects malformed reply parents and self-parents', () => {
    const bad = [
      post({ parent: 'not-a-post-id' }),
      post({ parent: 'A'.repeat(64) }),
      post({ parent: 'a'.repeat(63) }),
      post({ parent: 'a'.repeat(65) }),
      post({ id: 'e'.repeat(64), parent: 'e'.repeat(64) }),
    ];
    expect(parseFreenetState(stateBytes(bad))).toEqual([]);
    // An empty string is top-level, normalized to null.
    expect(parseFreenetState(stateBytes([post({ parent: '' })]))).toEqual([
      post({ parent: null }),
    ]);
  });

  it('parses the likes collection of the v3 state', () => {
    const parsed = parseFreenetTimelineState(stateBytes([post()], [likeSet()]));
    expect(parsed.posts).toEqual([post()]);
    expect(parsed.likes).toEqual([likeSet()]);
  });

  it('drops only invalid like sets', () => {
    const good = likeSet();
    const likes = [
      good,
      likeSet({ author: '' }),
      likeSet({ liked_post_ids: ['a'.repeat(64), 'a'.repeat(64)] }),
      likeSet({ liked_post_ids: ['b'.repeat(64), 'a'.repeat(64)] }),
      likeSet({ liked_post_ids: ['not-hex'] }),
      likeSet({ liked_post_ids: ['A'.repeat(64)] }),
      likeSet({ updated_at: Number.NaN }),
      likeSet({ version: -1 }),
      likeSet({ sig: '' }),
      null,
      'nope',
    ];
    expect(parseFreenetTimelineState(stateBytes([], likes)).likes).toEqual([good]);
  });

  it('rejects like sets over the entry cap and empty-string parents', () => {
    const tooMany = Array.from({ length: FREENET_MAX_LIKES_PER_SET + 1 }, (_, i) =>
      i.toString(16).padStart(64, '0'),
    );
    expect(parseFreenetTimelineState(stateBytes([], [likeSet({ liked_post_ids: tooMany })])).likes).toEqual([]);
    expect(parseSignedFreenetLikeSet(likeSet({ liked_post_ids: tooMany }))).toBeNull();
    expect(isCanonicalPostIdHex('a'.repeat(64))).toBe(true);
    expect(isCanonicalPostIdHex('a'.repeat(63))).toBe(false);
  });
});

describe('freenetPostToTimelinePost', () => {
  it('maps the wire fields onto the feed post', () => {
    const converted = freenetPostToTimelinePost(post());
    expect(converted).toEqual({
      id: 'smoke-1',
      // The display name now comes from the signed `handle`, not `author`.
      authorName: '@yosia',
      authorHandle: '@yosia',
      // The signing identity id travels with the post so `mergeFeedPosts` can
      // tell our own echo from someone else's identical text.
      authorId: post().author,
      avatar: FREENET_REMOTE_AVATAR,
      message: 'Freenet実証テスト',
      createdAt: 1_766_100_000_000,
      commentsEnabled: false,
      wireHandle: '@yosia',
      sig: post().sig,
      pubkey: post().pubkey,
    });
  });

  it('never uses the author id as the display name', () => {
    const converted = freenetPostToTimelinePost(
      post({ author: '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C', handle: '@kitsune_a9k2' }),
    );
    expect(converted.authorName).toBe('@kitsune_a9k2');
    expect(converted.authorHandle).toBe('@kitsune_a9k2');
    expect(converted.authorName).not.toBe(post().author);
  });

  it('uses the signed handle verbatim (the @ is not doubled)', () => {
    // The composer derives `@slug` before signing, so the wire handle already
    // carries the `@`; re-deriving it would render `@@slug`.
    const converted = freenetPostToTimelinePost(post({ handle: '@yosia' }));
    expect(converted.authorHandle).toBe('@yosia');
    // A handle stored without the marker still renders as one.
    expect(freenetPostToTimelinePost(post({ handle: 'yosia' })).authorHandle).toBe('@yosia');
  });

  it('defaults the avatar to the bundled set', () => {
    expect(freenetPostToTimelinePost(post()).avatar).toBe('/avatars/1.webp');
  });
});

describe('parseSignedFreenetPost (the wire post Rust sign command returns)', () => {
  it('accepts a fully signed post and keeps the message verbatim', () => {
    const signed = post({ message: '  はじめまして！  ' });
    expect(parseSignedFreenetPost(signed)).toEqual(signed);
  });

  it('returns null for anything that is not a complete signed post', () => {
    expect(parseSignedFreenetPost(null)).toBeNull();
    expect(parseSignedFreenetPost('nope')).toBeNull();
    expect(parseSignedFreenetPost({ id: 'x' })).toBeNull();
    const signed = post();
    for (const field of ['id', 'author', 'handle', 'message', 'pubkey', 'sig'] as const) {
      expect(parseSignedFreenetPost({ ...signed, [field]: '' })).toBeNull();
    }
    expect(parseSignedFreenetPost({ ...signed, created_at: Number.NaN })).toBeNull();
  });
});

describe('mergeRemotePosts', () => {
  it('breaks same-id ties by handle/sig in the contract order (deterministic)', () => {
    const base: TimelinePost = {
      id: 'same-id',
      authorName: '@aaa',
      authorHandle: '@aaa',
      authorId: 'AUTHOR_ID',
      avatar: FREENET_REMOTE_AVATAR,
      message: 'same body',
      createdAt: 1_766_100_000_000,
      sig: '11'.repeat(70),
      pubkey: 'aa'.repeat(38),
    };
    const higher: TimelinePost = {
      ...base,
      authorName: '@zzz',
      authorHandle: '@zzz',
      sig: '22'.repeat(70),
    };
    const forward = mergeRemotePosts([base], [higher]);
    const backward = mergeRemotePosts([higher], [base]);
    expect(forward).toEqual(backward);
    expect(forward).toHaveLength(1);
    // Higher handle wins the tie-break, matching the contract's total order.
    expect(forward[0]?.authorHandle).toBe('@zzz');
  });

  it('compares the identity id (authorId), not the display handle, first', () => {
    // Same id, time and message, different identity ids: the contract's
    // `(created_at, author, ...)` order must pick the greater identity id even
    // if its display handle is lexicographically smaller.
    const lowId: TimelinePost = {
      id: 'same-id',
      authorName: '@zzz',
      authorHandle: '@zzz',
      authorId: 'AAA',
      avatar: FREENET_REMOTE_AVATAR,
      message: 'same body',
      createdAt: 1_766_100_000_000,
      sig: '11'.repeat(70),
      pubkey: 'aa'.repeat(38),
    };
    const highId: TimelinePost = {
      ...lowId,
      authorName: '@aaa',
      authorHandle: '@aaa',
      authorId: 'ZZZ',
    };
    const merged = mergeRemotePosts([lowId], [highId]);
    expect(merged[0]?.authorId).toBe('ZZZ');
  });

  it('compares the RAW wire handle, not the @-normalized display handle', () => {
    // Raw wire handles: 'a' (0x61) > '@b' (0x40), so the contract picks 'a'.
    // After display normalization they become '@a' < '@b', which would pick the
    // WRONG winner if postWins compared authorHandle instead of wireHandle.
    const rawA = freenetPostToTimelinePost(
      post({ id: 'same-id', handle: 'a', message: 'same body', sig: '11'.repeat(70) }),
    );
    const rawAtB = freenetPostToTimelinePost(
      post({ id: 'same-id', handle: '@b', message: 'same body', sig: '22'.repeat(70) }),
    );
    expect(rawA.authorHandle).toBe('@a');
    expect(rawAtB.authorHandle).toBe('@b');
    const forward = mergeRemotePosts([rawA], [rawAtB]);
    const backward = mergeRemotePosts([rawAtB], [rawA]);
    expect(forward).toEqual(backward);
    expect(forward).toHaveLength(1);
    expect(forward[0]?.wireHandle).toBe('a');
  });
  const base: TimelinePost[] = [
    {
      id: 'a',
      authorName: 'A',
      authorHandle: '@a',
      avatar: '/avatars/1.webp',
      message: 'base a',
      createdAt: 2_000,
    },
  ];
  const remote: TimelinePost[] = [
    {
      id: 'a',
      authorName: 'A',
      authorHandle: '@a',
      avatar: '/avatars/1.webp',
      message: 'remote a (older copy)',
      createdAt: 1_000,
    },
  ];

  it('keeps the newer copy on an id clash (the contract winner rule)', () => {
    const merged = mergeRemotePosts(base, remote);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.message).toBe('base a');
  });

  it('applies the contract total order on an id clash, not arrival order', () => {
    // Same id, same created_at: the winner is decided by `(author, message)`, so
    // merging base→remote and remote→base must reach the SAME record, exactly as
    // every replica converges on the same winner.
    const low: TimelinePost = {
      id: 'tie',
      authorName: 'A',
      authorHandle: '@a',
      avatar: '/avatars/1.webp',
      message: 'zzz',
      createdAt: 5_000,
    };
    const high: TimelinePost = { ...low, authorHandle: '@b' };
    expect(mergeRemotePosts([low], [high])[0]).toEqual(high);
    expect(mergeRemotePosts([high], [low])[0]).toEqual(high);

    const m1: TimelinePost = { ...low, authorHandle: '@b', message: 'aaa' };
    const m2: TimelinePost = { ...low, authorHandle: '@b', message: 'bbb' };
    expect(mergeRemotePosts([m1], [m2])[0]?.message).toBe('bbb');
    expect(mergeRemotePosts([m2], [m1])[0]?.message).toBe('bbb');
  });

  it('adds new remote posts and sorts newest first', () => {
    const newer: TimelinePost = {
      id: 'b',
      authorName: 'B',
      authorHandle: '@b',
      avatar: '/avatars/1.webp',
      message: 'remote b',
      createdAt: 3_000,
    };
    const merged = mergeRemotePosts(base, [newer, remote[0] as TimelinePost]);
    expect(merged.map((item) => item.id)).toEqual(['b', 'a']);
  });

  it('dedupes repeated notifications (the same post twice)', () => {
    const once = mergeRemotePosts([], remote);
    const twice = mergeRemotePosts(once, remote);
    expect(twice).toHaveLength(1);
    expect(twice[0]?.id).toBe('a');
  });

  it('is idempotent and order-independent (contract convergence laws)', () => {
    const other: TimelinePost = {
      id: 'c',
      authorName: 'C',
      authorHandle: '@c',
      avatar: '/avatars/1.webp',
      message: 'remote c',
      createdAt: 1_500,
    };
    const forward = mergeRemotePosts([], [...base, ...remote, other]);
    const backward = mergeRemotePosts([], [...remote, other, ...base]);
    expect(forward).toEqual(backward);
    expect(mergeRemotePosts(forward, forward)).toEqual(forward);
  });
});

describe('mergeFeedPosts', () => {
  // The bug this pins: a post written HERE comes back over the network as its
  // wire form (display name = derived handle, default avatar). If the remote
  // copy wins the id clash, the reader's own post is silently rewritten to
  // `@yosia` + `/avatars/1.webp` the moment the 60 s re-GET returns it.
  it('keeps the local rendering when the same post arrives over the network', () => {
    const local: TimelinePost = {
      id: 'local-1',
      authorName: 'Yosia',
      authorHandle: '@yosia',
      avatar: '/avatars/4.webp',
      message: 'ローカルの投稿',
      createdAt: Date.now(),
    };
    // The wire copy carries the same content under the SAME id here (a
    // hand-built remote) so this exercises the `local wins` id clash path.
    const remote = [
      freenetPostToTimelinePost(
        post({
          id: 'local-1',
          handle: local.authorHandle,
          message: local.message,
          created_at: local.createdAt,
        }),
      ),
    ];
    // The wire round-trip really does lose the display name and avatar.
    expect(remote[0]?.authorName).toBe('@yosia');
    expect(remote[0]?.avatar).toBe(FREENET_REMOTE_AVATAR);

    const merged = mergeFeedPosts([local], remote);
    const mine = merged.find((item) => item.id === 'local-1');
    expect(mine?.authorName).toBe('Yosia');
    expect(mine?.avatar).toBe('/avatars/4.webp');
  });

  const MY_ID = 'myIdentityIdBase58xxxxxxxxxxxxxxxxxxxxxxxxxxx';
  const OTHER_ID = 'otherIdentityIdBase58xxxxxxxxxxxxxxxxxxxxxxxx';

  /** The wire id is `blake3(author ‖ created_at_be ‖ message)`, so our own
   *  post echoing back has a DIFFERENT id than the local SQLite row. */
  function wireEchoOf(local: TimelinePost): TimelinePost {
    return freenetPostToTimelinePost(
      post({
        id: 'c'.repeat(64),
        author: local.authorId ?? MY_ID,
        handle: local.authorHandle,
        message: local.message,
        created_at: local.createdAt,
      }),
    );
  }

  it('does not duplicate our own post when the network echo has a different id', () => {
    const local: TimelinePost = {
      id: 'local-1',
      authorName: 'Yosia',
      authorHandle: '@yosia',
      authorId: MY_ID,
      avatar: '/avatars/4.webp',
      message: '自分の投稿',
      createdAt: 1_700_000_000_000,
    };
    const merged = mergeFeedPosts([local], [wireEchoOf(local)]);
    const mine = merged.filter((item) => item.message === '自分の投稿');
    expect(mine).toHaveLength(1);
    expect(mine[0]?.id).toBe('local-1');
  });

  // After a restart the local row read back from storage has no `authorId`
  // (it is only tagged in memory at publish time), but the device still knows
  // its own identity — so the echo must still be recognised, or every own post
  // would appear twice on every launch.
  it('recognises our own echo after a restart, from the device identity', () => {
    const localFromStorage: TimelinePost = {
      id: 'local-1',
      authorName: 'Yosia',
      authorHandle: '@yosia',
      avatar: '/avatars/4.webp',
      message: '再起動後の投稿',
      createdAt: 1_700_000_000_000,
    };
    const echo = freenetPostToTimelinePost(
      post({
        id: 'c'.repeat(64),
        author: MY_ID,
        handle: '@yosia',
        message: '再起動後の投稿',
        created_at: 1_700_000_000_000,
      }),
    );
    const count = (posts: TimelinePost[]) =>
      posts.filter((item) => item.message === '再起動後の投稿').length;
    expect(count(mergeFeedPosts([localFromStorage], [echo]))).toBe(2);
    expect(
      count(mergeFeedPosts([localFromStorage], [echo], { selfAuthorId: MY_ID })),
    ).toBe(1);
    // Without knowing our identity the remote copy is kept (it is a real post
    // by someone), never silently dropped.
    expect(
      count(mergeFeedPosts([localFromStorage], [echo], { selfAuthorId: null })),
    ).toBe(2);
  });

  // The echo check must key on the SIGNING IDENTITY, not on the display fields.
  // `handle` is self-declared, so a different person may legitimately post the
  // same text at the same millisecond under the same handle; keying on
  // `(createdAt, handle, message)` would silently swallow their post as "mine".
  it('keeps another identity\u2019s post even when ms, handle and text all match', () => {
    const local: TimelinePost = {
      id: 'local-1',
      authorName: 'Yosia',
      authorHandle: '@yosia',
      authorId: MY_ID,
      avatar: '/avatars/4.webp',
      message: '同じ文面',
      createdAt: 1_700_000_000_000,
    };
    const impostor = freenetPostToTimelinePost(
      post({
        id: 'e'.repeat(64),
        author: OTHER_ID,
        handle: '@yosia',
        message: '同じ文面',
        created_at: 1_700_000_000_000,
      }),
    );
    const count = (posts: TimelinePost[]) =>
      posts.filter((item) => item.message === '同じ文面').length;
    // Both with the local row tagged and with only the device identity known.
    expect(count(mergeFeedPosts([local], [impostor]))).toBe(2);
    expect(count(mergeFeedPosts([local], [impostor], { selfAuthorId: MY_ID }))).toBe(2);
  });

  it('never treats a local post without an identity id as the source of an echo', () => {
    // Browser-mode / pre-identity rows carry no `authorId`; suppressing their
    // remote twins would hide a real post.
    const local: TimelinePost = {
      id: 'local-1',
      authorName: 'Yosia',
      authorHandle: '@yosia',
      avatar: '/avatars/4.webp',
      message: '文面',
      createdAt: 1_700_000_000_000,
    };
    const remote = [
      freenetPostToTimelinePost(
        post({
          id: 'f'.repeat(64),
          author: MY_ID,
          handle: '@yosia',
          message: '文面',
          created_at: 1_700_000_000_000,
        }),
      ),
    ];
    expect(mergeFeedPosts([local], remote).filter((item) => item.message === '文面')).toHaveLength(2);
  });

  it('still shows another author\u2019s post that shares a timestamp and message', () => {
    const local: TimelinePost = {
      id: 'local-1',
      authorName: 'Yosia',
      authorHandle: '@yosia',
      avatar: '/avatars/4.webp',
      message: '同じ文面',
      createdAt: 1_700_000_000_000,
    };
    const fromSomeoneElse = freenetPostToTimelinePost(
      post({
        id: 'd'.repeat(64),
        handle: '@kitsune_a9k2',
        message: '同じ文面',
        created_at: 1_700_000_000_000,
      }),
    );
    const merged = mergeFeedPosts([local], [fromSomeoneElse]);
    expect(merged.filter((item) => item.message === '同じ文面')).toHaveLength(2);
  });

  it('still shows posts that only exist on the network', () => {
    const remote = [
      freenetPostToTimelinePost(
        post({ id: 'remote-1', handle: '@someone', message: 'from the network' }),
      ),
    ];
    const merged = mergeFeedPosts([], remote);
    expect(merged.map((item) => item.id)).toContain('remote-1');
    expect(merged.find((item) => item.id === 'remote-1')?.authorName).toBe('@someone');
  });

  it('sorts the union newest first', () => {
    const older: TimelinePost = {
      id: 'older',
      authorName: 'A',
      authorHandle: '@a',
      avatar: FREENET_REMOTE_AVATAR,
      message: 'older',
      createdAt: 1_000,
    };
    const newer: TimelinePost = { ...older, id: 'newer', createdAt: 9_000 };
    const merged = mergeFeedPosts([older], [newer]);
    // The seeds are part of the feed, so assert the RELATIVE order of the two
    // posts under test rather than the whole id list.
    expect(merged.findIndex((item) => item.id === 'newer')).toBeLessThan(
      merged.findIndex((item) => item.id === 'older'),
    );
    for (let index = 1; index < merged.length; index += 1) {
      expect(merged[index - 1]?.createdAt).toBeGreaterThanOrEqual(
        merged[index]?.createdAt ?? 0,
      );
    }
  });
});

describe('truncateUtf8', () => {
  it('leaves short text untouched', () => {
    expect(truncateUtf8('hello', 10)).toBe('hello');
    expect(truncateUtf8('hello', 5)).toBe('hello');
  });

  it('counts UTF-8 bytes, not characters', () => {
    // 3 bytes each, so only 3 fit in a 10-byte budget.
    expect(truncateUtf8('ああああ', 10)).toBe('あああ');
    expect(new TextEncoder().encode(truncateUtf8('ああああ', 10)).length).toBe(9);
  });

  it('never splits a code point', () => {
    // An emoji is 4 UTF-8 bytes: a 5-byte budget keeps one, not half of the next.
    expect(truncateUtf8('😀😀', 5)).toBe('😀');
    expect(truncateUtf8('😀😀', 7)).toBe('😀');
  });
});

describe('extractUpdateBytes', () => {
  it('reads a delta update', () => {
    const bytes = encode(JSON.stringify(post()));
    const update = new UpdateData(
      UpdateDataType.DeltaUpdate,
      new DeltaUpdate(bytes),
    );
    expect(extractUpdateBytes(update)).toEqual({ bytes, kind: 'delta' });
  });

  it('reads a full state update', () => {
    const bytes = encode(JSON.stringify([post()]));
    const update = new UpdateData(
      UpdateDataType.StateUpdate,
      new StateUpdate(bytes),
    );
    expect(extractUpdateBytes(update)).toEqual({ bytes, kind: 'state' });
  });

  it('ignores union members the timeline contract never emits', () => {
    const update = new UpdateData(UpdateDataType.NONE, null);
    expect(extractUpdateBytes(update)).toBeNull();
  });
});

describe('constants', () => {
  it('pins the published contract instance id', () => {
    // Rotated with the rebuilt v3 contract WASM (default shard, empty
    // parameters): a code change rotates the key (docs §6.4, §10.15). The old
    // keys were `E9wbp7DrGjqxeGpz1VkkWxbe6C6etdTUqAxiCYeQ9mHu`,
    // `2CPEvAEPAWFLcwFEyFynbLZB741qSPnUUugjghXbQLby`,
    // `97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C`,
    // `CLjrNoEsQjCZTwnxDVk8iArfBhCCxxP4yXW9ydUEQbPi` and
    // `E6ZhdbNVqbiRHgV77hxgo8jS49WNNB7SCQ147P9mXyoJ`; all are retired.
    expect(FREENET_TIMELINE_CONTRACT_ID).toBe(
      'AA18pHL1JrKqnX33t1ttrv8ZKUHgW3CdmJE5iaBjxiN6',
    );
  });

  it('matches the contract byte caps', () => {
    // Duplicated in Rust (`MAX_MESSAGE_BYTES` / `MAX_AUTHOR_BYTES` / ...); a
    // drift here means the client accepts posts the network rejects.
    expect(FREENET_MAX_MESSAGE_BYTES).toBe(360);
    expect(FREENET_MAX_AUTHOR_BYTES).toBe(64);
    expect(FREENET_MAX_HANDLE_BYTES).toBe(64);
    expect(FREENET_MAX_PUBKEY_HEX_BYTES).toBe(128);
    expect(FREENET_MAX_SIG_HEX_BYTES).toBe(512);
    expect(FREENET_MAX_PARENT_BYTES).toBe(64);
    expect(FREENET_MAX_LIKES_PER_SET).toBe(200);
    expect(FREENET_MAX_LIKE_SETS).toBe(200);
    expect(FREENET_MAX_LIKED_POST_ID_BYTES).toBe(64);
  });

  it('matches the caps the contract source actually declares', () => {
    // Read the Rust constant instead of trusting a copied number: the composer
    // budget IS this cap (`TIMELINE_POST_MAX_BYTES`), so a change on the Rust
    // side has to break this test rather than silently start truncating posts.
    expect(FREENET_MAX_MESSAGE_BYTES).toBe(rustConstant('MAX_MESSAGE_BYTES'));
    expect(FREENET_MAX_AUTHOR_BYTES).toBe(rustConstant('MAX_AUTHOR_BYTES'));
    expect(FREENET_MAX_HANDLE_BYTES).toBe(rustConstant('MAX_HANDLE_BYTES'));
    expect(FREENET_MAX_PUBKEY_HEX_BYTES).toBe(rustConstant('MAX_PUBKEY_HEX_BYTES'));
    expect(FREENET_MAX_SIG_HEX_BYTES).toBe(rustConstant('MAX_SIG_HEX_BYTES'));
    expect(FREENET_MAX_PARENT_BYTES).toBe(rustConstant('MAX_PARENT_BYTES'));
    expect(FREENET_MAX_LIKES_PER_SET).toBe(rustConstant('MAX_LIKES_PER_SET'));
    expect(FREENET_MAX_LIKE_SETS).toBe(rustConstant('MAX_LIKE_SETS'));
    expect(FREENET_MAX_LIKED_POST_ID_BYTES).toBe(rustConstant('MAX_LIKED_POST_ID_BYTES'));
    expect(TIMELINE_POST_MAX_BYTES).toBe(FREENET_MAX_MESSAGE_BYTES);
  });

  it('points at the local node command endpoint by default', () => {
    expect(resolveFreenetTimelineWsUrl()).toContain('/v1/contract/command');
  });
});

/* ------------------------------------------------------------------------ */
/* Reconnect backoff                                                         */
/* ------------------------------------------------------------------------ */

describe('freenetReconnectDelay', () => {
  /** Jitter is a test nuisance here: pin it to zero so the schedule is exact. */
  const noJitter = () => 0;

  it('doubles from 1 s and stops at the 2 m 30 s ceiling', () => {
    const delays = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((attempt) =>
      freenetReconnectDelay(attempt, noJitter),
    );
    expect(delays).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 150_000,
      150_000,
    ]);
    expect(FREENET_TIMELINE_RECONNECT_MAX_MS).toBe(150_000);
  });

  it('never decreases and never leaves the [1 s, 30 s] band', () => {
    for (const sample of [0, 0.25, 0.5, 0.75, 1]) {
      const random = () => sample;
      let previous = 0;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const delay = freenetReconnectDelay(attempt, random);
        expect(delay).toBeGreaterThanOrEqual(previous);
        expect(delay).toBeGreaterThanOrEqual(FREENET_TIMELINE_RECONNECT_BASE_MS);
        expect(delay).toBeLessThanOrEqual(FREENET_TIMELINE_RECONNECT_MAX_MS);
        previous = delay;
      }
    }
  });

  it('adds jitter upward only, and still respects the ceiling', () => {
    expect(freenetReconnectDelay(0, () => 1)).toBe(1_200);
    expect(freenetReconnectDelay(9, () => 1)).toBe(
      FREENET_TIMELINE_RECONNECT_MAX_MS,
    );
  });

  it('treats a nonsense attempt index as the first attempt', () => {
    expect(freenetReconnectDelay(-3, noJitter)).toBe(1_000);
    expect(freenetReconnectDelay(Number.NaN, noJitter)).toBe(1_000);
    expect(freenetReconnectDelay(Number.POSITIVE_INFINITY, noJitter)).toBe(1_000);
  });
});

/* ------------------------------------------------------------------------ */
/* Reconnect loop (scripted node, fake timers)                                */
/* ------------------------------------------------------------------------ */

interface ScriptedSocket {
  handler: ResponseHandler;
  getCalls: number;
  subscribeCalls: number;
  updateCalls: number;
  closed: boolean;
}

/**
 * A scripted local node. Every connection attempt is a fresh socket, and the
 * first `failAttempts` of them answer with CLOSE instead of OPEN — exactly what
 * a node that has not finished starting does (it PUTs the contract before it
 * listens, which on a cold Android start can outlast the connect timeout).
 */
function scriptedNode(options: {
  failAttempts?: number;
  failUpdates?: number;
  failSubscribes?: number;
  posts?: FreenetPost[];
  likes?: FreenetLikeSet[];
  /** Override the raw GET response text (for corrupt/invalid-state tests). */
  rawState?: string;
} = {}) {
  const sockets: ScriptedSocket[] = [];
  const posts = [...(options.posts ?? [])];
  const likes = [...(options.likes ?? [])];
  const failAttempts = options.failAttempts ?? 0;
  let updatesToFail = options.failUpdates ?? 0;
  let subscribesToFail = options.failSubscribes ?? 0;
  const factory: FreenetConnectionFactory = (_url, handler) => {
    const socket: ScriptedSocket = {
      handler,
      getCalls: 0,
      subscribeCalls: 0,
      updateCalls: 0,
      closed: false,
    };
    sockets.push(socket);
    // OPEN/CLOSE is delivered right here: the client arms its settle hook
    // before it builds the socket, so a synchronous answer is legal (and keeps
    // the test free of an extra timer hop).
    if (sockets.length > failAttempts) handler.onOpen();
    else handler.onClose?.(1006, 'node is not listening yet');
    return {
      get: async () => {
        socket.getCalls += 1;
        return {
          state:
            options.rawState !== undefined
              ? encode(options.rawState)
              : encode(JSON.stringify({ posts, likes })),
        };
      },
      subscribe: async () => {
        socket.subscribeCalls += 1;
        if (subscribesToFail > 0) {
          subscribesToFail -= 1;
          throw new Error('contract CLjr not found after exhaustive search');
        }
      },
      update: async (request: unknown) => {
        socket.updateCalls += 1;
        if (updatesToFail > 0) {
          updatesToFail -= 1;
          throw new Error('contract rejected delta');
        }
        // Mirror the v3 contract: a delta is the `{ posts, likes }` envelope,
        // posts merged by id, like sets LWW per author by (updated_at, version).
        // `UpdateT` stores the UpdateData in `data` (`update` is not a field).
        const delta = (
          request as { data?: { updateData?: { delta?: number[] } } }
        ).data?.updateData?.delta;
        if (Array.isArray(delta)) {
          const payload = JSON.parse(
            new TextDecoder().decode(Uint8Array.from(delta)),
          ) as { posts?: FreenetPost[]; likes?: FreenetLikeSet[] };
          for (const post of payload.posts ?? []) {
            if (!posts.some((item) => item.id === post.id)) posts.push(post);
          }
          for (const incoming of payload.likes ?? []) {
            const index = likes.findIndex((item) => item.author === incoming.author);
            if (index === -1) {
              likes.push(incoming);
            } else {
              const current = likes[index] as FreenetLikeSet;
              const newer =
                incoming.version > current.version ||
                (incoming.version === current.version &&
                  incoming.updated_at >= current.updated_at);
              if (newer) likes[index] = incoming;
            }
          }
        }
        return { summary: [] };
      },
      disconnect: async () => {
        socket.closed = true;
      },
    } as unknown as FreenetConnection;
  };
  return { sockets, posts, likes, factory };
}

/** A stand-in for `window` so the wake listeners can be observed and fired. */
function fakeWindowListeners(): {
  listeners: Map<string, () => void>;
  restore: () => void;
} {
  const listeners = new Map<string, () => void>();
  const globals = globalThis as { window?: unknown };
  const original = globals.window;
  globals.window = {
    addEventListener: (type: string, listener: () => void) => {
      listeners.set(type, listener);
    },
    removeEventListener: (type: string, listener: () => void) => {
      if (listeners.get(type) === listener) listeners.delete(type);
    },
  };
  return { listeners, restore: () => { globals.window = original; } };
}

/** Drain the client's microtask chain (open → subscribe → get → emit). */
async function flush(times = 20): Promise<void> {
  for (let tick = 0; tick < times; tick += 1) await Promise.resolve();
}

describe('FreenetTimelineClient — reconnect loop', () => {
  let clients: FreenetTimelineClient[] = [];

  beforeEach(() => {
    clients = [];
    jest.useFakeTimers();
    // No jitter: the schedule is exactly 1 s → 2 s → 4 s …, so every advance
    // below is exact rather than probabilistic.
    jest.spyOn(Math, 'random').mockReturnValue(0);
  });

  afterEach(() => {
    for (const client of clients) client.disconnect();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function build(
    options: {
      failAttempts?: number;
      failUpdates?: number;
      failSubscribes?: number;
      posts?: FreenetPost[];
      likes?: FreenetLikeSet[];
      rawState?: string;
    } = {},
  ) {
    const node = scriptedNode(options);
    const statuses: FreenetConnectionStatus[] = [];
    const client = new FreenetTimelineClient({
      url: 'ws://127.0.0.1:7509/v1/contract/command',
      createConnection: node.factory,
      onStatus: (status) => statuses.push(status),
    });
    clients.push(client);
    return { ...node, client, statuses };
  }

  it('retries with the backoff until the node answers, then subscribes and catches up', async () => {
    const remote = post({ id: 'remote-1', handle: '@peer', message: 'from node' });
    const { client, sockets, statuses } = build({
      failAttempts: 2,
      posts: [remote],
    });
    const received: FreenetPost[][] = [];
    // First attempt fails: the session is NOT over, `false` only reports it.
    expect(await client.subscribe((posts) => received.push([...posts]))).toBe(
      false,
    );
    expect(sockets).toHaveLength(1);
    expect(statuses).toEqual(['offline']);

    // 1 s later the first retry runs, and it fails too.
    jest.advanceTimersByTime(FREENET_TIMELINE_RECONNECT_BASE_MS - 1);
    await flush();
    expect(sockets).toHaveLength(1);
    jest.advanceTimersByTime(1);
    await flush();
    expect(sockets).toHaveLength(2);

    // The delay doubled to 2 s, and that attempt lands.
    jest.advanceTimersByTime(2 * FREENET_TIMELINE_RECONNECT_BASE_MS);
    await flush();
    expect(sockets).toHaveLength(3);
    expect(sockets[2]?.subscribeCalls).toBe(1);
    expect(sockets[2]?.getCalls).toBe(1);
    expect(received.at(-1)?.map((item) => item.id)).toEqual(['remote-1']);
    expect(client.isConnected).toBe(true);
    expect(statuses.at(-1)).toBe('online');
  });

  it('returns to the backoff path when the node drops the socket', async () => {
    const { client, sockets } = build({ posts: [post({ id: 'remote-1' })] });
    const received: FreenetPost[] = [];
    expect(await client.subscribe((posts) => received.push(...posts))).toBe(true);
    expect(sockets[0]?.subscribeCalls).toBe(1);
    expect(received.map((item) => item.id)).toEqual(['remote-1']);

    // WS close: the session is dropped and a retry is armed (not a dead end).
    sockets[0]?.handler.onClose?.(1006, 'node went away');
    expect(client.isConnected).toBe(false);

    jest.advanceTimersByTime(FREENET_TIMELINE_RECONNECT_BASE_MS);
    await flush();
    expect(sockets).toHaveLength(2);
    expect(sockets[1]?.subscribeCalls).toBe(1);
    expect(client.isConnected).toBe(true);
  });

  it('refresh retries at once instead of waiting out the backoff', async () => {
    const { client, sockets } = build({
      failAttempts: 1,
      posts: [post({ id: 'remote-1' })],
    });
    const received: FreenetPost[] = [];
    expect(await client.subscribe((posts) => received.push(...posts))).toBe(false);
    expect(sockets).toHaveLength(1);

    // A pull-to-refresh must not sit through the pending 1 s timer.
    expect(await client.refresh()).toBe(true);
    expect(sockets).toHaveLength(2);
    expect(sockets[1]?.subscribeCalls).toBe(1);
    expect(received.map((item) => item.id)).toEqual(['remote-1']);

    // The pending retry was cancelled: nothing fires on the old schedule.
    jest.advanceTimersByTime(FREENET_TIMELINE_RECONNECT_BASE_MS);
    await flush();
    expect(sockets).toHaveLength(2);
  });

  it('re-GETs the contract on refresh while connected', async () => {
    const { client, sockets } = build({ posts: [post({ id: 'remote-1' })] });
    expect(await client.subscribe(() => {})).toBe(true);
    expect(sockets[0]?.getCalls).toBe(1);
    expect(await client.refresh()).toBe(true);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.getCalls).toBe(2);
    expect(sockets[0]?.subscribeCalls).toBe(1);
  });

  it('never gives up: the ceiling still produces a retry every 2 m 30 s', async () => {
    const { client, sockets } = build({ failAttempts: 50 });
    expect(await client.subscribe(() => {})).toBe(false);

    for (const delay of [
      1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000,
    ]) {
      const before = sockets.length;
      jest.advanceTimersByTime(delay);
      await flush();
      expect(sockets.length).toBe(before + 1);
    }
    for (let round = 0; round < 6; round += 1) {
      const before = sockets.length;
      jest.advanceTimersByTime(FREENET_TIMELINE_RECONNECT_MAX_MS - 1);
      await flush();
      expect(sockets.length).toBe(before);
      jest.advanceTimersByTime(1);
      await flush();
      expect(sockets.length).toBe(before + 1);
    }
  });

  it('stops retrying after disconnect()', async () => {
    const { client, sockets } = build({ failAttempts: 5 });
    expect(await client.subscribe(() => {})).toBe(false);
    client.disconnect();
    jest.advanceTimersByTime(FREENET_TIMELINE_RECONNECT_MAX_MS * 3);
    await flush();
    expect(sockets).toHaveLength(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('retries at once when the browser reports it is back online', async () => {
    const { listeners, restore } = fakeWindowListeners();
    try {
      const { client, sockets } = build({
        failAttempts: 1,
        posts: [post({ id: 'remote-1' })],
      });
      expect(await client.subscribe(() => {})).toBe(false);
      expect(sockets).toHaveLength(1);

      // `online` means "the node may be reachable again": retry now, not in 1 s.
      listeners.get('online')?.();
      await flush();
      expect(sockets).toHaveLength(2);
      expect(sockets[1]?.subscribeCalls).toBe(1);

      client.disconnect();
      expect(listeners.has('online')).toBe(false);
    } finally {
      restore();
    }
  });

  it('queues a post published while offline and flushes it on reconnect', async () => {
    const { client, sockets, posts } = build({ failAttempts: 1 });
    expect(await client.subscribe(() => {})).toBe(false);
    const queued = post({ id: 'offline-1', message: 'written while offline' });
    expect(await client.publishPost(queued)).toBe(false);
    expect(client.pendingPublishCount).toBe(1);
    // No duplicate timer, and no reconciliation interval: it only exists while
    // a session does.
    expect(jest.getTimerCount()).toBe(1);
    jest.advanceTimersByTime(FREENET_TIMELINE_RECONNECT_BASE_MS);
    await flush();
    expect(sockets).toHaveLength(2);
    // The queued post was sent during the reconnect (before the catch-up GET).
    expect(sockets[1]?.updateCalls).toBe(1);
    expect(posts.map((item) => item.id)).toContain('offline-1');
    expect(client.pendingPublishCount).toBe(0);
    // A fresh publish now goes straight out and is verified by GET.
    expect(await client.publishPost(post({ id: 'online-1' }))).toBe(true);
    expect(sockets[1]?.updateCalls).toBe(2);
  });

  it('fails verification when the node kept a same-id post with a different body', async () => {
    // The node already holds a same-id post with a different handle; the
    // scripted node keeps the existing one (like the contract's winner rule
    // would when the incoming record loses). An id-only check would wrongly
    // report saved: true, so verifySaved must compare the full content.
    const stored = post({ id: 'same-id', handle: '@zzz', message: 'same body' });
    const { client, posts } = build({ posts: [stored] });
    expect(await client.subscribe(() => {})).toBe(true);
    const loser = post({ id: 'same-id', handle: '@aaa', message: 'same body' });
    expect(await client.publishPost(loser)).toBe(false);
    expect(posts).toEqual([stored]);
    expect(client.pendingPublishCount).toBe(1);
  });

  it('publishes a like set and verifies the exact revision is stored', async () => {
    const { client, sockets, likes } = build();
    expect(await client.subscribe(() => {})).toBe(true);
    const first = likeSet({ liked_post_ids: ['a'.repeat(64)], updated_at: 100, version: 1 });
    expect(await client.publishLikeSet(first)).toBe(true);
    expect(likes).toEqual([first]);
    // Unlike: the next revision replaces the same author's record.
    const second = likeSet({ liked_post_ids: [], updated_at: 200, version: 2 });
    expect(await client.publishLikeSet(second)).toBe(true);
    expect(likes).toEqual([second]);
    expect(sockets[0]?.updateCalls).toBe(2);
  });

  it('publishLikeSet fails verification when the node kept an older version', async () => {
    const { client, sockets } = build({
      likes: [likeSet({ version: 5, updated_at: 100 })],
    });
    expect(await client.subscribe(() => {})).toBe(true);
    // Version 4 is older than the stored version 5: the node LWW keeps v5, so
    // the verify GET must not report success for the rejected revision.
    expect(
      await client.publishLikeSet(likeSet({ version: 4, updated_at: 999 })),
    ).toBe(false);
    expect(sockets[0]?.updateCalls).toBe(1);
  });

  it('returns false for a like set published while offline (not queued)', async () => {
    const { client } = build({ failAttempts: 1 });
    expect(await client.subscribe(() => {})).toBe(false);
    expect(
      await client.publishLikeSet(likeSet({ updated_at: 100, version: 1 })),
    ).toBe(false);
  });

  it('queues a post whose update the node rejected, and flushes it after reconnect', async () => {
    const { client, sockets, posts } = build({ failUpdates: 1 });
    expect(await client.subscribe(() => {})).toBe(true);
    const rejected = post({ id: 'rejected-1', message: 'first try fails' });
    expect(await client.publishPost(rejected)).toBe(false);
    expect(client.pendingPublishCount).toBe(1);
    // The socket is still up, but the retry is armed and the queue retries on
    // the next reconnect/subscribe cycle.
    expect(await client.refresh()).toBe(true);
    expect(sockets.at(-1)?.updateCalls).toBeGreaterThanOrEqual(1);
    expect(posts.map((item) => item.id)).toContain('rejected-1');
    expect(client.pendingPublishCount).toBe(0);
  });

  it('persists the queue through a pendingStore and flushes it on the next launch', async () => {
    const stored: FreenetPost[] = [];
    const pendingStore = {
      load: () => [...stored],
      save: (entries: readonly FreenetPost[]) => {
        stored.length = 0;
        stored.push(...entries);
      },
    };
    const first = scriptedNode({ failAttempts: 1 });
    const firstClient = new FreenetTimelineClient({
      url: 'ws://127.0.0.1:7509/v1/contract/command',
      createConnection: first.factory,
      pendingStore,
    });
    clients.push(firstClient);
    expect(await firstClient.subscribe(() => {})).toBe(false);
    const postId = 'persisted-1';
    expect(
      await firstClient.publishPost(post({ id: postId, message: 'survives restart' })),
    ).toBe(false);
    expect(stored.map((item) => item.id)).toEqual([postId]);
    firstClient.disconnect();

    // A new client (next launch) loads the persisted queue and sends it on open.
    const second = scriptedNode({ posts: [] });
    const secondClient = new FreenetTimelineClient({
      url: 'ws://127.0.0.1:7509/v1/contract/command',
      createConnection: second.factory,
      pendingStore,
    });
    clients.push(secondClient);
    expect(await secondClient.subscribe(() => {})).toBe(true);
    expect(second.sockets[0]?.updateCalls).toBe(1);
    expect(second.posts.map((item) => item.id)).toEqual([postId]);
    expect(stored).toEqual([]);
  });

  it('treats a locally hosted contract as online when the network subscribe finds no peer', async () => {
    const { client, sockets, statuses, posts } = build({
      failSubscribes: 1,
      posts: [post({ id: 'remote-before-rotation' })],
    });
    const received: FreenetPost[] = [];
    // Subscribe's NETWORK op rejects (no peer hosts the new contract yet), but
    // the local GET answers: the session is usable and the feed goes online.
    expect(await client.subscribe((items) => received.push(...items))).toBe(true);
    expect(client.isConnected).toBe(true);
    expect(statuses).toEqual(['online']);
    expect(received.map((item) => item.id)).toEqual(['remote-before-rotation']);
    // Publishing works immediately (this is what propagates the contract).
    expect(await client.publishPost(post({ id: 'local-after-rotation' }))).toBe(true);
    expect(sockets[0]?.updateCalls).toBe(1);
    expect(posts.map((item) => item.id)).toContain('local-after-rotation');
  });

  it('stays offline when both the subscribe and the local fallback GET fail', async () => {
    const factory: FreenetConnectionFactory = (_url, handler) => {
      handler.onOpen();
      return {
        get: async () => {
          throw new Error('contract not hosted locally');
        },
        subscribe: async () => {
          throw new Error('contract CLjr not found after exhaustive search');
        },
        update: async () => ({ summary: [] }),
        disconnect: async () => {},
      } as unknown as FreenetConnection;
    };
    const statuses: FreenetConnectionStatus[] = [];
    const client = new FreenetTimelineClient({
      url: 'ws://127.0.0.1:7509/v1/contract/command',
      createConnection: factory,
      onStatus: (status) => statuses.push(status),
    });
    clients.push(client);
    expect(await client.subscribe(() => {})).toBe(false);
    expect(statuses).toEqual(['offline']);
    // The backoff retry is still armed.
    expect(jest.getTimerCount()).toBe(1);
  });

  it('records publish success and failure (with reason) in the trace journal', async () => {
    resetTraceState();
    const { client } = build({ failAttempts: 1 });
    expect(await client.subscribe(() => {})).toBe(false);
    const offline = post({ id: 'trace-offline', message: 'no node yet' });
    expect(await client.publishPost(offline)).toBe(false);
    const offlineEvent = getTraceRecent()
      .filter((entry) => entry.event === 'freenet_ws_publish')
      .at(-1);
    expect(offlineEvent?.data.ok).toBe(false);
    expect(offlineEvent?.data.queued).toBe(true);
    expect(offlineEvent?.data.reason).toBe('offline');
    expect(typeof offlineEvent?.data.ms).toBe('number');

    jest.advanceTimersByTime(FREENET_TIMELINE_RECONNECT_BASE_MS);
    await flush();
    const flushedEvent = getTraceRecent()
      .filter((entry) => entry.event === 'freenet_ws_publish')
      .at(-1);
    expect(flushedEvent?.data.postId).toBe('trace-offline');
    expect(flushedEvent?.data.ok).toBe(true);
    expect(flushedEvent?.data.flushed).toBe(true);
  });

  it('reports the offline transition exactly once, however many attempts fail', async () => {
    // The failure paths overlap by design: a connect timeout, the socket's own
    // close, the failed subscribe and the retry cycle can all notice the same
    // outage. The trace must show the TRANSITION, not one line per path.
    const { client, sockets, statuses } = build({ failAttempts: 4 });
    expect(await client.subscribe(() => {})).toBe(false);
    expect(statuses).toEqual(['offline']);

    // Three more failures, one per scheduled attempt.
    for (const delay of [1_000, 2_000, 4_000]) {
      jest.advanceTimersByTime(delay);
      await flush();
    }
    expect(sockets.length).toBe(4);
    expect(statuses).toEqual(['offline']);

    // ... and the single transition that matters still arrives.
    jest.advanceTimersByTime(8_000);
    await flush();
    expect(client.isConnected).toBe(true);
    expect(statuses).toEqual(['offline', 'online']);
  });

  it('sends exactly one subscribe when a pull races the initial subscribe', async () => {
    // Both continuations wait on the SAME connect(); the socket carries no
    // request id, so a second subscribe would eat the first GET's reply.
    const { client, sockets } = build({ posts: [post({ id: 'remote-1' })] });
    const first = client.subscribe(() => {});
    const pull = client.refresh();
    expect(await first).toBe(true);
    expect(await pull).toBe(true);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.subscribeCalls).toBe(1);
    expect(sockets[0]?.getCalls).toBeGreaterThanOrEqual(1);
  });

  it('ignores ghost events from a socket that was already dropped', async () => {
    const { client, sockets } = build({ posts: [post({ id: 'remote-1' })] });
    expect(await client.subscribe(() => {})).toBe(true);
    expect(sockets[0]?.closed).toBe(false);

    // The node closes; the retry loop reconnects on a NEW socket.
    sockets[0]?.handler.onClose?.(1006, 'gone');
    jest.advanceTimersByTime(FREENET_TIMELINE_RECONNECT_BASE_MS);
    await flush();
    expect(sockets).toHaveLength(2);
    expect(client.isConnected).toBe(true);
    // The dropped socket is released, not left dangling.
    expect(sockets[0]?.closed).toBe(true);

    // The old socket speaks again: it must NOT tear the new session down.
    sockets[0]?.handler.onClose?.(1006, 'late');
    sockets[0]?.handler.onErr?.({ cause: 'late' });
    expect(client.isConnected).toBe(true);
    expect(sockets[1]?.subscribeCalls).toBe(1);
  });

  it('treats a host error frame as request-level and keeps the session alive', async () => {
    const { client, sockets } = build({ posts: [] });
    expect(await client.subscribe(() => {})).toBe(true);
    sockets[0]?.handler.onErr?.({ cause: 'host error' });
    // The socket stays open and connected: a failed request does not kill the
    // session (the transport close is the only session-loss signal).
    expect(client.isConnected).toBe(true);
    expect(sockets[0]?.closed).toBe(false);
    // A later transport close still drops the session and re-arms the retry.
    sockets[0]?.handler.onClose?.(1006, 'node went away');
    expect(client.isConnected).toBe(false);
  });

  it('stops the 60 s reconciliation loop when the node drops the socket', async () => {
    const { client, sockets } = build({ posts: [post({ id: 'remote-1' })] });
    expect(await client.subscribe(() => {})).toBe(true);
    expect(sockets[0]?.getCalls).toBe(1);
    // Connected: the reconciliation interval is the only timer armed.
    expect(jest.getTimerCount()).toBe(1);

    sockets[0]?.handler.onClose?.(1006, 'node went away');
    await flush();
    expect(client.isConnected).toBe(false);
    // Offline: the interval is gone, so only the backoff timer is armed. An
    // interval that outlived its session would show up as a second timer.
    expect(jest.getTimerCount()).toBe(1);

    // The retry loop brings the session back on a NEW socket...
    jest.advanceTimersByTime(FREENET_TIMELINE_RECONNECT_BASE_MS);
    await flush();
    expect(sockets).toHaveLength(2);
    expect(client.isConnected).toBe(true);
    expect(sockets[1]?.getCalls).toBe(1);

    // ...with a reconciliation loop of ITS OWN: one interval period later the
    // new socket is re-GETed, and the dead one never is again. (A leaked
    // interval would have made `startRefreshLoop()` early-return on the old
    // timer, so the new session's phase would never be armed.)
    expect(jest.getTimerCount()).toBe(1);
    jest.advanceTimersByTime(FREENET_TIMELINE_REFRESH_MS);
    await flush();
    expect(sockets[1]?.getCalls).toBe(2);
    expect(sockets[0]?.getCalls).toBe(1);
  });

  it('stays inert after disconnect(): no timers, no listeners, no socket', async () => {
    const { listeners, restore } = fakeWindowListeners();
    try {
      const { client, sockets } = build({ failAttempts: 5 });
      expect(await client.subscribe(() => {})).toBe(false);
      expect(listeners.has('online')).toBe(true);

      client.disconnect();
      jest.advanceTimersByTime(FREENET_TIMELINE_RECONNECT_MAX_MS * 3);
      await flush();
      expect(sockets).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(0);
      expect(listeners.size).toBe(0);

      // A subscribe after disconnect installs nothing at all.
      expect(await client.subscribe(() => {})).toBe(false);
      expect(jest.getTimerCount()).toBe(0);
      expect(listeners.size).toBe(0);
      jest.advanceTimersByTime(FREENET_TIMELINE_RECONNECT_MAX_MS);
      await flush();
      expect(sockets).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it('gives up on an attempt that never opens, within the connect timeout', async () => {
    // A socket that neither opens nor closes: the attempt must resolve, not hang.
    const sockets: ScriptedSocket[] = [];
    const factory: FreenetConnectionFactory = (_url, handler) => {
      sockets.push({
        handler,
        getCalls: 0,
        subscribeCalls: 0,
        updateCalls: 0,
        closed: false,
      });
      return {
        get: async () => ({ state: [] }),
        subscribe: async () => {},
        update: async () => ({ summary: [] }),
        disconnect: async () => {},
      } as unknown as FreenetConnection;
    };
    const client = new FreenetTimelineClient({
      url: 'ws://127.0.0.1:7509/v1/contract/command',
      createConnection: factory,
    });
    clients.push(client);

    let settled = false;
    void client.subscribe(() => {}).then(() => {
      settled = true;
    });
    await flush();
    expect(settled).toBe(false);
    jest.advanceTimersByTime(FREENET_TIMELINE_CONNECT_TIMEOUT_MS);
    await flush();
    expect(settled).toBe(true);
    expect(sockets).toHaveLength(1);
  });
  it('accepts an OPEN delivered asynchronously after the factory returns (the real stdlib behaviour)', async () => {
    const posts = [post({ id: 'remote-1', handle: '@peer', message: 'from node' })];
    const factory: FreenetConnectionFactory = (_url, handler) => {
      // The real FreenetWsApi fires `open` on a later task, when `this.api` is
      // still null — a synchronous-only fake hid that and the client sat offline.
      setTimeout(() => handler.onOpen(), 0);
      return {
        get: async () => ({ state: stateBytes(posts) }),
        subscribe: async () => {},
        update: async () => ({ summary: [] }),
        disconnect: async () => {},
      } as unknown as FreenetConnection;
    };
    const client = new FreenetTimelineClient({
      url: 'ws://127.0.0.1:7509/v1/contract/command',
      createConnection: factory,
    });
    clients.push(client);

    const promise = client.subscribe(() => {});
    await jest.advanceTimersByTimeAsync(0);
    await expect(promise).resolves.toBe(true);
    expect(client.isConnected).toBe(true);
  });

  it('does not emit empty state when the contract bytes are invalid/corrupt', async () => {
    const seen: unknown[] = [];
    const { client, sockets, statuses } = build({ rawState: '{not json' });
    const ok = await client.subscribe((posts, likes) => {
      seen.push({ posts, likes });
    });
    await flush();
    expect(ok).toBe(true);
    expect(statuses).toContain('online');
    // Invalid state is NOT an empty contract: nothing is emitted.
    expect(seen).toEqual([]);

    // A corrupt state notification is ignored the same way.
    sockets[0]!.handler.onContractUpdateNotification({
      update: {
        updateDataType: UpdateDataType.StateUpdate,
        updateData: { state: encode('{broken') },
      },
    } as never);
    await flush();
    expect(seen).toEqual([]);
  });

  it('PUTs the contract onto the ring once after connecting (fail-soft, non-blocking)', async () => {
    const calls: string[] = [];
    const globals = window as unknown as Record<string, unknown>;
    const previous = globals.__TAURI_INTERNALS__;
    globals.__TAURI_INTERNALS__ = {
      invoke: async (cmd: string) => {
        calls.push(cmd);
        if (cmd === 'freenet_node_ws_token') return '';
        if (cmd === 'freenet_timeline_contract_put') {
          return {
            ok: true,
            skipped: false,
            contract_id: FREENET_TIMELINE_CONTRACT_ID,
            wasm_bytes: 1234,
            error: null,
          };
        }
        return null;
      },
    };
    try {
      const { client } = build({ posts: [post({ id: 'remote-1' })] });
      expect(await client.subscribe(() => {})).toBe(true);
      await flush();
      expect(
        calls.filter((cmd) => cmd === 'freenet_timeline_contract_put'),
      ).toHaveLength(1);
    } finally {
      if (previous === undefined) delete globals.__TAURI_INTERNALS__;
      else globals.__TAURI_INTERNALS__ = previous;
    }
  });

  it('keeps the session alive when the contract PUT command fails', async () => {
    const globals = window as unknown as Record<string, unknown>;
    const previous = globals.__TAURI_INTERNALS__;
    let putCalls = 0;
    globals.__TAURI_INTERNALS__ = {
      invoke: async (cmd: string) => {
        if (cmd === 'freenet_node_ws_token') return '';
        if (cmd === 'freenet_timeline_contract_put') {
          putCalls += 1;
          throw new Error('put rejected');
        }
        return null;
      },
    };
    try {
      const seen: unknown[] = [];
      const { client } = build({ posts: [post({ id: 'remote-1' })] });
      expect(
        await client.subscribe((posts) => {
          seen.push(posts);
        }),
      ).toBe(true);
      await flush();
      expect(putCalls).toBe(1);
      expect(seen).toHaveLength(1);
      expect(client.isConnected).toBe(true);
      const putTrace = getTraceRecent()
        .filter((entry) => entry.event === 'freenet_timeline_contract_put')
        .at(-1);
      expect(putTrace?.data.ok).toBe(false);
    } finally {
      if (previous === undefined) delete globals.__TAURI_INTERNALS__;
      else globals.__TAURI_INTERNALS__ = previous;
    }
  });
});

describe('pending publish store and error reasons', () => {
  it('round-trips valid posts and drops unreadable entries (fail-closed)', () => {
    const memory = new Map<string, string>();
    const storage = {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => {
        memory.set(key, value);
      },
    };
    const store = createLocalStoragePendingStore(storage);
    expect(store).not.toBeNull();
    const valid = post({ id: 'pending-1' });
    store?.save([valid]);
    expect(store?.load().map((item) => item.id)).toEqual(['pending-1']);
    expect(readPendingFreenetPublishes(store).map((item) => item.id)).toEqual([
      'pending-1',
    ]);

    // A corrupt payload and an unsigned legacy post are both ignored.
    memory.set(
      'entei.freenet.pending-publishes.v2',
      JSON.stringify([
        { id: 'legacy', author: '@x', message: 'old', created_at: 1 },
        valid,
      ]),
    );
    expect(store?.load().map((item) => item.id)).toEqual(['pending-1']);
    memory.set('entei.freenet.pending-publishes.v2', '{not json');
    expect(store?.load()).toEqual([]);
  });

  it('migrates the legacy v1 queue into v2 (union with existing v2 entries)', () => {
    const memory = new Map<string, string>();
    const storage = {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => {
        memory.set(key, value);
      },
      removeItem: (key: string) => {
        memory.delete(key);
      },
    };
    const existing = post({ id: 'v2-existing' });
    const legacy = post({ id: 'v1-legacy' });
    memory.set(FREENET_PENDING_PUBLISHES_KEY, JSON.stringify([existing]));
    memory.set(FREENET_PENDING_PUBLISHES_V1_KEY, JSON.stringify([legacy]));

    const store = createLocalStoragePendingStore(storage);
    expect(store?.load().map((item) => item.id)).toEqual([
      'v2-existing',
      'v1-legacy',
    ]);
    // Migrated entries are written into v2 and the v1 key is consumed.
    expect(memory.get(FREENET_PENDING_PUBLISHES_KEY)).toContain('v1-legacy');
    expect(memory.has(FREENET_PENDING_PUBLISHES_V1_KEY)).toBe(false);
    expect(FREENET_PENDING_PUBLISHES_KEY).toBe(
      'entei.freenet.pending-publishes.v2',
    );
  });

  it('quarantines invalid v2 entries raw instead of silently dropping them', () => {
    const memory = new Map<string, string>();
    const storage = {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => {
        memory.set(key, value);
      },
    };
    const valid = post({ id: 'pending-valid' });
    memory.set(
      FREENET_PENDING_PUBLISHES_KEY,
      JSON.stringify([
        { id: 'broken', author: '@x', message: 'old', created_at: 1 },
        valid,
      ]),
    );
    const store = createLocalStoragePendingStore(storage);
    expect(store?.load().map((item) => item.id)).toEqual(['pending-valid']);
    const quarantined = memory.get(FREENET_PENDING_PUBLISHES_QUARANTINE_KEY) ?? '';
    expect(quarantined).toContain('broken');
    expect(JSON.parse(quarantined)).toHaveLength(1);
  });

  it('refuses to overwrite a corrupt v2 payload and quarantines it first', () => {
    const memory = new Map<string, string>();
    const storage = {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => {
        memory.set(key, value);
      },
    };
    memory.set(FREENET_PENDING_PUBLISHES_KEY, '{not json');
    const store = createLocalStoragePendingStore(storage);
    expect(store?.load()).toEqual([]);
    store?.save([post({ id: 'fresh' })]);
    // The unreadable payload is preserved untouched, and a copy was
    // quarantined so nothing is lost.
    expect(memory.get(FREENET_PENDING_PUBLISHES_KEY)).toBe('{not json');
    expect(memory.get(FREENET_PENDING_PUBLISHES_QUARANTINE_KEY)).toContain(
      '{not json',
    );
  });

  it('returns null when no storage is available (memory-only queue)', () => {
    expect(createLocalStoragePendingStore(null)).toBeNull();
    expect(
      readPendingFreenetPublishes(createLocalStoragePendingStore(null)),
    ).toEqual([]);
  });

  it('describes Error / host-cause / string failures for the trace', () => {
    expect(freenetErrorReason(new Error('request timeout'))).toBe(
      'request timeout',
    );
    expect(freenetErrorReason({ cause: 'host refused' })).toBe('host refused');
    expect(freenetErrorReason('raw string')).toBe('raw string');
    expect(freenetErrorReason(new Error('x'.repeat(400))).length).toBeLessThanOrEqual(201);
  });

  it('records the last publish outcome for the settings status row', () => {
    const failed = applyFreenetPublishOutcome(
      {
        postId: 'p-1',
        ok: false,
        queued: true,
        flushed: false,
        ms: 12,
        reason: 'offline',
      },
      1_700_000_000_000,
    );
    expect(failed.lastPublishOk).toBe(false);
    expect(failed.lastPublishError).toBe('offline');
    expect(failed.lastPublishPostId).toBe('p-1');
    expect(failed.lastPublishAt).toBe(1_700_000_000_000);

    const succeeded = applyFreenetPublishOutcome(
      { postId: 'p-2', ok: true, queued: false, flushed: true, ms: 8 },
      1_700_000_001_000,
    );
    expect(succeeded.lastPublishOk).toBe(true);
    expect(succeeded.lastPublishError).toBeNull();
    // Never throws when storage is unavailable; always returns the shape.
    expect(typeof readFreenetTransportStatus().lastPublishAt).toBe(
      'number',
    );
    clearFreenetTransportStatus();
  });
});

describe('comments_enabled (per-post comment opt-in)', () => {
  it('parseSignedFreenetPost normalizes missing/false to false and true to true', () => {
    const raw = post();
    const { comments_enabled: _omit, ...withoutFlag } = raw;
    expect(parseSignedFreenetPost(withoutFlag)?.comments_enabled).toBe(false);
    expect(parseSignedFreenetPost({ ...raw, comments_enabled: false })?.comments_enabled).toBe(false);
    expect(parseSignedFreenetPost({ ...raw, comments_enabled: true })?.comments_enabled).toBe(true);
    // A non-boolean truthy value is NOT coerced to true.
    expect(parseSignedFreenetPost({ ...raw, comments_enabled: 'true' })?.comments_enabled).toBe(false);
    expect(parseSignedFreenetPost({ ...raw, comments_enabled: 1 })?.comments_enabled).toBe(false);
  });

  it('carries comments_enabled through the v3 state round trip and the feed shape', () => {
    const enabled = post({ id: 'enabled-1', comments_enabled: true });
    const disabled = post({ id: 'disabled-1', comments_enabled: false });
    const parsed = parseFreenetTimelineState(stateBytes([enabled, disabled]));
    expect(parsed.posts.map((item) => item.comments_enabled)).toEqual([true, false]);
    const timeline = freenetPostToTimelinePost(enabled);
    expect(timeline.commentsEnabled).toBe(true);
    expect(freenetPostToTimelinePost(disabled).commentsEnabled).toBe(false);
  });

  it('breaks an otherwise identical post tie by comments_enabled last (false < true)', () => {
    const base = post({ id: 'tie-1', comments_enabled: false });
    const enabled = post({ id: 'tie-1', comments_enabled: true });
    // Same id/created_at/author/message/parent/handle/sig/pubkey: only the flag differs.
    const forward = mergeRemotePosts(
      [freenetPostToTimelinePost(base)],
      [freenetPostToTimelinePost(enabled)],
    );
    const backward = mergeRemotePosts(
      [freenetPostToTimelinePost(enabled)],
      [freenetPostToTimelinePost(base)],
    );
    expect(forward[0]?.commentsEnabled).toBe(true);
    expect(backward[0]?.commentsEnabled).toBe(true);
  });
});
