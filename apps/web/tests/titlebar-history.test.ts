/**
 * Title bar back/forward cursor.
 * ---------------------------------------------------------------------------
 * The ← / → buttons publish `aria-disabled` from this cursor instead of
 * `window.history.length` (which counts the whole tab session and is never
 * decremented by `back()`). The pinned behaviour:
 *
 *   - a fresh load has nowhere to go in either direction
 *   - a navigation enables ←
 *   - going back enables →, and → walks forward again
 *   - an impossible step returns the SAME object so the click handler can
 *     bail out without mutating state
 */
import { describe, expect, it } from 'bun:test';
import {
  HISTORY_INDEX_KEY,
  cursorForEntry,
  historyAvailability,
  initialHistoryCursor,
  readHistoryIndex,
  stepHistory,
  withHistoryIndex,
} from '../src/features/window/titlebar-history';

describe('titlebar history cursor', () => {
  it('starts with nothing to go back or forward to', () => {
    expect(historyAvailability(initialHistoryCursor())).toEqual({
      back: false,
      forward: false,
    });
  });

  it('enables back after a navigation', () => {
    const cursor = stepHistory(initialHistoryCursor(), 'navigate');
    expect(historyAvailability(cursor)).toEqual({ back: true, forward: false });
  });

  it('enables forward after going back, and walks forward again', () => {
    let cursor = stepHistory(initialHistoryCursor(), 'navigate');
    cursor = stepHistory(cursor, 'navigate');
    cursor = stepHistory(cursor, 'back');
    expect(historyAvailability(cursor)).toEqual({ back: true, forward: true });
    cursor = stepHistory(cursor, 'forward');
    expect(historyAvailability(cursor)).toEqual({ back: true, forward: false });
  });

  it('returns the same object for an impossible step', () => {
    const start = initialHistoryCursor();
    expect(stepHistory(start, 'back')).toBe(start);
    expect(stepHistory(start, 'forward')).toBe(start);
  });

  it('drops the forward entries when navigating after a back', () => {
    let cursor = stepHistory(initialHistoryCursor(), 'navigate');
    cursor = stepHistory(cursor, 'navigate');
    cursor = stepHistory(cursor, 'back');
    cursor = stepHistory(cursor, 'navigate');
    expect(historyAvailability(cursor)).toEqual({ back: true, forward: false });
  });
});

describe('history.state persistence', () => {
  it('reads a position out of history.state and rejects everything else', () => {
    expect(readHistoryIndex({ [HISTORY_INDEX_KEY]: 2 })).toBe(2);
    expect(readHistoryIndex({ [HISTORY_INDEX_KEY]: 0 })).toBe(0);
    expect(readHistoryIndex(null)).toBeNull();
    expect(readHistoryIndex(undefined)).toBeNull();
    expect(readHistoryIndex('2')).toBeNull();
    expect(readHistoryIndex({})).toBeNull();
    expect(readHistoryIndex({ [HISTORY_INDEX_KEY]: -1 })).toBeNull();
    expect(readHistoryIndex({ [HISTORY_INDEX_KEY]: 1.5 })).toBeNull();
    expect(readHistoryIndex({ [HISTORY_INDEX_KEY]: '2' })).toBeNull();
  });

  it('preserves the ClientRouter keys when writing the position', () => {
    expect(withHistoryIndex({ index: 4, scrollX: 0, scrollY: 120 }, 3)).toEqual({
      index: 4,
      scrollX: 0,
      scrollY: 120,
      [HISTORY_INDEX_KEY]: 3,
    });
    expect(withHistoryIndex(null, 1)).toEqual({ [HISTORY_INDEX_KEY]: 1 });
  });
});

describe('cursorForEntry', () => {
  it('starts empty on a fresh document with no stored position', () => {
    expect(cursorForEntry(null, null)).toEqual(initialHistoryCursor());
  });

  it('treats an unstored entry after the first sync as a navigation', () => {
    const before = stepHistory(initialHistoryCursor(), 'navigate');
    const after = cursorForEntry(null, before);
    expect(after).toEqual({ index: 2, max: 2 });
    expect(historyAvailability(after)).toEqual({ back: true, forward: false });
  });

  it('restores the position stored on a reloaded entry', () => {
    expect(cursorForEntry(2, null)).toEqual({ index: 2, max: 2 });
  });

  it('keeps FORWARD enabled after a browser back (the regression)', () => {
    // /a → /b, then ← : the cursor is (0, max 1). The ClientRouter fires
    // astro:page-load for the popped entry, whose stored index is 0 — reading it
    // must not step the cursor a second time (that made it (1,1), so → died).
    let cursor = cursorForEntry(null, null);
    expect(cursor).toEqual({ index: 0, max: 0 });
    cursor = cursorForEntry(null, cursor);
    expect(cursor).toEqual({ index: 1, max: 1 });
    cursor = stepHistory(cursor, 'back');
    expect(cursor).toEqual({ index: 0, max: 1 });

    cursor = cursorForEntry(readHistoryIndex({ [HISTORY_INDEX_KEY]: 0 }), cursor);
    expect(cursor).toEqual({ index: 0, max: 1 });
    expect(historyAvailability(cursor)).toEqual({ back: false, forward: true });

    // → walks forward again and lands on /b's stored position 1.
    cursor = stepHistory(cursor, 'forward');
    cursor = cursorForEntry(readHistoryIndex({ [HISTORY_INDEX_KEY]: 1 }), cursor);
    expect(cursor).toEqual({ index: 1, max: 1 });
    expect(historyAvailability(cursor)).toEqual({ back: true, forward: false });
  });

  it('is idempotent: replaying the same entry never moves the cursor', () => {
    const stored = readHistoryIndex({ [HISTORY_INDEX_KEY]: 2 });
    let cursor = cursorForEntry(stored, { index: 2, max: 3 });
    const first = cursor;
    cursor = cursorForEntry(stored, cursor);
    cursor = cursorForEntry(stored, cursor);
    expect(cursor).toEqual(first);
    expect(cursor).toEqual({ index: 2, max: 3 });
  });

  it('drops the forward range when navigating after a back', () => {
    // /a(0) → /b(1) → ← to /a(0, max 1) → link to /c pushes a NEW entry with no
    // stored position: that is a navigation, so max collapses to the new index.
    let cursor = cursorForEntry(null, null);
    cursor = cursorForEntry(null, cursor);
    cursor = stepHistory(cursor, 'back');
    cursor = cursorForEntry(null, cursor);
    expect(cursor).toEqual({ index: 1, max: 1 });
    expect(historyAvailability(cursor)).toEqual({ back: true, forward: false });
  });
});
