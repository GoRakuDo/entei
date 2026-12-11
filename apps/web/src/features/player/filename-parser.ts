/**
 * filename-parser — extract a media file name into { title, episode }.
 * ---------------------------------------------------------------------------
 * Follows the SubMiner/jimaku conventions (docs/JIMAKU_SUBS.md §7.1):
 *  - strips bracket tags ([SubGroup], [1080p], [HEVC], [JPN_SUB]…)
 *  - strips year tags ((2024)…)
 *  - strips quality/release tags ((BD 1080p), bare 1080p, UHD, Remux…)
 *  - normalizes EP notation (EP01 / E01 / S01E01 / 1x01 / 第1話 / Title 01)
 *  - strips the extension, normalizes . _ - into spaces
 *  - title is the part before the episode marker, trimmed
 * ---------------------------------------------------------------------------
 */

export interface ParsedMediaName {
  title: string;
  episode: number | null;
}

const EXTENSION_RE = /\.[a-z0-9]{2,4}$/i;
const BRACKET_RE = /\[[^\]]*\]/g;
const PAREN_YEAR_RE = /\(\d{4}\)|（\d{4}）|\(\d{4}-\)/g;
// One tag vocabulary for both bare quality tags and whole release-info
// parentheses, so the two cleanup regexes cannot drift apart.
const QUALITY_TAGS =
  '1080p?|720p?|480p?|2160p?|4k|HEVC|WEB-?DL|WEBRip|Blu-?Ray|BDRip|BRRip|BD|UHD|' +
  'Remux|HDR(?:10)?|DV|SDR|x26[45]|H\\.?26[45]|10-?bit|8-?bit|Ma10p|AVC|AAC|FLAC|' +
  'DVD(?:Rip)?|HDTV';
const QUALITY_RE = new RegExp(`\\b(?:${QUALITY_TAGS})\\b`, 'gi');
// Drop the whole release-info parenthesis, e.g. "(BD 1080p)" or
// "(UHD Remux JPN)", so leftover release tokens cannot reach the query.
// Note: a paren group with no known quality tag is treated as title text.
const PAREN_TAG_RE = new RegExp(
  `\\((?:[^()]*\\b(?:${QUALITY_TAGS})\\b[^()]*)\\)` +
    `|（(?:[^（）]*\\b(?:${QUALITY_TAGS})\\b[^（）]*)）`,
  'gi',
);
// Parentheses left empty (or separator-only) after tag removal, e.g. "( )".
const EMPTY_PAREN_RE = /\([^()\p{L}\p{N}]*\)|（[^（）\p{L}\p{N}]*）/gu;
const SEPARATOR_RE = /[._]+/g;
const WHITESPACE_RE = /\s+/g;

/** Trim trailing separators (dashes etc.) left by the episode cut. */
const TRAILING_SEPARATOR_RE = /[\s-–]+$/g;

/**
 * A season marker sitting at the very END of the title (after the episode
 * cut and trailing-separator trim). Mirrors the Rust `trailing_season_re`.
 * `Part 2` / `Part II` are deliberately NOT matched — they can be part of
 * the work's own title.
 */
const TRAILING_SEASON_RE =
  /(?:\s*[-–]?\s*)(?:s\d{1,2}|season\s*\d{1,2}|\d{1,2}(?:st|nd|rd|th)\s*season)$/i;

/** Episode markers, in priority order (first match wins). */
const EPISODE_PATTERNS: RegExp[] = [
  /(?<![A-Za-z])(?:S\d{1,2})?[Ee][Pp]?\s*(\d{1,3})/i, // EP01 / E01 / S01E01
  //   ^ negative lookbehind: the marker must NOT sit right after a letter,
  //     so "Movie 2024" no longer yields "e 202" (the "e" in Movie is
  //     preceded by a letter). "Anime E12" / "S01E03" still match because
  //     the marker follows a space or a digit (the match starts at the
  //     optional S, so the digit before E in "S01E03" is fine).
  /(\d{1,2})x(\d{1,3})/i, // 1x01 → group 2 is the episode
  /第\s*(\d{1,3})\s*話/, // 第1話
];

// Bare standalone number ("Title 01", "One Piece - 1099"). Global so we can
// pick the LAST token; the 1–4 digit cap keeps "1099" while isYear() below
// drops real years like "2024".
const BARE_NUMBER_RE = /(?<=\s|-|–)\d{1,4}(?=\s|$)/g;

/** A 4-digit number in 1900–2099 reads as a year, not an episode. */
function isYear(n: number): boolean {
  return n >= 1900 && n <= 2099;
}

function stripExtension(name: string): string {
  return name.replace(EXTENSION_RE, '');
}

function normalizeMediaName(rawName: string): string {
  let name = stripExtension(rawName);
  name = name.replace(BRACKET_RE, ' '); // [SubGroup] [1080p] …
  name = name.replace(PAREN_YEAR_RE, ' '); // (2024)
  name = name.replace(PAREN_TAG_RE, ' '); // (BD 1080p) / (UHD Remux)
  name = name.replace(QUALITY_RE, ' '); // bare 1080p / 720p / WEB-DL …
  name = name.replace(EMPTY_PAREN_RE, ' '); // leftover ( )
  name = name.replace(SEPARATOR_RE, ' '); // . _ → space
  return name.replace(WHITESPACE_RE, ' ').trim();
}

function isContextFolder(name: string): boolean {
  return /^(?:s(?:eason|eries)?[\s._-]*\d+|the[\s._-]+movie|movie)$/i.test(name.trim());
}

interface EpisodeMatch {
  episode: number;
  index: number;
}

/**
 * Locate the episode number and its position in `name`.
 * E-marker / season+episode patterns win by first match (priority order); a
 * bare standalone number falls back to the LAST token so "Frieren Season 2
 * - 05" yields 05 (the episode), not 2 (the season). Years (1900–2099) are
 * never episodes.
 */
function findEpisodeMatch(name: string): EpisodeMatch | null {
  for (const re of EPISODE_PATTERNS) {
    const m = re.exec(name);
    if (!m) continue;
    // 1x01 style: group 2 (episode) wins over group 1 (season).
    const num = m[2] ?? m[1] ?? m[0];
    const n = Number.parseInt(num, 10);
    if (Number.isFinite(n) && !isYear(n)) {
      return { episode: n, index: m.index ?? 0 };
    }
  }
  const matches = [...name.matchAll(BARE_NUMBER_RE)];
  for (let i = matches.length - 1; i >= 0; i--) {
    const m = matches[i]!;
    const n = Number.parseInt(m[0], 10);
    if (Number.isFinite(n) && !isYear(n)) {
      return { episode: n, index: m.index ?? 0 };
    }
  }
  return null;
}

/** Extract the title portion before the episode marker. */
function extractTitle(name: string, match: EpisodeMatch | null): string {
  if (match && match.index > 0) name = name.slice(0, match.index);
  // Trim trailing separators (dashes etc.) left by the episode cut.
  let title = name.replace(TRAILING_SEPARATOR_RE, '').trim();
  // Drop a season marker still stuck to the end of the title ("... Frieren
  // S2" → "... Frieren"), so a shortened season tag cannot break catalog
  // search. Applied ONCE (a single exec, not a global replace) so
  // "Frieren S2 S3" only loses the trailing "S3". The trailing separator
  // trim runs again because the matched marker may carry a leading dash.
  // Never applied when it would empty the title ("S2 - 04" keeps "S2" as a
  // usable fallback).
  const season = TRAILING_SEASON_RE.exec(title);
  if (season) {
    const stripped = title.slice(0, season.index).replace(TRAILING_SEPARATOR_RE, '').trim();
    if (stripped !== '') title = stripped;
  }
  return title;
}

/** Parse a media file name into { title, episode }. */
export function parseMediaFileName(filename: string): ParsedMediaName {
  if (typeof filename !== 'string' || filename.trim() === '') {
    return { title: '', episode: null };
  }

  // Browser File.name is normally a basename, but Magnet handoffs and tests
  // may provide a full path. Parse the basename for the query while leaving
  // the original path available to the auto-loader as variant context.
  const pathParts = filename.split(/[\\/]+/).filter(Boolean);
  const rawName = pathParts[pathParts.length - 1] ?? filename;
  const name = normalizeMediaName(rawName);
  if (name === '') return { title: '', episode: null };
  const episodeMatch = findEpisodeMatch(name);
  const episode = episodeMatch?.episode ?? null;
  let title = extractTitle(name, episodeMatch);

  // For paths such as K-ON!/Season 2/01.mkv, the episode-only basename has
  // no title. Use the nearest meaningful parent folder, but do not turn
  // Season 2 / The Movie into the search query; the caller uses the full
  // path to disambiguate that variant.
  if (!title && pathParts.length > 1) {
    for (let i = pathParts.length - 2; i >= 0; i -= 1) {
      const parent = normalizeMediaName(pathParts[i]!);
      if (parent && !isContextFolder(parent)) {
        title = parent;
        break;
      }
    }
  }

  return { title, episode };
}
