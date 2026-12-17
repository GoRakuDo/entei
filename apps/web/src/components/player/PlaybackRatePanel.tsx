/**
 * PlaybackRatePanel — shared speed + play-mode UI.
 * ---------------------------------------------------------------------------
 * One body reused by every rate surface so their layout, sliders,
 * quantization and commit semantics stay identical:
 *   - wide desktop: inside the PlayerControls rate Popover (220px column),
 *   - Android / narrow viewport: inside the player-frame overlay speed menu.
 *
 * Both host the SAME 'sheet' markup: a label row with the current value at its
 * right end and the slider underneath. The three-point mode scale labels are
 * gone — the value already sits on the row, so a second set of strings under
 * the slider was redundant. Only the frame-overlay surface (variant 'sheet')
 * needs a way out, so the Tutup button belongs to it alone; a Popover closes
 * on outside click / Esc and never shows one.
 *
 * Drafts live here: Radix fires onValueChange on every drag frame, so the
 * thumb/readout follow the finger locally and the player is called once on
 * release (onValueCommit). Unmounting the surface (popover close, panel view
 * switch, dialog close) drops an interrupted drag's draft for free.
 * ---------------------------------------------------------------------------
 */
'use client';

import { useState, useCallback, useEffect } from 'react';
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
   * Layout is identical for both variants (label + current value on one row,
   * slider below). 'sheet' additionally renders the full-width close button —
   * it is a whole-frame surface with no Popover dismissal, while the desktop
   * Popover must not show a Tutup button at all.
   */
  variant: 'popover' | 'sheet';
  /** Sheet only: invoked by the full-width close button (Tutup). */
  onClose?: () => void;
}

export function PlaybackRatePanel({
  dict,
  playbackRate,
  onPlaybackRateChange,
  playMode,
  onPlayModeChange,
  variant,
  onClose,
}: PlaybackRatePanelProps) {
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

  return (
    <div className="entei-rate-sheet">
      <div className="entei-rate-sheet-group">
        <div className="entei-rate-sheet-row">
          <span className="entei-rate-sheet-label">{dict.rateLabel}</span>
          <span className="entei-rate-sheet-value" aria-hidden="true">
            {displayRate.toFixed(2)}x
          </span>
        </div>
        <Slider
          className="entei-rate-slider entei-rate-sheet-slider"
          value={[displayRate]}
          min={RATE_SLIDER_MIN}
          max={RATE_SLIDER_MAX}
          step={RATE_SLIDER_STEP}
          onValueChange={handleRateSlide}
          onValueCommit={handleRateCommit}
          aria-label={dict.rateAriaLabel}
          ariaValueText={`${displayRate.toFixed(2)}x`}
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
      {variant === 'sheet' && onClose && (
        <button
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
