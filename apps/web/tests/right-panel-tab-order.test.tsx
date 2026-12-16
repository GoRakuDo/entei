/**
 * RightPanel panel switcher — the dropdown lists the ACTIVE tab FIRST.
 * ---------------------------------------------------------------------------
 * Why: `SelectContent` uses Radix `item-aligned` placement, which pins the
 * SELECTED item onto the trigger. While the list had a fixed order, selecting
 * the second entry ("Context") made the popup unfold upwards, over the window
 * title bar and its close button. Reordering the items so the active one is
 * always first keeps the popup below the trigger.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'bun:test';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { RightPanel } from '@/components/player/RightPanel';
import { en } from '@i18n/locales/en';

const dict = en.playerUI;

function panelEl() {
  return (
    <RightPanel
      visible
      dict={dict}
      cues={[]}
      activeCueId={null}
      onCueClick={vi.fn()}
      onSubtitleSelect={vi.fn()}
      subtitleAccept=".vtt,.srt"
    />
  );
}

/** Labels of the dropdown options in DOM order (the order the popup renders). */
function optionLabels(): string[] {
  return screen
    .getAllByRole('option')
    .map((option) => (option.textContent ?? '').trim());
}

async function openPanelMenu() {
  fireEvent.click(screen.getByRole('combobox', { name: /Panel/i }));
  return screen.findAllByRole('option');
}

beforeEach(() => {
  // Radix Select scrolls items into view and captures the pointer; jsdom
  // implements neither.
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Element.prototype.releasePointerCapture = vi.fn();
  Element.prototype.setPointerCapture = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('RightPanel panel switcher ordering', () => {
  it('lists Captions first while captions is the active tab', async () => {
    render(panelEl());
    await openPanelMenu();
    expect(optionLabels()).toEqual([
      dict.rightPanelTabCaptions,
      dict.contextTabLabel,
    ]);
  });

  it('lists Context first after switching to the context tab', async () => {
    render(panelEl());
    await openPanelMenu();

    // Select the second entry the way Radix does it for a touch/pen press
    // (its `pointerTypeRef` starts as "touch", so a click selects the item).
    const contextOption = screen.getByRole('option', {
      name: new RegExp(dict.contextTabLabel, 'i'),
    });
    fireEvent.click(contextOption);

    // The trigger now shows Context and the menu order has flipped.
    expect(
      screen.getByRole('combobox', { name: /Panel/i }).textContent,
    ).toBe(dict.contextTabLabel);

    await openPanelMenu();
    expect(optionLabels()).toEqual([
      dict.contextTabLabel,
      dict.rightPanelTabCaptions,
    ]);
  });
});