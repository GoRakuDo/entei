/**
 * PlayerSettingsModal — the settings MODAL contract for `/player/` and
 * `/audio-player/`.
 * ---------------------------------------------------------------------------
 * Those two routes reuse the `/settings/` tree in a dialog instead of leaving
 * the loaded media. The tests below pin the four promises that make that safe:
 *
 * 1. ONLY the settings nav controls (desktop title-bar entry +
 *    mobile dock entry) open the modal. Home / Profile / Immersion Tools and
 *    every other nav control keep their own behaviour — not prevented, not
 *    swallowed.
 * 2. The modal body is the SAME settings surface (`SettingsApp embedded`), not
 *    a second implementation.
 * 3. Opening, navigating inside, and closing the modal changes NO state the
 *    `/settings/` page owns — `entei.settings.sidebarCollapsed` and
 *    `entei.settings.moduleExpanded` keep their stored values, and the sidebar
 *    stays pinned open inside the dialog.
 * 4. No URL / history entry is written: the player route is untouched, so the
 *    browser's Back button still means what it meant before the modal opened.
 */

/* The host DOM must exist before anything from `@testing-library/react`
   evaluates (see `jsdom-host.ts`). */
import './jsdom-host';

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import {
  act,
  cleanup,
  fireEvent,
  render,
  within,
  type RenderResult,
} from '@testing-library/react';
import {
  PlayerSettingsModal,
  SETTINGS_NAV_SELECTOR,
  findSettingsNavTrigger,
} from '@/components/player/PlayerSettingsModal';
import { en } from '@/i18n/locales/en';
import { writePreference } from '@/i18n/preferences';

const SIDEBAR_KEY = 'entei.settings.sidebarCollapsed';
const ACCORDION_KEY = 'entei.settings.moduleExpanded';

/**
 * The shared Astro chrome both player routes render, reduced to the controls
 * this contract is about. The `data-*` attributes are the real ones
 * (`TitleBar.astro` / `TopBar.astro`); `href` is omitted on purpose so a
 * non-intercepted click cannot trigger jsdom's "navigation is not implemented"
 * path — what is asserted instead is whether the event reached the router.
 */
let chrome: HTMLElement;

function mountChrome(): void {
  chrome = document.createElement('div');
  chrome.innerHTML = `
    <a id="chrome-home" data-entei-nav-destination="/">Home</a>
    <a id="chrome-profile" data-entei-nav-destination="/profile/">Profile</a>
    <a id="chrome-tools">Immersion Tools</a>
    <a id="chrome-settings-desktop" data-entei-nav-destination="/settings/">
      <span id="chrome-settings-desktop-label">Settings</span>
    </a>
    <a id="chrome-settings-mobile" data-entei-nav-settings>Settings</a>
  `;
  document.body.appendChild(chrome);
}

/** Bubble-phase "router": counts clicks that were neither prevented nor stopped. */
let routerClicks = 0;
const routerListener = () => {
  routerClicks += 1;
};

function chromeEl(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (el === null) throw new Error(`missing chrome element #${id}`);
  return el;
}

let view: RenderResult | null = null;

function renderModal(): RenderResult {
  writePreference('en');
  view = render(<PlayerSettingsModal locale="en" />);
  return view;
}

/** Everything Radix portals into `document.body` is addressed from there. */
function body(): ReturnType<typeof within> {
  return within(document.body);
}

/** The settings surface inside the dialog (never the fixture chrome). */
function settingsShell(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.entei-settings-shell--embedded');
}

function settingsNav(): HTMLElement {
  const nav = settingsShell()?.querySelector<HTMLElement>('.entei-settings-nav');
  if (!nav) throw new Error('settings nav not rendered inside the modal');
  return nav;
}

function settingsRow(label: string): HTMLElement {
  const row = Array.from(
    settingsNav().querySelectorAll<HTMLElement>('.entei-settings-nav-item'),
  ).find((item) => item.textContent?.trim() === label);
  if (!row) throw new Error(`no settings nav row labelled "${label}"`);
  return row;
}

beforeEach(() => {
  localStorage.clear();
  routerClicks = 0;
  document.addEventListener('click', routerListener);
  mountChrome();
});

afterEach(() => {
  document.removeEventListener('click', routerListener);
  chrome.remove();
  cleanup();
  view = null;
  vi.restoreAllMocks();
});

describe('settings nav selector — only the settings entries', () => {
  it('matches the desktop title-bar entry and the mobile dock entry', () => {
    expect(findSettingsNavTrigger(chromeEl('chrome-settings-desktop'))).toBe(
      chromeEl('chrome-settings-desktop'),
    );
    expect(findSettingsNavTrigger(chromeEl('chrome-settings-mobile'))).toBe(
      chromeEl('chrome-settings-mobile'),
    );
  });

  it('resolves from a child of the entry (the icon / label)', () => {
    expect(
      findSettingsNavTrigger(chromeEl('chrome-settings-desktop-label')),
    ).toBe(chromeEl('chrome-settings-desktop'));
  });

  it('never matches Home, Profile or Immersion Tools', () => {
    expect(findSettingsNavTrigger(chromeEl('chrome-home'))).toBeNull();
    expect(findSettingsNavTrigger(chromeEl('chrome-profile'))).toBeNull();
    expect(findSettingsNavTrigger(chromeEl('chrome-tools'))).toBeNull();
  });

  it('the shared selector literally names just those two attributes', () => {
    expect(SETTINGS_NAV_SELECTOR).toBe(
      '[data-entei-nav-settings], [data-entei-nav-destination="/settings/"]',
    );
  });
});

describe('opening the modal', () => {
  it('opens from the desktop settings entry instead of navigating', async () => {
    renderModal();
    expect(body().queryByRole('dialog')).toBeNull();

    // `fireEvent` returns false when the event was cancelled.
    expect(fireEvent.click(chromeEl('chrome-settings-desktop'))).toBe(false);

    expect(await body().findByRole('dialog')).toBeTruthy();
    expect(settingsShell()).not.toBeNull();
  });

  it('opens from the mobile dock settings entry instead of navigating', async () => {
    renderModal();

    expect(fireEvent.click(chromeEl('chrome-settings-mobile'))).toBe(false);
    expect(await body().findByRole('dialog')).toBeTruthy();
  });

  it('shows the real /settings/ surface, not a second implementation', async () => {
    renderModal();
    fireEvent.click(chromeEl('chrome-settings-desktop'));
    await body().findByRole('dialog');

    // The embedded modifier is what proves the same component is reused.
    expect(settingsShell()?.className).toContain('entei-settings-shell');
    const labels = Array.from(
      settingsNav().querySelectorAll('.entei-settings-nav-item'),
    ).map((row) => row.textContent?.trim() ?? '');
    expect(labels).toContain(en.settingsPage.general);
    expect(labels).toContain(en.settingsPage.appearance);
    expect(labels).toContain(en.settingsPage.anki);
    expect(labels).toContain(en.settingsPage.module);
  });
});

describe('other nav controls are untouched', () => {
  it('Home / Profile / Immersion Tools still reach the router and open nothing', () => {
    renderModal();

    for (const id of ['chrome-home', 'chrome-profile', 'chrome-tools']) {
      expect(fireEvent.click(chromeEl(id))).toBe(true);
    }
    expect(routerClicks).toBe(3);
    expect(body().queryByRole('dialog')).toBeNull();
  });

  it('a modified click on the settings entry is left to the browser', () => {
    renderModal();

    // Ctrl/Cmd-click = "open in a new tab": a modal cannot honour that.
    expect(
      fireEvent.click(chromeEl('chrome-settings-desktop'), { ctrlKey: true }),
    ).toBe(true);
    expect(routerClicks).toBe(1);
    expect(body().queryByRole('dialog')).toBeNull();
  });
});

describe('back button — embedded top level closes the modal', () => {
  function backButton(): HTMLElement | null {
    return document.querySelector<HTMLElement>(
      '.entei-settings-shell--embedded .entei-settings-back',
    );
  }

  it('renders the ← back button at the embedded top level', async () => {
    renderModal();
    fireEvent.click(chromeEl('chrome-settings-desktop'));
    await body().findByRole('dialog');

    const back = backButton();
    expect(back).not.toBeNull();
    expect(back?.getAttribute('aria-label')).toBe(en.settingsPage.back);
  });

  it('closes the dialog when ← is clicked at the top level', async () => {
    renderModal();
    fireEvent.click(chromeEl('chrome-settings-desktop'));
    await body().findByRole('dialog');

    const back = backButton();
    expect(back).not.toBeNull();
    fireEvent.click(back as HTMLElement);
    await act(async () => {
      await Promise.resolve();
    });

    expect(body().queryByRole('dialog')).toBeNull();
  });

  it('deeper levels still walk back to the menu instead of closing', async () => {
    renderModal();
    fireEvent.click(chromeEl('chrome-settings-desktop'));
    await body().findByRole('dialog');

    await act(async () => {
      fireEvent.click(settingsRow(en.settingsPage.appearance));
    });
    expect(backButton()).not.toBeNull();

    fireEvent.click(backButton() as HTMLElement);
    await act(async () => {
      await Promise.resolve();
    });

    expect(body().queryByRole('dialog')).not.toBeNull();
    expect(settingsShell()?.getAttribute('data-depth')).toBe('menu');
  });
});

describe('close button — labelled pill in the close dock', () => {
  it('renders the locale label visibly (no × icon) inside the close dock', async () => {
    renderModal();
    fireEvent.click(chromeEl('chrome-settings-desktop'));
    await body().findByRole('dialog');

    const close = body().getByRole('button', {
      name: en.playerUI.dialogClose,
    });
    expect(close.classList.contains('entei-dialog-close--labelled')).toBe(
      true,
    );
    expect(close.closest('.entei-dialog-close-dock')).not.toBeNull();
    // Visible text, not the sr-only span, and no × SVG.
    expect(close.textContent?.trim()).toBe(en.playerUI.dialogClose);
    expect(close.querySelector('.entei-sr-only')).toBeNull();
    expect(close.querySelector('svg')).toBeNull();
  });

  it('closes the dialog when the pill is clicked', async () => {
    renderModal();
    fireEvent.click(chromeEl('chrome-settings-desktop'));
    await body().findByRole('dialog');

    fireEvent.click(
      body().getByRole('button', { name: en.playerUI.dialogClose }),
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(body().queryByRole('dialog')).toBeNull();
  });
});

describe('the /settings/ page state survives a modal session', () => {
  it('keeps the sidebar rail pinned open even when the page had it collapsed', async () => {
    localStorage.setItem(SIDEBAR_KEY, 'true');
    renderModal();
    fireEvent.click(chromeEl('chrome-settings-desktop'));
    await body().findByRole('dialog');

    // Stored `true` is a /settings/ page preference: inside the modal the
    // sidebar never collapses, so the JSX must not mark it collapsed.
    expect(settingsShell()?.getAttribute('data-collapsed')).toBeNull();
    expect(localStorage.getItem(SIDEBAR_KEY)).toBe('true');
  });

  it('never writes sidebarCollapsed / moduleExpanded, from open to close', async () => {
    localStorage.setItem(SIDEBAR_KEY, 'false');
    localStorage.setItem(ACCORDION_KEY, 'false');
    renderModal();

    fireEvent.click(chromeEl('chrome-settings-desktop'));
    await body().findByRole('dialog');

    // Navigate inside the modal (a group) and toggle the Modul accordion —
    // the two controls that persist state on /settings/.
    const chevron = settingsNav().querySelector<HTMLElement>(
      '.entei-settings-nav-chevron-toggle',
    );
    expect(chevron).not.toBeNull();
    const expandedBefore = chevron?.getAttribute('aria-expanded');
    await act(async () => {
      fireEvent.click(chevron as HTMLElement);
    });
    // The accordion really moved in memory…
    expect(
      settingsNav()
        .querySelector('.entei-settings-nav-chevron-toggle')
        ?.getAttribute('aria-expanded'),
    ).not.toBe(expandedBefore);

    await act(async () => {
      fireEvent.click(settingsRow(en.settingsPage.appearance));
    });
    // …and the pane really navigated (the row is current, still no URL).
    expect(
      settingsRow(en.settingsPage.appearance).getAttribute('aria-current'),
    ).toBe('page');

    // Escape closes the dialog (the player must be usable again immediately).
    fireEvent.keyDown(document, { key: 'Escape' });
    await act(async () => {
      await Promise.resolve();
    });

    expect(localStorage.getItem(SIDEBAR_KEY)).toBe('false');
    expect(localStorage.getItem(ACCORDION_KEY)).toBe('false');
  });

  it('writes no URL and no history entry', async () => {
    const pathBefore = window.location.pathname;
    const searchBefore = window.location.search;
    const historyBefore = window.history.length;
    renderModal();

    fireEvent.click(chromeEl('chrome-settings-desktop'));
    await body().findByRole('dialog');

    await act(async () => {
      fireEvent.click(settingsRow(en.settingsPage.appearance));
    });
    // The pane really navigated inside the modal…
    expect(
      settingsRow(en.settingsPage.appearance).getAttribute('aria-current'),
    ).toBe('page');

    // Embedded = state only: no `/settings/?group=appearance`.
    expect(window.location.pathname).toBe(pathBefore);
    expect(window.location.search).toBe(searchBefore);
    expect(window.history.length).toBe(historyBefore);
  });
});

describe('Android status bar — modal shows it, restores the player state only on /player/', () => {
  const ANDROID_UA =
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/151.0.0.0 Mobile Safari/537.36';
  const STATUS_BAR_COMMAND =
    'plugin:modules|modules_android_set_status_bar_visible';

  interface InternalsWindow {
    __TAURI_INTERNALS__?: {
      invoke: (
        command: string,
        args?: Record<string, unknown>,
      ) => Promise<unknown>;
    };
  }

  let statusBarCalls: boolean[];
  let originalMatchMedia: typeof window.matchMedia;

  /** Make `(orientation: landscape)` report the given state. */
  function setLandscape(landscape: boolean): void {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: landscape && query.includes('orientation: landscape'),
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
  }

  /** Simulate document fullscreen state for the close-time restore check. */
  function setFullscreen(element: Element | null): void {
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => element,
    });
  }

  function installAndroidTauri(): boolean[] {
    const calls: boolean[] = [];
    Object.defineProperty(navigator, 'userAgent', {
      value: ANDROID_UA,
      configurable: true,
    });
    (window as unknown as InternalsWindow).__TAURI_INTERNALS__ = {
      invoke: async (command: string, args?: Record<string, unknown>) => {
        if (command === STATUS_BAR_COMMAND) {
          calls.push(args?.visible === true);
        }
        return null;
      },
    };
    return calls;
  }

  async function flush(): Promise<void> {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  beforeEach(() => {
    statusBarCalls = installAndroidTauri();
    originalMatchMedia = window.matchMedia;
  });

  afterEach(() => {
    document.documentElement.classList.remove('entei-video-loaded');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
    delete (document as unknown as Record<string, unknown>).fullscreenElement;
    delete (window as unknown as InternalsWindow).__TAURI_INTERNALS__;
    delete (navigator as unknown as Record<string, unknown>).userAgent;
    window.history.replaceState({}, '', '/');
  });

  it('never touches the status bar on initial mount (closed)', async () => {
    renderModal();
    await flush();
    expect(statusBarCalls).toEqual([]);
  });

  it('on /player/ portrait with loaded video: shows the bar on open and hides it again on close', async () => {
    window.history.replaceState({}, '', '/player/');
    document.documentElement.classList.add('entei-video-loaded');
    renderModal();
    await flush();
    expect(statusBarCalls).toEqual([]);

    fireEvent.click(chromeEl('chrome-settings-desktop'));
    await body().findByRole('dialog');
    await flush();
    expect(statusBarCalls).toEqual([true]);

    fireEvent.keyDown(document, { key: 'Escape' });
    await flush();
    await flush();
    expect(body().queryByRole('dialog')).toBeNull();
    expect(statusBarCalls).toEqual([true, false]);
  });

  it('on /player/ portrait with loaded video: restores the hidden bar when unmounted while open', async () => {
    window.history.replaceState({}, '', '/player/');
    document.documentElement.classList.add('entei-video-loaded');
    renderModal();
    await flush();

    fireEvent.click(chromeEl('chrome-settings-desktop'));
    await body().findByRole('dialog');
    await flush();
    expect(statusBarCalls).toEqual([true]);

    view?.unmount();
    view = null;
    await flush();
    expect(statusBarCalls).toEqual([true, false]);
  });

  it('on /player/ landscape with loaded video: still hides the bar on close', async () => {
    window.history.replaceState({}, '', '/player/');
    setLandscape(true);
    document.documentElement.classList.add('entei-video-loaded');
    renderModal();
    await flush();

    fireEvent.click(chromeEl('chrome-settings-desktop'));
    await body().findByRole('dialog');
    await flush();
    expect(statusBarCalls).toEqual([true]);

    fireEvent.keyDown(document, { key: 'Escape' });
    await flush();
    await flush();
    expect(body().queryByRole('dialog')).toBeNull();
    expect(statusBarCalls).toEqual([true, false]);
  });

  it('on /player/ portrait (empty player): shows the bar on open and keeps it visible on close', async () => {
    window.history.replaceState({}, '', '/player/');
    renderModal();
    await flush();
    expect(statusBarCalls).toEqual([]);

    fireEvent.click(chromeEl('chrome-settings-desktop'));
    await body().findByRole('dialog');
    await flush();
    expect(statusBarCalls).toEqual([true]);

    fireEvent.keyDown(document, { key: 'Escape' });
    await flush();
    await flush();
    expect(body().queryByRole('dialog')).toBeNull();
    // Portrait player shows the status bar, so closing keeps it visible.
    expect(statusBarCalls).toEqual([true, true]);
  });

  it('on /player/ landscape: shows the bar on open and hides it again on close', async () => {
    window.history.replaceState({}, '', '/player/');
    setLandscape(true);
    renderModal();
    await flush();

    fireEvent.click(chromeEl('chrome-settings-desktop'));
    await body().findByRole('dialog');
    await flush();
    expect(statusBarCalls).toEqual([true]);

    fireEvent.keyDown(document, { key: 'Escape' });
    await flush();
    await flush();
    expect(body().queryByRole('dialog')).toBeNull();
    expect(statusBarCalls).toEqual([true, false]);
  });

  it('on /player/ fullscreen: shows the bar on open and hides it again on close', async () => {
    window.history.replaceState({}, '', '/player/');
    renderModal();
    await flush();

    fireEvent.click(chromeEl('chrome-settings-desktop'));
    await body().findByRole('dialog');
    await flush();
    expect(statusBarCalls).toEqual([true]);

    setFullscreen(document.body);
    fireEvent.keyDown(document, { key: 'Escape' });
    await flush();
    await flush();
    expect(body().queryByRole('dialog')).toBeNull();
    expect(statusBarCalls).toEqual([true, false]);
  });

  it('on /player/ portrait: restores the visible bar when unmounted while open', async () => {
    window.history.replaceState({}, '', '/player/');
    renderModal();
    await flush();

    fireEvent.click(chromeEl('chrome-settings-desktop'));
    await body().findByRole('dialog');
    await flush();
    expect(statusBarCalls).toEqual([true]);

    view?.unmount();
    view = null;
    await flush();
    expect(statusBarCalls).toEqual([true, true]);
  });

  it('on /player/ landscape: restores the hidden bar when unmounted while open', async () => {
    window.history.replaceState({}, '', '/player/');
    setLandscape(true);
    renderModal();
    await flush();

    fireEvent.click(chromeEl('chrome-settings-desktop'));
    await body().findByRole('dialog');
    await flush();
    expect(statusBarCalls).toEqual([true]);

    view?.unmount();
    view = null;
    await flush();
    expect(statusBarCalls).toEqual([true, false]);
  });

  it('on /audio-player/: shows the bar on open but never hides it on close', async () => {
    window.history.replaceState({}, '', '/audio-player/');
    renderModal();
    await flush();

    fireEvent.click(chromeEl('chrome-settings-desktop'));
    await body().findByRole('dialog');
    await flush();
    expect(statusBarCalls).toEqual([true]);

    fireEvent.keyDown(document, { key: 'Escape' });
    await flush();
    await flush();
    expect(body().queryByRole('dialog')).toBeNull();
    expect(statusBarCalls).toEqual([true]);
  });
});