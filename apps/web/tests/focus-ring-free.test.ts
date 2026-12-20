/**
 * Focus-ring-free contract (Yosia 2026-11).
 * ---------------------------------------------------------------------------
 * A visible focus ring is unwanted in this player UI — not only on the
 * controls that exist today, but on every control that gets created from
 * here on. So the guarantee is pinned at the SOURCE level, where a new
 * component is born:
 *
 *   1. No component under src/ may ship a Tailwind ring utility
 *      (`focus-visible:ring-*`, `ring-offset-*`, `border-ring`,
 *      `outline-ring`, `aria-invalid:ring-*`). A shadcn part copied
 *      tomorrow is copied WITH its ring classes, so this test is what
 *      catches it — not a memory of this conversation.
 *   2. global.css must paint the focus outline transparent, and must zero
 *      the Tailwind ring custom properties on `:focus-visible`, so even a
 *      ring utility that slips past rule 1 cannot paint a box-shadow.
 *   3. `aria-invalid` keeps its destructive BORDER (error state is data,
 *      not decoration) — asserting it stays prevents a future cleanup pass
 *      from over-deleting error affordances.
 *
 * Deliberately NOT forbidden: `outline-none` / `outline-hidden` (they
 * suppress paint, which is the direction we want) and the `outline` cva
 * variant keys in button.tsx / toggle.tsx (a border style, not a focus ring).
 * Pixel appearance is verified in the rendered browser; this test only pins
 * the source contract against regressions.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const srcDir = resolve(process.cwd(), 'src');
const stylesDir = resolve(process.cwd(), 'src/styles');
const readFile = (path: string) => readFileSync(path, 'utf8');

/** Every .tsx / .astro file under src/, excluding the styles directory. */
function componentFiles(dir = srcDir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'styles') continue;
      out.push(...componentFiles(full));
      continue;
    }
    if (/\.(?:tsx|astro)$/.test(entry.name)) out.push(full);
  }
  return out;
}

/**
 * Every .css file under src/ — `src/styles/*` AND the component / module
 * stylesheets that live next to their component (ImmersionToolsDialog.css,
 * AudioPlayer.css, the Yomitan module sheets). A focus rule in those files is
 * as real as one in player.css, so the sweep below walks all of them.
 */
function styleFiles(dir = srcDir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...styleFiles(full));
      continue;
    }
    if (entry.name.endsWith('.css')) out.push(full);
  }
  return out;
}

const cssFiles = styleFiles();

/** A `ring-*` utility token, anchored so `--entei-focus-ring` never matches. */
const RING_UTILITY =
  /(?:^|[\s"'`*:])(?:[a-z0-9[\]-]+:)*ring-(?:0|1|2|4|8|inset|offset|\[|ring|black|white|current|transparent)/;
/** `border-ring` / `outline-ring` alias a ring colour onto the box. */
const RING_COLOUR_ALIAS = /(?:^|[\s"'`:])(?:border|outline)-ring(?:\/\d+)?/;
/** `aria-invalid:ring-destructive/20` paints a red glow (border stays legal). */
const INVALID_RING = /aria-invalid:ring-/;
/** `focus-visible:outline-1 outline-ring` paints an outline in ring colour. */
const OUTLINE_PAINT = /(?:^|[\s"'`*:])outline-(?:1|2|4|8|\[|ring)\b/;

const files = componentFiles();

describe('no focus ring in any component source', () => {
  it('scans every component file (sanity: the walk is not empty)', () => {
    expect(files.length).toBeGreaterThan(40);
    expect(
      files.some((f) => f.replaceAll('\\', '/').endsWith('player/ui/select.tsx')),
    ).toBe(true);
  });

  for (const pattern of [
    ['ring utility', RING_UTILITY],
    ['ring colour alias', RING_COLOUR_ALIAS],
    ['aria-invalid ring', INVALID_RING],
    ['outline paint', OUTLINE_PAINT],
  ] as const) {
    it(`no ${pattern[0]} survives in src/**/*.tsx|astro`, () => {
      const offenders: string[] = [];
      for (const file of files) {
        const text = readFile(file);
        const match = text.match(pattern[1]);
        if (match) {
          const line = text.slice(0, match.index).split('\n').length;
          offenders.push(`${relative(srcDir, file)}:${line} → ${match[0].trim()}`);
        }
      }
      expect(offenders).toEqual([]);
    });
  }

  it('the shadcn base parts carry no ring utility at all', () => {
    // The parts a new screen is built from. Copying any of them must not
    // re-introduce a focus ring, so they are asserted one by one.
    const baseParts = [
      'components/player/ui/button.tsx',
      'components/player/ui/checkbox.tsx',
      'components/player/ui/input.tsx',
      'components/player/ui/input-otp.tsx',
      'components/player/ui/radio-group.tsx',
      'components/player/ui/resizable.tsx',
      'components/player/ui/select.tsx',
      'components/player/ui/slider.tsx',
      'components/player/ui/switch.tsx',
      'components/player/ui/tabs.tsx',
      'components/player/ui/toggle.tsx',
    ];
    for (const part of baseParts) {
      const text = readFile(resolve(srcDir, part));
      expect(text, part).not.toMatch(/(?:^|[\s"'`*:])(?:[a-z0-9[\]-]+:)*ring-/);
      expect(text, part).not.toMatch(/(?:border|outline)-ring/);
      expect(text, part).not.toMatch(/ring-offset/);
    }
  });
});

describe('global.css cannot paint a focus ring', () => {
  const globalCss = readFile(resolve(stylesDir, 'global.css'));

  /** Declaration block of the first rule opening at `selector`. */
  function block(css: string, selector: string): string {
    const start = css.indexOf(selector);
    expect(start, `rule starting at ${selector}`).toBeGreaterThanOrEqual(0);
    const open = css.indexOf('{', start + selector.length);
    expect(open, `opening brace for ${selector}`).toBeGreaterThan(start);
    return css.slice(open + 1, css.indexOf('}', open));
  }

  it('base :focus-visible paints a transparent outline, never the ring token', () => {
    const rule = block(globalCss, ':focus-visible');
    expect(rule).toContain('outline: 3px solid transparent');
    expect(rule).toContain('outline-offset: 3px');
    expect(rule).not.toContain('var(--entei-focus-ring)');
  });

  it('base :focus-visible zeroes the tailwind ring custom properties', () => {
    // Tailwind v4 composes `ring-*` into --tw-ring-shadow /
    // --tw-inset-ring-shadow / --tw-ring-offset-shadow. Declared unlayered
    // here, these beat @layer utilities on any element that gets focus.
    const rule = block(globalCss, ':focus-visible');
    for (const variable of [
      '--tw-ring-shadow',
      '--tw-inset-ring-shadow',
      '--tw-ring-offset-shadow',
    ]) {
      expect(rule).toContain(`${variable}: 0 0 0 0 oklch(0% 0 0deg / 0)`);
    }
  });

  it('every global focus outline is transparent except the aria-invalid one', () => {
    const painted: string[] = [];
    for (const match of globalCss.matchAll(/outline:\s*[^;]+;/g)) {
      const value = match[0];
      if (value.includes('transparent')) continue;
      if (value.includes('var(--color-destructive)')) continue;
      if (value.includes('none')) continue;
      painted.push(value);
    }
    expect(painted).toEqual([]);
  });

  it('aria-invalid keeps its destructive border (error state survives)', () => {
    const invalidRule = block(
      globalCss,
      "input:focus-visible:not([type='range']):not([type='checkbox']):not([type='radio'])[aria-invalid='true'],",
    );
    expect(invalidRule).toContain('border-color: var(--color-destructive)');
  });

  it('an app-wide !important guard neutralises outlines from every stylesheet', () => {
    // player.css / profile.css / settings*.css / timeline.css declare their
    // own painted outlines unlayered AFTER global.css at higher specificity.
    // Only an !important colour declaration can beat all of them, so its
    // presence is the guarantee — not the absence of those rules.
    expect(globalCss).toContain(
      ':focus-visible,\n:focus-within {\n  outline-color: transparent !important;\n}',
    );
    // Every outline-colour declaration in the file must be the suppression
    // itself — no rule may silently reintroduce a visible focus colour.
    const colourDeclarations = [...globalCss.matchAll(/outline-color:\s*([^;]+);/g)].map((m) =>
      (m[1] ?? '').trim(),
    );
    expect(colourDeclarations).toEqual(['transparent !important']);
  });

  it('checkbox / radio focus glows are suppressed via box-shadow', () => {
    // The two box-shadow-based rings live in player.css (data-table rows,
    // magnet file list). They are suppressed here, generically, without
    // editing those rules.
    const rule = block(globalCss, "[data-slot='checkbox']:focus-visible,");
    expect(rule).toContain('box-shadow: none !important');
  });

  it('no focus rule in any stylesheet repaints a border or a ring shadow', () => {
    // Generic sweep: any rule whose selector mentions :focus must not turn a
    // border into the ring/accent colour, and must not paint a `0 0 0 Npx`
    // glow through box-shadow. This is what keeps the four border-colour
    // deletions (player.css x3, profile.css x1) and the two glow removals
    // from creeping back in a future restyle. Scanned across EVERY stylesheet
    // under src/ (the component / module sheets outside src/styles included),
    // because those focus outlines are the ones the global guard neutralises
    // without anyone noticing they were re-added.
    const focusBlocks: { selector: string; body: string }[] = [];
    for (const file of cssFiles) {
      const css = readFile(file);
      for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const selector = (match[1] ?? '').trim();
        if (!selector.includes(':focus')) continue;
        focusBlocks.push({
          selector: `${relative(srcDir, file)} → ${selector}`,
          body: match[2] ?? '',
        });
      }
    }
    expect(focusBlocks.length).toBeGreaterThan(40);

    const borderPaints = focusBlocks.filter((b) =>
      /border-color:\s*var\(--entei-(?:focus-ring|accent)\)/.test(b.body),
    );
    // The only legal focus border repaint left is the error state.
    const otherPaints = focusBlocks.filter((b) => {
      if (!/border-color:/.test(b.body)) return false;
      return !/border-color:\s*var\(--color-destructive\)/.test(b.body);
    });
    const glowPaints = focusBlocks.filter((b) => /box-shadow:\s*0 0 0 [1-9]/.test(b.body));
    expect(borderPaints.map((b) => b.selector)).toEqual([]);
    expect(otherPaints.map((b) => b.selector)).toEqual([]);
    expect(glowPaints.map((b) => b.selector)).toEqual([]);
  });

  it('every painted outline lives in a stylesheet the guard covers', () => {
    // Nothing to disable file-by-file: the guard is global. This case only
    // records WHICH files still carry the legacy declarations, so a reviewer
    // can see the real surface (48 rules across five files) instead of
    // assuming it is one file.
    const paintedIn = new Set<string>();
    for (const name of readdirSync(stylesDir)) {
      if (!name.endsWith('.css')) continue;
      const css = readFile(resolve(stylesDir, name));
      for (const line of css.split('\n')) {
        if (!line.includes('outline') && !line.includes('box-shadow')) continue;
        if (line.includes('var(--entei-focus-ring)')) paintedIn.add(name);
      }
    }
    expect([...paintedIn].sort()).toEqual([
      'player.css',
      'profile.css',
      'settings-shared.css',
      'settings.css',
      'timeline.css',
    ]);
  });
});
/**
 * The same guarantee, one layer down: a stylesheet (not a component) can paint
 * a focus ring with a Tailwind ARBITRARY-value utility — `focus-visible:shadow-[…]`
 * paints the box-shadow ring, and `focus-visible:border-<colour>` repaints the
 * border on focus. Both survive the component scan above because they are
 * written in CSS (`@apply`, or a hand-written utility in a co-located sheet).
 *
 * Scanned across every `.css` file under `src` — the styles directory AND
 * the co-located sheets, not just `src/styles` —
 * because the co-located component / module sheets are exactly where such a
 * utility would be copied in unnoticed. `focus-visible:border-transparent` is
 * deliberately legal: it REMOVES a border on focus, it never paints one.
 */
describe('no Tailwind arbitrary focus ring in any stylesheet', () => {
  const TAILWIND_FOCUS_SHADOW = /focus-visible:shadow-\[/;
  const TAILWIND_FOCUS_BORDER = /focus-visible:border-(?!transparent)/;

  it('the walk covers the co-located sheets too (sanity)', () => {
    const relativeFiles = cssFiles.map((file) => relative(srcDir, file).replaceAll('\\', '/'));
    expect(relativeFiles.length).toBeGreaterThan(10);
    expect(relativeFiles).toContain('styles/player.css');
    expect(relativeFiles.some((file) => !file.startsWith('styles/'))).toBe(true);
  });

  for (const [label, pattern] of [
    ['focus-visible:shadow-[…] ring', TAILWIND_FOCUS_SHADOW],
    ['focus-visible:border-<colour>', TAILWIND_FOCUS_BORDER],
  ] as const) {
    it(`no ${label} survives in any stylesheet under src`, () => {
      const offenders: string[] = [];
      for (const file of cssFiles) {
        const text = readFile(file);
        const match = text.match(pattern);
        if (!match) continue;
        const line = text.slice(0, match.index).split('\n').length;
        offenders.push(
          `${relative(srcDir, file).replaceAll('\\', '/')}:${line} → ${match[0]}`,
        );
      }
      expect(offenders).toEqual([]);
    });
  }
});
