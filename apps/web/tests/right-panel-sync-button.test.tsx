import { describe, expect, it, vi, beforeEach, afterEach } from 'bun:test';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { RightPanel } from '@/components/player/RightPanel';
import { en } from '@i18n/locales/en';

const dict = en.playerUI;

type Overrides = {
  onSyncSubtitle?: () => void;
  onOpenJimakuSearch?: () => void;
  canSyncSubtitle?: boolean;
  isSyncingSubtitle?: boolean;
  hideSyncSubtitle?: boolean;
};

function panelEl(overrides: Overrides = {}) {
  return (
    <RightPanel
      visible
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
    fireEvent.click(search);
    expect(onSearch).toHaveBeenCalledTimes(1);
    // The sync button is not the one that fired.
    expect(
      screen.getByRole('button', { name: dict.subtitleSyncButtonLabel }),
    ).toBeTruthy();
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
