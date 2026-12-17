/**
 * Playback rate UI — platform / viewport surfaces.
 * ---------------------------------------------------------------------------
 * The Popover is reserved for a wide non-Android desktop; anything else that
 * is Android OR a narrow/mobile viewport uses the SINGLE player-frame overlay
 * speed menu ('panel') in BOTH portrait and landscape. There is no Dialog
 * (modal) surface anywhere — landscape opens the same frame overlay.
 * All surfaces host the single shared PlaybackRatePanel body: the label +
 * value rows and the sliders are identical wherever the UI appears. Only the
 * overlay sheet renders the Tutup button; the desktop Popover never does.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'bun:test';
import { render, cleanup, fireEvent, screen } from '@testing-library/react';
import type { ComponentProps, RefObject } from 'react';
import { PlayerControls } from '@/components/player/PlayerControls';
import { PlaybackRatePanel } from '@/components/player/PlaybackRatePanel';
import { resolveRateUiMode } from '@/features/player/control-helpers';
import { baseMockDict } from './base-mock-dict';

type ControlsProps = ComponentProps<typeof PlayerControls>;
const mockDict = baseMockDict as unknown as ControlsProps['dict'];

function setAndroid(android: boolean): void {
  const target = window as unknown as Record<string, unknown>;
  target.__TAURI_INTERNALS__ = {};
  Object.defineProperty(window.navigator, 'userAgent', {
    value: android
      ? 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36'
      : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    configurable: true,
  });
}

function renderControls(overrides: Partial<ControlsProps> = {}) {
  const mediaRef = {
    current: document.createElement('video'),
  } as RefObject<HTMLMediaElement | null>;
  const surfaceRef = { current: null } as RefObject<HTMLDivElement | null>;
  return render(
    <PlayerControls
      mediaRef={mediaRef}
      surfaceRef={surfaceRef}
      isPlaying={false}
      isLoading={false}
      error={null}
      hasMedia
      mediaType="video"
      mediaKey="probe"
      dict={mockDict}
      mediaName="probe"
      isSubtitlePanelVisible={false}
      onToggleSubtitlePanel={() => {}}
      captionDisplayMode="visible"
      onCycleCaptionMode={() => {}}
      volume={1}
      onVolumeChange={() => {}}
      playbackRate={1.8}
      onPlaybackRateChange={() => {}}
      onTogglePlayback={() => {}}
      playMode="normal"
      onPlayModeChange={() => {}}
      isTouchDevice={false}
      isDesktopLayout
      isMobileViewport={false}
      reducedMotion={false}
      {...overrides}
    />,
  );
}

function getRateButton(): HTMLButtonElement {
  return screen.getByRole('button', {
    name: /^Rate/,
  }) as HTMLButtonElement;
}

describe('resolveRateUiMode', () => {
  // (isAndroidPlatform, isDesktopLayout, isMobileViewport)
  it('keeps the Popover only on a wide non-Android desktop', () => {
    expect(resolveRateUiMode(false, true, false)).toBe('popover');
  });

  it('uses the frame overlay panel on Android even in the desktop layout', () => {
    expect(resolveRateUiMode(true, true, false)).toBe('panel');
    expect(resolveRateUiMode(true, false)).toBe('panel');
  });

  it('uses the frame overlay panel on a narrow viewport without Android too', () => {
    // Narrow viewport (not in the desktop layout) — Android is not required.
    expect(resolveRateUiMode(false, false)).toBe('panel');
    // Mobile viewport flag alone is enough to leave the Popover.
    expect(resolveRateUiMode(false, true, true)).toBe('panel');
  });
});

describe('PlayerControls — playback rate UI surfaces', () => {
  beforeEach(() => {
    global.ResizeObserver = vi.fn(function () {
      return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
    }) as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it('desktop: the Gauge button keeps opening the Popover (not a Dialog)', async () => {
    setAndroid(false);
    const onToggleSpeedPanel = vi.fn();
    renderControls({ onToggleSpeedPanel });

    fireEvent.click(getRateButton());

    expect(
      await screen.findByRole('slider', { name: mockDict.rateAriaLabel }),
    ).toBeTruthy();
    const popover = document.querySelector('.entei-rate-popover');
    expect(popover).not.toBeNull();
    // The desktop Popover hosts the same shared body as the Android surface…
    expect(popover?.querySelector('.entei-rate-sheet')).not.toBeNull();
    // …but a Popover dismisses itself, so it must not offer a Tutup button.
    expect(popover?.querySelector('.entei-rate-sheet-close')).toBeNull();
    // Desktop never renders an overlay sheet or a Dialog.
    expect(document.querySelector('.entei-rate-dialog')).toBeNull();
    expect(onToggleSpeedPanel).not.toHaveBeenCalled();
  });

  it('Android portrait: the Gauge button toggles the frame overlay speed menu instead of a Popover', () => {
    setAndroid(true);
    const onToggleSpeedPanel = vi.fn();
    renderControls({ onToggleSpeedPanel });

    fireEvent.click(getRateButton());

    expect(onToggleSpeedPanel).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole('slider', { name: mockDict.rateAriaLabel }),
    ).toBeNull();
    expect(
      screen.queryByRole('slider', { name: mockDict.playModeLabel }),
    ).toBeNull();
    expect(document.querySelector('.entei-rate-dialog')).toBeNull();
    // The overlay sheet itself lives in PlayerApp, not in the controls bar.
    expect(document.querySelector('.entei-rate-sheet')).toBeNull();
    expect(document.querySelector('.entei-rate-popover')).toBeNull();
  });

  it('Android landscape: the Gauge button toggles the frame overlay speed menu, not a Dialog', () => {
    setAndroid(true);
    const onToggleSpeedPanel = vi.fn();
    renderControls({ onToggleSpeedPanel });

    fireEvent.click(getRateButton());

    expect(onToggleSpeedPanel).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.querySelector('.entei-rate-dialog')).toBeNull();
    expect(document.querySelector('.entei-rate-popover')).toBeNull();
  });

  it('narrow viewport (non-Android) portrait: the Gauge button toggles the speed panel, not a Popover', () => {
    setAndroid(false);
    const onToggleSpeedPanel = vi.fn();
    renderControls({
      isDesktopLayout: false,
      isMobileViewport: true,
      onToggleSpeedPanel,
    });

    fireEvent.click(getRateButton());

    expect(onToggleSpeedPanel).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.entei-rate-popover')).toBeNull();
    expect(document.querySelector('.entei-rate-dialog')).toBeNull();
  });

  it('narrow viewport (non-Android) landscape: the Gauge button toggles the frame overlay, not a Dialog', () => {
    setAndroid(false);
    const onToggleSpeedPanel = vi.fn();
    renderControls({
      isDesktopLayout: false,
      isMobileViewport: true,
      onToggleSpeedPanel,
    });

    fireEvent.click(getRateButton());

    expect(onToggleSpeedPanel).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.querySelector('.entei-rate-dialog')).toBeNull();
    expect(document.querySelector('.entei-rate-popover')).toBeNull();
  });
});

type PanelProps = ComponentProps<typeof PlaybackRatePanel>;
const panelDict = baseMockDict as unknown as PanelProps['dict'];

function renderPanel(overrides: Partial<PanelProps> = {}) {
  return render(
    <PlaybackRatePanel
      dict={panelDict}
      playbackRate={1.25}
      onPlaybackRateChange={() => {}}
      playMode="condensed"
      onPlayModeChange={() => {}}
      variant="popover"
      {...overrides}
    />,
  );
}

describe('PlaybackRatePanel — one body for every surface', () => {
  afterEach(() => {
    cleanup();
  });

  it('labels the rate and the mode with their value at the right end of the row', () => {
    renderPanel({ variant: 'popover' });

    const rows = Array.from(document.querySelectorAll('.entei-rate-sheet-row'));
    expect(rows.length).toBe(2);
    expect(rows[0]?.querySelector('.entei-rate-sheet-label')?.textContent).toBe(
      panelDict.rateLabel,
    );
    expect(rows[0]?.querySelector('.entei-rate-sheet-value')?.textContent).toBe(
      '1.25x',
    );
    expect(rows[1]?.querySelector('.entei-rate-sheet-label')?.textContent).toBe(
      panelDict.playModeLabel,
    );
    expect(rows[1]?.querySelector('.entei-rate-sheet-value')?.textContent).toBe(
      panelDict.playModeCondensed,
    );
  });

  it('popover: no Tutup button, the Popover dismisses itself', () => {
    renderPanel({ variant: 'popover' });

    expect(document.querySelector('.entei-rate-sheet-close')).toBeNull();
    expect(document.body.textContent).not.toContain(panelDict.rateCloseLabel);
  });

  it('popover: stays out of the Tutup path even if onClose is passed', () => {
    const onClose = vi.fn();
    renderPanel({ variant: 'popover', onClose });

    const close = document.querySelector('.entei-rate-sheet-close');
    expect(close).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('sheet: renders the Tutup button and reports the close', () => {
    const onClose = vi.fn();
    renderPanel({ variant: 'sheet', onClose });

    const close = document.querySelector('.entei-rate-sheet-close');
    expect(close?.textContent).toBe(panelDict.rateCloseLabel);
    fireEvent.click(close!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('sheet: renders no Tutup button without an onClose handler', () => {
    renderPanel({ variant: 'sheet' });

    expect(document.querySelector('.entei-rate-sheet-close')).toBeNull();
  });
});
