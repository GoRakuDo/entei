/**
 * tokens.css palette stays OKLCH-only (PROJECT_RULES #1621).
 * ---------------------------------------------------------------------------
 * Every colour Entei ships must be expressed in the OKLCH colour space. A
 * token that sneaks in a legacy notation — `lab(55 3 -30 / 1)` was the one
 * that got through — is invisible in a rendered screenshot (it looks like the
 * intended colour) but breaks the palette contract: `lab()` has no hue/chroma
 * model to tune, and it cannot be re-mapped to `oklch()` in one place when the
 * palette shifts.
 *
 * What is allowed in a token value:
 *   - `oklch(...)` itself,
 *   - a reference to another token (`var(...)`),
 *   - non-colour geometry/motion functions (`clamp()`, `calc()`, `env()`,
 *     `cubic-bezier()`, `drop-shadow()` — the gold glow wraps a token).
 * What is NOT allowed: any other colour function (lab/lch/rgb/hsl/hwb/
 * color-mix/light-dark/device-cmyk/color) or a hex literal.
 *
 * Source-level pin only: pixel appearance is verified in the rendered browser.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const tokensCss = readFileSync(
  resolve(process.cwd(), 'src/styles/tokens.css'),
  'utf8',
);

interface Declaration {
  name: string;
  value: string;
  line: number;
}

/** Every `--entei-*: <value>;` declaration, comments included in the file. */
function declarations(css: string): Declaration[] {
  const out: Declaration[] = [];
  for (const match of css.matchAll(/(--entei-[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    const name = match[1] ?? '';
    const value = (match[2] ?? '').trim();
    const line = css.slice(0, match.index).split('\n').length;
    out.push({ name, value, line });
  }
  return out;
}

/**
 * A colour function outside the OKLCH family, or a hex literal. `oklch(` never
 * matches (`oklch` is not in the alternation), and neither does an identifier
 * that merely ends in one of the names.
 */
const NON_OKLCH_COLOUR =
  /(?:^|[^\w-])(?:lab|lch|rgb|rgba|hsl|hsla|hwb|color|color-mix|device-cmyk|light-dark)\(|#[0-9a-fA-F]{3,8}(?![0-9a-zA-Z])/;

const all = declarations(tokensCss);

describe('tokens.css colours are OKLCH only (rule #1621)', () => {
  it('the scan actually reads the palette (sanity)', () => {
    expect(all.length).toBeGreaterThan(40);
    expect(all.some((d) => d.value.startsWith('oklch('))).toBe(true);
    expect(all.some((d) => d.value.startsWith('var('))).toBe(true);
  });

  it('no token value uses lab / lch / rgb / hsl / hex or a colour mix', () => {
    const offenders = all
      .filter((d) => NON_OKLCH_COLOUR.test(d.value))
      .map((d) => `tokens.css:${d.line} → ${d.name}: ${d.value}`);
    expect(offenders).toEqual([]);
  });

  it('the muted text token is an OKLCH colour, not the legacy lab() one', () => {
    const muted = all.find((d) => d.name === '--entei-text-muted');
    expect(muted, '--entei-text-muted declared').toBeDefined();
    expect(muted?.value).toMatch(
      /^oklch\(\d+(?:\.\d+)?% 0\.\d+ \d+(?:\.\d+)?deg\)$/,
    );
  });

  it('the settings nav width token exists for both panes to share', () => {
    const navWidth = all.find((d) => d.name === '--entei-settings-nav-width');
    expect(navWidth?.value).toBe('18rem');
  });
});
