/**
 * Right-panel panel-switcher dropdown placement contract (unit, source-level).
 * ---------------------------------------------------------------------------
 * The switcher Select uses `position="item-aligned"` (shadcn's
 * `alignItemWithTrigger`): Radix renders a `position: fixed` WRAPPER around the
 * popup, anchors it with an inline `bottom: 0px` / `top: 0px` and writes a
 * MEASURED inline `height`. That measured height is the whole mechanism — the
 * wrapper is intentionally taller than the popup and the popup sits at its top
 * edge so the checked item lands on the trigger.
 *
 * A `div:has(> .entei-right-panel-select-content) { height: auto !important }`
 * rule (added once to "un-clip" the action row) shrank that wrapper to the popup
 * height; because the anchor is `bottom: 0`, the popup then jumped to the BOTTOM
 * of the window. Measured on a 1419x782 window: trigger y=48, popup y=714 — the
 * "why does it open at the bottom?" bug.
 *
 * Asserted against the shipped source because the failure is a CSS cascade
 * contract with no runtime seam to import.
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const readRepoFile = (relative: string): string =>
  fs.readFileSync(path.resolve(__dirname, '..', relative), 'utf-8');

/** Stylesheet with comments removed, so prose about the bug cannot match. */
const playerCss = readRepoFile('src/styles/player.css').replace(/\/\*[\s\S]*?\*\//g, '');
const rightPanel = readRepoFile('src/components/player/RightPanel.tsx');

describe('right-panel Select dropdown placement', () => {
  it('keeps the item-aligned (alignItemWithTrigger) placement', () => {
    expect(rightPanel).toContain('position="item-aligned"');
  });

  it('never resizes Radix item-aligned frame via :has(...)', () => {
    // Any `:has(>` selector touching the switcher popup overrides the inline
    // measured height / min-height that Radix relies on for the alignment.
    expect(playerCss).not.toMatch(
      /:has\(>\s*\.entei-right-panel-select-content[^)]*\)/,
    );
  });

  it('does not force the frame height with !important', () => {
    const forced = playerCss.match(/(?:^|[;{])\s*(?:min-)?height\s*:\s*auto\s*!important/g);
    expect(forced ?? []).toHaveLength(0);
  });
});
