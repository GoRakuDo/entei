/**
 * Player settings modal — mobile CSS contract (source-level).
 * ---------------------------------------------------------------------------
 * Three mobile-only regressions found on a real phone (all scoped to
 * `@media (max-width: 767px)` under `.entei-player-settings-dialog` /
 * `.entei-settings-shell--embedded`; desktop ≥768px and `/settings/` must not
 * move a single pixel):
 *
 * 1. Scroll: the dialog clips (`overflow: hidden`, `height: 100dvh`) while the
 *    embedded shell / nav / content had no `min-height: 0` + `overflow-y: auto`
 *    chain — the menu and detail panes grew past the box and could not scroll.
 * 2. Close pill: on mobile the `Tutup` pill must stretch edge-to-edge between
 *    the gutter insets (width: 100%) without repainting its colours/type.
 * 3. Dock gradient: the fade band must start higher (padding-top 96px token)
 *    with a smooth multi-stop OKLCH gradient, and both scroll panes reserve
 *    enough bottom padding to clear it.
 *
 * Pixel appearance is verified on-device; this test pins the cascade contract.
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const readRepoFile = (relative: string): string =>
  fs.readFileSync(path.resolve(__dirname, '..', relative), 'utf-8');

const settingsCss = readRepoFile('src/styles/settings.css');
const tokensCss = readRepoFile('src/styles/tokens.css');

/** Extract every `@media (max-width: 767px) { ... }` block with brace matching. */
function mobileBlocks(css: string): string[] {
  const header = '@media (max-width: 767px) {';
  const out: string[] = [];
  for (let at = css.indexOf(header); at !== -1; ) {
    let depth = 0;
    let end = -1;
    for (let i = at + header.length - 1; i < css.length; i += 1) {
      const ch = css[i];
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    expect(end, 'unbalanced mobile media block').toBeGreaterThan(at);
    out.push(css.slice(at, end + 1));
    at = css.indexOf(header, end + 1);
  }
  return out;
}

/** CSS with every mobile media block removed (desktop surface only). */
function withoutMobile(css: string): string {
  let result = css;
  for (const block of mobileBlocks(css)) {
    result = result.replace(block, '');
  }
  return result;
}

/** The mobile block that carries the player-settings-dialog dock rules. */
function playerDialogMobileBlock(): string {
  const block = mobileBlocks(settingsCss).find(
    (candidate) =>
      candidate.includes('.entei-player-settings-dialog') &&
      candidate.includes('.entei-settings-shell--embedded'),
  );
  if (block === undefined) {
    throw new Error('no mobile block for the player settings dialog');
  }
  return block;
}

/** Bodies of every rule whose selector list (whitespace-normalised) matches. */
function ruleBodies(css: string, selector: string): string[] {
  const normalizedCss = css.replace(/\s+/g, ' ');
  const normalizedSelector = selector.replace(/\s+/g, ' ').trim();
  const escaped = normalizedSelector.replace(
    /[.*+?^${}()|[\]\\]/g,
    '\\$&',
  );
  const pattern = new RegExp(`${escaped} \\{([^}]*)\\}`, 'g');
  const bodies = Array.from(normalizedCss.matchAll(pattern), (m) => m[1] ?? '');
  expect(bodies.length, `rule ${selector}`).toBeGreaterThan(0);
  return bodies;
}

/** First matching rule body (for single-rule selectors). */
function ruleBody(css: string, selector: string): string {
  return ruleBodies(css, selector)[0] ?? '';
}

const mobile = playerDialogMobileBlock();
const desktopCss = withoutMobile(settingsCss);

describe('player settings modal mobile — embedded shell scrolls', () => {
  it('the shell is a bounded flex column that owns no overflow', () => {
    const body = ruleBody(mobile, '.entei-settings-shell--embedded');
    expect(body).toMatch(/display:\s*flex;/);
    expect(body).toMatch(/flex-direction:\s*column;/);
    expect(body).toMatch(/flex:\s*1 1 auto;/);
    expect(body).toMatch(/height:\s*100%;/);
    expect(body).toMatch(/min-height:\s*0;/);
    expect(body).toMatch(/overflow:\s*hidden;/);
  });

  it('the mobile header stays pinned (flex: 0 0 auto)', () => {
    const body = ruleBody(
      mobile,
      '.entei-settings-shell--embedded .entei-settings-mobile-header',
    );
    expect(body).toMatch(/flex:\s*0 0 auto;/);
  });

  it('both the menu (nav) and detail (content) panes are the scrollport', () => {
    const body = ruleBody(
      mobile,
      '.entei-settings-shell--embedded .entei-settings-nav, .entei-settings-shell--embedded .entei-settings-content',
    );
    expect(body).toMatch(/flex:\s*1 1 auto;/);
    expect(body).toMatch(/min-height:\s*0;/);
    expect(body).toMatch(/overflow-y:\s*auto;/);
    expect(body).toMatch(/overscroll-behavior:\s*contain;/);
    expect(body).toMatch(/-webkit-overflow-scrolling:\s*touch;/);
    // Must not force `display` here: the existing data-depth rules
    // (menu hides content, detail hides nav) rely on display: none.
    expect(body).not.toMatch(/display:/);
  });

  it('depth toggling still hides the opposite pane on mobile', () => {
    expect(settingsCss).toMatch(
      /\.entei-settings-shell\[data-depth='menu'\]\s*\.entei-settings-content\s*\{\s*display:\s*none;/,
    );
    expect(settingsCss).toMatch(
      /\.entei-settings-shell\[data-depth='detail'\]\s*\.entei-settings-nav\s*\{\s*display:\s*none;/,
    );
  });
});

describe('player settings modal mobile — full-width close pill', () => {
  it('the labelled close pill spans the gutter-to-gutter width', () => {
    const body = ruleBody(
      mobile,
      '.entei-player-settings-dialog .entei-dialog-close-dock .entei-dialog-close--labelled',
    );
    expect(body).toMatch(/width:\s*100%;/);
    expect(body).toMatch(/justify-content:\s*center;/);
  });

  it('colour, type, surface, border and height are not repainted on mobile', () => {
    const body = ruleBody(
      mobile,
      '.entei-player-settings-dialog .entei-dialog-close-dock .entei-dialog-close--labelled',
    );
    for (const forbidden of [
      'color:',
      'background',
      'border',
      'font',
      'min-height',
      'height',
    ]) {
      expect(body, `must not declare ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('desktop keeps the right-bottom pill (no width: 100% outside mobile)', () => {
    expect(desktopCss).not.toMatch(
      /\.entei-dialog-close--labelled[^{]*\{[^}]*width:\s*100%;/,
    );
  });
});

describe('player settings modal mobile — taller OKLCH dock gradient', () => {
  it('--entei-space-96 exists in the token file', () => {
    expect(tokensCss).toMatch(/--entei-space-96:\s*6rem;/);
  });

  it('the dock starts higher with the 96px token and a smooth OKLCH fade', () => {
    const body = ruleBody(
      mobile,
      '.entei-player-settings-dialog .entei-dialog-close-dock',
    );
    expect(body).toMatch(/padding:\s*var\(--entei-space-96\)/);
    expect(body).not.toMatch(/padding:\s*var\(--entei-space-48\)/);
    expect(body).toMatch(/linear-gradient\(\s*to top,/);
    expect(body).toMatch(/color-mix\(in oklch,/);
    // Opaque behind the pill, then fading out — multiple stops, not a 2-stop ramp.
    const stops = body.match(/\d+%/g) ?? [];
    expect(stops.length).toBeGreaterThanOrEqual(3);
  });

  it('both mobile panes reserve enough bottom padding to clear dock + pill', () => {
    const bodies = ruleBodies(
      mobile,
      '.entei-settings-shell--embedded .entei-settings-nav, .entei-settings-shell--embedded .entei-settings-content',
    ).join('\n');
    expect(bodies).toMatch(
      /padding-bottom:\s*calc\(\s*var\(--entei-space-96\)\s*\+\s*var\(--entei-touch-min\)\s*\+\s*var\(--entei-safe-bottom\)\s*\+\s*var\(--entei-space-16\)\s*\);/,
    );
  });

  it('desktop dock keeps its 24px padding and nav-width gradient band', () => {
    const body = ruleBody(
      desktopCss,
      '.entei-player-settings-dialog .entei-dialog-close-dock',
    );
    expect(body).toMatch(/padding:\s*var\(--entei-space-24\);/);
    expect(body).toMatch(
      /background-size:\s*calc\(100% - var\(--entei-settings-nav-width\)\) 100%;/,
    );
    expect(body).not.toContain('--entei-space-96');
  });

  it('no !important sneaks into the mobile player-settings rules', () => {
    expect(mobile).not.toContain('!important');
  });
});

describe('player settings modal mobile — 24px header/content rhythm + surface backdrop', () => {
  /** The mobile block that carries the settings header / nav / content padding. */
  function settingsMobileBlock(): string {
    const block = mobileBlocks(settingsCss).find(
      (candidate) =>
        candidate.includes('.entei-settings-mobile-header') &&
        candidate.includes('.entei-settings-content'),
    );
    if (block === undefined) {
      throw new Error('no mobile block for the settings header/content padding');
    }
    return block;
  }

  it('tokens used by the rhythm exist (12 / 16 / 24 / 32)', () => {
    for (const token of [
      '--entei-space-12: 0.75rem;',
      '--entei-space-16: 1rem;',
      '--entei-space-24: 1.5rem;',
      '--entei-space-32: 2rem;',
    ]) {
      expect(tokensCss).toContain(token);
    }
  });

  it('the detail header finishes with 12px bottom padding', () => {
    const body = ruleBody(settingsMobileBlock(), '.entei-settings-mobile-header');
    expect(body).toMatch(
      /padding:\s*calc\(var\(--entei-safe-top\) \+ var\(--entei-space-12\)\)\s+var\(--entei-gutter\)\s+var\(--entei-space-12\);/,
    );
  });

  it('content and nav start with 12px top padding (12 + 12 = 24px card rhythm)', () => {
    const block = settingsMobileBlock();
    // The block also carries the data-depth `display: none` rules for both
    // panes; join every body so the padding declaration is the one checked.
    const content = ruleBodies(block, '.entei-settings-content').join('\n');
    expect(content).toMatch(
      /padding:\s*var\(--entei-space-12\)\s+var\(--entei-gutter\)/,
    );
    const nav = ruleBodies(block, '.entei-settings-nav').join('\n');
    expect(nav).toMatch(
      /padding:\s*var\(--entei-space-12\)\s+var\(--entei-gutter\)/,
    );
  });

  it('the mobile player dialog paints the surface colour edge to edge', () => {
    const body = ruleBody(
      mobile,
      '.entei-dialog-content.entei-player-settings-dialog',
    );
    expect(body).toMatch(/inset:\s*0;/);
    expect(body).toMatch(/top:\s*0;/);
    expect(body).toMatch(/height:\s*100dvh;/);
    expect(body).toMatch(/background-color:\s*var\(--entei-surface\);/);
  });

  it('desktop content padding keeps its 24px rhythm untouched', () => {
    const bodies = ruleBodies(desktopCss, '.entei-settings-content').join('\n');
    expect(bodies).toMatch(
      /padding:\s*var\(--entei-space-24\)\s+var\(--entei-gutter\)/,
    );
  });
});
