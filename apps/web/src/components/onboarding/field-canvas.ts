/**
 * field-canvas — ownership/visibility rules for OnboardingFieldBackground.
 * ---------------------------------------------------------------------------
 * The wave field's inline script is not unit-testable directly, so the
 * decisions it makes about WHICH canvas to animate and WHEN to stop live here
 * as pure DOM helpers:
 *
 *   - page canvases: every `canvas.entei-onboarding-field` that is rendered
 *     and NOT inside the boot cover (`[data-entei-boot]`, which owns its own);
 *   - boot-cover canvas: only the cover's own canvas;
 *   - live loop guard: a canvas detached from the document stops its rAF loop.
 */
export const BOOT_COVER_SELECTOR = '[data-entei-boot]';
export const FIELD_CANVAS_SELECTOR = 'canvas.entei-onboarding-field';

/** True when the canvas belongs to the boot cover (not the page). */
export function isCoverFieldCanvas(canvas: Element): boolean {
  return canvas.closest(BOOT_COVER_SELECTOR) !== null;
}

/** True when the canvas is actually rendered (no `hidden`/`display:none`). */
export function isRenderedCanvas(canvas: Element): boolean {
  if (canvas.closest('[hidden]')) return false;
  if (typeof getComputedStyle !== 'function') return true;
  let style: CSSStyleDeclaration | null = null;
  try {
    style = getComputedStyle(canvas);
  } catch {
    style = null;
  }
  if (!style) return true;
  return style.display !== 'none' && style.visibility !== 'hidden';
}

/** Page-owned field canvases (boot-cover and hidden canvases excluded). */
export function selectPageFieldCanvases(root: ParentNode): HTMLCanvasElement[] {
  return Array.from(
    root.querySelectorAll<HTMLCanvasElement>(FIELD_CANVAS_SELECTOR),
  ).filter((canvas) => !isCoverFieldCanvas(canvas) && isRenderedCanvas(canvas));
}

/** Boot-cover-owned field canvases (rendered only). */
export function selectBootFieldCanvases(root: ParentNode): HTMLCanvasElement[] {
  return Array.from(
    root.querySelectorAll<HTMLCanvasElement>(
      `${BOOT_COVER_SELECTOR} ${FIELD_CANVAS_SELECTOR}`,
    ),
  ).filter(isRenderedCanvas);
}

/** Live-loop guard: a canvas removed from the DOM must stop its animation. */
export function shouldKeepFieldLoop(canvas: Element): boolean {
  return canvas.isConnected;
}
