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
 *   2. A successful `show()` is reported to Rust (`mark_window_shown`) so the
 *      startup watchdog knows the window really came on screen. This IPC call
 *      is a `core:window:allow-show` PLUGIN call's sibling: Rust never sees the
 *      `show()` result itself, so without this report a user who hid the
 *      window inside the watchdog's 3s window could get it re-shown.
 *   3. A failed `show()` is written to the trace journal
 *      (`app/window_show_failed`) instead of being swallowed; a failed latch
 *      report is journaled as `app/window_mark_shown_failed` and ignored (the
 *      watchdog still falls back to observing `is_visible()`).
 *   4. `lib.rs` also calls `show()` from its app-level `on_page_load`
 *      (`PageLoadEvent::Finished`) — already-visible is a harmless no-op.
 *   5. `lib.rs` runs a 3s watchdog, but ONLY while the window has never been
 *      shown (`WINDOW_EVER_SHOWN` is `false`). That flag latches as soon as any
 *      `show()` succeeds (`on_page_load`), the frontend reports one (layer 2),
 *      or the watchdog observes the window visible — so a window the USER hid
 *      inside the 3s window is left hidden; the watchdog never overrides an
 *      explicit hide. It still forces the window on screen when the reveal
 *      never landed at all (fail-closed). A failed `show()` there is written to
 *      the same trace event this module uses (`app/window_show_failed`).
 *
 * Outside Tauri (browser build) this is a no-op.
 */
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { isTauri } from '@/features/player/tauri-bridge';
import { trace } from '@/features/trace/trace-logger';

/** The 200ms fallback wins only when rAF never fires (hidden/suspended WebView). */
const REVEAL_FALLBACK_MS = 200;

/** Once-guard: several call sites may request the reveal, it happens once. */
let revealRequested = false;

/**
 * Report a successful `show()` to Rust so it latches `WINDOW_EVER_SHOWN`.
 *
 * `getCurrentWindow().show()` is a `core:window:allow-show` plugin command, so
 * the app crate never sees whether it worked. Rust's `mark_window_shown`
 * command is that missing signal: with it, a user hiding the window inside the
 * 3s watchdog window keeps it hidden even when the page-load `show()` failed.
 * The report is best-effort — a failure is journaled and ignored, because the
 * reveal itself already succeeded.
 */
function reportShown(reason: 'raf' | 'timeout'): void {
  void invoke('mark_window_shown').catch((error: unknown) => {
    trace('app', 'window_mark_shown_failed', {
      reason,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

function showWindow(reason: 'raf' | 'timeout'): void {
  void getCurrentWindow()
    .show()
    .then(
      () => reportShown(reason),
      (error: unknown) => {
        trace('app', 'window_show_failed', {
          reason,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
}

/**
 * Test seam: forget the once-guard so `tests/window-reveal-latch.test.ts` can
 * exercise each reveal outcome against the same module instance. Never called
 * by app code.
 */
export function resetRevealStateForTests(): void {
  revealRequested = false;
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
