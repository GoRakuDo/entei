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
 * (`data-tauri-desktop`), and both the offset CSS and the bar's own visibility
 * key off that attribute only.
 *
 * Classification FAILS CLOSED: desktop is an explicit allow-list (the three
 * platforms that really draw a native caption strip), and anything the UA does
 * not positively identify as one of them is treated as `android` — the zero
 * offset, no bar state. An unknown UA used to fall into `desktop`, which
 * resurrects the 36px dead band / overlapping bar the moment a Tauri build
 * ships a UA string the regex misses.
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
  // Android/iOS UAs contain "Linux" (and "Mac OS X" in the iPadOS fake), so
  // the mobile check must come first; the desktop check is the allow-list.
  if (/android|iphone|ipad|ipod/i.test(userAgent)) return 'android';
  if (/windows|macintosh|mac os x|linux/i.test(userAgent)) return 'desktop';
  return 'android';
}

/** True when page chrome must reserve `--entei-titlebar-height` at the top. */
export function reservesTitlebarOffset(surface: TitlebarSurface): boolean {
  return surface === 'desktop';
}

/**
 * True when the `.entei-titlebar` element itself is allowed to render (>=768px
 * only, per CSS). Publishing the bar without reserving its offset — or
 * reserving the offset without the bar — is what produced both the Android dead
 * band and the Android overlap, so visibility and offset are derived from the
 * same predicate.
 */
export function showsTitlebar(surface: TitlebarSurface): boolean {
  return reservesTitlebarOffset(surface);
}
