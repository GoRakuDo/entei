import { describe, expect, it, vi, beforeEach, afterEach } from 'bun:test';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { RightPanel } from '@/components/player/RightPanel';
import { en } from '@i18n/locales/en';

const dict = en.playerUI;

function renderPanel(overrides: {
  onSyncSubtitle?: () => void;
  canSyncSubtitle?: boolean;
} = {}) {
  return render(
    <RightPanel
      visible
      dict={dict}
      cues={[]}
      activeCueId={null}
      onCueClick={vi.fn()}
      onSubtitleSelect={vi.fn()}
      subtitleAccept=".vtt,.srt"
      onSyncSubtitle={overrides.onSyncSubtitle}
      canSyncSubtitle={overrides.canSyncSubtitle}
    />,
  );
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Element.prototype.releasePointerCapture = vi.fn();
  Element.prototype.setPointerCapture = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('RightPanel subtitle sync button', () => {
  it('renders the click-to-sync button for native torrent and local media', async () => {
    const onSync = vi.fn();
    renderPanel({ canSyncSubtitle: true, onSyncSubtitle: onSync });
    // The button lives in the panel-switcher dropdown: open it first.
    fireEvent.click(screen.getByRole('combobox', { name: /Panel/i }));
    const btn = await screen.findByRole('button', {
      name: dict.subtitleSyncButtonLabel,
    });
    expect(btn.getAttribute('aria-pressed')).toBeNull();
    expect(btn.className).not.toContain('entei-subtitle-sync-button--active');
    expect(btn.textContent).toContain(dict.subtitleSyncButton);
    fireEvent.click(btn);
    expect(onSync).toHaveBeenCalledTimes(1);
  });
});
