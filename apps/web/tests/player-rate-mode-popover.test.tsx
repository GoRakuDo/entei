/**
 * PlayerControls — rate + play-mode slider rendering.
 * ---------------------------------------------------------------------------
 * The rate control used to be an 8-button grid and the play mode three
 * checkboxes. Both are sliders now, and these tests pin the accessible
 * surface the user actually operates:
 *   - one continuous rate slider (0–2x) whose value sits at the right end of
 *     its label row,
 *   - one 3-point mode slider whose value is the mode index, with the active
 *     mode named on its own label row (the old three-point scale labels are
 *     gone),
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
      // This suite exercises the wide-desktop Popover surface.
      isDesktopLayout
      isMobileViewport={false}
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

const capturedPointers = new Set<Element>();

/** The shared body prints one value per label row: rate first, mode second. */
function sheetValues(): string[] {
  return Array.from(document.querySelectorAll('.entei-rate-sheet-value')).map(
    (el) => el.textContent ?? '',
  );
}

describe('PlayerControls — rate + play-mode sliders', () => {
  beforeEach(() => {
    capturedPointers.clear();
    global.ResizeObserver = vi.fn(function () {
      return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
    }) as unknown as typeof ResizeObserver;
    // jsdom has no pointer-capture API; Radix tracks drags through it, so
    // record capture per element for the duration of a test.
    Element.prototype.setPointerCapture = vi.fn(function (this: Element) {
      capturedPointers.add(this);
    }) as unknown as typeof Element.prototype.setPointerCapture;
    Element.prototype.hasPointerCapture = vi.fn(function (this: Element) {
      return capturedPointers.has(this);
    }) as unknown as typeof Element.prototype.hasPointerCapture;
    Element.prototype.releasePointerCapture = vi.fn(function (this: Element) {
      capturedPointers.delete(this);
    }) as unknown as typeof Element.prototype.releasePointerCapture;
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
    // Both readouts are aria-hidden (each slider carries aria-valuetext).
    expect(sheetValues()[0]).toBe('1.25x');
  });

  it('steps the rate through the existing apply path on ArrowRight', async () => {
    const onPlaybackRateChange = vi.fn();
    const { rateSlider } = await openRatePopover(1, { onPlaybackRateChange });

    fireEvent.keyDown(rateSlider, { key: 'ArrowRight' });
    expect(onPlaybackRateChange).toHaveBeenCalledWith(1.05);
  });

  it('renders the play mode as a 3-point slider named on its label row', async () => {
    const { modeSlider } = await openRatePopover(1);

    expect(modeSlider.getAttribute('aria-valuemin')).toBe('0');
    expect(modeSlider.getAttribute('aria-valuemax')).toBe('2');
    expect(modeSlider.getAttribute('aria-valuenow')).toBe('0');

    // The active mode is named on the row, so the three scale labels that used
    // to repeat every mode under the slider are gone.
    expect(sheetValues()[1]).toBe(mockDict.playModeNormal);
    expect(
      document.querySelectorAll('.entei-play-mode-scale-label').length,
    ).toBe(0);
  });

  it('keeps every label and its value on one row', async () => {
    await openRatePopover(1);

    const rows = Array.from(document.querySelectorAll('.entei-rate-sheet-row'));
    expect(rows.length).toBe(2);
    for (const row of rows) {
      expect(row.querySelector('.entei-rate-sheet-label')).not.toBeNull();
      // The value is the trailing child: right end of the same row.
      expect(
        row.lastElementChild?.classList.contains('entei-rate-sheet-value'),
      ).toBe(true);
    }
  });

  it('shows the active play mode as the value on its row', async () => {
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

    expect(sheetValues()[1]).toBe(mockDict.playModeCondensed);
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

  it('keeps the parent rate call at zero while dragging and commits once on release', async () => {
    const onPlaybackRateChange = vi.fn();
    const { rateSlider } = await openRatePopover(1, { onPlaybackRateChange });
    const root = document.querySelector<HTMLElement>('.entei-rate-slider');
    expect(root).not.toBeNull();
    root!.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        width: 200,
        height: 8,
        right: 200,
        bottom: 8,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    // Press the track and drag across five frames (1.00 → 1.50x).
    fireEvent.pointerDown(root!, { clientX: 100, pointerId: 1, button: 0 });
    for (const x of [110, 120, 130, 140, 150]) {
      fireEvent.pointerMove(root!, { clientX: x, pointerId: 1 });
    }

    // The readout and thumb follow the finger in real time, but the player
    // has not been called once during the drag.
    expect(sheetValues()[0]).toBe('1.50x');
    expect(rateSlider.getAttribute('aria-valuenow')).toBe('1.5');
    expect(onPlaybackRateChange).not.toHaveBeenCalled();

    fireEvent.pointerUp(root!, { clientX: 150, pointerId: 1 });
    expect(onPlaybackRateChange).toHaveBeenCalledTimes(1);
    expect(onPlaybackRateChange).toHaveBeenCalledWith(1.5);
  });

  it('lets Alt+Arrow pass through the rate slider without stepping or preventDefault', async () => {
    const onPlaybackRateChange = vi.fn();
    const { rateSlider } = await openRatePopover(1, { onPlaybackRateChange });

    // fireEvent returns false when the event was defaultPrevented.
    const altRight = fireEvent.keyDown(rateSlider, {
      key: 'ArrowRight',
      altKey: true,
    });
    const altLeft = fireEvent.keyDown(rateSlider, {
      key: 'ArrowLeft',
      altKey: true,
    });

    expect(altRight).toBe(true);
    expect(altLeft).toBe(true);
    expect(onPlaybackRateChange).not.toHaveBeenCalled();
    expect(rateSlider.getAttribute('aria-valuenow')).toBe('1');
  });

  it('commits the play mode once per keyboard step', async () => {
    const onPlayModeChange = vi.fn();
    const { modeSlider } = await openRatePopover(1, {
      playMode: 'normal',
      onPlayModeChange,
    });

    fireEvent.keyDown(modeSlider, { key: 'ArrowRight' });
    expect(onPlayModeChange).toHaveBeenCalledTimes(1);
    expect(onPlayModeChange).toHaveBeenCalledWith('condensed');
  });

  it('no longer renders the old rate button grid or mode checkboxes', async () => {
    await openRatePopover(1);

    expect(document.querySelectorAll('.entei-rate-option').length).toBe(0);
    expect(document.querySelectorAll('[role="checkbox"]').length).toBe(0);
  });

  it('renders no close button: the desktop Popover dismisses itself', async () => {
    await openRatePopover(1);

    const popover = document.querySelector('.entei-rate-popover');
    expect(popover).not.toBeNull();
    expect(popover?.querySelector('.entei-rate-sheet-close')).toBeNull();
    expect(popover?.textContent).not.toContain(mockDict.rateCloseLabel);
  });
});
