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

  it('top-aligned blocks pin to the base inset + measured chrome-top with bottom reset', () => {
    const rule_ = rule(playerCss, topRule);
    expect(rule_).toContain(
      'top: calc(var(--entei-subtitle-base) + var(--entei-player-chrome-top, 0px))',
    );
    expect(rule_).toContain('bottom: auto');
  });

  it('base overlay pins bottom to the base inset + measured chrome-bottom', () => {
    const base = rule(playerCss, '.entei-subtitle-overlay {');
    expect(base).toContain(
      '--entei-subtitle-base: var(--entei-subtitle-bottom, var(--entei-space-24))',
    );
    expect(base).toMatch(/bottom:\s*calc\(\s*var\(--entei-subtitle-base\)\s*\+\s*var\(--entei-player-chrome-bottom, 0px\)\s*\)/);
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

  it('positioning uses the slider base + measured chrome with NO max() and NO chrome-visible condition', () => {
    // The slider (--entei-subtitle-bottom) is the base inset for BOTH edges;
    // the measured bar height is added on top (0px while the chrome is
    // hidden). max() would let a default slider value win over the formula,
    // and a [data-chrome-visible] condition would drop the base when the
    // chrome hides — neither is allowed.
    expect(playerCss).not.toMatch(
      /data-chrome-visible[^}]*entei-subtitle-overlay\[data-ass-align/,
    );
    expect(playerCss).not.toMatch(
      /bottom:\s*max\([^)]*entei-player-chrome-bottom/,
    );
    expect(playerCss).not.toContain(
      'max(var(--entei-player-chrome-top, 0px), var(--entei-player-chrome-bottom, 0px))',
    );
  });

  it('mobile / landscape-immersive lowers the base default to 16px and keeps the same formula', () => {
    // Android uses the same calc(base + chrome) formula; only the default base
    // changes (16px instead of desktop's 24px). 8px was rejected as too tight.
    // The slider still overrides the default via --entei-subtitle-bottom.
    const body = mediaBody(
      flatCss,
      '@media (max-width: 767px), (orientation: landscape) and (max-height: 500px)',
    );
    expect(body).toContain(
      '--entei-subtitle-base: var(--entei-subtitle-bottom, var(--entei-space-16))',
    );
    expect(body).not.toContain('top:');
    expect(body).not.toContain('bottom:');
  });

  it('chrome heights are still added for both edges', () => {
    expect(playerCss).toContain('var(--entei-player-chrome-top, 0px)');
    expect(playerCss).toContain('var(--entei-player-chrome-bottom, 0px)');
  });

  it('no controls-hidden drop override (base formula applies with chrome vars at 0px)', () => {
    // PlayerControls writes 0px into the chrome vars while the chrome is
    // hidden, so calc(base + 0px) = base (24 desktop / 16 Android). A separate
    // drop rule would override that base and break the spec.
    expect(playerCss).not.toContain(
      '.entei-player-surface:has(.entei-controls-layer--hidden)\n  .entei-subtitle-overlay',
    );
    expect(playerCss).not.toMatch(
      /\.entei-player-surface:has\(\.entei-controls-layer--hidden\)\s+\.entei-subtitle-overlay/,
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

/* -------------------------------------------------------------------------- */
/*  Regression: mobile/portrait `bottom` overrides must be bottom-only.        */
/*                                                                             */
/*  These rules assign `bottom`, so on a top/middle block (whose `bottom` must */
/*  stay `auto`) they pinned BOTH edges and stretched the box over the whole   */
/*  video — the portrait `.entei-player-surface:has(...)` rule outranks the    */
/*  `[data-ass-align^='top']` rule, so `\an8` got `top: 24px` AND a          */
/*  `bottom`. The match below is whitespace-insensitive because the real     */
/*  CSS wraps selectors and declarations across lines.                        */
/* -------------------------------------------------------------------------- */
/** Flatten every whitespace run so multi-line selectors/declarations match. */
const flatCss = playerCss.replace(/\s+/g, ' ');

/** Body of the `@media` block whose prelude starts with `header` (flattened). */
function mediaBody(css: string, header: string): string {
  const start = css.indexOf(header);
  expect(start, `media block ${header}`).toBeGreaterThanOrEqual(0);
  const open = css.indexOf('{', start);
  expect(open).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  throw new Error(`unbalanced @media block: ${header}`);
}

/** Every rule inside `body` that declares `bottom`, as [selector, declaration]. */
function bottomRules(body: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = ruleRe.exec(body)) !== null) {
    const selector = (m[1] ?? '').trim();
    const decls = (m[2] ?? '').split(';');
    const setsBottom = decls.some((d) => d.trim().startsWith('bottom:'));
    if (selector.length > 0 && setsBottom) out.push([selector, m[2] ?? '']);
  }
  return out;
}

describe('player.css — mobile overlay bottom overrides are bottom-only', () => {
  it('portrait/tall-phone block no longer overrides bottom at all', () => {
    // The portrait block only caps the font size now. Bottom positioning comes
    // from the base+chrome formula (16px base on mobile), so any bottom
    // override here would pin BOTH edges on a top/middle block.
    const body = mediaBody(
      flatCss,
      '@media (max-width: 767px) and (orientation: portrait)',
    );
    const rules = bottomRules(body);
    expect(rules.length).toBe(0);
  });

  it('the portrait drop cannot outrank the top-alignment rule', () => {
    // Specificity guard: an unscoped `.entei-player-surface:has(...)
    // .entei-subtitle-overlay` is (0,3,0) and DOES beat the (0,2,0)
    // `[data-ass-align^='top']` rule that must keep `bottom: auto`.
    expect(flatCss).not.toMatch(
      /@media \(max-width: 767px\) and \(orientation: portrait\), \(max-width: 767px\) and \(min-height: 501px\) \{ [^@]*?\.entei-player-surface:has\(\.entei-controls-layer--hidden\) \.entei-subtitle-overlay \{/,
    );
  });
});

/* -------------------------------------------------------------------------- */
/*  Regression: blurred mode must survive multi-group (stacked) rendering.      */
/*                                                                             */
/*  In the stack the WRAPPER carries `--blurred` + `data-overlay-revealed`;    */
/*  the child blocks are `.entei-subtitle-overlay--stacked` (never            */
/*  `--blurred`). The reveal rule's `:not(.entei-subtitle-overlay--blurred)`  */
/*  branch therefore matched every stacked child and forced `filter: none`,    */
/*  so two simultaneous `\an` lines were never blurred.                     */
/* -------------------------------------------------------------------------- */
describe('player.css — blurred stacked overlay', () => {
  /** Declaration block of the first rule whose selector list matches `sel`. */
  function declBlock(selector: string): string {
    const at = flatCss.indexOf(selector);
    expect(at, `rule for ${selector}`).toBeGreaterThanOrEqual(0);
    return flatCss.slice(at, flatCss.indexOf('}', at) + 1);
  }

  it('blurs the stacked children while unrevealed', () => {
    const r = declBlock(
      '.entei-subtitle-overlay-stack--blurred .entei-subtitle-overlay-text',
    );
    expect(r).toContain('filter: blur(6px)');
  });

  it('clears the blur on a revealed stack', () => {
    const r = declBlock(
      '.entei-subtitle-overlay-stack--blurred[data-overlay-revealed] .entei-subtitle-overlay-text',
    );
    expect(r).toContain('filter: none');
    expect(r).toContain('user-select: text');
  });

  it('the revealed-stack rule outranks the stack blur rule', () => {
    // Crude specificity count (classes + attribute selectors): the reveal must
    // win the cascade without depending on source order.
    const specificity = (selector: string) =>
      (selector.match(/[.#[]/g) ?? []).length;
    expect(
      specificity(
        '.entei-subtitle-overlay-stack--blurred[data-overlay-revealed] .entei-subtitle-overlay-text',
      ),
    ).toBeGreaterThan(
      specificity(
        '.entei-subtitle-overlay-stack--blurred .entei-subtitle-overlay-text',
      ),
    );
  });

  it('the unrevealed reveal branch excludes stacked children', () => {
    expect(flatCss).toContain(
      '.entei-subtitle-overlay:not(.entei-subtitle-overlay--blurred):not(.entei-subtitle-overlay--stacked) .entei-subtitle-overlay-text',
    );
  });

  it('keeps the single-block blur contract intact', () => {
    expect(declBlock('.entei-subtitle-overlay--blurred .entei-subtitle-overlay-text')).toContain(
      'filter: blur(6px)',
    );
    expect(
      declBlock('.entei-subtitle-overlay--blurred[data-overlay-revealed] .entei-subtitle-overlay-text'),
    ).toContain('filter: none');
  });
});

/* -------------------------------------------------------------------------- */
/*  MED-1: the portrait font-size cap must also reach ASS style segments.      */
/*                                                                            */
/*  A mid-line `\fs` change makes SubtitleOverlay emit an INLINE px font-size  */
/*  on that one segment. An inline declaration outranks every stylesheet rule, */
/*  and the cap on `.entei-subtitle-overlay-text` only works because the <p>   */
/*  receives the size as a custom property — so `{\fs40}A{\c&H0000FF&}B` drew  */
/*  B at a raw 40px on a 360px portrait phone while the rest of the line was   */
/*  capped at 28px. The segment rule below restores the cap with the SAME      */
/*  expression (one custom property), never a second hardcoded px value.       */
/* -------------------------------------------------------------------------- */
describe('player.css — portrait font-size cap reaches ASS segments', () => {
  const header = '@media (max-width: 767px) and (orientation: portrait)';

  /** Declarations of the rule whose selector is EXACTLY `selector`. */
  function ruleDecls(body: string, selector: string): string | null {
    const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = ruleRe.exec(body)) !== null) {
      if ((m[1] ?? '').trim() === selector) return m[2] ?? '';
    }
    return null;
  }

  /**
   * The portrait media body with comments stripped: a comment sits between the
   * previous rule and the next selector, so an unstripped slice carries it as
   * part of the selector text.
   */
  function portraitBody(): string {
    return mediaBody(flatCss, header).replace(/\/\*[\s\S]*?\*\//g, ' ');
  }

  it('declares ONE cap expression, used by the <p>', () => {
    const decls = ruleDecls(portraitBody(), '.entei-subtitle-overlay-text');
    expect(decls).not.toBeNull();
    expect(decls).toContain('--entei-subtitle-mobile-size: min(');
    expect(decls).toContain(
      'max(0.875rem, calc(var(--entei-subtitle-font-size, 1.125rem) * 0.8))',
    );
    expect(decls).toContain('font-size: var(--entei-subtitle-mobile-size)');
  });

  it('forces the same cap onto every ASS segment', () => {
    const decls = ruleDecls(
      portraitBody(),
      '.entei-subtitle-overlay-text [data-entei-subtitle-segment]',
    );
    expect(decls).not.toBeNull();
    expect(decls).toContain('font-size: var(--entei-subtitle-mobile-size)');
    // Inline styles can only be beaten with !important.
    expect(decls).toContain('!important');
    // No second copy of the bounds on the segment rule.
    expect(decls).not.toMatch(/[0-9.]+(?:px|rem)/);
  });
});
