/**
 * boot-prefetch — warm every main route (HTML + its JS/CSS chunks) once the
 * app has finished booting.
 * ---------------------------------------------------------------------------
 * The boot cover only shows on the first load of a window session (see
 * `boot-cover.ts`), so later page loads must feel instant. After the cover is
 * released, on an idle turn, we fetch each route's HTML and then the same-origin
 * assets that HTML references (`<script src>`, `<link rel="stylesheet">`,
 * `<link rel="modulepreload">`) so the browser's HTTP cache already holds them
 * by the time the user navigates.
 *
 * Contract:
 * - Runs ONCE per window session (`sessionStorage` flag), set synchronously
 *   when scheduled so a duplicate init can never double-schedule.
 * - Each URL is fetched at most once per run, even when routes share chunks.
 * - Never delays boot: scheduled via `requestIdleCallback` (or a short timer
 *   fallback) after `entei:boot-complete`, or immediately on idle when the
 *   cover was suppressed (already booted).
 * - Fail-soft: any fetch/parse error is swallowed; nothing here can break UI.
 */
import { BOOT_COMPLETE_EVENT, BOOT_DONE_CLASS } from './boot-cover';

/** sessionStorage flag: this session already warmed the routes. */
export const BOOT_PREFETCH_STORAGE_KEY = 'entei.boot.prefetched';

/** Main routes warmed after boot (the app's navigable surfaces). */
export const BOOT_PREFETCH_ROUTES = [
  '/',
  '/settings/',
  '/search/',
  '/profile/',
  '/player/',
  '/audio-player/',
  '/modules/',
  '/tracker/',
] as const;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Pull same-origin asset URLs out of a route's HTML document: module scripts,
 * stylesheets and modulepreload links. Regex-based on purpose — we only need
 * the URLs, and this keeps the module DOM-free.
 */
export function extractAssetUrls(html: string): string[] {
  const urls = new Set<string>();
  for (const match of html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    const src = match[1];
    if (src) urls.add(src);
  }
  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0];
    if (!/\brel\s*=\s*["'](?:stylesheet|modulepreload)["']/i.test(tag)) continue;
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag);
    if (href?.[1]) urls.add(href[1]);
  }
  return [...urls];
}

/** Resolve `asset` against `base`; drop cross-origin URLs. */
function sameOriginPath(asset: string, base: string): string | null {
  try {
    const url = new URL(asset, base);
    const baseUrl = new URL(base);
    if (url.origin !== baseUrl.origin) return null;
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

export interface WarmRoutesOptions {
  doc?: Document;
  fetchImpl?: FetchLike;
  routes?: readonly string[];
}

/**
 * Fetch each route's HTML, then its referenced assets. Resolves with the list
 * of URLs fetched (routes + assets), each at most once.
 */
export async function warmRoutes(options: WarmRoutesOptions = {}): Promise<string[]> {
  const {
    doc = document,
    fetchImpl = (url, init) => fetch(url, init),
    routes = BOOT_PREFETCH_ROUTES,
  } = options;
  const base = doc.baseURI || 'http://localhost/';
  const warmed = new Set<string>();

  const load = async (url: string): Promise<Response | null> => {
    if (warmed.has(url)) return null;
    warmed.add(url);
    try {
      return await fetchImpl(url, { credentials: 'same-origin' });
    } catch {
      return null;
    }
  };

  for (const route of routes) {
    const res = await load(route);
    if (!res?.ok) continue;
    let html = '';
    try {
      html = await res.text();
    } catch {
      continue;
    }
    const assets: string[] = [];
    for (const asset of extractAssetUrls(html)) {
      const path = sameOriginPath(asset, base);
      if (path) assets.push(path);
    }
    await Promise.all(
      assets.map(async (asset) => {
        const assetRes = await load(asset);
        try {
          await assetRes?.text();
        } catch {
          /* body drain is best-effort */
        }
      }),
    );
  }

  return [...warmed];
}

function isPrefetched(win: Window): boolean {
  try {
    return win.sessionStorage.getItem(BOOT_PREFETCH_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function markPrefetched(win: Window): void {
  try {
    win.sessionStorage.setItem(BOOT_PREFETCH_STORAGE_KEY, '1');
  } catch {
    /* sessionStorage blocked — the warm-up still runs once for this load */
  }
}

function scheduleIdle(win: Window, fn: () => void): void {
  const idleWin = win as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
  };
  if (typeof idleWin.requestIdleCallback === 'function') {
    idleWin.requestIdleCallback(() => fn(), { timeout: 3000 });
    return;
  }
  win.setTimeout(fn, 200);
}

export interface InitBootPrefetchOptions extends WarmRoutesOptions {
  win?: Window;
  /** Override idle scheduling (tests). */
  requestIdle?: (fn: () => void) => void;
  onDone?: (warmed: string[]) => void;
}

/**
 * Schedule the one-shot route warm-up after the boot cover releases.
 * Returns true when this call scheduled the warm-up, false when it was already
 * done in this session.
 */
export function initBootPrefetch(options: InitBootPrefetchOptions = {}): boolean {
  const { win = window, doc = document, requestIdle, onDone, ...rest } = options;
  if (isPrefetched(win)) return false;
  markPrefetched(win);

  const run = (): void => {
    const schedule = requestIdle ?? ((fn: () => void) => scheduleIdle(win, fn));
    schedule(() => {
      void warmRoutes({ doc, ...rest }).then((warmed) => onDone?.(warmed));
    });
  };

  if (doc.documentElement.classList.contains(BOOT_DONE_CLASS)) {
    run();
    return true;
  }
  win.addEventListener(BOOT_COMPLETE_EVENT, run, { once: true });
  return true;
}
