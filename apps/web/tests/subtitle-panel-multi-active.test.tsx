/**
 * SubtitlePanel — same-time multi-cue highlight contract.
 * ---------------------------------------------------------------------------
 * ASS files can emit several Dialogue lines with the SAME start time (e.g.
 * 00:11 「群れが隣接すると」 and 00:11 「姉もさ」). The overlay stacks all of them;
 * the panel must highlight EVERY active cue, not only the single
 * representative `activeCueId`.
 *
 * Covers:
 * - `activeCueIds` with two same-time cues → BOTH rows highlighted.
 * - `activeCueIds` with a subset → only listed cues highlighted.
 * - Single-cue fallback (`activeCueIds` omitted, `activeCueId` set) → 1 row.
 * - `activeCueIds: []` → nothing highlighted (authoritative when passed).
 * --------------------------------------------------------------------------- */

import { describe, it, expect, vi, beforeEach, afterEach } from 'bun:test';
import { render, cleanup, screen } from '@testing-library/react';
import { SubtitlePanel } from '@/components/player/SubtitlePanel';
import type { SubtitleCue } from '@/features/player/subtitle-reader';

beforeEach(() => {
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

// Same-time pair at 00:11 followed by a later cue.
const sameTimeCues: SubtitleCue[] = [
  { id: 10, start: 11, end: 13, text: '群れが隣接すると' },
  { id: 11, start: 11, end: 13, text: '姉もさ' },
  { id: 12, start: 15, end: 17, text: '後の台詞' },
];

function activeCueButtons(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>('.entei-subtitle-cue--active'),
  );
}

describe('SubtitlePanel — same-time multi-cue highlight', () => {
  it('highlights BOTH same-time cues when activeCueIds contains both', () => {
    const { container } = render(
      <SubtitlePanel
        cues={sameTimeCues}
        activeCueId={10}
        activeCueIds={[10, 11]}
        onCueClick={vi.fn()}
      />,
    );

    const active = activeCueButtons(container);
    expect(active).toHaveLength(2);
    expect(active.map((el) => el.getAttribute('data-cue-id'))).toEqual([
      '10',
      '11',
    ]);
    active.forEach((el) => {
      expect(el.getAttribute('aria-current')).toBe('true');
      // The row wrapper carries the active modifier too.
      expect(
        el.closest('.entei-subtitle-cue-row')?.classList.contains(
          'entei-subtitle-cue-row--active',
        ),
      ).toBe(true);
    });

    // The later cue stays unhighlighted.
    const later = container.querySelector<HTMLElement>(
      '.entei-subtitle-cue[data-cue-id="12"]',
    );
    expect(later).not.toBeNull();
    expect(later!.classList.contains('entei-subtitle-cue--active')).toBe(false);
    expect(later!.getAttribute('aria-current')).toBeNull();
  });

  it('highlights only the cues listed in activeCueIds', () => {
    const { container } = render(
      <SubtitlePanel
        cues={sameTimeCues}
        activeCueId={10}
        activeCueIds={[11]}
        onCueClick={vi.fn()}
      />,
    );

    const active = activeCueButtons(container);
    expect(active).toHaveLength(1);
    expect(active[0]!.getAttribute('data-cue-id')).toBe('11');
  });

  it('falls back to single activeCueId when activeCueIds is omitted', () => {
    const { container } = render(
      <SubtitlePanel
        cues={sameTimeCues}
        activeCueId={10}
        onCueClick={vi.fn()}
      />,
    );

    const active = activeCueButtons(container);
    expect(active).toHaveLength(1);
    expect(active[0]!.getAttribute('data-cue-id')).toBe('10');
  });

  it('highlights nothing when activeCueIds is an explicit empty list', () => {
    const { container } = render(
      <SubtitlePanel
        cues={sameTimeCues}
        activeCueId={10}
        activeCueIds={[]}
        onCueClick={vi.fn()}
      />,
    );

    expect(activeCueButtons(container)).toHaveLength(0);
  });

  it('renders both same-time lines in the panel list (no collapse)', () => {
    render(
      <SubtitlePanel
        cues={sameTimeCues}
        activeCueId={10}
        activeCueIds={[10, 11]}
        onCueClick={vi.fn()}
      />,
    );
    expect(screen.getByText('群れが隣接すると')).not.toBeNull();
    expect(screen.getByText('姉もさ')).not.toBeNull();
  });
});
