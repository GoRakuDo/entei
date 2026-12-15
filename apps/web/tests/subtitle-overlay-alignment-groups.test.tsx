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
import {
  findActiveCues,
  parseSubtitle,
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

  it('parses a Haruhana-shaped ASS and renders top/bottom as TWO blocks (end-to-end)', () => {
    // Real fixture shape: placement comes from the Style Alignment column.
    const ass = [
      '[Script Info]',
      'Title: Ikoku Nikki 08',
      '',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      'Style: Dial-JPN,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,2,10,10,10,1',
      'Style: Dial-JPN-TOP,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,8,10,10,10,1',
      '',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Dialogue: 7,0:00:17.35,0:00:19.25,Dial-JPN-TOP,,0,0,0,,群れが隣接すると',
      'Dialogue: 7,0:00:17.93,0:00:19.25,Dial-JPN,,0,0,0,,姉もさ',
    ].join('\n');
    const parsed = parseSubtitle(ass);
    const active = findActiveCues(parsed.cues, 19.0);
    expect(active.map((cue) => cue.text)).toEqual([
      '{\\an8}群れが隣接すると',
      '姉もさ',
    ]);
    render(
      <SubtitleOverlay {...props(parsed.cues, active.map((cue) => cue.id))} />,
    );

    const blocks = stackedBlocks();
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.getAttribute('data-ass-align')).toBe('top-center');
    expect(blocks[1]!.getAttribute('data-ass-align')).toBe('bottom-center');
    expect(blocks[0]!.textContent).toBe('群れが隣接すると');
    expect(blocks[1]!.textContent).toBe('姉もさ');
    cleanup();
  });

  it('renders Haruhana rows 64/65 (same start 7.74) as TWO separate blocks', () => {
    // Both lines start at 7.74 — same-start normalization used to glue them
    // into one cue, so the top line landed inside the bottom box.
    const ass = [
      '[Script Info]',
      'Title: Ikoku Nikki 08',
      '',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      'Style: Dial-JPN,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,2,10,10,10,1',
      'Style: Dial-JPN-TOP,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,8,10,10,10,1',
      '',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Dialogue: 7,0:00:07.74,0:00:10.96,Dial-JPN-TOP,,0,0,0,,ただ面積が必要なのではなく',
      'Dialogue: 7,0:00:07.74,0:00:11.90,Dial-JPN,,0,0,0,,朝　あなた　私の部屋に',
    ].join('\n');
    const parsed = parseSubtitle(ass);
    expect(parsed.cues).toHaveLength(2);
    const active = findActiveCues(parsed.cues, 10.0);
    expect(active.map((cue) => cue.text)).toEqual([
      '{\\an8}ただ面積が必要なのではなく',
      '朝 あなた 私の部屋に',
    ]);
    render(<SubtitleOverlay {...props(parsed.cues, active.map((cue) => cue.id))} />);

    const blocks = stackedBlocks();
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.getAttribute('data-ass-align')).toBe('top-center');
    expect(blocks[1]!.getAttribute('data-ass-align')).toBe('bottom-center');
    expect(blocks[0]!.textContent).toBe('ただ面積が必要なのではなく');
    expect(blocks[1]!.textContent).toBe('朝 あなた 私の部屋に');
    cleanup();
  });

  it('splits \\an8 + \\an1 runs into top-center and bottom-left blocks', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 0, end: 10, text: '{\\an8}上{\\an1}下左' },
    ];
    render(<SubtitleOverlay {...props(cues, [0])} />);

    const blocks = stackedBlocks();
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.getAttribute('data-ass-align')).toBe('top-center');
    expect(blocks[1]!.getAttribute('data-ass-align')).toBe('bottom-left');
    expect(blocks[0]!.textContent).toBe('上');
    expect(blocks[1]!.textContent).toBe('下左');
    // Horizontal placement reaches CSS: left inline anchor + left text-align.
    expect(blocks[1]!.style.left).toBe('var(--entei-space-24)');
    const leftLine = blocks[1]!.querySelector<HTMLElement>(
      '.entei-subtitle-overlay-text',
    )!;
    expect(leftLine.style.textAlign).toBe('left');
    cleanup();
  });

  it('treats \\an3 as bottom-right and \\an7 / \\an9 as top-left / top-right', () => {
    const cases: Array<[string, string, 'left' | 'right', 'top' | 'bottom']> = [
      ['{\\an3}下右', 'bottom-right', 'right', 'bottom'],
      ['{\\an7}上左', 'top-left', 'left', 'top'],
      ['{\\an9}上右', 'top-right', 'right', 'top'],
    ];
    for (const [text, align, horizontal, vertical] of cases) {
      const cues: SubtitleCue[] = [{ id: 0, start: 0, end: 10, text }];
      render(<SubtitleOverlay {...props(cues, [0])} />);
      const overlay = document.querySelector<HTMLElement>(
        '[data-entei-subtitle-overlay]',
      )!;
      expect(overlay.getAttribute('data-ass-align')).toBe(align);
      // Horizontal anchor is written inline; the same `data-ass-align` value
      // matches player.css `[data-ass-align$='-left']` / `'-right'` rules.
      expect(overlay.style[horizontal]).toBe('var(--entei-space-24)');
      const line = overlay.querySelector<HTMLElement>(
        '.entei-subtitle-overlay-text',
      )!;
      expect(line.style.textAlign).toBe(horizontal);
      expect(align.startsWith(vertical)).toBe(true);
      cleanup();
    }
  });
});
