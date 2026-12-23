/**
 * OnboardingFieldBackground canvas ownership/visibility helpers.
 * ---------------------------------------------------------------------------
 * Covers the SPA-loop-leak guard: the boot cover owns its own canvas (the page
 * init must skip it), hidden canvases are never started, and a canvas that
 * leaves the document reports that its loop must stop.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  isCoverFieldCanvas,
  isRenderedCanvas,
  selectBootFieldCanvases,
  selectPageFieldCanvases,
  shouldKeepFieldLoop,
} from '@/components/onboarding/field-canvas';

afterEach(() => {
  document.body.innerHTML = '';
});

const canvas = (attrs = ''): HTMLCanvasElement => {
  const el = document.createElement('canvas');
  el.className = 'entei-onboarding-field';
  if (attrs) el.setAttribute('data-test', attrs);
  return el;
};

describe('field canvas selection', () => {
  it('keeps the boot cover canvas out of the page canvas list', () => {
    const cover = document.createElement('div');
    cover.setAttribute('data-entei-boot', '');
    const coverCanvas = canvas('boot');
    cover.appendChild(coverCanvas);
    const pageCanvas = canvas('page');
    document.body.append(cover, pageCanvas);

    expect(isCoverFieldCanvas(coverCanvas)).toBe(true);
    expect(isCoverFieldCanvas(pageCanvas)).toBe(false);
    expect(selectPageFieldCanvases(document)).toEqual([pageCanvas]);
    expect(selectBootFieldCanvases(document)).toEqual([coverCanvas]);
  });

  it('skips hidden canvases (hidden attribute or display:none)', () => {
    const visible = canvas('visible');
    const hiddenAttr = canvas('hidden-attr');
    hiddenAttr.setAttribute('hidden', '');
    const displayNone = canvas('display-none');
    displayNone.style.display = 'none';
    document.body.append(visible, hiddenAttr, displayNone);

    expect(isRenderedCanvas(visible)).toBe(true);
    expect(isRenderedCanvas(hiddenAttr)).toBe(false);
    expect(isRenderedCanvas(displayNone)).toBe(false);
    expect(selectPageFieldCanvases(document)).toEqual([visible]);
  });
});

describe('shouldKeepFieldLoop', () => {
  it('is true while connected and false once detached', () => {
    const el = canvas();
    document.body.appendChild(el);
    expect(shouldKeepFieldLoop(el)).toBe(true);
    el.remove();
    expect(shouldKeepFieldLoop(el)).toBe(false);
  });
});

describe('OnboardingFieldBackground wiring', () => {
  it('uses the shared helpers for selection and the detached-canvas stop', () => {
    const source = readFileSync(
      resolve(
        process.cwd(),
        'src/components/onboarding/OnboardingFieldBackground.astro',
      ),
      'utf8',
    );
    expect(source).toContain('selectPageFieldCanvases(document)');
    expect(source).toContain('selectBootFieldCanvases(document)');
    expect(source).toContain('if (!shouldKeepFieldLoop(activeCanvas))');
  });
});
