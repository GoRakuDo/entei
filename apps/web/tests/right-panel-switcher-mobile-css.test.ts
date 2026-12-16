/**
 * Right-panel switcher: bar box model + popup width contract (unit, source-level).
 * ---------------------------------------------------------------------------
 * Two shipped defects lived in the mobile portrait layout of the panel switcher:
 *
 *  1. The bar (`.entei-right-panel-tabs-bar`) painted `--entei-surface` while
 *     being `position: static` inside the fixed two-row grid. That fill belongs
 *     to the STICKY (non-portrait) mobile layout, where cue rows scroll beneath
 *     the strip. In portrait nothing scrolls under it, so the leftover slab read
 *     as a navy step between the picture and the panel's own `--entei-bg`
 *     (measured pixel colours: bar rgb(11,13,42) vs the panel below rgb(0,0,1)).
 *
 *  2. The bar was `display: block`, which killed the trigger's
 *     `align-self: stretch` (the desktop panel is a column flex container, so
 *     the switcher spans the panel there). A block wrapper has no cross-axis to
 *     stretch along, so the trigger collapsed to its label: measured 121.94px
 *     inside a 336px strip on a 360px viewport. Radix's `item-aligned` placement
 *     derives the popup width from `triggerWidth + leftDelta`, so that collapse
 *     pulled the whole dropdown down to its own max-content: 250.09px (69% of the
 *     screen) instead of the surface width. Rendering the bar as the same column
 *     flex stack as the desktop panel restores the stretch and Radix's own maths
 *     then produces a 345px popup — no CSS width override needed.
 *
 * A `min-width: var(--radix-select-trigger-width)` on the popup was meant to
 * guarantee that width, but the variable only exists in `popper` placement:
 * under `item-aligned` it computes to `auto` (verified in Chrome 151 on the
 * shipped stylesheet), i.e. a dead declaration that silently masked shadcn's
 * `min-w-[8rem]`. Removing it changes nothing that renders (wrapper minWidth
 * 325.09px > 128px on both desktop and mobile).
 *
 * Asserted against the shipped source because these are cascade-into-Radix
 * contracts with no runtime seam to import.
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

/** Stylesheet with comments removed, so prose about the bugs cannot match. */
const playerCss = fs
  .readFileSync(path.resolve(__dirname, '../src/styles/player.css'), 'utf-8')
  .replace(/\/\*[\s\S]*?\*\//g, '');

type MediaBlock = { prelude: string; start: number; end: number };

/** First entry, with a readable failure instead of a possibly-undefined access. */
function head<T>(items: T[], label: string): T {
  const [first] = items;
  if (first === undefined) throw new Error(`expected at least one ${label}`);
  return first;
}

/** `@media` blocks with their exact prelude and the span of their body. */
function mediaBlocks(css: string): MediaBlock[] {
  const blocks: MediaBlock[] = [];
  const opener = /@media([^{]+)\{/g;
  let match: RegExpExecArray | null;
  while ((match = opener.exec(css)) !== null) {
    const start = opener.lastIndex;
    let depth = 1;
    let cursor = start;
    while (cursor < css.length && depth > 0) {
      const char = css[cursor];
      if (char === '{') depth += 1;
      else if (char === '}') depth -= 1;
      cursor += 1;
    }
    blocks.push({ prelude: (match[1] ?? '').trim(), start, end: cursor });
  }
  return blocks;
}

/** Every flat rule for `selector`, with the index of its selector text. */
function rulesFor(
  css: string,
  selector: string,
): { index: number; body: string }[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'g');
  return [...css.matchAll(pattern)].map((match) => ({
    index: match.index ?? -1,
    body: match[1] ?? '',
  }));
}

const TAB_BAR = '.entei-right-panel-tabs-bar';
const SELECT_CONTENT = '.entei-right-panel-select-content';
const SELECT_TRIGGER = '.entei-right-panel-select-trigger';

describe('right-panel switcher bar', () => {
  it('paints its opaque plane only in the sticky (non-portrait) mobile layout', () => {
    const surfaceFills = rulesFor(playerCss, TAB_BAR).filter((rule) =>
      /background-color:\s*var\(--entei-surface\)/.test(rule.body),
    );
    expect(surfaceFills).toHaveLength(1);
    const surfaceFill = head(surfaceFills, 'tab-bar surface fill');

    // ...and that single fill is guarded by the landscape query, never by the
    // shared <768px block that the portrait layout also matches.
    const enclosing = mediaBlocks(playerCss).filter(
      (block) =>
        surfaceFill.index > block.start && surfaceFill.index < block.end,
    );
    expect(enclosing).toHaveLength(1);
    expect(head(enclosing, 'landscape media block').prelude).toContain(
      'orientation: landscape',
    );

    // The sticky position travels with that fill: a sticky strip in portrait
    // would float over a page that never scrolls under it.
    const stickyBars = rulesFor(playerCss, TAB_BAR).filter((rule) =>
      /position:\s*sticky/.test(rule.body),
    );
    expect(stickyBars).toHaveLength(1);
    expect(head(stickyBars, 'sticky tab bar').index).toBe(surfaceFill.index);
  });

  it('is a column flex stack, so the switcher can stretch to the bar width', () => {
    const barRules = rulesFor(playerCss, TAB_BAR);
    expect(
      barRules.some(
        (rule) =>
          /display:\s*flex/.test(rule.body) &&
          /flex-direction:\s*column/.test(rule.body),
      ),
    ).toBe(true);
    // `display: block` drops `align-self: stretch` and re-creates the 121.94px
    // switcher / 250.09px dropdown defect.
    expect(barRules.some((rule) => /display:\s*block/.test(rule.body))).toBe(
      false,
    );
  });

  it('keeps the trigger stretched inside that stack', () => {
    expect(
      rulesFor(playerCss, SELECT_TRIGGER).some((rule) =>
        rule.body.includes('align-self: stretch'),
      ),
    ).toBe(true);
  });
});

describe('right-panel switcher popup width', () => {
  it('never pins the width in CSS (Radix item-aligned owns it)', () => {
    const contentRules = rulesFor(playerCss, SELECT_CONTENT);
    expect(contentRules).toHaveLength(1);
    const body = head(contentRules, 'select content rule').body;
    expect(body).not.toContain('radix-select-trigger-width');
    expect(body).not.toMatch(/(?:^|[;{\s])(?:min-|max-)?width\s*:/);
    expect(body).not.toContain('100vw');
  });
});
