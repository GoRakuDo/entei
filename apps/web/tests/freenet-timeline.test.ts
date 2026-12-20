/**
 * Tests for the Freenet timeline transport (docs/FREENET_SOCIAL_TIMELINE.md §7).
 * Pure logic only: wire-state parsing, the wire ↔ feed shape conversion, and
 * the remote-post merge. No socket is opened here — the live E2E run against a
 * local node covers the transport itself.
 */

import { describe, expect, it } from 'bun:test';
import {
  DeltaUpdate,
  UpdateData,
  UpdateDataType,
  StateUpdate,
} from '@freenetorg/freenet-stdlib';
import {
  FREENET_MAX_AUTHOR_BYTES,
  FREENET_MAX_MESSAGE_BYTES,
  FREENET_REMOTE_AVATAR,
  FREENET_TIMELINE_CONTRACT_ID,
  extractUpdateBytes,
  freenetPostToTimelinePost,
  mergeFeedPosts,
  mergeRemotePosts,
  parseFreenetState,
  resolveFreenetTimelineWsUrl,
  timelinePostToFreenetPost,
  truncateUtf8,
  type FreenetPost,
} from '@/features/timeline/freenet-timeline';
import type { TimelinePost } from '@/features/timeline/timeline-store';

/** Encode a JS string exactly as the node sends contract bytes. */
function encode(value: string): number[] {
  return Array.from(new TextEncoder().encode(value));
}

const post = (over: Partial<FreenetPost> = {}): FreenetPost => ({
  id: 'smoke-1',
  author: 'Yosia',
  message: 'Freenet実証テスト',
  created_at: 1_766_100_000_000,
  ...over,
});

describe('parseFreenetState', () => {
  it('returns an empty list for the empty contract state', () => {
    expect(parseFreenetState(encode('[]'))).toEqual([]);
  });

  it('returns an empty list for missing bytes', () => {
    expect(parseFreenetState(null)).toEqual([]);
    expect(parseFreenetState(undefined)).toEqual([]);
    expect(parseFreenetState([])).toEqual([]);
  });

  it('parses a single post', () => {
    expect(parseFreenetState(encode(JSON.stringify([post()])))).toEqual([
      post(),
    ]);
  });

  it('parses multiple posts and keeps their order', () => {
    const state = [
      post({ id: 'smoke-2', message: 'JSからの投稿' }),
      post(),
    ];
    expect(parseFreenetState(encode(JSON.stringify(state)))).toEqual(state);
  });

  it('accepts a bare object (the delta shape) as a one-post state', () => {
    expect(parseFreenetState(encode(JSON.stringify(post())))).toEqual([post()]);
  });

  it('returns an empty list for broken JSON', () => {
    expect(parseFreenetState(encode('[{not json'))).toEqual([]);
    expect(parseFreenetState(encode('null'))).toEqual([]);
    expect(parseFreenetState(encode('"a string"'))).toEqual([]);
  });

  it('strips the NUL padding some node payloads carry', () => {
    const padded = encode(`${JSON.stringify([post()])}\u0000\u0000`);
    expect(parseFreenetState(padded)).toEqual([post()]);
  });

  it('drops only the posts with unusable fields', () => {
    const state = [
      post({ id: 'ok' }),
      { id: '', author: 'a', message: 'm', created_at: 1 },
      { id: 'no-author', author: '', message: 'm', created_at: 1 },
      { id: 'no-message', author: 'a', message: '', created_at: 1 },
      { id: 'blank-message', author: 'a', message: '   ', created_at: 1 },
      { id: 'bad-time', author: 'a', message: 'm', created_at: 'nope' },
      { id: 'null-time', author: 'a', message: 'm', created_at: null },
      null,
      'nope',
    ];
    expect(parseFreenetState(encode(JSON.stringify(state)))).toEqual([
      post({ id: 'ok' }),
    ]);
  });

  it('truncates a post that exceeds the contract byte caps', () => {
    // The contract rejects an over-long delta fail-closed, so the client keeps
    // the post (truncated) rather than letting one peer's oversized post break
    // the whole feed for everyone.
    const longMessage = 'あ'.repeat(FREENET_MAX_MESSAGE_BYTES);
    const parsed = parseFreenetState(
      encode(JSON.stringify([post({ message: longMessage })])),
    );
    expect(parsed).toHaveLength(1);
    expect(new TextEncoder().encode(parsed[0]?.message ?? '').length).toBeLessThanOrEqual(
      FREENET_MAX_MESSAGE_BYTES,
    );
  });
});

describe('freenetPostToTimelinePost', () => {
  it('maps the wire fields onto the feed post', () => {
    const converted = freenetPostToTimelinePost(post());
    expect(converted).toEqual({
      id: 'smoke-1',
      authorName: 'Yosia',
      authorHandle: '@yosia',
      avatar: FREENET_REMOTE_AVATAR,
      message: 'Freenet実証テスト',
      createdAt: 1_766_100_000_000,
    });
  });

  it('defaults the avatar to the bundled set', () => {
    expect(freenetPostToTimelinePost(post()).avatar).toBe('/avatars/1.webp');
  });
});

describe('timelinePostToFreenetPost', () => {
  it('round-trips a feed post through the wire shape', () => {
    const feed: TimelinePost = {
      id: 'local-1',
      authorName: 'Kitsune-A9K2',
      authorHandle: '@kitsune_a9k2',
      avatar: '/avatars/3.webp',
      message: '  はじめまして！  ',
      createdAt: 1_700_000_000_000,
    };
    expect(timelinePostToFreenetPost(feed)).toEqual({
      id: 'local-1',
      author: '@kitsune_a9k2',
      message: '  はじめまして！  ',
      created_at: 1_700_000_000_000,
    });
  });

  it('converts back with a derived handle and the default avatar', () => {
    const feed: TimelinePost = {
      id: 'local-1',
      authorName: 'Kitsune-A9K2',
      authorHandle: '@kitsune_a9k2',
      avatar: '/avatars/3.webp',
      message: 'hello',
      createdAt: 1_700_000_000_000,
    };
    const back = freenetPostToTimelinePost(timelinePostToFreenetPost(feed));
    expect(back.id).toBe('local-1');
    expect(back.authorHandle).toBe('@kitsune_a9k2');
    expect(back.message).toBe('hello');
    expect(back.createdAt).toBe(1_700_000_000_000);
  });
});

describe('mergeRemotePosts', () => {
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
  // wire form (author = derived handle, default avatar). If the remote copy wins
  // the id clash, the reader's own post is silently rewritten to `@yosia` +
  // `/avatars/1.webp` the moment the 60 s re-GET returns it.
  it('keeps the local rendering when the same post arrives over the network', () => {
    const local: TimelinePost = {
      id: 'local-1',
      authorName: 'Yosia',
      authorHandle: '@yosia',
      avatar: '/avatars/4.webp',
      message: 'ローカルの投稿',
      createdAt: Date.now(),
    };
    const remote = [freenetPostToTimelinePost(timelinePostToFreenetPost(local))];
    // The wire round-trip really does lose the display name and avatar.
    expect(remote[0]?.authorName).toBe('@yosia');
    expect(remote[0]?.avatar).toBe(FREENET_REMOTE_AVATAR);

    const merged = mergeFeedPosts([local], remote);
    const mine = merged.find((item) => item.id === 'local-1');
    expect(mine?.authorName).toBe('Yosia');
    expect(mine?.avatar).toBe('/avatars/4.webp');
  });

  it('still shows posts that only exist on the network', () => {
    const remote = [
      freenetPostToTimelinePost(
        post({ id: 'remote-1', author: 'someone', message: 'from the network' }),
      ),
    ];
    const merged = mergeFeedPosts([], remote);
    expect(merged.map((item) => item.id)).toContain('remote-1');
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
    // Rotated when the contract gained its message/author byte caps (a code
    // change rotates the key — docs §6.4). The old key was
    // `E9wbp7DrGjqxeGpz1VkkWxbe6C6etdTUqAxiCYeQ9mHu` and is retired.
    expect(FREENET_TIMELINE_CONTRACT_ID).toBe(
      '2CPEvAEPAWFLcwFEyFynbLZB741qSPnUUugjghXbQLby',
    );
  });

  it('matches the contract byte caps', () => {
    // Duplicated in Rust (`MAX_MESSAGE_BYTES` / `MAX_AUTHOR_BYTES`); a drift here
    // means the client publishes deltas the network rejects.
    expect(FREENET_MAX_MESSAGE_BYTES).toBe(360);
    expect(FREENET_MAX_AUTHOR_BYTES).toBe(64);
  });

  it('points at the local node command endpoint by default', () => {
    expect(resolveFreenetTimelineWsUrl()).toContain('/v1/contract/command');
  });
});
