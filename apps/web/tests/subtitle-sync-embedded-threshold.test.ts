/**
 * shouldUseEmbeddedAsReference — embedded-subtitle density gate.
 * ---------------------------------------------------------------------------
 * libmpv exposes the top-most rendered ASS event only, so a heavily overlapped
 * track yields far fewer cues than it has events (measured: 98 of 261 on a
 * 24-minute episode). A sparse extraction must NOT be used as the sync
 * reference — the caller falls back to audio-based sync instead.
 *
 * Floor: `cueCount >= 30 && cueCount >= durationSec / 30`.
 *   - 1422 s (23.7 min) → 47.4 cues minimum.
 *   - `durationSec` 0 / non-finite degrades to the absolute floor alone.
 * ---------------------------------------------------------------------------
 */

import { describe, it, expect } from 'bun:test';
import {
  shouldUseEmbeddedAsReference,
} from '../src/features/player/subtitle-sync-gate';

describe('shouldUseEmbeddedAsReference', () => {
  it('rejects a sparse track even on a short runtime', () => {
    expect(shouldUseEmbeddedAsReference(10, 300)).toBe(false);
  });

  it('rejects an empty extraction', () => {
    expect(shouldUseEmbeddedAsReference(0, 1422)).toBe(false);
  });

  it('accepts a dense track on a long runtime', () => {
    // 1422 s → floor 47.4 → 48+ passes.
    expect(shouldUseEmbeddedAsReference(98, 1422)).toBe(true);
  });

  it('is false exactly at the density floor (1422/30 = 47.4)', () => {
    expect(shouldUseEmbeddedAsReference(47, 1422)).toBe(false);
    expect(shouldUseEmbeddedAsReference(48, 1422)).toBe(true);
  });

  it('degrades to the absolute floor when duration is 0 or non-finite', () => {
    // Unknown runtime: only `cueCount >= 30` gates the decision.
    expect(shouldUseEmbeddedAsReference(29, 0)).toBe(false);
    expect(shouldUseEmbeddedAsReference(30, 0)).toBe(true);
    expect(shouldUseEmbeddedAsReference(30, Number.NaN)).toBe(true);
    expect(shouldUseEmbeddedAsReference(30, Number.POSITIVE_INFINITY)).toBe(
      true,
    );
  });

  it('never divides by zero for very short runtimes', () => {
    // 30 s → floor 1; any cueCount >= 30 clears it trivially.
    expect(shouldUseEmbeddedAsReference(30, 30)).toBe(true);
  });
});
