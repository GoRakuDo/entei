/**
 * Desktop rate Popover — shared sheet body layout contract.
 * ---------------------------------------------------------------------------
 * The desktop Popover and the Android/narrow frame-overlay sheet render the SAME
 * PlaybackRatePanel body: a label with its current value at the right end of the
 * row, slider underneath. These tests pin the CSS side of that contract:
 *   1. the Popover stays the 220px, 12px-padded column;
 *   2. inside it the sheet drops its own frame padding (the Popover already owns
 *      the box) and its type steps down so the longest locale pair fits;
 *   3. the value is a non-shrinking, right-aligned, single-line trailing item;
 *   4. the old compact layout (title above, readout beside the slider, three
 *      mode scale labels, divider) never comes back.
 * ---------------------------------------------------------------------------
 */
import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const playerCss = readFileSync(
  resolve(process.cwd(), 'src/styles/player.css'),
  'utf8',
);
const flatCss = playerCss
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .replace(/\s+/g, ' ');

function ruleDecls(css: string, selector: string): string | null {
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = ruleRe.exec(css)) !== null) {
    if ((m[1] ?? '').trim() === selector) return m[2] ?? '';
  }
  return null;
}

describe('desktop rate popover CSS contract', () => {
  it('keeps the 220px column with the 12px box padding', () => {
    const decls = ruleDecls(flatCss, '.entei-rate-popover');
    expect(decls).not.toBeNull();
    expect(decls).toContain('width: 220px');
    expect(decls).toContain('padding: var(--entei-space-12)');
  });

  it('drops the sheet frame padding inside the popover (no double padding)', () => {
    const decls = ruleDecls(flatCss, '.entei-rate-popover .entei-rate-sheet');
    expect(decls).not.toBeNull();
    expect(decls).toContain('padding: 0');
    expect(decls).toContain('gap: var(--entei-space-4)');
  });

  it('steps the popover row type down so a long locale pair still fits 220px', () => {
    const decls = ruleDecls(
      flatCss,
      '.entei-rate-popover .entei-rate-sheet-label, .entei-rate-popover .entei-rate-sheet-value',
    );
    expect(decls).not.toBeNull();
    expect(decls).toContain('font-size: 0.8125rem');
  });

  it('keeps the label + value on one row with the value at the right end', () => {
    const row = ruleDecls(flatCss, '.entei-rate-sheet-row');
    expect(row).toContain('display: flex');
    expect(row).toContain('justify-content: space-between');

    const value = ruleDecls(flatCss, '.entei-rate-sheet-value');
    expect(value).toContain('flex: 0 0 auto');
    expect(value).toContain('text-align: right');
    // Never breaks "Fast-forward" across two lines inside a 220px box.
    expect(value).toContain('white-space: nowrap');

    const label = ruleDecls(flatCss, '.entei-rate-sheet-label');
    expect(label).toContain('min-width: 0');
  });

  it('removes the old compact popover layout', () => {
    expect(flatCss).not.toContain('.entei-rate-popover-title');
    expect(flatCss).not.toContain('.entei-rate-slider-row');
    expect(flatCss).not.toContain('.entei-rate-slider-value');
    expect(flatCss).not.toContain('.entei-rate-popover-divider');
    expect(flatCss).not.toContain('.entei-play-mode-scale');
  });
});
