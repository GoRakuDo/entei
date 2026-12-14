import { useCallback, useEffect, useRef, useState } from 'react';
import {
  readJimakuPreferences,
  shouldShowJimakuToast,
  incrementJimakuToastCount,
} from '@/features/player/jimaku-preferences';
import { parseMediaFilenameDirect } from '@/features/player/tauri-bridge';
import {
  searchJimakuEntries,
  getJimakuEntryFiles,
  downloadJimakuSubtitle,
  type JimakuEntry,
  type JimakuFile,
} from '@/features/player/jimaku-client';

/** Lowercased romaji normalization for the exact-match check (§2.2-4). */
export function normalizeTitle(t: string): string {
  return t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

const SEASON_2_ENTRY_RE = /2|second|!!/i;
const MOVIE_ENTRY_RE = /movie/i;
const VARIANT_ENTRY_RE =
  /(?:\b(?:season|series)[\s._-]*\d+\b|\bs\d+\b|\b(?:\d+(?:st|nd|rd|th)|first|second|third|fourth|fifth)\s+season\b|\bmovie\b|!!)/i;
const MIN_ENTRY_SCORE = 50;

/**
 * A season marker inside the media filename / path / query. Mirrors the
 * filename-parser's vocabulary: `S2` / `Season 2` / `2nd Season` / `2ndSeason`
 * / `second` / `!!` plus the explicit `S2E01` episode notation. The `!!` and
 * `second` forms mean season 2 (the K-ON!! sequel notation), so they resolve
 * to `2` rather than being dropped.
 *
 * `S2E01` needs its own alternative: the plain `sN` form requires a word
 * boundary after the digits, and `S04E01` has none between `04` and `E`
 * (measured: `Dr. Stone S04E01.mkv` used to yield no hint at all).
 */
const SEASON_HINT_RE =
  /\bseason[\s._-]*(\d+)\b|\bs(\d+)[\s._-]*e\d+\b|\bs(\d+)\b|\b(\d+)(?:st|nd|rd|th)[\s._-]*season\b|\bsecond\b|!!/i;

/** Extract the season number a media filename / path / query points at. */
export function extractSeasonHint(context: string): number | null {
  const m = SEASON_HINT_RE.exec(context);
  if (!m) return null;
  // Groups: 1 = `season N`, 2 = `S#E##`, 3 = `S#`, 4 = `Nth Season`.
  const num = m[1] ?? m[2] ?? m[3] ?? m[4];
  const parsed = num ? Number.parseInt(num, 10) : NaN;
  return Number.isFinite(parsed) ? parsed : 2; // "second" / "!!" → 2
}

/**
 * Sequels published under their own subtitle instead of a season number.
 * Measured on the live catalog (`query=Dr Stone&anime=true`):
 * `Dr. STONE: NEW WORLD` (AniList 131518) is season 2 and
 * `Dr. STONE: SCIENCE FUTURE` (AniList 172019) is season 4 — neither title
 * ever says `season N`, so the literal forms alone can never match them.
 *
 * A trailing `Part N` is a cour split, not a season (`SCIENCE FUTURE Part 3`
 * is still season 4), so only the subtitle itself is matched here.
 */
const SEASON_NAME_HINTS: ReadonlyArray<{ season: number; pattern: RegExp }> = [
  { season: 2, pattern: /\bnew world\b/i },
  { season: 4, pattern: /\bscience future\b/i },
];

/**
 * Whether one title string denotes the given season. Season 2 keeps the
 * permissive `SEASON_2_ENTRY_RE` (it must still match the `K-ON!!` sequel
 * notation); other seasons match the explicit season forms. A sequel subtitle
 * counts only for its own season and never for the base season (a `season 1`
 * hint must not be satisfied by `NEW WORLD` / `SCIENCE FUTURE`).
 */
function titleHasSeason(title: string, season: number): boolean {
  if (season === 2 && SEASON_2_ENTRY_RE.test(title)) return true;
  const suffix = season === 1 ? 'st' : season === 3 ? 'rd' : 'th';
  if (
    new RegExp(
      `\\bseason[\\s._-]*${season}\\b|\\bs${season}\\b|\\b${season}${suffix}[\\s._-]*season\\b`,
      'i',
    ).test(title)
  ) {
    return true;
  }
  return (
    season >= 2 &&
    SEASON_NAME_HINTS.some((hint) => hint.season === season && hint.pattern.test(title))
  );
}

/**
 * Whether an entry denotes the given season, in any of the titles the catalog
 * carries for it (`name` / `english_name` / `japanese_name`) — the sequel
 * subtitle is regularly only spelled out in the localized names.
 */
function entryHasSeason(entry: JimakuEntry, season: number): boolean {
  for (const candidate of [entry.name, entry.english_name, entry.japanese_name]) {
    if (typeof candidate !== 'string') continue;
    if (titleHasSeason(candidate, season)) return true;
  }
  return false;
}

/**
 * Every normalized title an entry can be matched against. `name` is the
 * canonical jimaku title, but the catalog also carries `english_name` /
 * `japanese_name` — a query built from a release filename regularly matches
 * one of those instead (e.g. entry `Kimi no Na wa` vs query `Your Name`).
 * Deduplicated so a single entry never counts twice.
 */
function entryTitles(entry: JimakuEntry): string[] {
  const titles: string[] = [];
  for (const candidate of [entry.name, entry.english_name, entry.japanese_name]) {
    if (typeof candidate !== 'string') continue;
    const normalized = normalizeTitle(candidate);
    if (normalized && !titles.includes(normalized)) titles.push(normalized);
  }
  return titles;
}

interface MediaPathHints {
  season: number | null;
  movie: boolean;
}

function getMediaPathHints(mediaPath: string, query: string): MediaPathHints {
  const context = `${mediaPath} ${query}`;
  return {
    season: extractSeasonHint(context),
    movie: /\bmovie\b/i.test(context),
  };
}

/**
 * A movie / standalone work has no episode to filter by: jimaku ignores the
 * `episode` query parameter for movie entries (official OpenAPI,
 * `GET /api/entries/{id}/files`). Path + name hints cover entries whose
 * `flags.movie` is absent; `tmdb_id: movie:*` covers live-action movies.
 */
function isSingleWorkEntry(entry: JimakuEntry, movieHint: boolean): boolean {
  return (
    movieHint ||
    entry.flags.movie === true ||
    entry.tmdb_id?.startsWith('movie:') === true ||
    MOVIE_ENTRY_RE.test(entry.name)
  );
}

/**
 * Pick the best entry without relying on the API's fuzzy-result ordering.
 * Exact/containment matching is scored first; explicit path hints then
 * distinguish K-ON! variants. A strict `>` comparison keeps server order as
 * the tie-break. Scores below MIN_ENTRY_SCORE are intentionally ambiguous.
 */
export function pickJimakuEntry(
  entries: readonly JimakuEntry[],
  query: string,
  mediaPath: string,
): JimakuEntry | null {
  const normalizedQuery = normalizeTitle(query);
  if (!normalizedQuery) return null;

  const hints = getMediaPathHints(mediaPath, query);
  // TS cannot narrow `hints.season` inside the closures below, so lift the
  // scalar out once (it never changes for the lifetime of this call).
  const hintSeason = hints.season;
  // A hinted season only carries information when the catalog actually holds a
  // season-specific entry for it. When it does not, the hint is meaningless for
  // this work — a long-running show whose later seasons are catalogued under
  // their own subtitle (e.g. `Dr. STONE: SCIENCE FUTURE` is season 4 but its
  // title never says `season 4`) — so it is treated as absent instead of
  // pushing every candidate to -30 and leaving the auto-load on `null`.
  const seasonForMatching =
    hintSeason !== null && entries.some((entry) => entryHasSeason(entry, hintSeason))
      ? hintSeason
      : null;
  const exactEntries = entries.filter((entry) =>
    entryTitles(entry).includes(normalizedQuery),
  );
  // Exact match remains the first preference. When punctuation normalization
  // makes several variants exact (K-ON! / K-ON!!), use explicit context to
  // choose the matching variant; otherwise server order breaks the tie.
  if (exactEntries.length > 0 && seasonForMatching === null && !hints.movie) {
    return exactEntries.find((entry) => !VARIANT_ENTRY_RE.test(entry.name)) ?? exactEntries[0] ?? null;
  }
  if (seasonForMatching !== null) {
    const exactSeason = exactEntries.find((entry) => entryHasSeason(entry, seasonForMatching));
    if (exactSeason) return exactSeason;
  }
  if (hints.movie) {
    const exactMovie = exactEntries.find((entry) => MOVIE_ENTRY_RE.test(entry.name));
    if (exactMovie) return exactMovie;
  }
  // If a variant hint exists but has no exact variant, continue into the
  // containment scorer so a non-exact Movie/Season-2 entry can beat the exact
  // base entry. This is how a folder such as `The Movie/` remains useful.

  let best: JimakuEntry | null = null;
  let bestScore = 0;

  for (const entry of entries) {
    const titles = entryTitles(entry);
    if (titles.length === 0) continue;
    const contains = titles.some(
      (title) => title.includes(normalizedQuery) || normalizedQuery.includes(title),
    );
    if (!contains) continue;

    let score = 60;
    const isSeasonEntry =
      seasonForMatching !== null && entryHasSeason(entry, seasonForMatching);
    const isMovieEntry = MOVIE_ENTRY_RE.test(entry.name);
    const isVariantEntry = VARIANT_ENTRY_RE.test(entry.name);

    if (seasonForMatching !== null) {
      score += isSeasonEntry ? 50 : -30;
    } else if (hints.movie) {
      score += isMovieEntry ? 50 : -30;
    } else {
      // With no variant hint, only the ordinary Season-1/base entry is
      // acceptable — a lone season/movie variant is too ambiguous, so skip
      // it entirely (keeps e.g. bare "Frieren" from grabbing "2nd Season").
      if (isVariantEntry) continue;
      score += 40;
    }

    if (score > bestScore) {
      best = entry;
      bestScore = score;
    }
  }

  return bestScore > MIN_ENTRY_SCORE ? best : null;
}

/**
 * Non-Japanese when a language tag is present; untagged files are Japanese.
 * `ja` / `jpn` / `[JP]` tags are intentionally NOT matched here — they fall
 * through as Japanese (§2.3-3).
 * Shared with the P4 search dialog (JimakuSearchDialog).
 */
export function isNonJapanese(name: string): boolean {
  return /(?:\[(?:en|eng|english|spa|esp|es|fr|fra|chi|zho|kr|kor|ru)\])|\.(?:en|eng|es|fr|zh|ko)\./i.test(
    name,
  );
}

/** Only uncompressed subtitle files (.srt/.ass/.ssa/.vtt). */
export function isUncompressed(name: string): boolean {
  return /\.(?:srt|ass|ssa|vtt)$/i.test(name);
}

/**
 * Size band used to pick a clean, fast-downloading Japanese subtitle.
 * Language-learning playback wants dialogue-centric text: a normal
 * dialogue track lands in the tens-to-hundreds of KB, while a
 * font-embedded / heavily-styled ASS can balloon past 1 MB and take
 * many seconds to download over a slow connection.
 */
const SUBTITLE_MIN_SIZE = 10_000;
const SUBTITLE_IDEAL_MIN = 30_000;
const SUBTITLE_IDEAL_MAX = 500_000;
const SUBTITLE_HUGE = 1_000_000;

/** Japanese kana / kanji anywhere in the filename (e.g. `君の名は。.srt`). */
const JP_FILENAME_RE = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/;

/** Format preference: `.srt` beats `.ass`/`.ssa` beats `.vtt`. */
function formatRank(name: string): number {
  if (/\.srt$/i.test(name)) return 3;
  if (/\.(?:ass|ssa)$/i.test(name)) return 2;
  return 1; // .vtt
}

/**
 * Higher is better. Tie-break stays server order (stable), so the score is
 * deliberately coarse — it only needs to separate clean dialogue tracks from
 * oversized decorated ones, not rank every byte difference.
 */
function subtitleScore(file: JimakuFile): number {
  const { name, size } = file;
  let score = 0;
  // Format: clean, dialogue-centric .srt is the safest default.
  score += formatRank(name) * 10;
  // Japanese-native filename is a strong signal it is the intended track.
  if (JP_FILENAME_RE.test(name)) score += 20;
  // Reward the ideal dialogue-sized band.
  if (size >= SUBTITLE_IDEAL_MIN && size <= SUBTITLE_IDEAL_MAX) score += 30;
  // Penalize a font-embedded / decorated file that downloads slowly.
  if (size > SUBTITLE_HUGE) score -= 100;
  return score;
}

/**
 * Pick the best Japanese subtitle file to auto-load without downloading it.
 *
 * Prefers a clean, right-sized dialogue track (30KB–500KB .srt) over a huge
 * decorated ASS: on a movie entry both are valid Japanese, but the huge one
 * can take 10x longer to download for no learning benefit. Files smaller
 * than {@link SUBTITLE_MIN_SIZE} are treated as junk, but if nothing else
 * remains we still return the largest of them rather than failing the
 * auto-load (keeps single-file entries working).
 */
export function pickJimakuSubtitle(files: readonly JimakuFile[]): JimakuFile | null {
  const healthy = files.filter((f) => f.size >= SUBTITLE_MIN_SIZE);
  const pool = healthy.length > 0 ? healthy : files;
  // Stable order-preserving max: equal scores keep the server's order.
  let best: JimakuFile | null = null;
  let bestScore = -Infinity;
  for (const file of pool) {
    const score = subtitleScore(file);
    if (score > bestScore) {
      best = file;
      bestScore = score;
    }
  }
  return best;
}

export interface JimakuAutoLoadMatch {
  anilistId: number | null;
  tmdbId: string | null;
  titleNative: string | null;
}

export interface JimakuAutoLoadCallbacks {
  /**
   * Replace the current subtitles (from auto-load). Auto-load only ever
   * applies files it filtered as Japanese (`!isNonJapanese`), so the language
   * is reported as `ja` instead of being re-guessed from the text.
   */
  onSubtitleLoaded: (text: string, lang?: string | null) => void;
  /** Pass the selected jimaku catalog IDs to the record-time owner. */
  onMatchResolved?: (match: JimakuAutoLoadMatch) => void;
  /** Fallback: open the search modal (P4 implements it; P3 only opens state). */
  onOpenSearch: (title: string, animeLastTried: boolean) => void;
  /** Toast for rate-limit / auth / key-missing. */
  onToast: (kind: 'rate-limit' | 'auth' | 'key-missing') => void;
}

/**
 * P3 auto-load (§2.2): when media is selected / Magnet handed off and the
 * auto-load switch is ON, parse the media name, run the two-stage search,
 * and replace the subtitles on an exact match. Non-exact / ambiguous /
 * empty Japanese falls back to the search modal (opened via onOpenSearch).
 */
export function useJimakuAutoLoad({
  onSubtitleLoaded,
  onMatchResolved,
  onOpenSearch,
  onToast,
}: JimakuAutoLoadCallbacks) {
  // Latest-trigger-wins guard: a newer runAutoLoad supersedes an in-flight
  // one, so a stale download can never replace newer subtitles.
  const lastTriggerRef = useRef<string | null>(null);
  // Aborts the previous run's in-flight requests on a media switch (MED):
  // an aborted fetch maps to 'network' in jimaku-client, so the
  // `signal.aborted` checks below keep those paths silent.
  const abortRef = useRef<AbortController | null>(null);
  // P4-1: spinner state — true while an actual search is in flight, cleared
  // on every terminal path (success / fallback / error / abort). Only the
  // latest run may clear it (see the finally guard below).
  const [isLoading, setIsLoading] = useState(false);

  const runAutoLoad = useCallback(
    async (mediaName: string, triggerKey: string) => {
      // Claim this trigger before any await — a newer run overwrites the ref,
      // and the stale-DL check below aborts this run if it lost the race.
      lastTriggerRef.current = triggerKey;
      // Cancel the previous run's in-flight requests (media switch) and take
      // over with a fresh controller.
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const { signal } = controller;
      try {
        const prefs = readJimakuPreferences();
        if (!prefs.autoLoadEnabled) return;
        if (!prefs.apiKey) {
          if (shouldShowJimakuToast()) {
            incrementJimakuToastCount();
            onToast('key-missing');
          }
          return;
        }
        // Desktop (Tauri): the media name is parsed by the native plugin.
        // That parse is one IPC round-trip, so the run can be superseded or
        // cancelled while it is in flight — the abort check below keeps a
        // stale run from starting a search (and from leaving the spinner
        // on) after a newer run took over.
        const parsed = await parseMediaFilenameDirect(mediaName);
        if (signal.aborted) return;
        if (!parsed.title) return; // nothing to search — stay quiet
        const title = parsed.title;
        // An actual search is starting — surface the subtitle-panel spinner.
        setIsLoading(true);

        // Two-stage search: anime first, then drama (§2.2-4). Each stage
        // considers every returned entry, not only the API's first result.
        let entries = await searchJimakuEntries(prefs.apiKey, title, true, signal);
        if (signal.aborted) return; // newer run took over — stay quiet
        let animeLastTried = true;
        let selectedEntry: JimakuEntry | null = entries.ok
          ? pickJimakuEntry(entries.data, title, mediaName)
          : null;
        // Empty anime results, or anime results with no sufficiently strong
        // candidate, fall through to the drama stage. Other errors stop.
        if (!entries.ok && entries.error !== 'empty') {
          if (entries.error === 'rate-limit') onToast('rate-limit');
          else if (entries.error === 'auth') onToast('auth');
          return;
        }
        if (!selectedEntry) {
          entries = await searchJimakuEntries(prefs.apiKey, title, false, signal);
          if (signal.aborted) return;
          animeLastTried = false;
          selectedEntry = entries.ok
            ? pickJimakuEntry(entries.data, title, mediaName)
            : null;
          // The last-tried mode is surfaced only via onOpenSearch; the
          // manual modal now searches both catalogs in parallel and keeps
          // no persisted anime/drama mode.
        }
        if (!entries.ok && entries.error !== 'empty') {
          if (entries.error === 'rate-limit') onToast('rate-limit');
          else if (entries.error === 'auth') onToast('auth');
          // network: stay silent
          return;
        }
        if (!selectedEntry) {
          onOpenSearch(title, animeLastTried);
          return;
        }
        const movieHint = getMediaPathHints(mediaName, title).movie;
        // An episode-less title has no episode marker, so fetch its full file
        // list. Even without a "Movie" path hint we try the matched entry:
        // a movie / single-file result is unambiguous enough to auto-apply.
        const files = await getJimakuEntryFiles(
          prefs.apiKey,
          selectedEntry.id,
          movieHint ? undefined : parsed.episode ?? undefined,
          signal,
        );
        if (signal.aborted) return;
        if (!files.ok) {
          if (files.error === 'rate-limit') onToast('rate-limit');
          else if (files.error === 'auth') onToast('auth');
          onOpenSearch(title, animeLastTried);
          return;
        }
        const jp = files.data.filter(
          (f: JimakuFile) => isUncompressed(f.name) && !isNonJapanese(f.name),
        );
        if (jp.length === 0) {
          // No Japanese subtitle — fall back to the search modal (all files).
          onOpenSearch(title, animeLastTried);
          return;
        }
        // Without an episode marker, several Japanese files on a TV-series
        // entry are ambiguous (we cannot know which episode is playing).
        // Single-work entries and single-file results stay auto-applied.
        if (
          parsed.episode === null &&
          jp.length > 1 &&
          !isSingleWorkEntry(selectedEntry, movieHint)
        ) {
          onOpenSearch(title, animeLastTried);
          return;
        }
        // Prefer a clean, right-sized dialogue track over a huge decorated ASS
        // (§2.2-4 pick). See pickJimakuSubtitle.
        const best = pickJimakuSubtitle(jp);
        if (!best) return; // unreachable: jp.length > 0 checked above
        const dl = await downloadJimakuSubtitle(best.url, signal);
        if (signal.aborted) return; // silent — newer run took over
        if (!dl.ok) {
          if (dl.error === 'rate-limit') onToast('rate-limit');
          // Any download failure falls back to the search modal (§2.2).
          onOpenSearch(title, animeLastTried);
          return;
        }
        if (lastTriggerRef.current !== triggerKey) return; // newer load took over
        onMatchResolved?.({
          anilistId:
            typeof selectedEntry.anilist_id === 'number'
              ? selectedEntry.anilist_id
              : null,
          tmdbId:
            typeof selectedEntry.tmdb_id === 'string'
              ? selectedEntry.tmdb_id
              : null,
          titleNative:
            typeof selectedEntry.japanese_name === 'string' &&
            selectedEntry.japanese_name.trim().length > 0
              ? selectedEntry.japanese_name.trim()
              : null,
        });
        onSubtitleLoaded(dl.data, 'ja');
        lastTriggerRef.current = triggerKey;
      } finally {
        // Only the latest run clears its own controller: a superseded
        // (older) run must not null the NEWER run's controller, or >=3 rapid
        // switches leak parallel requests (BUG 3).
        if (abortRef.current === controller) {
          abortRef.current = null;
          setIsLoading(false);
        }
      }
    },
    [onSubtitleLoaded, onMatchResolved, onOpenSearch, onToast],
  );

  const cancel = useCallback(() => {
    // Abort any in-flight requests and drop ownership so a pending fetch
    // that resolves later can never clobber a manual subtitle selection
    // (BLOCKER 1). Mirrors the JimakuSearchDialog unmount pattern.
    abortRef.current?.abort();
    lastTriggerRef.current = null;
    setIsLoading(false);
  }, []);

  // BUG 4: abort in-flight requests on unmount so a pending fetch can't
  // resolve into a side effect after the component is gone.
  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [],
  );

  return { runAutoLoad, cancel, lastTriggerRef, isLoading };
}
