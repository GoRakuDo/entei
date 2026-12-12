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
  historyAvailability,
  initialHistoryCursor,
  stepHistory,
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
