/**
 * kanji-related-terms unit tests — the "Grouping based on Kanji Related terms"
 * action's settings mapping.
 *
 * Covers:
 * - picking the installed dictionary by exact title first, substring fallback
 * - applying the grouping: `resultOutputMode: merge`, the dictionary as the
 *   primary related-term dictionary, a present + enabled `dictionaries[]` entry,
 *   and every other dictionary's secondary-search flag switched off
 * - an empty dictionary name is a no-op (same tree reference)
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { Options } from '@gorakudo/yomitan-headless/settings';
import { createDefaultOptions } from '@gorakudo/yomitan-headless/settings';
import {
  createDictionaryOptionEntry,
  type DictionaryOptionEntry,
} from '@/modules/yomitan/dictionary-store';
import {
  readOptionPath,
  writeOptionPath,
} from '@/modules/yomitan/yomitan-preferences';
import { readRelatedDictionaries } from '@/modules/yomitan/related-dictionaries';
import {
  applyKanjiRelatedTermsGrouping,
  findKanjiRelatedTermsDictionaryName,
  KANJI_RELATED_TERMS_DICTIONARY_NAME,
} from '@/modules/yomitan/kanji-related-terms';
import { CORE_MODULES } from '@/features/modules/module-registry';
import { resolveModuleDataSource } from '@/components/settings/module-data-sources';

function entry(
  name: string,
  extra: Record<string, unknown> = {},
): DictionaryOptionEntry {
  return {
    ...createDictionaryOptionEntry(name),
    ...extra,
  } as DictionaryOptionEntry;
}

function optionsWith(dictionaries: readonly DictionaryOptionEntry[]): Options {
  let options = writeOptionPath(createDefaultOptions(), 'dictionaries', [
    ...dictionaries,
  ]);
  options = writeOptionPath(options, 'general.resultOutputMode', 'split');
  return options;
}

function storedEntries(options: Options): DictionaryOptionEntry[] {
  return readOptionPath(options, 'dictionaries') as DictionaryOptionEntry[];
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
});

describe('manifest wiring', () => {
  it('declares the row in Result Display and binds its host editor', () => {
    const yomitan = CORE_MODULES.find((module) => module.id === 'yomitan');
    const row = yomitan?.sectionLayouts
      ?.find((layout) => layout.section === 'result-display')
      ?.rows.find((candidate) => candidate.source === 'yomitan-kanji-related-terms');

    expect(row?.layout).toBe('field');
    expect(row?.label).toBe('Grouping based on Kanji Related terms');
    expect(resolveModuleDataSource('yomitan-kanji-related-terms')?.field).toBeDefined();
  });
});

describe('findKanjiRelatedTermsDictionaryName', () => {
  it('prefers the exact title over a prefixed one', () => {
    expect(
      findKanjiRelatedTermsDictionaryName([
        '[補足] 漢字遣い参考',
        KANJI_RELATED_TERMS_DICTIONARY_NAME,
      ]),
    ).toBe(KANJI_RELATED_TERMS_DICTIONARY_NAME);
  });

  it('falls back to a title that contains the dictionary name', () => {
    expect(
      findKanjiRelatedTermsDictionaryName(['[補足] 漢字遣い参考']),
    ).toBe('[補足] 漢字遣い参考');
  });

  it('returns null when the dictionary is not installed', () => {
    expect(findKanjiRelatedTermsDictionaryName(['JMdict', 'KANJIDIC2'])).toBeNull();
    expect(findKanjiRelatedTermsDictionaryName([])).toBeNull();
  });
});

describe('applyKanjiRelatedTermsGrouping', () => {
  it('sets merge mode and the dictionary as the related-term grouping target', () => {
    const base = optionsWith([
      entry('JMdict', { allowSecondarySearches: true }),
      entry(KANJI_RELATED_TERMS_DICTIONARY_NAME, { enabled: false }),
    ]);
    const next = applyKanjiRelatedTermsGrouping(
      base,
      KANJI_RELATED_TERMS_DICTIONARY_NAME,
    );

    expect(readOptionPath(next, 'general.resultOutputMode')).toBe('merge');
    expect(readRelatedDictionaries(next)).toEqual([
      KANJI_RELATED_TERMS_DICTIONARY_NAME,
    ]);

    const entries = storedEntries(next);
    expect(entries.map((item) => item.name)).toEqual([
      'JMdict',
      KANJI_RELATED_TERMS_DICTIONARY_NAME,
    ]);
    expect(
      entries.find((item) => item.name === KANJI_RELATED_TERMS_DICTIONARY_NAME)
        ?.enabled,
    ).toBe(true);
    expect(entries.every((item) => item.allowSecondarySearches === false)).toBe(
      true,
    );
  });

  it('appends an enabled entry when the dictionary is not in the options tree', () => {
    const base = optionsWith([entry('JMdict')]);
    const next = applyKanjiRelatedTermsGrouping(
      base,
      KANJI_RELATED_TERMS_DICTIONARY_NAME,
    );

    const entries = storedEntries(next);
    const added = entries.find(
      (item) => item.name === KANJI_RELATED_TERMS_DICTIONARY_NAME,
    );
    expect(added?.enabled).toBe(true);
    expect(readRelatedDictionaries(next)).toEqual([
      KANJI_RELATED_TERMS_DICTIONARY_NAME,
    ]);
  });

  it('leaves the tree untouched for an empty dictionary name', () => {
    const base = optionsWith([entry('JMdict')]);
    expect(applyKanjiRelatedTermsGrouping(base, '   ')).toBe(base);
  });
});
