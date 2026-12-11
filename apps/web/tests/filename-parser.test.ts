import { describe, expect, it } from 'bun:test';
import { parseMediaFileName } from '../src/features/player/filename-parser';

describe('parseMediaFileName', () => {
  it('parses the documented MagicStar example', () => {
    expect(
      parseMediaFileName(
        '[MagicStar] Meitantei no Mama de Ite EP01 [WEBDL] [1080p] [TELASA] [JPN_SUB]',
      ),
    ).toEqual({ title: 'Meitantei no Mama de Ite', episode: 1 });
  });

  it('parses a bare title without episode', () => {
    expect(parseMediaFileName('Sousou no Frieren 1080p.mkv')).toEqual({
      title: 'Sousou no Frieren',
      episode: null,
    });
  });

  it('handles S01E01 season+episode', () => {
    expect(parseMediaFileName('Show Name S01E03 1080p.mkv')).toEqual({
      title: 'Show Name',
      episode: 3,
    });
  });

  it('handles 1x01 season+episode', () => {
    expect(parseMediaFileName('Title - 1x04 - WEB.mkv')).toEqual({
      title: 'Title',
      episode: 4,
    });
  });

  it('handles bare E01', () => {
    expect(parseMediaFileName('Anime E12.mkv')).toEqual({
      title: 'Anime',
      episode: 12,
    });
  });

  it('uses the selected marker consistently for the title and episode', () => {
    expect(parseMediaFileName('Show EP12 - 01.mkv')).toEqual({
      title: 'Show',
      episode: 12,
    });
  });

  it('handles 第n話 (Japanese episode marker)', () => {
    expect(parseMediaFileName('葬送のフリーレン 第2話.mkv')).toEqual({
      title: '葬送のフリーレン',
      episode: 2,
    });
  });

  it('removes year tags and normalizes dots/underscores', () => {
    expect(parseMediaFileName('Kekkon_Surutte_Masaka (2024) EP05.mkv')).toEqual({
      title: 'Kekkon Surutte Masaka',
      episode: 5,
    });
  });

  it('strips multiple bracket tags', () => {
    expect(parseMediaFileName('[Sub] Title E07 [HEVC] [JPN_SUB].mp4')).toEqual({
      title: 'Title',
      episode: 7,
    });
  });

  it('returns empty title/episode null for a tag-only name', () => {
    expect(parseMediaFileName('[1080p] [HEVC].mkv')).toEqual({
      title: '',
      episode: null,
    });
  });

  it('returns empty for an empty input', () => {
    expect(parseMediaFileName('')).toEqual({ title: '', episode: null });
    expect(parseMediaFileName('   ')).toEqual({ title: '', episode: null });
  });

  it('BUG 1: "Movie 2024 The Beginning.mkv" → episode null (year not an episode)', () => {
    expect(parseMediaFileName('Movie 2024 The Beginning.mkv')).toEqual({
      title: 'Movie 2024 The Beginning',
      episode: null,
    });
  });

  it('BUG 1: "Frieren Season 2 - 05.mkv" → episode 5 (last standalone token, trailing season stripped)', () => {
    expect(parseMediaFileName('Frieren Season 2 - 05.mkv')).toEqual({
      title: 'Frieren',
      episode: 5,
    });
  });

  it('BUG 1: "One Piece - 1099.mp4" → episode 1099 (4-digit bare number)', () => {
    expect(parseMediaFileName('One Piece - 1099.mp4')).toEqual({
      title: 'One Piece',
      episode: 1099,
    });
  });

  it('BUG 1: "[SubsPlease] Sousou no Frieren - 01 (1080p) [HEVC].mkv" → episode 1', () => {
    expect(
      parseMediaFileName('[SubsPlease] Sousou no Frieren - 01 (1080p) [HEVC].mkv'),
    ).toEqual({
      title: 'Sousou no Frieren',
      episode: 1,
    });
  });

  it('keeps a title from a full path while leaving Season 2 as context', () => {
    expect(
      parseMediaFileName('D:/Anime/K-ON!!/Season 2/K-ON!! - 01.mkv'),
    ).toEqual({ title: 'K-ON!!', episode: 1 });
  });

  it('parses a movie title from a full path', () => {
    expect(
      parseMediaFileName('D:/Anime/K-ON!/The Movie/K-ON! the Movie.mkv'),
    ).toEqual({ title: 'K-ON! the Movie', episode: null });
  });

  it('strips (BD 1080p) release tags from the reported movie filename', () => {
    expect(
      parseMediaFileName(
        '[MegaMT80] Kimi no Na wa. (2016) (BD 1080p) [0E49A996].mkv',
      ),
    ).toEqual({ title: 'Kimi no Na wa', episode: null });
  });

  it('strips UHD / Remux / BDRip tags and separator-only parentheses', () => {
    expect(
      parseMediaFileName('Kimi no Na wa. (2016) (UHD BDRip Remux).mkv'),
    ).toEqual({ title: 'Kimi no Na wa', episode: null });
    expect(parseMediaFileName('Title (BD-1080p x265).mkv')).toEqual({
      title: 'Title',
      episode: null,
    });
  });

  it('drops a whole release-info paren even with extra release tags', () => {
    expect(
      parseMediaFileName('Kimi no Na wa. (2016) (BD 1080p JPN).mkv'),
    ).toEqual({ title: 'Kimi no Na wa', episode: null });
  });

  // Trailing-season strip: a short-season marker stuck to the title end
  // breaks catalog search ("Sousou no Frieren S2" → "Tidak ada hasil").
  it('strips a trailing S2 season marker from the title', () => {
    expect(
      parseMediaFileName(
        '[SubsPlease] Sousou no Frieren S2 - 04 (1080p) [698a197a].mkv',
      ),
    ).toEqual({ title: 'Sousou no Frieren', episode: 4 });
  });

  it('strips a trailing "2nd Season" marker from the title', () => {
    expect(parseMediaFileName('Frieren 2nd Season - 05.mkv')).toEqual({
      title: 'Frieren',
      episode: 5,
    });
  });

  it('does not empty the title when the whole name is a season marker', () => {
    const parsed = parseMediaFileName('S2 - 04.mkv');
    expect(parsed.title).not.toBe('');
    expect(parsed.episode).toBe(4);
  });

  it('keeps a zero number in the title (not a season marker)', () => {
    expect(parseMediaFileName('Steins;Gate 0 - 04.mkv')).toEqual({
      title: 'Steins;Gate 0',
      episode: 4,
    });
  });

  it('strips only one trailing season marker (no chaining)', () => {
    expect(parseMediaFileName('Frieren S2 S3 - 04.mkv')).toEqual({
      title: 'Frieren S2',
      episode: 4,
    });
  });
});
