/**
 * titlebar-history — in-app back/forward cursor for the Entei title bar.
 * ---------------------------------------------------------------------------
 * The title bar's ← / → buttons must report `aria-disabled` when there is
 * nowhere to go. `window.history.length` is not usable for that (it counts the
 * whole tab session, including entries from before the app loaded, and it is
 * not decremented by `back()`), so the bar keeps its own cursor:
 *
 *   - `navigate`  the ClientRouter swapped to a new page (`astro:page-load`)
 *   - `back`      the user pressed ←
 *   - `forward`   the user pressed →
 *
 * `index` is the position inside the entries this session walked through and
 * `max` is the furthest position reached, so → stays enabled after going back.
 *
 * The position is persisted PER HISTORY ENTRY in `history.state` (under
 * `HISTORY_INDEX_KEY`, alongside the ClientRouter's own `index`/`scrollX`
 * keys, which are preserved). That is what makes ←/→ survive a browser-driven
 * back/forward: the ClientRouter fires `astro:page-load` for the entry it
 * popped to, and a URL-change-based "this is a navigation" guess there would
 * step the cursor a second time (back → `(0,1)` became `(1,1)` on page load,
 * so → was disabled forever). Reading the entry's own stored index is immune to
 * that, and it is idempotent — replaying a sync for the same entry produces the
 * same cursor.
 *
 * `max` (the furthest position reached) cannot live in `history.state`
 * usefully: an entry written before the user walked forward keeps its stale
 * value, so it stays in memory for the lifetime of the document.
 *
 * Note: this is best-effort. If the user lands mid-history on an entry the app
 * never wrote (a link from outside the app), the cursor falls back to the
 * navigation step and ← may read as disabled.
 */
export interface HistoryCursor {
  /** Position inside the entries this session navigated through. */
  index: number;
  /** Furthest position reached in this session. */
  max: number;
}

export type HistoryStep = 'navigate' | 'back' | 'forward';

/** `history.state` key holding this entry's position in the in-app history. */
export const HISTORY_INDEX_KEY = 'enteiHistoryIndex';

export interface HistoryAvailability {
  back: boolean;
  forward: boolean;
}

/** A fresh cursor: nothing to go back to, nothing ahead. */
export function initialHistoryCursor(): HistoryCursor {
  return { index: 0, max: 0 };
}

/** Apply one navigation/back/forward step. Returns the same object when the step is impossible. */
export function stepHistory(cursor: HistoryCursor, step: HistoryStep): HistoryCursor {
  switch (step) {
    case 'navigate': {
      const index = cursor.index + 1;
      return { index, max: index };
    }
    case 'back':
      return cursor.index > 0 ? { index: cursor.index - 1, max: cursor.max } : cursor;
    case 'forward':
      return cursor.index < cursor.max
        ? { index: cursor.index + 1, max: cursor.max }
        : cursor;
  }
}

/**
 * Read the position stored on a `history.state` value. Returns null for every
 * shape that is not a usable index, so an unknown/absent state never throws and
 * never fabricates a position.
 */
export function readHistoryIndex(state: unknown): number | null {
  if (typeof state !== 'object' || state === null) return null;
  const value = (state as Record<string, unknown>)[HISTORY_INDEX_KEY];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    return null;
  }
  return value;
}

/**
 * The `history.state` value that records `index` for the current entry,
 * preserving every key the ClientRouter owns (`index`, `scrollX`, `scrollY`).
 */
export function withHistoryIndex(
  state: unknown,
  index: number,
): Record<string, unknown> {
  const base =
    typeof state === 'object' && state !== null
      ? (state as Record<string, unknown>)
      : {};
  return { ...base, [HISTORY_INDEX_KEY]: index };
}

/**
 * Cursor for the entry that just became active.
 *
 * `storedIndex` is the entry's own `history.state` position (null when the app
 * never wrote one) and `previous` is the cursor before this sync — null on the
 * very first sync of the document, where "nothing written yet" means "fresh
 * load", not "navigated". Both cases keep ← disabled on first paint while a
 * real ClientRouter navigation still enables it.
 */
export function cursorForEntry(
  storedIndex: number | null,
  previous: HistoryCursor | null,
): HistoryCursor {
  if (storedIndex !== null) {
    return { index: storedIndex, max: Math.max(previous?.max ?? 0, storedIndex) };
  }
  return previous === null
    ? initialHistoryCursor()
    : stepHistory(previous, 'navigate');
}

/** Which history buttons have somewhere to go. */
export function historyAvailability(cursor: HistoryCursor): HistoryAvailability {
  return { back: cursor.index > 0, forward: cursor.index < cursor.max };
}
