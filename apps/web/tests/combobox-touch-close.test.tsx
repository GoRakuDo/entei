/**
 * Combobox / Select touch-close regression tests (integration).
 * ---------------------------------------------------------------------------
 * On a touch screen one tap is a `pointerdown` → `pointerup` → `click` gesture.
 * Radix overlays that dismiss on `pointerdown` outside race with the trailing
 * `click` of the SAME gesture:
 *
 * - `<SelectTrigger>` opens on `onClick` when `pointerType !== 'mouse'`, so the
 *   tap that closes the dropdown (`pointerdown` outside → dismiss) instantly
 *   RE-OPENS it (`click` → handleOpen) — the "open, open, open" loop that made
 *   a phone unable to close the dropdown.
 * - a non-modal `<Popover>` closed by a background tap leaks that `click` into
 *   whatever control sits UNDER it.
 *
 * These tests reproduce the real gesture (pointerdown `pointerType: 'touch'` →
 * pointerup → click) and assert the ghost click of the closing gesture is
 * swallowed while mouse and item selection are untouched.
 * ---------------------------------------------------------------------------
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'bun:test';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/player/ui/select';
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from '@/components/player/ui/popover';

beforeEach(() => {
  // Radix Select / Popover measure + position their content through these.
  global.ResizeObserver = vi.fn(function () {
    return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
  });
  Element.prototype.scrollIntoView = vi.fn();
  // jsdom has no pointer-capture API; Radix Select's trigger calls
  // `target.hasPointerCapture(...)` / `releasePointerCapture(...)` on every
  // pointerdown. Stub them as "never captured" so the real handler runs.
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Element.prototype.releasePointerCapture = vi.fn();
  Element.prototype.setPointerCapture = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** One real touch tap: pointerdown (touch) → pointerup (touch) → click. */
function touchTap(element: Element): void {
  act(() => {
    fireEvent.pointerDown(element, { pointerType: 'touch', button: 0 });
    fireEvent.pointerUp(element, { pointerType: 'touch', button: 0 });
    fireEvent.click(element, { detail: 1 });
  });
}

/** One mouse tap — pointerdown (mouse) drives the open, click is incidental. */
function mouseTap(element: Element): void {
  act(() => {
    fireEvent.pointerDown(element, { pointerType: 'mouse', button: 0 });
    fireEvent.pointerUp(element, { pointerType: 'mouse', button: 0 });
    fireEvent.click(element, { detail: 1 });
  });
}

/** Fire ONLY the trailing click of a gesture (no pointerdown first). */
function bareClick(element: Element): void {
  act(() => {
    fireEvent.click(element, { detail: 1 });
  });
}

/**
 * The overlay content mounts only after the opening render commits, and Radix's
 * `DismissableLayer` attaches its document `pointerdown` listener inside a
 * `setTimeout(0)`. Wait for the overlay to actually be up (and its outside
 * pointerdown listener registered) before simulating the closing tap.
 */
async function openOverlay(openAction: () => void, contentTestId: string): Promise<void> {
  openAction();
  await screen.findByTestId(contentTestId);
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function SelectHarness({ onValueChange }: { onValueChange?: (v: string) => void }) {
  const [value, setValue] = useState('');
  return (
    <div>
      <Select value={value} onValueChange={(v) => { setValue(v); onValueChange?.(v); }}>
        <SelectTrigger data-testid="select-trigger" aria-label="Theme shadow">
          <SelectValue placeholder="Pick" />
        </SelectTrigger>
        <SelectContent data-testid="select-content">
          <SelectItem value="auto">Auto</SelectItem>
          <SelectItem value="on">On</SelectItem>
          <SelectItem value="off">Off</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}

describe('Select — touch close loop (the reported bug)', () => {
  it('tapping the open trigger CLOSES it and it stays closed', async () => {
    render(<SelectHarness />);
    const trigger = screen.getByTestId('select-trigger');

    // 1st touch tap opens.
    await openOverlay(() => touchTap(trigger), 'select-content');
    expect(trigger).toHaveAttribute('data-state', 'open');

    // 2nd touch tap on the SAME trigger closes it — and the trailing click of
    // that very gesture must NOT re-open it (this is the loop).
    touchTap(trigger);
    expect(trigger).toHaveAttribute('data-state', 'closed');

    // 3rd touch tap opens again — the guard must not eat a NEW gesture.
    await openOverlay(() => touchTap(trigger), 'select-content');
    expect(trigger).toHaveAttribute('data-state', 'open');

    // 4th closes again, cleanly.
    touchTap(trigger);
    expect(trigger).toHaveAttribute('data-state', 'closed');
  });

  it('an immediate bare click after a touch-close does not re-open it', async () => {
    render(<SelectHarness />);
    const trigger = screen.getByTestId('select-trigger');
    await openOverlay(() => touchTap(trigger), 'select-content');
    expect(trigger).toHaveAttribute('data-state', 'open');

    // Close via pointerdown only (as a fast tap's dismiss), then the trailing
    // click arrives — still part of the same gesture.
    act(() => { fireEvent.pointerDown(trigger, { pointerType: 'touch', button: 0 }); });
    act(() => { fireEvent.pointerUp(trigger, { pointerType: 'touch', button: 0 }); });
    expect(trigger).toHaveAttribute('data-state', 'closed');
    bareClick(trigger);
    expect(trigger).toHaveAttribute('data-state', 'closed');
  });

  it('touch-selecting an item updates the value and closes', async () => {
    const onValueChange = vi.fn();
    render(<SelectHarness onValueChange={onValueChange} />);
    const trigger = screen.getByTestId('select-trigger');
    await openOverlay(() => touchTap(trigger), 'select-content');
    expect(trigger).toHaveAttribute('data-state', 'open');

    const item = screen.getByRole('option', { name: /on/i });
    touchTap(item);
    expect(onValueChange).toHaveBeenCalledWith('on');
    expect(trigger).toHaveAttribute('data-state', 'closed');
  });

  it('mouse open/close is unchanged (guard never arms for mouse)', async () => {
    render(<SelectHarness />);
    const trigger = screen.getByTestId('select-trigger');
    await openOverlay(() => mouseTap(trigger), 'select-content');
    expect(trigger).toHaveAttribute('data-state', 'open');
    mouseTap(trigger);
    expect(trigger).toHaveAttribute('data-state', 'closed');
  });

  it('a touch tap on a background control closes it WITHOUT clicking that control', async () => {
    const onBackground = vi.fn();
    render(
      <div>
        <button type="button" data-testid="background" onClick={onBackground}>
          Background
        </button>
        <SelectHarness />
      </div>,
    );
    const trigger = screen.getByTestId('select-trigger');
    await openOverlay(() => touchTap(trigger), 'select-content');
    expect(trigger).toHaveAttribute('data-state', 'open');

    // Tapping the background closes the dropdown; the ghost click of that same
    // gesture must not land on the background button.
    touchTap(screen.getByTestId('background'));
    expect(trigger).toHaveAttribute('data-state', 'closed');
    expect(onBackground).not.toHaveBeenCalled();

    // The NEXT, fresh tap on the background clicks normally.
    mouseTap(screen.getByTestId('background'));
    expect(onBackground).toHaveBeenCalledTimes(1);
  });
});

/** Non-modal Popover combobox — PopoverAnchor + input + chevron PopoverTrigger
 *  (the MarkerCombobox shape). */
function PopoverHarness({ id }: { id: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <div data-testid={`${id}-anchor`}>
          <input
            type="text"
            data-testid={`${id}-input`}
            aria-label={`${id} input`}
            value=""
            onChange={() => {}}
          />
          <PopoverTrigger type="button" data-testid={`${id}-trigger`} aria-label={`${id} toggle`}>
            ▾
          </PopoverTrigger>
        </div>
      </PopoverAnchor>
      <PopoverContent data-testid={`${id}-content`}>
        <div role="listbox" aria-label={`${id} list`}>
          <button type="button" role="option" data-testid={`${id}-opt`}>
            Marker A
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function popoverState(id: string): 'open' | 'closed' {
  const trigger = screen.getByTestId(`${id}-trigger`);
  return trigger.getAttribute('data-state') === 'open' ? 'open' : 'closed';
}

/**
 * A NON-MODAL popover is structurally different from a Select: Radix closes it
 * with `deferPointerDownOutside: true` (it uses the outside gesture's trailing
 * `click` to dismiss) and already `preventDefault()`s a re-tap on the trigger via
 * `onInteractOutside`. So the Select "open-open-open" loop does NOT occur here —
 * a touch re-tap on the trigger closes cleanly. These tests pin that contract so
 * a future change can't silently introduce the loop.
 */
describe('Popover (non-modal) — touch close', () => {
  it('LanguageCombobox shape: trigger tap open → re-tap close → re-tap open (no loop)', async () => {
    render(<PopoverHarness id="lang" />);
    const trigger = screen.getByTestId('lang-trigger');

    await openOverlay(() => touchTap(trigger), 'lang-content');
    expect(popoverState('lang')).toBe('open');

    touchTap(trigger);
    expect(popoverState('lang')).toBe('closed');

    await openOverlay(() => touchTap(trigger), 'lang-content');
    expect(popoverState('lang')).toBe('open');

    touchTap(trigger);
    expect(popoverState('lang')).toBe('closed');
  });

  it('touch-tapping the anchor input while open closes it and does not loop', async () => {
    render(<PopoverHarness id="lang" />);
    const trigger = screen.getByTestId('lang-trigger');
    await openOverlay(() => touchTap(trigger), 'lang-content');
    expect(popoverState('lang')).toBe('open');

    // Tapping the input (outside the content panel) dismisses.
    touchTap(screen.getByTestId('lang-input'));
    expect(popoverState('lang')).toBe('closed');

    // A fresh tap on the trigger opens it again.
    await openOverlay(() => touchTap(trigger), 'lang-content');
    expect(popoverState('lang')).toBe('open');
  });

  it('a touch tap on a background control closes it', async () => {
    render(
      <div>
        <button type="button" data-testid="bg">BG</button>
        <PopoverHarness id="marker" />
      </div>,
    );
    await openOverlay(() => touchTap(screen.getByTestId('marker-trigger')), 'marker-content');
    expect(popoverState('marker')).toBe('open');

    touchTap(screen.getByTestId('bg'));
    expect(popoverState('marker')).toBe('closed');
  });

  it('mouse open/close is unchanged', async () => {
    render(<PopoverHarness id="lang" />);
    const trigger = screen.getByTestId('lang-trigger');
    await openOverlay(() => mouseTap(trigger), 'lang-content');
    expect(popoverState('lang')).toBe('open');
    mouseTap(trigger);
    expect(popoverState('lang')).toBe('closed');
  });
});
