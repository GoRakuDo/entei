/**
 * Title bar surface classification + offset contract.
 * ---------------------------------------------------------------------------
 * `--entei-titlebar-offset` decides how much vertical space page chrome leaves
 * for the native caption strip. Android Tauri also sets `data-tauri` (it is
 * Tauri), so keying the offset off `data-tauri` alone left a dead 36px band at
 * the top of every page on a phone. The contract pinned here:
 *
 *   - browser → no offset, no markers
 *   - desktop Tauri → offset reserved, at ANY width (Windows keeps the native
 *     − □ × even below the 768px breakpoint where the Entei bar is hidden)
 *   - Android Tauri → no offset
 *
 * Pixel appearance is verified in the rendered app; this test only pins the
 * classification and the CSS selector it feeds.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  classifyTitlebarSurface,
  reservesTitlebarOffset,
} from '../src/features/window/titlebar-surface';

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';
const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Mobile Safari/537.36';

describe('classifyTitlebarSurface', () => {
  it('treats a non-Tauri page as the browser', () => {
    expect(classifyTitlebarSurface(false, DESKTOP_UA)).toBe('browser');
    expect(classifyTitlebarSurface(false, ANDROID_UA)).toBe('browser');
  });

  it('treats desktop Tauri as desktop', () => {
    expect(classifyTitlebarSurface(true, DESKTOP_UA)).toBe('desktop');
  });

  it('treats Android Tauri as android (it also carries __TAURI_INTERNALS__)', () => {
    expect(classifyTitlebarSurface(true, ANDROID_UA)).toBe('android');
  });
});

describe('reservesTitlebarOffset', () => {
  it('reserves the title-bar height on desktop only', () => {
    expect(reservesTitlebarOffset('desktop')).toBe(true);
    expect(reservesTitlebarOffset('android')).toBe(false);
    expect(reservesTitlebarOffset('browser')).toBe(false);
  });
});

describe('offset CSS contract', () => {
  const titlebarAstro = readFileSync(
    resolve(process.cwd(), 'src/components/layout/TitleBar.astro'),
    'utf8',
  );
  const tokens = readFileSync(
    resolve(process.cwd(), 'src/styles/tokens.css'),
    'utf8',
  );

  it('keys the offset off data-tauri-desktop, never plain data-tauri', () => {
    expect(titlebarAstro).toContain("[data-tauri-desktop='true']");
    expect(titlebarAstro).not.toContain("[data-tauri='true']");
  });

  it('defaults the offset to 0 because an undefined custom property voids the declaration', () => {
    expect(tokens).toMatch(/--entei-titlebar-offset:\s*0px/);
  });

  it('defines every title-bar token the component consumes', () => {
    for (const token of [
      '--entei-titlebar-gap',
      '--entei-titlebar-inset',
      '--entei-titlebar-padding-inline',
      '--entei-titlebar-btn-width',
      '--entei-titlebar-btn-height',
      '--entei-titlebar-logo-size',
      '--entei-titlebar-divider-height',
      '--entei-titlebar-caption-reserve',
      '--entei-titlebar-nav-min-width',
      '--entei-titlebar-glyph',
      '--entei-titlebar-glyph-gap',
    ]) {
      expect(tokens).toContain(`${token}:`);
    }
  });
});
