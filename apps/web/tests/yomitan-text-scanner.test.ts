/**
 * Text scanner tests — input group matching, pointer/touch/pen triggers, and scan window.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  clearScanSelection,
  getActiveButtons,
  getActiveModifiers,
  getActiveModifiersAndButtons,
  getMatchingInputGroup,
  getMatchingInputGroupFromEvent,
  initTextScanner,
  isScanPageEnabled,
  isScannableCharacter,
  isWheelScrolling,
  matchedScanLength,
  normalizeScanInputConfig,
  noteWheelScroll,
  readScanSettings,
  scanAt,
  scanWindowAt,
  selectScanWindow,
  shouldScanInput,
  YOMITAN_SCAN_RESULT_EVENT,
  type YomitanScanResultDetail,
  type ScanInputConfig,
  type ScanSettings,
} from '@/modules/yomitan/text-scanner';
import {
  readOptionPath,
  writeOptionPath,
} from '@/modules/yomitan/yomitan-preferences';
import {
  readScanInputs,
  scanInputTrigger,
  withScanInputKind,
  withScanInputTrigger,
  type ScanInputTrigger,
} from '@/components/settings/ScanningInputManager';
import { createDefaultOptions } from '@gorakudo/yomitan-headless/settings';

/** A text node stand-in: the window only ever reads `.data`. */
function textNode(data: string): Text {
  return { data } as unknown as Text;
}

const DEFAULT_INPUTS: ScanInputConfig[] = [
  normalizeScanInputConfig({
    include: 'shift',
    exclude: 'mouse0',
    types: { mouse: true, touch: false, pen: false },
    options: {
      searchTerms: true,
      searchKanji: true,
      scanOnTouchTap: false,
      scanOnTouchMove: true,
      scanOnTouchPress: false,
      scanOnTouchRelease: false,
      preventTouchScrolling: false,
      minimumTouchTime: 0,
    },
  }),
  normalizeScanInputConfig({
    include: '',
    exclude: '',
    types: { mouse: false, touch: true, pen: true },
    options: {
      searchTerms: true,
      searchKanji: false,
      scanOnTouchTap: true,
      scanOnTouchMove: false,
      scanOnTouchPress: false,
      scanOnTouchRelease: false,
      scanOnPenMove: true,
      scanOnPenPress: true,
      preventTouchScrolling: true,
      preventPenScrolling: true,
      minimumTouchTime: 150,
    },
  }),
];

const SHIFT_HOVER: ScanSettings = {
  inputs: DEFAULT_INPUTS,
  modifierKey: 'shift',
  middleMouse: false,
  delay: 0,
  length: 16,
  matchTypePrefix: false,
  scanResolution: 'character',
  scanWithoutMousemove: false,
  selectText: false,
  layoutAwareScan: false,
  deepContentScan: false,
  enableOnSearchPage: true,
};

const RESTING = {
  shiftKey: false,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  buttons: 0,
};

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  document.body.replaceChildren();
  document.getSelection()?.removeAllRanges();
});

describe('Modifier and Button extraction (Yomitan document-util parity)', () => {
  it('extracts active modifier keys in Yomitan order', () => {
    expect(
      getActiveModifiers({
        altKey: true,
        ctrlKey: true,
        metaKey: true,
        shiftKey: true,
      }),
    ).toEqual(['alt', 'ctrl', 'meta', 'shift']);
    expect(getActiveModifiers({ shiftKey: true, key: 'Shift', code: 'ShiftLeft' })).toEqual([
      'shift',
    ]);
  });

  it('extracts mouse button tokens mouse0..mouse5 from bitmask', () => {
    expect(getActiveButtons(0)).toEqual([]);
    expect(getActiveButtons(1)).toEqual(['mouse0']);
    expect(getActiveButtons(2)).toEqual(['mouse1']);
    expect(getActiveButtons(4)).toEqual(['mouse2']);
    expect(getActiveButtons(5)).toEqual(['mouse0', 'mouse2']);
    expect(getActiveButtons(63)).toEqual(['mouse0', 'mouse1', 'mouse2', 'mouse3', 'mouse4', 'mouse5']);
  });

  it('combines modifiers and buttons in getActiveModifiersAndButtons', () => {
    expect(
      getActiveModifiersAndButtons({
        shiftKey: true,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        buttons: 5,
      }),
    ).toEqual(['shift', 'mouse0', 'mouse2']);
  });
});

describe('getMatchingInputGroup — Yomitan input card matching', () => {
  it('matches required include tokens and rejects excluded tokens', () => {
    // Mouse card requires shift and excludes mouse0
    const m1 = getMatchingInputGroup(DEFAULT_INPUTS, 'mouse', 'mouseMove', ['shift'], ['shift']);
    expect(m1?.input.types.mouse).toBe(true);
    expect(m1?.passive).toBe(false);

    // Missing shift -> no explicit mouse match, and fallback is touch/pen only
    const m2 = getMatchingInputGroup(DEFAULT_INPUTS, 'mouse', 'mouseMove', [], []);
    expect(m2).toBeNull();

    // Shift + mouse0 -> excluded by exclude: ['mouse0']
    const m3 = getMatchingInputGroup(
      DEFAULT_INPUTS,
      'mouse',
      'mouseMove',
      ['shift', 'mouse0'],
      ['shift'],
    );
    expect(m3).toBeNull();
  });

  it('uses empty-include cards as passive fallback when no explicit card matches', () => {
    const t1 = getMatchingInputGroup(DEFAULT_INPUTS, 'touch', 'touchStart', [], []);
    expect(t1).not.toBeNull();
    expect(t1?.passive).toBe(true);
    expect(t1?.input.types.touch).toBe(true);
    expect(t1?.input.minimumTouchTime).toBe(150);
  });

  it('prefers explicit match over empty-include fallback card', () => {
    const inputs: ScanInputConfig[] = [
      normalizeScanInputConfig({
        include: '',
        exclude: '',
        types: { mouse: true, touch: true, pen: true },
        options: { searchKanji: false },
      }),
      normalizeScanInputConfig({
        include: 'ctrl',
        exclude: '',
        types: { mouse: true, touch: false, pen: false },
        options: { searchKanji: true },
      }),
    ];
    const passive = getMatchingInputGroup(inputs, 'mouse', 'mouseMove', [], []);
    expect(passive?.passive).toBe(true);
    expect(passive?.input.searchKanji).toBe(false);

    const explicit = getMatchingInputGroup(inputs, 'mouse', 'mouseMove', ['ctrl'], ['ctrl']);
    expect(explicit?.passive).toBe(false);
    expect(explicit?.input.searchKanji).toBe(true);
  });

  it('resolves pointer type from event in getMatchingInputGroupFromEvent', () => {
    const match = getMatchingInputGroupFromEvent(
      DEFAULT_INPUTS,
      'pen',
      'pointerDown',
      { buttons: 0, shiftKey: false },
    );
    expect(match?.pointerType).toBe('pen');
    expect(match?.eventType).toBe('pointerDown');
    expect(match?.input.scanOnPenPress).toBe(true);
    expect(match?.input.preventPenScrolling).toBe(true);
  });
});

describe('shouldScanInput — legacy modifier gate compatibility', () => {
  it('scans only while the chosen modifier is held', () => {
    expect(shouldScanInput({ ...RESTING, shiftKey: true }, SHIFT_HOVER)).toBe(true);
    expect(shouldScanInput(RESTING, SHIFT_HOVER)).toBe(false);
    expect(shouldScanInput({ ...RESTING, ctrlKey: true }, SHIFT_HOVER)).toBe(false);
  });

  it('scans on plain hover when the modifier is none', () => {
    const none: ScanSettings = { ...SHIFT_HOVER, modifierKey: 'none' };
    expect(shouldScanInput(RESTING, none)).toBe(true);
  });

  it('never scans during a primary-button drag unless explicitly allowed', () => {
    expect(
      shouldScanInput({ ...RESTING, shiftKey: true, buttons: 1 }, SHIFT_HOVER),
    ).toBe(false);
  });

  it('skips a held middle button until the option allows it', () => {
    const held = { ...RESTING, shiftKey: true, buttons: 4 };
    expect(shouldScanInput(held, SHIFT_HOVER)).toBe(false);
    expect(shouldScanInput(held, { ...SHIFT_HOVER, middleMouse: true })).toBe(true);
  });
});

describe('matchedScanLength — how much of the window is actually the word', () => {
  it('takes the translator’s own matched length, not the window that was read', () => {
    /* The window is 「学習法だと思う。」; the lookup matched 「学習法」. */
    expect(matchedScanLength(3, 9, true)).toBe(3);
  });

  it('never runs past the window it was measured in', () => {
    expect(matchedScanLength(12, 4, true)).toBe(4);
  });

  it('lights one character for a kanji hit, which reports no length of its own', () => {
    expect(matchedScanLength(0, 10, true)).toBe(1);
    expect(matchedScanLength(Number.NaN, 10, true)).toBe(1);
  });

  it('lights nothing for a miss, or for an empty window', () => {
    expect(matchedScanLength(3, 10, false)).toBe(0);
    expect(matchedScanLength(0, 0, true)).toBe(0);
  });
});

describe('selectScanWindow / clearScanSelection — the scanner’s own highlight', () => {
  /** A live text node to highlight inside. */
  function mountText(data: string): Text {
    const node = document.createTextNode(data);
    document.body.append(node);
    return node;
  }

  it('selects the matched word and drops the rest of the window', () => {
    const node = mountText('学習法だと思う。');
    selectScanWindow(node, 0, 3);
    expect(document.getSelection()?.toString()).toBe('学習法');
  });

  it('clamps an end offset to the node it belongs to', () => {
    const node = mountText('猫');
    selectScanWindow(node, 0, 99);
    expect(document.getSelection()?.toString()).toBe('猫');
  });

  it('takes its own highlight away again', () => {
    const node = mountText('学習法だと思う。');
    selectScanWindow(node, 0, 3);
    clearScanSelection();
    expect(document.getSelection()?.toString()).toBe('');
  });

  it('leaves a selection the user made by hand alone', () => {
    const node = mountText('学習法だと思う。');
    selectScanWindow(node, 0, 3);
    /* The user then drags their own selection over the line: that one is not the
       scanner's to remove. */
    const own = document.createRange();
    own.selectNodeContents(node);
    document.getSelection()?.removeAllRanges();
    document.getSelection()?.addRange(own);

    clearScanSelection();
    expect(document.getSelection()?.toString()).toBe('学習法だと思う。');
  });
});

describe('scanWindowAt — how much text is taken', () => {
  it('takes up to the scan length from the caret', () => {
    const windowed = scanWindowAt(textNode('食べる猫'), 0, 2);
    expect(windowed?.text).toBe('食べ');
    expect(windowed?.offset).toBe(0);
  });

  it('starts at the caret, not at the node start', () => {
    const windowed = scanWindowAt(textNode('これは食べる'), 3, 16);
    expect(windowed?.text).toBe('食べる');
    expect(windowed?.offset).toBe(3);
  });

  it('stops at the first character a dictionary cannot be asked about', () => {
    expect(scanWindowAt(textNode('食べる (taberu)'), 0, 16)?.text).toBe('食べる');
    expect(scanWindowAt(textNode('Hello'), 0, 16)).toBeNull();
  });

  it('refuses a caret with no scannable text ahead of it', () => {
    expect(scanWindowAt(textNode('猫'), 1, 16)).toBeNull();
    expect(scanWindowAt(textNode('猫'), 99, 16)).toBeNull();
  });

  it('counts a surrogate pair as one character of the window', () => {
    expect(scanWindowAt(textNode('𠮟る'), 0, 1)?.text).toBe('𠮟');
  });

  it('recognises the characters a Japanese lookup needs', () => {
    expect(isScannableCharacter('食')).toBe(true);
    expect(isScannableCharacter('ー')).toBe(true);
    expect(isScannableCharacter('々')).toBe(true);
    expect(isScannableCharacter('ｶ')).toBe(true);
    expect(isScannableCharacter('A')).toBe(false);
    expect(isScannableCharacter(' ')).toBe(false);
    expect(isScannableCharacter('。')).toBe(false);
  });
});

describe('readScanSettings — persisted scanning values and inputs', () => {
  it('reads the shipped defaults and input cards', () => {
    const settings = readScanSettings(createDefaultOptions());
    expect(settings.modifierKey).toBe('shift');
    expect(settings.middleMouse).toBe(false);
    expect(settings.length).toBe(16);
    expect(settings.inputs.length).toBe(2);
    expect(settings.inputs[0]?.types.mouse).toBe(true);
    expect(settings.inputs[0]?.searchTerms).toBe(true);
    expect(settings.inputs[0]?.searchKanji).toBe(true);
    // Upstream defaults this on, so an absent value must not silently disable it.
    expect(settings.enableOnSearchPage).toBe(true);
  });

  it('falls back to the host’s own two cards when the tree carries none', () => {
    const empty = writeOptionPath(createDefaultOptions(), 'scanning.inputs', []);
    const settings = readScanSettings(empty);

    expect(settings.inputs).toHaveLength(2);
    expect(settings.inputs[0]?.include).toEqual(['shift']);
    expect(settings.inputs[0]?.exclude).toEqual(['mouse0']);
    expect(settings.inputs[0]?.types.mouse).toBe(true);
    expect(settings.inputs[1]?.include).toEqual([]);
    expect(settings.inputs[1]?.types.touch).toBe(true);
    expect(settings.inputs[1]?.scanOnTouchRelease).toBe(true);
    // The touch card waits out a scroll gesture before it scans.
    expect(settings.inputs[1]?.minimumTouchTime).toBe(180);
  });

  it('follows the modifier knob without destroying other input cards', () => {
    const base = createDefaultOptions();
    const customInputs = [
      ...readScanInputs(base),
      {
        include: 'alt mouse2',
        exclude: 'mouse0',
        types: { mouse: true, touch: false, pen: false },
        options: {
          showAdvanced: false,
          searchTerms: true,
          searchKanji: false,
          scanOnTouchTap: false,
          scanOnTouchMove: false,
          scanOnTouchPress: true,
          scanOnTouchRelease: false,
          scanOnPenMove: false,
          scanOnPenHover: false,
          scanOnPenReleaseHover: false,
          scanOnPenPress: false,
          scanOnPenRelease: false,
          preventTouchScrolling: false,
          preventPenScrolling: false,
          minimumTouchTime: 0,
        },
      },
    ];
    const withCustom = writeOptionPath(base, 'scanning.inputs', customInputs);
    const next = writeOptionPath(withCustom, 'scanning.modifierKey', 'ctrl');
    expect(readScanSettings(next).modifierKey).toBe('ctrl');

    const rawInputs = readOptionPath(next, 'scanning.inputs') as {
      include: string;
      exclude: string;
    }[];
    expect(rawInputs).toHaveLength(3);
    expect(rawInputs[0]?.include).toBe('ctrl');
    // Custom third card remains intact!
    expect(rawInputs[2]?.include).toBe('alt mouse2');
    expect(rawInputs[2]?.exclude).toBe('mouse0');
  });

  it('adds and removes the middle-mouse trigger non-destructively', () => {
    const on = writeOptionPath(
      createDefaultOptions(),
      'scanning.middleMouse',
      true,
    );
    expect(readOptionPath(on, 'scanning.modifierKey')).toBe('shift');
    expect(readScanSettings(on).middleMouse).toBe(true);
    const inputsOn = readOptionPath(on, 'scanning.inputs') as {
      include: string;
      exclude: string;
    }[];
    expect(inputsOn[0]?.include).toBe('shift mouse2');
    expect(inputsOn[0]?.exclude).toBe('mouse0');
    expect(inputsOn).toHaveLength(2);

    const off = writeOptionPath(on, 'scanning.middleMouse', false);
    expect(readScanSettings(off).middleMouse).toBe(false);
    const inputsOff = readOptionPath(off, 'scanning.inputs') as {
      include: string;
      exclude: string;
    }[];
    expect(inputsOff[0]?.include).toBe('shift');
    expect(inputsOff[0]?.exclude).toBe('mouse0');
  });
});

describe('isScanPageEnabled — scanning.enableOnSearchPage per page', () => {
  it('scans every page except the search page when the knob is on', () => {
    expect(isScanPageEnabled(SHIFT_HOVER, 'home')).toBe(true);
    expect(isScanPageEnabled(SHIFT_HOVER, undefined)).toBe(true);
    expect(isScanPageEnabled(SHIFT_HOVER, 'search')).toBe(true);
  });

  it('skips only the search page when the knob is off', () => {
    const off: ScanSettings = { ...SHIFT_HOVER, enableOnSearchPage: false };
    expect(isScanPageEnabled(off, 'search')).toBe(false);
    // The rest of the app is untouched by a search-page-only switch.
    expect(isScanPageEnabled(off, 'player')).toBe(true);
    expect(isScanPageEnabled(off, undefined)).toBe(true);
  });

  it('reads the knob off the persisted tree', () => {
    const off = writeOptionPath(
      createDefaultOptions(),
      'scanning.enableOnSearchPage',
      false,
    );
    expect(readScanSettings(off).enableOnSearchPage).toBe(false);
    expect(isScanPageEnabled(readScanSettings(off), 'search')).toBe(false);
    expect(isScanPageEnabled(readScanSettings(createDefaultOptions()), 'search')).toBe(
      true,
    );
  });
});

describe('wheel guard — a scroll is not a pointer move', () => {
  it('treats the pointer as scrolling during the gesture and its tail', () => {
    expect(isWheelScrolling()).toBe(false);
    noteWheelScroll();
    expect(isWheelScrolling()).toBe(true);
    // The tail is bounded, so a scan works again once the scrolling stops —
    // asserted against an explicit clock rather than by waiting it out.
    expect(isWheelScrolling(Date.now() + 60_000)).toBe(false);
  });

  it('re-arms on every wheel event, so a long gesture stays guarded', () => {
    noteWheelScroll();
    const duringFirst = Date.now();
    noteWheelScroll();
    expect(isWheelScrolling(duringFirst + 100)).toBe(true);
  });
});

describe('Settings UI trigger round-trip across Mouse / Touch / Pen', () => {
  const ALL_TRIGGERS: ScanInputTrigger[] = ['tap', 'press', 'release', 'move'];

  it('round-trips all 4 Scan on choices for Mouse without corrupting other cards', () => {
    const base = createDefaultOptions();
    const initialInputs = readScanInputs(base);
    for (const trig of ALL_TRIGGERS) {
      const mouseCard = withScanInputTrigger(initialInputs[0]!, trig);
      const next = writeOptionPath(base, 'scanning.inputs', [mouseCard, initialInputs[1]!]);
      const readBack = readScanInputs(next);
      expect(scanInputTrigger(readBack[0]!)).toBe(trig);
      expect(readBack).toHaveLength(2);
    }
  });

  it('round-trips all 4 Scan on choices for Touch and Pen', () => {
    const base = createDefaultOptions();
    for (const kind of ['touch', 'pen'] as const) {
      let card = withScanInputKind(readScanInputs(base)[0]!, kind);
      for (const trig of ALL_TRIGGERS) {
        card = withScanInputTrigger(card, trig);
        expect(scanInputTrigger(card)).toBe(trig);
      }
    }
  });
});

describe('readScanSettings — the behaviour knobs', () => {
  it('reads the match type, resolution and highlight flags', () => {
    const base = createDefaultOptions();
    expect(readScanSettings(base).matchTypePrefix).toBe(false);
    expect(readScanSettings(base).scanResolution).toBe('character');
    expect(readScanSettings(base).selectText).toBe(true);
    expect(readScanSettings(base).layoutAwareScan).toBe(true);
    expect(readScanSettings(base).scanWithoutMousemove).toBe(true);
    expect(readScanSettings(base).deepContentScan).toBe(false);

    const changed = writeOptionPath(
      writeOptionPath(
        writeOptionPath(base, 'scanning.matchTypePrefix', true),
        'scanning.scanResolution',
        'word',
      ),
      'scanning.selectText',
      false,
    );
    const settings = readScanSettings(changed);
    expect(settings.matchTypePrefix).toBe(true);
    expect(settings.scanResolution).toBe('word');
    expect(settings.selectText).toBe(false);
  });

  it('follows the deep content scan the settings page now offers', () => {
    const base = createDefaultOptions();
    const deep = writeOptionPath(base, 'scanning.deepDomScan', true);
    expect(readScanSettings(deep).deepContentScan).toBe(true);
  });
});

describe('scanAt — the published scan result covers a miss too', () => {
  /** A document whose only text is `text`, with the caret at its start. */
  function installTextUnderPointer(text: string): void {
    const node = document.createTextNode(text);
    document.body.replaceChildren(node);
    // Stubbed through a cast: `caretRangeFromPoint` is the deprecated API the scanner
    // itself reads, so the stub is written the same way the cleanup at the end of the
    // test unsets it.
    (document as unknown as Record<string, unknown>).caretRangeFromPoint = () => {
      const range = document.createRange();
      range.setStart(node, 0);
      range.collapse(true);
      return range;
    };
  }

  /** The engine a browser really has: no dictionaries, so a scan misses. */
  function installEmptyEngine(): void {
    (globalThis as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      invoke: async () => [],
    };
  }

  it('announces a miss, which is what drives the popup auto-hide', async () => {
    installEmptyEngine();
    installTextUnderPointer('無縁');
    const published: YomitanScanResultDetail[] = [];
    const onScanResult = (event: Event): void => {
      published.push((event as CustomEvent<YomitanScanResultDetail>).detail);
    };
    window.addEventListener(YOMITAN_SCAN_RESULT_EVENT, onScanResult);
    let detail: YomitanScanResultDetail | null = null;
    try {
      detail = await scanAt(2, 2, { ...SHIFT_HOVER, layoutAwareScan: false });
    } finally {
      window.removeEventListener(YOMITAN_SCAN_RESULT_EVENT, onScanResult);
      delete (globalThis as unknown as Record<string, unknown>)
        .__TAURI_INTERNALS__;
      (document as unknown as Record<string, unknown>).caretRangeFromPoint =
        undefined;
    }

    expect(detail).not.toBeNull();
    /* A miss: nothing matched, so nothing to light up or to draw. */
    expect(detail?.matchLength).toBe(0);
    expect(detail?.terms).toEqual([]);
    /* …and it is still published: this event is the only thing that tells the
       floating popup the word it was showing is no longer being read. */
    expect(published).toHaveLength(1);
    expect(published[0]?.text).toBe('無縁');
  });
});

/* ---------------------------------------------------------------------------
 * Touch scan DOM integration — real-device parity for MuMuPlayer / Android WebView
 * ------------------------------------------------------------------------- */

describe('Touch scan DOM integration', () => {
  /** Monotonic mock clock — starts from real time to invalidate any prior cache. */
  let mockBase = Date.now();
  let mockTime: number;
  const realDateNow = Date.now;
  let disposeScanner: (() => void) | undefined;

  /** Write a single touch-only input card to localStorage so readScanSettings picks it up. */
  function installTouchInput(overrides: Record<string, unknown>): void {
    const rawInput = {
      include: '',
      exclude: '',
      types: { mouse: false, touch: true, pen: false },
      options: {
        searchTerms: true,
        searchKanji: false,
        scanOnTouchTap: false,
        scanOnTouchMove: false,
        scanOnTouchPress: false,
        scanOnTouchRelease: false,
        preventTouchScrolling: false,
        minimumTouchTime: 0,
        ...overrides,
      },
    };
    const opts = writeOptionPath(
      writeOptionPath(createDefaultOptions(), 'scanning.inputs', [rawInput]),
      'scanning.layoutAwareScan',
      false,
    );
    localStorage.setItem('entei.yomitan.options.v1', JSON.stringify(opts));
  }

  /** Mount a text node and mock caretRangeFromPoint so scans find Japanese text. */
  function installTextAtPoint(text: string): Text {
    const node = document.createTextNode(text);
    document.body.replaceChildren(node);
    (document as unknown as Record<string, unknown>).caretRangeFromPoint = () => {
      const range = document.createRange();
      range.setStart(node, 0);
      range.collapse(true);
      return range;
    };
    (document as unknown as Record<string, unknown>).elementFromPoint = () => node.parentElement;
    return node;
  }

  /** Mount an empty body and make caretRangeFromPoint return null (non-text area). */
  function installNonTextPoint(): void {
    document.body.replaceChildren();
    (document as unknown as Record<string, unknown>).caretRangeFromPoint = () => null;
  }

  function startScanner(): void {
    disposeScanner = initTextScanner();
  }

  function touchPointer(type: string, x = 100, y = 100, extra: Record<string, unknown> = {}): PointerEvent {
    return new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      isPrimary: true,
      pointerType: 'touch',
      pointerId: 1,
      clientX: x,
      clientY: y,
      ...extra,
    }) as PointerEvent;
  }

  function touchMoveEvent(x: number, y: number): TouchEvent {
    const event = new Event('touchmove', { bubbles: true, cancelable: true }) as TouchEvent;
    Object.defineProperty(event, 'touches', {
      value: [{ clientX: x, clientY: y, identifier: 1 }],
    });
    return event;
  }

  /** Start listening for a scan result BEFORE dispatching events. */
  function listenForScanResult(timeoutMs = 800): {
    promise: Promise<YomitanScanResultDetail | null>;
    cleanup: () => void;
  } {
    let timer: ReturnType<typeof setTimeout>;
    let handler: (event: Event) => void;
    const promise = new Promise<YomitanScanResultDetail | null>((resolve) => {
      timer = setTimeout(() => {
        window.removeEventListener(YOMITAN_SCAN_RESULT_EVENT, handler);
        resolve(null);
      }, timeoutMs);
      handler = (event: Event): void => {
        clearTimeout(timer);
        window.removeEventListener(YOMITAN_SCAN_RESULT_EVENT, handler);
        resolve((event as CustomEvent<YomitanScanResultDetail>).detail);
      };
      window.addEventListener(YOMITAN_SCAN_RESULT_EVENT, handler);
    });
    return {
      promise,
      cleanup: () => {
        clearTimeout(timer);
        window.removeEventListener(YOMITAN_SCAN_RESULT_EVENT, handler);
      },
    };
  }

  /** Dispatch a click and return true if the scanner suppressed it (preventDefault called). */
  function isClickSuppressed(target: Element): boolean {
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  }

  beforeEach(() => {
    localStorage.clear();
    mockBase += 100_000; // monotonic: invalidates snapshotCache from prior test
    mockTime = mockBase;
    Date.now = () => mockTime;
    (globalThis as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      invoke: async () => [],
    };
  });

  afterEach(() => {
    disposeScanner?.();
    disposeScanner = undefined;
    Date.now = realDateNow;
    delete (globalThis as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    (document as unknown as Record<string, unknown>).caretRangeFromPoint = undefined;
    (document as unknown as Record<string, unknown>).elementFromPoint = undefined;
    document.body.replaceChildren();
    document.getSelection()?.removeAllRanges();
  });

  it('1. Tap mode: 50ms quick tap fires scan even with minimumTouchTime: 180', async () => {
    installTouchInput({ scanOnTouchTap: true, minimumTouchTime: 180 });
    installTextAtPoint('タップ');
    startScanner();

    const { promise, cleanup } = listenForScanResult();
    document.dispatchEvent(touchPointer('pointerdown'));
    mockTime += 50; // advance clock 50ms
    document.dispatchEvent(touchPointer('pointerup'));

    const result = await promise;
    cleanup();
    expect(result).not.toBeNull();
    expect(result?.text).toBe('タップ');
  });

  it('2a. Tap mode: 5px finger tremor does not cancel the tap', async () => {
    installTouchInput({ scanOnTouchTap: true, minimumTouchTime: 180 });
    installTextAtPoint('ブレ');
    startScanner();

    const { promise, cleanup } = listenForScanResult();
    document.dispatchEvent(touchPointer('pointerdown', 100, 100));
    // 5px move — within 10px tolerance
    document.dispatchEvent(touchPointer('pointermove', 103, 104));
    mockTime += 60;
    document.dispatchEvent(touchPointer('pointerup', 103, 104));

    const result = await promise;
    cleanup();
    expect(result).not.toBeNull();
    expect(result?.text).toBe('ブレ');
  });

  it('2b. Tap mode: 25px scroll movement cancels the tap', async () => {
    installTouchInput({ scanOnTouchTap: true, minimumTouchTime: 180 });
    installTextAtPoint('スクロール');
    startScanner();

    const { promise, cleanup } = listenForScanResult();
    document.dispatchEvent(touchPointer('pointerdown', 100, 100));
    // 25px move — beyond 10px tolerance
    document.dispatchEvent(touchPointer('pointermove', 115, 120));
    mockTime += 60;
    document.dispatchEvent(touchPointer('pointerup', 115, 120));

    const result = await promise;
    cleanup();
    expect(result).toBeNull();
  });

  it('3. Release mode: 50ms short tap blocked, 300ms long-press fires and suppresses click', async () => {
    installTouchInput({ scanOnTouchRelease: true, minimumTouchTime: 180 });
    installTextAtPoint('リリース');
    // Mount a post-card-like wrapper to test click suppression
    const wrapper = document.createElement('div');
    wrapper.className = 'entei-timeline-post-open';
    wrapper.appendChild(document.body.firstChild!);
    document.body.replaceChildren(wrapper);
    // Re-install caretRangeFromPoint after DOM change
    const node = wrapper.firstChild as Text;
    (document as unknown as Record<string, unknown>).caretRangeFromPoint = () => {
      const range = document.createRange();
      range.setStart(node, 0);
      range.collapse(true);
      return range;
    };
    (document as unknown as Record<string, unknown>).elementFromPoint = () => wrapper;
    startScanner();

    // 50ms tap: release trigger must NOT fire
    const shortListen = listenForScanResult();
    wrapper.dispatchEvent(touchPointer('pointerdown'));
    mockTime += 50;
    wrapper.dispatchEvent(touchPointer('pointerup'));
    const shortResult = await shortListen.promise;
    shortListen.cleanup();
    expect(shortResult).toBeNull(); // blocked by minimumTouchTime

    // Also: click should NOT be suppressed for the short tap
    expect(isClickSuppressed(wrapper)).toBe(false);

    // Advance time to invalidate lastKey debounce
    mockTime += 2000;

    // 300ms long-press: release trigger MUST fire
    const longListen = listenForScanResult();
    wrapper.dispatchEvent(touchPointer('pointerdown'));
    mockTime += 300;
    wrapper.dispatchEvent(touchPointer('pointerup'));
    const longResult = await longListen.promise;
    longListen.cleanup();
    expect(longResult).not.toBeNull();
    expect(longResult?.text).toBe('リリース');

    // Click on the post card must be suppressed after the scan
    expect(isClickSuppressed(wrapper)).toBe(true);
  });

  it('4. Press mode: pointerdown fires scan immediately and suppresses subsequent click', async () => {
    installTouchInput({ scanOnTouchPress: true, preventTouchScrolling: true });
    installTextAtPoint('プレス');
    const wrapper = document.createElement('div');
    wrapper.className = 'entei-timeline-post-open';
    wrapper.appendChild(document.body.firstChild!);
    document.body.replaceChildren(wrapper);
    const node = wrapper.firstChild as Text;
    (document as unknown as Record<string, unknown>).caretRangeFromPoint = () => {
      const range = document.createRange();
      range.setStart(node, 0);
      range.collapse(true);
      return range;
    };
    (document as unknown as Record<string, unknown>).elementFromPoint = () => wrapper;
    startScanner();

    const { promise, cleanup } = listenForScanResult();
    wrapper.dispatchEvent(touchPointer('pointerdown'));
    const result = await promise;
    cleanup();
    expect(result).not.toBeNull();
    expect(result?.text).toBe('プレス');

    // Click must be suppressed after press scan
    expect(isClickSuppressed(wrapper)).toBe(true);
  });

  it('5a. Move mode (Press off): cancelable:false pointermove still fires scan', async () => {
    installTouchInput({ scanOnTouchMove: true, preventTouchScrolling: true });
    installTextAtPoint('ムーブ');
    startScanner();

    const { promise, cleanup } = listenForScanResult();
    document.dispatchEvent(touchPointer('pointerdown', 100, 100));
    // pointermove with cancelable: false (real browser behaviour)
    const moveEvent = new PointerEvent('pointermove', {
      bubbles: true,
      cancelable: false,
      isPrimary: true,
      pointerType: 'touch',
      pointerId: 1,
      clientX: 120,
      clientY: 100,
    }) as PointerEvent;
    document.dispatchEvent(moveEvent);

    const result = await promise;
    cleanup();
    expect(result).not.toBeNull();
    expect(result?.text).toBe('ムーブ');
  });

  it('5b. Move mode: non-text start does not preventScroll (touchmove not prevented)', () => {
    installTouchInput({ scanOnTouchMove: true, preventTouchScrolling: true });
    installNonTextPoint();
    startScanner();

    document.dispatchEvent(touchPointer('pointerdown', 100, 100));
    // touchmove: preventScroll should NOT be set, so preventDefault must NOT be called
    const tEvent = touchMoveEvent(120, 100);
    const notPrevented = document.dispatchEvent(tEvent);
    expect(notPrevented).toBe(true); // true = NOT prevented = scroll allowed
  });

  it('6. UI button protection: tap on <button> does not suppress click', async () => {
    installTouchInput({ scanOnTouchPress: true, preventTouchScrolling: true });
    const btn = document.createElement('button');
    btn.textContent = '押す';
    document.body.replaceChildren(btn);
    // Mock caretRangeFromPoint to find text inside button (simulating text scan)
    const node = btn.firstChild as Text;
    (document as unknown as Record<string, unknown>).caretRangeFromPoint = () => {
      const range = document.createRange();
      range.setStart(node, 0);
      range.collapse(true);
      return range;
    };
    (document as unknown as Record<string, unknown>).elementFromPoint = () => btn;
    startScanner();

    // Tap on the button
    const { promise, cleanup } = listenForScanResult();
    const downEvent = touchPointer('pointerdown');
    Object.defineProperty(downEvent, 'target', { value: btn });
    document.dispatchEvent(downEvent);
    await promise;
    cleanup();

    // Scan may or may not fire (button text is scannable), but click must NOT be suppressed
    expect(isClickSuppressed(btn)).toBe(false);
  });

  it('7. Release mode: contextmenu fired during long-press is suppressed', async () => {
    installTouchInput({ scanOnTouchRelease: true, minimumTouchTime: 180 });
    installTextAtPoint('リリース');
    const wrapper = document.createElement('div');
    wrapper.className = 'entei-timeline-post-open';
    wrapper.appendChild(document.body.firstChild!);
    document.body.replaceChildren(wrapper);
    const node = wrapper.firstChild as Text;
    (document as unknown as Record<string, unknown>).caretRangeFromPoint = () => {
      const range = document.createRange();
      range.setStart(node, 0);
      range.collapse(true);
      return range;
    };
    (document as unknown as Record<string, unknown>).elementFromPoint = () => wrapper;
    startScanner();

    // Simulate finger-down then contextmenu (long-press fires before finger-up)
    wrapper.dispatchEvent(touchPointer('pointerdown'));
    mockTime += 100; // still holding

    // contextmenu fires while finger is still down (Android long-press)
    const ctxEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    wrapper.dispatchEvent(ctxEvent);
    expect(ctxEvent.defaultPrevented).toBe(true);

    // Cleanup
    wrapper.dispatchEvent(touchPointer('pointerup'));
  });

  it('8. Click suppression expires after 600ms timeout — later click passes through', async () => {
    installTouchInput({ scanOnTouchPress: true, preventTouchScrolling: true });
    installTextAtPoint('タイムアウト');
    const wrapper = document.createElement('div');
    wrapper.className = 'entei-timeline-post-open';
    wrapper.appendChild(document.body.firstChild!);
    document.body.replaceChildren(wrapper);
    const node = wrapper.firstChild as Text;
    (document as unknown as Record<string, unknown>).caretRangeFromPoint = () => {
      const range = document.createRange();
      range.setStart(node, 0);
      range.collapse(true);
      return range;
    };
    (document as unknown as Record<string, unknown>).elementFromPoint = () => wrapper;
    startScanner();

    wrapper.dispatchEvent(touchPointer('pointerdown'));
    const { promise, cleanup } = listenForScanResult();
    // await the scan so it actually fires and arms suppression
    await promise;
    cleanup();

    // Advance mock clock past the 600ms suppression window
    mockTime += 700;

    // Wait for the real setTimeout(600ms) to expire
    await new Promise((r) => setTimeout(r, 650));

    // Click now — suppression should have expired
    expect(isClickSuppressed(wrapper)).toBe(false);
  });
});
