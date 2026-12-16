/**
 * PlayerControls — file-open platform gate.
 * ---------------------------------------------------------------------------
 * The header folder button ("Buka berkas") must pick differently per platform:
 *
 *   Desktop Tauri : native dialog → absolute path → `onFileOpenPath` (libmpv).
 *                   A WebView2 `<input type=file>` has no path, so a desktop
 *                   pick made through the input can only reach the HTML
 *                   element — silent audio-only playback for HEVC 4:4:4 10-bit.
 *   Android       : `<input type=file>` unchanged (`content://` comes from the
 *                   dialog there, and paths are routed by PlayerApp).
 *   Browser       : `<input type=file>` unchanged.
 *
 * A cancelled desktop dialog must select nothing (never fall through to the
 * HTML input, which would open a second picker).
 * ---------------------------------------------------------------------------
 */

import { describe, it, expect, mock, vi, beforeEach, afterEach } from 'bun:test';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/react';
import type { ComponentProps, RefObject } from 'react';

/** State the `@tauri-apps/plugin-dialog` fake reads on every call. */
const dialog = {
  calls: [] as Record<string, unknown>[],
  response: null as string | null,
};

mock.module('@tauri-apps/plugin-dialog', () => ({
  open: async (options: Record<string, unknown>) => {
    dialog.calls.push(options);
    return dialog.response;
  },
}));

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
} as unknown as ControlsProps['dict'];

const FILE_LABEL = 'Buka berkas';

/** The same accept string PlayerApp gives the control layer. */
const FILE_ACCEPT = 'video/*,audio/*,.mkv,.mp4,.mp3,.flac,.srt,.vtt,.ass';

function setDesktop(browser: boolean): void {
  const target = window as unknown as Record<string, unknown>;
  if (browser) delete target.__TAURI_INTERNALS__;
  else target.__TAURI_INTERNALS__ = {};
}

function setAndroid(android: boolean): void {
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

describe('PlayerControls — file-open platform gate', () => {
  let inputClick: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dialog.calls = [];
    dialog.response = null;
    setAndroid(false);
    setDesktop(false);
    inputClick = vi
      .spyOn(HTMLInputElement.prototype, 'click')
      .mockImplementation(() => {});
    global.ResizeObserver = vi.fn(function () {
      return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
    }) as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it('desktop: opens the native dialog and routes the absolute path', async () => {
    dialog.response = 'Z:\\media\\Kimi no Na wa.mkv';
    const onFileOpen = vi.fn();
    const onFileOpenPath = vi.fn();
    const { getByTitle } = renderControls({
      onFileOpen,
      onFileOpenPath,
      fileAccept: FILE_ACCEPT,
      fileOpenLabel: FILE_LABEL,
    });

    fireEvent.click(getByTitle(FILE_LABEL));

    await waitFor(() => expect(onFileOpenPath).toHaveBeenCalledTimes(1));
    // path + basename, exactly what `handleMediaSelectPath` consumes.
    expect(onFileOpenPath).toHaveBeenCalledWith(
      'Z:\\media\\Kimi no Na wa.mkv',
      'Kimi no Na wa.mkv',
    );
    // No `File` route and no HTML picker: the desktop pick is path-only.
    expect(onFileOpen).not.toHaveBeenCalled();
    expect(inputClick).not.toHaveBeenCalled();
    expect(dialog.calls).toHaveLength(1);
    expect(dialog.calls[0]).toMatchObject({
      multiple: false,
      directory: false,
    });
  });

  it('desktop: only media extensions are offered (no subtitle-as-media pick)', async () => {
    dialog.response = null;
    const { getByTitle } = renderControls({
      onFileOpen: vi.fn(),
      onFileOpenPath: vi.fn(),
      fileAccept: FILE_ACCEPT,
      fileOpenLabel: FILE_LABEL,
    });

    fireEvent.click(getByTitle(FILE_LABEL));

    await waitFor(() => expect(dialog.calls).toHaveLength(1));
    const filters = (
      dialog.calls[0] as {
        filters?: { name?: string; extensions?: string[] }[];
      }
    ).filters;
    const extensions = filters?.[0]?.extensions ?? [];
    expect(extensions.length).toBeGreaterThan(0);
    expect(extensions).toContain('mkv');
    expect(extensions).toContain('mp4');
    // Subtitles cannot be loaded from a path on desktop.
    expect(extensions).not.toContain('srt');
    expect(extensions).not.toContain('ass');
  });

  it('desktop: a cancelled dialog selects nothing and opens no second picker', async () => {
    dialog.response = null;
    const onFileOpen = vi.fn();
    const onFileOpenPath = vi.fn();
    const { getByTitle } = renderControls({
      onFileOpen,
      onFileOpenPath,
      fileAccept: FILE_ACCEPT,
      fileOpenLabel: FILE_LABEL,
    });

    fireEvent.click(getByTitle(FILE_LABEL));

    await waitFor(() => expect(dialog.calls).toHaveLength(1));
    expect(onFileOpenPath).not.toHaveBeenCalled();
    expect(onFileOpen).not.toHaveBeenCalled();
    expect(inputClick).not.toHaveBeenCalled();
  });

  it('android: keeps the HTML input flow and never opens the desktop dialog', async () => {
    setAndroid(true);
    const onFileOpen = vi.fn();
    const onFileOpenPath = vi.fn();
    const { getByTitle } = renderControls({
      onFileOpen,
      onFileOpenPath,
      fileAccept: FILE_ACCEPT,
      fileOpenLabel: FILE_LABEL,
    });

    fireEvent.click(getByTitle(FILE_LABEL));

    expect(inputClick).toHaveBeenCalledTimes(1);
    expect(dialog.calls).toHaveLength(0);
    expect(onFileOpenPath).not.toHaveBeenCalled();
    expect(onFileOpen).not.toHaveBeenCalled();
  });

  it('browser: keeps the HTML input flow and never opens the desktop dialog', async () => {
    setDesktop(true);
    const onFileOpenPath = vi.fn();
    const { getByTitle } = renderControls({
      onFileOpen: vi.fn(),
      onFileOpenPath,
      fileAccept: FILE_ACCEPT,
      fileOpenLabel: FILE_LABEL,
    });

    fireEvent.click(getByTitle(FILE_LABEL));

    expect(inputClick).toHaveBeenCalledTimes(1);
    expect(dialog.calls).toHaveLength(0);
    expect(onFileOpenPath).not.toHaveBeenCalled();
  });
});