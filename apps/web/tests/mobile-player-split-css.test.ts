/**
 * Mobile portrait two-row split contract.
 * ---------------------------------------------------------------------------
 * The Android bug was structural, not a stacking bug: the player page scrolled
 * as a whole, the media frame stayed pinned with `position: sticky`, and the
 * subtitle DOM scrolled up underneath it — cue rows physically entered the
 * picture rectangle and the WebView overlay bled through the mpv surface.
 *
 * The fix makes the page a fixed viewport-high two-row grid in PORTRAIT ONLY:
 *
 *   row 1 `auto`           media frame (no sticky, no offset)
 *   row 2 `minmax(0,1fr)`  right panel — the only scroll container
 *
 * These tests pin the three things that can silently regress:
 *   1. the split exists, and exists ONLY inside the portrait media block;
 *   2. the root lock does not leak to desktop or to the empty player state;
 *   3. the desktop layout (resizable 1fr/320px + Radix viewport scroller) is
 *      untouched, and the old `overflow: visible !important` page-scroll patch
 *      never comes back.
 * ---------------------------------------------------------------------------
 */
import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const stylesDir = resolve(process.cwd(), 'src/styles');
const playerCss = readFileSync(resolve(stylesDir, 'player.css'), 'utf8');

/** Whitespace-flattened, comment-free source: selectors/declarations wrap
 *  across lines and a comment between rules would otherwise become part of
 *  the next selector string. */
const flatCss = playerCss
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .replace(/\s+/g, ' ');

const PORTRAIT_HEADER = '@media (max-width: 767px) and (orientation: portrait) {';

/** Body of the `@media` block whose prelude starts with `header` (flattened). */
function mediaBody(header: string): string {
  const start = flatCss.indexOf(header);
  expect(start, `media block ${header}`).toBeGreaterThanOrEqual(0);
  const open = flatCss.indexOf('{', start);
  expect(open).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = open; i < flatCss.length; i += 1) {
    if (flatCss[i] === '{') depth += 1;
    else if (flatCss[i] === '}') {
      depth -= 1;
      if (depth === 0) return flatCss.slice(open + 1, i);
    }
  }
  throw new Error(`unbalanced @media block: ${header}`);
}

/** Declarations of the rule whose selector is EXACTLY `selector`. */
function ruleDecls(body: string, selector: string): string | null {
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = ruleRe.exec(body)) !== null) {
    if ((m[1] ?? '').trim() === selector) return m[2] ?? '';
  }
  return null;
}

/** Every `@media` prelude in the file with the offsets of its body. */
function mediaBlocks(): Array<{ header: string; body: string }> {
  const out: Array<{ header: string; body: string }> = [];
  const re = /@media[^{]+\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(flatCss)) !== null) {
    const header = (m[0] ?? '').trim();
    const open = m.index + header.length - 1;
    let depth = 0;
    for (let i = open; i < flatCss.length; i += 1) {
      if (flatCss[i] === '{') depth += 1;
      else if (flatCss[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          out.push({ header, body: flatCss.slice(open + 1, i) });
          break;
        }
      }
    }
  }
  return out;
}

const portraitBody = mediaBody(PORTRAIT_HEADER);

describe('player.css — mobile portrait two-row split', () => {
  it('declares the split grid rows exactly once, inside the portrait block', () => {
    const occurrences = flatCss.split('grid-template-rows: auto minmax(0, 1fr)');
    expect(occurrences.length - 1).toBe(1);

    const gridRule = ruleDecls(
      portraitBody,
      '.entei-player-layout, .entei-player-layout--with-panel',
    );
    expect(gridRule).not.toBeNull();
    expect(gridRule).toContain('display: grid');
    expect(gridRule).toContain('grid-template-rows: auto minmax(0, 1fr)');
    // `--with-panel` sets `1fr 320px` unconditionally (desktop resizable
    // layout); the split has to collapse it to a single column.
    expect(gridRule).toContain('grid-template-columns: minmax(0, 1fr)');
    expect(gridRule).toContain('height: 100dvh');
    // The old flex column (height:auto, min-height:100dvh) must be gone here.
    expect(gridRule).not.toContain('height: auto');
    expect(gridRule).toContain('overflow: hidden');
  });

  it('locks the root and the container to the viewport', () => {
    const htmlRule = ruleDecls(portraitBody, 'html.entei-video-loaded');
    expect(htmlRule).not.toBeNull();
    expect(htmlRule).toContain('height: 100dvh');
    expect(htmlRule).toContain('overflow: hidden');

    const bodyRule = ruleDecls(portraitBody, 'html.entei-video-loaded body');
    expect(bodyRule).not.toBeNull();
    expect(bodyRule).toContain('height: 100dvh');
    expect(bodyRule).toContain('overflow: hidden');

    const containerRule = ruleDecls(portraitBody, '.entei-player-container');
    expect(containerRule).not.toBeNull();
    expect(containerRule).toContain('height: 100dvh');
    expect(containerRule).toContain('min-height: 0');
  });

  it('never anchors the media frame to the viewport (no sticky in row 1)', () => {
    const mediaRule = ruleDecls(portraitBody, '.entei-player-media-area');
    expect(mediaRule).not.toBeNull();
    expect(mediaRule).toContain('position: relative');
    expect(mediaRule).toContain('top: auto');
    expect(mediaRule).not.toContain('sticky');
    // The opaque native-hole plane depends on the frame's stacking level.
    expect(mediaRule).toContain('z-index: 25');
    expect(mediaRule).toContain('background-color: var(--entei-black-950)');
  });

  it('makes the panel the only scroll container and the tab bar static', () => {
    const innerRule = ruleDecls(portraitBody, '.entei-right-panel-inner');
    expect(innerRule).not.toBeNull();
    expect(innerRule).toContain('height: 100%');
    expect(innerRule).toContain('min-height: 0');
    expect(innerRule).toContain('overflow: hidden');
    expect(innerRule).toContain('border-left: none');

    const contentRule = ruleDecls(portraitBody, '.entei-right-panel-content');
    expect(contentRule).not.toBeNull();
    expect(contentRule).toContain('overflow-y: auto');
    expect(contentRule).toContain('overflow-x: hidden');
    expect(contentRule).toContain('min-height: 0');

    // The bar needs no portrait rule of its own: the box (column flex stack,
    // full width, inset, hairline) comes from the shared <768px block and the
    // sticky position + `--entei-surface` plane are scoped to the landscape
    // query, so the strip is static here by construction. A portrait rule that
    // rewrites `position: static` and repaints the slab is exactly the defect
    // that made the strip a navy step under the picture.
    expect(ruleDecls(portraitBody, '.entei-right-panel-tabs-bar')).toBeNull();
  });

  it('restores the Radix viewport scroller (page-scroll patch is gone)', () => {
    // The removed patch forced `overflow: visible !important` on the Radix
    // viewport so the PAGE scrolled. With the split, the viewport owns the
    // cue-list scroll range again (`isViewportScroller()` in
    // use-cue-virtual-list.ts switches back automatically).
    expect(flatCss).not.toMatch(
      /\.entei-subtitle-scroll-area \{[^}]*overflow: visible !important/,
    );
    expect(flatCss).not.toMatch(
      /\[data-radix-scroll-area-viewport\] \{[^}]*overflow: visible !important/,
    );
  });
});

describe('player.css — the split never leaks into desktop', () => {
  it('the split declarations live in NO other media block', () => {
    const markers = [
      'grid-template-rows: auto minmax(0, 1fr)',
      'html.entei-video-loaded {',
    ];

    for (const block of mediaBlocks()) {
      if (block.header === PORTRAIT_HEADER) continue;
      for (const marker of markers) {
        expect(
          block.body.includes(marker),
          `${marker} leaked into ${block.header}`,
        ).toBe(false);
      }
    }
  });

  it('the split block only targets small portrait viewports', () => {
    expect(PORTRAIT_HEADER).toContain('max-width: 767px');
    expect(PORTRAIT_HEADER).toContain('orientation: portrait');
    expect(portraitBody).not.toContain('min-width');
  });

  it('desktop keeps its own grid, resizable columns and scrollable content', () => {
    // Desktop two-column grid (>=768px) — untouched by the portrait split.
    expect(flatCss).toContain(
      '@media (min-width: 768px) { .entei-player-layout { grid-template-columns: 1fr 320px;',
    );
    expect(flatCss).toContain(
      '@media (min-width: 1024px) { .entei-player-layout { grid-template-columns: 1fr 380px;',
    );

    const withPanel = flatCss.slice(
      flatCss.indexOf('.entei-player-layout--with-panel {'),
    );
    const withPanelDecls = withPanel.slice(0, withPanel.indexOf('}'));
    expect(withPanelDecls).toContain('grid-template-columns: 1fr 320px');
    expect(withPanelDecls).not.toContain('grid-template-rows');

    const radixViewport = ruleDecls(
      flatCss,
      '[data-radix-scroll-area-viewport]',
    );
    expect(radixViewport).not.toBeNull();
    expect(radixViewport).toContain('height: 100%');

    const panelContent = ruleDecls(flatCss, '.entei-right-panel-content');
    expect(panelContent).not.toBeNull();
    expect(panelContent).toContain('overflow-y: auto');
  });
});
