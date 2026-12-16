/**
 * Playback rate UI — platform / orientation surfaces.
 * ---------------------------------------------------------------------------
 * Android gets its own rate surfaces while desktop stays untouched:
 *   - desktop           → existing Popover (rate + play-mode sliders),
 *   - Android portrait  → the Gauge button toggles the RightPanel's speed view,
 *   - Android landscape → the Gauge button opens a centred Dialog.
 * All three host the single shared PlaybackRatePanel, so the sliders and the
 * close button are identical wherever the UI appears.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'bun:test';
import { render, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ComponentProps, RefObject } from 'react';
import { PlayerControls } from '@/components/player/PlayerControls';
import { RightPanel } from '@/components/player/RightPanel';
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
  it('picks popover on desktop, panel on Android portrait, dialog on Android landscape', () => {
    expect(resolveRateUiMode(false, false)).toBe('popover');
    expect(resolveRateUiMode(false, true)).toBe('popover');
    expect(resolveRateUiMode(true, false)).toBe('panel');
    expect(resolveRateUiMode(true, true)).toBe('dialog');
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
    renderControls({ isLandscape: false, onToggleSpeedPanel });

    fireEvent.click(getRateButton());

    expect(
      await screen.findByRole('slider', { name: mockDict.rateAriaLabel }),
    ).toBeTruthy();
    expect(document.querySelector('.entei-rate-popover')).not.toBeNull();
    // Desktop never renders the Android dialog or the sheet layout.
    expect(document.querySelector('.entei-rate-dialog')).toBeNull();
    expect(document.querySelector('.entei-rate-sheet')).toBeNull();
    expect(onToggleSpeedPanel).not.toHaveBeenCalled();
  });

  it('Android portrait: the Gauge button toggles the RightPanel speed view instead of a Popover/Dialog', () => {
    setAndroid(true);
    const onToggleSpeedPanel = vi.fn();
    renderControls({ isLandscape: false, onToggleSpeedPanel });

    fireEvent.click(getRateButton());

    expect(onToggleSpeedPanel).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole('slider', { name: mockDict.rateAriaLabel }),
    ).toBeNull();
    expect(
      screen.queryByRole('slider', { name: mockDict.playModeLabel }),
    ).toBeNull();
    expect(document.querySelector('.entei-rate-dialog')).toBeNull();
    expect(document.querySelector('.entei-rate-sheet')).toBeNull();
    expect(document.querySelector('.entei-rate-popover')).toBeNull();
  });

  it('Android landscape: the Gauge button opens a centred Dialog with the shared sheet and Tutup closes it', async () => {
    setAndroid(true);
    const onToggleSpeedPanel = vi.fn();
    renderControls({ isLandscape: true, onToggleSpeedPanel });

    fireEvent.click(getRateButton());

    const dialog = await screen.findByRole('dialog');
    expect(dialog.querySelector('.entei-rate-sheet')).not.toBeNull();
    expect(
      screen.getByRole('slider', { name: mockDict.rateAriaLabel }),
    ).toBeTruthy();
    expect(
      screen.getByRole('slider', { name: mockDict.playModeLabel }),
    ).toBeTruthy();
    expect(onToggleSpeedPanel).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole('button', { name: mockDict.rateCloseLabel }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('RightPanel — Android portrait speed view', () => {
  afterEach(() => {
    cleanup();
  });

  it('replaces the panel body with the shared rate sheet and Tutup closes it', () => {
    const onCloseSpeedPanel = vi.fn();
    const { container } = render(
      <RightPanel
        visible
        view="speed"
        playbackRate={1.8}
        onPlaybackRateChange={() => {}}
        playMode="normal"
        onPlayModeChange={() => {}}
        onCloseSpeedPanel={onCloseSpeedPanel}
        dict={mockDict}
        cues={[]}
        activeCueId={null}
        onCueClick={() => {}}
        onSubtitleSelect={() => {}}
        subtitleAccept=".srt"
      />,
    );

    // Same shared sheet + same sliders as the landscape Dialog.
    expect(container.querySelector('.entei-rate-sheet')).not.toBeNull();
    expect(
      screen.getByRole('slider', { name: mockDict.rateAriaLabel }),
    ).toBeTruthy();
    expect(
      screen.getByRole('slider', { name: mockDict.playModeLabel }),
    ).toBeTruthy();
    // Current value + active mode name are shown on the right.
    expect(container.querySelector('.entei-rate-sheet-value')?.textContent).toBe(
      '1.80x',
    );
    expect(screen.getByText(mockDict.playModeNormal)).toBeTruthy();

    fireEvent.click(
      screen.getByRole('button', { name: mockDict.rateCloseLabel }),
    );
    expect(onCloseSpeedPanel).toHaveBeenCalledTimes(1);
  });
});
