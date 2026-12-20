/**
 * titlebar-binding — DOM wiring for the Entei title bar.
 * ---------------------------------------------------------------------------
 * Two behaviours live here instead of inline in `TitleBar.astro` because both
 * are idempotency-sensitive and both are worth a real DOM test:
 *
 *   1. the ← / → history buttons (cursor in `titlebar-history.ts`)
 *   2. the /settings/ sidebar toggle, which dispatches
 *      `entei:settings-sidebar-toggle` for the `SettingsApp` island
 *
 * WHY IDEMPOTENCY IS LOAD-BEARING
 * -------------------------------
 * `TitleBar.astro` ships these as bundled (deferred) module scripts, so they
 * run while `document.readyState === 'interactive'`. That made the tail of the
 * script (`readyState === 'loading' ? onDOMContentLoaded : init()`) fire
 * `init()` immediately — and the ClientRouter dispatches `astro:page-load` on
 * the INITIAL load as well, so the SAME element got initialised twice. What
 * that actually broke, as measured:
 *
 *   - the /settings/ toggle dispatched `entei:settings-sidebar-toggle` TWICE per
 *     click, and the two dispatches cancelled the sidebar toggle out, so the
 *     title-bar button did nothing (reproduced, fixed);
 *   - the history buttons also ended up with two listeners, and TWO listeners
 *     can step the history twice per click. `next === cursor` does NOT stop
 *     the second one: the handlers share the cursor variable, so the second
 *     reads the value the first already advanced
 *     (`index 2, max 2`: `(2,2) → back → (1,2)` then `(1,2) → back → (0,2)`,
 *     so `next !== cursor` and `history.back()` runs a second time). Only the
 *     edges bail — `index === 0` for back and `index === max` for forward.
 *     With two listeners a single click can therefore overshoot the entry the
 *     user asked for and skip one reachable history step. The guard keeps the
 *     listener count at one; it is NOT a cosmetic cleanup.
 *
 * The guard therefore lives on the ELEMENT (`data-entei-history-bound` /
 * `data-entei-settings-bound`), not in a module variable: the ClientRouter
 * replaces the bar's buttons wholesale on an SPA swap, and a fresh element has
 * no flag and must be bound while a surviving element keeps its single
 * listener. `locale-switcher.ts` uses the same `dataset` guard for the same
 * reason.
 */

import {
  cursorForEntry,
  historyAvailability,
  initialHistoryCursor,
  readHistoryIndex,
  stepHistory,
  withHistoryIndex,
  type HistoryCursor,
} from './titlebar-history';

/** Dataset flag marking a history button whose click listener is installed. */
export const HISTORY_BOUND_FLAG = 'enteiHistoryBound';

/** Dataset flag marking the settings toggle whose click listener is installed. */
export const SETTINGS_TOGGLE_BOUND_FLAG = 'enteiSettingsBound';

/** Window custom event the `SettingsApp` island listens for. */
export const SETTINGS_SIDEBAR_TOGGLE_EVENT = 'entei:settings-sidebar-toggle';

/**
 * Window custom event announcing that the app wrote `history.state` itself.
 *
 * `TimelineFeed.openPost()` pushes a thread entry with `pushState`, which fires
 * neither `popstate` nor `astro:page-load` — the two things that make the title
 * bar re-read the entry. Without an announcement the bar kept painting the
 * PREVIOUS entry's availability, so ← stayed `aria-disabled` right after the
 * thread opened (on desktop that button is the only exit).
 */
export const HISTORY_CHANGED_EVENT = 'entei:history-changed';

const HISTORY_BUTTONS = ['back', 'forward'] as const;
type HistoryButtonName = (typeof HISTORY_BUTTONS)[number];

/**
 * The slice of `Window` this module needs. Narrowed to a structural type so a
 * test can pass a plain recorder instead of a real `History`.
 */
export interface TitlebarHistoryLike {
  state: unknown;
  back(): void;
  forward(): void;
  replaceState(state: unknown, unused: string): void;
}

/**
 * Bind `handler` to `el`'s click AT MOST ONCE, using `flag` in the element's
 * dataset as the idempotency token. Returns true when this call installed the
 * listener.
 *
 * The flag is written on the element itself, so the guarantee survives every
 * re-entry (`DOMContentLoaded` + `astro:page-load` on first load, plus one
 * `astro:page-load` per SPA navigation) without a module-level bookkeeping set
 * that would go stale when the element is replaced.
 */
export function bindClickOnce(
  el: HTMLElement,
  flag: string,
  handler: (event: Event) => void,
): boolean {
  if (el.dataset[flag] === 'true') return false;
  el.dataset[flag] = 'true';
  el.addEventListener('click', handler);
  return true;
}

export interface TitlebarHistoryController {
  /**
   * Re-sync the cursor for the entry that just became active and (re)bind the
   * current buttons. Safe to call any number of times per document: the cursor
   * read is idempotent for the same `history.state`, and the element-side flag
   * keeps the listeners at one per button.
   */
  init(): void;
  /** Restore the cursor after a browser-driven back/forward (`popstate`). */
  restoreFromPopstate(): void;
}

/**
 * Create the history-button controller for one document.
 *
 * The cursor position is stored ON THE HISTORY ENTRY (`history.state`), not
 * inferred from a URL change: the ClientRouter fires `astro:page-load` for the
 * entry a browser back/forward popped to, and a URL-diff there double-stepped
 * the cursor (back → `(0,1)` became `(1,1)` on page load, killing →). Reading
 * the entry's own index makes the sync idempotent.
 */
export function createTitlebarHistoryController(
  doc: Document,
  win: { history: TitlebarHistoryLike },
): TitlebarHistoryController {
  let cursor: HistoryCursor = initialHistoryCursor();
  /** False until the first sync of this document has run. */
  let synced = false;

  function button(name: HistoryButtonName): HTMLButtonElement | null {
    return doc.querySelector<HTMLButtonElement>(`[data-entei-history="${name}"]`);
  }

  function paint(): void {
    const availability = historyAvailability(cursor);
    for (const name of HISTORY_BUTTONS) {
      const btn = button(name);
      if (!btn) continue;
      btn.setAttribute('aria-disabled', availability[name] ? 'false' : 'true');
    }
  }

  /** Record this entry's position without disturbing the router's own keys. */
  function storeCursor(): void {
    try {
      win.history.replaceState(
        withHistoryIndex(win.history.state, cursor.index),
        '',
      );
    } catch {
      // Sandboxed documents refuse replaceState. The cursor then stays in
      // memory only, which degrades to the old "back/forward does not persist"
      // — never to a wrong direction.
    }
  }

  function bind(name: HistoryButtonName): void {
    const btn = button(name);
    if (!btn) return;
    bindClickOnce(btn, HISTORY_BOUND_FLAG, () => {
      // A caller such as `TimelineFeed.openPost()` can `pushState` a new entry
      // without an `astro:page-load`, so the in-memory cursor can be stale here.
      // Re-read the CURRENT entry's stored index before stepping, exactly like
      // `restoreFromPopstate()` does; otherwise `stepHistory` computes
      // `next === cursor` and the click silently does nothing.
      const stored = readHistoryIndex(win.history.state);
      if (stored !== null && stored !== cursor.index) {
        cursor = { index: stored, max: Math.max(cursor.max, stored) };
      }
      const next = stepHistory(cursor, name);
      // Nowhere to go: leave both the cursor and `history` untouched.
      if (next === cursor) return;
      cursor = next;
      paint();
      if (name === 'back') win.history.back();
      else win.history.forward();
    });
  }

  function init(): void {
    cursor = cursorForEntry(
      readHistoryIndex(win.history.state),
      synced ? cursor : null,
    );
    synced = true;
    storeCursor();

    // The ClientRouter replaces the buttons, so bind whatever is in the DOM
    // now. Already-bound elements are skipped by the element-side flag.
    bind('back');
    bind('forward');
    paint();
  }

  function restoreFromPopstate(): void {
    const stored = readHistoryIndex(win.history.state);
    // An entry the app never wrote has no position to restore; leaving the
    // cursor alone (instead of stepping it) keeps a single decision per event.
    if (stored === null) return;
    cursor = cursorForEntry(stored, cursor);
    paint();
  }

  return { init, restoreFromPopstate };
}

/**
 * Repaint the ← / → buttons after the app wrote a history entry on its own.
 *
 * The handler is `restoreFromPopstate()`, which only re-reads the current
 * entry's stored index and paints — it never steps the cursor, so it is
 * idempotent and even a listener registered twice cannot double-step the
 * history. `TitleBar.astro` calls this once per document (its scripts are
 * modules, so an SPA swap does not re-run them).
 */
export function bindHistoryChanged(
  win: { addEventListener(type: string, handler: () => void): void },
  controller: TitlebarHistoryController,
): void {
  win.addEventListener(HISTORY_CHANGED_EVENT, () =>
    controller.restoreFromPopstate(),
  );
}

/**
 * Bind the title bar's settings sidebar toggle (rendered on /settings/ only).
 * Returns true when this call installed the listener.
 *
 * `dispatch` is injected so the module owns no `window` reference outside the
 * structural contract above.
 */
export function bindSettingsSidebarToggle(
  doc: Document,
  dispatch: (event: Event) => void,
): boolean {
  const toggle = doc.querySelector<HTMLButtonElement>(
    '[data-entei-settings-sidebar-toggle]',
  );
  if (!toggle) return false;
  return bindClickOnce(toggle, SETTINGS_TOGGLE_BOUND_FLAG, () => {
    // Same window custom event the SettingsApp island listens for — one source
    // of truth for the sidebar's collapsed state.
    dispatch(new CustomEvent(SETTINGS_SIDEBAR_TOGGLE_EVENT));
  });
}
