/**
 * Locale coverage — re-entry guard for the ja/id "leftover English" bug.
 * ---------------------------------------------------------------------------
 * - the three dictionaries share an IDENTICAL key set (a missing/extra key is
 *   a typo that would render as a raw value or a foreign string)
 * - ja carries no obvious English leftovers on the user-visible UI labels
 * - SettingsApp re-derives its dictionary from `locale` (source contract), so
 *   a future regression back to the static `dict` prop is caught
 * ---------------------------------------------------------------------------
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dictionaries } from '../src/i18n/index';
import { ja } from '../src/i18n/locales/ja';
import { id } from '../src/i18n/locales/id';
import { en } from '../src/i18n/locales/en';

/** Flatten a nested dictionary into `dot.path -> value` pairs. */
function flatten(
  value: unknown,
  prefix = '',
  out: Record<string, unknown> = {},
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    out[prefix] = value;
    return out;
  }
  for (const [key, child] of Object.entries(
    value as Record<string, unknown>,
  )) {
    flatten(child, prefix === '' ? key : `${prefix}.${key}`, out);
  }
  return out;
}

const flatEn = flatten(en);
const flatJa = flatten(ja);
const flatId = flatten(id);

describe('dictionary key parity', () => {
  it('ja / en / id expose the identical key set', () => {
    const enKeys = Object.keys(flatEn).sort();
    const jaKeys = Object.keys(flatJa).sort();
    const idKeys = Object.keys(flatId).sort();
    expect(jaKeys).toEqual(enKeys);
    expect(idKeys).toEqual(enKeys);
  });

  it('all three dictionaries report the same key count', () => {
    expect(Object.keys(flatJa)).toHaveLength(Object.keys(flatEn).length);
    expect(Object.keys(flatId)).toHaveLength(Object.keys(flatEn).length);
  });
});

describe('ja.ts has no leftover English UI labels', () => {
  // Keys that were shipped in English and localized on 2026-08-27.
  it('timeline action labels are Japanese', () => {
    expect(ja.timeline.composerSubmit).toBe('投稿');
    expect(ja.timeline.actionComment).toBe('コメント');
    expect(ja.timeline.actionLike).toBe('いいね');
    expect(ja.timeline.actionShare).toBe('共有');
  });

  it('reader "coming soon" status is Japanese', () => {
    expect(ja.reader.status).toBe('準備中');
  });

  it('nav destination tools label is Japanese', () => {
    expect(ja.nav.destinationTools).toBe('イマージョンツール');
  });

  // Generic sweep: no ja VALUE may be pure ASCII English when the same key in
  // en is also ASCII (that means ja == en == untranslated English copy).
  it('no ja string value equals its en counterpart verbatim', () => {
    const identical: string[] = [];
    for (const key of Object.keys(flatEn)) {
      const enValue = flatEn[key];
      const jaValue = flatJa[key];
      if (typeof enValue !== 'string' || typeof jaValue !== 'string') continue;
      if (enValue === jaValue) identical.push(key);
    }
    // Allow technical terms that are legitimately identical across locales
    // (product names, codecs, placeholders, format strings). Everything else
    // in ja must be Japanese.
    const allowed = new Set([
      'playerUI.magnetInputPlaceholder',
      'playerUI.youtubeInputPlaceholder',
      'playerUI.youtubeResolution1080',
      'playerUI.youtubeResolution720',
      'playerUI.ankiTagsPlaceholder',
      'playerUI.jimakuHeading',
      'playerUI.contextNoTimestamp',
      'playerUI.ankiEndpointLabel',
      'playerUI.ankiApiKeyLabel',
      'playerUI.ankiDeckLabel',
      'playerUI.ankiNoteTypeLabel',
      'playerUI.youtubeInputLabel',
      'playerUI.settingsTabSubtitle',
      'playerUI.settingsTabAnki',
      'reader.title',
      'modulesPage.ytdlpName',
      'modulesPage.torrentName',
      'modulesPage.yomitanName',
      'modulesPage.jimakuName',
      'modulesPage.nadeshikoName',
      'modulesPage.categorySource',
      'nav.backToGorakudo',
      'thanksTo.heading',
      'settingsPage.anki',
      'settingsPage.yomitan',
      'settingsPage.jimaku',
      'settingsPage.nadeshiko',
      'ankiConnection.serverLabel',
      'ankiConnection.serverPlaceholder',
      'ankiConnection.apiKeyLabel',
      'ankiFieldProfiles.screenshotFormatPng',
      'ankiFieldProfiles.screenshotFormatJpeg',
      'trackerDashboard.unitMs',
      'trackerDashboard.todayDate',
      'trackerDashboard.momentsLabel',
      'trackerDashboard.momentsSectionLabel',
      'trackerDashboard.condensedSkipped',
      'nadeshiko.settingsTabLabel',
      'nadeshiko.heading',
      'nadeshiko.apiKeyLabel',
      'profile.contentHistoryYouTubeSection',
      'playerUI.jimakuApiKeyLabel',
      'playerUI.jimakuApiKeyPlaceholder',
      'playerUI.jimakuRateLimit',
      'playerUI.jimakuAuthError',
      'playerUI.jimakuKeyMissing',
      'playerUI.ankiFieldSentence',
      'playerUI.magnetInputSubmit',
      'playerUI.ankiConnect',
      'playerUI.ankiEndpointLabel',
      // Brand names: the panel switcher's actions keep their product spelling in
      // every locale (Jimaku.cc / JimakuSync).
      'playerUI.jimakuSearchOpenButton',
      'playerUI.subtitleSyncButton',
      'playerUI.subtitleSyncButtonLabel',
    ]);
    const unexpected = identical.filter((key) => !allowed.has(key));
    expect(unexpected).toEqual([]);
  });
});

describe('id.ts timeline labels are natural Indonesian', () => {
  it('timeline action labels are Indonesian', () => {
    expect(id.timeline.composerSubmit).toBe('Publikasikan');
    expect(id.timeline.actionComment).toBe('Komentar');
    expect(id.timeline.actionLike).toBe('Suka');
    expect(id.timeline.actionShare).toBe('Bagikan');
  });
});

describe('SettingsApp source contract', () => {
  const source = readFileSync(
    'src/components/settings/SettingsApp.tsx',
    'utf8',
  );

  it('imports getDictionary from @i18n/index', () => {
    expect(source).toMatch(/import\s*\{[^}]*getDictionary[^}]*\}\s*from\s*'@i18n\/index'/);
  });

  it('re-derives the dictionary from locale via useMemo', () => {
    expect(source).toMatch(/useMemo\(\(\)\s*=>\s*getDictionary\(locale\),\s*\[locale\]\)/);
  });

  it('does not destructure the static dict prop for rendering', () => {
    // The component must NOT read the prop `dict` (always the `id` dictionary).
    expect(source).not.toMatch(/\{\s*dict,\s*locale:\s*initialLocale\s*\}/);
  });

  it('syncs locale from the saved preference on mount', () => {
    expect(source).toMatch(/getSavedLocale\(\)/);
  });
});

describe('dictionaries registry', () => {
  it('exposes ja, id, en for getDictionary', () => {
    expect(dictionaries.ja).toBe(ja);
    expect(dictionaries.id).toBe(id);
    expect(dictionaries.en).toBe(en);
  });
});
