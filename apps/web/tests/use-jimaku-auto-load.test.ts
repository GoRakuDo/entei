import { describe, expect, it, vi, beforeEach, afterEach } from 'bun:test';
import { renderHook } from '@testing-library/react';
import { act } from 'react';
import {
  extractSeasonHint,
  normalizeTitle,
  pickJimakuEntry,
  pickJimakuSubtitle,
  useJimakuAutoLoad,
} from '../src/features/player/use-jimaku-auto-load';
import type { JimakuEntry } from '../src/features/player/jimaku-client';

// Mock the P1 modules so the hook logic is tested in isolation.
const prefs = vi.hoisted(() => ({
  autoLoadEnabled: true,
  apiKey: 'test-key',
}));

vi.mock('../src/features/player/jimaku-preferences', () => ({
  readJimakuPreferences: () => ({ ...prefs }),
  shouldShowJimakuToast: () => true,
  incrementJimakuToastCount: () => 1,
}));

const client = vi.hoisted(() => ({
  search: vi.fn(),
  files: vi.fn(),
  download: vi.fn(),
}));

vi.mock('../src/features/player/jimaku-client', () => ({
  searchJimakuEntries: (...a: unknown[]) => client.search(...a),
  getJimakuEntryFiles: (...a: unknown[]) => client.files(...a),
  downloadJimakuSubtitle: (...a: unknown[]) => client.download(...a),
}));

const entry = (id: number, name: string, anime = true): JimakuEntry => ({
  id,
  name,
  english_name: name,
  japanese_name: name,
  flags: { anime, movie: /movie/i.test(name), adult: false, external: false },
});

describe('pickJimakuSubtitle', () => {
  it('prefers a clean dialogue SRT over a huge font-embedded ASS', () => {
    // Regression: the reported Kimi no Na wa entry. The 4.15 MB ASS used to
    // win on a largest-first sort and took ~16s to download.
    const best = pickJimakuSubtitle([
      { url: 'a', name: 'Your Name[AnimeKaizoku].ja-en.ass', size: 4_149_630, last_modified: '' },
      { url: 'b', name: '君の名は。.WEBRip.Amazon.ja-jp[sdh].srt', size: 136_000, last_modified: '' },
      { url: 'c', name: '君の名は。Resinc.srt', size: 141_000, last_modified: '' },
    ]);
    expect(best?.url).not.toBe('a');
  });

  it('prefers a Japanese-native filename over a romaji one', () => {
    const best = pickJimakuSubtitle([
      { url: 'romaji', name: 'Kimi.no.Na.wa.2016.srt', size: 140_000, last_modified: '' },
      { url: 'jp', name: '君の名は。.srt', size: 140_000, last_modified: '' },
    ]);
    expect(best?.url).toBe('jp');
  });

  it('falls back to the largest file when every candidate is tiny', () => {
    const best = pickJimakuSubtitle([
      { url: 'small', name: 'movie.small.srt', size: 200, last_modified: '' },
      { url: 'big', name: 'movie.b.srt', size: 100, last_modified: '' },
    ]);
    expect(best?.url).toBe('small');
  });

  it('prefers .srt over an equal-sized .ass', () => {
    const best = pickJimakuSubtitle([
      { url: 'ass', name: 'track.ass', size: 140_000, last_modified: '' },
      { url: 'srt', name: 'track.srt', size: 140_000, last_modified: '' },
    ]);
    expect(best?.url).toBe('srt');
  });
});

describe('pickJimakuEntry', () => {
  it('keeps the Season-1/base K-ON! entry for the base query', () => {
    const result = pickJimakuEntry(
      [entry(2, 'K-ON!!'), entry(1, 'K-ON!'), entry(3, 'K-ON! the Movie')],
      'K-ON!',
      'K-ON! 01.mkv',
    );
    expect(result?.id).toBe(1);
    expect(normalizeTitle(result?.name ?? '')).toBe('k on');
  });

  it('uses the Season 2 path to choose K-ON!!', () => {
    const result = pickJimakuEntry(
      [entry(1, 'K-ON!'), entry(2, 'K-ON!!'), entry(3, 'K-ON! the Movie')],
      'K-ON!!',
      'D:/Anime/K-ON!!/Season 2/K-ON!! - 01.mkv',
    );
    expect(result?.id).toBe(2);
  });

  it('uses a movie path to choose the movie entry', () => {
    const result = pickJimakuEntry(
      [entry(1, 'K-ON!'), entry(2, 'K-ON!!'), entry(3, 'K-ON! the Movie')],
      'K-ON!',
      'The Movie/K-ON! 01.mkv',
    );
    expect(result?.id).toBe(3);
  });

  it('prefers the 2nd-Season entry when the filename carries an S2 marker', () => {
    // Reported case: [SubsPlease] Sousou no Frieren S2 - 04 (1080p) ....mkv
    // The title is stripped to "Sousou no Frieren", but the S2 hint in the
    // filename must prefer the "2nd Season" catalog entry over the base one.
    const result = pickJimakuEntry(
      [entry(729, 'Sousou no Frieren'), entry(730, 'Sousou no Frieren 2nd Season')],
      'Sousou no Frieren',
      '[SubsPlease] Sousou no Frieren S2 - 04 (1080p) [698a197a].mkv',
    );
    expect(result?.id).toBe(730);
    expect(result?.name).toBe('Sousou no Frieren 2nd Season');
  });

  it('keeps the exact Meitantei entry as the first preference', () => {
    const result = pickJimakuEntry(
      [entry(12426, 'Meitantei no Mama de Ite', false), entry(8, 'Chef wa Meitantei', false)],
      'Meitantei no Mama de Ite',
      'Meitantei no Mama de Ite EP01.mkv',
    );
    expect(result?.id).toBe(12426);
  });
});

// Real jimaku catalog rows for Dr. STONE (`query=Dr Stone&anime=true`). The
// sequel cours are published under their own subtitles and never say
// "season 4": `NEW WORLD` is season 2, `SCIENCE FUTURE` is season 4
// (AniList 172019), and a trailing `Part N` is a cour split rather than a
// season.
const drStone = (): JimakuEntry[] => [
  {
    id: 730,
    name: 'Dr. STONE',
    english_name: 'Dr. Stone',
    japanese_name: 'ドクターストーン',
    anilist_id: 105333,
    flags: { anime: true },
  },
  {
    id: 3679,
    name: 'Dr. STONE: NEW WORLD',
    english_name: 'Dr. Stone: New World',
    japanese_name: 'ドクターストーン NEW WORLD',
    anilist_id: 131518,
    flags: { anime: true },
  },
  {
    id: 7845,
    name: 'Dr. STONE: NEW WORLD Part 2',
    english_name: 'Dr. Stone: New World Part 2',
    japanese_name: 'ドクターストーン NEW WORLD Part 2',
    anilist_id: 162670,
    flags: { anime: true },
  },
  {
    id: 8473,
    name: 'Dr. STONE: SCIENCE FUTURE',
    english_name: 'Dr. Stone: Science Future',
    japanese_name: 'ドクターストーン SCIENCE FUTURE',
    anilist_id: 172019,
    flags: { anime: true },
  },
  {
    id: 11779,
    name: 'Dr. STONE: SCIENCE FUTURE Part 3',
    english_name: 'Dr. Stone: Science Future Part 3',
    japanese_name: 'ドクターストーン SCIENCE FUTURE Part 3',
    anilist_id: 199221,
    flags: { anime: true },
  },
];

describe('extractSeasonHint', () => {
  it('reads the season out of the S04E01 episode notation', () => {
    // Reported bug: `\bs(\d+)\b` cannot match `S04E01` (no word boundary
    // between `04` and `E`), so the hint was null and the base entry won.
    expect(extractSeasonHint('Dr. Stone S04E01.mkv Dr. Stone')).toBe(4);
    expect(extractSeasonHint('Dr. Stone S04.E01.mkv Dr. Stone')).toBe(4);
    expect(extractSeasonHint('[SubsPlease] Sousou no Frieren S2E04 (1080p).mkv')).toBe(2);
  });

  it('keeps the existing season spellings working', () => {
    expect(extractSeasonHint('Dr. Stone Season 4/Dr. Stone - 01.mkv')).toBe(4);
    expect(extractSeasonHint('Dr. Stone 4th Season/Dr. Stone - 01.mkv')).toBe(4);
    expect(extractSeasonHint('Dr. Stone S4/Dr. Stone - 01.mkv')).toBe(4);
    expect(extractSeasonHint('K-ON!! 01.mkv')).toBe(2);
    expect(extractSeasonHint('Dr. Stone - 01.mkv')).toBeNull();
  });
});

describe('pickJimakuEntry — sequel subtitles stand in for a season number', () => {
  it('picks `SCIENCE FUTURE` for a `Season 4` folder', () => {
    // Regression: the season hint used to be dropped because no candidate said
    // "season 4", so auto-load fell back to the base season-1 entry.
    const result = pickJimakuEntry(drStone(), 'Dr. Stone', 'Dr. Stone Season 4/Dr. Stone - 01.mkv');
    expect(result?.id).toBe(8473);
    expect(result?.name).toBe('Dr. STONE: SCIENCE FUTURE');
  });

  it('picks `SCIENCE FUTURE` for the `4th Season` folder form', () => {
    const result = pickJimakuEntry(drStone(), 'Dr. Stone', 'Dr. Stone 4th Season/Dr. Stone - 01.mkv');
    expect(result?.id).toBe(8473);
  });

  it('picks `SCIENCE FUTURE` for the S04E01 filename form', () => {
    const result = pickJimakuEntry(drStone(), 'Dr. Stone', 'Dr. Stone S04E01.mkv');
    expect(result?.id).toBe(8473);
    expect(result?.name).toBe('Dr. STONE: SCIENCE FUTURE');
  });

  it('picks `NEW WORLD` for a `Season 2` folder', () => {
    const result = pickJimakuEntry(drStone(), 'Dr. Stone', 'Dr. Stone Season 2/Dr. Stone - 01.mkv');
    expect(result?.id).toBe(3679);
    expect(result?.name).toBe('Dr. STONE: NEW WORLD');
  });

  it('treats a `Part N` cour split as the same season', () => {
    // `SCIENCE FUTURE Part 3` is still season 4 even though the title says 3.
    const onlyPart3 = drStone().filter((e) => e.id === 730 || e.id === 11779);
    const result = pickJimakuEntry(onlyPart3, 'Dr. Stone', 'Dr. Stone Season 4/Dr. Stone - 01.mkv');
    expect(result?.id).toBe(11779);
  });

  it('keeps the base entry for a season-1 hint', () => {
    // Mis-fire guard: `NEW WORLD` / `SCIENCE FUTURE` must never be taken for
    // the base season.
    const result = pickJimakuEntry(drStone(), 'Dr. Stone', 'Dr. Stone Season 1/Dr. Stone - 01.mkv');
    expect(result?.id).toBe(730);
  });

  it('matches a sequel subtitle that only appears in english_name', () => {
    const englishOnly = drStone().map((e) =>
      e.id === 8473 ? { ...e, name: 'Dr. STONE 4', english_name: 'Dr. Stone: Science Future' } : e,
    );
    const result = pickJimakuEntry(englishOnly, 'Dr. Stone', 'Dr. Stone S04E01.mkv');
    expect(result?.id).toBe(8473);
  });

  it('still rejects completely unrelated candidates', () => {
    // MIN_ENTRY_SCORE stays a hard floor (a season match is not a licence to
    // accept anything).
    expect(pickJimakuEntry([entry(9, 'An Unrelated Show')], 'Dr. Stone', 'Dr. Stone S04E01.mkv')).toBeNull();
  });

  it('still prefers the 2nd-Season entry when the catalog has one', () => {
    // The relaxation must only kick in when NO entry carries the hinted
    // season — Frieren must keep selecting `2nd Season`.
    const result = pickJimakuEntry(
      [entry(729, 'Sousou no Frieren'), entry(730, 'Sousou no Frieren 2nd Season')],
      'Sousou no Frieren',
      '[SubsPlease] Sousou no Frieren S2E04 (1080p).mkv',
    );
    expect(result?.id).toBe(730);
  });
});

describe('pickJimakuEntry — english_name / japanese_name matching', () => {
  const yourName = (): JimakuEntry[] => [
    {
      id: 1,
      name: 'Kimi no Na wa',
      english_name: 'Your Name.',
      japanese_name: '君の名は。',
      flags: { anime: true, movie: true },
    },
  ];

  it('matches an entry through english_name', () => {
    // `name` alone would never match: "kimi no na wa" has nothing in common
    // with the release title "Your Name".
    const result = pickJimakuEntry(yourName(), 'Your Name', 'Your Name (2016).mkv');
    expect(result?.id).toBe(1);
  });

  it('matches an entry through japanese_name', () => {
    const result = pickJimakuEntry(yourName(), '君の名は。', '君の名は。.mkv');
    expect(result?.id).toBe(1);
  });
});

describe('useJimakuAutoLoad', () => {
  const onSubtitleLoaded = vi.fn();
  const onOpenSearch = vi.fn();
  const onToast = vi.fn();

  beforeEach(() => {
    prefs.autoLoadEnabled = true;
    prefs.apiKey = 'test-key';
    onSubtitleLoaded.mockClear();
    onOpenSearch.mockClear();
    onToast.mockClear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  function render() {
    return renderHook(() =>
      useJimakuAutoLoad({ onSubtitleLoaded, onOpenSearch, onToast }),
    );
  }

  it('does nothing when the auto-load switch is OFF', async () => {
    prefs.autoLoadEnabled = false;
    const { result } = render();
    await act(async () => {
      await result.current.runAutoLoad('Some Title EP01.mkv', 'k1');
    });
    expect(client.search).not.toHaveBeenCalled();
    expect(onToast).not.toHaveBeenCalled();
  });

  it('shows the key-missing toast (max-counted) when no API key is set', async () => {
    prefs.apiKey = '';
    const { result } = render();
    await act(async () => {
      await result.current.runAutoLoad('Some Title EP01.mkv', 'k1');
    });
    expect(client.search).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith('key-missing');
  });

  it('does nothing for an unparseable title', async () => {
    const { result } = render();
    await act(async () => {
      await result.current.runAutoLoad('-------', 'k1');
    });
    expect(client.search).not.toHaveBeenCalled();
  });

  it('loads subtitles on an exact match (anime first)', async () => {
    client.search.mockResolvedValueOnce({
      ok: true,
      data: [{ id: 729, name: 'Sousou no Frieren', flags: { anime: true } }],
    });
    client.files.mockResolvedValueOnce({
      ok: true,
      data: [
        { url: 'https://jimaku.cc/dl/a.srt', name: 'a.srt', size: 100, last_modified: '' },
        { url: 'https://jimaku.cc/dl/en.srt', name: 'b.en.srt', size: 90, last_modified: '' },
      ],
    });
    client.download.mockResolvedValueOnce({ ok: true, data: 'WEBVTT\n\n00:00:01 --> 00:00:02\nTest' });
    const { result } = render();
    await act(async () => {
      await result.current.runAutoLoad('Sousou no Frieren EP01.mkv', 'k1');
    });
    expect(client.search).toHaveBeenCalledWith(
      'test-key',
      'Sousou no Frieren',
      true,
      expect.any(AbortSignal),
    );
    expect(client.files).toHaveBeenCalledWith('test-key', 729, 1, expect.any(AbortSignal));
    expect(onSubtitleLoaded).toHaveBeenCalledWith(
      expect.stringContaining('WEBVTT'),
      // Auto-load only applies files it filtered as Japanese.
      'ja',
    );
    expect(onOpenSearch).not.toHaveBeenCalled();
    // P4-1: spinner cleared once the subtitle is applied.
    expect(result.current.isLoading).toBe(false);
  });

  it('falls back to anime=false when anime search is empty', async () => {
    client.search
      .mockResolvedValueOnce({ ok: false, error: 'empty' })
      .mockResolvedValueOnce({
        ok: true,
        data: [{ id: 12426, name: 'Meitantei no Mama de Ite', flags: { anime: false } }],
      });
    client.files.mockResolvedValueOnce({ ok: true, data: [] });
    const { result } = render();
    await act(async () => {
      await result.current.runAutoLoad(
        '[MagicStar] Meitantei no Mama de Ite EP01 [1080p] [JPN_SUB].mkv',
        'k1',
      );
    });
    expect(client.search).toHaveBeenNthCalledWith(
      1,
      'test-key',
      expect.any(String),
      true,
      expect.any(AbortSignal),
    );
    expect(client.search).toHaveBeenNthCalledWith(
      2,
      'test-key',
      expect.any(String),
      false,
      expect.any(AbortSignal),
    );
    // Exact match found, but zero Japanese files → search modal fallback.
    expect(onOpenSearch).toHaveBeenCalledWith(expect.any(String), false);
    expect(result.current.isLoading).toBe(false);
  });

  it('opens the search modal when no candidate scores above threshold', async () => {
    client.search
      .mockResolvedValueOnce({
        ok: true,
        data: [entry(1, 'Frieren 2nd Season')],
      })
      .mockResolvedValueOnce({
        ok: true,
        data: [entry(2, 'An Unrelated Show')],
      });
    const { result } = render();
    await act(async () => {
      await result.current.runAutoLoad('Frieren EP02.mkv', 'k1');
    });
    expect(onOpenSearch).toHaveBeenCalledWith('Frieren', false);
    expect(client.files).not.toHaveBeenCalled();
    // P4-1: fallback to the search modal stops the spinner (no lingering glow).
    expect(result.current.isLoading).toBe(false);
  });

  it('opens the search modal when the weak anime candidate is followed by empty drama results', async () => {
    client.search
      .mockResolvedValueOnce({
        ok: true,
        data: [entry(1, 'Frieren 2nd Season')],
      })
      .mockResolvedValueOnce({ ok: false, error: 'empty' });
    const { result } = render();
    await act(async () => {
      await result.current.runAutoLoad('Frieren EP02.mkv', 'k1');
    });
    expect(onOpenSearch).toHaveBeenCalledWith('Frieren', false);
    expect(onToast).not.toHaveBeenCalled();
    expect(client.files).not.toHaveBeenCalled();
  });

  it('fetches all movie files without an episode', async () => {
    client.search.mockResolvedValueOnce({
      ok: true,
      data: [entry(3, 'K-ON! the Movie')],
    });
    client.files.mockResolvedValueOnce({ ok: true, data: [] });
    const { result } = render();
    await act(async () => {
      await result.current.runAutoLoad('The Movie/K-ON! 01.mkv', 'k1');
    });
    expect(client.files).toHaveBeenCalledWith(
      'test-key',
      3,
      undefined,
      expect.any(AbortSignal),
    );
    expect(onOpenSearch).toHaveBeenCalledWith('K-ON!', true);
  });

  it('shows a rate-limit toast and does not retry', async () => {
    client.search.mockResolvedValueOnce({ ok: false, error: 'rate-limit' });
    const { result } = render();
    await act(async () => {
      await result.current.runAutoLoad('Sousou no Frieren EP01.mkv', 'k1');
    });
    expect(onToast).toHaveBeenCalledWith('rate-limit');
    expect(client.search).toHaveBeenCalledTimes(1);
    expect(onOpenSearch).not.toHaveBeenCalled();
    expect(result.current.isLoading).toBe(false);
  });

  it('stays silent when superseded by a newer trigger (media switch)', async () => {
    // Media A's run is superseded while its media name is still being
    // parsed, so it never reaches the search. The fixture therefore answers
    // with the queried title — it must not depend on how many searches the
    // superseded run issues.
    client.search.mockImplementationOnce(
      (_key: string, query: string) =>
        Promise.resolve({ ok: true, data: [entry(2, query)] }),
    );
    // Media B: no JP files → search modal fallback.
    client.files.mockResolvedValueOnce({ ok: true, data: [] });

    const { result } = render();
    const runA = result.current.runAutoLoad('Media A EP01.mkv', 'kA');
    const runB = result.current.runAutoLoad('Media B EP01.mkv', 'kB');
    await act(async () => {
      await runB;
      await runA; // aborted at its first checkpoint — resolves silently
    });

    // A must neither load subtitles nor open the search modal…
    expect(onSubtitleLoaded).not.toHaveBeenCalled();
    // …and only B's fallback fires.
    expect(onOpenSearch).toHaveBeenCalledTimes(1);
    expect(onOpenSearch).toHaveBeenCalledWith('Media B', true);
  });

  it('aborts the previous run\'s requests when a newer trigger starts', async () => {
    // Media A: the search stays in flight and captures the signal.
    let firstSignal: AbortSignal | undefined;
    let resolveFirstSearch!: (value: unknown) => void;
    client.search.mockImplementationOnce(
      (_key: string, _query: string, _anime: boolean, signal?: AbortSignal) => {
        firstSignal = signal;
        return new Promise((res) => {
          resolveFirstSearch = res;
        });
      },
    );
    // Media B: completes its flow — the files mock below is consumed by runB.
    client.search.mockResolvedValueOnce({
      ok: true,
      data: [{ id: 2, name: 'Media B', flags: { anime: true } }],
    });
    client.files.mockResolvedValueOnce({ ok: true, data: [] });

    const { result } = render();
    let runA!: Promise<void>;
    // A's media name is parsed first, then its search goes in flight.
    await act(async () => {
      runA = result.current.runAutoLoad('Media A EP01.mkv', 'kA');
    });
    expect(firstSignal).toBeDefined();

    // B starts → B's start aborts A's in-flight request…
    await act(async () => {
      await result.current.runAutoLoad('Media B EP01.mkv', 'kB');
    });
    expect(firstSignal?.aborted).toBe(true);
    // …while B's own flow still completes (fallback to the search modal).
    expect(onOpenSearch).toHaveBeenCalledWith('Media B', true);

    // A's pending search settles afterwards: the aborted run stays silent.
    await act(async () => {
      resolveFirstSearch({
        ok: true,
        data: [{ id: 1, name: 'Media A', flags: { anime: true } }],
      });
      await runA;
    });
    expect(onSubtitleLoaded).not.toHaveBeenCalled();
    expect(onOpenSearch).toHaveBeenCalledTimes(1);
  });

  it('keeps isLoading true while the search is in flight, then clears it', async () => {
    let resolveSearch!: (value: unknown) => void;
    client.search.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveSearch = res;
        }),
    );
    const { result } = render();
    let runPromise!: Promise<void>;
    // The native filename parse resolves in a microtask, so the search (and
    // the spinner) start one tick after the call.
    await act(async () => {
      runPromise = result.current.runAutoLoad('Sousou no Frieren EP01.mkv', 'k1');
    });
    // P4-1: spinner is on while the search is pending (no subtitles yet).
    expect(result.current.isLoading).toBe(true);

    await act(async () => {
      resolveSearch({ ok: false, error: 'network' });
      await runPromise;
    });
    expect(result.current.isLoading).toBe(false);
  });

  it('cancel() aborts an in-flight run so a manual pick is not clobbered', async () => {
    // The search stays pending until we resolve it manually.
    let resolveSearch!: (value: unknown) => void;
    client.search.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveSearch = res;
        }),
    );

    const { result } = render();
    let runPromise!: Promise<void>;
    // The native filename parse resolves in a microtask, so the search (and
    // the spinner) start one tick after the call.
    await act(async () => {
      runPromise = result.current.runAutoLoad('Sousou no Frieren EP01.mkv', 'k1');
    });
    // Auto-load is in flight (spinner on)…
    expect(result.current.isLoading).toBe(true);

    // …the user manually picks a subtitle file → cancel the in-flight run.
    act(() => {
      result.current.cancel();
    });
    expect(result.current.isLoading).toBe(false);

    // The pending fetch resolves (network finally responds), but the
    // cancelled run must NOT load subtitles or open the search modal.
    await act(async () => {
      resolveSearch({
        ok: true,
        data: [{ id: 729, name: 'Sousou no Frieren', flags: { anime: true } }],
      });
      await runPromise;
    });

    expect(onSubtitleLoaded).not.toHaveBeenCalled();
    expect(onOpenSearch).not.toHaveBeenCalled();
    expect(client.files).not.toHaveBeenCalled();
  });

  it('auto-loads a movie without a "movie" path hint (episode: null)', async () => {
    // Reported file: [MegaMT80] Kimi no Na wa. (2016) (BD 1080p) [0E49A996].mkv
    client.search.mockResolvedValueOnce({
      ok: true,
      data: [{
        id: 999,
        name: 'Kimi no Na wa',
        japanese_name: '君の名は。',
        flags: { anime: true, movie: true },
      }],
    });
    client.files.mockResolvedValueOnce({
      ok: true,
      data: [
        { url: 'https://jimaku.cc/dl/en.srt', name: 'kimi.en.srt', size: 90, last_modified: '' },
        { url: 'https://jimaku.cc/dl/jp.srt', name: 'Kimi.no.Na.wa.2016.srt', size: 62379, last_modified: '' },
        { url: 'https://jimaku.cc/dl/jp.ass', name: 'Kimi.no.Na.wa.2016.ass', size: 50000, last_modified: '' },
      ],
    });
    client.download.mockResolvedValueOnce({
      ok: true,
      data: '1\n00:00:01,000 --> 00:00:02,000\nTest',
    });

    const { result } = render();
    await act(async () => {
      await result.current.runAutoLoad(
        '[MegaMT80] Kimi no Na wa. (2016) (BD 1080p) [0E49A996].mkv',
        'k1',
      );
    });

    // (BD ) is gone from the query, and the movie's full file list is used.
    expect(client.search).toHaveBeenCalledWith(
      'test-key',
      'Kimi no Na wa',
      true,
      expect.any(AbortSignal),
    );
    expect(client.files).toHaveBeenCalledWith(
      'test-key',
      999,
      undefined,
      expect.any(AbortSignal),
    );
    expect(client.download).toHaveBeenCalledWith(
      'https://jimaku.cc/dl/jp.srt',
      expect.any(AbortSignal),
    );
    expect(onSubtitleLoaded).toHaveBeenCalledWith(
      expect.stringContaining('00:00:01'),
      'ja',
    );
    expect(onOpenSearch).not.toHaveBeenCalled();
    expect(result.current.isLoading).toBe(false);
  });

  it('auto-loads an episode-less entry with one Japanese file and no movie flag', async () => {
    client.search.mockResolvedValueOnce({
      ok: true,
      data: [{ id: 42, name: 'Kimi no Na wa', flags: { anime: true } }],
    });
    client.files.mockResolvedValueOnce({
      ok: true,
      data: [
        { url: 'https://jimaku.cc/dl/only.srt', name: 'Kimi.no.Na.wa.srt', size: 100, last_modified: '' },
      ],
    });
    client.download.mockResolvedValueOnce({
      ok: true,
      data: 'WEBVTT\n\n00:00:01 --> 00:00:02\nTest',
    });

    const { result } = render();
    await act(async () => {
      await result.current.runAutoLoad('Kimi no Na wa.mkv', 'k1');
    });

    expect(client.files).toHaveBeenCalledWith(
      'test-key',
      42,
      undefined,
      expect.any(AbortSignal),
    );
    expect(onSubtitleLoaded).toHaveBeenCalledWith(
      expect.stringContaining('WEBVTT'),
      // Auto-load only applies files it filtered as Japanese.
      'ja',
    );
    expect(onOpenSearch).not.toHaveBeenCalled();
  });

  it('auto-loads a live-action movie found on the drama stage (tmdb_id movie:*)', async () => {
    client.search
      .mockResolvedValueOnce({ ok: false, error: 'empty' })
      .mockResolvedValueOnce({
        ok: true,
        data: [{ id: 555, name: 'Kimi no Na wa', tmdb_id: 'movie:372058', flags: { anime: false } }],
      });
    client.files.mockResolvedValueOnce({
      ok: true,
      data: [
        { url: 'https://jimaku.cc/dl/a.srt', name: 'movie.a.srt', size: 200, last_modified: '' },
        { url: 'https://jimaku.cc/dl/b.srt', name: 'movie.b.srt', size: 100, last_modified: '' },
      ],
    });
    client.download.mockResolvedValueOnce({
      ok: true,
      data: 'WEBVTT\n\n00:00:01 --> 00:00:02\nTest',
    });

    const { result } = render();
    await act(async () => {
      await result.current.runAutoLoad('Kimi no Na wa.mkv', 'k1');
    });

    expect(client.files).toHaveBeenCalledWith(
      'test-key',
      555,
      undefined,
      expect.any(AbortSignal),
    );
    expect(client.download).toHaveBeenCalledWith(
      'https://jimaku.cc/dl/a.srt',
      expect.any(AbortSignal),
    );
    expect(onSubtitleLoaded).toHaveBeenCalledWith(
      expect.stringContaining('WEBVTT'),
      // Auto-load only applies files it filtered as Japanese.
      'ja',
    );
    expect(onOpenSearch).not.toHaveBeenCalled();
  });

  it('falls back to the search modal when a matched movie has no Japanese subtitle', async () => {
    client.search.mockResolvedValueOnce({
      ok: true,
      data: [{ id: 999, name: 'Kimi no Na wa', flags: { anime: true, movie: true } }],
    });
    client.files.mockResolvedValueOnce({
      ok: true,
      data: [
        { url: 'https://jimaku.cc/dl/en.srt', name: 'kimi.en.srt', size: 90, last_modified: '' },
      ],
    });

    const { result } = render();
    await act(async () => {
      await result.current.runAutoLoad('Kimi no Na wa.mkv', 'k1');
    });

    expect(onOpenSearch).toHaveBeenCalledWith('Kimi no Na wa', true);
    expect(onSubtitleLoaded).not.toHaveBeenCalled();
    expect(client.download).not.toHaveBeenCalled();
    expect(result.current.isLoading).toBe(false);
  });

  it('keeps the search modal for an episode-less TV series with several Japanese files', async () => {
    client.search.mockResolvedValueOnce({
      ok: true,
      data: [{ id: 729, name: 'Sousou no Frieren', flags: { anime: true, movie: false } }],
    });
    client.files.mockResolvedValueOnce({
      ok: true,
      data: [
        { url: 'https://jimaku.cc/dl/ep01.srt', name: 'Frieren.EP01.srt', size: 100, last_modified: '' },
        { url: 'https://jimaku.cc/dl/ep02.srt', name: 'Frieren.EP02.srt', size: 100, last_modified: '' },
      ],
    });

    const { result } = render();
    await act(async () => {
      await result.current.runAutoLoad('Sousou no Frieren.mkv', 'k1');
    });

    // We still try the full file list, but without an episode the two
    // episode files are ambiguous: let the user pick in the modal.
    expect(client.files).toHaveBeenCalledWith(
      'test-key',
      729,
      undefined,
      expect.any(AbortSignal),
    );
    expect(onOpenSearch).toHaveBeenCalledWith('Sousou no Frieren', true);
    expect(onSubtitleLoaded).not.toHaveBeenCalled();
    expect(client.download).not.toHaveBeenCalled();
  });
});
