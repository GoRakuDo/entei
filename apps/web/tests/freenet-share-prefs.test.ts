/**
 * Tests for the Freenet share-size setting (Settings > Umum).
 * ---------------------------------------------------------------------------
 * Pure rules only — no node, no database:
 * - the default is 0.25 %,
 * - values below 0.1 % clamp back up (the floor is a lock, not a hint),
 * - non-finite input falls back to the default,
 * - the stored value round-trips through localStorage (which the desktop
 *   settings-store mirrors to SQLite under `settings:<key>`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  FREENET_SHARE_PCT_DEFAULT,
  FREENET_SHARE_PCT_MAX,
  FREENET_SHARE_PCT_MIN,
  FREENET_SHARE_PCT_STORAGE_KEY,
  clampFreenetSharePct,
  readFreenetSharePct,
  writeFreenetSharePct,
} from '../src/features/settings/freenet-share-prefs';
import { SETTINGS_STORAGE_KEYS } from '../src/features/settings/settings-store';

describe('freenet share size (clamping rules)', () => {
  it('defaults to 0.25 % and locks the minimum at 0.1 %', () => {
    expect(FREENET_SHARE_PCT_DEFAULT).toBe(0.25);
    expect(FREENET_SHARE_PCT_MIN).toBe(0.1);
    expect(FREENET_SHARE_PCT_MAX).toBe(100);
  });

  it('clamps below the minimum back up to 0.1', () => {
    expect(clampFreenetSharePct(0.1)).toBe(0.1);
    expect(clampFreenetSharePct(0.099)).toBe(0.1);
    expect(clampFreenetSharePct(0)).toBe(0.1);
    expect(clampFreenetSharePct(-3)).toBe(0.1);
  });

  it('clamps above the maximum down to 100', () => {
    expect(clampFreenetSharePct(100)).toBe(100);
    expect(clampFreenetSharePct(250)).toBe(100);
  });

  it('falls back to the default for non-finite input', () => {
    expect(clampFreenetSharePct(Number.NaN)).toBe(0.25);
    expect(clampFreenetSharePct(Number.POSITIVE_INFINITY)).toBe(0.25);
  });
});

describe('freenet share size (persistence)', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it('is registered for the desktop SQLite settings mirror', () => {
    expect(SETTINGS_STORAGE_KEYS).toContain(FREENET_SHARE_PCT_STORAGE_KEY);
    // The Rust node reads `settings:` + this key from the KV store.
    expect(FREENET_SHARE_PCT_STORAGE_KEY).toBe('entei.freenet.share-pct.v1');
  });

  it('returns the default when nothing is stored', () => {
    expect(readFreenetSharePct()).toBe(0.25);
  });

  it('round-trips a saved value', () => {
    expect(writeFreenetSharePct(0.5)).toBe(0.5);
    expect(localStorage.getItem(FREENET_SHARE_PCT_STORAGE_KEY)).toBe('0.5');
    expect(readFreenetSharePct()).toBe(0.5);
  });

  it('stores the clamped value when asked for something below the minimum', () => {
    expect(writeFreenetSharePct(0.01)).toBe(0.1);
    expect(localStorage.getItem(FREENET_SHARE_PCT_STORAGE_KEY)).toBe('0.1');
    expect(readFreenetSharePct()).toBe(0.1);
  });

  it('reads a corrupt or out-of-range stored value safely', () => {
    localStorage.setItem(FREENET_SHARE_PCT_STORAGE_KEY, 'garbage');
    expect(readFreenetSharePct()).toBe(0.25);
    localStorage.setItem(FREENET_SHARE_PCT_STORAGE_KEY, '0.001');
    expect(readFreenetSharePct()).toBe(0.1);
    localStorage.setItem(FREENET_SHARE_PCT_STORAGE_KEY, '999');
    expect(readFreenetSharePct()).toBe(100);
  });
});
