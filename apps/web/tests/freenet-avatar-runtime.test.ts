/**
 * Shared avatars — runtime wiring (unit).
 * ---------------------------------------------------------------------------
 * `loadFeedProfileAvatars` is the piece that decides WHEN a cached avatar is
 * read, and the review of §10.7 ③ found that decision broken: two independent
 * "already asked" gates (one in the runtime, one in the feed) meant the version
 * replacement inside `FreenetAvatarUrls` was unreachable, so an author who
 * changed their picture kept the old one for the whole session.
 *
 * These tests pin the contract of that function and its two companions:
 *
 *   1. an author is read ONCE per session — a second call does no IPC at all;
 *   2. a FAILED read is retried (and reported as `failed`), while "this author
 *      shares no picture" is a final answer with `failed: false`;
 *   3. `null` in the result means "no URL", so the caller can drop one that was
 *      revoked;
 *   4. `invalidateFeedProfileAvatars` / a profile version rise make the next
 *      read see the NEW bytes (review MED 2);
 *   5. `readOwnSharedAvatar` answers the previously published picture, which the
 *      editor republishes when a re-encode fails (review Q1);
 *   6. no Tauri runtime → nothing is read and nothing throws.
 *
 * Only the IPC and trace bridges are fakes; the base64 decoding, the 64 KiB cap
 * and the object-URL cache are the real modules.
 * ---------------------------------------------------------------------------
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test';

interface Row {
  authorId: string;
  version: number;
  avatarMime: string;
  avatarBase64: string;
}

const state = {
  rows: [] as Row[],
  readFails: false,
  reads: [] as string[][],
  traces: [] as string[],
  tauri: true,
  android: false,
  identityStatus: null as Record<string, unknown> | null,
};

mock.module('@/features/player/tauri-bridge', () => ({
  isTauri: () => state.tauri,
  isAndroid: () => state.android,
  dbGetFreenetProfileAvatars: async (authorIds: string[]): Promise<Row[]> => {
    state.reads.push([...authorIds]);
    if (state.readFails) throw new Error('command not allowed');
    return state.rows.filter((row) => authorIds.includes(row.authorId));
  },
  dbGetFreenetProfiles: async (): Promise<unknown[]> => [],
  dbUpsertFreenetProfile: async (): Promise<unknown> => ({}),
}));

mock.module('@/features/trace/trace-logger', () => ({
  trace: (scope: string, event: string): void => {
    state.traces.push(`${scope}/${event}`);
  },
  traceError: (): void => {},
  tracedInvoke: async (command: string): Promise<unknown> => {
    if (command === 'freenet_identity_status') return state.identityStatus;
    throw new Error(`unexpected command ${command}`);
  },
}));

const {
  hydrateLocalProfileFromFreenet,
  invalidateFeedProfileAvatars,
  loadFeedProfileAvatars,
  readOwnSharedAvatar,
} = await import('@/features/timeline/freenet-profile-runtime');

/** Base64 of `size` zero bytes — content is irrelevant, only the length is. */
function base64OfSize(size: number): string {
  return Buffer.alloc(size).toString('base64');
}

function row(authorId: string, version: number, size = 16): Row {
  return { authorId, version, avatarMime: 'image/webp', avatarBase64: base64OfSize(size) };
}

beforeEach(() => {
  state.rows = [];
  state.readFails = false;
  state.reads = [];
  state.traces = [];
  state.tauri = true;
  state.android = false;
  state.identityStatus = null;
  // One URL cache for the whole module, so each test starts from a known state.
  invalidateFeedProfileAvatars([
    'author-a',
    'author-b',
    'author-null',
    'author-other',
  ]);
});

describe('loadFeedProfileAvatars', () => {
  it('reads an author once and reuses the URL afterwards', async () => {
    state.rows = [row('author-a', 1)];
    const first = await loadFeedProfileAvatars(['author-a']);
    expect(first.failed).toBe(false);
    expect(first.urls.get('author-a')?.startsWith('blob:')).toBe(true);
    expect(state.reads).toHaveLength(1);

    const second = await loadFeedProfileAvatars(['author-a']);
    // Same URL, and no second IPC: the feed re-renders on every notification.
    expect(second.urls.get('author-a')).toBe(first.urls.get('author-a')!);
    expect(state.reads).toHaveLength(1);
  });

  it('reports "no avatar" as null with failed: false (a final answer)', async () => {
    const resolved = await loadFeedProfileAvatars(['author-null']);
    expect(resolved.failed).toBe(false);
    expect(resolved.urls.has('author-null')).toBe(true);
    expect(resolved.urls.get('author-null')).toBeNull();

    // A completed read is not retried: re-reading every author without a picture
    // would be one IPC per feed update, forever.
    await loadFeedProfileAvatars(['author-null']);
    expect(state.reads).toHaveLength(1);
  });

  it('reports a failed read and retries it next time', async () => {
    state.readFails = true;
    const failed = await loadFeedProfileAvatars(['author-a']);
    expect(failed.failed).toBe(true);
    expect(failed.urls.size).toBe(0);
    // Traced, because a rejected command (a missing ACL entry) looks exactly
    // like "this author shares nothing".
    expect(state.traces).toContain('profile/freenet_avatar_cache_read_failed');

    // The retry succeeds: a failed read must not latch the author for the
    // whole session.
    state.readFails = false;
    state.rows = [row('author-a', 1)];
    const retried = await loadFeedProfileAvatars(['author-a']);
    expect(retried.failed).toBe(false);
    expect(retried.urls.get('author-a')?.startsWith('blob:')).toBe(true);
    expect(state.reads).toHaveLength(2);
  });

  it('refuses an oversized cached avatar (fail-closed)', async () => {
    state.rows = [row('author-a', 1, 64 * 1024 + 1)];
    const resolved = await loadFeedProfileAvatars(['author-a']);
    expect(resolved.urls.get('author-a')).toBeNull();
  });

  it('sees new bytes after a version rise (review MED 2)', async () => {
    state.rows = [row('author-a', 1)];
    const before = await loadFeedProfileAvatars(['author-a']);
    const oldUrl = before.urls.get('author-a')!;

    // The author republishes: a newer version with different bytes, and the
    // profile path invalidates the cache entry when it discovers the rise.
    state.rows = [{ ...row('author-a', 2), avatarBase64: base64OfSize(24) }];
    invalidateFeedProfileAvatars(['author-a']);

    const after = await loadFeedProfileAvatars(['author-a']);
    expect(after.urls.get('author-a')).not.toBeNull();
    expect(after.urls.get('author-a')).not.toBe(oldUrl);
    expect(state.reads).toHaveLength(2);
  });

  it('answers the current state without reading when nothing is pending', async () => {
    state.rows = [row('author-a', 1)];
    await loadFeedProfileAvatars(['author-a']);
    // A later call for the same author plus a new one only reads the new one.
    state.rows = [...state.rows, row('author-b', 1)];
    const resolved = await loadFeedProfileAvatars(['author-a', 'author-b']);
    expect(resolved.urls.get('author-a')?.startsWith('blob:')).toBe(true);
    expect(resolved.urls.get('author-b')?.startsWith('blob:')).toBe(true);
    expect(state.reads).toHaveLength(2);
    expect(state.reads[1]).toEqual(['author-b']);
  });

  it('reads nothing in a plain browser (no Tauri runtime)', async () => {
    state.tauri = false;
    const web = await loadFeedProfileAvatars(['author-a']);
    expect(web.failed).toBe(false);
    expect(web.urls.size).toBe(0);
    expect(state.reads).toHaveLength(0);
  });

  it('reads avatars on Android, which shares the desktop Tauri runtime', async () => {
    state.tauri = true;
    state.android = true;
    state.rows = [row('author-a', 1)];
    const android = await loadFeedProfileAvatars(['author-a']);
    expect(android.urls.get('author-a')?.startsWith('blob:')).toBe(true);
    expect(state.reads).toHaveLength(1);
  });
});

describe('hydrateLocalProfileFromFreenet dirty retry', () => {
  it('attempts one publish retry and keeps local edits when the retry fails (fail-soft)', async () => {
    localStorage.setItem(
      'entei.profile.v1',
      JSON.stringify({
        schemaVersion: 1,
        name: 'Offline Edit',
        username: 'offline_edit',
        bio: 'offline bio',
        avatar: '/avatars/3.webp',
      }),
    );
    localStorage.setItem('entei.profile.sync.v1', JSON.stringify({ dirty: true }));
    try {
      state.identityStatus = null; // no identity → publish retry cannot succeed
      const hydrated = await hydrateLocalProfileFromFreenet('author-a');
      expect(hydrated).toBe(false);
      // The retry was attempted (publish path traced) and the local edit stays
      // protected/dirty.
      expect(state.traces).toContain('profile/freenet_profile_no_identity');
      expect(state.traces).toContain('profile/freenet_profile_hydration_skipped_unpublished');
      expect(localStorage.getItem('entei.profile.sync.v1')).toBe('{"dirty":true}');
      expect(JSON.parse(localStorage.getItem('entei.profile.v1')!).name).toBe('Offline Edit');
    } finally {
      localStorage.removeItem('entei.profile.v1');
      localStorage.removeItem('entei.profile.sync.v1');
    }
  });
  it('aborts a bundled dirty retry when the previous shared avatar read fails (does not publish empty)', async () => {
    localStorage.setItem(
      'entei.profile.v1',
      JSON.stringify({
        schemaVersion: 1,
        name: 'Offline Edit',
        username: 'offline_edit',
        bio: 'offline bio',
        avatar: '/avatars/3.webp',
      }),
    );
    localStorage.setItem('entei.profile.sync.v1', JSON.stringify({ dirty: true }));
    try {
      state.identityStatus = { exists: true, unlocked: true, authorId: 'author-a' };
      state.readFails = true; // previous-avatar read IPC fails
      const hydrated = await hydrateLocalProfileFromFreenet('author-a');
      expect(hydrated).toBe(false);
      expect(state.traces).toContain('profile/freenet_avatar_previous_read_failed');
      expect(state.traces).toContain('profile/freenet_profile_hydration_skipped_unpublished');
      // Publish was not attempted with an empty avatar.
      expect(state.traces.some((event) => event.includes('freenet_profile_publish'))).toBe(false);
      expect(localStorage.getItem('entei.profile.sync.v1')).toBe('{"dirty":true}');
    } finally {
      localStorage.removeItem('entei.profile.v1');
      localStorage.removeItem('entei.profile.sync.v1');
    }
  });
});

describe('readOwnSharedAvatar (review Q1)', () => {
  it('returns the picture this identity already published', async () => {
    state.identityStatus = { exists: true, unlocked: true, authorId: 'author-a' };
    state.rows = [row('author-a', 3, 1_024)];
    const previous = await readOwnSharedAvatar();
    expect(previous?.startsWith('data:image/webp;base64,')).toBe(true);
    expect(state.reads[0]).toEqual(['author-a']);
  });

  it('returns null when there is nothing usable to republish', async () => {
    // No identity yet.
    expect(await readOwnSharedAvatar()).toBeNull();
    // An identity whose cache row carries no avatar.
    state.identityStatus = { exists: true, unlocked: true, authorId: 'author-a' };
    expect(await readOwnSharedAvatar()).toBeNull();
    // An oversized row: the same fail-closed cap as the display path.
    state.rows = [row('author-a', 1, 64 * 1024 + 1)];
    expect(await readOwnSharedAvatar()).toBeNull();
  });

  it('never throws when the read is rejected', async () => {
    state.identityStatus = { exists: true, unlocked: true, authorId: 'author-a' };
    state.readFails = true;
    expect(await readOwnSharedAvatar()).toBeNull();
    expect(state.traces).toContain('profile/freenet_avatar_previous_read_failed');
  });
});
