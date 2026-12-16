/**
 * PlayerControls — Custom control layer for both video and audio.
 * ---------------------------------------------------------------------------
 * P1.1 Custom Control Layer:
 * - Top-left: media name (ellipsis + title) [Fix #1]
 * - Top-right: Timeline toggle (settings live in the global nav dialog)
 * - Bottom: seek slider, play/pause, timestamps, volume, rate, fullscreen
 * - Visibility: auto-hide on idle (desktop + playing), throttled pointer [Fix #6]
 * - Seek: isSeeking prevents timeupdate overwriting drag [Fix #7]
 * - Volume: touch opens slider, click toggles mute [Fix #5]
 * - Fullscreen: standard + webkit fallback via helpers [Fix #3]
 * - Keyboard: Space/Enter on buttons doesn't fire global shortcuts
 * - Accessibility: ARIA labels, focus-visible, 44px targets, reduced motion
 * --------------------------------------------------------------------------- */
'use client';

import {
  useState,
  useRef,
  useCallback,
  useEffect,
  useMemo,
  forwardRef,
  useImperativeHandle,
  type CSSProperties,
  type RefObject,
} from 'react';
import {
  Play,
  Pause,
  Volume2,
  VolumeX,
  Gauge,
  Maximize2,
  Minimize2,
  Timeline,
  ClosedCaption,
  Captions,
  CaptionsOff,
  Pickaxe,
  FolderOpenDot,
} from 'lucide-react';
import type { Dictionary } from '@i18n/types';
import { Slider } from '@/components/player/ui/slider';
import {
  Popover,
  PopoverTrigger,
  PopoverContent,
} from '@/components/player/ui/popover';
import {
  formatTime,
  clampSeek,
  toggleMute,
  computeBufferedEnd,
  BUFFERED_POLL_INTERVAL_MS,
  RATE_SLIDER_MIN,
  RATE_SLIDER_MAX,
  RATE_SLIDER_STEP,
  quantizePlaybackRate,
  resolvePlaybackRate,
  PLAY_MODE_ORDER,
  playModeToSliderIndex,
  sliderIndexToPlayMode,
  nextControlsVisibility,
  shouldScheduleAutoHide,
  requestFullscreenCompat,
  exitFullscreenCompat,
  type VisibilityEvent,
  type CaptionDisplayMode,
  type PlayMode,
} from '@/features/player/control-helpers';
import { AUDIO_EXTENSIONS, VIDEO_EXTENSIONS } from '@/features/player/media-url';
import { isAndroid, isTauri, mpvSeek } from '@/features/player/tauri-bridge';
import { acceptToExtensions, pathFileName } from '@/components/player/MediaPicker';

/**
 * Minimum interval between live-scrub seeks while dragging the track.
 * Continuous pointermove on a Range stream would otherwise churn in-flight
 * requests; ~70ms still feels continuous to the eye.
 */
const SEEK_DRAG_THROTTLE_MS = 70;

interface PlayerControlsProps {
  mediaRef: RefObject<HTMLMediaElement | null>;
  surfaceRef: RefObject<HTMLDivElement | null>;
  isPlaying: boolean;
  isLoading: boolean;
  error: string | null;
  hasMedia: boolean;
  mediaType: 'video' | 'audio' | null;
  /**
   * P1: Stable media identity (the media URL). The listener effect uses this
   * as a dependency so it reattaches when the media element changes (video↔audio
   * switch, new file). mediaRef is a React ref object whose identity never changes,
   * so it alone cannot trigger reattachment.
   */
  mediaKey: string;
  dict: Dictionary['playerUI'];
  /** Fix #1: Displayed top-left with ellipsis + title tooltip. */
  mediaName: string;
  isSubtitlePanelVisible: boolean;
  onToggleSubtitlePanel: () => void;
  // P1.3a.2: Caption display mode
  captionDisplayMode: CaptionDisplayMode;
  onCycleCaptionMode: () => void;
  volume: number;
  onVolumeChange: (volume: number) => void;
  playbackRate: number;
  onPlaybackRateChange: (rate: number) => void;
  /**
   * Play/pause intent. The parent owns the transport: it drives libmpv in
   * desktop native mode — where the HTML element cannot decode the source and
   * therefore never fires its own play/pause events — and the media element
   * otherwise. The control layer must never call `media.play()` itself.
   */
  onTogglePlayback: () => void;
  // P2.1: Playback mode
  playMode?: PlayMode;
  onPlayModeChange?: (mode: PlayMode) => void;
  isTouchDevice: boolean;
  /** Mobile viewport hides volume controls; desktop touch devices stay unchanged. */
  isMobileViewport?: boolean;
  reducedMotion: boolean;
  /** AM-4: Called when the Mine button is pressed. */
  onMine?: () => void;
  /** AM-4: Whether mining is currently possible (active cue + not already mining/capturing). */
  canMine?: boolean;
  /** AM-4: Whether a mining capture is currently in flight. */
  isMining?: boolean;
  /** Called when the file-open button selects a file (routed by PlayerApp). */
  onFileOpen?: (file: File) => void;
  /**
   * Tauri desktop only: the native dialog pick as an absolute path + basename.
   * A WebView2 `<input type=file>` never exposes the path (tauri#11156), so the
   * pick can only reach the HTML element — which cannot decode HEVC 4:4:4
   * 10-bit, leaving audio-only playback. This route sends the path to libmpv.
   */
  onFileOpenPath?: (path: string, name: string) => void;
  /** Accept attribute for the file input. */
  fileAccept?: string;
  /** Localized aria-label for the file-open button. */
  fileOpenLabel?: string;
  /** Native mpv clock (seconds). While mpv renders, the HTML element may
   *  never report a position (WebView2 cannot decode HEVC 4:4:4 10-bit /
   *  FLAC), so the parent supplies `time-pos` and it wins over the element. */
  externalTime?: number | null;
  /** Native mpv media duration (seconds), same rationale as `externalTime`. */
  externalDuration?: number | null;
  /**
   * libmpv owns the picture, the sound and the clock. The HTML element is
   * then a passive shim: its own time events must never write the position,
   * because the engine's `externalTime` is the only clock that may.
   */
  nativeRender?: boolean;
}

export interface PlayerControlsHandle {
  /** P2: Imperatively reveal controls (e.g. on cue click while hidden). */
  show: () => void;
  /** Hide controls (used by touch surface tap to toggle off). */
  hide: () => void;
  /** Check if controls are currently visible (read-only check). */
  getVisible: () => boolean;
}

export const PlayerControls = forwardRef<
  PlayerControlsHandle,
  PlayerControlsProps
>(function PlayerControls(
  {
    mediaRef,
    surfaceRef,
    isPlaying,
    isLoading,
    error,
    hasMedia,
    mediaType,
    mediaKey,
    dict,
    mediaName,
    isSubtitlePanelVisible,
    onToggleSubtitlePanel,
    captionDisplayMode,
    onCycleCaptionMode,
    volume,
    onVolumeChange,
    playbackRate,
    onPlaybackRateChange,
    onTogglePlayback,
    playMode = 'normal',
    onPlayModeChange = () => {},
    isTouchDevice,
    isMobileViewport = false,
    reducedMotion,
    onMine,
    canMine,
    isMining,
    onFileOpen,
    onFileOpenPath,
    fileAccept,
    fileOpenLabel,
    externalTime = null,
    externalDuration = null,
    nativeRender = false,
  },
  ref,
) {
  // --- Local state ---
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  /** P1: End (seconds) of the buffered range covering the playhead. */
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [isVisible, setIsVisible] = useState(true);
  const [prevVolume, setPrevVolume] = useState(volume > 0 ? volume : 0.5);
  const [isVolumeOpen, setIsVolumeOpen] = useState(false);
  const [isRateOpen, setIsRateOpen] = useState(false);
  // Rate / play-mode sliders: Radix fires onValueChange on every drag frame.
  // The in-drag position lives in these local drafts so the readout follows
  // the finger, while the player is only called once on release (commit).
  const [rateDraft, setRateDraft] = useState<number | null>(null);
  const [playModeDraft, setPlayModeDraft] = useState<number | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fullscreenError, setFullscreenError] = useState<string | null>(null);
  // Fix #7: isSeeking prevents timeupdate from overwriting dragged seek value
  const [isSeeking, setIsSeeking] = useState(false);
  // Fix #1 (review): Dedicated seekValue for continuous drag position —
  // never passes value={[]}. seekStartFiredRef ensures showControls only fires once.
  const seekValueRef = useRef<number | null>(null);
  const seekStartFiredRef = useRef(false);
  /** Wrapper around the seek slider — used to measure the real track box. */
  const seekAreaRef = useRef<HTMLDivElement>(null);
  /** Active pointer id while the user drags directly on the track. */
  const seekDragPointerRef = useRef<number | null>(null);
  /** Timestamp of the last applied scrub seek (throttles pointermove). */
  const lastSeekApplyRef = useRef(0);
  // Fix #6: Ref for throttling pointer move
  const lastPointerMoveRef = useRef(0);

  // --- Refs ---
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  /**
   * Top / bottom chrome bars, measured so the subtitle overlay can retreat
   * out from under the controls while they are visible (see player.css
   * `--entei-player-chrome-top` / `--entei-player-chrome-bottom`).
   */
  const chromeTopRef = useRef<HTMLDivElement>(null);
  const chromeBottomRef = useRef<HTMLDivElement>(null);
  /**
   * Top-left media name: the clipped box and the measured text copy, so the
   * narrow-screen marquee only runs when the name is actually cut off.
   */
  const mediaNameBoxRef = useRef<HTMLSpanElement>(null);
  const mediaNameCopyRef = useRef<HTMLSpanElement>(null);
  const [isMediaNameTruncated, setIsMediaNameTruncated] = useState(false);
  /** Seconds per marquee loop — ~40px/s so very long names don't crawl. */
  const [mediaNameLoopSeconds, setMediaNameLoopSeconds] = useState(12);

  // --- Marquee the media name only when it is really clipped ---
  // Measured (not guessed from string length): the copy keeps its natural
  // text width inside the clipped box, so `copy > box` means the ellipsis is
  // on screen. Short names stay static; long ones scroll on narrow widths
  // (the animation itself is gated to narrow media queries in player.css).
  useEffect(() => {
    const box = mediaNameBoxRef.current;
    const copy = mediaNameCopyRef.current;
    if (!box || !copy) return;

    const measure = () => {
      const boxWidth = box.clientWidth;
      const copyWidth = copy.getBoundingClientRect().width;
      const truncated = boxWidth > 0 && copyWidth > boxWidth + 1;
      setIsMediaNameTruncated(truncated);
      if (truncated) {
        setMediaNameLoopSeconds(
          Math.min(30, Math.max(6, Math.round(copyWidth / 40))),
        );
      }
    };

    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    ro.observe(copy);
    return () => ro.disconnect();
  }, [mediaName]);

  // --- File open handler ---
  // Desktop routes the pick through the native dialog so an absolute path
  // reaches libmpv (a WebView2 file input yields a `File` with no path, which
  // can only feed the HTML element — audio-only for HEVC 4:4:4 10-bit).
  // Android and the browser keep the `<input type=file>` flow unchanged.
  const handleFileOpenClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      if (onFileOpenPath && isTauri() && !isAndroid()) {
        void (async () => {
          try {
            const { open } = await import('@tauri-apps/plugin-dialog');
            const label = fileOpenLabel ?? '';
            // Only media extensions: this app has no path-based subtitle
            // reader on desktop (subtitles go through the subtitle panel's
            // own input), so offering `.srt` here would load one as media.
            const extensions = acceptToExtensions(fileAccept ?? '').filter(
              (ext) => VIDEO_EXTENSIONS.has(ext) || AUDIO_EXTENSIONS.has(ext),
            );
            const picked = await open({
              multiple: false,
              directory: false,
              title: label,
              ...(extensions.length > 0
                ? { filters: [{ name: label, extensions }] }
                : {}),
            });
            if (typeof picked === 'string' && picked.length > 0) {
              onFileOpenPath(picked, pathFileName(picked));
            }
            // A cancelled dialog selects nothing — same as a cancelled input.
          } catch {
            // Dialog plugin unavailable: keep the browser picker reachable.
            fileInputRef.current?.click();
          }
        })();
        return;
      }
      fileInputRef.current?.click();
    },
    [fileAccept, fileOpenLabel, onFileOpenPath],
  );

  // --- Measure chrome heights → CSS vars on the player surface ---
  // While the controls are visible, the subtitle overlay retreats out from
  // under the top/bottom chrome (see player.css). Heights are MEASURED via
  // ResizeObserver, not hardcoded, so a responsive chrome or font-size change
  // keeps the retreat exact. The vars live on `.entei-player-surface`; when
  // the chrome is hidden (or absent) they are 0px so the overlay returns to
  // its resting position — the existing YouTube-style drop is untouched.
  useEffect(() => {
    const surface = surfaceRef?.current;
    if (!surface || !hasMedia) return;

    const measure = () => {
      // Only retreat while the controls are on screen; hidden chrome
      // contributes 0 so the overlay sits at its normal resting spot.
      const topH = isVisible
        ? (chromeTopRef.current?.offsetHeight ?? 0)
        : 0;
      const bottomH = isVisible
        ? (chromeBottomRef.current?.offsetHeight ?? 0)
        : 0;
      surface.style.setProperty(
        '--entei-player-chrome-top',
        `${Math.round(topH)}px`,
      );
      surface.style.setProperty(
        '--entei-player-chrome-bottom',
        `${Math.round(bottomH)}px`,
      );
    };

    measure();
    const targets = [chromeTopRef.current, chromeBottomRef.current].filter(
      (el): el is HTMLDivElement => el !== null,
    );
    const ro = new ResizeObserver(measure);
    for (const el of targets) ro.observe(el);
    return () => ro.disconnect();
  }, [surfaceRef, hasMedia, isVisible]);

  // Expose visibility to CSS so the overlay retreat only applies while the
  // chrome is actually on screen (`data-chrome-visible` on the surface).
  useEffect(() => {
    const surface = surfaceRef?.current;
    if (!surface || !hasMedia) return;
    if (isVisible) surface.setAttribute('data-chrome-visible', '');
    else surface.removeAttribute('data-chrome-visible');
  }, [surfaceRef, hasMedia, isVisible]);

  const handleFileInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (file && onFileOpen) {
        onFileOpen(file);
      }
      // Reset so selecting the same file again triggers onChange
      e.target.value = '';
    },
    [onFileOpen],
  );

  // --- Sync media time to state (paused during seek) ---
  // P1: mediaKey is the media URL — a stable identity for the current media.
  // When it changes (new file, video↔audio switch), this effect reattaches
  // listeners to the newly mounted element via mediaRef.current.
  useEffect(() => {
    // Native mpv mode: the element is a passive shim and the engine's
    // `externalTime` / `externalDuration` are the only clock. The element's
    // own timeupdate must never write the position — it fought the 200 ms
    // mpv poll and made the timestamp jump back and forth.
    if (nativeRender) return;

    // Reset state immediately when media changes to avoid stale display
    setCurrentTime(0);
    setDuration(0);

    const media = mediaRef.current;
    if (!media) return;
    const onTimeUpdate = () => {
      // Fix #7: Don't overwrite while user is dragging the seek slider
      if (!isSeeking) setCurrentTime(media.currentTime);
    };
    const onDurationChange = () => {
      const d = media.duration;
      setDuration(Number.isFinite(d) ? d : 0);
    };
    const onEnded = () => {
      setIsVisible(true);
      clearHideTimer();
    };
    const onError = () => {
      setIsVisible(true);
      clearHideTimer();
    };
    const onLoadedMetadata = () => {
      const d = media.duration;
      setDuration(Number.isFinite(d) ? d : 0);
    };

    media.addEventListener('timeupdate', onTimeUpdate);
    media.addEventListener('durationchange', onDurationChange);
    media.addEventListener('ended', onEnded);
    media.addEventListener('error', onError);
    media.addEventListener('loadedmetadata', onLoadedMetadata);
    onDurationChange();
    onTimeUpdate();

    return () => {
      media.removeEventListener('timeupdate', onTimeUpdate);
      media.removeEventListener('durationchange', onDurationChange);
      media.removeEventListener('ended', onEnded);
      media.removeEventListener('error', onError);
      media.removeEventListener('loadedmetadata', onLoadedMetadata);
    };
  }, [mediaRef, mediaKey, hasMedia, isSeeking, nativeRender]);

  // --- Native mpv clock (desktop) ---
  // While libmpv renders, the HTML element may never report a position
  // (WebView2 cannot decode HEVC 4:4:4 10-bit / FLAC), so the parent's
  // `time-pos` / `duration` reads win over the element's own events.
  useEffect(() => {
    if (externalTime === null || externalTime === undefined) return;
    if (isSeeking) return;
    setCurrentTime(externalTime);
  }, [externalTime, isSeeking]);

  useEffect(() => {
    if (externalDuration === null || externalDuration === undefined) return;
    setDuration(externalDuration);
  }, [externalDuration]);

  // --- P1: Buffered progress tracking (YouTube-style buffer bar) ---
  // Kept in its own effect so seeking (isSeeking toggles) does not tear down
  // and reattach the media listeners of the effect above.
  useEffect(() => {
    setBufferedEnd(0);
    const media = mediaRef.current;
    if (!media) return;
    const syncBuffered = () => {
      setBufferedEnd(computeBufferedEnd(media.buffered, media.currentTime));
    };
    media.addEventListener('progress', syncBuffered);
    media.addEventListener('timeupdate', syncBuffered);
    media.addEventListener('loadedmetadata', syncBuffered);
    media.addEventListener('durationchange', syncBuffered);
    media.addEventListener('seeked', syncBuffered);
    media.addEventListener('emptied', syncBuffered);
    syncBuffered();

    // Live buffer while paused: neither `timeupdate` nor (in WebView2/Chrome)
    // `progress` fires reliably when playback is paused, so background data
    // arriving in `media.buffered` would never be painted. Poll instead —
    // setBufferedEnd with an unchanged number bails out, so this is cheap.
    const pollId = setInterval(syncBuffered, BUFFERED_POLL_INTERVAL_MS);

    return () => {
      clearInterval(pollId);
      media.removeEventListener('progress', syncBuffered);
      media.removeEventListener('timeupdate', syncBuffered);
      media.removeEventListener('loadedmetadata', syncBuffered);
      media.removeEventListener('durationchange', syncBuffered);
      media.removeEventListener('seeked', syncBuffered);
      media.removeEventListener('emptied', syncBuffered);
    };
  }, [mediaRef, mediaKey, hasMedia]);

  // --- Fullscreen change listener (standard + webkit) ---
  useEffect(() => {
    const onFullscreenChange = () => {
      if (typeof document === 'undefined') return;
      const isFs =
        document.fullscreenElement != null ||
        (document as unknown as { webkitFullscreenElement?: Element | null })
          .webkitFullscreenElement != null;
      setIsFullscreen(isFs);
      // Add/remove class on document.body for CSS to hide mobile dock during fullscreen
      if (isFs) {
        document.body.classList.add('entei-fullscreen-active');
      } else {
        document.body.classList.remove('entei-fullscreen-active');
      }
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener(
      'webkitfullscreenchange',
      onFullscreenChange as EventListener,
    );
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      document.removeEventListener(
        'webkitfullscreenchange',
        onFullscreenChange as EventListener,
      );
      // Clean up body class on unmount so it cannot leak after component removal.
      document.body.classList.remove('entei-fullscreen-active');
    };
  }, []);

  // --- Fix #9: Keep prevVolume synced when volume prop changes externally ---
  useEffect(() => {
    if (volume > 0) setPrevVolume(volume);
  }, [volume]);

  // --- Auto-hide timer ---
  const clearHideTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const startHideTimer = useCallback(() => {
    clearHideTimer();
    if (!isPlaying || !shouldScheduleAutoHide(isTouchDevice, reducedMotion))
      return;
    timerRef.current = setTimeout(() => {
      const next = nextControlsVisibility(
        { type: 'timer-expired' },
        true,
        true,
      );
      if (!next.visible) setIsVisible(false);
    }, 2500);
  }, [isPlaying, reducedMotion, isTouchDevice, clearHideTimer]);

  // P2: Expose show/hide/getVisible handles for imperative control.
  useImperativeHandle(ref, () => ({
    show: () => {
      setIsVisible(true);
      clearHideTimer();
      if (isPlaying && shouldScheduleAutoHide(isTouchDevice, reducedMotion))
        startHideTimer();
    },
    hide: () => {
      setIsVisible(false);
      clearHideTimer();
    },
    getVisible: () => isVisible,
  }));

  useEffect(() => {
    if (
      isPlaying &&
      isVisible &&
      shouldScheduleAutoHide(isTouchDevice, reducedMotion)
    ) {
      startHideTimer();
    } else {
      clearHideTimer();
    }
    return clearHideTimer;
  }, [
    isPlaying,
    isVisible,
    isTouchDevice,
    reducedMotion,
    startHideTimer,
    clearHideTimer,
  ]);

  // --- Show controls helper ---
  const showControls = useCallback(
    (event?: VisibilityEvent) => {
      const next = nextControlsVisibility(
        event ?? { type: 'pointer-move' },
        isPlaying,
        isVisible,
      );
      if (next.visible) {
        setIsVisible(true);
        if (isPlaying && shouldScheduleAutoHide(isTouchDevice, reducedMotion))
          startHideTimer();
      }
    },
    [isPlaying, isVisible, isTouchDevice, reducedMotion, startHideTimer],
  );

  // --- Fix #6: Throttled pointer move (~100ms) ---
  const handlePointerMove = useCallback(() => {
    const now = Date.now();
    if (now - lastPointerMoveRef.current < 100) return;
    lastPointerMoveRef.current = now;
    showControls({ type: 'pointer-move' });
  }, [showControls]);

  // --- Companion fix: surface-level pointer move ---
  // While auto-hidden the controls layer carries pointer-events: none, so
  // its own onPointerMove (bound below) can never fire again — the layer
  // would stay hidden forever. Bind the same throttled handler to the media
  // surface (always interactive) so any pointer movement restores the
  // controls. The layer's own onPointerMove is kept for the visible state.
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    surface.addEventListener('pointermove', handlePointerMove);
    return () => surface.removeEventListener('pointermove', handlePointerMove);
  }, [surfaceRef, handlePointerMove]);

  // --- Play/Pause ---
  // Delegated to the parent, which knows whether the HTML element can decode
  // this source at all: in native mpv mode the element never fires `play`,
  // so driving it here would leave the picture and sound paused.
  const handlePlayPause = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      if (!mediaRef.current || isLoading || error) return;
      onTogglePlayback();
      showControls({ type: isPlaying ? 'media-paused' : 'media-played' });
    },
    [mediaRef, isLoading, error, isPlaying, showControls, onTogglePlayback],
  );

  // --- Seek (Fix #1+7: seekValue ref for continuous drag, single seek-start) ---
  const handleSeekStart = useCallback(() => {
    // Only fire controls show + hide-timer-reset once per drag
    if (!seekStartFiredRef.current) {
      seekStartFiredRef.current = true;
      setIsSeeking(true);
      showControls({ type: 'seek-start' });
    }
  }, [showControls]);

  /**
   * Apply a seek to the given viewport X immediately.
   * Measures the real Radix track box (not the padded wrapper) so the mapping
   * from pointer position to time is exact. Returns the applied time or null.
   */
  const seekToClientX = useCallback(
    (clientX: number): number | null => {
      const media = mediaRef.current;
      const track = seekAreaRef.current?.querySelector<HTMLElement>(
        '[data-entei-slider-track]',
      );
      if (!media || !track || !(duration > 0)) return null;
      const rect = track.getBoundingClientRect();
      if (rect.width <= 0) return null;
      const ratio = Math.min(
        1,
        Math.max(0, (clientX - rect.left) / rect.width),
      );
      const raw = ratio * duration;
      const target = clampSeek(raw, duration);
      // Immediate seek — click-to-seek must never wait for pointerup.
      // The element is kept in sync on purpose: it is the frame source for
      // mining captures and the play-mode effects read its position.
      media.currentTime = target;
      // Desktop native engine: libmpv is the renderer, so the seek has to
      // reach the engine directly — the element's own `seeking` event is no
      // longer mirrored (the element's position is not the engine's).
      if (nativeRender) void mpvSeek(target);
      seekValueRef.current = target;
      setCurrentTime(target);
      return target;
    },
    [mediaRef, duration, nativeRender],
  );

  const handleSeekPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      // Pressing the thumb itself keeps Radix's own drag/keyboard handling.
      const target = e.target as HTMLElement | null;
      if (target?.closest('[role="slider"]')) return;
      // Immediate seek on press — never wait for pointerup/commit.
      if (seekToClientX(e.clientX) === null) return;
      seekDragPointerRef.current = e.pointerId;
      lastSeekApplyRef.current = Date.now();
      // Capture the pointer so the drag keeps tracking even when the cursor
      // leaves the (short) seek bar while the button is held.
      // Note: best-effort — synthetic events / older engines may reject it.
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        /* capture unavailable: drag still works inside the bar */
      }
      handleSeekStart();
    },
    [seekToClientX, handleSeekStart],
  );

  /** Shared teardown for pointerup, pointercancel and lost-button drags. */
  const finishSeekDrag = useCallback(
    (el?: HTMLElement | null) => {
      // Best-effort capture release so the next drag starts from a clean state.
      const pointerId = seekDragPointerRef.current;
      if (el && pointerId !== null) {
        try {
          if (el.hasPointerCapture?.(pointerId))
            el.releasePointerCapture(pointerId);
        } catch {
          /* already released or capture never granted */
        }
      }
      seekDragPointerRef.current = null;
      seekStartFiredRef.current = false;
      seekValueRef.current = null;
      setIsSeeking(false);
      showControls({ type: 'seek-end' });
    },
    [showControls],
  );

  const handleSeekPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (seekDragPointerRef.current !== e.pointerId) return;
      // Button released outside the window (or pointerup was swallowed):
      // `buttons === 0` is the only reliable signal left, so end the drag.
      if (e.buttons === 0) {
        finishSeekDrag(e.currentTarget);
        return;
      }
      // Live scrub, throttled: the playhead follows the pointer while held.
      const now = Date.now();
      if (now - lastSeekApplyRef.current < SEEK_DRAG_THROTTLE_MS) return;
      lastSeekApplyRef.current = now;
      seekToClientX(e.clientX);
    },
    [seekToClientX, finishSeekDrag],
  );

  const handleSeekPointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (seekDragPointerRef.current !== e.pointerId) return;
      // Land exactly where the pointer was released — the live scrub is
      // throttled, so the last move may not have been applied yet.
      seekToClientX(e.clientX);
      finishSeekDrag(e.currentTarget);
    },
    [seekToClientX, finishSeekDrag],
  );

  /**
   * pointercancel must NOT seek: mobile/touch cancels frequently report
   * `clientX === 0`, which would jump playback back to 0:00.
   */
  const handleSeekPointerCancel = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (seekDragPointerRef.current !== e.pointerId) return;
      finishSeekDrag(e.currentTarget);
    },
    [finishSeekDrag],
  );

  const handleSeekValueChange = useCallback(
    (value: number[]) => {
      const t = value[0];
      if (t !== undefined) {
        const clamped = clampSeek(t, duration);
        seekValueRef.current = clamped;
        setCurrentTime(clamped);
        handleSeekStart();
      }
    },
    [duration, handleSeekStart],
  );

  const handleSeekEnd = useCallback(
    (value: number[]) => {
      const media = mediaRef.current;
      const seekTime = value[0];
      if (media && seekTime !== undefined) {
        const clamped = clampSeek(seekTime, duration);
        media.currentTime = clamped;
        // Native engine: the engine is the renderer, so it needs the seek.
        if (nativeRender) void mpvSeek(clamped);
        // Sync state immediately so slider doesn't show stale time
        // before the next timeupdate fires.
        setCurrentTime(clamped);
      }
      seekValueRef.current = null;
      seekStartFiredRef.current = false;
      setIsSeeking(false);
      showControls({ type: 'seek-end' });
    },
    [mediaRef, duration, showControls, nativeRender],
  );

  // Compute seek slider value: during drag use seekValueRef, otherwise media currentTime
  const seekSliderValue =
    isSeeking && seekValueRef.current !== null
      ? seekValueRef.current
      : currentTime;

  // --- Volume (Fix #2: touch = disclosure only; desktop = mute/unmute + hover) ---
  const handleVolumeButtonClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      if (isTouchDevice) {
        // Touch: icon acts as slider disclosure — toggle open only, no mute
        setIsVolumeOpen((prev) => !prev);
      } else {
        // Desktop: icon toggles mute/unmute (hover reveals slider)
        const { volume: newVol, restored } = toggleMute(volume, prevVolume);
        onVolumeChange(newVol);
        if (restored > 0) setPrevVolume(restored);
      }
    },
    [volume, prevVolume, onVolumeChange, isTouchDevice],
  );

  const handleVolumeChange = useCallback(
    (value: number[]) => {
      const v = value[0];
      if (v !== undefined) {
        onVolumeChange(v);
        if (v > 0) setPrevVolume(v);
      }
    },
    [onVolumeChange],
  );

  // --- Rate ---
  // External rate changes (fast-forward, restored prefs, [ ] keys) win over a
  // draft that an interrupted drag never committed.
  useEffect(() => {
    setRateDraft(null);
  }, [playbackRate]);
  useEffect(() => {
    setPlayModeDraft(null);
  }, [playMode]);

  const handleRateSelect = useCallback(
    (rate: number) => {
      // Exit guard: clamp into the slider range and drop a request for the
      // rate already in effect, so a repeated commit can never become a
      // second engine command.
      const next = resolvePlaybackRate(playbackRate, rate);
      if (next === null) return;
      onPlaybackRateChange(next);
    },
    [playbackRate, onPlaybackRateChange],
  );

  /**
   * Rate slider (0–2x continuous). Quantized before it leaves the control
   * layer so the applied rate, the printed label and the persisted preference
   * are the same number (Radix hands back float step multiples).
   *
   * onValueChange fires on every drag frame, so it only moves the local
   * draft; handleRateCommit is the single place that reaches the player.
   */
  const handleRateSlide = useCallback((value: number[]) => {
    const next = value[0];
    if (next === undefined) return;
    setRateDraft(quantizePlaybackRate(next));
  }, []);

  const handleRateCommit = useCallback(
    (value: number[]) => {
      const next = value[0];
      setRateDraft(null);
      if (next === undefined) return;
      handleRateSelect(quantizePlaybackRate(next));
    },
    [handleRateSelect],
  );

  // --- P2.1: Play mode (3-point slider — Normal / Condensed / Fast-forward) ---
  const playModeIndex = playModeToSliderIndex(playMode);
  /** While dragging, the thumb follows the draft point; otherwise the mode. */
  const modeSliderValue = playModeDraft ?? playModeIndex;
  const activePlayMode = sliderIndexToPlayMode(modeSliderValue);
  const activePlayModeIndex = playModeToSliderIndex(activePlayMode);
  /** Fast-forward mode drives the rate to FAST_FORWARD_RATE (3x), which is
   *  outside the slider range; the thumb parks at the 2x end and the numeric
   *  label still prints the real rate. During a drag the draft wins so the
   *  readout follows the finger. */
  const rateSliderValue = quantizePlaybackRate(playbackRate);
  const displayRate = rateDraft ?? rateSliderValue;
  const playModeLabels: Record<PlayMode, string> = {
    normal: dict.playModeNormal,
    condensed: dict.playModeCondensed,
    'fast-forward': dict.playModeFastForward,
  };
  const handlePlayModeSlide = useCallback((value: number[]) => {
    const index = value[0];
    if (index === undefined) return;
    setPlayModeDraft(index);
  }, []);

  const handlePlayModeCommit = useCallback(
    (value: number[]) => {
      const index = value[0];
      setPlayModeDraft(null);
      if (index === undefined) return;
      const mode = sliderIndexToPlayMode(index);
      if (mode === playMode) return;
      onPlayModeChange(mode);
    },
    [playMode, onPlayModeChange],
  );

  // --- Fullscreen (Fix #3: standard + webkit fallback via helpers) ---
  const handleFullscreenToggle = useCallback(
    async (e: React.MouseEvent) => {
      e.stopPropagation();
      setFullscreenError(null);
      const el = surfaceRef.current;
      if (!el) return;

      try {
        if (isFullscreen) {
          await exitFullscreenCompat();
        } else {
          await requestFullscreenCompat(el);
        }
      } catch {
        setFullscreenError(dict.fullscreenError);
      }
    },
    [surfaceRef, isFullscreen, dict],
  );

  // --- Clear fullscreen error after 3 seconds ---
  useEffect(() => {
    if (!fullscreenError) return;
    const t = setTimeout(() => setFullscreenError(null), 3000);
    return () => clearTimeout(t);
  }, [fullscreenError]);

  // --- Prevent event propagation on all control interactions ---
  const stopProp = useCallback((e: React.SyntheticEvent) => {
    e.stopPropagation();
  }, []);

  // --- Keyboard handler for Space/Enter on controls ---
  const handleControlKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === ' ' || e.key === 'Enter') {
      e.stopPropagation();
    }
  }, []);

  // --- Current formatted time ---
  // Until the clock is established (duration is still 0 / unknown), the
  // timestamps render as `--:--` instead of a misleading `00:00 / 00:00`:
  // the native engine has not reported a position yet, so "00:00" would read
  // as a broken/empty player rather than "still loading".
  const clockReady = duration > 0;
  const formattedCurrent = useMemo(
    () => (clockReady ? formatTime(currentTime) : '--:--'),
    [clockReady, currentTime],
  );
  const formattedDuration = useMemo(
    () => (clockReady ? formatTime(duration) : '--:--'),
    [clockReady, duration],
  );

  // P1: Buffered percentage for the seek bar (0 when nothing is buffered).
  const bufferedPercent = useMemo(
    () =>
      duration > 0 && bufferedEnd > 0
        ? Math.min(100, (bufferedEnd / duration) * 100)
        : 0,
    [bufferedEnd, duration],
  );

  // --- Whether controls should render ---
  if (!hasMedia) return null;

  return (
    <div
      ref={controlsRef}
      className={`entei-controls-layer${isVisible ? '' : ' entei-controls-layer--hidden'}`}
      onPointerMove={handlePointerMove}
      onPointerLeave={() => showControls({ type: 'pointer-leave' })}
      onKeyDown={handleControlKeyDown}
      onClick={stopProp}
      role="toolbar"
      aria-label={dict.controlsShow}
    >
      {/* --- Top bar: name + timeline + settings --- */}
      <div ref={chromeTopRef} className="entei-controls-top">
        {/* Fix #1: Media name rendered top-left with ellipsis + title */}
        {mediaName && (
          <span
            ref={mediaNameBoxRef}
            className="entei-controls-media-name"
            title={mediaName}
            data-truncated={isMediaNameTruncated ? 'true' : undefined}
            style={
              isMediaNameTruncated
                ? ({
                    '--entei-media-name-loop': `${mediaNameLoopSeconds}s`,
                  } as CSSProperties)
                : undefined
            }
          >
            <span
              ref={mediaNameCopyRef}
              className="entei-controls-media-name-track"
              data-copy={mediaName}
            >
              <span className="entei-controls-media-name-copy">
                {mediaName}
              </span>
            </span>
          </span>
        )}
        <div className="entei-controls-top-right">
          {/* AM-4: Mine — for video/audio, before caption mode */}
          {(mediaType === 'video' || mediaType === 'audio') && (
            <button
              type="button"
              className="entei-controls-btn"
              onClick={(e) => {
                e.stopPropagation();
                onMine?.();
              }}
              aria-label={
                isMining ? dict.mineButtonCapturing : dict.mineButtonLabel
              }
              title={
                isMining
                  ? dict.mineButtonCapturing
                  : canMine === false
                    ? dict.mineButtonDisabled
                    : dict.mineButtonLabel
              }
              disabled={canMine === false || isMining === true}
            >
              <Pickaxe size={18} />
            </button>
          )}

          {/* File open — opens native picker, routes via PlayerApp */}
          {onFileOpen && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept={fileAccept}
                onChange={handleFileInputChange}
                className="entei-sr-only"
                aria-label={fileOpenLabel}
                tabIndex={-1}
              />
              <button
                type="button"
                className="entei-controls-btn"
                onClick={handleFileOpenClick}
                aria-label={fileOpenLabel}
                title={fileOpenLabel}
              >
                <FolderOpenDot size={18} />
              </button>
            </>
          )}

          {/* Fix #13: Timeline button hidden via CSS in landscape immersive */}
          <button
            type="button"
            className="entei-controls-btn entei-controls-timeline-btn"
            onClick={(e) => {
              e.stopPropagation();
              onToggleSubtitlePanel();
            }}
            aria-pressed={isSubtitlePanelVisible}
            aria-label={
              isSubtitlePanelVisible ? dict.timelineHide : dict.timelineShow
            }
            title={dict.timelineToggle}
          >
            <Timeline size={18} />
          </button>
        </div>
      </div>

      {/* --- Two-row bottom bar: seek on top, controls below --- */}
      <div ref={chromeBottomRef} className="entei-controls-bottom">
        <div
          ref={seekAreaRef}
          className="entei-controls-seek"
          onPointerDown={handleSeekPointerDown}
          onPointerMove={handleSeekPointerMove}
          onPointerUp={handleSeekPointerUp}
          onPointerCancel={handleSeekPointerCancel}
        >
          <Slider
            className="entei-controls-seek-slider"
            value={[seekSliderValue]}
            defaultValue={[0]}
            max={duration > 0 ? duration : 100}
            step={0.1}
            onValueChange={handleSeekValueChange}
            onValueCommit={handleSeekEnd}
            bufferPercent={bufferedPercent}
            aria-label={dict.seekAriaLabel}
          />
        </div>
        <div className="entei-controls-bottom-row">
          <div className="entei-controls-bottom-left">
            <button
              type="button"
              className="entei-controls-btn entei-controls-play-btn"
              onClick={handlePlayPause}
              aria-label={isPlaying ? dict.pauseLabel : dict.playLabel}
              title={isPlaying ? dict.pauseLabel : dict.playLabel}
            >
              {isPlaying ? <Pause size={22} /> : <Play size={22} />}
            </button>
            <span className="entei-controls-time">
              <span className="entei-controls-time-current">
                {formattedCurrent}
              </span>
              <span className="entei-controls-time-sep"> / </span>
              <span className="entei-controls-time-total">
                {formattedDuration}
              </span>
            </span>

            {/* Volume — desktop only; mobile media is always full volume. */}
            {!isMobileViewport && (
              <div className="entei-controls-volume-group">
                <button
                  type="button"
                  className="entei-controls-btn"
                  onClick={handleVolumeButtonClick}
                  aria-label={
                    isTouchDevice
                      ? isVolumeOpen
                        ? dict.hideVolume
                        : dict.showVolume
                      : volume > 0
                        ? dict.muteAriaLabel
                        : dict.unmuteAriaLabel
                  }
                  title={
                    isTouchDevice
                      ? isVolumeOpen
                        ? dict.hideVolume
                        : dict.showVolume
                      : volume > 0
                        ? dict.muteAriaLabel
                        : dict.unmuteAriaLabel
                  }
                >
                  {volume > 0 ? <Volume2 size={18} /> : <VolumeX size={18} />}
                </button>
                {/* Absolutely positioned popout — zero layout space when closed */}
                <div
                  className={`entei-controls-volume-popup${isVolumeOpen ? ' entei-controls-volume-popup--open' : ''}`}
                  onMouseEnter={() => !isTouchDevice && setIsVolumeOpen(true)}
                  onMouseLeave={() => !isTouchDevice && setIsVolumeOpen(false)}
                  onFocus={() => setIsVolumeOpen(true)}
                  onBlur={() => setIsVolumeOpen(false)}
                >
                  <Slider
                    className="entei-controls-volume-slider"
                    value={[volume]}
                    min={0}
                    max={1}
                    step={0.01}
                    onValueChange={handleVolumeChange}
                    aria-label={dict.volumeSliderAriaLabel}
                  />
                </div>
              </div>
            )}
          </div>

          <div className="entei-controls-bottom-right">
            {/* Rate — icon only */}
            <Popover
              open={isRateOpen}
              onOpenChange={(open) => {
                setIsRateOpen(open);
                if (!open) {
                  // A drag interrupted by the popover closing never commits —
                  // drop the drafts so the thumb/readout return to the
                  // applied value.
                  setRateDraft(null);
                  setPlayModeDraft(null);
                }
              }}
            >
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="entei-controls-btn entei-controls-rate-btn"
                  aria-label={`${dict.rateAriaLabel}: ${playbackRate}x`}
                  title={dict.rateLabel}
                  onClick={(e) => e.stopPropagation()}
                >
                  <Gauge size={18} />
                </button>
              </PopoverTrigger>
              <PopoverContent
                className="entei-rate-popover"
                side="top"
                align="center"
                onClick={stopProp}
                onPointerDown={stopProp}
              >
                <p className="entei-rate-popover-title">{dict.rateLabel}</p>
                <div className="entei-rate-slider-row">
                  <Slider
                    className="entei-rate-slider"
                    value={[displayRate]}
                    min={RATE_SLIDER_MIN}
                    max={RATE_SLIDER_MAX}
                    step={RATE_SLIDER_STEP}
                    onValueChange={handleRateSlide}
                    onValueCommit={handleRateCommit}
                    aria-label={dict.rateAriaLabel}
                    ariaValueText={`${displayRate.toFixed(2)}x`}
                  />
                  <span className="entei-rate-slider-value" aria-hidden="true">
                    {displayRate.toFixed(2)}x
                  </span>
                </div>
                {/* P2.1: Playback mode — one slider, three points. */}
                <div className="entei-rate-popover-divider" />
                <p className="entei-rate-popover-title">{dict.playModeLabel}</p>
                <Slider
                  className="entei-play-mode-slider"
                  value={[modeSliderValue]}
                  min={0}
                  max={PLAY_MODE_ORDER.length - 1}
                  step={1}
                  onValueChange={handlePlayModeSlide}
                  onValueCommit={handlePlayModeCommit}
                  aria-label={dict.playModeLabel}
                  ariaValueText={playModeLabels[activePlayMode]}
                />
                <div className="entei-play-mode-scale" aria-hidden="true">
                  {PLAY_MODE_ORDER.map((mode, index) => (
                    <span
                      key={mode}
                      className={
                        index === activePlayModeIndex
                          ? 'entei-play-mode-scale-label entei-play-mode-scale-label--active'
                          : 'entei-play-mode-scale-label'
                      }
                    >
                      {playModeLabels[mode]}
                    </span>
                  ))}
                </div>
              </PopoverContent>
            </Popover>

            {/* P1.3a.2: Caption display mode cycle button — bottom-right. */}
            <button
              type="button"
              className="entei-controls-btn"
              onClick={(e) => {
                e.stopPropagation();
                onCycleCaptionMode();
              }}
              aria-label={
                captionDisplayMode === 'visible'
                  ? dict.captionModeVisible
                  : captionDisplayMode === 'blurred'
                    ? dict.captionModeBlurred
                    : dict.captionModeHidden
              }
              title={
                captionDisplayMode === 'visible'
                  ? dict.captionModeVisible
                  : captionDisplayMode === 'blurred'
                    ? dict.captionModeBlurred
                    : dict.captionModeHidden
              }
            >
              {captionDisplayMode === 'visible' && <ClosedCaption size={18} />}
              {captionDisplayMode === 'blurred' && <Captions size={18} />}
              {captionDisplayMode === 'hidden' && <CaptionsOff size={18} />}
            </button>

            {/* Fullscreen — only for video */}
            {mediaType === 'video' && (
              <button
                type="button"
                className="entei-controls-btn"
                onClick={handleFullscreenToggle}
                aria-label={
                  isFullscreen ? dict.fullscreenExit : dict.fullscreenEnter
                }
                title={
                  isFullscreen ? dict.fullscreenExit : dict.fullscreenEnter
                }
              >
                {isFullscreen ? (
                  <Minimize2 size={18} />
                ) : (
                  <Maximize2 size={18} />
                )}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* --- Fullscreen error feedback --- */}
      {fullscreenError && (
        <div className="entei-controls-feedback" role="alert">
          {fullscreenError}
        </div>
      )}
    </div>
  );
});
