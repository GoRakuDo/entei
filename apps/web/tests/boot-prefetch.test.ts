/**
 * Boot route prefetch — unit tests.
 * ---------------------------------------------------------------------------
 * Covers the warm-up contract: routes + their asset chunks are fetched once
 * per session, after the boot cover releases (idle), never twice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { BOOT_COMPLETE_EVENT, BOOT_DONE_CLASS } from '@/features/boot/boot-cover';
import {
  BOOT_PREFETCH_ROUTES,
  BOOT_PREFETCH_STORAGE_KEY,
  extractAssetUrls,
  initBootPrefetch,
  warmRoutes,
} from '@/features/boot/boot-prefetch';

const htmlResponse = (html: string): Response =>
  new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
const textResponse = (body = ''): Response => new Response(body, { status: 200 });

beforeEach(() => {
  sessionStorage.clear();
  document.documentElement.classList.remove(BOOT_DONE_CLASS);
});

afterEach(() => {
  sessionStorage.clear();
  document.documentElement.classList.remove(BOOT_DONE_CLASS);
});

describe('extractAssetUrls', () => {
  it('collects script src, stylesheet and modulepreload hrefs', () => {
    const html = `<!doctype html><html><head>
      <link rel="stylesheet" href="/_astro/index.css">
      <link rel="modulepreload" href="/_astro/chunk-a.js">
      <link rel="icon" href="/favicon.ico">
      <script type="module" src="/_astro/entry.js"></script>
      <script>console.log(1)</script>
    </head><body></body></html>`;
    expect(extractAssetUrls(html).sort()).toEqual([
      '/_astro/chunk-a.js',
      '/_astro/entry.js',
      '/_astro/index.css',
    ]);
  });
});

describe('warmRoutes', () => {
  it('fetches each route HTML and its assets, deduping shared chunks', async () => {
    const requested: string[] = [];
    const fetchImpl = (url: string): Promise<Response> => {
      requested.push(url);
      if (url === '/settings/') {
        return Promise.resolve(
          htmlResponse(
            '<script type="module" src="/_astro/entry.js"></script><link rel="stylesheet" href="/_astro/index.css">',
          ),
        );
      }
      return Promise.resolve(
        htmlResponse('<script type="module" src="/_astro/entry.js"></script>'),
      );
    };

    const warmed = await warmRoutes({
      doc: document,
      fetchImpl,
      routes: ['/', '/settings/'],
    });

    expect(requested.filter((u) => u === '/_astro/entry.js')).toHaveLength(1);
    expect(requested).toContain('/');
    expect(requested).toContain('/settings/');
    expect(requested).toContain('/_astro/index.css');
    expect(warmed.sort()).toEqual(['/', '/_astro/entry.js', '/_astro/index.css', '/settings/']);
  });

  it('swallows fetch failures and keeps going', async () => {
    const fetchImpl = (url: string): Promise<Response> => {
      if (url === '/') return Promise.reject(new Error('offline'));
      return Promise.resolve(htmlResponse('<link rel="stylesheet" href="/_astro/a.css">'));
    };
    const warmed = await warmRoutes({
      doc: document,
      fetchImpl,
      routes: ['/', '/search/'],
    });
    expect(warmed).toContain('/search/');
  });
});

describe('initBootPrefetch', () => {
  it('schedules the warm-up once after boot complete and never again', async () => {
    const idle: Array<() => void> = [];
    const fetchImpl = vi.fn((url: string): Promise<Response> => {
      if (url === '/') {
        return Promise.resolve(htmlResponse('<script type="module" src="/_astro/e.js"></script>'));
      }
      return Promise.resolve(textResponse(''));
    });

    const first = initBootPrefetch({
      doc: document,
      win: window,
      fetchImpl,
      routes: ['/'],
      requestIdle: (fn) => idle.push(fn),
    });
    expect(first).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();

    // The warm-up only runs on idle, after the boot cover released.
    window.dispatchEvent(new CustomEvent(BOOT_COMPLETE_EVENT));
    expect(idle).toHaveLength(1);
    idle.shift()?.();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchImpl).toHaveBeenCalledWith('/', expect.anything());
    expect(fetchImpl).toHaveBeenCalledWith('/_astro/e.js', expect.anything());
    const callsAfterFirst = fetchImpl.mock.calls.length;

    // A second init in the same session does nothing at all.
    const second = initBootPrefetch({
      doc: document,
      win: window,
      fetchImpl,
      routes: ['/'],
      requestIdle: (fn) => idle.push(fn),
    });
    expect(second).toBe(false);
    expect(idle).toHaveLength(0);
    expect(fetchImpl.mock.calls.length).toBe(callsAfterFirst);
  });

  it('skips the warm-up when the session already prefetched', () => {
    sessionStorage.setItem(BOOT_PREFETCH_STORAGE_KEY, '1');
    const requestIdle = vi.fn();
    const ok = initBootPrefetch({
      doc: document,
      win: window,
      requestIdle: (fn) => fn(),
      routes: ['/'],
      fetchImpl: () => Promise.resolve(htmlResponse('')),
    });
    expect(ok).toBe(false);
    expect(requestIdle).not.toHaveBeenCalled();
  });

  it('runs on idle immediately when the boot cover was already dismissed', () => {
    document.documentElement.classList.add(BOOT_DONE_CLASS);
    const requestIdle = vi.fn((fn: () => void) => fn());
    const init = initBootPrefetch({
      doc: document,
      win: window,
      routes: ['/'],
      fetchImpl: () => Promise.resolve(htmlResponse('')),
      requestIdle,
    });
    expect(init).toBe(true);
    expect(requestIdle).toHaveBeenCalledTimes(1);
  });

  it('defaults to the main app routes', () => {
    expect(BOOT_PREFETCH_ROUTES).toContain('/');
    expect(BOOT_PREFETCH_ROUTES).toContain('/settings/');
    expect(BOOT_PREFETCH_ROUTES).toContain('/player/');
    expect(BOOT_PREFETCH_ROUTES).toContain('/audio-player/');
  });
});
