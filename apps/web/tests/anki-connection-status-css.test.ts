/**
 * Anki connection status colour contract (unit, source-level).
 * ---------------------------------------------------------------------------
 * The status value ("Terhubung" / "Terputus") must be coloured from the
 * stylesheet, never from an inline style.
 *
 * An inline `style={{ color: 'oklch(...)' }}` is not a graceful degradation:
 * on Android WebViews older than Chrome 111 the whole declaration is a parse
 * error, so the property is dropped and the text falls back to the inherited
 * colour — white on the dark settings card, i.e. the live status looked dead.
 * A stylesheet rule can carry a hex FALLBACK declaration before the oklch one,
 * and that is exactly the ordering pinned below.
 *
 * Asserted against the shipped source because the behaviour is a CSS cascade
 * contract with no runtime seam to import.
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const readRepoFile = (relative: string): string =>
  fs.readFileSync(path.resolve(__dirname, '..', relative), 'utf-8');

const card = readRepoFile('src/components/settings/AnkiConnectionCard.tsx');
const settingsCss = readRepoFile('src/styles/settings.css');

/** Declaration body of `.entei-anki-connection-status-value[data-status=…]`. */
function statusRule(status: 'connected' | 'disconnected'): string {
  const start = settingsCss.indexOf(
    `.entei-anki-connection-status-value[data-status='${status}']`,
  );
  expect(start, `rule for data-status=${status}`).toBeGreaterThan(-1);
  const open = settingsCss.indexOf('{', start);
  const close = settingsCss.indexOf('}', open);
  expect(close).toBeGreaterThan(open);
  return settingsCss.slice(open, close);
}

describe('Anki connection status value colour', () => {
  it('the component keys colour off data-status, not an inline style', () => {
    expect(card).toContain(
      "data-status={connected ? 'connected' : 'disconnected'}",
    );
    expect(card).not.toMatch(/style=\{\{\s*color:/);
  });

  it.each([
    ['connected' as const, 'oklch(65% 0.17 145deg)'],
    ['disconnected' as const, 'oklch(60% 0.22 25deg)'],
  ])('%s keeps a hex fallback BEFORE the oklch declaration', (status, color) => {
    const body = statusRule(status);
    const hex = body.indexOf('color: #');
    const oklch = body.indexOf(`color: ${color}`);
    expect(hex).toBeGreaterThan(-1);
    // Source order is the fallback mechanism: the later declaration wins only
    // where oklch parses, and both must stay in this one rule.
    expect(oklch).toBeGreaterThan(hex);
  });
});
