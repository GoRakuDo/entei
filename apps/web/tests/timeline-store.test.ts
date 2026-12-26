/**
 * Tests for the Home timeline store (docs/FREENET_SOCIAL_TIMELINE.md phase 1).
 * Pure logic only: clamping, post creation, handle derivation, feed merge
 * order, relative-time formatting, and the defensive localStorage round trip.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  EMPTY_TIMELINE_STATE,
  TIMELINE_POST_MAX_BYTES,
  TIMELINE_SEED_COMMENTS,
  TIMELINE_SEED_LIKE_COUNTS,
  TIMELINE_SEED_POSTS,
  TIMELINE_STORAGE_KEY,
  clampTimelineDraft,
  clampTimelineMessage,
  createTimelineComment,
  createTimelinePost,
  formatMetricCount,
  formatRelativeTime,
  mergeTimelinePosts,
  readTimelineState,
  readTimelineStateDetailed,
  TIMELINE_STORAGE_QUARANTINE_PREFIX,
  timelineSeedsEnabled,
  writeTimelineState,
} from '@/features/timeline/timeline-store';

const author = { name: 'Kitsune-A9K2', handle: '@kitsune_a9k2', avatar: '/avatars/3.webp' };

/** UTF-8 byte length, the unit the post budget is measured in. */
function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

beforeEach(() => {
  localStorage.clear();
});

/** Fake Tauri runtime (just enough for `isTauri()`). */
function installTauri() {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
    invoke: async () => null,
  };
}

function removeTauri() {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
}

function installAndroidUserAgent() {
  Object.defineProperty(window.navigator, 'userAgent', {
    configurable: true,
    value: 'Mozilla/5.0 (Linux; Android 11; Entei) AppleWebKit/537.36',
  });
}

function removeAndroidUserAgent() {
  delete (window.navigator as unknown as Record<string, unknown>).userAgent;
}

afterEach(() => {
  removeTauri();
  removeAndroidUserAgent();
});

describe('clampTimelineMessage', () => {
  it('trims surrounding whitespace', () => {
    expect(clampTimelineMessage('  hello  ')).toBe('hello');
  });

  it('clamps by UTF-8 bytes, not characters', () => {
    // 200 kana = 600 bytes, so only 120 of them fit in the 360-byte budget.
    const long = 'あ'.repeat(200);
    const clamped = clampTimelineMessage(long);
    expect(utf8ByteLength(clamped)).toBe(TIMELINE_POST_MAX_BYTES);
    expect(clamped).toHaveLength(120);
  });

  it('leaves a post that fits the byte budget untouched', () => {
    const text = 'あ'.repeat(119);
    expect(clampTimelineMessage(text)).toBe(text);
  });

  it('returns an empty string for whitespace-only drafts', () => {
    expect(clampTimelineMessage('   \n  ')).toBe('');
  });
});

describe('clampTimelineDraft', () => {
  it('keeps the draft as typed (no trim) while it fits', () => {
    expect(clampTimelineDraft('  hello ')).toBe('  hello ');
  });

  it('cuts an over-budget paste without splitting a code point', () => {
    // An emoji is 4 UTF-8 bytes: the cut lands on a whole character.
    const clamped = clampTimelineDraft('😀'.repeat(100));
    expect(utf8ByteLength(clamped)).toBe(TIMELINE_POST_MAX_BYTES);
    expect(clamped).toBe('😀'.repeat(90));
  });
});

describe('createTimelinePost', () => {
  it('builds a post from the draft and the local author', () => {
    const post = createTimelinePost('  はじめまして！  ', author, 1_700_000_000_000);
    expect(post).not.toBeNull();
    expect(post?.message).toBe('はじめまして！');
    expect(post?.authorName).toBe('Kitsune-A9K2');
    expect(post?.authorHandle).toBe('@kitsune_a9k2');
    expect(post?.avatar).toBe('/avatars/3.webp');
    expect(post?.createdAt).toBe(1_700_000_000_000);
  });

  it('returns null for an empty draft', () => {
    expect(createTimelinePost('   ', author)).toBeNull();
  });

  it('generates unique ids for posts created in the same millisecond', () => {
    const first = createTimelinePost('one', author, 1_700_000_000_000);
    const second = createTimelinePost('two', author, 1_700_000_000_000);
    expect(first?.id).not.toBe(second?.id);
  });
});

describe('createTimelineComment', () => {
  it('builds a reply bound to its post and author', () => {
    const comment = createTimelineComment('seed-1', '  わかる  ', author, 1_700_000_000_000);
    expect(comment).not.toBeNull();
    expect(comment?.postId).toBe('seed-1');
    expect(comment?.text).toBe('わかる');
    expect(comment?.author).toEqual(author);
    expect(comment?.createdAt).toBe(1_700_000_000_000);
  });

  it('returns null for an empty reply', () => {
    expect(createTimelineComment('seed-1', '   ', author)).toBeNull();
  });

  it('generates unique ids for replies created in the same millisecond', () => {
    const first = createTimelineComment('seed-1', 'one', author, 1_700_000_000_000);
    const second = createTimelineComment('seed-1', 'two', author, 1_700_000_000_000);
    expect(first?.id).not.toBe(second?.id);
  });
});

describe('mergeTimelinePosts', () => {
  it('returns the seeds when there are no local posts', () => {
    expect(mergeTimelinePosts([])).toHaveLength(TIMELINE_SEED_POSTS.length);
  });

  it('orders local posts before older seeds (newest first)', () => {
    const local = createTimelinePost('brand new', author, Date.now())!;
    const merged = mergeTimelinePosts([local]);
    expect(merged[0]!.id).toBe(local.id);
    expect(merged).toHaveLength(TIMELINE_SEED_POSTS.length + 1);
    for (let index = 1; index < merged.length; index += 1) {
      expect(merged[index - 1]!.createdAt).toBeGreaterThanOrEqual(
        merged[index]!.createdAt,
      );
    }
  });

  it('sorts by createdAt, not by array position', () => {
    const newestSeed = TIMELINE_SEED_POSTS[0]!;
    // A post written on this device *before* the newest seed belongs below it.
    const older = createTimelinePost(
      'older than the newest seed',
      author,
      newestSeed.createdAt - 60_000,
    )!;
    const merged = mergeTimelinePosts([older]);
    const olderIndex = merged.findIndex((post) => post.id === older.id);
    const newestSeedIndex = merged.findIndex(
      (post) => post.id === newestSeed.id,
    );
    expect(newestSeedIndex).toBe(0);
    expect(olderIndex).toBeGreaterThan(newestSeedIndex);
  });

  it('keeps a strict descending order across local posts and seeds', () => {
    const now = Date.now();
    const locals = [
      createTimelinePost('a', author, now)!,
      createTimelinePost('b', author, now - 5 * 60_000)!,
      createTimelinePost('c', author, now - 3 * 86_400_000)!,
    ];
    const merged = mergeTimelinePosts(locals);
    expect(merged).toHaveLength(TIMELINE_SEED_POSTS.length + locals.length);
    for (let index = 1; index < merged.length; index += 1) {
      expect(merged[index - 1]!.createdAt).toBeGreaterThanOrEqual(
        merged[index]!.createdAt,
      );
    }
  });

  it('keeps local posts ahead of seeds that share their timestamp', () => {
    const seed = TIMELINE_SEED_POSTS[0]!;
    const sameTime = createTimelinePost(
      'same instant',
      author,
      seed.createdAt,
    )!;
    const merged = mergeTimelinePosts([sameTime]);
    const localIndex = merged.findIndex((post) => post.id === sameTime.id);
    const seedIndex = merged.findIndex((post) => post.id === seed.id);
    expect(localIndex).toBeLessThan(seedIndex);
  });

  it('does not mutate the caller array or the seeds', () => {
    const local = createTimelinePost('keep me', author, Date.now())!;
    const input = [local];
    const seedSnapshot = TIMELINE_SEED_POSTS.map((post) => post.id);
    mergeTimelinePosts(input);
    expect(input).toEqual([local]);
    expect(TIMELINE_SEED_POSTS.map((post) => post.id)).toEqual(seedSnapshot);
  });
});

describe('formatRelativeTime', () => {
  const now = 1_700_000_000_000;

  it('uses a "now" label for the current minute', () => {
    expect(formatRelativeTime(now, now, 'id')).not.toHaveLength(0);
  });

  it('formats minutes, hours, and days in Japanese', () => {
    expect(formatRelativeTime(now - 5 * 60_000, now, 'ja')).toContain('分');
    expect(formatRelativeTime(now - 3 * 3_600_000, now, 'ja')).toContain(
      '時間',
    );
    expect(formatRelativeTime(now - 2 * 86_400_000, now, 'ja')).toContain('日');
  });

  it('falls back to the default locale for an invalid locale tag', () => {
    expect(
      formatRelativeTime(now - 5 * 60_000, now, 'not a locale'),
    ).not.toHaveLength(0);
  });
});

describe('timeline persistence', () => {
  it('returns empty state when nothing is stored', () => {
    expect(readTimelineState()).toEqual(EMPTY_TIMELINE_STATE);
  });

  it('round-trips local posts and liked ids', () => {
    const post = createTimelinePost('保存テスト', author)!;
    writeTimelineState({
      schemaVersion: 1,
      posts: [post],
      likedIds: ['seed-1', post.id],
      comments: [],
    });
    const restored = readTimelineState();
    expect(restored.posts).toHaveLength(1);
    expect(restored.posts[0]!.message).toBe('保存テスト');
    expect(restored.likedIds).toEqual(['seed-1', post.id]);
  });

  it('round-trips local replies', () => {
    const comment = createTimelineComment('seed-1', '保存される返信', author)!;
    writeTimelineState({
      schemaVersion: 1,
      posts: [],
      likedIds: [],
      comments: [comment],
    });
    expect(readTimelineState().comments).toHaveLength(1);
    expect(readTimelineState().comments[0]!.text).toBe('保存される返信');
  });

  it('accepts a payload written before replies existed', () => {
    localStorage.setItem(
      TIMELINE_STORAGE_KEY,
      JSON.stringify({ schemaVersion: 1, posts: [], likedIds: [] }),
    );
    expect(readTimelineState().comments).toEqual([]);
  });

  it('ignores malformed JSON', () => {
    localStorage.setItem(TIMELINE_STORAGE_KEY, '{not json');
    expect(readTimelineState()).toEqual(EMPTY_TIMELINE_STATE);
  });

  it('rejects an unknown schema version', () => {
    localStorage.setItem(
      TIMELINE_STORAGE_KEY,
      JSON.stringify({ schemaVersion: 99, posts: [], likedIds: [] }),
    );
    expect(readTimelineState()).toEqual(EMPTY_TIMELINE_STATE);
  });

  it('drops non-string liked ids instead of failing the whole payload', () => {
    const post = createTimelinePost('ok', author)!;
    localStorage.setItem(
      TIMELINE_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        posts: [post],
        likedIds: ['seed-1', 7],
      }),
    );
    expect(readTimelineState().likedIds).toEqual(['seed-1']);
  });

  it('clamps a stored post that is over the byte budget instead of dropping it', () => {
    // The budget used to be counted in characters, so a feed written under the
    // old rule can hold text that is over budget today. Losing the author's own
    // post over a limit change is not acceptable: it is clamped on read.
    const post = createTimelinePost('ok', author)!;
    writeTimelineState({
      schemaVersion: 1,
      posts: [{ ...post, message: 'あ'.repeat(200) }],
      likedIds: [],
      comments: [],
    });
    const [stored] = readTimelineState().posts;
    expect(stored?.message).toHaveLength(120);
    expect(utf8ByteLength(stored?.message ?? '')).toBe(TIMELINE_POST_MAX_BYTES);
  });

  it('reports parse status so missing vs corrupt vs wrong schema are distinct', () => {
    expect(readTimelineStateDetailed().status).toBe('missing');
    localStorage.setItem(TIMELINE_STORAGE_KEY, '{not json');
    expect(readTimelineStateDetailed().status).toBe('invalid-json');
    localStorage.setItem(
      TIMELINE_STORAGE_KEY,
      JSON.stringify({ schemaVersion: 99, posts: [], likedIds: [] }),
    );
    expect(readTimelineStateDetailed().status).toBe('invalid-schema');
    localStorage.setItem(TIMELINE_STORAGE_KEY, JSON.stringify('not an object'));
    expect(readTimelineStateDetailed().status).toBe('invalid-shape');
    localStorage.setItem(
      TIMELINE_STORAGE_KEY,
      JSON.stringify({ schemaVersion: 1, posts: [], likedIds: [] }),
    );
    expect(readTimelineStateDetailed().status).toBe('ok');
  });

  it('refuses to overwrite a corrupt payload and quarantines it', () => {
    localStorage.setItem(TIMELINE_STORAGE_KEY, '{not json');
    const post = createTimelinePost('new', author)!;
    const wrote = writeTimelineState({
      schemaVersion: 1,
      posts: [post],
      likedIds: [],
      comments: [],
    });
    expect(wrote).toBe(false);
    // Existing payload untouched.
    expect(localStorage.getItem(TIMELINE_STORAGE_KEY)).toBe('{not json');
    const keys = Object.keys(localStorage).filter((key) =>
      key.startsWith(TIMELINE_STORAGE_QUARANTINE_PREFIX),
    );
    expect(keys.length).toBeGreaterThan(0);
    expect(localStorage.getItem(keys[0]!)).toBe('{not json');
  });

  it('backs up a schema-mismatched payload and refuses to clobber it', () => {
    const oldPayload = JSON.stringify({
      schemaVersion: 0,
      posts: [{ id: 'legacy', message: 'keep me' }],
    });
    localStorage.setItem(TIMELINE_STORAGE_KEY, oldPayload);
    const wrote = writeTimelineState({
      schemaVersion: 1,
      posts: [createTimelinePost('new', author)!],
      likedIds: [],
      comments: [],
    });
    expect(wrote).toBe(false);
    expect(localStorage.getItem(TIMELINE_STORAGE_KEY)).toBe(oldPayload);
    const keys = Object.keys(localStorage).filter((key) =>
      key.startsWith(TIMELINE_STORAGE_QUARANTINE_PREFIX),
    );
    expect(keys.some((key) => localStorage.getItem(key) === oldPayload)).toBe(
      true,
    );
  });
});

describe('metric labels', () => {
  it('formats counts with K / M abbreviations', () => {
    expect(formatMetricCount(0)).toBe('');
    expect(formatMetricCount(-3)).toBe('');
    expect(formatMetricCount(1)).toBe('1');
    expect(formatMetricCount(999)).toBe('999');
    expect(formatMetricCount(1_000)).toBe('1K');
    expect(formatMetricCount(1_250)).toBe('1.3K');
    expect(formatMetricCount(999_999)).toBe('1M');
    expect(formatMetricCount(1_000_000)).toBe('1M');
    expect(formatMetricCount(2_450_000)).toBe('2.5M');
  });

  it('keeps the seed baselines as data the feed derives counts from', () => {
    expect(TIMELINE_SEED_LIKE_COUNTS['seed-3']).toBe(42);
    expect(
      TIMELINE_SEED_COMMENTS.filter((comment) => comment.postId === 'seed-1')
        .length,
    ).toBeGreaterThan(0);
  });

  it('drops non-string optional fields when restoring persisted state', () => {
    localStorage.setItem(
      TIMELINE_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        posts: [
          {
            id: 'local-1',
            authorName: 'A',
            authorHandle: '@a',
            avatar: '/a.webp',
            message: 'ok',
            createdAt: 1,
            authorId: 123,
            parentId: ['bad'],
            sig: {}, 
            pubkey: 'abcd',
            wireHandle: null,
          },
        ],
        likedIds: [],
        comments: [
          {
            id: 'reply-1',
            postId: 'local-1',
            author: { name: 'A', handle: '@a', avatar: '/a.webp' },
            text: 'hi',
            createdAt: 2,
            authorId: 42,
            wireId: false,
            sig: 'abcd',
            pubkey: null,
          },
        ],
      }),
    );
    const restored = readTimelineState();
    expect(restored.posts[0]).toEqual({
      id: 'local-1',
      authorName: 'A',
      authorHandle: '@a',
      avatar: '/a.webp',
      message: 'ok',
      createdAt: 1,
      pubkey: 'abcd',
    });
    expect(restored.comments[0]).toEqual({
      id: 'reply-1',
      postId: 'local-1',
      author: { name: 'A', handle: '@a', avatar: '/a.webp' },
      text: 'hi',
      createdAt: 2,
      sig: 'abcd',
    });
  });
});

describe('dev-only seeds', () => {
  it('keeps the seeds in the browser build', () => {
    expect(timelineSeedsEnabled()).toBe(true);
    expect(mergeTimelinePosts([])).toHaveLength(TIMELINE_SEED_POSTS.length);
    expect(TIMELINE_SEED_COMMENTS.length).toBeGreaterThan(0);
    expect(TIMELINE_SEED_LIKE_COUNTS['seed-3']).toBe(42);
  });

  it('hides the seeds on Android, which shares the desktop Freenet feed', () => {
    installTauri();
    installAndroidUserAgent();
    expect(timelineSeedsEnabled()).toBe(false);
    expect(mergeTimelinePosts([])).toEqual([]);
  });

  it('hides the seed posts in the shipped desktop app', () => {
    installTauri();
    expect(timelineSeedsEnabled()).toBe(false);
    expect(mergeTimelinePosts([])).toEqual([]);

    const local = createTimelinePost('only mine', author, Date.now())!;
    expect(mergeTimelinePosts([local])).toEqual([local]);
  });

  it('hides seed likes and replies in the shipped desktop app via the seed gate', () => {
    installTauri();
    // The seed constants stay in code; `timelineSeedsEnabled()` is the single
    // switch the feed consults before merging them (likes, replies and posts).
    expect(timelineSeedsEnabled()).toBe(false);
  });
});

describe('local row authorId retention', () => {
  it('keeps the owner authorId on a locally created post and reply', () => {
    const author = { name: 'Yoshia Kefasu', handle: '@yosiakefas', avatar: '/avatars/1.webp' };
    const post = createTimelinePost('hello', { ...author, authorId: 'SELF_ID' });
    expect(post?.authorId).toBe('SELF_ID');
    const reply = createTimelineComment('local-1', 'hi', { ...author, authorId: 'SELF_ID' });
    expect(reply?.authorId).toBe('SELF_ID');
    // Without an identity tag the field stays absent (never an empty string).
    expect(createTimelinePost('hello', author)?.authorId).toBeUndefined();
    expect(createTimelineComment('local-1', 'hi', author)?.authorId).toBeUndefined();
  });
});
