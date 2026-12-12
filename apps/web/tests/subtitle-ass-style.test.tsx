/**
 * ASS override-tag display interpretation tests.
 * ---------------------------------------------------------------------------
 * Covers `features/player/subtitle-style.ts` (pure functions) and the two
 * display surfaces that consume it:
 * - `SubtitleOverlay` — tags stripped from the rendered overlay text and
 *   alignment applied (top/middle/bottom, left/center/right).
 * - `SubtitlePanel` — tags stripped from panel rows, consecutive duplicate
 *   rows collapsed, and tag-only cues hidden.
 *
 * Contract guarded here:
 * - `SubtitleCue.text` (the raw data used for saving / Anki / LRC) is NEVER
 *   rewritten — display conversion lives in a separate function.
 * --------------------------------------------------------------------------- */

import { describe, it, expect } from 'bun:test';
import { render, screen, cleanup } from '@testing-library/react';
import {
  assAlignmentHorizontal,
  assAlignmentVertical,
  assColorToRgb,
  interpretAssDisplay,
  stripAssOverrideTags,
} from '../src/features/player/subtitle-style';
import { SubtitleOverlay } from '@/components/player/SubtitleOverlay';
import { SubtitlePanel } from '@/components/player/SubtitlePanel';
import type { SubtitleCue } from '@/features/player/subtitle-reader';

const appearance = {
  fontSize: 20,
  textColor: 'oklch(98% 0 0deg)',
  backgroundColor: 'oklch(0% 0 0 / 0.72)',
  backgroundPadding: 8,
  verticalPosition: 96,
};

function makeOverlayProps(cues: SubtitleCue[], activeCueId: number | null) {
  return {
    cues,
    activeCueId,
    displayMode: 'visible' as const,
    isRevealed: true,
    appearance,
  };
}

// ---------------------------------------------------------------------------
// Pure functions
// ---------------------------------------------------------------------------

describe('stripAssOverrideTags', () => {
  it('removes every {...} block', () => {
    expect(stripAssOverrideTags('{\\an8}こんにちは')).toBe('こんにちは');
    expect(stripAssOverrideTags('{\\fnArial}こんにちは')).toBe('こんにちは');
    expect(
      stripAssOverrideTags('{\\an8}{\\i1}{\\b1}{\\c&H0000FF&}赤'),
    ).toBe('赤');
  });

  it('unescapes ASS literal braces to plain braces (same as the reader)', () => {
    // `\{` / `\}` are literal braces in ASS. The display layer
    // and the reader share one tokenizer, so BOTH emit a plain brace — the
    // mined Anki text and the on-screen text can never disagree.
    expect(stripAssOverrideTags('\\{literal\\}')).toBe('{literal}');
  });
  it('drops a MALFORMED NESTED block whole (no `{an8}` fragment left behind)', () => {
    expect(stripAssOverrideTags('{\\an8{foo}}本文')).toBe('本文');
  });
});

describe('interpretAssDisplay', () => {
  it('{\\an8} → text + top-center alignment', () => {
    const r = interpretAssDisplay('{\\an8}こんにちは');
    expect(r.text).toBe('こんにちは');
    expect(r.alignment).toBe(8);
    expect(assAlignmentVertical(r.alignment)).toBe('top');
    expect(assAlignmentHorizontal(r.alignment)).toBe('center');
  });

  it('{\\an7} → top-left', () => {
    const r = interpretAssDisplay('{\\an7}左');
    expect(r.text).toBe('左');
    expect(assAlignmentVertical(r.alignment)).toBe('top');
    expect(assAlignmentHorizontal(r.alignment)).toBe('left');
  });

  it('{\\an2} → bottom-center', () => {
    const r = interpretAssDisplay('{\\an2}下');
    expect(r.text).toBe('下');
    expect(assAlignmentVertical(r.alignment)).toBe('bottom');
    expect(assAlignmentHorizontal(r.alignment)).toBe('center');
  });

  it('{\\i1}{\\b1}{\\c&H0000FF&} → italic, bold, red (BGR 0000FF → rgb(255,0,0))', () => {
    const r = interpretAssDisplay('{\\i1}{\\b1}{\\c&H0000FF&}赤');
    expect(r.text).toBe('赤');
    expect(r.italic).toBe(true);
    expect(r.bold).toBe(true);
    expect(r.color).toBe('rgb(255, 0, 0)');
  });

  it('{\\1c&H...&} is treated as the primary colour', () => {
    const r = interpretAssDisplay('{\\1c&HFFFFFF&}白');
    expect(r.color).toBe('rgb(255, 255, 255)');
  });

  it('{\\fs24} overrides the appearance font size', () => {
    const r = interpretAssDisplay('{\\fs24}大');
    expect(r.fontSize).toBe(24);
  });

  it('unescapes \\{literal\\} to {literal}', () => {
    const r = interpretAssDisplay('\\{literal\\}');
    expect(r.text).toBe('{literal}');
  });

  // MED-3: legacy SSA v4 `\aN` codes are MAPPED onto the `\an`
  // numpad digits (ASS spec legacylegend), not silently ignored.
  it('maps legacy \\aN alignment codes onto the \\an digits', () => {
    const cases: Array<[string, number]> = [
      ['a1', 1],
      ['a2', 2],
      ['a3', 3],
      ['a5', 7],
      ['a6', 8],
      ['a7', 9],
      ['a9', 4],
      ['a10', 5],
      ['a11', 6],
    ];
    for (const [tag, expected] of cases) {
      expect(interpretAssDisplay('{\\' + tag + '}本文').alignment).toBe(expected);
    }
  });

  it('ignores 4 / 8 / 0 which are NOT legacy alignment codes', () => {
    for (const tag of ['a4', 'a8', 'a0']) {
      expect(interpretAssDisplay('{\\' + tag + '}本文').alignment).toBeNull();
    }
  });

  it('applies \\an and legacy \\a in written order', () => {
    // \\an2 wins, then the legacy \\a7 (= top-right, digit 9) overrides it.
    expect(interpretAssDisplay('{\\an2\\a7}本文').alignment).toBe(9);
  });

  it('drops a malformed nested block whole', () => {
    expect(interpretAssDisplay('{\\an8{foo}}本文').text).toBe('本文');
  });

  // LOW-5: the block used to be SPLIT around the nesting, so only the tags
  // that happened to survive reached `out` — `{\an8{foo}\b1}X` measured
  // `alignment: null, bold: true` (the author's `\an8` lost, `\b1` kept).
  it('applies NO tag of a block that contains a nested brace', () => {
    const r = interpretAssDisplay('{\\an8{foo}\\b1}X');
    expect(r).toEqual({
      text: 'X',
      alignment: null,
      fontSize: null,
      color: null,
      bold: null,
      italic: null,
    });
  });

  it('a tag-only cue becomes an empty display string (hidden)', () => {
    const r = interpretAssDisplay('{\\an8}');
    expect(r.text).toBe('');
    expect(r.alignment).toBe(8);
  });

  it('\\fn / \\fe / \\bord / \\shad / \\blur / \\be / \\fsp / \\fscx / \\fscy / \\q are stripped but ignored', () => {
    const r = interpretAssDisplay(
      '{\\fnArial\\fe1\\bord2\\shad1\\blur1\\be1\\fsp2\\fscx100\\fscy100\\q2}本文',
    );
    expect(r.text).toBe('本文');
    expect(r.fontSize).toBeNull();
    expect(r.color).toBeNull();
  });

  it('\\pos / \\move are stripped and NOT mapped to coordinates', () => {
    const r = interpretAssDisplay('{\\pos(100,200)}位置');
    expect(r.text).toBe('位置');
    const r2 = interpretAssDisplay('{\\move(100,200,300,400)}移動');
    expect(r2.text).toBe('移動');
  });

  it('a cue with no ASS tags keeps the default style', () => {
    const r = interpretAssDisplay('ただのセリフ');
    expect(r.text).toBe('ただのセリフ');
    expect(r.alignment).toBeNull();
    expect(r.fontSize).toBeNull();
    expect(r.color).toBeNull();
    expect(r.bold).toBeNull();
    expect(r.italic).toBeNull();
  });
});

describe('assColorToRgb', () => {
  it('converts BGR to RGB', () => {
    expect(assColorToRgb('&H0000FF&')).toBe('rgb(255, 0, 0)');
    expect(assColorToRgb('&HFF0000&')).toBe('rgb(0, 0, 255)');
    expect(assColorToRgb('&HFFFFFF&')).toBe('rgb(255, 255, 255)');
  });

  it('returns null for malformed values', () => {
    expect(assColorToRgb('&HZZZZ&')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// SubtitleCue.text is never rewritten
// ---------------------------------------------------------------------------

describe('SubtitleCue.text immutability', () => {
  it('interpretAssDisplay does not mutate the cue', () => {
    const cue: SubtitleCue = {
      id: 0,
      start: 0,
      end: 1,
      text: '{\\an8}こんにちは',
    };
    const snapshot = cue.text;
    interpretAssDisplay(cue.text);
    expect(cue.text).toBe(snapshot);
  });
});

// ---------------------------------------------------------------------------
// SubtitleOverlay
// ---------------------------------------------------------------------------

describe('SubtitleOverlay — ASS tags', () => {
  it('renders the stripped text and applies top-center for \\an8', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 0, end: 2, text: '{\\an8}上のセリフ' },
    ];
    const { container } = render(<SubtitleOverlay {...makeOverlayProps(cues, 0)} />);
    const el = document.querySelector('[data-entei-subtitle-overlay]');
    expect(el).not.toBeNull();
    expect(el!.textContent).toBe('上のセリフ');
    expect(el!.textContent).not.toContain('{');
    expect(el!.getAttribute('data-ass-align')).toBe('top-center');
    // One style for the whole line ⇒ LEGACY DOM: the <p> holds exactly one
    // text node and no per-segment span is created.
    const line = container.querySelector('.entei-subtitle-overlay-text')!;
    expect(container.querySelector('[data-entei-subtitle-segment]')).toBeNull();
    expect(line.childNodes).toHaveLength(1);
    expect(line.childNodes[0]!.nodeType).toBe(3); // Node.TEXT_NODE
    expect(line.firstChild!.nodeValue).toBe('上のセリフ');
    cleanup();
  });

  it('applies top-left for \\an7', () => {
    const cues: SubtitleCue[] = [{ id: 0, start: 0, end: 2, text: '{\\an7}左' }];
    render(<SubtitleOverlay {...makeOverlayProps(cues, 0)} />);
    expect(
      document
        .querySelector('[data-entei-subtitle-overlay]')!
        .getAttribute('data-ass-align'),
    ).toBe('top-left');
    cleanup();
  });

  it('applies bottom-center for \\an2 and no \\an', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 0, end: 2, text: '{\\an2}下' },
      { id: 1, start: 2, end: 4, text: '既定' },
    ];
    render(<SubtitleOverlay {...makeOverlayProps(cues, 0)} />);
    expect(
      document
        .querySelector('[data-entei-subtitle-overlay]')!
        .getAttribute('data-ass-align'),
    ).toBe('bottom-center');
    cleanup();

    render(<SubtitleOverlay {...makeOverlayProps(cues, 1)} />);
    expect(
      document
        .querySelector('[data-entei-subtitle-overlay]')!
        .getAttribute('data-ass-align'),
    ).toBe('bottom-center');
    cleanup();
  });

  it('hides the overlay when a cue is only a tag', () => {
    const cues: SubtitleCue[] = [{ id: 0, start: 0, end: 2, text: '{\\an8}' }];
    render(<SubtitleOverlay {...makeOverlayProps(cues, 0)} />);
    expect(document.querySelector('[data-entei-subtitle-overlay]')).toBeNull();
    cleanup();
  });

  it('applies ASS colour / bold / italic inline', () => {
    const cues: SubtitleCue[] = [
      {
        id: 0,
        start: 0,
        end: 2,
        text: '{\\i1}{\\b1}{\\c&H0000FF&}{\\fs32}赤',
      },
    ];
    render(<SubtitleOverlay {...makeOverlayProps(cues, 0)} />);
    const text = document.querySelector('.entei-subtitle-overlay-text')!;
    const style = (text as HTMLElement).style;
    expect(style.color).toBe('rgb(255, 0, 0)');
    expect(style.fontWeight).toBe('700');
    expect(style.fontStyle).toBe('italic');
    expect(style.getPropertyValue('--entei-subtitle-font-size')).toBe('32px');
    cleanup();
  });
});

// ---------------------------------------------------------------------------
// SubtitlePanel
// ---------------------------------------------------------------------------

describe('SubtitlePanel — ASS tags and duplicate collapse', () => {
  it('strips tags from panel rows', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 0, end: 2, text: '{\\an8}広範囲にわたりますが' },
      { id: 1, start: 2, end: 4, text: '生息する獲物の量によって決まります' },
    ];
    render(
      <SubtitlePanel cues={cues} activeCueId={null} onCueClick={() => {}} />,
    );
    const texts = screen.getAllByText(/./).map((el) => el.textContent);
    expect(texts.join('')).not.toContain('{');
    expect(screen.getByText('広範囲にわたりますが')).toBeTruthy();
    cleanup();
  });

  it('collapses only CONSECUTIVE duplicates (A, A, B → A, B)', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 0, end: 1, text: 'A' },
      { id: 1, start: 1, end: 2, text: 'A' },
      { id: 2, start: 2, end: 3, text: 'B' },
    ];
    render(
      <SubtitlePanel cues={cues} activeCueId={null} onCueClick={() => {}} />,
    );
    const rows = document.querySelectorAll('.entei-subtitle-cue');
    expect(rows).toHaveLength(2);
    expect(
      Array.from(rows).map((r) => r.querySelector('.entei-subtitle-cue-text')!.textContent),
    ).toEqual(['A', 'B']);
    cleanup();
  });

  it('keeps non-consecutive repeats (A, B, A → A, B, A)', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 0, end: 1, text: 'A' },
      { id: 1, start: 1, end: 2, text: 'B' },
      { id: 2, start: 2, end: 3, text: 'A' },
    ];
    render(
      <SubtitlePanel cues={cues} activeCueId={null} onCueClick={() => {}} />,
    );
    expect(document.querySelectorAll('.entei-subtitle-cue')).toHaveLength(3);
    cleanup();
  });

  it('hides tag-only cues from the panel', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 0, end: 1, text: '{\\an8}' },
      { id: 1, start: 1, end: 2, text: '本文' },
    ];
    render(
      <SubtitlePanel cues={cues} activeCueId={null} onCueClick={() => {}} />,
    );
    expect(document.querySelectorAll('.entei-subtitle-cue')).toHaveLength(1);
    expect(screen.getByText('本文')).toBeTruthy();
    cleanup();
  });

  it('does not mutate SubtitleCue.text when rendering', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 0, end: 1, text: '{\\an8}こんにちは' },
    ];
    render(
      <SubtitlePanel cues={cues} activeCueId={null} onCueClick={() => {}} />,
    );
    expect(cues[0]!.text).toBe('{\\an8}こんにちは');
    cleanup();
  });
});
