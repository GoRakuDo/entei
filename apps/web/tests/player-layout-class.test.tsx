/**
 * Regression tests for PlayerApp layout class toggling.
 * ---------------------------------------------------------------------------
 * Reviewer P2: Proves the correct entei-player-layout class is applied:
 *  1) Mobile render with media + subtitle panel visible → --with-panel
 *  2) Timeline control toggles panel → --no-panel
 *
 * Uses mock matchMedia <768px (mobile) so the test does NOT depend on
 * layout geometry or jsdom window dimensions.
 * ---------------------------------------------------------------------------
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'bun:test';
import { render, cleanup, fireEvent, act, screen } from '@testing-library/react';
import type { Ref } from 'react';

// --- Capture callbacks from mocked PlayerControls ---
const capture = vi.hoisted(() => ({
  onMediaSelect: null as ((file: File) => void) | null,
  onToggleSubtitlePanel: null as (() => void) | null,
  onToggleSpeedPanel: null as (() => void) | null,
  isSubtitlePanelVisible: true,
}));

// --- Mocks for heavy dependencies ---
const mocks = vi.hoisted(() => ({
  runAnkiConnectionFlow: vi.fn(),
  ankiConnectClientCtor: vi.fn(),
  ankiExportClientCtor: vi.fn(),
}));

vi.mock('@/features/player/anki-connect', () => ({
  AnkiConnectClient: mocks.ankiConnectClientCtor,
  runAnkiConnectionFlow: mocks.runAnkiConnectionFlow,
  AnkiConnectError: class AnkiConnectError extends Error {
    state: string;
    constructor(m: string, s: string) {
      super(m);
      this.state = s;
    }
  },
}));

vi.mock('@/features/player/anki-miner-preferences', () => ({
  readAnkiMinerPreferences: vi.fn(() => ({
    presetName: 'Default',
    ankiConnectUrl: 'http://127.0.0.1:8765',
    deck: 'Japanese',
    noteType: 'Basic',
    fields: {
      sentence: 'Front',
      definition: null,
      image: null,
      audio: null,
      word: null,
      source: null,
      tags: null,
    },
    exportMode: 'new',
  })),
  writeAnkiMinerPreferences: vi.fn(),
}));

vi.mock('@/features/player/anki-export-client', () => ({
  AnkiExportClient: mocks.ankiExportClientCtor,
  blobToBase64: vi.fn(),
  generateMediaFilename: vi.fn(() => 'test_file.webm'),
}));

vi.mock('@/features/player/screenshot-capture', () => ({
  captureVideoFrame: vi.fn(),
}));

vi.mock('@/features/player/audio-clip', () => ({
  checkAudioClipCapabilities: vi.fn(() => ({
    supported: true,
    mimeType: 'audio/webm;codecs=opus',
  })),
  recordAudioClip: vi.fn(),
  cancelActiveRecording: vi.fn(),
}));

vi.mock('@/features/player/subtitle-interval', () => ({
  selectCueTextInRange: vi.fn(() => ''),
}));

vi.mock('@/features/player/preferences', () => ({
  readPlayerPreferences: vi.fn(() => ({
    volume: 1,
    playbackRate: 1,
    captionDisplayMode: 'visible',
  })),
  writePlayerPreferences: vi.fn(),
}));

vi.mock('@/features/player/media-url', () => ({
  createMediaUrl: vi.fn((file: File) => URL.createObjectURL(file)),
  revokeUrl: vi.fn(),
  MEDIA_ACCEPT: '.mp4,.webm',
  SUBTITLE_ACCEPT: '.srt,.vtt',
  classifyMediaFile: vi.fn(() => ({ kind: 'video' as const, ext: 'mp4' })),
  classifyMediaError: vi.fn(),
  isVideoFile: vi.fn(() => false),
  isAudioFile: vi.fn(() => false),
  isSubtitleFile: vi.fn(() => false),
  getFileExtension: vi.fn(() => 'mp4'),
}));

vi.mock('@/features/player/subtitle-reader', () => ({
  parseSubtitle: vi.fn(() => ({ cues: [], errors: [] })),
  findActiveCue: vi.fn(() => null),
}));

// control-helpers is NOT mocked: it is a pure module with no imports, and the
// rate-surface decision (resolveRateUiMode) has to be the real one here — this
// file pins the PlayerApp <-> PlayerControls agreement about which surface the
// Gauge opens (PlayerControls itself is mocked below).

vi.mock('@/features/player/use-keyboard-shortcuts', () => ({
  useKeyboardShortcuts: vi.fn(),
}));

vi.mock('@/features/player/mining-preview', () => ({
  captureMiningScreenshot: vi.fn(),
  captureMiningAudio: vi.fn(),
  cancelMiningCapture: vi.fn(),
}));

vi.mock('@/features/player/mining-viewport', () => ({
  selectRangeFromCue: vi.fn(() => ({ start: 0, end: 1 })),
}));

vi.mock('@/features/player/anki-miner-preferences', () => ({
  readAnkiMinerPreferences: vi.fn(() => ({
    presetName: 'Default',
    ankiConnectUrl: 'http://127.0.0.1:8765',
    deck: 'Japanese',
    noteType: 'Basic',
    fields: {
      sentence: 'Front',
      definition: null,
      image: null,
      audio: null,
      word: null,
      source: null,
      tags: null,
    },
    exportMode: 'new',
  })),
  writeAnkiMinerPreferences: vi.fn(),
}));

vi.mock('@/features/player/mining-history', () => ({
  readHistory: vi.fn(() => []),
}));

vi.mock('@/features/player/mining-history-write', () => ({
  writeHistory: vi.fn(),
}));

vi.mock('@/features/player/video-clip', () => ({
  recordVideoClip: vi.fn(),
  checkVideoClipSupport: vi.fn(() => ({ supported: false })),
}));

// --- Mock PlayerControls: render ONLY the Timeline toggle button ---
// This lets us test the actual PlayerApp → layoutClass state wiring
// without pulling in the full control tree (Radix dialogs, sliders, etc.).
vi.mock('@/components/player/PlayerControls', () => ({
  PlayerControls: vi.fn((props: Record<string, unknown>) => {
    capture.onToggleSubtitlePanel = props.onToggleSubtitlePanel as () => void;
    capture.onToggleSpeedPanel = props.onToggleSpeedPanel as () => void;
    const visible = props.isSubtitlePanelVisible as boolean;
    capture.isSubtitlePanelVisible = visible;

    return (
      <div className="entei-test-controls">
        <button
          type="button"
          className="entei-controls-timeline-btn"
          aria-pressed={visible}
          aria-label={visible ? 'Hide timeline' : 'Show timeline'}
          onClick={() => {
            (props.onToggleSubtitlePanel as () => void)?.();
          }}
        >
          Timeline
        </button>
      </div>
    );
  }),
}));

vi.mock('@/components/player/ScreenshotPreviewDialog', () => ({
  ScreenshotPreviewDialog: vi.fn(() => null),
}));

vi.mock('@/components/player/AudioClipPreviewDialog', () => ({
  AudioClipPreviewDialog: vi.fn(() => null),
}));

vi.mock('@/components/player/MiningPreviewDialog', () => ({
  MiningPreviewDialog: vi.fn(() => null),
}));

vi.mock('@/components/player/AnkiAppendPanel', () => ({
  AnkiAppendPanel: vi.fn(() => null),
}));

vi.mock('@/components/player/SubtitlePanel', () => ({
  SubtitlePanel: vi.fn(() => null),
}));

vi.mock('@/components/player/SubtitleOverlay', () => ({
  SubtitleOverlay: vi.fn(() => null),
}));

vi.mock('@/components/player/VideoPlayer', () => ({
  VideoPlayer: vi.fn(() => null),
}));

vi.mock('@/components/player/MediaPicker', () => ({
  MediaPicker: vi.fn((props: Record<string, unknown>) => {
    if (typeof props.onSelect === 'function') {
      capture.onMediaSelect = props.onSelect as (file: File) => void;
    }
    return null;
  }),
}));

vi.mock('@/components/player/RightPanel', () => ({
  RightPanel: vi.fn((props: Record<string, unknown>) => {
    if (!props.visible) return null;
    return (
      <div data-testid="right-panel">
        RightPanel
      </div>
    );
  }),
}));

vi.mock('@i18n/index', () => ({
  getDictionary: vi.fn(() => ({
    hub: { systemLabel: '', lead: '' },
    player: { title: '', description: '', cta: '', },
    playerUI: new Proxy(
      {},
      {
        get: (_target, prop) =>
          prop === 'timelineHide'
            ? 'Hide timeline'
            : prop === 'timelineShow'
              ? 'Show timeline'
              : prop === 'rateAriaLabel'
                ? 'Rate'
                : prop === 'rateLabel'
                  ? 'Kecepatan'
                  : prop === 'playModeLabel'
                    ? 'Mode Pemutaran'
                    : prop === 'rateCloseLabel'
                      ? 'Tutup'
                      : '',
      },
    ),
    reader: { title: '', description: '', status: '' },
    privacy: { local: '' },
    nav: { backToGorakudo: '', backToHome: '', skipToMain: '' },
    language: { selectLabel: '' },
    playerPage: { title: '', lead: '', backToHome: '' },
    notFound: { title: '', lead: '', backToHome: '' },
  })),
}));

vi.mock('@i18n/types', () => ({
  LOCALE_CHANGE_EVENT: 'entei:locale-change',
}));

vi.mock('@i18n/locale-events', () => ({
  LOCALE_CHANGE_EVENT: 'entei:locale-change',
}));

// Import AFTER mocks
import PlayerApp from '@/components/player/PlayerApp';
import { VideoPlayer } from '@/components/player/VideoPlayer';

beforeEach(() => {
  vi.useFakeTimers();
  capture.onMediaSelect = null;
  capture.onToggleSubtitlePanel = null;
  capture.onToggleSpeedPanel = null;
  capture.isSubtitlePanelVisible = true;
  mocks.runAnkiConnectionFlow.mockReset();
  mocks.ankiConnectClientCtor.mockReset();
  mocks.ankiExportClientCtor.mockReset();
  mocks.ankiConnectClientCtor.mockImplementation(function () {
    return {};
  });

  // Mock matchMedia for mobile (< 768px)
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches:
      query === '(min-width: 768px)'
        ? false // not desktop
        : query === '(orientation: landscape) and (max-height: 500px)'
          ? false
          : false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));

  // JSDOM lacks ResizeObserver
  global.ResizeObserver = vi.fn(function () {
    return {
      observe: vi.fn(),
      unobserve: vi.fn(),
      disconnect: vi.fn(),
    };
  });
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
});

// Helper: load a fake media file via the captured MediaPicker callback
function loadMedia() {
  const file = new File(['fake'], 'test.mp4', { type: 'video/mp4' });
  act(() => {
    capture.onMediaSelect?.(file);
  });
}

describe('PlayerApp layout class — mobile', () => {
  describe('PlayerApp layout class — landscape immersive', () => {
  it('renders --no-panel when isLandscapeImmersive is true even with subtitle panel visible', async () => {
    mocks.runAnkiConnectionFlow.mockResolvedValue({
      decks: ['Japanese'],
      models: ['Basic'],
      requireApiKey: false,
    });

    // Override matchMedia: landscape immersive query returns true
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches:
        query === '(min-width: 768px)'
          ? false // phone, not desktop
          : query === '(orientation: landscape) and (max-height: 500px)'
            ? true // landscape immersive active
            : false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));

    const { container } = render(<PlayerApp />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    loadMedia();

    // In landscape immersive the RightPanel is CSS-hidden (player.css landscape query),
    // so layout must be --no-panel (no empty side column) even though isSubtitlePanelVisible is true.
    expect(
      container.querySelector('.entei-player-layout--with-panel'),
    ).toBeNull();
    expect(
      container.querySelector('.entei-player-layout--no-panel'),
    ).not.toBeNull();
  });
});

it('renders --with-panel when media loaded and subtitle panel visible', async () => {
    mocks.runAnkiConnectionFlow.mockResolvedValue({
      decks: ['Japanese'],
      models: ['Basic'],
      requireApiKey: false,
    });

    const { container } = render(<PlayerApp />);

    // Flush microtasks so background connection resolves
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // Load media
    loadMedia();

    // Mobile path: hasMedia && !(isDesktop && !isLandscapeImmersive && isSubtitlePanelVisible)
    // → uses layoutClass div
    const layoutDiv = container.querySelector(
      '.entei-player-layout--with-panel',
    );
    expect(layoutDiv).not.toBeNull();
  });

  it('Android portrait speed view: swaps only the video frame for the speed sheet and Tutup restores it', async () => {
    mocks.runAnkiConnectionFlow.mockResolvedValue({
      decks: ['Japanese'],
      models: ['Basic'],
      requireApiKey: false,
    });

    const { container } = render(<PlayerApp />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    loadMedia();

    // Standard player: controls layer (title / seek / transport / icons) and
    // the subtitle right panel are mounted, no speed sheet.
    expect(container.querySelector('.entei-test-controls')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="right-panel"]'),
    ).not.toBeNull();
    expect(container.querySelector('.entei-speed-area')).toBeNull();

    // Gauge tap on Android portrait.
    act(() => {
      capture.onToggleSpeedPanel?.();
    });

    // The controls layer stays MOUNTED (state preserved) but the surface gets
    // the --speed class whose CSS hides it completely; the right panel is
    // untouched.
    expect(container.querySelector('.entei-test-controls')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="right-panel"]'),
    ).not.toBeNull();
    expect(capture.isSubtitlePanelVisible).toBe(true);

    // Only the video frame's surface gets the speed sheet: the speed area is
    // INSIDE `.entei-player-media-area` (the 16:9 media frame), not in the
    // layout/right-panel area.
    const mediaArea = container.querySelector('.entei-player-media-area');
    const surface = container.querySelector('.entei-player-surface');
    const speedArea = container.querySelector('.entei-speed-area');
    expect(mediaArea).not.toBeNull();
    expect(surface).not.toBeNull();
    // The --speed class hides the controls layer and drops on Tutup.
    expect(surface?.classList.contains('entei-player-surface--speed')).toBe(
      true,
    );
    expect(speedArea).not.toBeNull();
    expect(speedArea?.parentElement).toBe(surface);
    expect(mediaArea?.contains(speedArea as Node)).toBe(true);
    expect(speedArea?.querySelector('.entei-rate-sheet')).not.toBeNull();
    expect(screen.getByRole('slider', { name: 'Rate' })).toBeTruthy();
    expect(
      screen.getByRole('slider', { name: 'Mode Pemutaran' }),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Tutup' })).toBeTruthy();
    // The media surface (the 16:9 video frame) stays mounted behind the sheet.
    expect(surface).not.toBeNull();

    // Tutup: the speed sheet disappears, the --speed class is dropped so the
    // controls layer shows again, everything else was never removed.
    fireEvent.click(screen.getByRole('button', { name: 'Tutup' }));
    expect(container.querySelector('.entei-speed-area')).toBeNull();
    expect(surface?.classList.contains('entei-player-surface--speed')).toBe(
      false,
    );
    expect(container.querySelector('.entei-test-controls')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="right-panel"]'),
    ).not.toBeNull();
    expect(surface).not.toBeNull();
  });

  it('pauses playback when the speed view opens and never resumes on Tutup', async () => {
    mocks.runAnkiConnectionFlow.mockResolvedValue({
      decks: ['Japanese'],
      models: ['Basic'],
      requireApiKey: false,
    });

    // Mount a real <video> so PlayerApp's callback ref populates its media ref.
    vi.mocked(VideoPlayer).mockImplementation(((props: {
      ref?: Ref<HTMLVideoElement>;
    }) => <video ref={props.ref} />) as never);

    const pauseSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'pause')
      .mockImplementation(() => {});
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play');

    try {
      const { container } = render(<PlayerApp />);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      loadMedia();
      expect(container.querySelector('video')).not.toBeNull();

      act(() => {
        capture.onToggleSpeedPanel?.();
      });
      expect(pauseSpy).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: 'Tutup' }));
      // Closing restores the UI but leaves the transport paused.
      expect(pauseSpy).toHaveBeenCalledTimes(1);
      expect(playSpy).not.toHaveBeenCalled();
    } finally {
      vi.mocked(VideoPlayer).mockImplementation((() => null) as never);
    }
  });

  it('opens the same frame overlay speed menu in landscape (no Dialog)', async () => {
    mocks.runAnkiConnectionFlow.mockResolvedValue({
      decks: ['Japanese'],
      models: ['Basic'],
      requireApiKey: false,
    });

    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(orientation: landscape)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));

    const { container } = render(<PlayerApp />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    loadMedia();

    act(() => {
      capture.onToggleSpeedPanel?.();
    });

    // Landscape uses the SAME player-frame overlay as portrait — never a
    // Dialog/modal. The controls layer stays mounted but is hidden by CSS.
    const surface = container.querySelector('.entei-player-surface');
    const speedArea = container.querySelector('.entei-speed-area');
    expect(speedArea).not.toBeNull();
    expect(speedArea?.parentElement).toBe(surface);
    expect(surface?.classList.contains('entei-player-surface--speed')).toBe(
      true,
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(container.querySelector('.entei-test-controls')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="right-panel"]'),
    ).not.toBeNull();

    // Tutup closes the overlay and restores the controls.
    fireEvent.click(screen.getByRole('button', { name: 'Tutup' }));
    expect(container.querySelector('.entei-speed-area')).toBeNull();
    expect(surface?.classList.contains('entei-player-surface--speed')).toBe(
      false,
    );
  });

  it('switches to --no-panel when Timeline control hides the panel', async () => {
    mocks.runAnkiConnectionFlow.mockResolvedValue({
      decks: ['Japanese'],
      models: ['Basic'],
      requireApiKey: false,
    });

    const { container } = render(<PlayerApp />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    loadMedia();

    // Confirm initial state
    expect(
      container.querySelector('.entei-player-layout--with-panel'),
    ).not.toBeNull();
    expect(
      container.querySelector('.entei-player-layout--no-panel'),
    ).toBeNull();

    // Click Timeline button to hide panel
    const timelineBtn = container.querySelector(
      '.entei-controls-timeline-btn',
    ) as HTMLButtonElement;
    expect(timelineBtn).not.toBeNull();
    expect(timelineBtn.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(timelineBtn);

    // Now should be --no-panel
    expect(
      container.querySelector('.entei-player-layout--with-panel'),
    ).toBeNull();
    expect(
      container.querySelector('.entei-player-layout--no-panel'),
    ).not.toBeNull();

    // Timeline button aria-pressed updated
    expect(timelineBtn.getAttribute('aria-pressed')).toBe('false');
  });
});

// Regression: Android in the DESKTOP layout (tablet, landscape, >=768px).
// PlayerControls resolves the surface with resolveRateUiMode(isAndroid(), ...),
// which returns 'panel' on Android regardless of the layout — the Gauge there is
// a toggle, not a Popover. PlayerApp used to gate the overlay on `!isDesktopLayout`
// alone, so the toggle flipped a state nothing rendered and the Gauge looked dead.
describe('PlayerApp — Android desktop layout speed panel', () => {
  it('opens the frame overlay speed menu on an Android tablet in the desktop layout', async () => {
    mocks.runAnkiConnectionFlow.mockResolvedValue({
      decks: ['Japanese'],
      models: ['Basic'],
      requireApiKey: false,
    });

    // Tablet landscape: desktop layout, wide viewport, not immersive.
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(min-width: 768px)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));

    const { container } = render(<PlayerApp />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    loadMedia();

    // Desktop layout is in effect: the resizable panel group, not the mobile
    // `.entei-player-layout` branch.
    expect(container.querySelector('.entei-resizable-group')).not.toBeNull();
    expect(
      container.querySelector('.entei-player-layout--with-panel'),
    ).toBeNull();

    // Now the SAME window is an Android tablet. isAndroid() is read while
    // rendering, so one ordinary state update (the Timeline toggle) is enough
    // for the derivation to run on Android in the desktop layout.
    const target = window as unknown as Record<string, unknown>;
    const originalUserAgent = window.navigator.userAgent;
    target.__TAURI_INTERNALS__ = {};
    Object.defineProperty(window.navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Linux; Android 13; SM-X700) AppleWebKit/537.36',
      configurable: true,
    });

    try {
      act(() => {
        capture.onToggleSubtitlePanel?.();
      });

      // The desktop layout is unchanged…
      expect(container.querySelector('.entei-resizable-group')).not.toBeNull();

      // …and the Gauge still opens the overlay sheet (it used to flip a state
      // that nothing rendered, because the gate was `!isDesktopLayout`).
      act(() => {
        capture.onToggleSpeedPanel?.();
      });

      const surface = container.querySelector('.entei-player-surface');
      const speedArea = container.querySelector('.entei-speed-area');
      expect(speedArea).not.toBeNull();
      expect(speedArea?.parentElement).toBe(surface);
      expect(surface?.classList.contains('entei-player-surface--speed')).toBe(
        true,
      );
      expect(screen.getByRole('slider', { name: 'Rate' })).toBeTruthy();

      // Tutup closes it again (the overlay owns its own dismissal).
      fireEvent.click(screen.getByRole('button', { name: 'Tutup' }));
      expect(container.querySelector('.entei-speed-area')).toBeNull();
    } finally {
      Object.defineProperty(window.navigator, 'userAgent', {
        value: originalUserAgent,
        configurable: true,
      });
      delete target.__TAURI_INTERNALS__;
    }
  });
});
