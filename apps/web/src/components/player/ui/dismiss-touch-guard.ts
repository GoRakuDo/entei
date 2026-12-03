/**
 * Touch-dismiss ghost-click guard (Select's touch-close loop).
 * ---------------------------------------------------------------------------
 * Radix `<Select>` dismisses the moment a `pointerdown` lands outside its content
 * (`deferPointerDownOutside` is false), but `<SelectTrigger>` OPENS on `onClick`
 * whenever `pointerType !== 'mouse'`. On a touch screen one tap is a
 * `pointerdown` → `pointerup` → `click` gesture, so the tap that CLOSES the
 * dropdown trails a `click` that instantly RE-OPENS it — the "open, open, open"
 * loop that makes a phone unable to close the dropdown. The same trailing click
 * can also leak into a control UNDER the overlay.
 *
 * The fix arms a ONE-SHOT `click` suppressor the instant a touch/pen
 * `pointerdown` outside is observed. Only the very next `click` is swallowed, so
 * the same gesture can never do double duty. Mouse (`pointerType === 'mouse'`)
 * is never armed — desktop is unaffected.
 *
 * This is deliberately a SELECT-only helper. A non-modal `<Popover>` dismisses
 * with `deferPointerDownOutside: true` — it NEEDS the trailing click to close —
 * so suppressing it here would break the popover's own dismissal (and a popover
 * trigger re-tap is already closed cleanly by Radix's `onInteractOutside`).
 *
 * The guard always disarms itself (belt and braces, so a gesture that never
 * produces a `click` can never eat a LATER tap):
 *   - after the first `click` (captured, prevented, then removed), or
 *   - on the next `pointerdown` / `pointercancel`, or
 *   - after a short timer (800ms ≫ any real finger-to-click latency).
 *
 * Item selection is untouched: an item lives INSIDE the overlay, so its taps
 * never reach `onPointerDownOutside` and never arm the guard.
 *
 * No React lifetime is needed: every guard self-disarms via `once` + the
 * pointerdown/pointercancel listeners + the timer, so an armed guard can never
 * outlive the gesture that created it.
 */

/** A 800ms ceiling: far longer than any real pointerup→click gap, far shorter
 *  than a second deliberate tap, so the timer is the backstop, not the mechanism. */
const GHOST_CLICK_WINDOW_MS = 800;

/**
 * Arm the one-shot ghost-click suppressor for the tap currently in flight.
 * Safe to call when no guard is armed; never double-arms.
 *
 * @returns true when a NEW guard was armed (i.e. this is a touch/pen gesture
 *   the caller may want to treat as "already handled"), false when a guard was
 *   already in flight or the dismissal was prevented.
 */
export function armTouchDismissGhostClickGuard(): boolean {
  const doc = document;
  if ((doc as Document & { __enteiTouchDismissGuardArmed?: boolean })
    .__enteiTouchDismissGuardArmed) {
    return false;
  }
  (doc as Document & { __enteiTouchDismissGuardArmed?: boolean })
    .__enteiTouchDismissGuardArmed = true;

  const swallowGhostClick = (event: MouseEvent): void => {
    disarmTouchDismissGhostClickGuard();
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  };
  // Capture at the document so the swallow happens BEFORE the click reaches any
  // control (a Select trigger, a background button) — bubbling would be too late.
  doc.addEventListener('click', swallowGhostClick, { capture: true, once: true });

  const disarm = (): void => disarmTouchDismissGhostClickGuard();
  doc.addEventListener('pointerdown', disarm, { capture: true, once: true });
  doc.addEventListener('pointercancel', disarm, { capture: true, once: true });
  const timerId = window.setTimeout(disarm, GHOST_CLICK_WINDOW_MS);

  return true;

  function disarmTouchDismissGhostClickGuard(): void {
    (doc as Document & { __enteiTouchDismissGuardArmed?: boolean })
      .__enteiTouchDismissGuardArmed = false;
    doc.removeEventListener('click', swallowGhostClick, { capture: true });
    doc.removeEventListener('pointerdown', disarm, { capture: true });
    doc.removeEventListener('pointercancel', disarm, { capture: true });
    window.clearTimeout(timerId);
  }
}
