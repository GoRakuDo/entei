/**
 * PlayerControls — touch pointermove must not reveal the controls.
 * ---------------------------------------------------------------------------
 * A finger slip during a tap emits `pointermove` before `click`. If the
 * surface-level throttled handler reveals the controls on touch moves, the
 * subsequent `click` sees controls as visible and toggles play/pause — so the
 * first tap on a hidden-UI video would pause instead of just showing the UI.
 * Touch moves are therefore ignored; mouse/pen moves still reveal.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'bun:test';
import { render, cleanup, act, fireEvent } from '@testing-library/react';
import { createRef, type ComponentProps, type RefObject } from 'react';
import {
  PlayerControls,
  type PlayerControlsHandle,
} from '@/components/player/PlayerControls';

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
  openFileLabel: 'Open file',
} as unknown as ControlsProps['dict'];

function makeVideo(): HTMLVideoElement {
  const video = document.createElement('video');
  Object.defineProperty(video, 'currentTime', {
    value: 0,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(video, 'duration', {
    value: 100,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(video, 'buffered', {
    value: { length: 0, start: () => 0, end: () => 0 },
    configurable: true,
  });
  return video;
}

function pointerMoveEvent(pointerType: string): Event {
  const event = new Event('pointermove', { bubbles: true });
  Object.defineProperty(event, 'pointerType', { value: pointerType });
  return event;
}

function setup() {
  const surface = document.createElement('div');
  document.body.appendChild(surface);

  const mediaRef = {
    current: makeVideo(),
  } as RefObject<HTMLMediaElement | null>;
  const surfaceRef = { current: surface } as RefObject<HTMLDivElement | null>;
  const handleRef = createRef<PlayerControlsHandle>();

  const utils = render(
    <PlayerControls
      ref={handleRef}
      mediaRef={mediaRef}
      surfaceRef={surfaceRef}
      isPlaying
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
      isTouchDevice
      reducedMotion
    />,
  );

  const layer = () =>
    utils.container.querySelector('.entei-controls-layer') as HTMLElement;
  const isHidden = () =>
    layer().classList.contains('entei-controls-layer--hidden');

  return { ...utils, surface, handleRef, layer, isHidden };
}

describe('PlayerControls — touch pointermove does not reveal controls', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.ResizeObserver = vi.fn(function () {
      return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
    }) as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('surface pointermove with pointerType touch keeps hidden controls hidden', () => {
    const { surface, handleRef, isHidden } = setup();
    act(() => handleRef.current!.hide());
    expect(isHidden()).toBe(true);

    act(() => {
      surface.dispatchEvent(pointerMoveEvent('touch'));
    });
    expect(isHidden()).toBe(true);
  });

  it('surface pointermove with pointerType mouse reveals hidden controls', () => {
    const { surface, handleRef, isHidden } = setup();
    act(() => handleRef.current!.hide());
    expect(isHidden()).toBe(true);

    act(() => {
      surface.dispatchEvent(pointerMoveEvent('mouse'));
    });
    expect(isHidden()).toBe(false);
  });

  it('controls-layer pointerMove with pointerType touch keeps hidden controls hidden', () => {
    const { layer, handleRef, isHidden } = setup();
    act(() => handleRef.current!.hide());
    expect(isHidden()).toBe(true);

    act(() => {
      fireEvent.pointerMove(layer(), { pointerType: 'touch' });
    });
    expect(isHidden()).toBe(true);
  });

  it('controls-layer pointerMove with pointerType mouse reveals hidden controls', () => {
    const { layer, handleRef, isHidden } = setup();
    act(() => handleRef.current!.hide());
    expect(isHidden()).toBe(true);

    act(() => {
      fireEvent.pointerMove(layer(), { pointerType: 'mouse' });
    });
    expect(isHidden()).toBe(false);
  });
});
