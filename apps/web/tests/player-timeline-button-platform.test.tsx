/**
 * PlayerControls — Android hides the top-right Timeline (≡) toggle.
 * ---------------------------------------------------------------------------
 * Android has the always-available `[≡] Subtitle` panel at the bottom, so the
 * top-right Timeline button must not be rendered in the DOM at all. Desktop
 * Tauri and the plain browser keep the button unchanged.
 * ---------------------------------------------------------------------------
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'bun:test';
import { render, cleanup } from '@testing-library/react';
import type { ComponentProps, RefObject } from 'react';

const { PlayerControls } = await import('@/components/player/PlayerControls');

type ControlsProps = ComponentProps<typeof PlayerControls>;

const mockDict = {
  controlsShow: 'Controls',
  playLabel: 'Play',
  pauseLabel: 'Pause',
  volumeLabel: 'Volume',
  speedLabel: 'Speed',
  fullscreenLabel: 'Fullscreen',
  timelineLabel: 'Timeline',
  captionsLabel: 'Captions',
  mineLabel: 'Mine',
  openFileLabel: 'Buka berkas',
  timelineShow: 'Show',
  timelineHide: 'Hide',
  timelineToggle: 'Toggle',
} as unknown as ControlsProps['dict'];

function setTauri(on: boolean): void {
  const target = window as unknown as Record<string, unknown>;
  if (on) target.__TAURI_INTERNALS__ = {};
  else delete target.__TAURI_INTERNALS__;
}

function setAndroidUA(android: boolean): void {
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
      playbackRate={1}
      onPlaybackRateChange={() => {}}
      onTogglePlayback={() => {}}
      isTouchDevice={false}
      reducedMotion={false}
      {...overrides}
    />,
  );
}

describe('PlayerControls — Android Timeline toggle visibility', () => {
  beforeEach(() => {
    setTauri(false);
    setAndroidUA(false);
    global.ResizeObserver = vi.fn(function () {
      return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
    }) as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it('android: does not render the top-right Timeline button', () => {
    setTauri(true);
    setAndroidUA(true);
    const { container } = renderControls();
    expect(container.querySelector('.entei-controls-timeline-btn')).toBeNull();
  });

  it('desktop tauri: renders the Timeline button', () => {
    setTauri(true);
    setAndroidUA(false);
    const { container } = renderControls();
    expect(
      container.querySelector('.entei-controls-timeline-btn'),
    ).not.toBeNull();
  });

  it('browser: renders the Timeline button', () => {
    setTauri(false);
    setAndroidUA(true);
    const { container } = renderControls();
    expect(
      container.querySelector('.entei-controls-timeline-btn'),
    ).not.toBeNull();
  });
});
