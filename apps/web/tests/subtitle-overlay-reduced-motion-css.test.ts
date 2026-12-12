/**
 * player.css — `prefers-reduced-motion` must reach EVERY alignment.
 * ---------------------------------------------------------------------------
 * The base `.entei-subtitle-overlay { transition: bottom … }` is (0,1,0), but
 * the `[data-ass-align^='top'|'middle']` rules that swap the transitioned edge
 * to `top` are (0,2,0). A reduced-motion block that only overrides the base
 * selector therefore loses the cascade for top/middle blocks, and those kept
 * animating while bottom-aligned blocks went instant.
 * --------------------------------------------------------------------------- */

import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const playerCss = readFileSync(
  resolve(process.cwd(), 'src/styles/player.css'),
  'utf8',
);
const flatCss = playerCss.replace(/\s+/g, ' ');

/** Body of the `@media (prefers-reduced-motion: reduce)` block. */
function reducedMotionBody(css: string): string {
  const header = '@media (prefers-reduced-motion: reduce)';
  const start = css.indexOf(header);
  expect(start, 'reduced-motion media block').toBeGreaterThanOrEqual(0);
  const open = css.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  throw new Error('unbalanced reduced-motion block');
}

/** Selectors of the rules inside `body` that set `transition: none`. */
function noneSelectors(body: string): string[] {
  const out: string[] = [];
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = ruleRe.exec(body)) !== null) {
    const decls = (m[2] ?? '').split(';').map((d) => d.trim());
    if (decls.includes('transition: none')) out.push((m[1] ?? '').trim());
  }
  return out;
}

/** Crude specificity count (classes + attribute selectors) of a selector. */
function specificity(selector: string): number {
  return (selector.match(/[.#[]/g) ?? []).length;
}

describe('player.css — reduced motion disables every overlay transition', () => {
  it('keeps the base overlay override', () => {
    const selectors = noneSelectors(reducedMotionBody(flatCss));
    expect(selectors).toContain('.entei-subtitle-overlay');
  });

  it('overrides the top/middle alignment rules at equal specificity', () => {
    const selectors = noneSelectors(reducedMotionBody(flatCss)).join(' , ');
    expect(selectors).toContain(".entei-subtitle-overlay[data-ass-align^='top']");
    expect(selectors).toContain(
      ".entei-subtitle-overlay[data-ass-align^='middle']",
    );
    expect(specificity(".entei-subtitle-overlay[data-ass-align^='top']")).toBe(
      specificity('.entei-subtitle-overlay[data-ass-align^=\'middle\']'),
    );
    // Equal specificity ⇒ the reduced-motion block wins by source order.
    expect(flatCss.indexOf('@media (prefers-reduced-motion: reduce)')).toBeGreaterThan(
      flatCss.indexOf(".entei-subtitle-overlay[data-ass-align^='top']"),
    );
  });

  it('does not lower the specificity of the alignment overrides', () => {
    // A bare `.entei-subtitle-overlay { transition: none }` inside the media
    // block cannot beat the (0,2,0) alignment rules.
    const selectors = noneSelectors(reducedMotionBody(flatCss));
    const alignmentSafely = selectors.some(
      (s) => specificity(s) >= 2 && s.includes('data-ass-align'),
    );
    expect(alignmentSafely).toBe(true);
  });
});
