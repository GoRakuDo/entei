/**
 * Mobile / touch hover-isolation contract for action-style buttons.
 * ---------------------------------------------------------------------------
 * On touch devices, tapping a button leaves a sticky :hover state until the
 * user taps elsewhere, so an unconditional gold + purple-glow :hover rule
 * stays lit indefinitely after `Import Dictionary (.zip)` / Backup
 * `Import`/`Export` / Anki Connect / Mining-Send taps.
 *
 * Approved behaviour:
 *   - The persistent gold :hover rules for `.entei-action-btn`,
 *     `.entei-anki-connect-btn` and `.entei-mining-export-send-btn` must be
 *     gated inside `@media (hover: hover) and (min-width: 768px)` so mobile
 *     never matches them at all.
 *   - Inside `@media (max-width: 767px), (hover: none)` in global.css, the
 *     same buttons must get a transient :active press feedback (gold text +
 *     glow + scale) with `transition: none` on press, and a resting-state
 *     transition whose color/box-shadow duration is <= 1s so the glow fades
 *     away within ~1s of finger-lift.
 *   - The resting transition selector must carry `:not(:disabled)` so its
 *     (0,2,0) specificity outranks the flat (0,1,0) `transition` declarations
 *     in player.css, which loads after global.css via PlayerLayout.astro;
 *     without it the 150ms fast-ease would win and the glow would snap off.
 *   - The destructive reset button must keep its red label (never flashed
 *     gold on press).
 *
 * Pixel appearance is verified in the rendered browser; this test only pins
 * the selector/media-query/transition/cascade contract against regressions.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const stylesDir = resolve(process.cwd(), 'src/styles');
const readStyles = (name: string) => readFileSync(resolve(stylesDir, name), 'utf8');

const globalCss = readStyles('global.css');
const playerCss = readStyles('player.css');
const settingsSharedCss = readStyles('settings-shared.css');

const DESKTOP_HOVER_GATE = '(hover: hover) and (min-width: 768px)';
const MOBILE_MEDIA = '(max-width: 767px), (hover: none)';

const ACTION_HOVER = '.entei-action-btn:hover,';
const ANKI_HOVER = '.entei-anki-connect-btn:hover {';
const MINING_HOVER = '.entei-mining-export-send-btn:hover:not(:disabled) {';

/** [start,end) offsets of every `@media <query> { ... }` region (whole rule). */
function mediaRegions(css: string, query: string): Array<[number, number]> {
  const regions: Array<[number, number]> = [];
  const needle = `@media ${query}`;
  let searchFrom = 0;
  for (;;) {
    const at = css.indexOf(needle, searchFrom);
    if (at === -1) break;
    const open = css.indexOf('{', at);
    let depth = 1;
    let cursor = open + 1;
    while (depth > 0 && cursor < css.length) {
      if (css[cursor] === '{') depth += 1;
      else if (css[cursor] === '}') depth -= 1;
      cursor += 1;
    }
    regions.push([at, cursor]);
    searchFrom = cursor;
  }
  return regions;
}

/** Inner bodies of every `@media <query> { ... }` block. */
function mediaBlocks(css: string, query: string): string[] {
  return mediaRegions(css, query).map(([start, end]) =>
    css.slice(css.indexOf('{', start) + 1, end - 1),
  );
}

/**
 * Assert `selector` occurs at least once in `css` AND every occurrence sits
 * inside a `@media <gate>` region. Returns the number of occurrences.
 */
function expectSelectorGated(css: string, selector: string, gate: string, label: string): number {
  const regions = mediaRegions(css, gate);
  expect(regions.length, `@media ${gate} present in ${label}`).toBeGreaterThan(0);
  const hits: number[] = [];
  let from = 0;
  for (;;) {
    const at = css.indexOf(selector, from);
    if (at === -1) break;
    hits.push(at);
    from = at + selector.length;
  }
  expect(hits.length, `${label} should declare ${selector}`).toBeGreaterThanOrEqual(1);
  for (const at of hits) {
    const inside = regions.some(([start, end]) => at >= start && at < end);
    expect(inside, `${label} ${selector} must live inside @media ${gate}`).toBe(true);
  }
  return hits.length;
}

/** Every selector (one per line) in a flat CSS file — enough for pinning. */
function cssSelectorLists(css: string): string[] {
  const out: string[] = [];
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = /(^|})\s*([^{}@]+)\{/g;
  let match: RegExpExecArray | null;
  while ((match = rule.exec(withoutComments)) !== null) {
    for (const sel of (match[2] ?? '').split(',')) {
      const trimmed = sel.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

describe('action-style buttons: desktop :hover is gated to hover-capable >=768px', () => {
  it('settings-shared.css gates action-btn + anki-connect-btn :hover', () => {
    const gate = mediaBlocks(settingsSharedCss, DESKTOP_HOVER_GATE).join('\n');
    expect(gate).toContain(ACTION_HOVER);
    expect(gate).toContain(ANKI_HOVER);
    expect(gate).toContain('.entei-action-btn:hover svg,');
    expect(gate).toContain('box-shadow: 0 4px 12px');
  });

  it('player.css gates action-btn + anki-connect-btn :hover', () => {
    const gate = mediaBlocks(playerCss, DESKTOP_HOVER_GATE).join('\n');
    expect(gate).toContain(ACTION_HOVER);
    expect(gate).toContain(ANKI_HOVER);
    expect(gate).toContain('.entei-action-btn:hover svg,');
  });

  it('player.css gates mining-export-send-btn :hover', () => {
    const gate = mediaBlocks(playerCss, DESKTOP_HOVER_GATE).join('\n');
    expect(gate).toContain(MINING_HOVER);
  });

  it('no ungated :hover rule for these buttons remains', () => {
    expectSelectorGated(settingsSharedCss, ACTION_HOVER, DESKTOP_HOVER_GATE, 'settings-shared.css');
    expectSelectorGated(settingsSharedCss, ANKI_HOVER, DESKTOP_HOVER_GATE, 'settings-shared.css');
    expectSelectorGated(playerCss, ACTION_HOVER, DESKTOP_HOVER_GATE, 'player.css');
    expectSelectorGated(playerCss, ANKI_HOVER, DESKTOP_HOVER_GATE, 'player.css');
    expectSelectorGated(playerCss, MINING_HOVER, DESKTOP_HOVER_GATE, 'player.css');
  });

  it('settings.css declares no sticky :hover for action buttons', () => {
    // settings.css is loaded after settings-shared.css and is read-only here;
    // pin that no rule selector in it targets `.entei-action-btn:hover` /
    // `.entei-module-backup-btn:hover` in a way that could leak a sticky glow
    // on mobile. (The destructive reset button DOES have a :hover rule, but it
    // only sets its red label color — no box-shadow — and settings.css
    // re-declares that same red on :active, so it stays red whether or not a
    // touch device reports sticky hover.)
    const hoverSelectors = cssSelectorLists(readStyles('settings.css')).filter((sel) =>
      sel.includes(':hover'),
    );
    for (const sel of hoverSelectors) {
      expect(
        sel.startsWith('.entei-action-btn') || sel.startsWith('.entei-module-backup-btn'),
        `unexpected sticky :hover in settings.css: ${sel}`,
      ).toBe(false);
    }
  });
});

describe('action-style buttons: mobile uses transient :active (<=1s fade)', () => {
  const mobile = mediaBlocks(globalCss, MOBILE_MEDIA).join('\n');

  it('global.css mobile block provides a resting transition <=1s for glow', () => {
    expect(mobile).toContain('.entei-action-btn:not(:disabled),');
    expect(mobile).toContain('.entei-anki-connect-btn:not(:disabled),');
    expect(mobile).toContain('.entei-mining-export-send-btn:not(:disabled) {');
    expect(mobile).toMatch(/color 0\.9s var\(--entei-ease-productive\)/);
    expect(mobile).toMatch(/box-shadow 0\.9s var\(--entei-ease-productive\)/);
  });

  it('global.css mobile block provides :active press feedback with transition:none', () => {
    expect(mobile).toContain('.entei-action-btn:active:not(:disabled),');
    expect(mobile).toContain('.entei-anki-connect-btn:active:not(:disabled),');
    expect(mobile).toContain('.entei-mining-export-send-btn:active:not(:disabled) {');
    expect(mobile).toContain('transition: none;');
    expect(mobile).toContain('transform: scale(0.98);');
    expect(mobile).toContain('box-shadow: 0 4px 12px');
  });

  it('mobile :active gold text excludes the destructive reset button', () => {
    expect(mobile).toContain(
      '.entei-action-btn:not(.entei-module-backup-reset-btn):active:not(:disabled),',
    );
    // The only gold-on-press rules are the ones that explicitly exclude the
    // reset button; no mobile :active rule may paint it gold.
    const goldPress = mobile.match(
      /[^{}]*:active:not\(:disabled\)[^{}]*\{[^}]*--entei-status-locked/g,
    );
    expect(goldPress, 'gold press rules exist').not.toBeNull();
    for (const rule of goldPress ?? []) {
      expect(rule).toContain(':not(.entei-module-backup-reset-btn)');
    }
    // settings.css re-declares the red label on reset :hover/:active, and
    // loads after global.css, so the reset button stays red on press.
    expect(readStyles('settings.css')).toMatch(
      /\.entei-module-backup-reset-btn[^{}]*:active[^{}]*\{[^}]*oklch\(75% 0\.22 25deg\)/,
    );
  });
});

/**
 * Second wave of the same contract (#2695): the player's panel switcher, its
 * action group and the labelled dialog close, plus the Home timeline's post
 * card, action pills and thread back card. All of them painted a persistent
 * `:hover` fill / gold label that stayed lit after a finger tap.
 *
 * Contract: every one of those `:hover` rules must sit inside
 * `@media (hover: hover) and (min-width: 768px)` — so a phone (no hover) and a
 * narrow window (no desktop pointer) never match them at all.
 */
describe('player + timeline surfaces: desktop :hover is gated to hover-capable >=768px', () => {
  const timelineCss = readStyles('timeline.css');

  const PLAYER_SELECTORS = [
    '.entei-right-panel-select-trigger:hover:not(:disabled)',
    '.entei-right-panel-action-btn:hover:not(:disabled)',
    '.entei-dialog-close.entei-dialog-close--labelled:hover',
  ];
  const TIMELINE_SELECTORS = [
    '.entei-timeline-post:hover',
    '.entei-timeline-action:hover:not(:disabled)',
    '.entei-timeline-back:hover',
  ];

  it('player.css keeps the switcher / action group / labelled close hover in the gate', () => {
    const gate = mediaBlocks(playerCss, DESKTOP_HOVER_GATE).join('\n');
    for (const selector of PLAYER_SELECTORS) {
      expect(gate, `gate block should declare ${selector}`).toContain(`${selector} {`);
    }
  });

  it('timeline.css keeps the post / action / back hover in the gate', () => {
    const gate = mediaBlocks(timelineCss, DESKTOP_HOVER_GATE).join('\n');
    for (const selector of TIMELINE_SELECTORS) {
      expect(gate, `gate block should declare ${selector}`).toContain(`${selector} {`);
    }
  });

  it('no ungated :hover rule for these surfaces remains', () => {
    for (const selector of PLAYER_SELECTORS) {
      expectSelectorGated(playerCss, selector, DESKTOP_HOVER_GATE, 'player.css');
    }
    for (const selector of TIMELINE_SELECTORS) {
      expectSelectorGated(timelineCss, selector, DESKTOP_HOVER_GATE, 'timeline.css');
    }
  });
});
