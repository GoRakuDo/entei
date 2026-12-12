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
 * Note: this is best-effort. If the user lands mid-history (an entry the app
 * never navigated through), the cursor starts at 0 and ← reads as disabled.
 * Undoing that would require walking `history.state`, which the ClientRouter
 * does not populate predictably.
 */
export interface HistoryCursor {
  /** Position inside the entries this session navigated through. */
  index: number;
  /** Furthest position reached in this session. */
  max: number;
}

export type HistoryStep = 'navigate' | 'back' | 'forward';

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

/** Which history buttons have somewhere to go. */
export function historyAvailability(cursor: HistoryCursor): HistoryAvailability {
  return { back: cursor.index > 0, forward: cursor.index < cursor.max };
}
