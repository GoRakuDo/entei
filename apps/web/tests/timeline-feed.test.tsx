/**
 * Tests for the Home timeline island (docs/FREENET_SOCIAL_TIMELINE.md phase 1).
 * Covers the composer → feed flow, the like toggle, and local persistence.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import TimelineFeed, {
  INITIAL_VISIBLE_POSTS,
  LOAD_MORE_STEP,
  NEW_POSTS_POLL_INTERVAL_MS,
  PULL_REFRESH_MAX,
  PULL_REFRESH_THRESHOLD,
  threadHistoryAction,
  timelinePostFromState,
} from '@/components/home/TimelineFeed';
import {
  TIMELINE_POST_MAX_BYTES,
  TIMELINE_SEED_COMMENTS,
  TIMELINE_SEED_POSTS,
  TIMELINE_STORAGE_KEY,
  readTimelineState,
  type TimelinePost,
} from '@/features/timeline/timeline-store';
import {
  FREENET_OWNER_AUTHOR_ID,
  FreenetTimelineClient,
  utcDayLabel,
  type FreenetTimelineRecord,
} from '@/features/timeline/freenet-timeline';
import {
  DISCORD_USER_ID_STORAGE_KEY,
  OWNER_DISCORD_USER_ID,
} from '@/features/onboarding/discord-user-id';
import { TIMELINE_DELETED_IDS_KEY, CANONICAL_ID_MAP_KEY } from '@/features/timeline/timeline-store';
import {
  HISTORY_INDEX_KEY,
  historyAvailability,
  readHistoryIndex,
} from '@/features/window/titlebar-history';

// The delete flow talks to sonner and the Freenet identity commands; both are
// stubbed here so the UI flow (optimistic removal, publish call, restore on
// failure) is what the tests pin. Defaults keep the real behaviour (no identity
// outside Tauri → null) for every other test in this file.
const toast = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
}));
vi.mock('sonner', () => ({ toast }));

const identityStub = vi.hoisted(() => ({
  status: null as {
    exists: boolean;
    unlocked: boolean;
    authorId: string | null;
    pubkeyHex: string | null;
    profileContractId: string | null;
  } | null,
  signed: null as FreenetTimelineRecord | null,
  signInputs: [] as Array<Record<string, unknown>>,
}));
vi.mock('@/features/timeline/freenet-identity', async () => {
  const actual = await import('@/features/timeline/freenet-identity');
  return {
    ...actual,
    fetchFreenetIdentityStatus: async () => identityStub.status,
    signFreenetTimelineRecord: async (input: Record<string, unknown>) => {
      identityStub.signInputs.push(input);
      return identityStub.signed;
    },
  };
});

/** The one joined shadcn-style box of a composer, by its form class. */
function inputGroup(container: HTMLElement, formClass: string) {
  const group = container.querySelector(
    `${formClass} [data-slot='input-group']`,
  );
  expect(group).not.toBeNull();
  return group as HTMLElement;
}

function renderFeed() {
  return render(<TimelineFeed />);
}

/** Store `count` local posts (newest first) so the feed needs paging. */
function seedLocalPosts(count: number): TimelinePost[] {
  const base = Date.now();
  const posts: TimelinePost[] = Array.from({ length: count }, (_, index) => ({
    id: `local-seed-${index}`,
    authorName: 'Kitsune-A9K2',
    authorHandle: '@kitsune_a9k2',
    avatar: '/avatars/3.webp',
    message: `ローカル投稿 ${index}`,
    createdAt: base - index * 1_000,
  }));
  localStorage.setItem(
    TIMELINE_STORAGE_KEY,
    JSON.stringify({ schemaVersion: 1, posts, likedIds: [] }),
  );
  return posts;
}

/** Pretend to be a desktop viewport (the pill is desktop-only). */
function stubDesktop(isDesktop: boolean) {
  vi.stubGlobal(
    'matchMedia',
    (query: string) =>
      ({
        matches: query.includes('min-width') ? isDesktop : !isDesktop,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList,
  );
}

/** Minimal IntersectionObserver double so the sentinel can be fired by hand. */
class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  readonly callback: IntersectionObserverCallback;

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
    FakeIntersectionObserver.instances.push(this);
  }

  observe(): void {}

  unobserve(): void {}

  disconnect(): void {}

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }

  /** Pretend the sentinel scrolled into view. */
  enter(): void {
    this.callback(
      [{ isIntersecting: true } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    );
  }
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.lang = 'id';
  FakeIntersectionObserver.instances = [];
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  identityStub.status = null;
  identityStub.signed = null;
  identityStub.signInputs = [];
  toast.error.mockClear();
  // Each test starts on a fresh FEED entry: the history is shared by the whole
  // file, and the island now restores the thread an entry points at, so a
  // marker left behind by an earlier test would open a thread on mount.
  window.history.replaceState({ index: 0 }, '');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('TimelineFeed', () => {
  it('renders the composer placeholder and the seeded posts', async () => {
    renderFeed();
    // The feed paints only after the first-run gate resolves (a microtask in
    // the browser), so the composer is awaited rather than read synchronously.
    expect(
      await screen.findByPlaceholderText('Tulis di sini untuk membuat pos!'),
    ).toBeTruthy();
    const items = await screen.findAllByRole('listitem');
    expect(items).toHaveLength(TIMELINE_SEED_POSTS.length);
    expect(screen.getByText(TIMELINE_SEED_POSTS[0]!.message)).toBeTruthy();
  });

  it('exposes exactly one h1 and points the avatars at the rounded hexagon clip', async () => {
    const { container } = renderFeed();
    await screen.findAllByRole('listitem');
    const headings = container.querySelectorAll('h1');
    expect(headings).toHaveLength(1);
    expect(headings[0]!.getAttribute('id')).toBe('entei-timeline-heading');

    const clips = [...container.querySelectorAll('clipPath')];
    expect(clips.length).toBeGreaterThan(0);
    const clipIds = clips.map((clip) => clip.getAttribute('id'));
    // Per-instance ids: no duplicated document id for the shared contour.
    expect(new Set(clipIds).size).toBe(clipIds.length);
    for (const clip of clips) {
      expect(clip.getAttribute('clipPathUnits')).toBe('objectBoundingBox');
      // Smooth rounded corners: the contour uses quadratic joins, not sharp vertices.
      expect(clip.querySelector('path')?.getAttribute('d')).toContain('Q');
    }

    const avatars = [...container.querySelectorAll('span.entei-hex-avatar')];
    expect(avatars.length).toBeGreaterThan(0);
    for (const avatar of avatars) {
      const referenced = /url\("?#([^)"]+)"?\)/.exec(avatar.getAttribute('style') ?? '')?.[1];
      expect(referenced).toBeTruthy();
      expect(clipIds).toContain(referenced!);
    }
  });

  it('keeps Publish disabled until the draft has content', async () => {
    renderFeed();
    const publish = await screen.findByRole('button', { name: 'Terbitkan pos' });
    expect(publish.hasAttribute('disabled')).toBe(true);
    fireEvent.change(await screen.findByPlaceholderText('Tulis di sini untuk membuat pos!'), {
      target: { value: 'こんにちは' },
    });
    expect(publish.hasAttribute('disabled')).toBe(false);
  });

  it('publishes a post to the top of the feed and persists it', async () => {
    renderFeed();
    // The feed now loads its store asynchronously (desktop reads SQLite), so
    // wait for the initial render before interacting, as the other tests do.
    await screen.findAllByRole('listitem');
    const textarea = screen.getByPlaceholderText('Tulis di sini untuk membuat pos!');
    fireEvent.change(textarea, { target: { value: '  はじめてのポスト  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Terbitkan pos' }));

    await waitFor(() => {
      expect(screen.getAllByRole('listitem')).toHaveLength(
        TIMELINE_SEED_POSTS.length + 1,
      );
    });

    const items = screen.getAllByRole('listitem');
    expect(items[0]!.textContent).toContain('はじめてのポスト');
    expect((textarea as HTMLTextAreaElement).value).toBe('');

    const stored = readTimelineState();
    expect(stored.posts).toHaveLength(1);
    expect(stored.posts[0]!.message).toBe('はじめてのポスト');
    expect(stored.posts[0]!.authorName.length).toBeGreaterThan(0);
  });

  it('restores published posts from localStorage on mount', async () => {
    localStorage.setItem(
      TIMELINE_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        posts: [
          {
            id: 'local-1',
            authorName: 'Kitsune-A9K2',
            authorHandle: '@kitsune_a9k2',
            avatar: '/avatars/3.webp',
            message: '復元されたポスト',
            createdAt: Date.now(),
          },
        ],
        likedIds: [],
      }),
    );

    renderFeed();
    await screen.findByText('復元されたポスト');
    expect(screen.getAllByRole('listitem')).toHaveLength(
      TIMELINE_SEED_POSTS.length + 1,
    );
  });

  it('merges replies stored by another tab when publishing', async () => {
    // A reply another tab already wrote; the feed's React state knows nothing
    // about it, so only a merge at write time keeps it.
    localStorage.setItem(
      TIMELINE_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        posts: [],
        likedIds: [],
        comments: [
          {
            id: 'reply-other-tab',
            postId: 'seed-1',
            author: { name: 'Yuki-H2M8', handle: '@yuki_h2m8', avatar: '/avatars/7.webp' },
            text: '別タブの返信',
            createdAt: Date.now(),
          },
        ],
      }),
    );

    renderFeed();
    await screen.findAllByRole('listitem');
    fireEvent.change(
      screen.getByPlaceholderText('Tulis di sini untuk membuat pos!'),
      { target: { value: '返信を消さない投稿' } },
    );
    fireEvent.click(screen.getByRole('button', { name: 'Terbitkan pos' }));

    await waitFor(() => {
      expect(readTimelineState().posts).toHaveLength(1);
    });
    expect(readTimelineState().comments.map((comment) => comment.text)).toEqual(
      ['別タブの返信'],
    );
  });

  it('merges replies stored by another tab when toggling a like', async () => {
    renderFeed();
    const likeButtons = await screen.findAllByRole('button', { name: /^Suka/ });

    localStorage.setItem(
      TIMELINE_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        posts: [],
        likedIds: [],
        comments: [
          {
            id: 'reply-like-merge',
            postId: 'seed-2',
            author: { name: 'Sora-T4P1', handle: '@sora_t4p1', avatar: '/avatars/11.webp' },
            text: 'いいね時の返信',
            createdAt: Date.now(),
          },
        ],
      }),
    );

    fireEvent.click(likeButtons[0]!);

    await waitFor(() => {
      expect(readTimelineState().likedIds).toHaveLength(1);
    });
    expect(readTimelineState().comments.map((comment) => comment.text)).toEqual(
      ['いいね時の返信'],
    );
  });

  it('keeps every Bagikan button disabled and never writes to the clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    renderFeed();
    await screen.findAllByRole('listitem');

    const shareButtons = screen.getAllByRole('button', { name: 'Bagikan' });
    expect(shareButtons.length).toBeGreaterThan(0);
    for (const button of shareButtons) {
      expect(button.hasAttribute('disabled')).toBe(true);
      fireEvent.click(button);
    }
    expect(writeText).not.toHaveBeenCalled();

    // The thread's own Bagikan is inert too.
    fireEvent.click(screen.getByText(TIMELINE_SEED_POSTS[0]!.message));
    const detailShare = screen.getByRole('button', { name: 'Bagikan' });
    expect(detailShare.hasAttribute('disabled')).toBe(true);
    fireEvent.click(detailShare);
    expect(writeText).not.toHaveBeenCalled();
  });

  it('likes once (append-only): the active button stays Like/gold and a second press is a no-op', async () => {
    renderFeed();
    const likeButtons = await screen.findAllByRole('button', { name: /^Suka/ });
    const first = likeButtons[0]!;
    expect(first.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(first);
    await waitFor(() => {
      expect(readTimelineState().likedIds).toHaveLength(1);
    });
    // Append-only contract: no Unlike label; the active state is aria-pressed.
    expect(
      screen.queryAllByRole('button', { name: /^Batalkan suka/ }),
    ).toHaveLength(0);
    await waitFor(() => {
      expect(
        screen.getAllByRole('button', { name: /^Suka/ })[0]!.getAttribute(
          'aria-pressed',
        ),
      ).toBe('true');
    });
    const active = screen.getAllByRole('button', { name: /^Suka/ })[0]!;
    // Pressing an already-active like does nothing (no toggle-off, no error).
    fireEvent.click(active);
    await waitFor(() => {
      expect(readTimelineState().likedIds).toHaveLength(1);
      expect(active.getAttribute('aria-pressed')).toBe('true');
    });
  });
});

describe('TimelineFeed — infinite scroll', () => {
  it('renders only the first page, then appends older posts and closes the feed', async () => {
    seedLocalPosts(8); // 8 local + 4 seeds = 12 posts
    renderFeed();

    await waitFor(() => {
      expect(screen.getAllByRole('listitem')).toHaveLength(
        INITIAL_VISIBLE_POSTS,
      );
    });
    expect(screen.queryByText('Tidak ada pos lain')).toBeNull();

    await act(async () => {
      FakeIntersectionObserver.instances.at(-1)!.enter();
    });
    expect(screen.getAllByRole('listitem')).toHaveLength(
      INITIAL_VISIBLE_POSTS + LOAD_MORE_STEP,
    );

    await act(async () => {
      FakeIntersectionObserver.instances.at(-1)!.enter();
    });
    expect(screen.getAllByRole('listitem')).toHaveLength(12);
    expect(screen.getByText('Tidak ada pos lain')).toBeTruthy();
  });

  it('shows the terminal label immediately when everything fits on one page', async () => {
    renderFeed();
    await waitFor(() => {
      expect(screen.getAllByRole('listitem')).toHaveLength(
        TIMELINE_SEED_POSTS.length,
      );
    });
    expect(screen.getByText('Tidak ada pos lain')).toBeTruthy();
  });
});

describe('TimelineFeed — pull to refresh', () => {
  function pullSection(container: HTMLElement): HTMLElement {
    const root = container.querySelector('.entei-timeline-root');
    expect(root).not.toBeNull();
    return root as HTMLElement;
  }

  function indicator(container: HTMLElement): HTMLElement {
    const node = container.querySelector('.entei-timeline-pull');
    expect(node).not.toBeNull();
    return node as HTMLElement;
  }

  it('tracks the finger and refreshes the feed past the threshold', async () => {
    const { container } = renderFeed();
    await screen.findAllByRole('listitem');
    const root = pullSection(container);

    // A post written while the reader is on the page (another tab / later sync).
    const incoming: TimelinePost = {
      id: 'local-incoming',
      authorName: 'Yuki-H2M8',
      authorHandle: '@yuki_h2m8',
      avatar: '/avatars/7.webp',
      message: '新着ポスト',
      createdAt: Date.now(),
    };
    localStorage.setItem(
      TIMELINE_STORAGE_KEY,
      JSON.stringify({ schemaVersion: 1, posts: [incoming], likedIds: [] }),
    );

    fireEvent.touchStart(root, { touches: [{ clientY: 0 }] });
    fireEvent.touchMove(root, {
      touches: [{ clientY: PULL_REFRESH_THRESHOLD + 10 }],
    });

    expect(indicator(container).dataset.state).toBe('ready');
    expect(indicator(container).style.height).toBe(
      `${PULL_REFRESH_THRESHOLD + 10}px`,
    );
    expect(screen.getByText('Tarik untuk memperbarui')).toBeTruthy();

    fireEvent.touchEnd(root);

    await waitFor(() => {
      expect(indicator(container).dataset.state).toBe('refreshing');
    });
    expect(screen.getByText('Memperbarui…')).toBeTruthy();
    await screen.findByText('新着ポスト');

    // The indicator collapses again once the refresh settles.
    await waitFor(
      () => {
        expect(indicator(container).dataset.state).toBe('idle');
      },
      { timeout: 2_000 },
    );
  });

  it('caps the indicator height and does not refresh below the threshold', async () => {
    const { container } = renderFeed();
    await screen.findAllByRole('listitem');
    const root = pullSection(container);

    localStorage.setItem(
      TIMELINE_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        posts: [
          {
            id: 'local-ignored',
            authorName: 'Sora-T4P1',
            authorHandle: '@sora_t4p1',
            avatar: '/avatars/11.webp',
            message: '引っ張り不足',
            createdAt: Date.now(),
          },
        ],
        likedIds: [],
      }),
    );

    fireEvent.touchStart(root, { touches: [{ clientY: 0 }] });
    fireEvent.touchMove(root, { touches: [{ clientY: 400 }] });
    // Bounded so a hard drag cannot push the feed off screen.
    expect(indicator(container).style.height).toBe(`${PULL_REFRESH_MAX}px`);

    fireEvent.touchMove(root, {
      touches: [{ clientY: PULL_REFRESH_THRESHOLD - 30 }],
    });
    expect(indicator(container).dataset.state).toBe('idle');
    fireEvent.touchEnd(root);

    expect(indicator(container).dataset.state).toBe('idle');
    expect(screen.queryByText('引っ張り不足')).toBeNull();
  });

  it('retries the Freenet node when the feed is pulled', async () => {
    // The transport is stubbed at the prototype: the gesture is what is under
    // test here, not the socket.
    const subscribeSpy = vi
      .spyOn(FreenetTimelineClient.prototype, 'subscribe')
      .mockResolvedValue(false);
    const refreshSpy = vi
      .spyOn(FreenetTimelineClient.prototype, 'refresh')
      .mockResolvedValue(false);
    vi.spyOn(
      FreenetTimelineClient.prototype,
      'disconnect',
    ).mockImplementation(() => undefined);

    const { container } = renderFeed();
    await screen.findAllByRole('listitem');
    // The mount already started following the contract.
    expect(subscribeSpy).toHaveBeenCalledTimes(1);
    expect(refreshSpy).not.toHaveBeenCalled();

    const root = pullSection(container);
    fireEvent.touchStart(root, { touches: [{ clientY: 0 }] });
    fireEvent.touchMove(root, {
      touches: [{ clientY: PULL_REFRESH_THRESHOLD + 10 }],
    });
    fireEvent.touchEnd(root);

    // A pull is also "try the node again" — a disconnected client retries now.
    await waitFor(() => {
      expect(refreshSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('ignores a pull that starts while the page is already scrolled', async () => {
    const { container } = renderFeed();
    await screen.findAllByRole('listitem');
    const root = pullSection(container);

    const scrollSpy = vi.spyOn(window, 'scrollY', 'get').mockReturnValue(240);
    fireEvent.touchStart(root, { touches: [{ clientY: 0 }] });
    fireEvent.touchMove(root, { touches: [{ clientY: 200 }] });
    expect(indicator(container).dataset.state).toBe('idle');
    scrollSpy.mockRestore();
  });
});

describe('TimelineFeed — desktop new posts pill', () => {
  function storePosts(posts: TimelinePost[]): void {
    localStorage.setItem(
      TIMELINE_STORAGE_KEY,
      JSON.stringify({ schemaVersion: 1, posts, likedIds: [] }),
    );
  }

  function makePost(id: string, message: string): TimelinePost {
    return {
      id,
      authorName: 'Ren-K7C5',
      authorHandle: '@ren_k7c5',
      avatar: '/avatars/14.webp',
      message,
      createdAt: Date.now(),
    };
  }

  it('parks polled posts behind the pill and reveals them on click', async () => {
    vi.useFakeTimers();
    try {
      stubDesktop(true);
      // Fake timers freeze the Freenet connect timeout (5s), so the real
      // subscribe would never settle and the first-load skeleton would stay
      // up. Resolve the remote read immediately: this test is about the poll.
      vi.spyOn(FreenetTimelineClient.prototype, 'subscribe').mockResolvedValue(
        false,
      );
      vi.spyOn(
        FreenetTimelineClient.prototype,
        'disconnect',
      ).mockImplementation(() => undefined);
      const scrollTo = vi.fn();
      vi.stubGlobal('scrollTo', scrollTo);

      renderFeed();
      await act(async () => {
        vi.advanceTimersByTime(0);
      });
      expect(screen.getAllByRole('listitem')).toHaveLength(
        TIMELINE_SEED_POSTS.length,
      );

      storePosts([
        makePost('local-a', 'ポーリング新着A'),
        makePost('local-b', 'ポーリング新着B'),
      ]);

      await act(async () => {
        vi.advanceTimersByTime(NEW_POSTS_POLL_INTERVAL_MS);
      });

      // Parked, not injected: the reader keeps their scroll position.
      const pill = screen.getByRole('button', { name: 'Tampilkan 2 pos baru' });
      expect(screen.queryByText('ポーリング新着A')).toBeNull();

      await act(async () => {
        fireEvent.click(pill);
      });

      expect(screen.getByText('ポーリング新着A')).toBeTruthy();
      expect(screen.getByText('ポーリング新着B')).toBeTruthy();
      expect(
        screen.queryByRole('button', { name: 'Tampilkan 2 pos baru' }),
      ).toBeNull();
      expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('surfaces cross-tab storage writes without waiting for the poll', async () => {
    stubDesktop(true);
    renderFeed();
    await screen.findAllByRole('listitem');

    storePosts([makePost('local-tab', '別タブの投稿')]);
    fireEvent(
      window,
      new StorageEvent('storage', { key: TIMELINE_STORAGE_KEY }),
    );

    expect(
      await screen.findByRole('button', { name: 'Tampilkan 1 pos baru' }),
    ).toBeTruthy();
  });

  it('keeps a post published while the pill is pending', async () => {
    stubDesktop(true);
    renderFeed();
    await screen.findAllByRole('listitem');

    // Another tab writes a post: it parks behind the pill.
    storePosts([makePost('local-parked', '保留中の新着')]);
    fireEvent(
      window,
      new StorageEvent('storage', { key: TIMELINE_STORAGE_KEY }),
    );
    expect(
      await screen.findByRole('button', { name: 'Tampilkan 1 pos baru' }),
    ).toBeTruthy();

    // The reader publishes without touching the pill first.
    fireEvent.change(
      screen.getByPlaceholderText('Tulis di sini untuk membuat pos!'),
      { target: { value: 'ピル保留中の投稿' } },
    );
    fireEvent.click(screen.getByRole('button', { name: 'Terbitkan pos' }));

    // The pill is retired instead of adopting the pre-publish snapshot, so the
    // new post cannot vanish when the reader clicks it afterwards.
    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: 'Tampilkan 1 pos baru' }),
      ).toBeNull();
    });
    expect(screen.getByText('ピル保留中の投稿')).toBeTruthy();

    // Neither write is lost: the published and the parked post both persist.
    const stored = readTimelineState();
    expect(stored.posts.map((post) => post.message)).toEqual(
      expect.arrayContaining(['ピル保留中の投稿', '保留中の新着']),
    );
  });

  it('re-reads the store when the pill is clicked so nothing newer is dropped', async () => {
    stubDesktop(true);
    const scrollTo = vi.fn();
    vi.stubGlobal('scrollTo', scrollTo);

    renderFeed();
    await screen.findAllByRole('listitem');

    storePosts([makePost('local-first', 'ピル表示時の新着')]);
    fireEvent(
      window,
      new StorageEvent('storage', { key: TIMELINE_STORAGE_KEY }),
    );
    const pill = await screen.findByRole('button', {
      name: 'Tampilkan 1 pos baru',
    });

    // A second write lands after the snapshot was taken (no storage event is
    // delivered here), so only a fresh read can see it.
    storePosts([
      makePost('local-second', 'ピル待機中の追加投稿'),
      makePost('local-first', 'ピル表示時の新着'),
    ]);

    await act(async () => {
      fireEvent.click(pill);
    });

    expect(screen.getByText('ピル表示時の新着')).toBeTruthy();
    expect(screen.getByText('ピル待機中の追加投稿')).toBeTruthy();
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });
  });

  it('stays quiet on mobile viewports', async () => {
    vi.useFakeTimers();
    try {
      stubDesktop(false);
      renderFeed();
      await act(async () => {
        vi.advanceTimersByTime(0);
      });

      storePosts([makePost('local-mobile', 'モバイル新着')]);
      await act(async () => {
        vi.advanceTimersByTime(NEW_POSTS_POLL_INTERVAL_MS * 2);
      });

      expect(
        screen.queryByRole('button', { name: 'Tampilkan 1 pos baru' }),
      ).toBeNull();
      expect(screen.queryByText('モバイル新着')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('TimelineFeed — post detail', () => {
  const seedPost = TIMELINE_SEED_POSTS[0]!;

  it('opens the detail view when a post is clicked', async () => {
    const { container } = renderFeed();
    await screen.findAllByRole('listitem');

    fireEvent.click(screen.getByText(seedPost.message));

    // The feed is replaced by the thread: header title + focused post + back.
    expect(screen.getByRole('heading', { name: 'Komentar' })).toBeTruthy();
    // Detail mode drops the feed-level top padding so the sticky back-header
    // sits flush against the top edge instead of leaving an empty band.
    expect(
      container.querySelector('.entei-timeline-root--detail'),
    ).not.toBeNull();
    expect(
      screen.getByRole('button', { name: 'Kembali ke lini masa' }),
    ).toBeTruthy();
    expect(screen.queryByPlaceholderText('Tulis di sini untuk membuat pos!')).toBeNull();
    expect(screen.getByText(seedPost.message)).toBeTruthy();
  });

  it('reuses the feed card DOM for the focused post', async () => {
    const { container } = renderFeed();
    await screen.findAllByRole('listitem');

    // Capture the feed card's action-row labels before the thread replaces it.
    const feedCard = container.querySelector('.entei-timeline-post')!;
    const feedActions = Array.from(
      feedCard.querySelectorAll('.entei-timeline-post-actions > button'),
    ).map((button) => button.textContent ?? '');
    expect(feedCard.querySelector('.entei-timeline-post-open')).not.toBeNull();

    fireEvent.click(screen.getByText(seedPost.message));

    const detail = container.querySelector('.entei-timeline-detail-post')!;
    // Same inner grid + action row as the feed card, so nothing shifts.
    expect(detail.querySelector('.entei-timeline-post-open')).not.toBeNull();
    expect(detail.querySelector('.entei-timeline-post-main')).not.toBeNull();
    expect(detail.querySelector('.entei-timeline-detail-body')).not.toBeNull();

    const detailActions = Array.from(
      detail.querySelectorAll('.entei-timeline-post-actions > button'),
    );
    expect(detailActions.map((button) => button.textContent ?? '')).toEqual(
      feedActions,
    );
    // The thread's Comment pill shows the reply count but is inert.
    expect(detailActions[0]!.hasAttribute('disabled')).toBe(true);

    // Only the behaviour differs: the focused post is not a second click target.
    const open = detail.querySelector('.entei-timeline-post-open')!;
    expect(open.getAttribute('role')).toBeNull();
    expect(open.getAttribute('tabindex')).toBeNull();
  });

  it('opens the detail view from the Comment button', async () => {
    renderFeed();
    await screen.findAllByRole('listitem');

    // Scope to the feed card actions: the composer's comment opt-in toggle
    // also starts with "Komentar" in this locale.
    const firstCard = screen.getAllByRole('listitem')[0]!;
    fireEvent.click(
      within(firstCard).getAllByRole('button', { name: /^Komentar/ })[0]!,
    );

    expect(screen.getByRole('heading', { name: 'Komentar' })).toBeTruthy();
  });

  it('does not open the detail view from the Like button', async () => {
    renderFeed();
    await screen.findAllByRole('listitem');

    fireEvent.click(screen.getAllByRole('button', { name: /^Suka/ })[0]!);

    // The like action stops propagation, so the card's open handler never runs.
    expect(screen.queryByRole('heading', { name: 'Komentar' })).toBeNull();
    await waitFor(() => {
      expect(readTimelineState().likedIds).toHaveLength(1);
    });
  });

  it('opens the detail view when the card itself is clicked', async () => {
    renderFeed();
    await screen.findAllByRole('listitem');

    // Click the card container (not the head/body wrapper) to prove the whole
    // card is a target, including its padding.
    fireEvent.click(screen.getAllByRole('listitem')[0]!);

    expect(screen.getByRole('heading', { name: 'Komentar' })).toBeTruthy();
  });

  it('renders the seeded replies of the opened post', async () => {
    renderFeed();
    await screen.findAllByRole('listitem');
    fireEvent.click(screen.getByText(seedPost.message));

    const seeded = TIMELINE_SEED_COMMENTS.filter(
      (comment) => comment.postId === seedPost.id,
    );
    expect(seeded.length).toBeGreaterThan(0);
    for (const comment of seeded) {
      expect(screen.getByText(comment.text)).toBeTruthy();
    }
  });

  it('adds a reply to the thread and persists it', async () => {
    renderFeed();
    await screen.findAllByRole('listitem');
    fireEvent.click(screen.getByText(seedPost.message));

    const replyButton = screen.getByRole('button', { name: 'Kirim balasan' });
    expect(replyButton.hasAttribute('disabled')).toBe(true);

    fireEvent.change(screen.getByPlaceholderText('Balas dengan pos'), {
      target: { value: '  参考になりました  ' },
    });
    fireEvent.click(replyButton);

    const posted = await screen.findByText('参考になりました');
    expect(posted).toBeTruthy();
    // The composer resets after posting.
    expect(
      (screen.getByPlaceholderText('Balas dengan pos') as HTMLTextAreaElement)
        .value,
    ).toBe('');

    const stored = readTimelineState();
    expect(stored.comments).toHaveLength(1);
    expect(stored.comments[0]!.postId).toBe(seedPost.id);
    expect(stored.comments[0]!.text).toBe('参考になりました');
  });

  it('returns to the feed from the back button', async () => {
    renderFeed();
    await screen.findAllByRole('listitem');
    fireEvent.click(screen.getByText(seedPost.message));

    fireEvent.click(screen.getByRole('button', { name: 'Kembali ke lini masa' }));

    expect(
      screen.getByPlaceholderText('Tulis di sini untuk membuat pos!'),
    ).toBeTruthy();
    expect(screen.getAllByRole('listitem')).toHaveLength(
      TIMELINE_SEED_POSTS.length,
    );
    expect(screen.queryByRole('heading', { name: 'Komentar' })).toBeNull();
  });

  it('consumes the pushed history entry when closing the thread', async () => {
    // mockImplementation: a call-through spy makes jsdom queue a REAL async
    // traversal that would move the history cursor during the next test.
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    renderFeed();
    await screen.findAllByRole('listitem');
    fireEvent.click(screen.getByText(seedPost.message));

    expect(window.history.state?.enteiTimelinePost).toBe(seedPost.id);

    fireEvent.click(screen.getByRole('button', { name: 'Kembali ke lini masa' }));

    // The thread entry is popped instead of being left behind, so the browser
    // Back button still leaves the page in one press.
    expect(back).toHaveBeenCalledTimes(1);
    expect(
      screen.getByPlaceholderText('Tulis di sini untuk membuat pos!'),
    ).toBeTruthy();
  });

  it('advances the title bar history cursor when a thread opens', async () => {
    // The title bar's ← reads ONLY `enteiHistoryIndex`, so the entry `openPost`
    // pushes has to carry it or the desktop ← (the only exit on desktop) stays
    // inert. A pre-existing position must be preserved and stepped by one.
    window.history.replaceState(
      { index: 4, scrollX: 0, scrollY: 0, [HISTORY_INDEX_KEY]: 2 },
      '',
    );
    renderFeed();
    await screen.findAllByRole('listitem');
    fireEvent.click(screen.getByText(seedPost.message));

    const state = window.history.state as Record<string, unknown>;
    expect(state.enteiTimelinePost).toBe(seedPost.id);
    expect(readHistoryIndex(state)).toBe(3);
    // Router-owned keys survive the push.
    expect(state.index).toBe(4);
    expect(state.scrollX).toBe(0);
    expect(state.scrollY).toBe(0);
    expect(historyAvailability({ index: 3, max: 3 }).back).toBe(true);
  });

  it('starts the thread entry at index 1 when no cursor was written', async () => {
    window.history.replaceState({ index: 0 }, '');
    renderFeed();
    await screen.findAllByRole('listitem');
    fireEvent.click(screen.getByText(seedPost.message));

    expect(readHistoryIndex(window.history.state)).toBe(1);
  });

  it('announces the thread entry so the title bar repaints ← / →', async () => {
    // `pushState` fires neither popstate nor `astro:page-load`; the bar learns
    // about the new entry only from this event.
    const seen: string[] = [];
    const onChanged = (event: Event): void => {
      seen.push(event.type);
    };
    window.addEventListener('entei:history-changed', onChanged);
    try {
      renderFeed();
      await screen.findAllByRole('listitem');
      fireEvent.click(screen.getByText(seedPost.message));
    } finally {
      window.removeEventListener('entei:history-changed', onChanged);
    }

    expect(seen).toEqual(['entei:history-changed']);
  });

  it('leaves the thread on browser back (popstate)', async () => {
    renderFeed();
    await screen.findAllByRole('listitem');
    fireEvent.click(screen.getByText(seedPost.message));
    expect(screen.getByRole('heading', { name: 'Komentar' })).toBeTruthy();

    // A real back pops to the FEED entry, i.e. a state without the marker.
    window.history.replaceState({ index: 0 }, '');
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    expect(
      screen.getByPlaceholderText('Tulis di sini untuk membuat pos!'),
    ).toBeTruthy();
  });

  it('restores the thread when popstate lands on a thread entry (title bar forward)', async () => {
    // The title bar's → steps onto the entry `openPost` pushed. Reading the
    // entry's own marker is what keeps the markup and the history agreeing —
    // clearing the id unconditionally showed the feed while Back still left
    // the page.
    renderFeed();
    await screen.findAllByRole('listitem');
    fireEvent.click(screen.getByText(seedPost.message));
    const threadState = window.history.state as Record<string, unknown>;

    // Back to the feed entry...
    window.history.replaceState({ index: 0 }, '');
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(
      screen.getByPlaceholderText('Tulis di sini untuk membuat pos!'),
    ).toBeTruthy();

    // ...then forward onto the thread entry again.
    window.history.replaceState(threadState, '');
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(screen.getByRole('heading', { name: 'Komentar' })).toBeTruthy();
    expect(screen.getByText(seedPost.message)).toBeTruthy();
  });

  it('falls back to the feed when the entry points at a post that is gone', async () => {
    renderFeed();
    await screen.findAllByRole('listitem');
    fireEvent.click(screen.getByText(seedPost.message));
    expect(screen.getByRole('heading', { name: 'Komentar' })).toBeTruthy();

    // Another tab removed the post: the entry still names it, but there is no
    // thread to show, so the feed is the only sane view.
    window.history.replaceState(
      { index: 0, enteiTimelinePost: 'deleted-post' },
      '',
    );
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    expect(
      screen.getByPlaceholderText('Tulis di sini untuk membuat pos!'),
    ).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Komentar' })).toBeNull();
  });

  it('restores the thread the current history entry points at on mount', async () => {
    // A remount on a thread entry (ClientRouter return, reload) must show that
    // thread instead of dropping to the feed while the entry says "thread".
    window.history.replaceState(
      { index: 1, enteiTimelinePost: seedPost.id },
      '',
    );
    renderFeed();

    expect(await screen.findByRole('heading', { name: 'Komentar' })).toBeTruthy();
    expect(
      screen.queryByPlaceholderText('Tulis di sini untuk membuat pos!'),
    ).toBeNull();
  });

  it('pushes exactly ONE thread entry when the card is clicked twice', async () => {
    const push = vi.spyOn(window.history, 'pushState');
    renderFeed();
    await screen.findAllByRole('listitem');
    const card = screen.getAllByRole('listitem')[0]!;

    await act(async () => {
      fireEvent.click(card);
      fireEvent.click(card);
    });

    expect(push).toHaveBeenCalledTimes(1);
    expect(window.history.state?.enteiTimelinePost).toBe(seedPost.id);
  });

  it('replaces (never stacks) when the current entry already is a thread entry', async () => {
    // Two opens inside one event batch: the re-render has not landed, so the
    // `selectedPostId` guard cannot help — the entry itself is the signal.
    window.history.replaceState(
      { index: 0, enteiTimelinePost: 'deleted-post' },
      '',
    );
    const push = vi.spyOn(window.history, 'pushState');
    renderFeed();
    await screen.findAllByRole('listitem');

    fireEvent.click(screen.getAllByRole('listitem')[0]!);

    expect(push).not.toHaveBeenCalled();
    expect(window.history.state?.enteiTimelinePost).toBe(seedPost.id);
  });
});

describe('TimelineFeed — thread history entry contract', () => {
  it('reads the thread post id out of a history state', () => {
    expect(timelinePostFromState(null)).toBeNull();
    expect(timelinePostFromState({ index: 3 })).toBeNull();
    expect(timelinePostFromState({ enteiTimelinePost: 7 })).toBeNull();
    expect(timelinePostFromState({ enteiTimelinePost: 'abc' })).toBe('abc');
  });

  it('pushes a fresh entry and replaces an existing thread entry', () => {
    expect(threadHistoryAction(null)).toBe('push');
    expect(threadHistoryAction({ index: 2 })).toBe('push');
    expect(threadHistoryAction({ enteiTimelinePost: 'abc' })).toBe('replace');
  });
});

describe('TimelineFeed — block-end InputGroup composer', () => {
  const seedPost = TIMELINE_SEED_POSTS[0]!;

  /** The four shadcn slots, in the official DOM order. */
  function expectJoinedGroup(container: HTMLElement, formClass: string) {
    const group = inputGroup(container, formClass);
    const control = group.querySelector(
      'textarea[data-slot="input-group-control"]',
    );
    const addon = group.querySelector(
      '[data-slot="input-group-addon"][data-align="block-end"]',
    );
    const text = addon?.querySelector('[data-slot="input-group-text"]');
    const button = addon?.querySelector('[data-slot="input-group-button"]');

    expect(control).not.toBeNull();
    expect(addon).not.toBeNull();
    expect(button).not.toBeNull();
    // Addon follows the control so keyboard focus travels textarea → footer.
    expect(group.firstElementChild).toBe(control);
    expect(group.lastElementChild).toBe(addon);
    // The old detached action row is gone: the button lives inside the box.
    expect(container.querySelector('.entei-timeline-composer-actions')).toBeNull();
    expect(container.querySelector('.entei-timeline-reply-actions')).toBeNull();
    expect(container.querySelector('.entei-timeline-reply-box')).toBeNull();
    return { control: control as HTMLTextAreaElement, text, button };
  }

  it('joins the composer textarea, counter and Publish in one block-end box', async () => {
    const { container } = renderFeed();
    await screen.findAllByRole('listitem');
    const { control, text, button } = expectJoinedGroup(
      container,
      '.entei-timeline-composer',
    );

    expect(control.getAttribute('placeholder')).toBe(
      'Tulis di sini untuk membuat pos!',
    );
    expect(control.getAttribute('aria-label')).toBe(
      'Tulis di sini untuk membuat pos!',
    );
    // The byte budget cannot be expressed as `maxlength` (that counts
    // characters), so the control carries no attribute and the handler clamps.
    expect(control.getAttribute('maxlength')).toBeNull();
    expect(text?.textContent).toBe(`0/${TIMELINE_POST_MAX_BYTES}`);
    expect(text?.getAttribute('aria-hidden')).toBe('true');
    expect(button?.getAttribute('type')).toBe('submit');
    expect(button?.getAttribute('aria-label')).toBe('Terbitkan pos');
    expect(button?.hasAttribute('disabled')).toBe(true);
  });

  it('updates the counter live and keeps publishing inside the joined box', async () => {
    const { container } = renderFeed();
    await screen.findAllByRole('listitem');
    const { control, text, button } = expectJoinedGroup(
      container,
      '.entei-timeline-composer',
    );

    fireEvent.change(control, { target: { value: 'こんにちは' } });
    // 5 kana are 15 UTF-8 bytes, and the counter speaks bytes.
    expect(text?.textContent).toBe(`15/${TIMELINE_POST_MAX_BYTES}`);
    expect(button?.hasAttribute('disabled')).toBe(false);

    fireEvent.click(button as Element);
    await waitFor(() => {
      expect(screen.getAllByRole('listitem')).toHaveLength(
        TIMELINE_SEED_POSTS.length + 1,
      );
    });
    expect(screen.getByText('こんにちは')).toBeTruthy();
    expect(control.value).toBe('');
    expect(text?.textContent).toBe(`0/${TIMELINE_POST_MAX_BYTES}`);
    // The box itself survives the re-render (no detached row reappears).
    expectJoinedGroup(container, '.entei-timeline-composer');
  });

  it('clamps a Japanese paste to the byte budget the network accepts', async () => {
    const { container } = renderFeed();
    await screen.findAllByRole('listitem');
    const { control, text } = expectJoinedGroup(
      container,
      '.entei-timeline-composer',
    );

    // 200 kana = 600 bytes: the old character rule let this through and the
    // network silently kept only its first 120 characters.
    fireEvent.change(control, { target: { value: 'あ'.repeat(200) } });
    expect(control.value).toHaveLength(120);
    expect(new TextEncoder().encode(control.value)).toHaveLength(
      TIMELINE_POST_MAX_BYTES,
    );
    expect(text?.textContent).toBe(`360/${TIMELINE_POST_MAX_BYTES}`);
  });

  it('leaves a Japanese IME preedit intact and clamps it when the conversion commits', async () => {
    const { container } = renderFeed();
    await screen.findAllByRole('listitem');
    const { control } = expectJoinedGroup(
      container,
      '.entei-timeline-composer',
    );

    // Mid-conversion the value must survive untouched: the byte budget is
    // reached long before a Japanese sentence is typed, so clamping every
    // keystroke would cut the preedit apart and destroy the conversion.
    // A real composition: the browser writes the preedit into the element and
    // dispatches `input` with `isComposing` (testing-library's change helper
    // cannot set that flag, so the event is dispatched by hand).
    const preedit = 'あ'.repeat(200);
    act(() => {
      control.value = preedit;
      control.dispatchEvent(
        new InputEvent('input', { bubbles: true, isComposing: true }),
      );
    });
    expect(control.value).toBe(preedit);

    // The conversion commits: now the budget applies.
    fireEvent.compositionEnd(control);
    expect(new TextEncoder().encode(control.value)).toHaveLength(
      TIMELINE_POST_MAX_BYTES,
    );
  });

  it('joins the reply textarea, counter and Balas in one block-end box', async () => {
    const { container } = renderFeed();
    await screen.findAllByRole('listitem');
    fireEvent.click(screen.getByText(seedPost.message));

    const { control, text, button } = expectJoinedGroup(
      container,
      '.entei-timeline-reply',
    );
    expect(control.getAttribute('placeholder')).toBe('Balas dengan pos');
    expect(control.getAttribute('aria-label')).toBe('Balas dengan pos');
    expect(text?.textContent).toBe(`0/${TIMELINE_POST_MAX_BYTES}`);
    expect(button?.getAttribute('aria-label')).toBe('Kirim balasan');
    expect(button?.hasAttribute('disabled')).toBe(true);
  });

  it('replies from the joined box and resets the counter', async () => {
    const { container } = renderFeed();
    await screen.findAllByRole('listitem');
    fireEvent.click(screen.getByText(seedPost.message));

    const { control, text, button } = expectJoinedGroup(
      container,
      '.entei-timeline-reply',
    );
    fireEvent.change(control, { target: { value: '  参考になりました  ' } });
    // 2 spaces + 8 kana + 2 spaces = 12 characters, 28 UTF-8 bytes.
    expect(text?.textContent).toBe(`28/${TIMELINE_POST_MAX_BYTES}`);

    fireEvent.click(button as Element);
    expect(await screen.findByText('参考になりました')).toBeTruthy();
    expect(control.value).toBe('');
    expect(text?.textContent).toBe(`0/${TIMELINE_POST_MAX_BYTES}`);
    expect(readTimelineState().comments).toHaveLength(1);
  });
});

describe('TimelineFeed — daily like records and remote replies', () => {
  const POST_ID = 'b'.repeat(64);
  const REPLY_ID = 'c'.repeat(64);
  const PEER_A = 'd'.repeat(44);
  const PEER_B = 'e'.repeat(44);

  const remotePost = {
    id: POST_ID,
    kind: 'post' as const,
    author: PEER_A,
    name: 'Peer',
    handle: '@peer',
    message: 'リモート投稿',
    created_at: Date.now() - 5_000,
    parent: null,
    reply_to_copy: null,
    pubkey: 'ab'.repeat(32),
    sig: 'cd'.repeat(32),
  };
  const remoteReply = {
    id: REPLY_ID,
    kind: 'reply' as const,
    author: PEER_B,
    name: 'Replyer',
    handle: '@replyer',
    message: 'リモート返信',
    created_at: Date.now() - 1_000,
    parent: POST_ID,
    reply_to_copy: {
      id: POST_ID,
      author: PEER_A,
      name: 'Peer',
      handle: '@peer',
      message: 'リモート投稿',
      created_at: Date.now() - 5_000,
    },
    pubkey: 'ab'.repeat(32),
    sig: 'ef'.repeat(32),
  };
  const likeRecord = (id: string, author: string, target: string) => ({
    id,
    kind: 'like' as const,
    author,
    name: author === PEER_A ? 'Peer' : 'Replyer',
    handle: author === PEER_A ? '@peer' : '@replyer',
    message: 'like',
    created_at: Date.now() - 500,
    parent: target,
    reply_to_copy: null,
    pubkey: 'ab'.repeat(32),
    sig: 'cd'.repeat(32),
  });

  function stubRemote(records: unknown[]): void {
    vi.spyOn(FreenetTimelineClient.prototype, 'subscribe').mockImplementation(
      async (listener) => {
        (listener as (r: unknown[]) => void)(records);
        return false;
      },
    );
    vi.spyOn(FreenetTimelineClient.prototype, 'disconnect').mockImplementation(
      () => undefined,
    );
  }

  it('aggregates like counts across unique authors from like records', async () => {
    stubRemote([
      remotePost,
      likeRecord('1'.repeat(64), PEER_A, POST_ID),
      likeRecord('2'.repeat(64), PEER_B, POST_ID),
    ]);
    renderFeed();
    const button = await screen.findByRole('button', { name: 'Suka 2' });
    expect(button.getAttribute('aria-pressed')).toBe('false');
  });

  it('counts duplicate like records by the same author once', async () => {
    stubRemote([
      remotePost,
      likeRecord('1'.repeat(64), PEER_A, POST_ID),
      likeRecord('3'.repeat(64), PEER_A, POST_ID),
      likeRecord('2'.repeat(64), PEER_B, POST_ID),
      likeRecord('4'.repeat(64), PEER_B, POST_ID),
    ]);
    renderFeed();
    await screen.findByRole('button', { name: 'Suka 2' });
  });

  it('keeps remote replies out of the feed and shows them in the parent thread', async () => {
    stubRemote([remotePost, remoteReply]);
    renderFeed();
    await screen.findByText('リモート投稿');
    expect(screen.queryByText('リモート返信')).toBeNull();

    fireEvent.click(screen.getByText('リモート投稿'));
    expect(await screen.findByText('リモート返信')).toBeTruthy();
    // Daily-contract records have no comments field: remote threads stay open.
    expect(screen.getByPlaceholderText('Balas dengan pos')).toBeTruthy();
  });

  it('counts remote replies on the feed card comment action', async () => {
    stubRemote([remotePost, remoteReply]);
    renderFeed();
    const postText = await screen.findByText('リモート投稿');
    const item = postText.closest('li');
    expect(item).not.toBeNull();
    const commentButton = within(item as HTMLElement).getByRole('button', {
      name: 'Komentar 1',
    });
    expect(commentButton).toBeTruthy();
  });
});

describe('TimelineFeed — comments open by default (docs FREENET_ACTIVITY_AND_DECAY §3)', () => {
  it('carries the comment opt-in toggle: OFF by default, resets after publishing', async () => {
    renderFeed();
    await screen.findAllByRole('listitem');
    const toggle = document.querySelector(
      '.entei-timeline-comment-toggle',
    ) as HTMLButtonElement | null;
    expect(toggle).toBeTruthy();
    expect(document.querySelector('.entei-timeline-comment-divider')).toBeTruthy();
    expect(toggle!.getAttribute('aria-pressed')).toBe('false');

    // Toggle OFF → the created post is closed for new comments.
    fireEvent.change(
      screen.getByPlaceholderText('Tulis di sini untuk membuat pos!'),
      { target: { value: 'コメント閉じの投稿' } },
    );
    fireEvent.click(screen.getByRole('button', { name: 'Terbitkan pos' }));
    await waitFor(() => {
      expect(readTimelineState().posts).toHaveLength(1);
    });
    expect(readTimelineState().posts[0]!.commentsEnabled).toBe(false);

    // Toggle ON → the created post is open, and the toggle resets to OFF.
    fireEvent.click(toggle!);
    expect(toggle!.getAttribute('aria-pressed')).toBe('true');
    fireEvent.change(
      screen.getByPlaceholderText('Tulis di sini untuk membuat pos!'),
      { target: { value: 'コメント歓迎の投稿' } },
    );
    fireEvent.click(screen.getByRole('button', { name: 'Terbitkan pos' }));
    await waitFor(() => {
      expect(readTimelineState().posts).toHaveLength(2);
    });
    expect(readTimelineState().posts[0]!.commentsEnabled).toBe(true);
    expect(toggle!.getAttribute('aria-pressed')).toBe('false');
  });

  it('opens the reply composer on a post without an explicit commentsEnabled field', async () => {
    renderFeed();
    await screen.findAllByRole('listitem');
    // The seeded local posts carry no closed flag, so their threads are open.
    fireEvent.click(screen.getByText(TIMELINE_SEED_POSTS[0]!.message));
    expect(await screen.findByPlaceholderText('Balas dengan pos')).toBeTruthy();
  });

  it('hides the reply composer on a closed post but keeps existing comments read-only', async () => {
    localStorage.setItem(
      TIMELINE_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        posts: [
          {
            id: 'closed-1',
            authorName: 'Kitsune-A9K2',
            authorHandle: '@kitsune_a9k2',
            avatar: '/avatars/3.webp',
            message: '閉じた投稿',
            createdAt: Date.now(),
            commentsEnabled: false,
          },
        ],
        likedIds: [],
        comments: [
          {
            id: 'closed-c1',
            postId: 'closed-1',
            author: { name: 'Yuki-H2M8', handle: '@yuki_h2m8', avatar: '/avatars/7.webp' },
            text: '既存のコメント',
            createdAt: Date.now(),
          },
        ],
      }),
    );
    renderFeed();
    fireEvent.click(await screen.findByText('閉じた投稿'));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Komentar' })).toBeTruthy();
    });

    expect(screen.queryByPlaceholderText('Balas dengan pos')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('Komentar ditutup');
    expect(screen.getByText('既存のコメント')).toBeTruthy();
  });

  it('keeps the decay filter conservative: local/self/unknown kept, dormant dropped', async () => {
    const { filterThreadCommentsForDecay } = await import(
      '@/components/home/TimelineFeed'
    );
    const NOW = 1_800_000_000_000;
    const comments = [
      {
        id: 'local',
        postId: 'p',
        author: { name: 'A', handle: '@a', avatar: '/avatars/3.webp' },
        text: 'local',
        createdAt: NOW,
      },
      {
        id: 'unknown',
        postId: 'p',
        author: { name: 'B', handle: '@b', avatar: '/avatars/3.webp' },
        text: 'unknown',
        createdAt: NOW,
        authorId: 'never-fetched',
      },
      {
        id: 'self',
        postId: 'p',
        author: { name: 'C', handle: '@c', avatar: '/avatars/3.webp' },
        text: 'self',
        createdAt: NOW,
        authorId: 'me',
      },
      {
        id: 'dormant',
        postId: 'p',
        author: { name: 'D', handle: '@d', avatar: '/avatars/3.webp' },
        text: 'dormant',
        createdAt: NOW,
        authorId: 'sleepy',
      },
      {
        id: 'active',
        postId: 'p',
        author: { name: 'E', handle: '@e', avatar: '/avatars/3.webp' },
        text: 'active',
        createdAt: NOW,
        authorId: 'awake',
      },
    ];
    const lastActive = new Map<string, number>([
      ['me', NOW - 1],
      ['sleepy', NOW - 31 * 24 * 60 * 60 * 1000],
      ['awake', NOW - 1_000],
    ]);
    const kept = filterThreadCommentsForDecay(comments, lastActive, NOW, 'me');
    expect(kept.map((comment) => comment.id)).toEqual([
      'local',
      'self',
      'unknown',
      'active',
    ]);
  });
});

describe('TimelineFeed — loading skeleton', () => {
  /** Hold the first Freenet remote read open until `release()` is called. */
  function stubPendingSubscribe(): { release: () => void } {
    let release: (value: boolean) => void = () => undefined;
    const pending = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    vi.spyOn(FreenetTimelineClient.prototype, 'subscribe').mockImplementation(
      () => pending,
    );
    vi.spyOn(
      FreenetTimelineClient.prototype,
      'disconnect',
    ).mockImplementation(() => undefined);
    return { release: () => release(false) };
  }

  it('shows the feed skeleton during the first load and swaps it out when the load resolves', async () => {
    const remote = stubPendingSubscribe();
    const { container } = renderFeed();

    // Skeleton bones are decorative, no listitem is rendered, and the
    // end-of-feed label never flashes while loading.
    expect(await screen.findByText('Memuat timeline…')).toBeTruthy();
    expect(container.querySelector('.entei-timeline-skeleton')).not.toBeNull();
    expect(
      container.querySelectorAll('.entei-timeline-skeleton-post'),
    ).toHaveLength(3);
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
    expect(screen.queryByText('Tidak ada pos lain')).toBeNull();

    await act(async () => {
      remote.release();
    });

    await waitFor(() => {
      expect(container.querySelector('.entei-timeline-skeleton')).toBeNull();
    });
    expect(screen.queryByText('Memuat timeline…')).toBeNull();
    // Real posts took the skeleton's place.
    expect(screen.getAllByRole('listitem').length).toBeGreaterThan(0);
  });

  it('leaves no skeleton in the normal loaded state', async () => {
    const { container } = renderFeed();
    await screen.findAllByRole('listitem');
    expect(container.querySelector('.entei-timeline-skeleton')).toBeNull();
    expect(screen.queryByText('Memuat timeline…')).toBeNull();
  });

  it('shows comment skeleton rows in the post detail thread while it loads', async () => {
    const remote = stubPendingSubscribe();
    // A post with no local replies: its thread can only come from Freenet, so
    // it must hold the skeleton until the first remote read settles.
    localStorage.setItem(
      TIMELINE_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        posts: [
          {
            id: 'quiet-1',
            authorName: 'Kitsune-A9K2',
            authorHandle: '@kitsune_a9k2',
            avatar: '/avatars/3.webp',
            message: '返信のない投稿',
            createdAt: Date.now(),
            commentsEnabled: true,
          },
        ],
        likedIds: [],
        comments: [],
      }),
    );
    window.history.replaceState(
      { index: 1, enteiTimelinePost: 'quiet-1' },
      '',
    );
    const { container } = renderFeed();

    expect(await screen.findByRole('heading', { name: 'Komentar' })).toBeTruthy();
    await waitFor(() => {
      expect(
        container.querySelector('.entei-timeline-skeleton--thread'),
      ).not.toBeNull();
    });
    expect(
      container.querySelectorAll('.entei-timeline-skeleton-comment'),
    ).toHaveLength(2);
    expect(screen.queryByText('Belum ada balasan')).toBeNull();

    await act(async () => {
      remote.release();
    });

    await waitFor(() => {
      expect(
        container.querySelector('.entei-timeline-skeleton--thread'),
      ).toBeNull();
    });
    expect(container.querySelector('.entei-timeline-skeleton')).toBeNull();
  });
});

describe('TimelineFeed — owner-only delete menu', () => {
  const POST_ID = 'a'.repeat(64);
  const REPLY_ID = 'b'.repeat(64);
  const OTHER_AUTHOR = 'c'.repeat(44);
  const POST_AT = Date.now() - 5_000;
  const REPLY_AT = Date.now() - 1_000;

  const remotePost = {
    id: POST_ID,
    kind: 'post' as const,
    author: OTHER_AUTHOR,
    name: 'Peer',
    handle: '@peer',
    message: 'リモート投稿',
    created_at: POST_AT,
    parent: null,
    reply_to_copy: null,
    pubkey: 'ab'.repeat(32),
    sig: 'cd'.repeat(32),
  };
  const remoteReply = {
    id: REPLY_ID,
    kind: 'reply' as const,
    author: OTHER_AUTHOR,
    name: 'Replyer',
    handle: '@replyer',
    message: 'リモート返信',
    created_at: REPLY_AT,
    parent: POST_ID,
    reply_to_copy: {
      id: POST_ID,
      author: OTHER_AUTHOR,
      name: 'Peer',
      handle: '@peer',
      message: 'リモート投稿',
      created_at: POST_AT,
    },
    pubkey: 'ab'.repeat(32),
    sig: 'ef'.repeat(32),
  };

  function stubRemote(records: unknown[]): void {
    vi.spyOn(FreenetTimelineClient.prototype, 'subscribe').mockImplementation(
      async (listener) => {
        (listener as (r: unknown[]) => void)(records);
        return false;
      },
    );
    vi.spyOn(FreenetTimelineClient.prototype, 'disconnect').mockImplementation(
      () => undefined,
    );
  }

  /** Link this device to the owner Discord account (the single owner source). */
  function makeOwner(): void {
    localStorage.setItem(DISCORD_USER_ID_STORAGE_KEY, OWNER_DISCORD_USER_ID);
  }

  function unlockOwnerIdentity(): void {
    identityStub.status = {
      exists: true,
      unlocked: true,
      authorId: FREENET_OWNER_AUTHOR_ID,
      pubkeyHex: 'aa'.repeat(32),
      profileContractId: null,
    };
  }

  function stubSignedDelete(parent: string): void {
    identityStub.signed = {
      id: 'd'.repeat(64),
      kind: 'delete',
      author: FREENET_OWNER_AUTHOR_ID,
      name: 'Owner',
      handle: '@owner',
      message: 'delete',
      created_at: Date.now(),
      parent,
      reply_to_copy: null,
      pubkey: 'ab'.repeat(32),
      sig: 'cd'.repeat(32),
    };
  }

  async function openDeleteMenu(trigger: HTMLElement): Promise<HTMLElement> {
    fireEvent.pointerDown(trigger, { pointerType: 'mouse', button: 0 });
    return (await screen.findByRole('menuitem', { name: 'Hapus' })) as HTMLElement;
  }

  beforeEach(() => {
    global.ResizeObserver = vi.fn(function () {
      return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
    }) as unknown as typeof ResizeObserver;
    Element.prototype.scrollIntoView = vi.fn();
    Element.prototype.hasPointerCapture = vi.fn(() => false);
    Element.prototype.releasePointerCapture = vi.fn();
    Element.prototype.setPointerCapture = vi.fn();
  });

  it('hides the trigger for a non-owner viewing someone else’s post and reply', async () => {
    stubRemote([remotePost, remoteReply]);
    renderFeed();
    const postText = await screen.findByText('リモート投稿');
    const row = postText.closest('li') as HTMLElement;
    expect(
      within(row).queryByRole('button', { name: 'Opsi postingan' }),
    ).toBeNull();

    // Nor in the detail thread, on the focused post or on the reply row.
    fireEvent.click(postText);
    await screen.findByText('リモート返信');
    expect(screen.queryByRole('button', { name: 'Opsi postingan' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Opsi komentar' })).toBeNull();
  });

  it('never shows the trigger to a non-owner even on their own local post', async () => {
    localStorage.setItem(
      TIMELINE_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        posts: [
          {
            id: 'own-local',
            authorName: 'Kitsune-A9K2',
            authorHandle: '@kitsune_a9k2',
            avatar: '/avatars/3.webp',
            message: '自分のローカル投稿',
            createdAt: Date.now(),
          },
        ],
        likedIds: [],
      }),
    );
    renderFeed();
    const own = await screen.findByText('自分のローカル投稿');
    const row = own.closest('li') as HTMLElement;
    expect(
      within(row).queryByRole('button', { name: 'Opsi postingan' }),
    ).toBeNull();
  });

  it('shows the trigger for the owner on each post and in the detail header', async () => {
    makeOwner();
    unlockOwnerIdentity();
    stubRemote([remotePost, remoteReply]);
    renderFeed();
    const postText = await screen.findByText('リモート投稿');
    const row = postText.closest('li') as HTMLElement;
    expect(
      await within(row).findByRole('button', { name: 'Opsi postingan' }),
    ).toBeTruthy();

    fireEvent.click(postText);
    await screen.findByText('リモート返信');
    const detail = document.querySelector(
      '.entei-timeline-detail-post',
    ) as HTMLElement;
    expect(
      within(detail).getByRole('button', { name: 'Opsi postingan' }),
    ).toBeTruthy();
    const reply = screen.getByText('リモート返信').closest('li') as HTMLElement;
    expect(
      within(reply).getByRole('button', { name: 'Opsi komentar' }),
    ).toBeTruthy();
  });

  it('deletes a post immediately: removes the row and publishes the delete record with the post id', async () => {
    makeOwner();
    unlockOwnerIdentity();
    stubSignedDelete(POST_ID);
    stubRemote([remotePost]);
    const publishSpy = vi
      .spyOn(FreenetTimelineClient.prototype, 'publishRecord')
      .mockResolvedValue(true);

    renderFeed();
    const postText = await screen.findByText('リモート投稿');
    const row = postText.closest('li') as HTMLElement;
    const trigger = await within(row).findByRole('button', {
      name: 'Opsi postingan',
    });
    fireEvent.click(await openDeleteMenu(trigger));

    await waitFor(() => {
      expect(screen.queryByText('リモート投稿')).toBeNull();
    });
    await waitFor(() => {
      expect(publishSpy).toHaveBeenCalledTimes(1);
    });
    // The signer was asked for a `delete` record targeting the post id, and the
    // publish landed on the day (chunk) that holds the target record.
    expect(
      identityStub.signInputs.some(
        (input) => input.kind === 'delete' && input.parent === POST_ID,
      ),
    ).toBe(true);
    const [record, day] = publishSpy.mock.calls[0]!;
    expect(record.parent).toBe(POST_ID);
    expect(day).toBe(utcDayLabel(POST_AT));
    // Persisted locally so a reload before the marker round-trips stays clean.
    expect(localStorage.getItem(TIMELINE_DELETED_IDS_KEY) ?? '').toContain(
      POST_ID,
    );
  });

  it('restores the row and raises an error toast when the delete publish fails', async () => {
    makeOwner();
    unlockOwnerIdentity();
    stubSignedDelete(POST_ID);
    stubRemote([remotePost]);
    const publishSpy = vi
      .spyOn(FreenetTimelineClient.prototype, 'publishRecord')
      .mockResolvedValue(false);

    renderFeed();
    const postText = await screen.findByText('リモート投稿');
    const row = postText.closest('li') as HTMLElement;
    const trigger = await within(row).findByRole('button', {
      name: 'Opsi postingan',
    });
    fireEvent.click(await openDeleteMenu(trigger));

    await waitFor(() => {
      expect(publishSpy).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledTimes(1);
    });
    expect(toast.error).toHaveBeenCalledWith(
      'Gagal menghapus. Silakan coba lagi.',
    );
    // The row is back and the tombstone was rolled back.
    expect(await screen.findByText('リモート投稿')).toBeTruthy();
    expect(localStorage.getItem(TIMELINE_DELETED_IDS_KEY) ?? '').not.toContain(
      POST_ID,
    );
  });

  it('deletes a reply from the thread: removes the comment row and publishes the delete for the reply id', async () => {
    makeOwner();
    unlockOwnerIdentity();
    stubSignedDelete(REPLY_ID);
    stubRemote([remotePost, remoteReply]);
    const publishSpy = vi
      .spyOn(FreenetTimelineClient.prototype, 'publishRecord')
      .mockResolvedValue(true);

    renderFeed();
    fireEvent.click(await screen.findByText('リモート投稿'));
    const replyText = await screen.findByText('リモート返信');
    const row = replyText.closest('li') as HTMLElement;
    const trigger = await within(row).findByRole('button', {
      name: 'Opsi komentar',
    });
    fireEvent.click(await openDeleteMenu(trigger));

    await waitFor(() => {
      expect(screen.queryByText('リモート返信')).toBeNull();
    });
    await waitFor(() => {
      expect(publishSpy).toHaveBeenCalledTimes(1);
    });
    expect(
      identityStub.signInputs.some(
        (input) => input.kind === 'delete' && input.parent === REPLY_ID,
      ),
    ).toBe(true);
    const [, day] = publishSpy.mock.calls[0]!;
    expect(day).toBe(utcDayLabel(REPLY_AT));
    expect(localStorage.getItem(TIMELINE_DELETED_IDS_KEY) ?? '').toContain(
      REPLY_ID,
    );
  });

  it('opens the delete menu without opening the post detail', async () => {
    makeOwner();
    unlockOwnerIdentity();
    stubRemote([remotePost]);
    renderFeed();
    const postText = await screen.findByText('リモート投稿');
    const row = postText.closest('li') as HTMLElement;
    const trigger = await within(row).findByRole('button', {
      name: 'Opsi postingan',
    });
    // Radix opens on pointerdown; a real click on top of that must not bubble
    // into the row's open-detail handler.
    await openDeleteMenu(trigger);
    fireEvent.click(trigger);
    expect(document.querySelector('.entei-timeline-detail-post')).toBeNull();
  });

  it('restores a reply and raises an error toast when its delete publish fails', async () => {
    makeOwner();
    unlockOwnerIdentity();
    stubSignedDelete(REPLY_ID);
    stubRemote([remotePost, remoteReply]);
    const publishSpy = vi
      .spyOn(FreenetTimelineClient.prototype, 'publishRecord')
      .mockResolvedValue(false);

    renderFeed();
    fireEvent.click(await screen.findByText('リモート投稿'));
    const replyText = await screen.findByText('リモート返信');
    const row = replyText.closest('li') as HTMLElement;
    const trigger = await within(row).findByRole('button', {
      name: 'Opsi komentar',
    });
    fireEvent.click(await openDeleteMenu(trigger));

    await waitFor(() => {
      expect(publishSpy).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText('リモート返信')).toBeTruthy();
    expect(localStorage.getItem(TIMELINE_DELETED_IDS_KEY) ?? '').not.toContain(
      REPLY_ID,
    );
  });

  it('hides the trigger when the Discord owner flag is set but the identity is not the contract owner', async () => {
    makeOwner();
    identityStub.status = {
      exists: true,
      unlocked: true,
      authorId: OTHER_AUTHOR,
      pubkeyHex: 'aa'.repeat(32),
      profileContractId: null,
    };
    stubRemote([remotePost]);
    renderFeed();
    const postText = await screen.findByText('リモート投稿');
    const row = postText.closest('li') as HTMLElement;
    expect(
      within(row).queryByRole('button', { name: 'Opsi postingan' }),
    ).toBeNull();
  });
});

describe('TimelineFeed — Wave 2D-2 wiring (offline reply / older days)', () => {
  const POST_ID = 'b'.repeat(64);
  const REPLY_WIRE_ID = 'f'.repeat(64);
  const PEER_A = 'd'.repeat(44);
  const SELF_AUTHOR = 'g'.repeat(44);
  const remotePost = {
    id: POST_ID,
    kind: 'post' as const,
    author: PEER_A,
    name: 'Peer',
    handle: '@peer',
    message: '古いリモート投稿',
    created_at: Date.now() - 5_000,
    parent: null,
    reply_to_copy: null,
    pubkey: 'ab'.repeat(32),
    sig: 'cd'.repeat(32),
  };

  function stubRemote(records: unknown[]): void {
    vi.spyOn(FreenetTimelineClient.prototype, 'subscribe').mockImplementation(
      async (listener) => {
        (listener as (r: unknown[]) => void)(records);
        return false;
      },
    );
    vi.spyOn(FreenetTimelineClient.prototype, 'disconnect').mockImplementation(
      () => undefined,
    );
  }

  it('stores the wireId and canonical mapping immediately for a queued reply', async () => {
    identityStub.status = {
      exists: true,
      unlocked: true,
      authorId: SELF_AUTHOR,
      pubkeyHex: 'aa'.repeat(32),
      profileContractId: null,
    };
    identityStub.signed = {
      id: REPLY_WIRE_ID,
      kind: 'reply',
      author: SELF_AUTHOR,
      name: 'Me',
      handle: '@me',
      message: 'オフライン返信',
      created_at: Date.now(),
      parent: POST_ID,
      reply_to_copy: {
        id: POST_ID,
        author: PEER_A,
        name: 'Peer',
        handle: '@peer',
        message: '古いリモート投稿',
        created_at: remotePost.created_at,
      },
      pubkey: 'ab'.repeat(32),
      sig: 'cd'.repeat(32),
    };
    stubRemote([remotePost]);
    vi.spyOn(FreenetTimelineClient.prototype, 'publishRecord').mockResolvedValue({
      published: false,
      queued: true,
      reason: 'queued',
    });

    renderFeed();
    fireEvent.click(await screen.findByText('古いリモート投稿'));
    const replyInput = await screen.findByPlaceholderText('Balas dengan pos');
    fireEvent.change(replyInput, { target: { value: 'オフライン返信' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kirim balasan' }));

    await waitFor(() => {
      const comments = readTimelineState().comments;
      expect(comments.some((c) => c.text === 'オフライン返信' && c.wireId === REPLY_WIRE_ID)).toBe(true);
    });
    const map = JSON.parse(localStorage.getItem(CANONICAL_ID_MAP_KEY) ?? '{}') as Record<string, string>;
    const localId = readTimelineState().comments.find((c) => c.text === 'オフライン返信')!.id;
    expect(map[localId]).toBe(REPLY_WIRE_ID);
  });

  it('loads older UTC days when the load-older-posts button is pressed', async () => {
    stubRemote([]);
    const olderDay = utcDayLabel(Date.now() - 10 * 24 * 60 * 60 * 1000);
    const olderPost = {
      ...remotePost,
      id: '9'.repeat(64),
      message: '10日前の投稿',
      created_at: Date.now() - 10 * 24 * 60 * 60 * 1000,
    };
    const loadDaysSpy = vi
      .spyOn(FreenetTimelineClient.prototype, 'loadDays')
      .mockResolvedValue([olderPost]);

    renderFeed();
    await screen.findAllByRole('listitem');
    fireEvent.click(screen.getByRole('button', { name: 'Muat pos yang lebih lama' }));

    await waitFor(() => {
      expect(loadDaysSpy).toHaveBeenCalledTimes(1);
    });
    const days = loadDaysSpy.mock.calls[0]![0] as string[];
    expect(days.length).toBeGreaterThan(0);
    for (const day of days) expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(olderDay).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(await screen.findByText('10日前の投稿')).toBeTruthy();
  });
});
