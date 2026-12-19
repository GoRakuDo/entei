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
  FREENET_REMOTE_AVATAR,
  FREENET_TIMELINE_CONTRACT_ID,
  extractUpdateBytes,
  freenetPostToTimelinePost,
  mergeRemotePosts,
  parseFreenetState,
  resolveFreenetTimelineWsUrl,
  timelinePostToFreenetPost,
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
      { id: 'bad-time', author: 'a', message: 'm', created_at: 'nope' },
      { id: 'null-time', author: 'a', message: 'm', created_at: null },
      null,
      'nope',
    ];
    expect(parseFreenetState(encode(JSON.stringify(state)))).toEqual([
      post({ id: 'ok' }),
    ]);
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

  it('keeps the already-rendered copy on an id clash', () => {
    const merged = mergeRemotePosts(base, remote);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.message).toBe('base a');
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
    expect(FREENET_TIMELINE_CONTRACT_ID).toBe(
      'E9wbp7DrGjqxeGpz1VkkWxbe6C6etdTUqAxiCYeQ9mHu',
    );
  });

  it('points at the local node command endpoint by default', () => {
    expect(resolveFreenetTimelineWsUrl()).toContain('/v1/contract/command');
  });
});
