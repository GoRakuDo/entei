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
import { splitAssRuns } from '@/features/player/subtitle-style';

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

/**
 * Assert the LEGACY single-segment DOM: the line is ONE text node inside the
 * <p> and no per-segment <span> exists. A line whose style never changes must
 * not gain spans — the blur / selection / Yomitan contract sits on the <p>.
 */
function expectLegacyLine(container: HTMLElement) {
  const lines = container.querySelectorAll('.entei-subtitle-overlay-text');
  expect(lines.length).toBeGreaterThanOrEqual(1);
  expect(container.querySelector('[data-entei-subtitle-segment]')).toBeNull();
  for (const line of lines) {
    expect(line.childNodes).toHaveLength(1);
    expect(line.childNodes[0]!.nodeType).toBe(3); // Node.TEXT_NODE
    expect(line.firstChild!.nodeValue).toBe(line.textContent);
  }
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
    expectLegacyLine(overlay as HTMLElement);
    cleanup();
  });
});

// ---------------------------------------------------------------------------
// ONE cue carrying TWO alignment runs.
//
// Some releases emulate two simultaneous speakers inside a single Dialogue
// event by concatenating both lines and marking only the sign line with
// {\an8} — rendering that as one block puts the character's reply on TOP
// too, so the bottom line looks missing. A cue that really carries several
// \an switches must be split and placed independently.
// ---------------------------------------------------------------------------
describe('SubtitleOverlay — multiple alignment runs inside one cue', () => {
  function blocksOf(container: HTMLElement) {
    return [...container.querySelectorAll('.entei-subtitle-overlay')].map((el) => ({
      align: el.getAttribute('data-ass-align'),
      lines: [...el.querySelectorAll('p')].map((p) => p.textContent),
    }));
  }

  it('keeps a single-\an cue as one block (unchanged behaviour)', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 15.77, end: 18.35, text: '{\\an8}それは 群れの数にも影響し おっかしいなあ' },
    ];
    const { container } = render(<SubtitleOverlay {...makeOverlayProps(cues, 0, [0])} />);
    expect(blocksOf(container)).toEqual([
      { align: 'top-center', lines: ['それは 群れの数にも影響し おっかしいなあ'] },
    ]);
    // One style-in-force for the whole line ⇒ the legacy DOM, not spans.
    expectLegacyLine(container);
    cleanup();
  });

  it('renders one block per switch when a cue carries several', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 15.77, end: 18.35, text: '{\\an8}それは 群れの数にも影響し {\\an2}おっかしいなあ' },
    ];
    const { container } = render(<SubtitleOverlay {...makeOverlayProps(cues, 0, [0])} />);
    expect(blocksOf(container)).toEqual([
      { align: 'top-center', lines: ['それは 群れの数にも影響し'] },
      { align: 'bottom-center', lines: ['おっかしいなあ'] },
    ]);
    cleanup();
  });

  it('keeps a leading untagged (bottom) run before the top run', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 18.35, end: 18.89, text: 'おっかしいなあ {\\an8}群れが隣接すると…' },
    ];
    const { container } = render(<SubtitleOverlay {...makeOverlayProps(cues, 0, [0])} />);
    expect(blocksOf(container)).toEqual([
      { align: 'bottom-center', lines: ['おっかしいなあ'] },
      { align: 'top-center', lines: ['群れが隣接すると…'] },
    ]);
    cleanup();
  });
});

describe('splitAssRuns', () => {
  it('returns a single run for a cue without tags', () => {
    expect(splitAssRuns('ただの字幕')).toEqual([
      {
        text: 'ただの字幕',
        alignment: null,
        fontSize: null,
        color: null,
        bold: null,
        italic: null,
        segments: [
          { text: 'ただの字幕', fontSize: null, color: null, bold: null, italic: null },
        ],
      },
    ]);
  });

  it('returns a single run when the tag appears once at the start', () => {
    const runs = splitAssRuns('{\\an8}それは 群れの数にも影響し おっかしいなあ');
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      text: 'それは 群れの数にも影響し おっかしいなあ',
      alignment: 8,
    });
  });

  it('splits at every switch and keeps the style in force per run', () => {
    const runs = splitAssRuns('{\\an8\\fs30}上{\\an2}下');
    expect(runs.map((r) => [r.text, r.alignment, r.fontSize])).toEqual([
      ['上', 8, 30],
      ['下', 2, 30],
    ]);
  });

  it('keeps a leading untagged run at the inherited alignment', () => {
    const runs = splitAssRuns('おっかしいなあ {\\an8}群れが隣接すると…');
    expect(runs.map((r) => [r.text, r.alignment])).toEqual([
      ['おっかしいなあ', null],
      ['群れが隣接すると…', 8],
    ]);
  });

  // CONTRACT CORRECTION (not a relaxation): an ASS override tag applies from
  // where it appears FORWARD ONLY. The previous expectation pinned the bug —
  // `A` was drawn in the FINAL style (red + bold) even though neither tag was
  // in force yet when `A` was read.
  it('does not split runs on size / colour / bold, but records SEGMENTS', () => {
    const runs = splitAssRuns('{\\an8\\fs40}A{\\c&H0000FF&}B{\\b1}C');
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ text: 'ABC', alignment: 8 });
    // `A` = declared defaults, `B` = red, `C` = red + bold.
    expect(
      runs[0]!.segments.map((seg) => ({
        text: seg.text,
        fontSize: seg.fontSize,
        color: seg.color,
        bold: seg.bold,
      })),
    ).toEqual([
      { text: 'A', fontSize: 40, color: null, bold: null },
      { text: 'B', fontSize: 40, color: 'rgb(255, 0, 0)', bold: null },
      { text: 'C', fontSize: 40, color: 'rgb(255, 0, 0)', bold: true },
    ]);
  });

  it('drops empty runs and converts a hard break to a newline', () => {
    expect(splitAssRuns('{\\an8}')).toEqual([]);
    const runs = splitAssRuns('{\\an8}A\\NB');
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      text: 'A\nB',
      alignment: 8,
      fontSize: null,
      color: null,
      bold: null,
      italic: null,
    });
  });

  // LOW-5: a block containing a NESTED `{` is malformed. Splitting it applied
  // only the tags that survived the split — `{\an8{foo}\b1}X` lost `\an8`
  // (alignment: null) while `\b1` still restyled the text. The WHOLE block is
  // discarded now.
  it('ignores every tag of a block that contains a nested brace', () => {
    const runs = splitAssRuns('{\\an8{foo}\\b1}X');
    expect(runs).toHaveLength(1);
    expect(runs[0]).toEqual({
      text: 'X',
      alignment: null,
      fontSize: null,
      color: null,
      bold: null,
      italic: null,
      segments: [
        { text: 'X', fontSize: null, color: null, bold: null, italic: null },
      ],
    });
  });
});

// ---------------------------------------------------------------------------
// Blurred mode across a multi-group stack.
//
// The blur classes/attributes are the DOM half of the CSS contract pinned in
// subtitle-overlay-position-css.test.tsx: the WRAPPER must carry
// `entei-subtitle-overlay-stack--blurred` and must expose
// `data-overlay-revealed` ONLY while revealed, because CSS resolves the
// reveal at the wrapper (the child blocks never carry `--blurred`).
// ---------------------------------------------------------------------------
describe('SubtitleOverlay — blurred stacked overlay DOM contract', () => {
  const stackedCues: SubtitleCue[] = [
    { id: 0, start: 0, end: 10, text: '{\\an8}上のセリフ' },
    { id: 1, start: 0, end: 10, text: '下のセリフ' },
  ];

  it('keeps the blur on the wrapper and no reveal attribute while hidden', () => {
    render(
      <SubtitleOverlay
        {...makeOverlayProps(stackedCues, 0, [0, 1])}
        displayMode="blurred"
        isRevealed={false}
      />,
    );
    const wrapper = document.querySelector('[data-entei-subtitle-overlay]')!;
    expect(wrapper.classList.contains('entei-subtitle-overlay-stack--blurred')).toBe(
      true,
    );
    expect(wrapper.hasAttribute('data-overlay-revealed')).toBe(false);
    // Child blocks stay `--stacked` (never `--blurred`) — that asymmetry is
    // exactly why CSS must resolve the reveal on the wrapper.
    const blocks = wrapper.querySelectorAll('.entei-subtitle-overlay--stacked');
    expect(blocks).toHaveLength(2);
    for (const block of blocks) {
      expect(block.classList.contains('entei-subtitle-overlay--blurred')).toBe(
        false,
      );
    }
    cleanup();
  });

  it('marks the wrapper revealed when the tap/hover reveal is active', () => {
    render(
      <SubtitleOverlay
        {...makeOverlayProps(stackedCues, 0, [0, 1])}
        displayMode="blurred"
        isRevealed
      />,
    );
    const wrapper = document.querySelector('[data-entei-subtitle-overlay]')!;
    expect(wrapper.classList.contains('entei-subtitle-overlay-stack--blurred')).toBe(
      false,
    );
    expect(wrapper.hasAttribute('data-overlay-revealed')).toBe(true);
    cleanup();
  });
});

// ---------------------------------------------------------------------------
// Language tag: a KNOWN subtitle-track language must beat the script heuristic
// (kanji-only Japanese is indistinguishable from Chinese by characters alone).
// ---------------------------------------------------------------------------
describe('SubtitleOverlay — subtitle language tag', () => {
  it('tags text with the known track language', () => {
    const cues: SubtitleCue[] = [{ id: 0, start: 0, end: 10, text: '私部屋' }];
    render(
      <SubtitleOverlay {...makeOverlayProps(cues, 0, [0])} subtitleLang="ja" />,
    );
    const text = document.querySelector('.entei-subtitle-overlay-text')!;
    expect(text.getAttribute('lang')).toBe('ja');
    cleanup();
  });

  it('falls back to the heuristic when the track language is unknown', () => {
    const cues: SubtitleCue[] = [{ id: 0, start: 0, end: 10, text: '私部屋' }];
    render(<SubtitleOverlay {...makeOverlayProps(cues, 0, [0])} />);
    const text = document.querySelector('.entei-subtitle-overlay-text')!;
    // Kanji-only: the heuristic cannot tell Japanese from Chinese and reports
    // `zh` (documented limitation) — the known-lang prop is the fix.
    expect(text.getAttribute('lang')).toBe('zh');
    cleanup();
  });
});

// ---------------------------------------------------------------------------
// MID-LINE ASS STYLE CHANGES: forward-only.
//
// `{\an8\fs40}A{\c&H0000FF&}B{\b1}C` means A in the DEFAULT style, B in
// red, C in red + bold. The overlay used to resolve ONE style per run and
// spread it over the whole run, so A was painted red and bold too.
// ---------------------------------------------------------------------------
describe('SubtitleOverlay — a mid-line ASS tag never repaints earlier text', () => {
  it('renders one span per style segment (A default, B red, C red+bold)', () => {
    const cues: SubtitleCue[] = [
      {
        id: 0,
        start: 0,
        end: 10,
        text: '{\\an8\\fs40}A{\\c&H0000FF&}B{\\b1}C',
      },
    ];
    const { container } = render(
      <SubtitleOverlay {...makeOverlayProps(cues, 0, [0])} />,
    );
    const spans = [...container.querySelectorAll('[data-entei-subtitle-segment]')];
    expect(spans.map((span) => span.textContent)).toEqual(['A', 'B', 'C']);
    // Colour appears only from B onward, bold only from C onward.
    expect(spans.map((span) => (span as HTMLElement).style.color)).toEqual([
      '',
      'rgb(255, 0, 0)',
      'rgb(255, 0, 0)',
    ]);
    expect(
      spans.map((span) => (span as HTMLElement).style.fontWeight),
    ).toEqual(['', '', '700']);
    // The <p> carries the FIRST style only, never the last one.
    const paragraph = container.querySelector('.entei-subtitle-overlay-text')!;
    expect(paragraph.textContent).toBe('ABC');
    expect((paragraph as HTMLElement).style.color).not.toBe('rgb(255, 0, 0)');
    expect((paragraph as HTMLElement).style.fontWeight).not.toBe('700');
    cleanup();
  });

  // MED-1: an inline px font-size on a span OUTRANKS player.css, and the
  // portrait `--entei-subtitle-mobile-size: min(max(...))` cap only reaches the
  // <p>'s custom property (`player.css:773-776`, fed to `font-size` at :777;
  // segments read the same property at :788-789).
  // So a segment whose size did not change must declare NO font-size.
  it('leaves font-size on the <p> for segments that keep the run size', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 0, end: 10, text: '{\\an8\\fs40}A{\\c&H0000FF&}B' },
    ];
    const { container } = render(
      <SubtitleOverlay {...makeOverlayProps(cues, 0, [0])} />,
    );
    const spans = [...container.querySelectorAll('[data-entei-subtitle-segment]')];
    expect(spans.map((span) => (span as HTMLElement).style.fontSize)).toEqual([
      '',
      '',
    ]);
    const paragraph = container.querySelector(
      '.entei-subtitle-overlay-text',
    ) as HTMLElement;
    // The authored size still wins — through the custom property the cap reads.
    expect(paragraph.style.getPropertyValue('--entei-subtitle-font-size')).toBe(
      '40px',
    );
    expect(paragraph.style.fontSize).toBe('');
    cleanup();
  });

  it('emits an inline font-size only for a MID-LINE size change', () => {
    const cues: SubtitleCue[] = [
      { id: 0, start: 0, end: 10, text: '{\\an8\\fs40}A{\\fs20}B' },
    ];
    const { container } = render(
      <SubtitleOverlay {...makeOverlayProps(cues, 0, [0])} />,
    );
    const spans = [...container.querySelectorAll('[data-entei-subtitle-segment]')];
    expect(spans.map((span) => (span as HTMLElement).style.fontSize)).toEqual([
      '',
      '20px',
    ]);
    cleanup();
  });
});
