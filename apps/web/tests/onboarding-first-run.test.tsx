/**
 * First-run onboarding gate — Tauri (desktop and Android).
 * ---------------------------------------------------------------------------
 * A Tauri launch with no Freenet identity cannot stay on Home: the feed is
 * never painted and `/onboarding/` is requested. There is no skip button and no
 * first-run flag — the on-disk identity is the only state, so an incomplete
 * onboarding always lands on onboarding again and a completed one never does.
 * Android is Tauri too and shares the identity runtime (Rule #2694), so the
 * gate applies there; only plain browsers are untouched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import TimelineFeed, {
  resetTimelineSessionCacheForTest,
} from '@/components/home/TimelineFeed';
import {
  ONBOARDING_PATH,
  resolveOnboardingRedirect,
  shouldRedirectToOnboarding,
} from '@/features/onboarding/first-run';
import {
  TIMELINE_SEED_POSTS,
  TIMELINE_STORAGE_KEY,
} from '@/features/timeline/timeline-store';

const EXISTS = {
  exists: true,
  unlocked: true,
  authorId: '97mroJTMzT6Tew6j8YWKbmoqKSRo27QCKjGFPyh8i46C',
  pubkeyHex: 'aa'.repeat(38),
  profileContractId: null,
};

const MISSING = {
  exists: false,
  unlocked: false,
  authorId: null,
  pubkeyHex: null,
  profileContractId: null,
};

/** Fake Tauri runtime: records every command and answers from `handlers`. */
function installTauri(handlers: Record<string, (args: Record<string, unknown>) => unknown>) {
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    const payload = args ?? {};
    calls.push({ command, args: payload });
    const handler = handlers[command];
    if (!handler) throw new Error(`unexpected command ${command}`);
    return handler(payload);
  });
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke };
  return { calls, invoke };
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

function storeLocalPost() {
  localStorage.setItem(
    TIMELINE_STORAGE_KEY,
    JSON.stringify({
      schemaVersion: 1,
      posts: [
        {
          id: 'local-1',
          authorName: 'Yosia',
          authorHandle: '@yosia',
          avatar: '/avatars/1.webp',
          message: 'ローカル投稿',
          createdAt: Date.now(),
        },
      ],
      likedIds: [],
      comments: [],
    }),
  );
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.lang = 'id';
  window.history.replaceState({ index: 0 }, '');
});

afterEach(() => {
  cleanup();
  resetTimelineSessionCacheForTest();
  removeTauri();
  removeAndroidUserAgent();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('shouldRedirectToOnboarding (pure)', () => {
  it('redirects when the runtime applies and the identity is missing', () => {
    expect(
      shouldRedirectToOnboarding({ runtimeAvailable: true, status: { exists: false, unlocked: false } }),
    ).toBe(true);
  });

  it('stays on Home when an identity already exists and is unlocked', () => {
    expect(
      shouldRedirectToOnboarding({
        runtimeAvailable: true,
        status: { exists: true, unlocked: true },
      }),
    ).toBe(false);
  });

  it('redirects to unlock when an identity exists but is locked', () => {
    expect(
      shouldRedirectToOnboarding({
        runtimeAvailable: true,
        status: { exists: true, unlocked: false },
      }),
    ).toBe(true);
  });

  it('never redirects outside the desktop runtime', () => {
    expect(
      shouldRedirectToOnboarding({ runtimeAvailable: false, status: { exists: false, unlocked: false } }),
    ).toBe(false);
  });

  it('fails open when the status probe could not be read', () => {
    expect(shouldRedirectToOnboarding({ runtimeAvailable: true, status: null })).toBe(false);
  });
});

describe('resolveOnboardingRedirect', () => {
  it('redirects on desktop Tauri when the identity does not exist', async () => {
    const { calls } = installTauri({ freenet_identity_status: () => MISSING });
    expect(await resolveOnboardingRedirect()).toBe(true);
    expect(calls.some((call) => call.command === 'freenet_identity_status')).toBe(true);
  });

  it('keeps Home on desktop Tauri when the identity exists', async () => {
    installTauri({ freenet_identity_status: () => EXISTS });
    expect(await resolveOnboardingRedirect()).toBe(false);
  });

  it('fails open when the status IPC rejects', async () => {
    installTauri({
      freenet_identity_status: () => {
        throw new Error('ipc down');
      },
    });
    expect(await resolveOnboardingRedirect()).toBe(false);
  });

  it('never runs on a plain browser (no IPC, no redirect)', async () => {
    expect(await resolveOnboardingRedirect()).toBe(false);
  });

  it('redirects on Android too, which shares the desktop identity runtime', async () => {
    installTauri({ freenet_identity_status: () => MISSING });
    installAndroidUserAgent();
    expect(await resolveOnboardingRedirect()).toBe(true);
  });
});

describe('TimelineFeed — first-run gate (desktop Tauri)', () => {
  it('redirects to /onboarding/ before the feed paints when the identity is missing', async () => {
    installTauri({ freenet_identity_status: () => MISSING });
    // Even a stored home post must not be glimpsed: unfinished onboarding
    // cannot stay on Home.
    storeLocalPost();
    const redirect = vi.fn();
    const { container } = render(<TimelineFeed onRedirectToOnboarding={redirect} />);

    await waitFor(() => expect(redirect).toHaveBeenCalledTimes(1));
    expect(redirect).toHaveBeenCalledWith(ONBOARDING_PATH);
    expect(container.querySelector('.entei-timeline-root')).toBeNull();
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
    expect(screen.queryByPlaceholderText('Tulis di sini untuk membuat pos!')).toBeNull();
  });

  it('shows Home (and hides dev seeds) once the identity exists', async () => {
    installTauri({ freenet_identity_status: () => EXISTS });
    const redirect = vi.fn();
    render(<TimelineFeed onRedirectToOnboarding={redirect} />);

    expect(
      await screen.findByPlaceholderText('Tulis di sini untuk membuat pos!'),
    ).toBeTruthy();
    expect(redirect).not.toHaveBeenCalled();
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
    for (const seed of TIMELINE_SEED_POSTS) {
      expect(screen.queryByText(seed.message)).toBeNull();
    }
  });

  it('keeps the desktop feed usable after onboarding completed', async () => {
    // Desktop reads SQLite (the SSOT). Model a database row directly — the
    // fake runtime must answer the database commands the feed now calls; a
    // missing command is a read failure (fail-closed error state), not an
    // empty feed.
    const postRow = {
      id: 'local-1',
      authorHandle: '@yosia',
      authorName: 'Yosia',
      authorAvatar: '/avatars/1.webp',
      content: 'ローカル投稿',
      createdAt: Date.now(),
      likes: 0,
      likedByMe: false,
      replyCount: 0,
      parentId: null,
      authorId: null,
      wireId: null,
      commentsEnabled: true,
    };
    installTauri({
      freenet_identity_status: () => EXISTS,
      'plugin:database|db_get_timeline_posts': (args) =>
        typeof args.parentId === 'string' ? [] : [postRow],
      'plugin:database|db_kv_get': () => null,
      'plugin:database|db_kv_set': () => undefined,
      'plugin:database|db_migrate_v1': () => undefined,
      'plugin:database|db_get_profile': () => null,
      'plugin:database|db_get_wire_id_map': () => [],
      'plugin:database|db_list_timeline_tombstones': () => [],
      'plugin:database|db_list_timeline_likes': () => [],
    });
    const redirect = vi.fn();
    render(<TimelineFeed onRedirectToOnboarding={redirect} />);

    expect(await screen.findByText('ローカル投稿')).toBeTruthy();
    expect(redirect).not.toHaveBeenCalled();
  });

  it('still redirects to onboarding when a cached Home remount finds the identity gone', async () => {
    const postRow = {
      id: 'local-1',
      authorHandle: '@yosia',
      authorName: 'Yosia',
      authorAvatar: '/avatars/1.webp',
      content: 'ローカル投稿',
      createdAt: Date.now(),
      likes: 0,
      likedByMe: false,
      replyCount: 0,
      parentId: null,
      authorId: null,
      wireId: null,
      commentsEnabled: true,
    };
    installTauri({
      freenet_identity_status: () => EXISTS,
      'plugin:database|db_get_timeline_posts': (args) =>
        typeof args.parentId === 'string' ? [] : [postRow],
      'plugin:database|db_kv_get': () => null,
      'plugin:database|db_kv_set': () => undefined,
      'plugin:database|db_migrate_v1': () => undefined,
      'plugin:database|db_get_profile': () => null,
      'plugin:database|db_get_wire_id_map': () => [],
      'plugin:database|db_list_timeline_tombstones': () => [],
      'plugin:database|db_list_timeline_likes': () => [],
    });
    const first = render(<TimelineFeed onRedirectToOnboarding={() => {}} />);
    expect(await screen.findByText('ローカル投稿')).toBeTruthy();
    first.unmount();

    installTauri({ freenet_identity_status: () => MISSING });
    const redirect = vi.fn();
    const { container } = render(<TimelineFeed onRedirectToOnboarding={redirect} />);

    await waitFor(() => expect(redirect).toHaveBeenCalledTimes(1));
    expect(redirect).toHaveBeenCalledWith(ONBOARDING_PATH);
    expect(container.querySelector('.entei-timeline-root')).toBeNull();
  });
});

describe('TimelineFeed — SSR / first client render parity', () => {
  it('bakes no seed feed into the prerendered HTML', () => {
    const html = renderToString(<TimelineFeed />);
    expect(html).not.toContain('entei-timeline-root');
    for (const seed of TIMELINE_SEED_POSTS) {
      expect(html).not.toContain(seed.authorName);
      expect(html).not.toContain(seed.message);
    }
  });

  it('starts the client render with the same empty markup as SSR', async () => {
    // Hold the identity probe open so the FIRST client render can be observed
    // before the gate resolves — it must equal the prerendered output.
    let release: (value: typeof EXISTS) => void = () => {};
    const pending = new Promise<typeof EXISTS>((resolve) => {
      release = resolve;
    });
    installTauri({ freenet_identity_status: () => pending });
    const redirect = vi.fn();
    const ssrHtml = renderToString(<TimelineFeed />);
    const { container } = render(<TimelineFeed onRedirectToOnboarding={redirect} />);

    expect(container.innerHTML).toBe(ssrHtml);

    release(EXISTS);
    expect(
      await screen.findByPlaceholderText('Tulis di sini untuk membuat pos!'),
    ).toBeTruthy();
    expect(redirect).not.toHaveBeenCalled();
  });
});

describe('TimelineFeed — first-run gate does not apply elsewhere', () => {
  it('shows the browser dev feed with seeds and never redirects', async () => {
    const redirect = vi.fn();
    render(<TimelineFeed onRedirectToOnboarding={redirect} />);

    expect(await screen.findAllByRole('listitem')).toHaveLength(
      TIMELINE_SEED_POSTS.length,
    );
    expect(redirect).not.toHaveBeenCalled();
  });

  it('redirects to onboarding on Android when no identity exists', async () => {
    const { calls } = installTauri({ freenet_identity_status: () => MISSING });
    installAndroidUserAgent();
    const redirect = vi.fn();
    render(<TimelineFeed onRedirectToOnboarding={redirect} />);

    await waitFor(() => expect(redirect).toHaveBeenCalledTimes(1));
    expect(redirect).toHaveBeenCalledWith(ONBOARDING_PATH);
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
    // The gate probe itself always runs; the profile/handle runtimes also start
    // probing on Android now, so only "at least the gate probe" is pinned here.
    expect(
      calls.filter((call) => call.command === 'freenet_identity_status').length,
    ).toBeGreaterThanOrEqual(1);
  });

  it('shows the real (seedless) feed on Android once the identity exists', async () => {
    installTauri({ freenet_identity_status: () => EXISTS });
    installAndroidUserAgent();
    const redirect = vi.fn();
    render(<TimelineFeed onRedirectToOnboarding={redirect} />);

    expect(
      await screen.findByPlaceholderText('Tulis di sini untuk membuat pos!'),
    ).toBeTruthy();
    expect(redirect).not.toHaveBeenCalled();
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
  });
});
