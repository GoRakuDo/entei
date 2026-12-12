/**
 * reveal-window — bring the main Tauri window on screen after its first paint.
 * ---------------------------------------------------------------------------
 * `src-tauri/src/lib.rs` builds the main window with `.visible(false)` so the
 * user never sees an unpainted white/black frame. Something has to call
 * `show()` afterwards, and that "something" must survive a WebView that is not
 * painting: a hidden window's WebView can have `requestAnimationFrame`
 * suspended or throttled, so an rAF-only reveal can hang forever and the app
 * would never appear.
 *
 * Defence in depth (each layer is independent):
 *   1. This module races two rAFs against a 200ms timer — whichever lands
 *      first calls `show()`, and a once-guard keeps it to a single call.
 *   2. A failed `show()` is written to the trace journal
 *      (`app/window_show_failed`) instead of being swallowed.
 *   3. `lib.rs` also calls `show()` from its app-level `on_page_load`
 *      (`PageLoadEvent::Finished`) — already-visible is a harmless no-op.
 *   4. `lib.rs` runs a 3s watchdog, but ONLY while the window has never been
 *      shown (`WINDOW_EVER_SHOWN` is `false`). That flag latches as soon as any
 *      `show()` succeeds (`on_page_load`) or the watchdog observes the window
 *      visible, so a window the USER hid inside the 3s window is left hidden —
 *      the watchdog never overrides an explicit hide. It still forces the
 *      window on screen when the reveal never landed at all (fail-closed).
 *      A failed `show()` there is written to the same trace event this module
 *      uses (`app/window_show_failed`).
 *
 * Outside Tauri (browser build) this is a no-op.
 */
import { getCurrentWindow } from '@tauri-apps/api/window';
import { isTauri } from '@/features/player/tauri-bridge';
import { trace } from '@/features/trace/trace-logger';

/** The 200ms fallback wins only when rAF never fires (hidden/suspended WebView). */
const REVEAL_FALLBACK_MS = 200;

/** Once-guard: several call sites may request the reveal, it happens once. */
let revealRequested = false;

function showWindow(reason: 'raf' | 'timeout'): void {
  void getCurrentWindow()
    .show()
    .catch((error: unknown) => {
      trace('app', 'window_show_failed', {
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
    });
}

/**
 * Reveal the main window as soon as the first frame is presented, or after
 * `REVEAL_FALLBACK_MS`, whichever comes first. Safe to call more than once.
 */
export function revealWindowAfterFirstPaint(): void {
  if (revealRequested || !isTauri()) return;
  revealRequested = true;

  let revealed = false;
  const reveal = (reason: 'raf' | 'timeout'): void => {
    if (revealed) return;
    revealed = true;
    showWindow(reason);
  };

  requestAnimationFrame(() => {
    requestAnimationFrame(() => reveal('raf'));
  });
  // Fallback: a hidden WebView may never deliver an animation frame at all.
  setTimeout(() => reveal('timeout'), REVEAL_FALLBACK_MS);
}
