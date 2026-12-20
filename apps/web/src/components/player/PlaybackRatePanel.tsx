/**
 * PlaybackRatePanel — shared speed + play-mode UI.
 * ---------------------------------------------------------------------------
 * One body reused by every rate surface so their layout, sliders,
 * quantization and commit semantics stay identical:
 *   - wide desktop: inside the PlayerControls rate Popover (220px column),
 *   - Android / narrow viewport: inside the player-frame overlay speed menu.
 *
 * Both host the SAME markup: a label row with the current value at its right
 * end and the slider underneath. The three-point mode scale labels are
 * gone — the value already sits on the row, so a second set of strings under
 * the slider was redundant. Only the frame-overlay surface needs a way out, so
 * the Tutup button is opt-in (`showClose`); a Popover closes on outside click /
 * Esc and never shows one.
 *
 * Drafts live here: Radix fires onValueChange on every drag frame, so the
 * thumb/readout follow the finger locally and the player is called once on
 * release (onValueCommit). Unmounting the surface (popover close, panel view
 * switch, dialog close) drops an interrupted drag's draft for free.
 * ---------------------------------------------------------------------------
 */
'use client';

import { useState, useCallback, useEffect, useRef, type RefObject } from 'react';
import type { Dictionary } from '@i18n/types';
import { Slider } from '@/components/player/ui/slider';
import {
  RATE_SLIDER_MIN,
  RATE_SLIDER_MAX,
  RATE_SLIDER_STEP,
  quantizePlaybackRate,
  resolvePlaybackRate,
  PLAY_MODE_ORDER,
  playModeToSliderIndex,
  sliderIndexToPlayMode,
  type PlayMode,
} from '@/features/player/control-helpers';

export interface PlaybackRatePanelProps {
  dict: Dictionary['playerUI'];
  playbackRate: number;
  onPlaybackRateChange: (rate: number) => void;
  playMode: PlayMode;
  onPlayModeChange: (mode: PlayMode) => void;
  /**
   * Render the full-width close button. Only the whole-frame overlay needs it:
   * it has no Popover dismissal of its own, while the desktop Popover must not
   * show a Tutup button at all. Layout is identical either way.
   */
  showClose?: boolean;
  /**
   * Invoked by the Tutup button and by Esc. The desktop Popover leaves it out:
   * Radix already closes on Esc and outside click.
   */
  onClose?: () => void;
  /**
   * Element that receives focus when this surface unmounts (the Gauge button
   * that opened it). Focus restore belongs to the surface because it is the
   * only place that knows exactly when the panel goes away.
   */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

export function PlaybackRatePanel({
  dict,
  playbackRate,
  onPlaybackRateChange,
  playMode,
  onPlayModeChange,
  showClose = false,
  onClose,
  returnFocusRef,
}: PlaybackRatePanelProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  // External rate / mode changes (fast-forward, restored prefs, [ ] keys) win
  // over a draft that an interrupted drag never committed.
  const [rateDraft, setRateDraft] = useState<number | null>(null);
  const [playModeDraft, setPlayModeDraft] = useState<number | null>(null);
  useEffect(() => {
    setRateDraft(null);
  }, [playbackRate]);
  useEffect(() => {
    setPlayModeDraft(null);
  }, [playMode]);

  // Opening moves focus INTO the surface (first slider, else the close button)
  // so keyboard and screen-reader users are not left on a button behind an
  // overlay; unmounting hands focus back to the control that opened it.
  // The focus is DEFERRED by one task on purpose: focusing the Radix thumb in
  // the same commit that mounts it runs before the collection has indexed the
  // thumb, so its onFocus handler stores an undefined index and every later
  // Arrow key step becomes a no-op (Home/End still work — they use fixed
  // indices). One macrotask later the index is real and arrow stepping works.
  useEffect(() => {
    const timer = setTimeout(() => {
      const target =
        rootRef.current?.querySelector<HTMLElement>('[role="slider"]') ??
        closeRef.current;
      target?.focus();
    }, 0);
    return () => {
      clearTimeout(timer);
      const returnTo = returnFocusRef?.current;
      if (returnTo && document.contains(returnTo)) returnTo.focus();
    };
  }, [returnFocusRef]);

  // Esc closes only surfaces that own their dismissal (the overlay sheet); the
  // Popover passes no onClose and keeps Radix's own Escape handling.
  useEffect(() => {
    const root = rootRef.current;
    if (!root || !onClose) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      onClose();
    };
    root.addEventListener('keydown', handleKeyDown);
    return () => root.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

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

  const playModeIndex = playModeToSliderIndex(playMode);
  const modeSliderValue = playModeDraft ?? playModeIndex;
  const activePlayMode = sliderIndexToPlayMode(modeSliderValue);
  const rateSliderValue = quantizePlaybackRate(playbackRate);
  const thumbRate = rateDraft ?? rateSliderValue;
  // The readout names the rate actually in effect, which can sit outside the
  // slider range (fast-forward runs at 3x while the slider tops out at 2x);
  // only the thumb is clamped, so a fast-forward never reads back as "2.00x".
  const displayRateText = `${(rateDraft ?? playbackRate).toFixed(2)}x`;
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

  return (
    <div className="entei-rate-sheet" ref={rootRef}>
      <div className="entei-rate-sheet-group">
        <div className="entei-rate-sheet-row">
          <span className="entei-rate-sheet-label">{dict.rateLabel}</span>
          <span className="entei-rate-sheet-value" aria-hidden="true">
            {displayRateText}
          </span>
        </div>
        <Slider
          className="entei-rate-slider entei-rate-sheet-slider"
          value={[thumbRate]}
          min={RATE_SLIDER_MIN}
          max={RATE_SLIDER_MAX}
          step={RATE_SLIDER_STEP}
          onValueChange={handleRateSlide}
          onValueCommit={handleRateCommit}
          aria-label={dict.rateAriaLabel}
          ariaValueText={displayRateText}
        />
      </div>
      <div className="entei-rate-sheet-group">
        <div className="entei-rate-sheet-row entei-rate-sheet-row--mode">
          <span className="entei-rate-sheet-label">{dict.playModeLabel}</span>
          <span className="entei-rate-sheet-value" aria-hidden="true">
            {playModeLabels[activePlayMode]}
          </span>
        </div>
        <Slider
          className="entei-play-mode-slider entei-rate-sheet-mode-slider"
          value={[modeSliderValue]}
          min={0}
          max={PLAY_MODE_ORDER.length - 1}
          step={1}
          onValueChange={handlePlayModeSlide}
          onValueCommit={handlePlayModeCommit}
          aria-label={dict.playModeLabel}
          ariaValueText={playModeLabels[activePlayMode]}
        />
      </div>
      {/* The whole-frame overlay has no Popover dismissal of its own, so it is
          the only surface that renders the Tutup button. */}
      {showClose && onClose && (
        <button
          ref={closeRef}
          type="button"
          className="entei-rate-sheet-close"
          onClick={onClose}
        >
          {dict.rateCloseLabel}
        </button>
      )}
    </div>
  );
}
