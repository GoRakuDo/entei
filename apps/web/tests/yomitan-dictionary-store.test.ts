/**
 * Dictionary store tests — what the web side still owns.
 * ---------------------------------------------------------------------------
 * - the native engine adapter: exact IPC commands and payload names, and the
 *   summary → settings-row reshaping (no engine → the browser rejection path);
 * - the `options.dictionaries` list transforms that back the enable, delete and
 *   reorder controls.
 *
 * ZIP parsing, bank conversion and glossary media are Rust now
 * (`plugins/tauri-plugin-modules`); their behaviour is covered by
 * `plugins/tauri-plugin-modules/tests/yomitan_dictionary_test.rs`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import {
  DEFINITIONS_COLLAPSIBLE_OPTIONS,
  YOMITAN_DICTIONARIES_CHANGED_EVENT,
  createDictionaryOptionEntry,
  deleteDictionary,
  frequencyDictionaryNames,
  importDictionaryFromPath,
  invalidateInstalledDictionaries,
  isDefinitionsCollapsible,
  listInstalledDictionaries,
  listInstalledDictionariesCached,
  orderDictionaryOptions,
  readDictionaryStorageUsage,
  removeDictionaryOption,
  setDictionaryDefinitionsCollapsible,
  setDictionaryEnabled,
  toggleDictionary,
  type DictionaryOptionEntry,
  type InstalledDictionary,
} from '@/modules/yomitan/dictionary-store';

interface InvokeArgs {
  command: string;
  args: Record<string, unknown> | undefined;
}

interface InternalsWindow {
  __TAURI_INTERNALS__?: {
    invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
}

function internals(): InternalsWindow {
  return globalThis as unknown as InternalsWindow;
}

function installTauri(impl: (command: string) => unknown): InvokeArgs[] {
  const calls: InvokeArgs[] = [];
  internals().__TAURI_INTERNALS__ = {
    invoke: vi.fn(async (command: string, args?: Record<string, unknown>) => {
      calls.push({ command, args });
      return impl(command);
    }),
  };
  return calls;
}

const SUMMARY = {
  id: 'a1b2c3',
  title: 'JMdict',
  format: 3,
  revision: 'jmdict-3.5.0',
  sequenced: true,
  author: 'EDRDG',
  url: null,
  description: null,
  createdAt: 1_700_000_000_000,
  enabled: true,
  hasFrequencyData: false,
};

beforeEach(() => {
  installTauri(() => undefined);
});

afterEach(() => {
  delete internals().__TAURI_INTERNALS__;
});

describe('native dictionary engine adapter', () => {
  it('lists dictionaries through the typed command and reshapes each summary', async () => {
    const calls = installTauri(() => [SUMMARY]);

    const installed = await listInstalledDictionaries();

    expect(calls).toEqual([
      { command: 'plugin:modules|yomitan_list_dictionaries', args: {} },
    ]);
    expect(installed).toEqual([
      {
        id: 'a1b2c3',
        name: 'JMdict',
        version: 'jmdict-3.5.0',
        author: 'EDRDG',
        enabled: true,
        importedAt: new Date(1_700_000_000_000).toISOString(),
        hasFrequencyData: false,
      },
    ]);
  });

  it('reports the engine\u2019s storage measurement as-is', async () => {
    const calls = installTauri(() => ({ usage: 486_000_000, quota: 117_000_000_000 }));

    await expect(readDictionaryStorageUsage()).resolves.toEqual({
      usage: 486_000_000,
      quota: 117_000_000_000,
    });
    // The database is a Rust-owned file, so the renderer must ask the engine.
    expect(calls).toEqual([
      { command: 'plugin:modules|yomitan_get_storage_usage', args: {} },
    ]);
  });

  it('reads no engine storage when the engine cannot be reached', async () => {
    installTauri(() => {
      throw new Error('command failed');
    });

    // Unknown, not zero: the meter shows a dash instead of a fabricated figure.
    await expect(readDictionaryStorageUsage()).resolves.toBeNull();
  });

  it('imports from an absolute path (never from bytes)', async () => {
    const calls = installTauri(() => SUMMARY);

    const installed = await importDictionaryFromPath('Z:\\dicts\\jmdict.zip');

    expect(calls).toEqual([
      {
        command: 'plugin:modules|yomitan_import_dictionary',
        args: { zipPath: 'Z:\\dicts\\jmdict.zip' },
      },
    ]);
    expect(installed.name).toBe('JMdict');
  });

  it('stages an Android SAF content:// URI, imports the staged path, then clears it', async () => {
    const stagedPath = '/data/user/0/entei/cache/staged/jmdict.zip';
    const calls = installTauri((command) => {
      if (command === 'plugin:modules|modules_android_stage_content_uri') return stagedPath;
      if (command === 'plugin:modules|yomitan_import_dictionary') return SUMMARY;
      return null;
    });

    const installed = await importDictionaryFromPath('content://com.android.providers.downloads/1');

    expect(calls).toEqual([
      {
        command: 'plugin:modules|modules_android_stage_content_uri',
        args: { uri: 'content://com.android.providers.downloads/1' },
      },
      {
        command: 'plugin:modules|yomitan_import_dictionary',
        args: { zipPath: stagedPath },
      },
      {
        command: 'plugin:modules|modules_android_clear_staged_file',
        args: { path: stagedPath },
      },
    ]);
    expect(installed.name).toBe('JMdict');
  });

  it('still clears the staged file when the import fails', async () => {
    const stagedPath = '/data/user/0/entei/cache/staged/broken.zip';
    const calls = installTauri((command) => {
      if (command === 'plugin:modules|modules_android_stage_content_uri') return stagedPath;
      if (command === 'plugin:modules|yomitan_import_dictionary') {
        throw new Error('bad archive');
      }
      return null;
    });

    await expect(
      importDictionaryFromPath('content://com.android.providers.downloads/2'),
    ).rejects.toThrow('bad archive');

    // The staged copy is cleared even though the import threw — best-effort
    // cleanup must run on the failure path too.
    expect(calls).toEqual([
      {
        command: 'plugin:modules|modules_android_stage_content_uri',
        args: { uri: 'content://com.android.providers.downloads/2' },
      },
      {
        command: 'plugin:modules|yomitan_import_dictionary',
        args: { zipPath: stagedPath },
      },
      {
        command: 'plugin:modules|modules_android_clear_staged_file',
        args: { path: stagedPath },
      },
    ]);
  });

  it('toggles and deletes by engine id', async () => {
    const calls = installTauri(() => null);

    await toggleDictionary('a1b2c3', false);
    await deleteDictionary('a1b2c3');

    expect(calls).toEqual([
      {
        command: 'plugin:modules|yomitan_toggle_dictionary',
        args: { id: 'a1b2c3', enabled: false },
      },
      { command: 'plugin:modules|yomitan_delete_dictionary', args: { id: 'a1b2c3' } },
    ]);
  });

  it('rejects outside the desktop runtime (no engine in a browser)', async () => {
    delete internals().__TAURI_INTERNALS__;
    await expect(listInstalledDictionaries()).rejects.toThrow(
      /tauri runtime unavailable/i,
    );
  });
});

describe('options.dictionaries helpers', () => {
  const list: DictionaryOptionEntry[] = [
    { ...createDictionaryOptionEntry('Dict A'), alias: 'A' },
    { ...createDictionaryOptionEntry('Dict B'), enabled: false },
  ];

  it('creates a fully-formed enabled entry', () => {
    expect(createDictionaryOptionEntry('Dict C')).toEqual({
      name: 'Dict C',
      alias: '',
      enabled: true,
      allowSecondarySearches: false,
      definitionsCollapsible: 'not-collapsible',
      partsOfSpeechFilter: true,
      useDeinflections: true,
    });
  });

  it('toggles one dictionary without touching its siblings', () => {
    const next = setDictionaryEnabled(list, 'Dict A', false);
    expect(next[0]?.enabled).toBe(false);
    expect(next[1]?.enabled).toBe(false);
    // The input list is not mutated.
    expect(list[0]?.enabled).toBe(true);
  });

  it('appends an entry for a dictionary missing from the list', () => {
    const next = setDictionaryEnabled(list, 'Dict C', true);
    expect(next).toHaveLength(3);
    expect(next[2]?.name).toBe('Dict C');
  });

  it('removes exactly one entry', () => {
    const next = removeDictionaryOption(list, 'Dict A');
    expect(next.map((entry) => entry.name)).toEqual(['Dict B']);
  });

  it('reorders by display order, keeping every entry and its flags', () => {
    // Row order IS dictionary priority, so a reorder writes this array.
    const next = orderDictionaryOptions(list, ['Dict B', 'Dict A']);
    expect(next.map((entry) => entry.name)).toEqual(['Dict B', 'Dict A']);
    expect(next[1]?.enabled).toBe(true);
    expect(next[0]?.enabled).toBe(false);
    // The input list is not mutated.
    expect(list.map((entry) => entry.name)).toEqual(['Dict A', 'Dict B']);
  });

  it('creates a disabled entry for a name with no entry yet', () => {
    const next = orderDictionaryOptions(list, ['Dict C', 'Dict A']);
    expect(next.map((entry) => entry.name)).toEqual([
      'Dict C',
      'Dict A',
      'Dict B',
    ]);
    expect(next[0]?.enabled).toBe(false);
  });
});

describe('definitionsCollapsible (the per-dictionary collapse knob)', () => {
  const list: DictionaryOptionEntry[] = [
    { ...createDictionaryOptionEntry('Dict A'), alias: 'A' },
    { ...createDictionaryOptionEntry('Dict B'), enabled: false },
  ];

  it('offers Yomitan\u2019s five values in upstream order', () => {
    // Upstream's own template order (templates-settings.html), which the
    // descriptor tree's own list does not reproduce.
    expect(
      DEFINITIONS_COLLAPSIBLE_OPTIONS.map((option) => option.value),
    ).toEqual([
      'not-collapsible',
      'collapsed',
      'expanded',
      'force-collapsed',
      'force-expanded',
    ]);
    expect(
      DEFINITIONS_COLLAPSIBLE_OPTIONS.map((option) => option.label),
    ).toEqual([
      'Not collapsible',
      'Collapsed',
      'Expanded',
      'Force collapsed',
      'Force expanded',
    ]);
  });

  it('writes one dictionary without touching its siblings', () => {
    const next = setDictionaryDefinitionsCollapsible(
      list,
      'Dict A',
      'force-collapsed',
    );
    expect(next[0]?.definitionsCollapsible).toBe('force-collapsed');
    expect(next[1]?.definitionsCollapsible).toBe('not-collapsible');
    // The input list is not mutated.
    expect(list[0]?.definitionsCollapsible).toBe('not-collapsible');
  });

  it('appends an entry for a dictionary missing from the list', () => {
    const next = setDictionaryDefinitionsCollapsible(
      list,
      'Dict C',
      'expanded',
    );
    expect(next).toHaveLength(3);
    expect(next[2]).toMatchObject({
      name: 'Dict C',
      definitionsCollapsible: 'expanded',
    });
  });

  it('ignores a value the select cannot have produced', () => {
    // Fail-closed: an unknown token must never reach the persisted tree, and the
    // list must come back unchanged rather than half-written.
    const next = setDictionaryDefinitionsCollapsible(list, 'Dict A', 'sometimes');
    expect(next).toEqual(list);
    expect(next[0]?.definitionsCollapsible).toBe('not-collapsible');
  });

  it('recognises exactly the five values', () => {
    expect(isDefinitionsCollapsible('force-expanded')).toBe(true);
    expect(isDefinitionsCollapsible('')).toBe(false);
    expect(isDefinitionsCollapsible(undefined)).toBe(false);
    expect(isDefinitionsCollapsible('COLLAPSED')).toBe(false);
  });
});
describe('frequency sorting dictionary choices', () => {
  function installed(name: string, hasFrequencyData: boolean): InstalledDictionary {
    return {
      id: name.toLowerCase(),
      name,
      version: 'rev-1',
      enabled: true,
      importedAt: new Date(0).toISOString(),
      hasFrequencyData,
    };
  }

  it('offers only dictionaries that carry frequency metadata', () => {
    const names = frequencyDictionaryNames([
      installed('JMdict', false),
      installed('JPDB Frequency', true),
      installed('KANJIDIC', false),
    ]);
    expect([...names]).toEqual(['JPDB Frequency']);
  });

  it('offers nothing when only word dictionaries are installed (Yomitan parity)', () => {
    // The row still draws its `none` option, exactly like Yomitan with no
    // frequency dictionary installed.
    expect([...frequencyDictionaryNames([installed('JMdict', false)])]).toEqual(
      [],
    );
    expect([...frequencyDictionaryNames([])]).toEqual([]);
  });
});

describe('storage measurement outside the desktop app', () => {
  it('falls back to the browser origin estimate (no engine to ask)', async () => {
    // The file-wide stub installs a Tauri runtime for the IPC tests; this one is
    // the browser path, so the runtime has to go first.
    delete internals().__TAURI_INTERNALS__;
    const estimate = vi.fn(async () => ({ usage: 2048, quota: 8192 }));
    Object.defineProperty(globalThis.navigator, 'storage', {
      value: { estimate },
      configurable: true,
    });

    await expect(readDictionaryStorageUsage()).resolves.toEqual({
      usage: 2048,
      quota: 8192,
    });
    expect(estimate).toHaveBeenCalled();
  });
});

describe('dictionary store — the lookup-side cache', () => {
  /* The cache is module state shared with the rest of the file, so each of these
     tests starts from a cold read — exactly what a fresh app start does. */
  beforeEach(() => {
    invalidateInstalledDictionaries();
  });

  function countListCalls(calls: InvokeArgs[]): number {
    return calls.filter(
      (call) => call.command === 'plugin:modules|yomitan_list_dictionaries',
    ).length;
  }

  it('answers a burst of reads with one IPC, until the window lapses', async () => {
    const calls = installTauri((command) =>
      command === 'plugin:modules|yomitan_list_dictionaries' ? [SUMMARY] : undefined,
    );
    const first = await listInstalledDictionariesCached();
    const second = await listInstalledDictionariesCached();
    expect(first.map((entry) => entry.name)).toEqual(['JMdict']);
    expect(second.map((entry) => entry.name)).toEqual(['JMdict']);
    expect(countListCalls(calls)).toBe(1);

    invalidateInstalledDictionaries();
    await listInstalledDictionariesCached();
    expect(countListCalls(calls)).toBe(2);
  });

  it('re-reads the engine after a toggle, an import or a delete', async () => {
    const calls = installTauri((command) =>
      command === 'plugin:modules|yomitan_list_dictionaries' ? [SUMMARY] : SUMMARY,
    );

    await listInstalledDictionariesCached();
    expect(countListCalls(calls)).toBe(1);

    await toggleDictionary(SUMMARY.id, false);
    await listInstalledDictionariesCached();
    expect(countListCalls(calls)).toBe(2);

    await importDictionaryFromPath('C:/dicts/jmdict.zip');
    await listInstalledDictionariesCached();
    expect(countListCalls(calls)).toBe(3);

    await deleteDictionary(SUMMARY.id);
    await listInstalledDictionariesCached();
    expect(countListCalls(calls)).toBe(4);
  });

  it('still reports an unavailable engine as a rejection, not as an empty list', async () => {
    // A browser pass has no engine: the read must fail loudly so the settings
    // page can say so, instead of drawing "no dictionaries installed".
    installTauri(() => undefined);
    invalidateInstalledDictionaries();
    await expect(listInstalledDictionariesCached()).rejects.toThrow();
  });
});

describe('dictionary store — a write during a read', () => {
  beforeEach(() => {
    invalidateInstalledDictionaries();
  });

  it('never lets a read that started before the write refill the cache', async () => {
    // Resolved by hand below: the point is to hold the read open across a write.
    let release!: (value: unknown) => void;
    const gate = new Promise<unknown>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    installTauri((command) => {
      if (command !== 'plugin:modules|yomitan_list_dictionaries') return undefined;
      reads += 1;
      // The first read is held open: the write lands while it is in flight.
      return reads === 1 ? gate : [{ ...SUMMARY, title: 'After the write' }];
    });

    const inFlight = listInstalledDictionariesCached();
    invalidateInstalledDictionaries();
    release([{ ...SUMMARY, title: 'Before the write' }]);

    /* The caller that started the read still gets ITS answer (it asked before the
       write), which is not the dictionary list the engine holds now. */
    expect((await inFlight).map((entry) => entry.name)).toEqual([
      'Before the write',
    ]);
    /* ... but the cache must hold the post-write world, not that late reply —
       otherwise the pre-write list would answer every lookup for a whole TTL
       window. */
    const cached = await listInstalledDictionariesCached();
    expect(cached.map((entry) => entry.name)).toEqual(['After the write']);
    expect(reads).toBe(2);
  });
});

/* ---------------------------------------------------------------------------
 * YOMITAN_DICTIONARIES_CHANGED_EVENT — the window event that tells mounted
 * listeners (e.g. ModuleItemManager) to re-read. Every write path in the
 * store must fire it exactly once via invalidateInstalledDictionaries().
 * ------------------------------------------------------------------------- */

/**
 * Install a minimal `window` global so `invalidateInstalledDictionaries()`
 * reaches its `window.dispatchEvent(...)` branch. Bun test runs without a DOM,
 * so without this stub the dispatch is silently skipped and the tests below
 * would trivially pass against a no-op.
 *
 * The mock's prototype is `globalThis` so `window.__TAURI_INTERNALS__` (set by
 * `installTauri`) remains visible to the tauri-bridge, which gates IPC calls
 * through it.
 */
function mockWindow(): { events: string[] } {
  const events: string[] = [];
  const listeners: Record<string, Array<(e: unknown) => void>> = {};
  Object.defineProperty(globalThis, 'window', {
    value: Object.assign(Object.create(globalThis), {
      addEventListener(type: string, fn: (e: unknown) => void) {
        (listeners[type] ??= []).push(fn);
      },
      removeEventListener(type: string, fn: (e: unknown) => void) {
        const list = listeners[type];
        if (list) {
          const idx = list.indexOf(fn);
          if (idx !== -1) list.splice(idx, 1);
        }
      },
      dispatchEvent(event: { type: string }) {
        events.push(event.type);
        for (const fn of listeners[event.type] ?? []) fn(event);
        return true;
      },
    }),
    configurable: true,
    writable: true,
  });
  return { events };
}

function restoreWindow(): void {
  delete (globalThis as Record<string, unknown>).window;
}

describe('YOMITAN_DICTIONARIES_CHANGED_EVENT dispatch', () => {
  let events: string[];

  beforeEach(() => {
    events = mockWindow().events;
  });
  afterEach(() => {
    restoreWindow();
  });

  it('fires on invalidateInstalledDictionaries', () => {
    invalidateInstalledDictionaries();
    expect(events).toEqual([YOMITAN_DICTIONARIES_CHANGED_EVENT]);
  });

  it('fires on toggleDictionary', async () => {
    installTauri(() => null);
    await toggleDictionary(SUMMARY.id, false);
    expect(events).toEqual([YOMITAN_DICTIONARIES_CHANGED_EVENT]);
  });

  it('fires on deleteDictionary', async () => {
    installTauri(() => null);
    await deleteDictionary(SUMMARY.id);
    expect(events).toEqual([YOMITAN_DICTIONARIES_CHANGED_EVENT]);
  });

  it('fires on importDictionaryFromPath', async () => {
    installTauri(() => SUMMARY);
    await importDictionaryFromPath('C:/dicts/jmdict.zip');
    expect(events).toEqual([YOMITAN_DICTIONARIES_CHANGED_EVENT]);
  });
});
