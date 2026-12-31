/**
 * PlayerControls — touch centered play/pause hit area.
 * ---------------------------------------------------------------------------
 * Touch surface tap policy (surfaceClickEffect): hidden overlay → reveal;
 * visible overlay → hide (never toggle play). Play/pause on touch while the
 * overlay is visible lives on a transparent center hit area (104px) that only
 * touch devices render, and that must not swallow taps while hidden.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'bun:test';
import { render, cleanup, fireEvent } from '@testing-library/react';
import { createRef, type ComponentProps, type RefObject } from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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

function setup(options: {
  isTouchDevice: boolean;
  isPlaying?: boolean;
  onTogglePlayback?: () => void;
}) {
  const surface = document.createElement('div');
  document.body.appendChild(surface);

  const mediaRef = { current: makeVideo() } as RefObject<
    HTMLMediaElement | null
  >;
  const surfaceRef = { current: surface } as RefObject<HTMLDivElement | null>;
  const handleRef = createRef<PlayerControlsHandle>();

  const utils = render(
    <PlayerControls
      ref={handleRef}
      mediaRef={mediaRef}
      surfaceRef={surfaceRef}
      isPlaying={options.isPlaying ?? true}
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
      onTogglePlayback={options.onTogglePlayback ?? (() => {})}
      isTouchDevice={options.isTouchDevice}
      reducedMotion
    />,
  );

  const centerHit = () =>
    utils.container.querySelector(
      '.entei-controls-center-hit',
    ) as HTMLButtonElement | null;

  return { ...utils, centerHit, handleRef };
}

describe('PlayerControls — touch center hit area', () => {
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

  it('touch + playing: renders transparent center hit with Pause label', () => {
    const { centerHit } = setup({ isTouchDevice: true, isPlaying: true });
    const hit = centerHit();
    expect(hit).not.toBeNull();
    expect(hit!.textContent).toBe('');
    expect(hit!.getAttribute('aria-label')).toBe('Pause');
  });

  it('touch + paused: center hit label switches to Play', () => {
    const { centerHit } = setup({ isTouchDevice: true, isPlaying: false });
    expect(centerHit()!.getAttribute('aria-label')).toBe('Play');
  });

  it('touch: tapping center hit toggles playback and does not hide overlay', () => {
    const onTogglePlayback = vi.fn();
    const { centerHit, container } = setup({
      isTouchDevice: true,
      onTogglePlayback,
    });
    fireEvent.click(centerHit()!);
    expect(onTogglePlayback).toHaveBeenCalledTimes(1);
    const layer = container.querySelector('.entei-controls-layer')!;
    expect(layer.classList.contains('entei-controls-layer--hidden')).toBe(
      false,
    );
  });

  it('desktop: no center hit is rendered (surface click behavior unchanged)', () => {
    const { centerHit } = setup({ isTouchDevice: false });
    expect(centerHit()).toBeNull();
  });

  it('CSS: center hit is invisible and disabled while overlay is hidden', () => {
    const webRoot = fileURLToPath(new URL('..', import.meta.url));
    const css = readFileSync(join(webRoot, 'src/styles/player.css'), 'utf8');
    expect(css).toContain('.entei-controls-layer .entei-controls-center-hit');
    expect(css).toMatch(
      /\.entei-controls-layer--hidden \.entei-controls-center-hit\s*\{[^}]*pointer-events:\s*none/,
    );
  });
});
