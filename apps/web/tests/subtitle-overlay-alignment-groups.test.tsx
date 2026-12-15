/**
 * ASS alignment groups — `\an8` (top) and `\an2` (bottom) at the same time.
 * ---------------------------------------------------------------------------
 * Regression pin for the "top line merges into the bottom box" bug:
 *
 * - `buildOverlayGroups` must key its grouping on the alignment
 *   (vertical + horizontal), so a `\an8` cue and a `\an2` cue active at the
 *   same timestamp become TWO independently positioned overlay blocks.
 * - Each block carries its own `data-ass-align="<vertical>-<horizontal>"`
 *   (player.css resolves `top` / `bottom` / `middle` from it).
 * - Same-alignment cues still stack inside ONE block (ASS Dialogue layering).
 * - Tag-only cues (only `{\an8}`, empty once tags are stripped) are dropped.
 * ------------------------------------------------------------------------- */

import { describe, it, expect } from 'bun:test';
import { render, cleanup } from '@testing-library/react';
import type { SubtitleCue } from '../src/features/player/subtitle-reader';
import { SubtitleOverlay } from '@/components/player/SubtitleOverlay';

const appearance = {
  fontSize: 20,
  textColor: 'oklch(98% 0 0deg)',
  backgroundColor: 'oklch(0% 0 0 / 0.72)',
  backgroundPadding: 8,
  verticalPosition: 96,
};

function props(cues: SubtitleCue[], activeCueIds: number[]) {
  return {
    cues,
    activeCueId: activeCueIds[0] ?? null,
    activeCueIds,
    displayMode: 'visible' as const,
    isRevealed: true,
    appearance,
  };
}

function stackedBlocks(): HTMLElement[] {
  return [
    ...document.querySelectorAll<HTMLElement>(
      '[data-entei-subtitle-overlay] .entei-subtitle-overlay--stacked',
    ),
  ];
}

describe('SubtitleOverlay — alignment groups (\\an8 top + \\an2 bottom)', () => {
  it('renders \\an8 and \\an2 cues at the same time as two independent blocks', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 0, end: 10, text: '{\\an8}上にあるはずのセリフ' },
      { id: 1, start: 0, end: 10, text: '{\\an2}下のセリフ' },
    ];
    render(<SubtitleOverlay {...props(cues, [0, 1])} />);

    const blocks = stackedBlocks();
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.getAttribute('data-ass-align')).toBe('top-center');
    expect(blocks[1]!.getAttribute('data-ass-align')).toBe('bottom-center');
    expect(blocks[0]!.textContent).toBe('上にあるはずのセリフ');
    expect(blocks[1]!.textContent).toBe('下のセリフ');
    // Each block is its own positioned box, not a shared one.
    expect(blocks[0]).not.toBe(blocks[1]);
    cleanup();
  });

  it('stacks same-alignment cues inside one block (regression)', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 0, end: 10, text: '{\\an8}上の1行目' },
      { id: 1, start: 0, end: 10, text: '{\\an8}上の2行目' },
      { id: 2, start: 0, end: 10, text: '下のセリフ' },
    ];
    render(<SubtitleOverlay {...props(cues, [0, 1, 2])} />);

    const blocks = stackedBlocks();
    expect(blocks).toHaveLength(2);
    const topLines = blocks[0]!.querySelectorAll('.entei-subtitle-overlay-text');
    expect(topLines).toHaveLength(2);
    expect(topLines[0]!.textContent).toBe('上の1行目');
    expect(topLines[1]!.textContent).toBe('上の2行目');
    expect(blocks[1]!.getAttribute('data-ass-align')).toBe('bottom-center');
    expect(blocks[1]!.querySelectorAll('.entei-subtitle-overlay-text')).toHaveLength(1);
    cleanup();
  });

  it('drops tag-only cues from the groups (regression)', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 0, end: 10, text: '{\\an8}' },
      { id: 1, start: 0, end: 10, text: '{\\an2}本体' },
    ];
    render(<SubtitleOverlay {...props(cues, [0, 1])} />);

    const overlay = document.querySelector('[data-entei-subtitle-overlay]')!;
    expect(overlay.textContent).toBe('本体');
    expect(overlay.querySelectorAll('.entei-subtitle-overlay-text')).toHaveLength(1);
    // Only one surviving group → legacy single-block DOM, no stack container.
    expect(overlay.classList.contains('entei-subtitle-overlay-stack')).toBe(false);
    expect(overlay.getAttribute('data-ass-align')).toBe('bottom-center');
    cleanup();
  });

  it('keeps a single cue with mixed \\an runs split into separate blocks', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 0, end: 10, text: '{\\an8}上{\\an2}下' },
    ];
    render(<SubtitleOverlay {...props(cues, [0])} />);

    const blocks = stackedBlocks();
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.getAttribute('data-ass-align')).toBe('top-center');
    expect(blocks[1]!.getAttribute('data-ass-align')).toBe('bottom-center');
    expect(blocks[0]!.textContent).toBe('上');
    expect(blocks[1]!.textContent).toBe('下');
    cleanup();
  });
});
