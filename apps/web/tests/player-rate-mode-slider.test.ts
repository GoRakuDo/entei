/**
 * Tests for the rate / play-mode slider contract (PlayerControls).
 * ---------------------------------------------------------------------------
 * The rate control is a continuous 0–2x slider and the play mode is a single
 * 3-point slider, so these tests pin the numbers the UI renders from:
 *   - rate range 0–2x, 0.05 step (0 = legal "frozen" speed),
 *   - quantization of Radix float step drift,
 *   - the 3-point mode mapping and its clamp/round behaviour,
 *   - keyboard rate stepping from a continuous (non-list) rate.
 */

import { describe, it, expect } from 'bun:test';
import {
  RATE_SLIDER_MIN,
  RATE_SLIDER_MAX,
  RATE_SLIDER_STEP,
  quantizePlaybackRate,
  resolvePlaybackRate,
  PLAY_MODE_ORDER,
  playModeToSliderIndex,
  sliderIndexToPlayMode,
  stepPlaybackRate,
} from '@/features/player/control-helpers';

describe('rate slider range', () => {
  it('spans 0–2x with a 0.05 step', () => {
    expect(RATE_SLIDER_MIN).toBe(0);
    expect(RATE_SLIDER_MAX).toBe(2);
    expect(RATE_SLIDER_STEP).toBe(0.05);
  });

  it('reaches the top of the range exactly on a step boundary', () => {
    const steps = (RATE_SLIDER_MAX - RATE_SLIDER_MIN) / RATE_SLIDER_STEP;
    expect(Number.isInteger(steps)).toBe(true);
    expect(RATE_SLIDER_MIN + steps * RATE_SLIDER_STEP).toBeCloseTo(2, 10);
  });

  it('keeps 0 as a legal rate (HTML media allows speed 0)', () => {
    expect(quantizePlaybackRate(0)).toBe(0);
  });

  it('quantizes float step drift to the 2 decimals the label prints', () => {
    // Radix returns 0.05 * 6 = 0.30000000000000004
    expect(quantizePlaybackRate(0.05 * 6)).toBe(0.3);
    expect(quantizePlaybackRate(1.3000000000000003)).toBe(1.3);
    expect(quantizePlaybackRate(0.30000000000000004).toFixed(2)).toBe('0.30');
  });

  it('clamps out-of-range and non-finite values into the slider range', () => {
    expect(quantizePlaybackRate(-1)).toBe(0);
    // fast-forward mode drives the rate to 3x — outside the slider range
    expect(quantizePlaybackRate(3)).toBe(2);
    expect(quantizePlaybackRate(Number.NaN)).toBe(1);
  });
});

describe('resolvePlaybackRate', () => {
  it('clamps a requested rate into the 0–2x slider range', () => {
    expect(resolvePlaybackRate(1, 3)).toBe(2);
    expect(resolvePlaybackRate(1, -0.5)).toBe(0);
  });

  it('returns null when the requested rate is already in effect (no re-send)', () => {
    expect(resolvePlaybackRate(1, 1)).toBeNull();
    expect(resolvePlaybackRate(1.3, 0.05 * 26)).toBeNull();
  });

  it('returns the clamped/quantized value when it differs from current', () => {
    expect(resolvePlaybackRate(1, 1.05)).toBe(1.05);
    expect(resolvePlaybackRate(1, 0.05 * 30)).toBe(1.5);
    // fast-forward's 3x sits outside the slider range and is distinguishable
    // from a committed 2x.
    expect(resolvePlaybackRate(3, 2)).toBe(2);
  });
});

describe('play mode slider', () => {
  it('has exactly three points', () => {
    expect(PLAY_MODE_ORDER.length).toBe(3);
    expect([...PLAY_MODE_ORDER]).toEqual([
      'normal',
      'condensed',
      'fast-forward',
    ]);
  });

  it('maps each mode to its own slider index (round-trip)', () => {
    expect(playModeToSliderIndex('normal')).toBe(0);
    expect(playModeToSliderIndex('condensed')).toBe(1);
    expect(playModeToSliderIndex('fast-forward')).toBe(2);

    for (const mode of PLAY_MODE_ORDER) {
      expect(sliderIndexToPlayMode(playModeToSliderIndex(mode))).toBe(mode);
    }
  });

  it('rounds and clamps a slider index into the 3 valid points', () => {
    expect(sliderIndexToPlayMode(0.4)).toBe('normal');
    expect(sliderIndexToPlayMode(1.6)).toBe('fast-forward');
    expect(sliderIndexToPlayMode(-5)).toBe('normal');
    expect(sliderIndexToPlayMode(9)).toBe('fast-forward');
    expect(sliderIndexToPlayMode(Number.NaN)).toBe('normal');
  });
});

describe('stepPlaybackRate', () => {
  it('steps up to the next discrete rate from a list member', () => {
    expect(stepPlaybackRate(1, 1)).toBe(1.25);
    expect(stepPlaybackRate(1, -1)).toBe(0.75);
  });

  it('steps from a continuous rate that is not a list member', () => {
    // indexOf() would return -1 here and the old code jumped to the wrong end.
    expect(stepPlaybackRate(1.05, 1)).toBe(1.25);
    expect(stepPlaybackRate(1.05, -1)).toBe(1);
    expect(stepPlaybackRate(0.3, 1)).toBe(0.5);
    expect(stepPlaybackRate(0.3, -1)).toBe(0.25);
  });

  it('parks at the ends instead of wrapping', () => {
    expect(stepPlaybackRate(2, 1)).toBe(2);
    expect(stepPlaybackRate(0.25, -1)).toBe(0.25);
    // rate 0 (slider far left) is already the slowest position: the `[` key
    // must stay there instead of jumping UP to 0.25x.
    expect(stepPlaybackRate(0, -1)).toBe(0);
    expect(stepPlaybackRate(0.1, -1)).toBe(0.1);
  });
});
