/**
 * Title bar DOM binding — the double-registration contract.
 * ---------------------------------------------------------------------------
 * `TitleBar.astro` ships its behaviours as bundled (deferred) module scripts,
 * so on the FIRST load two things are true at once:
 *
 *   - `document.readyState` is already `interactive`, so the script's
 *     `readyState` branch calls `init()` immediately;
 *   - the ClientRouter fires `astro:page-load` for the initial load too.
 *
 * Before the element-side guard existed that meant two click listeners on the
 * same button. Measured effect:
 *
 *   - the /settings/ toggle dispatched `entei:settings-sidebar-toggle` twice per
 *     click and the two dispatches cancelled the sidebar toggle out;
 *   - ← / → got two listeners too, and two listeners can step the history
 *     TWICE per click: both handlers close over the same cursor, so the second
 *     one reads the value the first already advanced and `next !== cursor`
 *     still holds (index 2, max 2 → `(2,2) → back → (1,2)`, then
 *     `(1,2) → back → (0,2)`: `history.back()` runs twice). Only the edges
 *     bail (`index === 0` for back, `index === max` for forward), so a single
 *     click could skip one reachable history entry. That is why the listener
 *     COUNT is asserted below, not just the call count.
 *
 * These are real DOM-level tests (jsdom is the suite environment) on the real
 * controller the component calls — not a copy of its logic.
 */
import { beforeEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  HISTORY_BOUND_FLAG,
  HISTORY_CHANGED_EVENT,
  SETTINGS_SIDEBAR_TOGGLE_EVENT,
  bindClickOnce,
  bindHistoryChanged,
  bindSettingsSidebarToggle,
  createTitlebarHistoryController,
} from '../src/features/window/titlebar-binding';
import { HISTORY_INDEX_KEY, stepHistory } from '../src/features/window/titlebar-history';

interface FakeHistory {
  calls: string[];
  history: {
    state: unknown;
    back(): void;
    forward(): void;
    replaceState(state: unknown, unused: string): void;
  };
}

/** A `History` recorder — only the four members the controller touches. */
function createFakeHistory(index: number | null): FakeHistory {
  const calls: string[] = [];
  const history: FakeHistory['history'] = {
    state:
      index === null ? null : { [HISTORY_INDEX_KEY]: index, scrollX: 0 },
    back() {
      calls.push('back');
    },
    forward() {
      calls.push('forward');
    },
    replaceState(state: unknown, _unused: string) {
      history.state = state;
    },
  };
  return { history, calls };
}

function mountHistoryButtons(): {
  back: HTMLButtonElement;
  forward: HTMLButtonElement;
} {
  const back = document.createElement('button');
  back.dataset.enteiHistory = 'back';
  const forward = document.createElement('button');
  forward.dataset.enteiHistory = 'forward';
  document.body.append(back, forward);
  return { back, forward };
}

function mountSettingsToggle(): HTMLButtonElement {
  const toggle = document.createElement('button');
  toggle.dataset.enteiSettingsSidebarToggle = '';
  document.body.append(toggle);
  return toggle;
}

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('bindClickOnce', () => {
  it('installs the listener once however many times it is called', () => {
    const el = document.createElement('button');
    let clicks = 0;
    const handler = (): void => {
      clicks += 1;
    };

    expect(bindClickOnce(el, HISTORY_BOUND_FLAG, handler)).toBe(true);
    expect(bindClickOnce(el, HISTORY_BOUND_FLAG, handler)).toBe(false);
    expect(bindClickOnce(el, HISTORY_BOUND_FLAG, handler)).toBe(false);

    el.click();
    expect(clicks).toBe(1);
    expect(el.dataset[HISTORY_BOUND_FLAG]).toBe('true');
  });

  it('keeps independent flags even on the same element', () => {
    const el = document.createElement('button');
    let a = 0;
    let b = 0;
    bindClickOnce(el, 'flagA', () => {
      a += 1;
    });
    bindClickOnce(el, 'flagB', () => {
      b += 1;
    });
    el.click();
    expect([a, b]).toEqual([1, 1]);
  });
});

describe('title bar history buttons', () => {
  it('installs exactly ONE click listener per button across re-inits', () => {
    // The count is the direct measure: `history.back()` alone can look correct
    // in the disabled-edge cases, but two listeners step twice whenever the
    // cursor is strictly inside the range — both close over the SAME cursor
    // variable, so the second handler reads the already-advanced value and
    // `next !== cursor` still holds. The listener count is what the
    // element-side flag actually guarantees.
    const fake = createFakeHistory(2);
    const { back, forward } = mountHistoryButtons();
    const clicks = { back: 0, forward: 0 };
    for (const [name, el] of [
      ['back', back],
      ['forward', forward],
    ] as const) {
      const add = el.addEventListener.bind(el);
      el.addEventListener = ((type: string, ...rest: unknown[]) => {
        if (type === 'click') clicks[name] += 1;
        return (add as (...args: unknown[]) => void)(type, ...rest);
      }) as typeof el.addEventListener;
    }

    const controller = createTitlebarHistoryController(document, fake);
    controller.init(); // module script's immediate init
    controller.init(); // astro:page-load on the very same load
    controller.init(); // a third entry: still one listener

    expect(clicks).toEqual({ back: 1, forward: 1 });
  });

  it('proves the guard is load-bearing: two listeners would step TWICE inside the range', () => {
    // The reason the element-side flag is not cosmetic, stated with the real
    // step function the handlers call. Both handlers share ONE cursor, so the
    // second reads the value the first already advanced and `next !== cursor`
    // still holds — i.e. it would call `history.back()` a second time and skip
    // one reachable entry. Only the edges bail.
    const firstStep = stepHistory({ index: 2, max: 2 }, 'back');
    expect(firstStep).toEqual({ index: 1, max: 2 });
    const secondStep = stepHistory(firstStep, 'back');
    expect(secondStep).toEqual({ index: 0, max: 2 }); // NOT a bail-out

    // The only two positions where a duplicate listener is harmless:
    expect(stepHistory({ index: 0, max: 2 }, 'back')).toEqual({ index: 0, max: 2 });
    expect(stepHistory({ index: 2, max: 2 }, 'forward')).toEqual({ index: 2, max: 2 });
  });

  it('calls history.back() ONCE per click when init runs twice (first load)', () => {
    const fake = createFakeHistory(2);
    const { back } = mountHistoryButtons();
    const controller = createTitlebarHistoryController(document, fake);

    // First load: the module script's immediate init AND astro:page-load.
    controller.init();
    controller.init();

    expect(back.getAttribute('aria-disabled')).toBe('false');

    back.click();
    // Two listeners would have called `history.back()` twice here (the cursor
    // is strictly inside the range, so the second one does NOT bail).
    expect(fake.calls).toEqual(['back']);

    // ...and each click is still exactly one step, not one per listener.
    back.click();
    expect(fake.calls).toEqual(['back', 'back']);
  });

  it('calls history.forward() once per click when init runs twice', () => {
    const fake = createFakeHistory(0);
    const { forward } = mountHistoryButtons();
    const controller = createTitlebarHistoryController(document, fake);
    controller.init();
    controller.init();

    // index 0 → forward is disabled, so nothing may be called at all.
    forward.click();
    expect(fake.calls).toEqual([]);

    // Navigate (astro:page-load for a new entry) → forward becomes available.
    fake.history.state = { [HISTORY_INDEX_KEY]: 2 };
    controller.init();
    expect(forward.getAttribute('aria-disabled')).toBe('true'); // index 2 == max 2
    fake.history.state = { [HISTORY_INDEX_KEY]: 1 };
    controller.init();
    expect(forward.getAttribute('aria-disabled')).toBe('false');

    forward.click();
    expect(fake.calls).toEqual(['forward']);
  });

  it('re-reads the stored entry index before stepping, so a stale cursor still goes back', () => {
    // `TimelineFeed.openPost()` pushes a new entry with `pushState` and NO
    // `astro:page-load`, so the in-memory cursor stays at the old position.
    // The click handler must sync from `history.state` first; otherwise
    // `stepHistory(cursor, 'back')` bails (`next === cursor`) and ← does
    // nothing even though the button looks enabled.
    const fake = createFakeHistory(0);
    const { back } = mountHistoryButtons();
    const controller = createTitlebarHistoryController(document, fake);
    controller.init();

    // openPost(): a new entry at index 1, written straight to history.
    fake.history.state = { [HISTORY_INDEX_KEY]: 1, scrollX: 0 };

    back.click();
    expect(fake.calls).toEqual(['back']);
    // The cursor now follows the real entry: index 0 of 1 → ← disabled, → enabled.
    expect(back.getAttribute('aria-disabled')).toBe('true');
    expect(
      document
        .querySelector('[data-entei-history="forward"]')
        ?.getAttribute('aria-disabled'),
    ).toBe('false');
  });

  it('repaints ← / → after the island writes a thread entry (entei:history-changed)', () => {
    // `openPost()` pushes the entry with no popstate and no `astro:page-load`,
    // so without this event ← kept the previous entry's `aria-disabled` and
    // the desktop exit from a thread looked broken.
    const fake = createFakeHistory(0);
    const { back, forward } = mountHistoryButtons();
    const controller = createTitlebarHistoryController(document, fake);
    controller.init();
    bindHistoryChanged(window, controller);

    expect(back.getAttribute('aria-disabled')).toBe('true');

    // openPost(): a thread entry one step further in, written straight to
    // history (the cursor in memory still sits on the feed entry).
    fake.history.state = { [HISTORY_INDEX_KEY]: 1 };
    window.dispatchEvent(new CustomEvent(HISTORY_CHANGED_EVENT));

    expect(back.getAttribute('aria-disabled')).toBe('false');
    expect(forward.getAttribute('aria-disabled')).toBe('true');

    // The handler only re-reads and paints: a second event cannot step it.
    window.dispatchEvent(new CustomEvent(HISTORY_CHANGED_EVENT));
    expect(back.getAttribute('aria-disabled')).toBe('false');
    expect(fake.calls).toEqual([]);
  });

  it('rebinds after an SPA swap replaces the buttons (fresh element keeps working)', () => {
    const fake = createFakeHistory(1);
    const first = mountHistoryButtons();
    const controller = createTitlebarHistoryController(document, fake);
    controller.init();
    controller.init();
    first.back.click();
    expect(fake.calls).toEqual(['back']);

    // ClientRouter swap: both elements are new, so both need a listener again.
    document.body.innerHTML = '';
    fake.history.state = { [HISTORY_INDEX_KEY]: 2 };
    const second = mountHistoryButtons();
    controller.init();
    controller.init();

    // The replacement is bound (its flag came from this init, not a stale one)
    // and still fires exactly once per click.
    expect(second.back.dataset[HISTORY_BOUND_FLAG]).toBe('true');
    second.back.click();
    expect(fake.calls).toEqual(['back', 'back']);
  });

  it('does not reuse the flag of a replaced element', () => {
    mountHistoryButtons().back.dataset[HISTORY_BOUND_FLAG] = 'false';
    const fake = createFakeHistory(1);
    const controller = createTitlebarHistoryController(document, fake);
    controller.init();
    controller.init();

    // A stale flag value that is not exactly 'true' must not suppress binding.
    document.querySelector<HTMLButtonElement>('[data-entei-history="back"]')?.click();
    expect(fake.calls).toEqual(['back']);
  });
});

describe('settings sidebar toggle', () => {
  it('dispatches entei:settings-sidebar-toggle once per click, not once per init', () => {
    const toggle = mountSettingsToggle();
    let dispatched = 0;

    const bind = (): boolean =>
      bindSettingsSidebarToggle(document, (event) => {
        if (event.type === SETTINGS_SIDEBAR_TOGGLE_EVENT) dispatched += 1;
      });

    expect(bind()).toBe(true);
    expect(bind()).toBe(false); // second init on the first load

    toggle.click();
    // Two dispatches cancelled the sidebar toggle out.
    expect(dispatched).toBe(1);

    toggle.click();
    expect(dispatched).toBe(2);
  });

  it('is a no-op on pages without the toggle (the bar renders it on /settings/ only)', () => {
    expect(bindSettingsSidebarToggle(document, () => {})).toBe(false);
  });
});

describe('TitleBar.astro contracts', () => {
  const titlebarAstro = readFileSync(
    resolve(process.cwd(), 'src/components/layout/TitleBar.astro'),
    'utf8',
  );

  it('binds both behaviours through the guarded helpers, never a raw addEventListener', () => {
    // A raw `addEventListener('click', …)` in the component is exactly the
    // regression: it cannot survive the double init.
    expect(titlebarAstro).not.toMatch(/addEventListener\('click'/);
    expect(titlebarAstro).toContain('createTitlebarHistoryController(document, window)');
    expect(titlebarAstro).toContain('bindHistoryChanged(window, titlebarHistory)');
    expect(titlebarAstro).toContain('bindSettingsSidebarToggle(document,');
  });

  it('REMOVES the Tauri markers on the browser surface (not just skips them)', () => {
    // titlebar-surface.test.ts pins "browser → no markers"; an early `return`
    // left a stale `data-tauri-desktop` behind and kept the 36px offset.
    expect(titlebarAstro).toMatch(
      /if \(surface === 'browser'\) \{\s*root\.removeAttribute\('data-tauri'\);\s*root\.removeAttribute\('data-tauri-desktop'\);/,
    );
  });
});
