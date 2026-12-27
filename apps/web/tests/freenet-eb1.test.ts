import { describe, expect, test } from 'bun:test';
import {
  decodeEb1StateBytes,
  isEb1State,
  isEb2State,
  isEbCompressedState,
} from '@/features/timeline/freenet-eb1';

describe('freenet EB1 state envelope helper', () => {
  test('detects the b"EB1" magic only', () => {
    expect(isEb1State([0x45, 0x42, 0x31, 0x00])).toBe(true);
    expect(isEb1State([0x7b, 0x7d])).toBe(false); // legacy `{}` JSON
    expect(isEb1State([])).toBe(false);
    expect(isEb1State(null)).toBe(false);
    // EB2 (timeline chunk blocks) is NOT EB1.
    expect(isEb1State([0x45, 0x42, 0x32, 0x00])).toBe(false);
  });

  test('detects EB2 and any compressed (EB1 or EB2) state', () => {
    expect(isEb2State([0x45, 0x42, 0x32, 0x00])).toBe(true);
    expect(isEb2State([0x45, 0x42, 0x31, 0x00])).toBe(false);
    expect(isEb2State([0x7b, 0x7d])).toBe(false);
    expect(isEb2State([])).toBe(false);
    expect(isEbCompressedState([0x45, 0x42, 0x31, 0x00])).toBe(true);
    expect(isEbCompressedState([0x45, 0x42, 0x32, 0x00])).toBe(true);
    expect(isEbCompressedState([0x7b, 0x7d])).toBe(false); // legacy JSON
    expect(isEbCompressedState(null)).toBe(false);
  });

  test('fails closed outside the Tauri runtime (never decodes to empty)', async () => {
    expect(
      await decodeEb1StateBytes('freenet_profile_state_decode', [0x45, 0x42, 0x31]),
    ).toBeNull();
  });
});
