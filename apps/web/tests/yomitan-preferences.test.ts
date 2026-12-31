/**
 * yomitan-preferences unit tests — host persistence for the Yomitan options.
 *
 * Covers:
 * - dot-path read/write against the ACTIVE PROFILE (and root-level keys)
 * - every edit persists (localStorage write, the DB mirror is fire-and-forget)
 * - a corrupted / partial payload falls back to defaults without throwing
 * - an unaddressable path is a no-op that returns the SAME reference
 * - host-locked paths (master switch / lookup language / welcome guide /
 *   advanced+debug toggles) ignore any foreign stored value and refuse writes
 * - the two scan-input cards this host ships with are seeded whenever a profile
 *   carries none, and a stored list that has cards is left alone
 * - a payload stored before the middle-mouse token fix has that token rewritten
 *   on read, while a current payload's token is left as the user set it
 * - integer fields round (no fractional values reach the store)
 * - the module → trace pipeline is gated on `general.debugInfo`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  YOMITAN_OPTIONS_KEY,
  YOMITAN_OPTIONS_SCHEMA_VERSION,
  activeProfileOptions,
  createDefaultScanningInputs,
  getPathValue,
  isLockedOptionPath,
  isYomitanDebugInfoEnabled,
  normalizeOptions,
  readOptionPath,
  readYomitanOptions,
  setPathValue,
  traceYomitan,
  writeOptionPath,
  writeYomitanOptions,
} from '@/modules/yomitan/yomitan-preferences';
import {
  readScanInputs,
  scanInputKind,
  scanInputPreventScrolling,
  scanInputSearchTargets,
  scanInputTriggers,
} from '@/components/settings/ScanningInputManager';
import {
  getTraceRecent,
  resetTraceState,
} from '@/features/trace/trace-logger';
import {
  createDefaultOptions,
  createDefaultProfileOptions,
  type ScanningInput,
} from '@gorakudo/yomitan-headless/settings';

describe('yomitan-preferences — defaults', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('returns a complete default options tree when nothing is stored', () => {
    const options = readYomitanOptions();
    expect(options.profiles.length).toBeGreaterThan(0);
    expect(typeof options.profileCurrent).toBe('number');
    expect(typeof options.global.dataTransmissionConsentShown).toBe('boolean');
  });

  it('seeds the search window with the sticky header and clipboard monitor on', () => {
    const options = readYomitanOptions();
    const profile = activeProfileOptions(options);
    // Host defaults, not locks: both rows stay editable in the settings tree.
    expect(profile.general.stickySearchHeader).toBe(true);
    expect(profile.clipboard.enableSearchPageMonitor).toBe(true);
    expect(isLockedOptionPath('general.stickySearchHeader')).toBe(false);
    expect(isLockedOptionPath('clipboard.enableSearchPageMonitor')).toBe(false);
    // …and a user who turns one off keeps that choice.
    const next = writeOptionPath(
      options,
      'clipboard.enableSearchPageMonitor',
      false,
    );
    expect(
      activeProfileOptions(next).clipboard.enableSearchPageMonitor,
    ).toBe(false);
  });

  it('seeds the popup scanning and display defaults this host ships', () => {
    const options = readYomitanOptions();
    const profile = activeProfileOptions(options);
    expect(profile.scanning.enablePopupSearch).toBe(true);
    expect(profile.scanning.enableSearchTags).toBe(true);
    expect(profile.general.glossaryLayoutMode).toBe('compact');
    expect(profile.general.compactTags).toBe(true);
    expect(profile.general.resultOutputMode).toBe('merge');
    // No dictionary is named by default: the download/apply flow sets it once
    // the dictionary actually exists, so no ghost primary chip can appear.
    expect(profile.general.mainDictionary).toBe('');
    // Host defaults, not locks: every row stays editable.
    expect(isLockedOptionPath('scanning.enablePopupSearch')).toBe(false);
    expect(isLockedOptionPath('scanning.enableSearchTags')).toBe(false);
    expect(isLockedOptionPath('general.glossaryLayoutMode')).toBe(false);
    expect(isLockedOptionPath('general.compactTags')).toBe(false);
    expect(isLockedOptionPath('general.resultOutputMode')).toBe(false);
    const next = writeOptionPath(options, 'general.resultOutputMode', 'group');
    expect(activeProfileOptions(next).general.resultOutputMode).toBe('group');
  });

  it('seeds JapanesePod101 as the default audio source', () => {
    const options = readYomitanOptions();
    const profile = activeProfileOptions(options);
    // A default, not a lock: one JapanesePod101 source on a fresh tree.
    expect(profile.audio.sources).toEqual([
      { type: 'jpod101', url: '', voice: '' },
    ]);
    // Removing it is allowed — it is not a locked path.
    const next = writeOptionPath(options, 'audio.sources', []);
    expect(activeProfileOptions(next).audio.sources).toEqual([]);
  });

  it('seeds the default audio source on an unset profile and keeps existing sources', () => {
    // A stored tree with a missing/empty audio.sources still gets the default.
    const seeded = normalizeOptions({ profiles: [], profileCurrent: 0 });
    expect(activeProfileOptions(seeded).audio.sources).toEqual([
      { type: 'jpod101', url: '', voice: '' },
    ]);

    // A user's own sources are never overwritten or appended to.
    const base = createDefaultProfileOptions();
    const custom = normalizeOptions({
      profiles: [
        {
          name: 'Default',
          conditionGroups: [],
          options: {
            ...base,
            audio: {
              ...base.audio,
              sources: [{ type: 'jisho', url: '', voice: '' }],
            },
          },
        },
      ],
      profileCurrent: 0,
    });
    expect(activeProfileOptions(custom).audio.sources).toEqual([
      { type: 'jisho', url: '', voice: '' },
    ]);
  });

  it('falls back to defaults on corrupted JSON', () => {
    localStorage.setItem(YOMITAN_OPTIONS_KEY, '{not json');
    expect(() => readYomitanOptions()).not.toThrow();
    expect(readYomitanOptions().profiles.length).toBeGreaterThan(0);
  });

  it('tolerates a bare options object (no version/seed wrapper)', () => {
    localStorage.setItem(
      YOMITAN_OPTIONS_KEY,
      JSON.stringify({ profiles: [], profileCurrent: 0 }),
    );
    expect(readYomitanOptions().profiles.length).toBeGreaterThan(0);
  });
});

describe('yomitan-preferences — the two shipped scan-input cards', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  /** The active profile's cards, read the way the settings editor reads them. */
  function cards(): ScanningInput[] {
    return readScanInputs(readYomitanOptions());
  }

  /** Store a payload whose only profile carries exactly these `inputs`. */
  function storeInputs(inputs: unknown): void {
    const base = createDefaultProfileOptions();
    localStorage.setItem(
      YOMITAN_OPTIONS_KEY,
      JSON.stringify({
        version: YOMITAN_OPTIONS_SCHEMA_VERSION,
        options: {
          ...createDefaultOptions(),
          profiles: [
            {
              name: 'Default',
              conditionGroups: [],
              options: {
                ...base,
                scanning: { ...base.scanning, inputs },
              },
            },
          ],
        },
      }),
    );
  }

  it('seeds a desktop card and a touch card when nothing is stored', () => {
    const inputs = cards();
    expect(inputs).toHaveLength(2);

    const desktop = inputs[0]!;
    expect(desktop.include).toBe('shift');
    expect(desktop.exclude).toBe('mouse0');
    expect(scanInputKind(desktop)).toBe('mouse');
    expect(scanInputTriggers(desktop)).toEqual(['move']);
    expect(desktop.options.minimumTouchTime).toBe(0);

    const touch = inputs[1]!;
    expect(touch.include).toBe('');
    expect(touch.exclude).toBe('');
    expect(scanInputKind(touch)).toBe('touch');
    expect(scanInputTriggers(touch)).toEqual(['release']);
    // A scroll gesture lasts longer than this, so it never scans.
    expect(touch.options.minimumTouchTime).toBe(180);
  });

  it('searches terms and kanji, and blocks scanning during a scroll, on both', () => {
    for (const card of cards()) {
      expect(scanInputSearchTargets(card)).toEqual(['term', 'kanji']);
      expect(scanInputPreventScrolling(card)).toBe(true);
    }
  });

  it('re-seeds a stored profile whose list is empty or not a list', () => {
    for (const inputs of [[], 'shift', [null], {}]) {
      storeInputs(inputs);
      expect(cards()).toHaveLength(2);
    }
  });

  it('never touches a stored list that already has a card', () => {
    const base = createDefaultProfileOptions();
    storeInputs([
      {
        include: 'ctrl',
        exclude: '',
        types: { mouse: true, touch: false, pen: false },
        options: { ...base.scanning.inputs[0]!.options, searchKanji: false },
      },
    ]);

    const inputs = cards();
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.include).toBe('ctrl');
    expect(inputs[0]?.options.searchKanji).toBe(false);
  });

  it('seeds every profile of the tree, not only the active one', () => {
    const base = createDefaultProfileOptions();
    const empty = () => ({
      name: 'Default',
      conditionGroups: [],
      options: { ...base, scanning: { ...base.scanning, inputs: [] } },
    });
    const options = normalizeOptions({
      version: YOMITAN_OPTIONS_SCHEMA_VERSION,
      profiles: [empty(), empty()],
      profileCurrent: 1,
    });
    const lengths = options.profiles.map(
      (profile) => profile.options.scanning.inputs.length,
    );
    expect(lengths).toEqual([2, 2]);
  });

  it('hands out a fresh copy each time, so profiles never share a card', () => {
    const first = createDefaultScanningInputs();
    const second = createDefaultScanningInputs();
    expect(first).toEqual(second);
    expect(first[0]).not.toBe(second[0]);
    expect(first[0]?.types).not.toBe(second[0]?.types);
    expect(first[0]?.options).not.toBe(second[0]?.options);
  });
});

describe('yomitan-preferences — legacy middle-mouse token', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  const base = createDefaultProfileOptions();

  /** The active profile's cards, read the way the settings editor reads them. */
  function cards(): ScanningInput[] {
    return readScanInputs(readYomitanOptions());
  }

  /** Store one profile carrying exactly these `inputs` under `version`. */
  function storeInputs(
    inputs: unknown,
    version: unknown = YOMITAN_OPTIONS_SCHEMA_VERSION,
  ): void {
    localStorage.setItem(
      YOMITAN_OPTIONS_KEY,
      JSON.stringify({
        version,
        options: {
          ...createDefaultOptions(),
          profiles: [
            {
              name: 'Default',
              conditionGroups: [],
              options: { ...base, scanning: { ...base.scanning, inputs } },
            },
          ],
        },
      }),
    );
  }

  /** A desktop card as a build BEFORE the bit fix persisted it. */
  const legacyCard = {
    include: 'shift mouse1',
    exclude: 'mouse0',
    types: { mouse: true, touch: false, pen: false },
    options: base.scanning.inputs[0]!.options,
  };

  it('rewrites the pre-fix token in a payload stored before the fix', () => {
    storeInputs([legacyCard], 1);

    const inputs = cards();
    /* `mouse1` is the RIGHT button to the scanner's bitmask matcher, so a card
       left on it scans on the wrong click. */
    expect(inputs[0]?.include).toBe('shift mouse2');
    /* Nothing else about the card moves. */
    expect(inputs[0]?.exclude).toBe('mouse0');
    expect(inputs).toHaveLength(1);
    /* …and the middle-mouse row now reports the state the user left it in. */
    expect(readOptionPath(readYomitanOptions(), 'scanning.middleMouse')).toBe(
      true,
    );
  });

  it('keeps the same token in a payload written by a current build', () => {
    /* The recorder writes `mouse1` for the right button ON PURPOSE, so a current
       payload's token is the user's choice, not a leftover. */
    storeInputs([legacyCard]);

    expect(cards()[0]?.include).toBe('shift mouse1');
    expect(readOptionPath(readYomitanOptions(), 'scanning.middleMouse')).toBe(
      false,
    );
  });
});

describe('yomitan-preferences — legacy search-page defaults (v2 → v3)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  /** Upstream's own defaults for the two rows this host ships ON. */
  const legacyProfile = (): ReturnType<typeof createDefaultProfileOptions> => {
    const base = createDefaultProfileOptions();
    return {
      ...base,
      general: { ...base.general, stickySearchHeader: false },
      clipboard: { ...base.clipboard, enableSearchPageMonitor: false },
    };
  };

  /** Store legacy profiles under `version`, as an older build wrote them. */
  const storeProfiles = (version: unknown, count = 1): void => {
    localStorage.setItem(
      YOMITAN_OPTIONS_KEY,
      JSON.stringify({
        ...(typeof version === 'number' ? { version } : {}),
        options: {
          ...createDefaultOptions(),
          profiles: Array.from({ length: count }, () => ({
            name: 'Default',
            conditionGroups: [],
            options: legacyProfile(),
          })),
        },
      }),
    );
  };

  it('switches the pinned box and the clipboard monitor on for a v2 payload', () => {
    storeProfiles(2);

    const profile = activeProfileOptions(readYomitanOptions());
    // Neither is reachable as a "new default" by a read path that leaves the
    // stored tree alone, so an existing install is migrated rather than
    // silently staying on upstream's OFF.
    expect(profile.general.stickySearchHeader).toBe(true);
    expect(profile.clipboard.enableSearchPageMonitor).toBe(true);
    // Still not locks: the Search window section keeps both rows.
    expect(isLockedOptionPath('general.stickySearchHeader')).toBe(false);
    expect(isLockedOptionPath('clipboard.enableSearchPageMonitor')).toBe(false);
  });

  it('migrates every profile, not only the active one', () => {
    storeProfiles(2, 3);
    const options = readYomitanOptions();
    expect(
      options.profiles.map((profile) => profile.options.general.stickySearchHeader),
    ).toEqual([true, true, true]);
    expect(
      options.profiles.map(
        (profile) => profile.options.clipboard.enableSearchPageMonitor,
      ),
    ).toEqual([true, true, true]);
  });

  it('leaves a current payload alone — both rows stay the user\'s to turn off', () => {
    storeProfiles(YOMITAN_OPTIONS_SCHEMA_VERSION);

    const profile = activeProfileOptions(readYomitanOptions());
    expect(profile.general.stickySearchHeader).toBe(false);
    expect(profile.clipboard.enableSearchPageMonitor).toBe(false);
  });

  it('treats a payload with no readable version as pre-fix', () => {
    storeProfiles(undefined);

    const profile = activeProfileOptions(readYomitanOptions());
    expect(profile.general.stickySearchHeader).toBe(true);
    expect(profile.clipboard.enableSearchPageMonitor).toBe(true);
  });
});

describe('yomitan-preferences — legacy popup defaults (v3 → v4)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  /** A profile sitting on upstream's defaults for the five popup rows. */
  const upstreamPopupProfile = (): ReturnType<
    typeof createDefaultProfileOptions
  > => {
    const base = createDefaultProfileOptions();
    return {
      ...base,
      general: {
        ...base.general,
        glossaryLayoutMode: 'default',
        compactTags: false,
        resultOutputMode: 'group',
      },
      scanning: {
        ...base.scanning,
        enablePopupSearch: false,
        enableSearchTags: false,
      },
    };
  };

  /** Store profiles under `version`, as an older build wrote them. */
  const storePopupProfiles = (version: unknown): void => {
    localStorage.setItem(
      YOMITAN_OPTIONS_KEY,
      JSON.stringify({
        ...(typeof version === 'number' ? { version } : {}),
        options: {
          ...createDefaultOptions(),
          profiles: [
            {
              name: 'Default',
              conditionGroups: [],
              options: upstreamPopupProfile(),
            },
          ],
        },
      }),
    );
  };

  it('applies the five host popup defaults to a v3 payload', () => {
    storePopupProfiles(3);

    const profile = activeProfileOptions(readYomitanOptions());
    expect(profile.scanning.enablePopupSearch).toBe(true);
    expect(profile.scanning.enableSearchTags).toBe(true);
    expect(profile.general.glossaryLayoutMode).toBe('compact');
    expect(profile.general.compactTags).toBe(true);
    expect(profile.general.resultOutputMode).toBe('merge');
    expect(profile.general.mainDictionary).toBe('');
    for (const path of [
      'scanning.enablePopupSearch',
      'scanning.enableSearchTags',
      'general.glossaryLayoutMode',
      'general.compactTags',
      'general.resultOutputMode',
    ]) {
      expect(isLockedOptionPath(path)).toBe(false);
    }
  });

  it('keeps a pre-v4 choice the user made away from upstream defaults', () => {
    const options = createDefaultOptions();
    const base = upstreamPopupProfile();
    localStorage.setItem(
      YOMITAN_OPTIONS_KEY,
      JSON.stringify({
        version: 3,
        options: {
          ...options,
          profiles: [
            {
              name: 'Default',
              conditionGroups: [],
              options: {
                ...base,
                general: {
                  ...base.general,
                  glossaryLayoutMode: 'compact-popup-anki',
                  compactTags: true,
                  resultOutputMode: 'split',
                },
                scanning: {
                  ...base.scanning,
                  enablePopupSearch: true,
                  enableSearchTags: false,
                },
              },
            },
          ],
        },
      }),
    );

    const profile = activeProfileOptions(readYomitanOptions());
    expect(profile.general.glossaryLayoutMode).toBe('compact-popup-anki');
    expect(profile.general.compactTags).toBe(true);
    expect(profile.general.resultOutputMode).toBe('split');
    expect(profile.scanning.enablePopupSearch).toBe(true);
    // Still at upstream default: the one untouched row is switched on.
    expect(profile.scanning.enableSearchTags).toBe(true);
  });

  it('leaves a current v4 payload alone', () => {
    storePopupProfiles(YOMITAN_OPTIONS_SCHEMA_VERSION);

    const profile = activeProfileOptions(readYomitanOptions());
    expect(profile.scanning.enablePopupSearch).toBe(false);
    expect(profile.scanning.enableSearchTags).toBe(false);
    expect(profile.general.glossaryLayoutMode).toBe('default');
    expect(profile.general.compactTags).toBe(false);
    expect(profile.general.resultOutputMode).toBe('group');
  });
});

describe('yomitan-preferences — path helpers', () => {
  it('reads and writes a nested path immutably', () => {
    const source = { a: { b: { c: 1 } } };
    const next = setPathValue(source, 'a.b.c', 2);
    expect(getPathValue(next, 'a.b.c')).toBe(2);
    // Input is untouched.
    expect(getPathValue(source, 'a.b.c')).toBe(1);
  });

  it('creates the missing intermediate objects', () => {
    const next = setPathValue({}, 'x.y.z', 'value');
    expect(getPathValue(next, 'x.y.z')).toBe('value');
  });

  it('returns undefined for an unreachable path', () => {
    expect(getPathValue({ a: 1 }, 'a.b.c')).toBeUndefined();
    expect(getPathValue(null, 'a')).toBeUndefined();
  });
});

describe('yomitan-preferences — dot-path resolution', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('reads a profile field by dot-path', () => {
    const options = createDefaultOptions();
    expect(typeof readOptionPath(options, 'general.enable')).toBe('boolean');
    expect(typeof readOptionPath(options, 'anki.server')).toBe('string');
  });

  it('writes a profile field and persists it', () => {
    const options = createDefaultOptions();
    const next = writeOptionPath(
      options,
      'anki.server',
      'http://127.0.0.1:8766',
    );
    expect(readOptionPath(next, 'anki.server')).toBe('http://127.0.0.1:8766');
    // Other fields keep their defaults.
    expect(readOptionPath(next, 'general.maxResults')).toBe(
      readOptionPath(options, 'general.maxResults'),
    );
    // Persisted.
    const raw = localStorage.getItem(YOMITAN_OPTIONS_KEY);
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw!) as {
      version: number;
      options: { profiles: { options: { anki: { server: string } } }[] };
    };
    expect(parsed.version).toBe(YOMITAN_OPTIONS_SCHEMA_VERSION);
    const profile = parsed.options.profiles[0];
    expect(profile?.options.anki.server).toBe('http://127.0.0.1:8766');
  });

  it('writes an integer field as an integer', () => {
    const options = createDefaultOptions();
    const next = writeOptionPath(options, 'general.maxResults', 12);
    expect(readOptionPath(next, 'general.maxResults')).toBe(12);
  });

  it('addresses a root-level key (profileCurrent)', () => {
    const options = createDefaultOptions();
    const next = writeOptionPath(options, 'profileCurrent', 0);
    expect(readOptionPath(next, 'profileCurrent')).toBe(0);
  });

  it('addresses a global key (global.*)', () => {
    const options = createDefaultOptions();
    const next = writeOptionPath(
      options,
      'global.dataTransmissionConsentShown',
      true,
    );
    expect(readOptionPath(next, 'global.dataTransmissionConsentShown')).toBe(
      true,
    );
  });

  it('treats an unaddressable path as a no-op (same reference)', () => {
    const options = createDefaultOptions();
    expect(writeOptionPath(options, 'notASection.field', 1)).toBe(options);
    expect(writeOptionPath(options, 'general.notAField', 1)).toBe(options);
  });

  it('reports the active profile options', () => {
    const options = createDefaultOptions();
    const profile = activeProfileOptions(options);
    expect(profile).toBeDefined();
    expect(typeof profile.general.enable).toBe('boolean');
  });

  it('persists a whole options object through writeYomitanOptions', () => {
    const options = createDefaultOptions();
    writeYomitanOptions(options);
    const stored = readYomitanOptions();
    expect(readOptionPath(stored, 'general.enable')).toBe(
      readOptionPath(options, 'general.enable'),
    );
  });
});

describe('yomitan-preferences — host-locked options', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('pins enable=true, language=ja, showGuide=false on a default read', () => {
    const general = activeProfileOptions(readYomitanOptions()).general;
    expect(general.enable).toBe(true);
    expect(general.language).toBe('ja');
    expect(general.showGuide).toBe(false);
  });

  it('pins showAdvanced / showDebug on and keeps them out of the UI', () => {
    const general = activeProfileOptions(readYomitanOptions()).general;
    expect(general.showAdvanced).toBe(true);
    expect(general.showDebug).toBe(true);
    // Locked = the renderer skips the toggle, so there is no way back to off.
    expect(isLockedOptionPath('general.showAdvanced')).toBe(true);
    expect(isLockedOptionPath('general.showDebug')).toBe(true);
    // "Show debug information" stays a user decision (it gates module tracing).
    expect(isLockedOptionPath('general.debugInfo')).toBe(false);
  });

  it('overrides a stored payload that carries foreign locked values', () => {
    const defaults = createDefaultProfileOptions();
    const stored = {
      version: 1,
      options: {
        ...createDefaultOptions(),
        profiles: [
          {
            name: 'Default',
            conditionGroups: [],
            options: {
              ...defaults,
              general: {
                ...defaults.general,
                enable: false,
                language: 'en',
                showGuide: true,
                showAdvanced: false,
                showDebug: false,
              },
            },
          },
        ],
      },
    };
    localStorage.setItem(YOMITAN_OPTIONS_KEY, JSON.stringify(stored));

    const general = activeProfileOptions(readYomitanOptions()).general;
    expect(general.enable).toBe(true);
    expect(general.language).toBe('ja');
    expect(general.showGuide).toBe(false);
    expect(general.showAdvanced).toBe(true);
    expect(general.showDebug).toBe(true);
  });

  it('refuses a write to a locked path (same reference, nothing stored)', () => {
    const options = createDefaultOptions();
    expect(writeOptionPath(options, 'general.enable', false)).toBe(options);
    expect(writeOptionPath(options, 'general.language', 'en')).toBe(options);
    expect(writeOptionPath(options, 'general.showGuide', true)).toBe(options);
    expect(writeOptionPath(options, 'general.showAdvanced', false)).toBe(options);
    expect(writeOptionPath(options, 'general.showDebug', false)).toBe(options);
    expect(localStorage.getItem(YOMITAN_OPTIONS_KEY)).toBeNull();
  });
});

describe('yomitan-preferences — module trace pipeline', () => {
  beforeEach(() => {
    localStorage.clear();
    resetTraceState();
    readYomitanOptions(); // gate back to false for a clean case
  });

  afterEach(() => {
    localStorage.clear();
    resetTraceState();
    readYomitanOptions();
  });

  /** Persist an options tree whose `general.debugInfo` is `value`. */
  function storeDebugInfo(value: boolean): void {
    const defaults = createDefaultProfileOptions();
    localStorage.setItem(
      YOMITAN_OPTIONS_KEY,
      JSON.stringify({
        version: YOMITAN_OPTIONS_SCHEMA_VERSION,
        options: {
          ...createDefaultOptions(),
          profiles: [
            {
              name: 'Default',
              conditionGroups: [],
              options: {
                ...defaults,
                general: { ...defaults.general, debugInfo: value },
              },
            },
          ],
        },
      }),
    );
  }

  it('stays silent while general.debugInfo is off', () => {
    storeDebugInfo(false);
    expect(isYomitanDebugInfoEnabled()).toBe(false); // stale cache…
    readYomitanOptions();
    expect(isYomitanDebugInfoEnabled()).toBe(false);
    traceYomitan('scan', { found: 3 });
    expect(getTraceRecent()).toHaveLength(0);
  });

  it('appends to the trace journal once debug info is on', () => {
    storeDebugInfo(true);
    readYomitanOptions();
    expect(isYomitanDebugInfoEnabled()).toBe(true);

    traceYomitan('scan', { found: 3, apiKey: 'super-secret' });
    const record = getTraceRecent().at(-1);
    expect(record?.area).toBe('module');
    expect(record?.event).toBe('scan');
    expect(record?.data.module).toBe('yomitan');
    expect(record?.data.found).toBe(3);
    // Rule #2453: an API key never reaches the file.
    expect(record?.data.apiKey).toBe('[redacted]');
  });

  it('follows a live toggle written through writeOptionPath', () => {
    const options = readYomitanOptions();
    expect(isYomitanDebugInfoEnabled()).toBe(false);

    const next = writeOptionPath(options, 'general.debugInfo', true);
    expect(next).not.toBe(options);
    expect(isYomitanDebugInfoEnabled()).toBe(true);

    traceYomitan('scan', { found: 1 });
    expect(getTraceRecent()).toHaveLength(1);
  });
});

describe('yomitan-preferences — scanning knobs (virtual paths)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('reads the scan modifier out of Yomitan\'s scan-input list', () => {
    const defaults = readYomitanOptions();
    // Yomitan ships one mouse input whose include is the Shift token.
    expect(readOptionPath(defaults, 'scanning.modifierKey')).toBe('shift');
    expect(readOptionPath(defaults, 'scanning.middleMouse')).toBe(false);
  });

  it('writes the real input field, never a foreign key', () => {
    const next = writeOptionPath(
      readYomitanOptions(),
      'scanning.modifierKey',
      'alt',
    );
    const inputs = readOptionPath(next, 'scanning.inputs') as {
      include: string;
    }[];
    expect(inputs[0]?.include).toBe('alt');
    expect(readOptionPath(next, 'scanning.modifierKey')).toBe('alt');
    // Persisted through the normal path, so a reload keeps it.
    expect(readOptionPath(readYomitanOptions(), 'scanning.modifierKey')).toBe(
      'alt',
    );
  });

  it('clears the include token when the modifier is none', () => {
    const next = writeOptionPath(
      readYomitanOptions(),
      'scanning.modifierKey',
      'none',
    );
    expect(readOptionPath(next, 'scanning.modifierKey')).toBe('none');
    const inputs = readOptionPath(next, 'scanning.inputs') as {
      include: string;
    }[];
    expect(inputs[0]?.include).toBe('');
  });

  it('keeps the middle-mouse trigger and the modifier independent', () => {
    const middle = writeOptionPath(
      readYomitanOptions(),
      'scanning.middleMouse',
      true,
    );
    const both = writeOptionPath(middle, 'scanning.modifierKey', 'meta');
    expect(readOptionPath(both, 'scanning.modifierKey')).toBe('meta');
    expect(readOptionPath(both, 'scanning.middleMouse')).toBe(true);
  });

  it('ignores a modifier value the host does not offer', () => {
    const next = writeOptionPath(
      readYomitanOptions(),
      'scanning.modifierKey',
      'hyper',
    );
    // An unknown value must not blank the user's existing scan trigger.
    expect(readOptionPath(next, 'scanning.modifierKey')).toBe('shift');
  });
});

describe('yomitan-preferences — locked scanning detail', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('locks the prevent families this host does not implement', () => {
    for (const path of [
      'scanning.preventMiddleMouse.onWebPages',
      'scanning.preventMiddleMouse.onTextHover',
      'scanning.preventBackForward.onTextHover',
    ]) {
      expect(isLockedOptionPath(path)).toBe(true);
    }
  });

  it('leaves the deep scan editable (the scanner pierces shadow roots with it)', () => {
    // Both used to be locked. The scanning section offers them now, so a write
    // has to reach the tree instead of being refused.
    expect(isLockedOptionPath('scanning.deepDomScan')).toBe(false);
    const next = writeOptionPath(
      readYomitanOptions(),
      'scanning.deepDomScan',
      true,
    );
    expect(readOptionPath(next, 'scanning.deepDomScan')).toBe(true);
    expect(readOptionPath(readYomitanOptions(), 'scanning.deepDomScan')).toBe(
      true,
    );
  });

  it('keeps a stored deep scan instead of forcing the default back in', () => {
    localStorage.setItem(
      YOMITAN_OPTIONS_KEY,
      JSON.stringify({
        version: YOMITAN_OPTIONS_SCHEMA_VERSION,
        options: {
          ...readYomitanOptions(),
          profiles: [
            {
              name: 'Default',
              conditionGroups: [],
              options: {
                ...createDefaultProfileOptions(),
                scanning: {
                  ...createDefaultProfileOptions().scanning,
                  deepDomScan: true,
                },
              },
            },
          ],
        },
      }),
    );
    expect(readOptionPath(readYomitanOptions(), 'scanning.deepDomScan')).toBe(
      true,
    );
  });

  it('refuses a write to a locked path and keeps the stored value out', () => {
    localStorage.setItem(
      YOMITAN_OPTIONS_KEY,
      JSON.stringify({
        version: YOMITAN_OPTIONS_SCHEMA_VERSION,
        options: {
          ...readYomitanOptions(),
          profiles: [
            {
              name: 'Default',
              conditionGroups: [],
              options: {
                ...createDefaultProfileOptions(),
                scanning: {
                  ...createDefaultProfileOptions().scanning,
                  preventMiddleMouse: {
                    ...createDefaultProfileOptions().scanning.preventMiddleMouse,
                    onWebPages: true,
                  },
                },
              },
            },
          ],
        },
      }),
    );
    expect(
      readOptionPath(readYomitanOptions(), 'scanning.preventMiddleMouse.onWebPages'),
    ).toBe(false);
    const next = writeOptionPath(
      readYomitanOptions(),
      'scanning.preventMiddleMouse.onWebPages',
      true,
    );
    expect(
      readOptionPath(next, 'scanning.preventMiddleMouse.onWebPages'),
    ).toBe(false);
  });
});
