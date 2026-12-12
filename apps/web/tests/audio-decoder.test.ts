// SPDX-License-Identifier: Apache-2.0
// Pure-logic tests for the PCM downsampler used by `decodeToMono16k`.
// (Ported verbatim from the retired WASM-era planner test, which was the only
// place `downsampleMono` was covered.)

import { describe, expect, it } from 'bun:test';
import { downsampleMono } from '../src/features/player/audio-decoder';

describe('downsampleMono', () => {
  it('returns empty when input is empty or rate is invalid', () => {
    expect(downsampleMono(new Float32Array(0), 44100).length).toBe(0);
    expect(downsampleMono(new Float32Array([1, 2]), 0).length).toBe(0);
  });

  it('keeps same-rate input unchanged', () => {
    const mono = new Float32Array([0, 0.5, 1, 0.5]);
    expect(Array.from(downsampleMono(mono, 16000, 16000))).toEqual([0, 0.5, 1, 0.5]);
  });

  it('downsamples 48 kHz to 16 kHz with the expected length and amplitude', () => {
    const mono = new Float32Array(48).fill(1);
    const out = downsampleMono(mono, 48000, 16000);
    expect(out).toHaveLength(16);
    expect(out.every((value) => Math.abs(value - 1) < 1e-6)).toBe(true);
  });

  it('interpolates fractional sample positions', () => {
    const out = downsampleMono(new Float32Array([0, 1, 0]), 3000, 2000);
    expect(out).toHaveLength(2);
    expect(out[0]).toBeCloseTo(0);
    expect(out[1]).toBeCloseTo(0.5);
  });
});
