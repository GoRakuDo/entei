/**
 * SubtitleOverlay positioning contract.
 * ---------------------------------------------------------------------------
 * Inline `top` / `bottom` / `transform` on the overlay block would outrank
 * every stylesheet rule (including the `[data-chrome-visible]` chrome-retreat
 * rules in player.css), so they are FORBIDDEN inline. Vertical alignment is
 * resolved from `data-ass-align` by player.css data-attribute rules instead.
 * --------------------------------------------------------------------------- */
import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, cleanup } from '@testing-library/react';
import { SubtitleOverlay } from '@/components/player/SubtitleOverlay';
import type { SubtitleCue } from '../src/features/player/subtitle-reader';

const stylesDir = resolve(process.cwd(), 'src/styles');
const playerCss = readFileSync(resolve(stylesDir, 'player.css'), 'utf8');

const appearance = {
  fontSize: 20,
  textColor: 'oklch(98% 0 0deg)',
  backgroundColor: 'oklch(0% 0 0 / 0.72)',
  backgroundPadding: 8,
  verticalPosition: 96,
};

function makeProps(alignTag: string) {
  const cues: SubtitleCue[] = [
    { id: 0, start: 0, end: 10, text: `{${alignTag}}せりふ` },
  ];
  return {
    cues,
    activeCueId: 0,
    displayMode: 'visible' as const,
    isRevealed: true,
    appearance,
  };
}

/** Inline style of the single overlay block. */
function overlayStyle(): Record<string, string> {
  const overlay = document.querySelector('[data-entei-subtitle-overlay]');
  expect(overlay).not.toBeNull();
  const raw = overlay!.getAttribute('style') ?? '';
  const out: Record<string, string> = {};
  for (const decl of raw.split(';')) {
    const idx = decl.indexOf(':');
    if (idx < 0) continue;
    out[decl.slice(0, idx).trim()] = decl.slice(idx + 1).trim();
  }
  return out;
}

describe('SubtitleOverlay — no inline positional overrides', () => {
  it('does not write bottom inline (keeps --entei-subtitle-bottom)', () => {
    render(<SubtitleOverlay {...makeProps('')} />);
    const style = overlayStyle();
    expect(style['--entei-subtitle-bottom']).toBe('96px');
    expect(style['bottom']).toBeUndefined();
    cleanup();
  });

  it('does not write top / transform / bottom:auto inline for top and middle', () => {
    for (const tag of ['\\an8', '\\an5'] as const) {
      render(<SubtitleOverlay {...makeProps(tag)} />);
      const style = overlayStyle();
      expect(style['top']).toBeUndefined();
      expect(style['transform']).toBeUndefined();
      expect(style['bottom']).toBeUndefined();
      cleanup();
    }
  });

  it('keeps horizontal left/right inline for left alignment', () => {
    render(<SubtitleOverlay {...makeProps('\\an1')} />);
    const style = overlayStyle();
    expect(style['left']).toBe('var(--entei-space-24)');
    expect(style['right']).toBe('auto');
    cleanup();
  });
});

describe('player.css — data-ass-align vertical alignment rules', () => {
  const topRule = ".entei-subtitle-overlay[data-ass-align^='top']";
  const middleRule = ".entei-subtitle-overlay[data-ass-align^='middle']";
  const leftRule = ".entei-subtitle-overlay[data-ass-align$='-left']";
  const rightRule = ".entei-subtitle-overlay[data-ass-align$='-right']";
  const middleSideRule =
    ".entei-subtitle-overlay[data-ass-align='middle-left'],\n.entei-subtitle-overlay[data-ass-align='middle-right']";

  function rule(css: string, selector: string): string {
    const start = css.indexOf(selector);
    expect(start, `rule for ${selector}`).toBeGreaterThanOrEqual(0);
    return css.slice(start, css.indexOf('}', start) + 1);
  }

  it('top-aligned blocks pin to the 24px token with bottom reset', () => {
    const rule_ = rule(playerCss, topRule);
    expect(rule_).toContain('top: var(--entei-space-24)');
    expect(rule_).toContain('bottom: auto');
  });

  it('middle-aligned blocks center with translateY(-50%) kept', () => {
    const rule_ = rule(playerCss, middleRule);
    expect(rule_).toContain('top: 50%');
    expect(rule_).toContain('bottom: auto');
    expect(rule_).toContain('transform: translate(-50%, -50%)');
  });

  it('left/right blocks clear the base centering transform', () => {
    expect(rule(playerCss, leftRule)).toContain('transform: translateX(0)');
    expect(rule(playerCss, rightRule)).toContain('transform: translateX(0)');
  });

  it('middle-left / middle-right keep only the vertical centering', () => {
    const rule_ = rule(playerCss, middleSideRule);
    expect(rule_).toContain('transform: translateY(-50%)');
  });

  it('left/right correction comes AFTER the middle rule (source order wins)', () => {
    const middleAt = playerCss.indexOf(middleRule);
    const leftAt = playerCss.indexOf(leftRule);
    expect(leftAt).toBeGreaterThan(middleAt);
  });

  it('chrome-retreat rules still exist for top and bottom', () => {
    expect(
      playerCss,
    ).toContain(
      ".entei-player-surface[data-chrome-visible] .entei-subtitle-overlay[data-ass-align^='top']",
    );
    expect(
      playerCss,
    ).toContain(
      ".entei-player-surface[data-chrome-visible]\n  .entei-subtitle-overlay[data-ass-align^='bottom']",
    );
    expect(playerCss).toContain('var(--entei-player-chrome-top');
    expect(playerCss).toContain('var(--entei-player-chrome-bottom');
  });

  it('controls-hidden drop rule documents exclusivity with data-chrome-visible retreat', () => {
    expect(playerCss).toMatch(/EXCLUSIVE with the `\[data-chrome-visible\]`/);
    const rule_ = rule(
      playerCss,
      ".entei-player-surface:has(.entei-controls-layer--hidden)\n  .entei-subtitle-overlay[data-ass-align^='bottom'] {",
    );
    expect(rule_).toContain('bottom: min(');
  });

  it('controls-hidden drop rule is scoped to bottom-aligned blocks only', () => {
    // Setting `bottom` on a top/middle block (whose `bottom` must stay `auto`)
    // pins BOTH edges and stretches the box from the top edge to the bottom
    // edge. The drop must therefore never match an unaligned overlay.
    expect(playerCss).not.toMatch(
      /\.entei-player-surface:has\(\.entei-controls-layer--hidden\) \.entei-subtitle-overlay \{/,
    );
    expect(playerCss).toContain(
      ".entei-subtitle-overlay[data-ass-align^='bottom'] {",
    );
  });
});

/* -------------------------------------------------------------------------- */
/*  Regression: the overlay must never stretch between BOTH edges.             */
/*                                                                             */
/*  On an alignment switch `bottom` goes 96px → `auto`. `auto` is not          */
/*  interpolable, so with `transition: bottom …, top …` the browser kept the    */
/*  OLD 96px for the whole 200ms while `top` was already animating — the box   */
/*  stretched from the top edge all the way down to the bottom edge. Each      */
/*  branch must transition only the edge that positions it.                    */
/* -------------------------------------------------------------------------- */
describe('player.css — overlay transitions exactly one edge', () => {
  /** Slice the declaration block that starts at `selector`. */
  function block(css: string, selector: string): string {
    const start = css.indexOf(selector);
    expect(start, `rule for ${selector}`).toBeGreaterThanOrEqual(0);
    return css.slice(start, css.indexOf('}', start) + 1);
  }

  it('base overlay transitions `bottom` only (never `top`)', () => {
    const base = block(playerCss, '.entei-subtitle-overlay {');
    expect(base).toContain('transition: bottom var(--entei-duration-normal)');
    expect(base).not.toMatch(/transition:[^;]*\btop\b/);
  });

  it('top-aligned overlay transitions `top` only', () => {
    const topBlock = block(
      playerCss,
      ".entei-subtitle-overlay[data-ass-align^='top'] {",
    );
    expect(topBlock).toContain('transition: top var(--entei-duration-normal)');
    expect(topBlock).not.toMatch(/transition:[^;]*\bbottom\b/);
  });

  it('middle-aligned overlay transitions `top` only', () => {
    const middleBlock = block(
      playerCss,
      ".entei-subtitle-overlay[data-ass-align^='middle'] {",
    );
    expect(middleBlock).toContain('transition: top var(--entei-duration-normal)');
    expect(middleBlock).not.toMatch(/transition:[^;]*\bbottom\b/);
  });
});
