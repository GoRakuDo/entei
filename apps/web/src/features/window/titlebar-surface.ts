/**
 * titlebar-surface — pure classification of the surface the Entei title bar is
 * running on, and whether the native caption strip therefore consumes layout
 * space.
 * ---------------------------------------------------------------------------
 * `--entei-titlebar-offset` (styles/tokens.css) is the vertical space page
 * chrome has to leave free for the title bar / native − □ × strip:
 *
 *   browser  → 0            (no title bar at all: `.entei-titlebar` is hidden)
 *   desktop  → 36px         (Tauri on Windows/macOS/Linux, at ANY width: the
 *                            native caption buttons live in the window frame
 *                            even when the Entei bar itself is hidden below the
 *                            768px breakpoint)
 *   android  → 0            (Android Tauri has no caption strip and no Entei
 *                            title bar — `data-tauri` is set there too, so a
 *                            width-independent 36px offset used to leave a
 *                            dead band at the top of every page)
 *
 * The runtime marker is written onto `<html>` by `TitleBar.astro`
 * (`data-tauri-desktop`), and the offset CSS keys off that attribute only.
 */
export type TitlebarSurface = 'browser' | 'desktop' | 'android';

/**
 * Classify the surface from the two runtime facts available in the webview.
 * Tauri v2 injects no platform field, so the user agent is the only signal
 * that separates desktop from Android.
 */
export function classifyTitlebarSurface(
  isTauri: boolean,
  userAgent: string,
): TitlebarSurface {
  if (!isTauri) return 'browser';
  return /android/i.test(userAgent) ? 'android' : 'desktop';
}

/** True when page chrome must reserve `--entei-titlebar-height` at the top. */
export function reservesTitlebarOffset(surface: TitlebarSurface): boolean {
  return surface === 'desktop';
}
