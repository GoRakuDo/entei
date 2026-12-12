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
 *   - ← / → got two listeners too, but `history.back()` still fired once per
 *     click because both handlers share the cursor variable (the second sees
 *     `next === cursor` and bails). That duplicate was latent — which is why
 *     the listener COUNT is asserted below, not just the call count.
 *
 * These are real DOM-level tests (jsdom is the suite environment) on the real
 * controller the component calls — not a copy of its logic.
 */
import { beforeEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  HISTORY_BOUND_FLAG,
  SETTINGS_SIDEBAR_TOGGLE_EVENT,
  bindClickOnce,
  bindSettingsSidebarToggle,
  createTitlebarHistoryController,
} from '../src/features/window/titlebar-binding';
import { HISTORY_INDEX_KEY } from '../src/features/window/titlebar-history';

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
    // even with two listeners, because both close over the SAME cursor
    // variable, so the second handler sees `next === cursor` and bails. The
    // listener count is what the element-side flag actually guarantees.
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

  it('calls history.back() ONCE per click when init runs twice (first load)', () => {
    const fake = createFakeHistory(2);
    const { back } = mountHistoryButtons();
    const controller = createTitlebarHistoryController(document, fake);

    // First load: the module script's immediate init AND astro:page-load.
    controller.init();
    controller.init();

    expect(back.getAttribute('aria-disabled')).toBe('false');

    back.click();
    // Two listeners would have appended two entries here.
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
