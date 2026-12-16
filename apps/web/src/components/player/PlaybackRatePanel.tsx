/**
 * PlaybackRatePanel — shared speed + play-mode UI.
 * ---------------------------------------------------------------------------
 * One body reused by all three rate surfaces so their sliders, quantization
 * and commit semantics stay identical:
 *   - desktop: inside the PlayerControls rate Popover (compact layout),
 *   - Android portrait: inside the RightPanel's speed view,
 *   - Android landscape: inside the centred rate Dialog.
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
   * 'popover' keeps the desktop compact layout (label above, readout beside
   * the slider, three mode scale labels). 'sheet' is the Android layout:
   * label + current value on one row, slider below, full-width close button.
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
  const activePlayModeIndex = playModeToSliderIndex(activePlayMode);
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

  if (variant === 'sheet') {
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
        {onClose && (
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

  return (
    <>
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
    </>
  );
}
