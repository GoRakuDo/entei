/**
 * Same-time multi-cue overlay stacking + controls-chrome subtitle retreat.
 * ---------------------------------------------------------------------------
 * Two behaviours are pinned here:
 *
 * 1. ASS legitimately overlaps several Dialogue lines at ONE timestamp. The
 *    overlay must stack ALL of them (capped), in original read order, and a
 *    cue with a DIFFERENT `\an` must sit in its own independently positioned
 *    block — not merged into the shared block.
 * 2. The single `activeCueId` (representative cue) contract is untouched so
 *    panel auto-scroll / Anki mining / audio clipping keep working.
 *
 * `findActiveCues` boundary contract matches `findActiveCue`: inclusive
 * start, exclusive end.
 * --------------------------------------------------------------------------- */

import { describe, it, expect } from 'bun:test';
import { render, cleanup } from '@testing-library/react';
import {
  findActiveCues,
  MAX_STACKED_ACTIVE_CUES,
  type SubtitleCue,
} from '../src/features/player/subtitle-reader';
import { SubtitleOverlay } from '@/components/player/SubtitleOverlay';

const appearance = {
  fontSize: 20,
  textColor: 'oklch(98% 0 0deg)',
  backgroundColor: 'oklch(0% 0 0 / 0.72)',
  backgroundPadding: 8,
  verticalPosition: 96,
};

function makeOverlayProps(
  cues: SubtitleCue[],
  activeCueId: number | null,
  activeCueIds?: number[],
) {
  return {
    cues,
    activeCueId,
    ...(activeCueIds !== undefined ? { activeCueIds } : {}),
    displayMode: 'visible' as const,
    isRevealed: true,
    appearance,
  };
}

// ---------------------------------------------------------------------------
// findActiveCues (pure)
// ---------------------------------------------------------------------------

describe('findActiveCues', () => {
  it('returns every cue active at a time, in original read order', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 0, end: 20, text: 'おっかしいなあ' },
      { id: 1, start: 18, end: 22, text: '群れが隣接すると…' },
      { id: 2, start: 18, end: 20, text: '群れが隣接すると… 姉もさ' },
    ];
    const active = findActiveCues(cues, 18);
    expect(active).toHaveLength(3);
    expect(active.map((c) => c.id)).toEqual([0, 1, 2]);
  });

  it('caps at MAX_STACKED_ACTIVE_CUES', () => {
    const cues: SubtitleCue[] = Array.from({ length: 6 }, (_, i) => ({
      id: i,
      start: 0,
      end: 10,
      text: `line ${i}`,
    }));
    const active = findActiveCues(cues, 5);
    expect(MAX_STACKED_ACTIVE_CUES).toBe(4);
    expect(active).toHaveLength(4);
    expect(active.map((c) => c.id)).toEqual([0, 1, 2, 3]);
  });

  it('includes time === start, excludes time === end', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 10, end: 12, text: 'a' },
      { id: 1, start: 12, end: 14, text: 'b' },
    ];
    // inclusive start
    expect(findActiveCues(cues, 10).map((c) => c.id)).toEqual([0]);
    // exclusive end — 12 is cue1's start and cue0's end → only cue1
    expect(findActiveCues(cues, 12).map((c) => c.id)).toEqual([1]);
    // outside
    expect(findActiveCues(cues, 14)).toEqual([]);
    expect(findActiveCues(cues, 9.999)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Overlay stacking (DOM)
// ---------------------------------------------------------------------------

describe('SubtitleOverlay — same-time multi-cue stacking', () => {
  it('stacks multiple same-alignment cues inside one overlay block', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 0, end: 10, text: 'おっかしいなあ' },
      { id: 1, start: 0, end: 10, text: '群れが隣接すると…' },
      { id: 2, start: 0, end: 10, text: '姉もさ' },
    ];
    render(
      <SubtitleOverlay
        {...makeOverlayProps(cues, 0, [0, 1, 2])}
      />,
    );
    const overlay = document.querySelector('[data-entei-subtitle-overlay]')!;
    expect(overlay).not.toBeNull();
    const lines = overlay.querySelectorAll('.entei-subtitle-overlay-text');
    expect(lines).toHaveLength(3);
    expect(lines[0]!.textContent).toBe('おっかしいなあ');
    expect(lines[1]!.textContent).toBe('群れが隣接すると…');
    expect(lines[2]!.textContent).toBe('姉もさ');
    cleanup();
  });

  it('renders different-alignments cues as independent positioned blocks', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 0, end: 10, text: '{\\an8}上のセリフ' },
      { id: 1, start: 0, end: 10, text: '下のセリフ' },
    ];
    render(
      <SubtitleOverlay {...makeOverlayProps(cues, 0, [0, 1])} />,
    );
    const blocks = document.querySelectorAll(
      '[data-entei-subtitle-overlay] .entei-subtitle-overlay--stacked',
    );
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.getAttribute('data-ass-align')).toBe('top-center');
    expect(blocks[1]!.getAttribute('data-ass-align')).toBe('bottom-center');
    expect(blocks[0]!.textContent).toBe('上のセリフ');
    expect(blocks[1]!.textContent).toBe('下のセリフ');
    cleanup();
  });

  it('drops tag-only cues (only \\an) from the stack', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 0, end: 10, text: '{\\an8}' },
      { id: 1, start: 0, end: 10, text: '本体' },
    ];
    render(
      <SubtitleOverlay {...makeOverlayProps(cues, 0, [0, 1])} />,
    );
    const overlay = document.querySelector('[data-entei-subtitle-overlay]')!;
    expect(overlay.textContent).toBe('本体');
    expect(overlay.querySelectorAll('.entei-subtitle-overlay-text')).toHaveLength(
      1,
    );
    cleanup();
  });

  it('keeps activeCueIds[0] as the representative cue contract', () => {
    // The caller derives the representative from findActiveCues()[0]; verify
    // that the single-cue fallback (no activeCueIds) still renders exactly
    // the legacy DOM (no stack container) for the mining/scroll contract.
    const cues: SubtitleCue[] = [
      { id: 0, start: 0, end: 10, text: '代表' },
      { id: 1, start: 0, end: 10, text: '二番目' },
    ];
    render(<SubtitleOverlay {...makeOverlayProps(cues, 0)} />);
    const overlay = document.querySelector('[data-entei-subtitle-overlay]')!;
    expect(overlay.classList.contains('entei-subtitle-overlay-stack')).toBe(
      false,
    );
    expect(overlay.textContent).toBe('代表');
    cleanup();
  });
});
