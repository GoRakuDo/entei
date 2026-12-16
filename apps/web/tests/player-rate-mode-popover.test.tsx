/**
 * PlayerControls — rate + play-mode slider rendering.
 * ---------------------------------------------------------------------------
 * The rate control used to be an 8-button grid and the play mode three
 * checkboxes. Both are sliders now, and these tests pin the accessible
 * surface the user actually operates:
 *   - one continuous rate slider (0–2x) with the numeric readout beside it,
 *   - one 3-point mode slider whose value is the mode index,
 *   - keyboard stepping on the rate slider goes through onPlaybackRateChange,
 *   - the mode slider maps its single point to the right PlayMode.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'bun:test';
import { render, cleanup, fireEvent, screen } from '@testing-library/react';
import type { ComponentProps, RefObject } from 'react';
import { PlayerControls } from '@/components/player/PlayerControls';
import { baseMockDict } from './base-mock-dict';

type ControlsProps = ComponentProps<typeof PlayerControls>;

const mockDict = baseMockDict as unknown as ControlsProps['dict'];

function makeVideo(): HTMLVideoElement {
  const video = document.createElement('video');
  Object.defineProperty(video, 'currentTime', {
    value: 0,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(video, 'duration', { value: 100, configurable: true });
  Object.defineProperty(video, 'buffered', {
    value: { length: 0, start: () => 0, end: () => 0 },
    configurable: true,
  });
  return video;
}

function renderControls(overrides: Partial<ControlsProps> = {}) {
  const mediaRef = {
    current: makeVideo(),
  } as RefObject<HTMLMediaElement | null>;
  const surfaceRef = { current: null } as RefObject<HTMLDivElement | null>;
  const utils = render(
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
  return utils;
}

/** Open the rate popover — Radix portals the content to document.body. */
async function openRatePopover(
  playbackRate = 1,
  overrides: Partial<ControlsProps> = {},
) {
  renderControls({ playbackRate, ...overrides });
  const trigger = screen.getByRole('button', {
    name: new RegExp(`^${mockDict.rateAriaLabel}`),
  });
  fireEvent.click(trigger);
  return {
    rateSlider: await screen.findByRole('slider', {
      name: mockDict.rateAriaLabel,
    }),
    modeSlider: await screen.findByRole('slider', {
      name: mockDict.playModeLabel,
    }),
  };
}

describe('PlayerControls — rate + play-mode sliders', () => {
  beforeEach(() => {
    global.ResizeObserver = vi.fn(function () {
      return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
    }) as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders the rate slider over the full 0–2x range', async () => {
    const { rateSlider } = await openRatePopover(1);

    expect(rateSlider.getAttribute('aria-valuemin')).toBe('0');
    expect(rateSlider.getAttribute('aria-valuemax')).toBe('2');
    expect(rateSlider.getAttribute('aria-valuenow')).toBe('1');
  });

  it('prints the current rate as a 2-decimal number', async () => {
    await openRatePopover(1.25);
    // The readout is aria-hidden (the slider carries aria-valuetext).
    expect(
      document.querySelector('.entei-rate-slider-value')?.textContent,
    ).toBe('1.25x');
  });

  it('steps the rate through the existing apply path on ArrowRight', async () => {
    const onPlaybackRateChange = vi.fn();
    const { rateSlider } = await openRatePopover(1, { onPlaybackRateChange });

    fireEvent.keyDown(rateSlider, { key: 'ArrowRight' });
    expect(onPlaybackRateChange).toHaveBeenCalledWith(1.05);
  });

  it('renders the play mode as a 3-point slider with all three labels', async () => {
    const { modeSlider } = await openRatePopover(1);

    expect(modeSlider.getAttribute('aria-valuemin')).toBe('0');
    expect(modeSlider.getAttribute('aria-valuemax')).toBe('2');
    expect(modeSlider.getAttribute('aria-valuenow')).toBe('0');

    const labels = Array.from(
      document.querySelectorAll('.entei-play-mode-scale-label'),
    ).map((el) => el.textContent);
    expect(labels).toEqual([
      mockDict.playModeNormal,
      mockDict.playModeCondensed,
      mockDict.playModeFastForward,
    ]);
  });

  it('highlights the label of the active play mode', async () => {
    renderControls({ playMode: 'condensed' });
    fireEvent.click(
      screen.getByRole('button', {
        name: new RegExp(`^${mockDict.rateAriaLabel}`),
      }),
    );
    const modeSlider = await screen.findByRole('slider', {
      name: mockDict.playModeLabel,
    });
    expect(modeSlider.getAttribute('aria-valuenow')).toBe('1');

    const active = document.querySelector(
      '.entei-play-mode-scale-label--active',
    );
    expect(active?.textContent).toBe(mockDict.playModeCondensed);
  });

  it('maps a mode slider step to the matching PlayMode', async () => {
    const onPlayModeChange = vi.fn();
    const { modeSlider } = await openRatePopover(1, {
      playMode: 'normal',
      onPlayModeChange,
    });

    fireEvent.keyDown(modeSlider, { key: 'ArrowRight' });
    expect(onPlayModeChange).toHaveBeenCalledWith('condensed');
  });

  it('steps the mode slider back to condensed from fast-forward', async () => {
    const onPlayModeChange = vi.fn();
    const { modeSlider } = await openRatePopover(1, {
      playMode: 'fast-forward',
      onPlayModeChange,
    });

    expect(modeSlider.getAttribute('aria-valuenow')).toBe('2');
    fireEvent.keyDown(modeSlider, { key: 'ArrowLeft' });
    expect(onPlayModeChange).toHaveBeenCalledWith('condensed');
  });

  it('no longer renders the old rate button grid or mode checkboxes', async () => {
    await openRatePopover(1);

    expect(document.querySelectorAll('.entei-rate-option').length).toBe(0);
    expect(document.querySelectorAll('[role="checkbox"]').length).toBe(0);
  });
});
