import { describe, expect, it, vi, beforeEach, afterEach } from 'bun:test';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { RightPanel } from '@/components/player/RightPanel';
import { en } from '@i18n/locales/en';

const dict = en.playerUI;

type Overrides = {
  onSyncSubtitle?: () => void;
  onOpenJimakuSearch?: () => void;
  canSyncSubtitle?: boolean;
  isSyncingSubtitle?: boolean;
  hideSyncSubtitle?: boolean;
  visible?: boolean;
};

function panelEl(overrides: Overrides = {}) {
  return (
    <RightPanel
      visible={overrides.visible ?? true}
      dict={dict}
      cues={[]}
      activeCueId={null}
      onCueClick={vi.fn()}
      onSubtitleSelect={vi.fn()}
      subtitleAccept=".vtt,.srt"
      onSyncSubtitle={overrides.onSyncSubtitle}
      onOpenJimakuSearch={overrides.onOpenJimakuSearch}
      canSyncSubtitle={overrides.canSyncSubtitle}
      isSyncingSubtitle={overrides.isSyncingSubtitle}
      hideSyncSubtitle={overrides.hideSyncSubtitle}
    />
  );
}

function renderPanel(overrides: Overrides = {}) {
  return render(panelEl(overrides));
}

/** The panel switcher is a shadcn Select; both action buttons live inside its
 *  dropdown, so every assertion about them starts by opening the menu. */
async function openPanelMenu() {
  fireEvent.click(screen.getByRole('combobox', { name: /Panel/i }));
  await screen.findByRole('option', { name: new RegExp(dict.rightPanelTabCaptions, 'i') });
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

describe('RightPanel panel switcher', () => {
  it('shows ONLY the border-free trigger while the menu is closed', () => {
    renderPanel({ canSyncSubtitle: true });
    const trigger = screen.getByRole('combobox', { name: /Panel/i });
    // No action button is mounted outside the dropdown any more.
    expect(
      screen.queryByRole('button', { name: dict.subtitleSyncButtonLabel }),
    ).toBeNull();
    expect(trigger.textContent).toBe(dict.rightPanelTabCaptions);
    // The trigger carries no border of its own (design: [CC] Subtitle ⌄).
    expect(trigger.className).toContain('entei-right-panel-select-trigger');
  });

  it('lists both panel choices in the menu', async () => {
    renderPanel();
    await openPanelMenu();
    expect(
      screen.getByRole('option', { name: new RegExp(dict.rightPanelTabCaptions, 'i') }),
    ).toBeTruthy();
    expect(
      screen.getByRole('option', { name: new RegExp(dict.contextTabLabel, 'i') }),
    ).toBeTruthy();
  });
});

describe('RightPanel sync button (inside the switcher dropdown)', () => {
  it('renders the sync button with label + icon and is enabled by default', async () => {
    renderPanel({ canSyncSubtitle: true });
    await openPanelMenu();
    const btn = screen.getByRole('button', {
      name: dict.subtitleSyncButtonLabel,
    });
    expect(btn.getAttribute('aria-label')).toBe(dict.subtitleSyncButtonLabel);
    expect(btn.getAttribute('title')).toBe(dict.subtitleSyncButton);
    expect(btn.textContent).toContain(dict.subtitleSyncButton);
    expect(btn.querySelector('svg')).not.toBeNull(); // TimerReset icon
    expect(btn.getAttribute('disabled')).toBeNull();
  });

  it('fires onSyncSubtitle when clicked', async () => {
    const onSync = vi.fn();
    renderPanel({ onSyncSubtitle: onSync, canSyncSubtitle: true });
    await openPanelMenu();
    fireEvent.click(
      screen.getByRole('button', { name: dict.subtitleSyncButtonLabel }),
    );
    expect(onSync).toHaveBeenCalledTimes(1);
  });

  it('disables when cannot sync (no subtitle text)', async () => {
    renderPanel({ canSyncSubtitle: false });
    await openPanelMenu();
    const btn = screen.getByRole('button', {
      name: dict.subtitleSyncButtonLabel,
    });
    expect(btn.getAttribute('disabled')).not.toBeNull();
  });

  it('disables while syncing', async () => {
    const onSync = vi.fn();
    renderPanel({
      onSyncSubtitle: onSync,
      canSyncSubtitle: true,
      isSyncingSubtitle: true,
    });
    await openPanelMenu();
    const btn = screen.getByRole('button', {
      name: dict.subtitleSyncButtonLabel,
    });
    expect(btn.getAttribute('disabled')).not.toBeNull();
    fireEvent.click(btn);
    expect(onSync).not.toHaveBeenCalled();
  });

  it('hides the sync button when hideSyncSubtitle is true', async () => {
    renderPanel({ hideSyncSubtitle: true });
    await openPanelMenu();
    expect(
      screen.queryByRole('button', { name: dict.subtitleSyncButtonLabel }),
    ).toBeNull();
  });

  it('keeps the Jimaku.cc button in the same group as the sync button', async () => {
    const onSearch = vi.fn();
    renderPanel({ onOpenJimakuSearch: onSearch, canSyncSubtitle: true });
    await openPanelMenu();
    const search = screen.getByRole('button', {
      name: dict.jimakuSearchOpenButton,
    });
    expect(search.textContent).toContain(dict.jimakuSearchOpenButton);
    // Same `role="group"` wrapper (ButtonGroup) as the sync button.
    const group = search.closest('[data-slot="button-group"]');
    expect(group).not.toBeNull();
    expect(
      group?.querySelector(`[aria-label="${dict.subtitleSyncButtonLabel}"]`),
    ).not.toBeNull();
    fireEvent.click(search);
    expect(onSearch).toHaveBeenCalledTimes(1);
  });
});

/**
 * Spinner contract: the button spins for the WHOLE `isSyncingSubtitle` window
 * (PlayerApp's `runSync` is try/finally around the task) and reverts only when
 * that flag drops. A magnet whose remaining pieces still have to arrive keeps
 * the awaited sync pending, so the spinner stays up for its full duration —
 * nothing in the panel times it out early.
 */
describe('RightPanel sync button — spinner while syncing', () => {
  const syncButton = () =>
    screen.getByRole('button', { name: dict.subtitleSyncButtonLabel });

  it('swaps icon + label for the spinner while a sync task runs', async () => {
    renderPanel({ canSyncSubtitle: true, isSyncingSubtitle: true });
    await openPanelMenu();
    const btn = syncButton();
    expect(btn.querySelector('svg.entei-spin')).not.toBeNull();
    expect(btn.textContent).not.toContain(dict.subtitleSyncButton);
    expect(btn.getAttribute('disabled')).not.toBeNull();
  });

  it('keeps spinning for as long as the flag stays true (no early timeout)', async () => {
    const { rerender } = renderPanel({
      canSyncSubtitle: true,
      isSyncingSubtitle: true,
    });
    await openPanelMenu();
    // Same task, still running: the spinner must survive repeated renders.
    rerender(panelEl({ canSyncSubtitle: true, isSyncingSubtitle: true }));
    expect(syncButton().querySelector('svg.entei-spin')).not.toBeNull();
  });

  it('restores the icon + label once the sync task settles', async () => {
    const { rerender } = renderPanel({
      canSyncSubtitle: true,
      isSyncingSubtitle: true,
    });
    await openPanelMenu();
    rerender(panelEl({ canSyncSubtitle: true, isSyncingSubtitle: false }));
    const btn = syncButton();
    expect(btn.querySelector('svg.entei-spin')).toBeNull();
    expect(btn.textContent).toContain(dict.subtitleSyncButton);
    expect(btn.getAttribute('disabled')).toBeNull();
  });
});

/* ---------------------------------------------------------------------------
 * The action buttons live INSIDE the dropdown (design). Radix Select swallows
 * Tab outright and only cycles its own items, so the panel intercepts
 * Tab / Shift+Tab / ArrowLeft / ArrowRight to walk into the group and back —
 * a keyboard user has to be able to reach and press Jimaku.cc / JimakuSync.
 * ------------------------------------------------------------------------- */
describe('RightPanel dropdown — keyboard reaches the action buttons', () => {
  const searchButton = () =>
    screen.getByRole('button', { name: dict.jimakuSearchOpenButton });
  const syncButton = () =>
    screen.getByRole('button', { name: dict.subtitleSyncButtonLabel });

  /** Radix focuses the checked item on open; else fall back to the list. */
  function focusedOrContent(): HTMLElement {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest('[role="listbox"]')) {
      return active;
    }
    return screen.getByRole('listbox');
  }

  function press(key: string, init: Record<string, unknown> = {}) {
    fireEvent.keyDown(focusedOrContent(), { key, ...init });
  }

  it('Tab from the list moves focus to Jimaku.cc', async () => {
    renderPanel({ canSyncSubtitle: true, onOpenJimakuSearch: vi.fn() });
    await openPanelMenu();
    press('Tab');
    expect(document.activeElement).toBe(searchButton());
  });

  it('Tab again reaches JimakuSync, which can then be pressed', async () => {
    const onSync = vi.fn();
    renderPanel({
      canSyncSubtitle: true,
      onOpenJimakuSearch: vi.fn(),
      onSyncSubtitle: onSync,
    });
    await openPanelMenu();
    press('Tab');
    press('Tab');
    const sync = syncButton();
    expect(document.activeElement).toBe(sync);
    fireEvent.click(sync);
    expect(onSync).toHaveBeenCalledTimes(1);
  });

  it('ArrowRight / ArrowLeft walk between the two buttons', async () => {
    renderPanel({ canSyncSubtitle: true, onOpenJimakuSearch: vi.fn() });
    await openPanelMenu();
    press('Tab');
    expect(document.activeElement).toBe(searchButton());
    press('ArrowRight');
    expect(document.activeElement).toBe(syncButton());
    press('ArrowLeft');
    expect(document.activeElement).toBe(searchButton());
  });

  it('Shift+Tab returns from the group to the panel list', async () => {
    renderPanel({ canSyncSubtitle: true, onOpenJimakuSearch: vi.fn() });
    await openPanelMenu();
    press('Tab');
    press('Tab', { shiftKey: true });
    expect(
      (document.activeElement as HTMLElement).getAttribute('data-slot'),
    ).toBe('select-item');
  });

  it('never parks focus on a disabled sync button', async () => {
    renderPanel({ canSyncSubtitle: false, onOpenJimakuSearch: vi.fn() });
    await openPanelMenu();
    press('Tab');
    expect(document.activeElement).toBe(searchButton());
    press('Tab');
    const active = document.activeElement as HTMLElement;
    expect(active).not.toBe(syncButton());
    expect(active.getAttribute('data-slot')).toBe('select-item');
  });
});

/* ---------------------------------------------------------------------------
 * The dropdown is controlled: pressing an action closes it BEFORE the handler
 * runs, so the popup (z-202) can never float over the Jimaku modal (z-201)
 * or stay open next to a running sync.
 * ------------------------------------------------------------------------- */
describe('RightPanel dropdown — closes before the action runs', () => {
  const trigger = () => screen.getByRole('combobox', { name: /Panel/i });

  it('closes the dropdown when Jimaku.cc is pressed', async () => {
    const onSearch = vi.fn();
    renderPanel({ onOpenJimakuSearch: onSearch, canSyncSubtitle: true });
    await openPanelMenu();

    fireEvent.click(
      screen.getByRole('button', { name: dict.jimakuSearchOpenButton }),
    );

    expect(onSearch).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
  });

  it('closes the dropdown when JimakuSync is pressed', async () => {
    const onSync = vi.fn();
    renderPanel({ onSyncSubtitle: onSync, canSyncSubtitle: true });
    await openPanelMenu();

    fireEvent.click(
      screen.getByRole('button', { name: dict.subtitleSyncButtonLabel }),
    );

    expect(onSync).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
  });
});

/* ---------------------------------------------------------------------------
 * Sync progress has to be visible with the dropdown CLOSED: the trigger keeps
 * a spinner and `aria-busy` for the whole `isSyncingSubtitle` window.
 * ------------------------------------------------------------------------- */
describe('RightPanel trigger — sync progress while the dropdown is shut', () => {
  const trigger = () => screen.getByRole('combobox', { name: /Panel/i });

  it('shows aria-busy + a spinner while a sync task runs', () => {
    renderPanel({ canSyncSubtitle: true, isSyncingSubtitle: true });
    expect(trigger().getAttribute('aria-busy')).toBe('true');
    expect(trigger().querySelector('svg.entei-spin')).not.toBeNull();
    // The panel name stays readable next to the spinner.
    expect(trigger().textContent).toContain(dict.rightPanelTabCaptions);
  });

  it('clears both once the sync settles', () => {
    const { rerender } = renderPanel({
      canSyncSubtitle: true,
      isSyncingSubtitle: true,
    });
    rerender(panelEl({ canSyncSubtitle: true, isSyncingSubtitle: false }));
    expect(trigger().getAttribute('aria-busy')).toBeNull();
    expect(trigger().querySelector('svg.entei-spin')).toBeNull();
  });
});

/* ---------------------------------------------------------------------------
 * Visibility is a prop: hiding the panel unmounts the Select, so the menu
 * state must not survive and pop open by itself on the next show.
 * ------------------------------------------------------------------------- */
describe('RightPanel dropdown — visibility', () => {
  it('does not reopen the menu when the panel comes back', async () => {
    const { rerender } = renderPanel({
      canSyncSubtitle: true,
      onOpenJimakuSearch: vi.fn(),
    });
    await openPanelMenu();

    rerender(panelEl({ visible: false }));
    expect(screen.queryByRole('listbox')).toBeNull();

    rerender(panelEl({ visible: true }));
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(
      screen.getByRole('combobox', { name: /Panel/i }).getAttribute(
        'aria-expanded',
      ),
    ).toBe('false');
  });

  it('names the action group for screen readers', async () => {
    renderPanel({ canSyncSubtitle: true, onOpenJimakuSearch: vi.fn() });
    await openPanelMenu();
    const group = screen.getByRole('group', {
      name: `${dict.jimakuSearchOpenButton} / ${dict.subtitleSyncButtonLabel}`,
    });
    // Same wrapper the two buttons live in — placement is unchanged.
    expect(
      group.querySelector(`[aria-label="${dict.subtitleSyncButtonLabel}"]`),
    ).not.toBeNull();
    expect(
      group.querySelector(`[aria-label="${dict.jimakuSearchOpenButton}"]`),
    ).not.toBeNull();
  });
});
