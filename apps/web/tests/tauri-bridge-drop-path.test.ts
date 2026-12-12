/**
 * Unit tests for the pure half of the native drop-path resolver.
 *
 * A Tauri v2 WebView2 `File` carries no absolute path, so a dropped local
 * media file reaches mpv only through the paths recorded from the native
 * drag-drop event. `matchPhysicalPath` is the pure decision that pairs one
 * `File` with one recorded path list; every rule below exists because getting
 * it wrong either loses the path (subtitle extraction + audio sync silently
 * unavailable) or invents a wrong one (mpv opens the wrong file).
 */
import { describe, expect, it } from 'bun:test';
import {
  DROP_PATH_TTL_MS,
  matchPhysicalPath,
  normalizeDropPaths,
} from '@/features/player/tauri-bridge';

const dropped = (name: string): File => new File(['x'], name);

describe('matchPhysicalPath', () => {
  it('resolves nothing when no drop was recorded', () => {
    expect(matchPhysicalPath(dropped('ep01.mkv'), [], 1000, 900)).toBeNull();
    // droppedAt 0 means "never observed a drop" — not "an old drop".
    expect(
      matchPhysicalPath(dropped('ep01.mkv'), ['Z:\\Anime\\ep01.mkv'], 1000, 0),
    ).toBeNull();
  });

  it('accepts a lone dropped path even when the basename differs', () => {
    expect(
      matchPhysicalPath(
        dropped('[SubsPlease] Ikoku Nikki - 08 (1080p) [E279AFB6].mkv'),
        ['Z:\\Anime\\renamed.mkv'],
        1000,
        900,
      ),
    ).toBe('Z:\\Anime\\renamed.mkv');
  });

  it('keeps a lone dropped path usable far past the old 2 s window', () => {
    // The DOM `drop` handler and the native event race, so the path can land
    // seconds late on a large file — the 2 s window used to drop it.
    expect(
      matchPhysicalPath(
        dropped('ep01.mkv'),
        ['Z:\\Anime\\ep01.mkv'],
        5000,
        1000,
      ),
    ).toBe('Z:\\Anime\\ep01.mkv');
  });

  it('refuses a drop older than the TTL', () => {
    expect(
      matchPhysicalPath(
        dropped('ep01.mkv'),
        ['Z:\\Anime\\ep01.mkv'],
        1000 + DROP_PATH_TTL_MS + 1,
        1000,
      ),
    ).toBeNull();
  });

  it('matches a basename that differs only in case', () => {
    expect(
      matchPhysicalPath(
        dropped('EP01.MKV'),
        ['Z:\\Anime\\ep01.mkv'],
        1000,
        900,
      ),
    ).toBe('Z:\\Anime\\ep01.mkv');
  });

  it('picks the matching one out of a multi-path drop', () => {
    const paths = ['Z:\\Anime\\a.mkv', 'Z:\\Anime\\b.mkv'];
    expect(matchPhysicalPath(dropped('b.mkv'), paths, 1000, 900)).toBe(
      'Z:\\Anime\\b.mkv',
    );
  });

  it('resolves nothing when a multi-path drop has no basename match', () => {
    const paths = ['Z:\\Anime\\a.mkv', 'Z:\\Anime\\b.mkv'];
    expect(matchPhysicalPath(dropped('unknown.mkv'), paths, 1000, 900)).toBeNull();
  });

  it('does not fall over on a percent-encoded drop path', () => {
    // `%E5%90%8D` is 名; the decoded basename must match the `File` name.
    expect(
      matchPhysicalPath(
        dropped('名探偵.mkv'),
        ['Z:\\Anime\\%E5%90%8D%E6%8E%A2%E5%81%B5.mkv'],
        1000,
        900,
      ),
    ).toBe('Z:\\Anime\\%E5%90%8D%E6%8E%A2%E5%81%B5.mkv');
    // A malformed `%` tail must not throw — it simply never matches.
    expect(() =>
      matchPhysicalPath(
        dropped('bad.mkv'),
        ['Z:\\Anime\\100%bad.mkv', 'Z:\\Anime\\other.mkv'],
        1000,
        900,
      ),
    ).not.toThrow();
  });
});

describe('normalizeDropPaths', () => {
  it('keeps only non-blank unique strings', () => {
    expect(
      normalizeDropPaths(['Z:\\a.mkv', '', '   ', 42, null, 'Z:\\a.mkv', 'Z:\\b.mkv']),
    ).toEqual(['Z:\\a.mkv', 'Z:\\b.mkv']);
  });

  it('returns an empty list for a non-array payload', () => {
    expect(normalizeDropPaths(undefined)).toEqual([]);
    expect(normalizeDropPaths('Z:\\a.mkv')).toEqual([]);
  });
});
