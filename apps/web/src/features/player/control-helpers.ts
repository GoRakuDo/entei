/**
 * control-helpers — Pure helpers for the custom PlayerControls layer.
 * ---------------------------------------------------------------------------
 * P1.1: Format time, clamp seek, mute toggle, visibility state machine,
 * fullscreen utilities, rate list, and control target detection.
 *
 * Fix #11: nextControlsVisibility no longer accepts a reducedMotion argument.
 * Fix #12: Canonical source for PLAYBACK_RATES and formatTime.
 * Fix #3:  requestFullscreenCompat handles standard + webkit fallback.
 * Fix #8:  isControlTarget includes Radix Popover portal content.
 * --------------------------------------------------------------------------- */

/** P1.1: Playback rate values. Exposed here and re-used by controls + shortcuts. */
export const PLAYBACK_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

/**
 * Rate slider range (PlayerControls). The UI is continuous, not the discrete
 * PLAYBACK_RATES list: 0 is a legal media speed per the HTML spec ("The
 * element's playbackRate can be 0.0" — the element stays playing but time does
 * not advance), so the slider exposes it instead of stopping at 0.25x.
 */
export const RATE_SLIDER_MIN = 0;
export const RATE_SLIDER_MAX = 2;
/** 0.05 → 41 positions across 0–2x, fine enough to feel continuous to drag. */
export const RATE_SLIDER_STEP = 0.05;

/**
 * Snap a raw slider value to the 2-decimal precision the UI displays.
 * Radix returns step multiples as floats (0.05 * 6 = 0.30000000000000004), and
 * the applied rate, the label and the persisted preference must be one number.
 */
export function quantizePlaybackRate(rate: number): number {
  if (!Number.isFinite(rate)) return 1;
  const clamped = Math.min(RATE_SLIDER_MAX, Math.max(RATE_SLIDER_MIN, rate));
  return Math.round(clamped * 100) / 100;
}

/**
 * Resolve a requested rate into the value that should actually be applied,
 * or null when it would be a no-op.
 *
 * The slider only commits on release, but keyboard steps, mode switches and
 * stale renders can still request the rate that is already in effect — that
 * must never become another engine command. `current` is compared raw so
 * fast-forward's 3x (outside the slider's 0–2x range) is still distinguishable
 * from a committed 2x.
 */
export function resolvePlaybackRate(
  current: number,
  requested: number,
): number | null {
  const next = quantizePlaybackRate(requested);
  return next === current ? null : next;
}

/**
 * Which surface hosts the rate UI when the Gauge button is tapped.
 *   - wide desktop (desktop layout, non-Android, non-mobile viewport): the
 *     existing floating Popover, unchanged;
 *   - anything else (Android platform OR narrow/mobile viewport, portrait OR
 *     landscape): the player-frame overlay menu ('panel') that replaces the
 *     whole video frame — there is no Dialog/modal surface.
 * "Android or narrow — whichever hits" is the trigger: a phone-sized desktop
 * browser window gets the same panel surface, and an Android tablet in the
 * desktop layout still gets it because isAndroidPlatform wins.
 */
export type RateUiMode = 'popover' | 'panel';

export function resolveRateUiMode(
  isAndroidPlatform: boolean,
  isDesktopLayout = false,
  isMobileViewport = false,
): RateUiMode {
  const isWideDesktop =
    isDesktopLayout && !isAndroidPlatform && !isMobileViewport;
  if (isWideDesktop) return 'popover';
  return 'panel';
}

/**
 * Next/previous discrete rate for the keyboard `[` / `]` steps.
 * A continuous slider rate (1.05x) is not a member of PLAYBACK_RATES, so an
 * indexOf() lookup returns -1 and the old code jumped to the wrong end of the
 * list; search by value instead. Already at an end → that end is returned.
 * Below the slowest discrete rate the slider can sit at 0 (a legal media
 * speed), so a deceleration step there must stay put instead of jumping UP to
 * 0.25x — the `[` key may never speed playback up.
 */
export function stepPlaybackRate(rate: number, direction: -1 | 1): number {
  const EPSILON = 1e-9;
  const slowest = PLAYBACK_RATES[0]!;
  if (direction > 0) {
    return (
      PLAYBACK_RATES.find((r) => r > rate + EPSILON) ??
      PLAYBACK_RATES[PLAYBACK_RATES.length - 1]!
    );
  }
  if (rate <= slowest + EPSILON) return rate;
  const lower = PLAYBACK_RATES.filter((r) => r < rate - EPSILON);
  return lower.length > 0 ? lower[lower.length - 1]! : PLAYBACK_RATES[0]!;
}

/**
 * Format seconds into MM:SS or HH:MM:SS.
 * Returns '--:--' for NaN, Infinity, or negative values.
 */
export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '--:--';

  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;

  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');

  if (h > 0) {
    return `${h}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

/**
 * Clamp a seek time to valid range [0, duration].
 * Handles NaN, Infinity, negative, and exceeds-duration.
 */
export function clampSeek(time: number, duration: number): number {
  if (!Number.isFinite(time) || time < 0) return 0;
  if (!Number.isFinite(duration) || duration <= 0) return time;
  return Math.min(time, duration);
}

/**
 * Minimal shape of `TimeRanges` — kept structural so tests can pass plain
 * objects without a real media element.
 */
export interface TimeRangesLike {
  length: number;
  start(index: number): number;
  end(index: number): number;
}

/**
 * Tolerance (seconds) for treating a buffered range as covering the playhead.
 * After a seek the playhead can land a few milliseconds past the reported
 * range end; without the tolerance the buffered bar would flicker to zero.
 */
export const BUFFER_RANGE_TOLERANCE_SEC = 0.5;

/**
 * Poll interval (ms) for refreshing the buffered bar.
 *
 * While paused, browsers (and WebView2) fire `timeupdate` never and `progress`
 * rarely, so bytes arriving in `media.buffered` in the background would never
 * reach the bar. A 500ms poll keeps the bar live in real time even when the
 * player is paused — matching the download progress the user sees grow.
 */
export const BUFFERED_POLL_INTERVAL_MS = 500;

/**
 * P1: Compute the buffered end (seconds) for a YouTube-style buffered bar.
 *
 * Returns the end of the buffered range covering `currentTime`, so the bar
 * never claims data that does not exist ahead of the playhead. Returns 0 when
 * the playhead sits in an unbuffered gap (the played range already covers the
 * area behind it, so nothing extra is drawn).
 *
 * Note: only one contiguous range is rendered, matching the single-bar visual.
 * Multiple disjoint ranges ahead of the playhead are intentionally not drawn.
 */
export function computeBufferedEnd(
  ranges: TimeRangesLike | null | undefined,
  currentTime: number,
): number {
  if (!ranges || ranges.length === 0) return 0;
  const time = Number.isFinite(currentTime) && currentTime > 0 ? currentTime : 0;

  // Collect every range that covers the playhead (tolerance absorbs the few
  // milliseconds the playhead can land past a reported range end) and keep the
  // largest end. Overlapping/adjacent ranges therefore never under-report, and
  // a playhead at 0 still resolves the range that starts at 0.
  let best = 0;
  for (let i = 0; i < ranges.length; i += 1) {
    const start = ranges.start(i);
    const end = ranges.end(i);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start)
      continue;
    if (
      start <= time + BUFFER_RANGE_TOLERANCE_SEC &&
      time - end <= BUFFER_RANGE_TOLERANCE_SEC
    ) {
      if (end > best) best = end;
    }
  }

  return best;
}

/**
 * Toggle mute. If currently muted (volume === 0), restore to prevVolume.
 * If currently unmuted, set volume to 0 and remember the old value.
 * Returns { volume, restored } where restored > 0 means unmute happened.
 */
export function toggleMute(
  currentVolume: number,
  prevVolume: number,
): { volume: number; restored: number } {
  if (currentVolume > 0) {
    return { volume: 0, restored: 0 };
  }
  // Unmuting — restore to prevVolume (minimum 0.01 to avoid edge case)
  return { volume: Math.max(prevVolume, 0.01), restored: prevVolume };
}

// --- Visibility state machine ---

export type VisibilityEvent =
  | { type: 'pointer-move' }
  | { type: 'pointer-leave' }
  | { type: 'media-played' }
  | { type: 'media-paused' }
  | { type: 'media-ended' }
  | { type: 'media-error' }
  | { type: 'seek-start' }
  | { type: 'seek-end' }
  | { type: 'keyboard-focus' }
  | { type: 'timer-expired' };

/**
 * Pure next-state function for controls visibility.
 * Fix #11: removed the unused _reducedMotion parameter.
 * Returns { visible: boolean } based on the current state + event.
 */
export function nextControlsVisibility(
  event: VisibilityEvent,
  isPlaying: boolean,
  currentVisible: boolean,
): { visible: boolean } {
  // Always visible when paused, error, or ended
  if (!isPlaying) return { visible: true };

  switch (event.type) {
    case 'media-paused':
    case 'media-ended':
    case 'media-error':
      return { visible: true };

    case 'pointer-move':
    case 'seek-start':
    case 'seek-end':
    case 'keyboard-focus':
      return { visible: true };

    case 'timer-expired':
      return { visible: false };

    case 'pointer-leave':
      // Don't hide immediately — let timer handle it
      return { visible: currentVisible };

    default:
      return { visible: currentVisible };
  }
}

// --- Fullscreen utilities ---

/**
 * Check if fullscreen API is available on the given element.
 * Fix #3: checks on the actual target element, not just document.documentElement.
 */
export function isFullscreenAvailable(el?: Element | null): boolean {
  if (typeof document === 'undefined') return false;
  const target = el ?? document.documentElement;
  return (
    typeof target.requestFullscreen === 'function' ||
    typeof (target as unknown as { webkitRequestFullscreen?: unknown })
      .webkitRequestFullscreen === 'function'
  );
}

/**
 * Check if the document is currently in fullscreen mode.
 * Checks standard + webkit prefix.
 */
export function isDocumentFullscreen(): boolean {
  if (typeof document === 'undefined') return false;
  return isDocumentFullscreenIn(document);
}

function isDocumentFullscreenIn(doc: Document | null | undefined): boolean {
  if (!doc) return false;
  return (
    doc.fullscreenElement != null ||
    (doc as unknown as { webkitFullscreenElement?: Element | null })
      .webkitFullscreenElement != null
  );
}

/**
 * Ambient dependencies for the player status-bar contract. Tests pass a fake
 * `matchMedia` / `document`; production code leaves it undefined and uses the
 * real window/document.
 */
export interface PlayerStatusBarEnvironment {
  matchMedia?: ((query: string) => MediaQueryList) | null;
  document?: Document | null;
}

function resolveStatusBarEnvironment(
  env?: PlayerStatusBarEnvironment,
): {
  matchMediaFn: ((query: string) => MediaQueryList) | null;
  doc: Document | null;
} {
  const matchMediaFn =
    env && 'matchMedia' in env
      ? (env.matchMedia ?? null)
      : typeof window !== 'undefined' &&
          typeof window.matchMedia === 'function'
        ? (query: string) => window.matchMedia(query)
        : null;
  const doc =
    env && 'document' in env
      ? (env.document ?? null)
      : typeof document === 'undefined'
        ? null
        : document;
  return { matchMediaFn, doc };
}

/**
 * Whether the Android system status bar should be visible for the player.
 *
 * A loaded video is always immersive: the status bar is hidden in both
 * portrait and landscape. When no media is loaded (empty entry state) the bar
 * is shown in portrait (so the clock / battery / cutout bar stays reachable)
 * and hidden in landscape rotation / document fullscreen. Outside a window
 * (SSR / node test) the portrait default is returned.
 */
export function shouldShowPlayerStatusBar(
  env?: PlayerStatusBarEnvironment,
  hasMedia = false,
): boolean {
  if (hasMedia) return false;
  const { matchMediaFn, doc } = resolveStatusBarEnvironment(env);
  const landscape = matchMediaFn
    ? matchMediaFn('(orientation: landscape)').matches === true
    : false;
  return !landscape && !isDocumentFullscreenIn(doc);
}

/**
 * Bind the Android player status bar to the current orientation/fullscreen
 * state (and whether media is loaded). Calls `setVisible` immediately, again
 * whenever the landscape media query or fullscreen state changes, and returns
 * an unbind function that removes every listener. Callers re-bind when
 * `hasMedia` changes so a loaded video immediately hides the bar.
 */
export function bindPlayerStatusBar(
  setVisible: (visible: boolean) => void,
  env?: PlayerStatusBarEnvironment,
  hasMedia = false,
): () => void {
  const { matchMediaFn, doc } = resolveStatusBarEnvironment(env);
  const apply = () =>
    setVisible(
      shouldShowPlayerStatusBar(
        { matchMedia: matchMediaFn, document: doc },
        hasMedia,
      ),
    );
  apply();

  let landscapeMql: MediaQueryList | null = null;
  try {
    landscapeMql = matchMediaFn ? matchMediaFn('(orientation: landscape)') : null;
  } catch {
    landscapeMql = null;
  }
  landscapeMql?.addEventListener('change', apply);
  doc?.addEventListener('fullscreenchange', apply);
  doc?.addEventListener('webkitfullscreenchange', apply);

  return () => {
    landscapeMql?.removeEventListener('change', apply);
    doc?.removeEventListener('fullscreenchange', apply);
    doc?.removeEventListener('webkitfullscreenchange', apply);
  };
}

// --- Fullscreen request with webkit fallback ---

/**
 * Request fullscreen on the given element, with standard → webkit fallback.
 * Returns a Promise that resolves on success or rejects with a string error.
 * Fix #3: actual request matches availability checks.
 */
export async function requestFullscreenCompat(el: Element): Promise<void> {
  if (typeof el.requestFullscreen === 'function') {
    await el.requestFullscreen();
    return;
  }
  const webkitEl = el as unknown as {
    webkitRequestFullscreen?: () => Promise<void>;
  };
  if (typeof webkitEl.webkitRequestFullscreen === 'function') {
    await webkitEl.webkitRequestFullscreen();
    return;
  }
  throw new Error('Fullscreen API not available on this element');
}

// --- Exit fullscreen with webkit fallback ---

export async function exitFullscreenCompat(): Promise<void> {
  if (typeof document.exitFullscreen === 'function') {
    await document.exitFullscreen();
    return;
  }
  const doc = document as unknown as {
    webkitExitFullscreen?: () => Promise<void>;
  };
  if (typeof doc.webkitExitFullscreen === 'function') {
    await doc.webkitExitFullscreen();
    return;
  }
}

// --- Control target detection ---

/**
 * Whether the auto-hide timer should be scheduled.
 * Auto-hide fires on all pointer devices unless reduced motion is active.
 * Touch and desktop behave the same for auto-hide timing.
 */
export function shouldScheduleAutoHide(
  _isTouchDevice: boolean,
  reducedMotion: boolean,
): boolean {
  return !reducedMotion;
}

/**
 * Determine the effect of a bare media surface click.
 * Touch: surface taps never toggle play/pause. Hidden → reveal controls only;
 * visible → hide the controls overlay (play/pause lives on the centered
 * transparent hit area that only the visible controls layer carries).
 * Desktop: reveal controls AND toggle play/pause (unchanged).
 */
export function surfaceClickEffect(
  isTouchDevice: boolean,
  isVisible: boolean,
): {
  togglePlay: boolean;
  setVisibility: 'show' | 'hide' | null;
} {
  if (isTouchDevice) {
    return isVisible
      ? { togglePlay: false, setVisibility: 'hide' }
      : { togglePlay: false, setVisibility: 'show' };
  }
  return { togglePlay: true, setVisibility: 'show' };
}

/**
 * Check if an event target is a control element (button, slider, switch, etc.)
 * that should NOT trigger the global Space/Enter shortcut for play/pause.
 *
 * Fix #8: also checks for ancestors inside Radix Popover portal content
 * (data-radix-popover-content) so pressing Space on a rate option doesn't
 * trigger global play/pause.
 */
export function isControlTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;

  // Fix #8: If target is inside a Radix Popover portal, treat as control
  if (target.closest('[data-radix-popover-content]') !== null) return true;

  /* Any open dialog owns the keyboard: the settings modal (and every other
   * Radix Dialog) is portaled over the player, so a Space / Arrow / `[ ]`
   * pressed inside it must stay with the dialog instead of also driving the
   * transport. `role="dialog"` covers both the Radix surface and plain ones. */
  if (target.closest('[role="dialog"]') !== null) return true;

  const tag = target.tagName.toLowerCase();
  const role = target.getAttribute('role');

  return (
    tag === 'button' ||
    tag === 'select' ||
    role === 'button' ||
    role === 'slider' ||
    role === 'switch' ||
    role === 'checkbox' ||
    role === 'radio' ||
    role === 'menuitem' ||
    role === 'menuitemcheckbox' ||
    role === 'menuitemradio' ||
    role === 'tab' ||
    role === 'toolbar' ||
    role === 'combobox' ||
    role === 'option' ||
    target.closest('[role="slider"]') !== null ||
    target.closest('button') !== null
  );
}

// --- P2.1: Play Mode --------------------------------------------------------

/** Playback mode — mutually exclusive. */
export type PlayMode = 'normal' | 'condensed' | 'fast-forward';

/** Slider order for the play-mode control — index === slider position. */
export const PLAY_MODE_ORDER = [
  'normal',
  'condensed',
  'fast-forward',
] as const satisfies readonly PlayMode[];

/** Current mode → slider position (unknown mode falls back to position 0). */
export function playModeToSliderIndex(mode: PlayMode): number {
  const idx = PLAY_MODE_ORDER.indexOf(mode);
  return idx === -1 ? 0 : idx;
}

/** Slider position → mode (rounded and clamped to the 3 valid points). */
export function sliderIndexToPlayMode(index: number): PlayMode {
  if (!Number.isFinite(index)) return PLAY_MODE_ORDER[0];
  const clamped = Math.min(
    PLAY_MODE_ORDER.length - 1,
    Math.max(0, Math.round(index)),
  );
  return PLAY_MODE_ORDER[clamped]!;
}

/** P2.1: Constants for play mode behavior. */
export const CONDENSED_SKIP_THRESHOLD_MS = 1000;
export const FAST_FORWARD_GAP_THRESHOLD_MS = 600;
export const FAST_FORWARD_RATE = 3;

function roundedMilliseconds(seconds: number): number {
  return Math.round(seconds * 1000);
}

/**
 * P2.1: Find the next cue after the given time.
 * Returns undefined if no cue starts after `time`.
 */
export function findNextCue(
  cues: { start: number; end: number; id: number }[],
  time: number,
): { start: number; end: number; id: number } | undefined {
  return cues.find((c) => c.start > time);
}

/**
 * P2.1: Determine whether Condensed mode should seek to the next cue.
 * Conditions: playing, cues loaded, no active cue, next cue exists,
 * gap > 1000ms, not paused, not mining/capturing, not seeking.
 */
export function shouldCondensedSeek(
  mode: PlayMode,
  isPlaying: boolean,
  isPaused: boolean,
  isMiningOrCapturing: boolean,
  isSeeking: boolean,
  isCondensedSeekInFlight: boolean,
  cues: { start: number; end: number; id: number }[],
  currentTime: number,
): boolean {
  if (mode !== 'condensed') return false;
  if (!isPlaying || isPaused) return false;
  if (isMiningOrCapturing) return false;
  if (isSeeking || isCondensedSeekInFlight) return false;
  if (cues.length === 0) return false;

  const active = cues.find(
    (c) => c.start <= currentTime && c.end > currentTime,
  );
  if (active) return false;

  const next = findNextCue(cues, currentTime);
  if (!next) return false;

  const gapMs = roundedMilliseconds(next.start - currentTime);
  return gapMs > CONDENSED_SKIP_THRESHOLD_MS;
}

/**
 * P2.1: Determine whether Fast-forward mode should apply 3x rate.
 * Conditions: mode is fast-forward, no cue is active,
 * both nearest previous cue end AND next cue start are > 600ms away.
 * During/within 600ms of subtitles → 1x.
 */
export function shouldFastForward(
  mode: PlayMode,
  cues: { start: number; end: number; id: number }[],
  currentTime: number,
): boolean {
  if (mode !== 'fast-forward') return false;
  if (cues.length === 0) return false;

  const active = cues.find(
    (c) => c.start <= currentTime && c.end > currentTime,
  );
  if (active) return false;

  // Find nearest previous cue end
  let prevCueEnd: number | undefined;
  for (let i = cues.length - 1; i >= 0; i--) {
    if (cues[i]!.end <= currentTime) {
      prevCueEnd = cues[i]!.end;
      break;
    }
  }

  // Find nearest next cue start
  const nextCue = findNextCue(cues, currentTime);
  const nextCueStart = nextCue?.start;

  const previousOffsetMs =
    prevCueEnd !== undefined
      ? roundedMilliseconds(currentTime - prevCueEnd)
      : Infinity;
  const nextOffsetMs =
    nextCueStart !== undefined
      ? roundedMilliseconds(nextCueStart - currentTime)
      : Infinity;

  return (
    previousOffsetMs > FAST_FORWARD_GAP_THRESHOLD_MS &&
    nextOffsetMs > FAST_FORWARD_GAP_THRESHOLD_MS
  );
}

// --- P1.3a.2: Caption Display Mode ------------------------------------------

/** Overlay display mode — cycled by the caption mode button. */
export type CaptionDisplayMode = 'visible' | 'blurred' | 'hidden';

/**
 * Transition to the next caption display mode.
 * Cycle: visible → blurred → hidden → visible.
 */
export function nextCaptionDisplayMode(
  mode: CaptionDisplayMode,
): CaptionDisplayMode {
  switch (mode) {
    case 'visible':
      return 'blurred';
    case 'blurred':
      return 'hidden';
    case 'hidden':
      return 'visible';
  }
}

/** Duration (ms) before a blurred overlay restores after pointer leaves. */
export const BLUR_RESTORE_TIMEOUT_MS = 1000;

/**
 * P1.3a.2: Determine whether a pointer event should trigger desktop hover
 * callbacks for the blurred overlay (cancel restore / schedule restore).
 *
 * Only `mouse` pointerType triggers these callbacks. Touch and pen events
 * must not schedule or cancel the 1-second restore timer — on touch the
 * overlay stays revealed until playback resumes.
 */
export function shouldTriggerBlurHover(pointerType: string): boolean {
  return pointerType === 'mouse';
}

/**
 * P1.3a.2: Detect an actual playback resume (isPlaying false→true transition).
 * Used to re-blur the overlay only on user-initiated resume, not on renders
 * where isPlaying is already true but the state hasn't caught up yet.
 */
export function isPlaybackResume(
  wasPlaying: boolean,
  isPlayingNow: boolean,
): boolean {
  return !wasPlaying && isPlayingNow;
}
