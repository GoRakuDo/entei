/**
 * boot-cover — full-screen boot cover release controller.
 * ---------------------------------------------------------------------------
 * The cover is rendered in the initial HTML (BootCover.astro) so it paints
 * before the CSS bundle and fonts arrive. This module owns only the release
 * logic: the cover leaves once ALL of these hold —
 *
 *   1. the page signalled `entei:app-ready` (pages with data to prepare), or
 *      the page finished loading and painted (pages with nothing to wait for);
 *   2. `document.fonts.ready` settled (fonts loaded, or no FontFaceSet);
 *   3. a minimum display time elapsed (prevents a flicker on fast loads).
 *
 * A safety timeout always releases the cover (never stuck), and the fade-out
 * is a short class-driven opacity transition (CSS) before the node is removed.
 * After removal `<html>` carries `entei-boot-done`, so a cover swapped in by
 * ClientRouter on a later SPA navigation is hidden/removed immediately. The
 * module also installs ONE `astro:page-load` listener so those leftover covers
 * are actually removed (Astro does not re-run module scripts on SPA swaps).
 */

export const BOOT_READY_EVENT = 'entei:app-ready';
/** `<html data-entei-app-ready="1">`: survives the case where app-ready fired
 *  before `startBootCover` registered its listener. */
export const BOOT_APP_READY_ATTR = 'data-entei-app-ready';
export const BOOT_COMPLETE_EVENT = 'entei:boot-complete';
export const BOOT_DONE_CLASS = 'entei-boot-done';
export const BOOT_COVER_LEAVE_CLASS = 'entei-boot-cover--leave';
/** sessionStorage key: set once the cover has actually been shown and released
 *  in this window session. Every later full page load (e.g. /player/) skips
 *  the cover entirely. Closing the window clears it, so the next launch shows
 *  the cover again. BootCover.astro's inline script reads the same literal
 *  before paint to hide the cover markup. */
export const BOOT_SHOWN_STORAGE_KEY = 'entei.boot.shown';

/** Minimum on-screen time so a fast load does not flash the cover. */
export const BOOT_COVER_MIN_MS = 1000;
/** Safety cap: the cover always leaves, even if a page never signals ready. */
export const BOOT_COVER_TIMEOUT_MS = 3000;
/** Opacity fade defined in BootCover.astro; must match its transition. */
export const BOOT_COVER_FADE_MS = 200;

/** True when this session already showed the boot cover. */
export function isBootCoverShown(win: Window = window): boolean {
  try {
    return win.sessionStorage.getItem(BOOT_SHOWN_STORAGE_KEY) === '1';
  } catch {
    /* sessionStorage blocked — behave like a first load */
    return false;
  }
}

/** Record that this session showed the boot cover. */
export function markBootCoverShown(win: Window = window): void {
  try {
    win.sessionStorage.setItem(BOOT_SHOWN_STORAGE_KEY, '1');
  } catch {
    /* sessionStorage blocked — nothing to persist */
  }
}

/** Signal that the page's first render (and its initial data) is ready. */
export function dispatchAppReady(win: Window = window): void {
  win.document.documentElement.setAttribute(BOOT_APP_READY_ATTR, '1');
  win.dispatchEvent(new CustomEvent(BOOT_READY_EVENT));
}

export interface StartBootCoverOptions {
  doc?: Document;
  win?: Window;
  /** Override the cover's `data-wait-for-app-ready` attribute. */
  waitForAppReady?: boolean;
  minMs?: number;
  timeoutMs?: number;
  fadeMs?: number;
}

/**
 * Start the release controller for the cover currently in the document.
 * Returns a cleanup that clears pending timers and listeners (tests, teardown).
 */
export function startBootCover(options: StartBootCoverOptions = {}): () => void {
  const {
    doc = document,
    win = window,
    minMs = BOOT_COVER_MIN_MS,
    timeoutMs = BOOT_COVER_TIMEOUT_MS,
    fadeMs = BOOT_COVER_FADE_MS,
  } = options;

  const cover = doc.querySelector<HTMLElement>('[data-entei-boot]');
  if (!cover) return () => {};
  const root = doc.documentElement;

  // ClientRouter swapped in the next page's body after the app already booted,
  // or this session already showed the cover on an earlier full load:
  // this cover must never be seen, drop it without animating.
  if (root.classList.contains(BOOT_DONE_CLASS) || isBootCoverShown(win)) {
    root.classList.add(BOOT_DONE_CLASS);
    cover.remove();
    return () => {};
  }

  // `astro:page-load` fires on the FIRST load too; never start a second
  // controller for a cover that already has one.
  if (cover.dataset.enteiBootStarted === '1') return () => {};
  cover.dataset.enteiBootStarted = '1';

  const waitForAppReady =
    options.waitForAppReady ?? cover.dataset.waitForAppReady === 'true';

  // app-ready may have fired before this controller registered its listener.
  let pageReady = root.getAttribute(BOOT_APP_READY_ATTR) === '1';
  let fontsReady = false;
  let minElapsed = false;
  let released = false;
  let removed = false;

  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (fn: () => void, ms: number): void => {
    const id = setTimeout(() => {
      timers.delete(id);
      fn();
    }, ms);
    timers.add(id);
  };
  const clearTimers = (): void => {
    for (const id of timers) clearTimeout(id);
    timers.clear();
  };

  const finish = (): void => {
    if (removed) return;
    removed = true;
    cover.remove();
    root.classList.add(BOOT_DONE_CLASS);
    markBootCoverShown(win);
    win.dispatchEvent(new CustomEvent(BOOT_COMPLETE_EVENT));
  };

  const release = (): void => {
    if (released) return;
    released = true;
    clearTimers();
    if (fadeMs <= 0) {
      finish();
      return;
    }
    cover.classList.add(BOOT_COVER_LEAVE_CLASS);
    later(finish, fadeMs);
  };

  const maybeRelease = (): void => {
    if (pageReady && fontsReady && minElapsed) release();
  };

  // Safety cap: release even when a page never gets ready.
  later(release, timeoutMs);

  // Minimum display time.
  if (minMs <= 0) {
    minElapsed = true;
  } else {
    later(() => {
      minElapsed = true;
      maybeRelease();
    }, minMs);
  }

  // Fonts: resolve immediately when the runtime has no FontFaceSet (jsdom).
  const fontSet = (doc as Document & { fonts?: { ready?: Promise<unknown> } }).fonts;
  const fontsDone = (): void => {
    fontsReady = true;
    maybeRelease();
  };
  if (fontSet?.ready && typeof fontSet.ready.then === 'function') {
    fontSet.ready.then(fontsDone, fontsDone);
  } else {
    fontsReady = true;
  }

  // Page readiness.
  let removeReadyListener: () => void = () => {};
  if (waitForAppReady && !pageReady) {
    const onAppReady = (): void => {
      pageReady = true;
      maybeRelease();
    };
    win.addEventListener(BOOT_READY_EVENT, onAppReady);
    removeReadyListener = () => win.removeEventListener(BOOT_READY_EVENT, onAppReady);
  } else {
    const markPainted = (): void => {
      // Two timer ticks after `load`: the hydrated tree has had a paint.
      later(() => {
        later(() => {
          pageReady = true;
          maybeRelease();
        }, 0);
      }, 0);
    };
    if (doc.readyState === 'complete') {
      markPainted();
    } else {
      win.addEventListener('load', markPainted, { once: true });
      removeReadyListener = () => win.removeEventListener('load', markPainted);
    }
  }

  maybeRelease();

  return () => {
    clearTimers();
    removeReadyListener();
  };
}

// Astro's ClientRouter swaps the body without re-running module scripts, so the
// cover from the next page would otherwise pile up as hidden leftovers.
// `startBootCover` removes it immediately when the boot is already done.
if (typeof document !== 'undefined') {
  document.addEventListener('astro:page-load', () => {
    startBootCover();
  });
}
