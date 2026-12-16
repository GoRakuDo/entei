/**
 * Player-frame overlay speed menu contract (portrait AND landscape).
 * ---------------------------------------------------------------------------
 * Tapping the Gauge button must swap the WHOLE video frame for the speed
 * layer: the controls layer (title bar, icons, seek bar, transport / CC /
 * fullscreen) is hidden completely, and the speed area covers the frame with
 * only Kecepatan / Mode Pemutaran / Tutup. These tests pin the contract:
 *   1. the controls layer is display:none while --speed is active;
 *   2. the opaque speed area fills the frame (inset 0 + var(--entei-bg));
 *   3. the sheet is centred at a bounded reading width with a bounded block gap;
 *   4. there is no Dialog (.entei-rate-dialog) surface any more;
 *   5. the old bad hacks (340px frame growth, 72px/96px control-avoiding
 *      padding) never come back.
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

describe('speed layer CSS contract', () => {
  it('hides the whole controls layer while the speed view is active', () => {
    const decls = ruleDecls(
      flatCss,
      '.entei-player-surface--speed .entei-controls-layer',
    );
    expect(decls).not.toBeNull();
    expect(decls).toContain('display: none');
  });

  it('covers the player frame with the opaque speed area', () => {
    const decls = ruleDecls(flatCss, '.entei-speed-area');
    expect(decls).not.toBeNull();
    expect(decls).toContain('position: absolute');
    expect(decls).toContain('inset: 0');
    expect(decls).toContain('background-color: var(--entei-bg)');
  });

  it('centres the rate sheet at a bounded width inside the frame overlay', () => {
    const decls = ruleDecls(flatCss, '.entei-speed-area .entei-rate-sheet');
    expect(decls).not.toBeNull();
    expect(decls).toContain('max-width: 520px');
    expect(decls).toContain('width: min(100%, 520px)');
    expect(decls).toContain('margin-inline: auto');
  });

  it('centres the three sheet blocks with a bounded gap that scales with the frame height', () => {
    const area = ruleDecls(flatCss, '.entei-speed-area');
    expect(area).toContain('container-type: size');
    const sheet = ruleDecls(flatCss, '.entei-speed-area .entei-rate-sheet');
    expect(sheet).toContain('height: 100%');
    expect(sheet).toContain('justify-content: center');
    // The block gap stays bounded instead of being stretched across the frame
    // (space-between blew the 88px blanks into the landscape layout).
    expect(sheet).not.toContain('space-between');
    expect(sheet).toMatch(/gap: clamp\([^;]*cqh[^;]*\)/);
    const slider = ruleDecls(
      flatCss,
      '.entei-speed-area .entei-rate-slider, .entei-speed-area .entei-play-mode-slider',
    );
    expect(slider).toContain('cqh');
  });

  it('has no Dialog/modal rate surface (.entei-rate-dialog removed)', () => {
    expect(flatCss).not.toContain('.entei-rate-dialog');
  });

  it('keeps the old frame-growth and control-avoiding padding hacks removed', () => {
    expect(flatCss).not.toContain('height: 340px');
    expect(
      ruleDecls(flatCss, '.entei-player-surface--speed .entei-player-video-wrapper'),
    ).toBeNull();
    const decls = ruleDecls(flatCss, '.entei-speed-area');
    expect(decls).not.toContain('72px');
    expect(decls).not.toContain('96px');
  });
});
