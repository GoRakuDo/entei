/**
 * kanji-related-terms — the "Grouping based on Kanji Related terms" action.
 * ---------------------------------------------------------------------------
 * One button that does two things: install the `漢字遣い参考` dictionary (native
 * side, fixed URL) and point Yomitan's related-term grouping at it. The settings
 * half is kept pure here so the button component only orchestrates the native
 * calls and the toast, and the mapping stays testable without an engine.
 *
 * Applying writes three things, all through the normal options store:
 * - the dictionary exists in `dictionaries[]` and is enabled (a missing entry is
 *   appended with host defaults; a disabled one is switched back on, because a
 *   grouping target that is off for lookups is a setting that silently does
 *   nothing),
 * - `general.resultOutputMode` becomes `merge` ("Group related terms"),
 * - `general.mainDictionary` becomes the dictionary and it is the first (and
 *   only) related-term selection (`writeRelatedDictionaries`).
 * ---------------------------------------------------------------------------
 */

import type { Options } from '@gorakudo/yomitan-headless/settings';
import { createDictionaryOptionEntry } from '@/modules/yomitan/dictionary-store';
import { writeRelatedDictionaries } from '@/modules/yomitan/related-dictionaries';
import {
  readOptionPath,
  writeOptionPath,
} from '@/modules/yomitan/yomitan-preferences';

/** The dictionary title the fixed archive declares in its `index.json`. */
export const KANJI_RELATED_TERMS_DICTIONARY_NAME = '漢字遣い参考';

const RESULT_OUTPUT_MODE_PATH = 'general.resultOutputMode';
const MERGE_RESULT_OUTPUT_MODE = 'merge';
const DICTIONARIES_PATH = 'dictionaries';

/**
 * Pick the installed dictionary the grouping action should target.
 *
 * Exact title first; a substring match is the fallback for an install whose
 * title carries a prefix/suffix (the upstream archive file is named
 * `[補足] 漢字遣い参考.zip` while its `index.json` title is exact). `null` when
 * nothing matches.
 */
export function findKanjiRelatedTermsDictionaryName(
  installedNames: readonly string[],
): string | null {
  const names = installedNames
    .map((name) => name.trim())
    .filter((name) => name !== '');
  const exact = names.find((name) => name === KANJI_RELATED_TERMS_DICTIONARY_NAME);
  if (exact !== undefined) return exact;
  const partial = names.find((name) =>
    name.includes(KANJI_RELATED_TERMS_DICTIONARY_NAME),
  );
  return partial ?? null;
}

/**
 * The options tree with related-term grouping applied to `dictionaryName`:
 * `merge` mode, that dictionary as the primary related-term dictionary, and a
 * present + enabled entry in `dictionaries[]`.
 */
export function applyKanjiRelatedTermsGrouping(
  options: Options,
  dictionaryName: string,
): Options {
  const name = dictionaryName.trim();
  if (name === '') return options;

  const raw = readOptionPath(options, DICTIONARIES_PATH);
  const records = Array.isArray(raw)
    ? raw.filter(
        (entry): entry is Record<string, unknown> =>
          typeof entry === 'object' && entry !== null,
      )
    : [];
  const hasEntry = records.some((entry) => entry.name === name);
  const nextDictionaries = hasEntry
    ? records.map((entry) =>
        entry.name === name ? { ...entry, enabled: true } : entry,
      )
    : [...records, createDictionaryOptionEntry(name)];

  let next = writeOptionPath(options, DICTIONARIES_PATH, nextDictionaries);
  next = writeOptionPath(next, RESULT_OUTPUT_MODE_PATH, MERGE_RESULT_OUTPUT_MODE);
  return writeRelatedDictionaries(next, [name]);
}
