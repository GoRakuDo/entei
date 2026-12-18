/**
 * SubtitlePanel → useCueVirtualList array-identity contract.
 * ---------------------------------------------------------------------------
 * The virtual list hook memoises its O(n) work against the identity of the
 * `cues` array it receives:
 *
 *   - `cuesById`        — Map of every cue (use-cue-virtual-list.ts:370)
 *   - `measuredHeights` — height cache projection (:379)
 *   - `offsets`         — `buildCueOffsets` Float64Array allocation (:393)
 *
 * Those memos are keyed on `[cues]`. SubtitlePanel used to pass
 * `panelRows.map((r) => r.cue)` inline, which allocates a fresh array on every
 * render — so all three memos missed on every scroll frame, and the panel
 * rebuilt 3×O(n) work per frame for long (movie-length) subtitles.
 *
 * This test pins the contract: a re-render with an unchanged `cues` array must
 * hand the hook the SAME array instance.
 * --------------------------------------------------------------------------- */

import { describe, it, expect, vi, beforeEach, afterEach } from 'bun:test';
import { render, cleanup } from '@testing-library/react';
// Static import (not top-level `await import`) on purpose: on Bun 1.4.5 a
// top-level dynamic import of a module whose dependency is replaced by a
// `vi.mock` async factory that itself `await import`s the mocked module
// deadlocks the test runner forever (measured 2026-11). `vi.mock` is hoisted
// above this import, so the mock still applies.
import { SubtitlePanel } from '@/components/player/SubtitlePanel';
import type { SubtitleCue } from '@/features/player/subtitle-reader';

/** Every `cues` array instance handed to the hook, in render order. */
const receivedCues: SubtitleCue[][] = [];

// Wrap the real hook so the component still behaves exactly as in production;
// only the argument identity is recorded.
vi.mock('@/features/player/use-cue-virtual-list', async () => {
  const actual = await import('@/features/player/use-cue-virtual-list');
  // Capture the real hook NOW: on Bun 1.4.5 the namespace object returned by
  // the dynamic import has its bindings rewritten to the mock once this
  // factory returns, so calling `actual.useCueVirtualList` later would invoke
  // this wrapper again → infinite recursion (stack overflow / hang).
  const realUseCueVirtualList = actual.useCueVirtualList;
  return {
    ...actual,
    useCueVirtualList: (options: { cues: SubtitleCue[]; enabled: boolean }) => {
      receivedCues.push(options.cues);
      return realUseCueVirtualList(options);
    },
  };
});


function manyCues(count: number): SubtitleCue[] {
  return Array.from({ length: count }, (_, i) => ({
    id: i,
    start: i * 2,
    end: i * 2 + 2,
    text: `cue ${i}`,
  }));
}

beforeEach(() => {
  receivedCues.length = 0;
  global.ResizeObserver = vi.fn(function () {
    return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
  });
  window.matchMedia =
    window.matchMedia ||
    vi.fn().mockImplementation(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('SubtitlePanel cue array identity', () => {
  it('passes the same cues array to the virtual list across re-renders', () => {
    const cues = manyCues(3000);
    const props = { cues, activeCueId: null as number | null, onCueClick: vi.fn() };

    const { rerender } = render(<SubtitlePanel {...props} />);
    rerender(<SubtitlePanel {...props} />);
    rerender(<SubtitlePanel {...props} />);

    expect(receivedCues.length).toBeGreaterThanOrEqual(3);
    const first = receivedCues[0];
    if (!first) throw new Error('useCueVirtualList was never called');
    for (const seen of receivedCues) {
      expect(seen).toBe(first);
    }

    // The projection is a real one-to-one mapping of the panel rows.
    expect(first).toHaveLength(cues.length);
    expect(first[0]).toBe(cues[0]);
    expect(first[first.length - 1]).toBe(cues[cues.length - 1]);
  });

  it('rebuilds the array only when the cues prop actually changes', () => {
    const cues = manyCues(10);
    const { rerender } = render(
      <SubtitlePanel cues={cues} activeCueId={null} onCueClick={vi.fn()} />,
    );
    rerender(<SubtitlePanel cues={cues} activeCueId={null} onCueClick={vi.fn()} />);
    const stable = receivedCues[receivedCues.length - 1];

    const next = manyCues(12);
    rerender(
      <SubtitlePanel cues={next} activeCueId={null} onCueClick={vi.fn()} />,
    );
    const latest = receivedCues[receivedCues.length - 1];
    if (!latest) throw new Error('useCueVirtualList was never called');

    expect(latest).not.toBe(stable);
    expect(latest).toHaveLength(12);
  });
});
