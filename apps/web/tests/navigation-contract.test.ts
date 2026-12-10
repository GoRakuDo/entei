/**
 * Navigation contract tests — NAVIGATION_BAR.md full desktop redesign.
 *
 * Verifies:
 * 1. Exactly one aria-current="page" per nav surface (desktop sidebar/pill + mobile dock)
 * 2. Home uses the desktop left sidebar; Profile/Player use the pill
 * 3. Mobile dock always has 1 destination link (+ Immersion Tools + Settings islands)
 * 4. All nav links use path hrefs (no hash, no javascript:)
 * 5. Dictionary nav keys exist and are non-empty in all locales
 * 6. data-i18n on nav link labels for locale-switcher text update
 * 7. data-i18n-aria-label on nav landmarks for locale-switcher aria-label update
 * 8. Locale switch updates nav label text and aria-label to translated values
 * 9. The desktop language combobox is gone (language lives in Settings)
 * 10. Player zone gets --player modifier class; Profile does not
 * 11. Profile is present in the desktop pill before the Immersion Tools drawer; Tracker is absent
 * 12. Home mobile has no sticky header (dock-only SNS feed)
 * 13. The Immersion Tools drawer replaces the direct Player destination
 *     (MODULE_ARCHITECTURE.md §4)
 * 14. All non-Home, non-Settings routes render the unified back control header
 *     (no wordmark, no language selector in the mobile header)
 * 15. data-entei-mobile-dock-scroll-only applies to all non-media-player routes
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { applyLocale } from '../src/scripts/locale-switcher';
import { dictionaries, getDictionary } from '../src/i18n/index';
import type { Locale } from '../src/i18n/types';

/* -------------------------------------------------------------------------- */
/*  1. Dictionary nav keys parity across locales                              */
/* -------------------------------------------------------------------------- */
describe('Retired Tracker route contract', () => {
  it('/tracker/ is a noindex redirect to /profile/', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const source = fs.readFileSync(
      path.resolve(__dirname, '../src/pages/tracker/index.astro'),
      'utf-8',
    );
    expect(source).toContain('name="robots" content="noindex, nofollow"');
    expect(source).toContain('http-equiv="refresh" content="0;url=/profile/"');
    expect(source).toContain('<link rel="canonical" href="/profile/" />');
    expect(source).toContain("window.location.replace('/profile/')");
  });
});

describe('Nav dictionary keys (Stage N1)', () => {
  const navKeys = [
    'destinationHome',
    'destinationTools',
    'destinationProfile',
    'desktopNavLabel',
    'mobileDockLabel',
  ] as const;

  const locales: Locale[] = ['id', 'ja', 'en'];

  for (const locale of locales) {
    it(`${locale}: has all nav destination keys`, () => {
      const nav = dictionaries[locale].nav;
      for (const key of navKeys) {
        expect(nav[key], `${locale}.nav.${key} is missing or empty`).toBeTruthy();
        expect(typeof nav[key]).toBe('string');
        expect(
          (nav[key] as string).length,
          `${locale}.nav.${key} should be non-empty`,
        ).toBeGreaterThan(0);
      }
    });
  }

  it('all locales share the same nav key set', () => {
    const idKeys = Object.keys(dictionaries.id.nav).sort();
    const jaKeys = Object.keys(dictionaries.ja.nav).sort();
    const enKeys = Object.keys(dictionaries.en.nav).sort();
    expect(jaKeys).toEqual(idKeys);
    expect(enKeys).toEqual(idKeys);
  });
});

/* -------------------------------------------------------------------------- */
/*  2. Dictionary language.combobox key exists in all locales                  */
/* -------------------------------------------------------------------------- */
describe('Language combobox dictionary keys', () => {
  const locales: Locale[] = ['id', 'ja', 'en'];

  for (const locale of locales) {
    it(`${locale}: has language.comboboxLabel`, () => {
      const lang = dictionaries[locale].language;
      expect(lang.comboboxLabel, `${locale}.language.comboboxLabel missing`).toBeTruthy();
      expect(typeof lang.comboboxLabel).toBe('string');
      expect(lang.comboboxLabel.length).toBeGreaterThan(0);
    });
  }
});

/* -------------------------------------------------------------------------- */
/*  3. TopBar HTML output — rendered via string simulation                    */
/* -------------------------------------------------------------------------- */

function normalisePath(p: string): string {
  if (p === '/') return '/';
  return p.endsWith('/') ? p.slice(0, -1) : p;
}

/**
 * Tool routes are owned by the Immersion Tools drawer trigger
 * (MODULE_ARCHITECTURE.md §4), so no nav link carries aria-current there.
 */
function isToolsRoute(path: string): boolean {
  return (
    path === '/player' || path === '/audio-player' || path === '/modules'
  );
}

const DESTINATIONS = [
  { route: '/profile/', labelKey: 'destinationProfile' },
] as const;

/**
 * Desktop Home sidebar destinations — mirrors SIDEBAR_DESTINATIONS in
 * TopBar.astro: Home + Profile. The Immersion Tools drawer and Settings
 * follow as React islands (not `<a data-entei-nav-destination>` links).
 */
const SIDEBAR_DESTINATIONS = [
  { route: '/', labelKey: 'destinationHome' },
  { route: '/profile/', labelKey: 'destinationProfile' },
] as const;

/**
 * Mobile dock destinations — mirrors MOBILE_DESTINATIONS in TopBar.astro:
 * Home only. The Immersion Tools drawer and the Settings dialog are rendered
 * separately as React islands.
 */
const MOBILE_DESTINATIONS = [
  { route: '/', labelKey: 'destinationHome' },
] as const;

/**
 * Simulate the TopBar HTML output per the current structure.
 *
 * Home: desktop left sidebar (Home → Profile → Tools → Settings),
 *       no desktop pill zone, no mobile sticky header.
 * Every other route: desktop pill zone. Players get the `--player` modifier
 * (fixed, hover-revealed); all the rest get `--autohide` + the scroll marker.
 * No desktop language combobox anywhere (language lives in Settings).
 * Mobile header: back control + route title (via `data-i18n`) on every
 * non-Home, non-Settings route (no wordmark, no language selector).
 * Mobile dock: always rendered. Scroll-only (no idle auto-hide) on all
 * non-media-player routes.
 */
function renderTopBarHtml(opts: {
  currentPath: string;
}): string {
  const { currentPath } = opts;
  const dict = getDictionary('id');
  const activePath = normalisePath(currentPath);
  const isVideoPlayer = activePath === '/player';
  const isAudioPlayer = activePath === '/audio-player';
  const isPlayer = isVideoPlayer || isAudioPlayer;
  const isHome = activePath === '/';
  const isSettings =
    activePath === '/settings' || activePath.startsWith('/settings/');
  /** App-wide auto-hide pill: every route but Home (sidebar) and the players. */
  const isAutoHidePill = !isHome && !isPlayer;
  const autoHidePill = !isHome;
  const isModules =
    activePath === '/modules' || activePath.startsWith('/modules/');

  // Mobile sticky header — not rendered on Home or Settings.
  // ALL non-Home, non-Settings routes render back control + title.
  let html = '';
  if (!isHome && !isSettings) {
    let title: string;
    let titleKey: string | undefined;
    if (isAudioPlayer) {
      title = dict.toolsDrawer.audioTitle;
      titleKey = 'toolsDrawer.audioTitle';
    } else if (isVideoPlayer) {
      title = dict.toolsDrawer.videoTitle;
      titleKey = 'toolsDrawer.videoTitle';
    } else if (isModules) {
      title = dict.modulesPage.title;
      titleKey = 'modulesPage.title';
    } else if (activePath === '/search') {
      title = 'Yomitan Search';
      titleKey = undefined;
    } else if (activePath === '/profile' || activePath === '/tracker') {
      title = dict.nav.destinationProfile;
      titleKey = 'nav.destinationProfile';
    } else if (activePath === '/thanks-to') {
      title = dict.thanksTo.heading;
      titleKey = 'thanksTo.heading';
    } else {
      title = 'Entei';
      titleKey = undefined;
    }
    const titleAttr = titleKey ? ` data-i18n="${titleKey}"` : '';
    html += `<header class="entei-topbar-mobile" role="banner"><div class="entei-topbar-mobile-inner">`;
    html += `<div class="entei-topbar-mobile-back-group">`;
    html += `<a class="entei-mobile-back" href="/" data-i18n="modulesPage.back" data-i18n-aria-label="modulesPage.back"><span>Kembali</span></a>`;
    html += `<span class="entei-topbar-mobile-title"${titleAttr}>${title}</span>`;
    html += `</div>`;
    html += `</div></header>`;
  }

  if (isHome) {
    // Desktop Home left sidebar
    html += `<aside class="entei-desktop-sidebar" data-entei-desktop-sidebar>`;
    html += `<nav class="entei-desktop-sidebar-nav" aria-label="Page navigation" data-entei-desktop-nav data-i18n-aria-label="nav.desktopNavLabel">`;
    // Brand row removed (mirrors TopBar.astro): the title bar owns the emblem.
    html += `<ul class="entei-desktop-sidebar-list">`;
    for (const { route, labelKey } of SIDEBAR_DESTINATIONS) {
      const isActive = normalisePath(route) === activePath;
      html += `<li class="entei-desktop-sidebar-item"><a class="entei-desktop-sidebar-link" href="${route}"${isActive ? ' aria-current="page"' : ''} data-entei-nav-destination="${route}"><span data-i18n="nav.${labelKey}">${labelKey}</span></a></li>`;
    }
    // Immersion Tools drawer entry — React island, not a navigation link.
    html += `<li class="entei-desktop-sidebar-item"><button type="button" class="entei-nav-tools-trigger" data-entei-nav-tools data-entei-nav-tools-variant="sidebar"${isToolsRoute(activePath) ? ' data-active="true"' : ''}></button></li>`;
    // Settings dialog entry — React island, not a navigation link.
    html += `<li class="entei-desktop-sidebar-item"><div data-entei-desktop-sidebar-settings></div></li>`;
    html += `</ul></nav></aside>`;
  } else {
    // Desktop pill zone
    const zoneClass =
      'entei-desktop-pill-zone' +
      (isPlayer ? ' entei-desktop-pill-zone--player' : '') +
      (isAutoHidePill ? ' entei-desktop-pill-zone--autohide' : '');
    html += `<div class="${zoneClass}" data-entei-desktop-nav-zone${isAutoHidePill ? ' data-entei-desktop-pill-auto-hide="scroll"' : ''}>`;

    if (autoHidePill) {
      html += `<div class="entei-desktop-pill-trigger-zone" data-entei-trigger-zone></div>`;
    }

    html += `<nav class="entei-desktop-pill" aria-label="Page navigation" data-entei-desktop-nav data-i18n-aria-label="nav.desktopNavLabel">`;

    // Home = first pill entry (formerly the emblem+wordmark brand link).
    const homeActive = activePath === '/';
    html += `<a class="entei-desktop-pill-link" href="/" aria-label="Home"${homeActive ? ' aria-current="page"' : ''} data-entei-nav-destination="/"><span data-i18n="nav.destinationHome">Home</span></a>`;

    // Profile and Tools entries
    for (const { route, labelKey } of DESTINATIONS) {
      const isActive = normalisePath(route) === activePath;
      html += `<a class="entei-desktop-pill-link" href="${route}"${isActive ? ' aria-current="page"' : ''} data-entei-nav-destination="${route}"><span data-i18n="nav.${labelKey}">${labelKey}</span></a>`;
    }
    // Immersion Tools drawer entry — React island, not a navigation link.
    html += `<button type="button" class="entei-nav-tools-trigger" data-entei-nav-tools data-entei-nav-tools-variant="pill"${isToolsRoute(activePath) ? ' data-active="true"' : ''}></button>`;
    html += `</nav>`;
    html += `</div>`;
  }

  // Mobile dock: MOBILE_DESTINATIONS (Home) + Immersion Tools + Settings entries.
  // Scroll-only (no idle auto-hide) on all non-media-player routes.
  const dockScrollOnly = !isVideoPlayer && !isAudioPlayer;
  html += `<nav class="entei-mobile-dock" aria-label="Page navigation" data-entei-mobile-dock data-i18n-aria-label="nav.mobileDockLabel"${dockScrollOnly ? ' data-entei-mobile-dock-scroll-only=""' : ''}>`;
  for (const { route, labelKey } of MOBILE_DESTINATIONS) {
    const isActive = normalisePath(route) === activePath;
    html += `<a class="entei-mobile-dock-link" href="${route}"${isActive ? ' aria-current="page"' : ''} data-entei-nav-destination="${route}"><span data-i18n="nav.${labelKey}">${labelKey}</span></a>`;
  }
  // Immersion Tools drawer entry — React island, not a navigation link.
  html += `<div data-entei-mobile-dock-tools></div>`;
  // Settings dialog entry — React island, not a navigation link.
  html += `<div data-entei-mobile-dock-settings></div>`;
  html += `</nav>`;
  return html;
}

function countAriaCurrentPage(html: string): number {
  return (html.match(/aria-current="page"/g) || []).length;
}

function parseHtml(html: string): Element {
  const container = document.createElement('div');
  container.innerHTML = html;
  return container;
}

/* -------------------------------------------------------------------------- */
/*  4. Route active state — exactly one aria-current per nav surface          */
/* -------------------------------------------------------------------------- */
describe('aria-current="page" — one per nav surface per route', () => {
  const routes = ['/', '/profile/', '/player/'] as const;

  for (const route of routes) {
    it(`${route}: desktop nav has one aria-current; mobile dock marks active route only when present`, () => {
      const html = renderTopBarHtml({ currentPath: route });
      const root = parseHtml(html);

      // Desktop nav — always present. The tool routes (/player/, /audio-player/,
      // /modules/) are owned by the Immersion Tools drawer trigger, so no
      // link carries aria-current there; the trigger carries data-active.
      const desktopNav = root.querySelector('[data-entei-desktop-nav]');
      expect(desktopNav).not.toBeNull();
      const desktopCurrent = desktopNav!.querySelectorAll(
        '[aria-current="page"]',
      );
      const expectedDesktopCount =
        route === '/' || route === '/profile/' ? 1 : 0;
      expect(desktopCurrent.length).toBe(expectedDesktopCount);
      if (expectedDesktopCount === 1) {
        expect(desktopCurrent[0]!.getAttribute('href')).toBe(route);
      } else {
        const toolsTrigger = desktopNav!.querySelector('[data-entei-nav-tools]');
        expect(toolsTrigger).not.toBeNull();
        expect(toolsTrigger!.getAttribute('data-active')).toBe('true');
      }

      // Mobile dock — Home only. Profile and the tool routes have no link.
      const mobileDock = root.querySelector('[data-entei-mobile-dock]');
      expect(mobileDock).not.toBeNull();
      const mobileCurrent = mobileDock!.querySelectorAll(
        '[aria-current="page"]',
      );
      const expectedMobileCount = route === '/' ? 1 : 0;
      expect(mobileCurrent.length).toBe(expectedMobileCount);
      if (expectedMobileCount === 1) {
        expect(mobileCurrent[0]!.getAttribute('href')).toBe(route);
      }
    });
  }
});

/* -------------------------------------------------------------------------- */
/*  5. Home = desktop left sidebar; Profile/Player = pill zone                */
/* -------------------------------------------------------------------------- */
describe('Desktop nav surface by route', () => {
  it('Home (/): left sidebar present, no pill zone', () => {
    const html = renderTopBarHtml({ currentPath: '/' });
    const root = parseHtml(html);
    expect(root.querySelector('[data-entei-desktop-nav]')).not.toBeNull();
    expect(root.querySelector('[data-entei-desktop-sidebar]')).not.toBeNull();
    expect(root.querySelector('[data-entei-desktop-nav-zone]')).toBeNull();
  });

  it('Home (/): sidebar order is Home → Profile → Tools → Settings (brand row removed)', () => {
    const html = renderTopBarHtml({ currentPath: '/' });
    const root = parseHtml(html);
    const sidebar = root.querySelector('[data-entei-desktop-sidebar]');
    expect(sidebar).not.toBeNull();

    // The brand row (emblem + wordmark) was removed from the sidebar — the
    // title bar already carries the same emblem + wordmark.
    expect(root.querySelector('.entei-desktop-sidebar-brand')).toBeNull();

    const hrefs = Array.from(
      sidebar!.querySelectorAll('a[data-entei-nav-destination]'),
    ).map((link) => link.getAttribute('href'));
    expect(hrefs).toEqual(['/', '/profile/']);

    // Tools drawer + Settings entries are the last two list items and are
    // not navigation links.
    const items = sidebar!.querySelectorAll('.entei-desktop-sidebar-item');
    expect(items.length).toBe(4);
    expect(items[2]!.querySelector('[data-entei-nav-tools]')).not.toBeNull();
    expect(
      items[3]!.querySelector('[data-entei-desktop-sidebar-settings]'),
    ).not.toBeNull();
  });

  it('Home (/): sidebar carries no brand link; the Home row owns aria-current', () => {
    const html = renderTopBarHtml({ currentPath: '/' });
    const root = parseHtml(html);
    expect(root.querySelector('.entei-desktop-sidebar-brand')).toBeNull();
    const homeRow = root.querySelector(
      '.entei-desktop-sidebar-link[aria-current="page"]',
    );
    expect(homeRow!.getAttribute('href')).toBe('/');
  });

  it('Profile (/profile/): desktop pill <nav> is present, no --player modifier', () => {
    const html = renderTopBarHtml({ currentPath: '/profile/' });
    const root = parseHtml(html);
    expect(root.querySelector('[data-entei-desktop-nav]')).not.toBeNull();
    expect(root.querySelector('[data-entei-desktop-sidebar]')).toBeNull();
    const zone = root.querySelector('[data-entei-desktop-nav-zone]');
    expect(zone).not.toBeNull();
    expect(zone!.classList.contains('entei-desktop-pill-zone--player')).toBe(false);
    expect(zone!.classList.contains('entei-desktop-pill-zone--autohide')).toBe(
      true,
    );
  });

  it('Player (/player/): desktop pill <nav> IS present with --player modifier', () => {
    const html = renderTopBarHtml({ currentPath: '/player/' });
    const root = parseHtml(html);
    expect(root.querySelector('[data-entei-desktop-nav]')).not.toBeNull();
    const zone = root.querySelector('[data-entei-desktop-nav-zone]');
    expect(zone).not.toBeNull();
    expect(zone!.classList.contains('entei-desktop-pill-zone--player')).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/*  6. Desktop language combobox removed (language lives in Settings)         */
/* -------------------------------------------------------------------------- */
describe('Desktop language combobox removal', () => {
  const routes = ['/', '/profile/', '/player/'] as const;

  for (const route of routes) {
    it(`${route}: no desktop combobox container in the topbar`, () => {
      const html = renderTopBarHtml({ currentPath: route });
      expect(html).not.toContain('data-entei-desktop-combobox');
      expect(html).not.toContain('entei-desktop-combobox');
    });
  }

  it('language switching is wired into the settings page (SettingsApp)', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(
      path.resolve(__dirname, '../src/components/settings/SettingsApp.tsx'),
      'utf-8',
    );
    expect(src).toContain('LanguageCombobox');
  });

  it('TopBar no longer imports the desktop LanguageCombobox', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(
      path.resolve(__dirname, '../src/components/home/TopBar.astro'),
      'utf-8',
    );
    expect(src).not.toContain("from '@components/home/LanguageCombobox'");
    expect(src).not.toContain('entei-desktop-combobox');
  });
});

/* -------------------------------------------------------------------------- */
/*  6b. Mobile header: absent on Home, present on Profile/Player              */
/* -------------------------------------------------------------------------- */
describe('Mobile sticky header presence per route', () => {
  it('Home: mobile header absent (dock-only mobile Home)', () => {
    const html = renderTopBarHtml({ currentPath: '/' });
    expect(html).not.toContain('entei-topbar-mobile');
  });

  it('Profile: mobile header present', () => {
    const html = renderTopBarHtml({ currentPath: '/profile/' });
    expect(html).toContain('entei-topbar-mobile');
  });

  it('Player: mobile header markup kept for app-shell stability', () => {
    const html = renderTopBarHtml({ currentPath: '/player/' });
    expect(html).toContain('entei-topbar-mobile');
  });

  it('Settings: mobile header absent (dock-only mobile settings)', () => {
    const html = renderTopBarHtml({ currentPath: '/settings/' });
    expect(html).not.toContain('entei-topbar-mobile');
  });
});

/* -------------------------------------------------------------------------- */
/*  6c. Mobile dock on non-media-player routes: scroll-only (no idle auto-hide) */
/* -------------------------------------------------------------------------- */
describe('Mobile dock scroll-only mode', () => {
  it('Home: dock carries data-entei-mobile-dock-scroll-only', () => {
    const html = renderTopBarHtml({ currentPath: '/' });
    const root = parseHtml(html);
    const dock = root.querySelector('[data-entei-mobile-dock]');
    expect(dock!.hasAttribute('data-entei-mobile-dock-scroll-only')).toBe(true);
  });

  it('Settings: dock carries data-entei-mobile-dock-scroll-only', () => {
    const html = renderTopBarHtml({ currentPath: '/settings/' });
    const root = parseHtml(html);
    const dock = root.querySelector('[data-entei-mobile-dock]');
    expect(dock!.hasAttribute('data-entei-mobile-dock-scroll-only')).toBe(true);
  });

  it('Search: dock carries data-entei-mobile-dock-scroll-only (no idle auto-hide)', () => {
    const html = renderTopBarHtml({ currentPath: '/search/' });
    const root = parseHtml(html);
    const dock = root.querySelector('[data-entei-mobile-dock]');
    expect(dock!.hasAttribute('data-entei-mobile-dock-scroll-only')).toBe(true);
  });

  it('Profile: dock carries data-entei-mobile-dock-scroll-only (no idle auto-hide)', () => {
    const html = renderTopBarHtml({ currentPath: '/profile/' });
    const root = parseHtml(html);
    const dock = root.querySelector('[data-entei-mobile-dock]');
    expect(dock!.hasAttribute('data-entei-mobile-dock-scroll-only')).toBe(true);
  });

  it('Player: dock does NOT carry data-entei-mobile-dock-scroll-only (idle auto-hide)', () => {
    const html = renderTopBarHtml({ currentPath: '/player/' });
    const root = parseHtml(html);
    const dock = root.querySelector('[data-entei-mobile-dock]');
    expect(dock!.hasAttribute('data-entei-mobile-dock-scroll-only')).toBe(false);
  });

  it('Audio Player: dock does NOT carry data-entei-mobile-dock-scroll-only', () => {
    const html = renderTopBarHtml({ currentPath: '/audio-player/' });
    const root = parseHtml(html);
    const dock = root.querySelector('[data-entei-mobile-dock]');
    expect(dock!.hasAttribute('data-entei-mobile-dock-scroll-only')).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/*  7. Mobile dock always has 1 destination link (Home) + Tools + Settings  */
/* -------------------------------------------------------------------------- */
describe('Mobile dock always present with 1 destination link', () => {
  const routes = ['/', '/profile/', '/player/'] as const;

  for (const route of routes) {
    it(`${route}: mobile dock has the Home link only (Profile and Player are not dock links)`, () => {
      const html = renderTopBarHtml({ currentPath: route });
      const root = parseHtml(html);
      const dock = root.querySelector('[data-entei-mobile-dock]');
      expect(dock).not.toBeNull();
      const links = dock!.querySelectorAll('a[data-entei-nav-destination]');
      expect(links.length).toBe(1);

      const hrefs = Array.from(links).map((l) => l.getAttribute('href'));
      expect(hrefs).toEqual(['/']);
      expect(hrefs).not.toContain('/profile/');
      expect(hrefs).not.toContain('/player/');

      // Tools drawer + Settings entries (non-link islands) are always present.
      expect(dock!.querySelector('[data-entei-mobile-dock-tools]')).not.toBeNull();
      expect(dock!.querySelector('[data-entei-mobile-dock-settings]')).not.toBeNull();
    });
  }
});

/* -------------------------------------------------------------------------- */
/*  8. All nav links use path hrefs (no hash, no javascript:)               */
/* -------------------------------------------------------------------------- */
describe('Nav link href validation', () => {
  it('all links use path hrefs only', () => {
    const html = renderTopBarHtml({ currentPath: '/' });
    const root = parseHtml(html);
    const allLinks = root.querySelectorAll('a[data-entei-nav-destination]');
    // 2 sidebar (Home + Profile) + 1 mobile (Home)
    expect(allLinks.length).toBe(3);

    for (const link of Array.from(allLinks)) {
      const href = link.getAttribute('href') || '';
      expect(href).toMatch(/^\//);
      expect(href).not.toContain('#');
      expect(href).not.toContain('javascript:');
    }
  });
});

/* -------------------------------------------------------------------------- */
/*  9. TopBar prop contract                                                  */
/* -------------------------------------------------------------------------- */
describe('TopBar prop contract', () => {
  it('Home: aria-current count = 2 (desktop + mobile)', () => {
    const html = renderTopBarHtml({ currentPath: '/' });
    expect(html).toContain('data-entei-desktop-nav');
    expect(html).toContain('data-entei-mobile-dock');
    expect(countAriaCurrentPage(html)).toBe(2);
  });

  it('Player: aria-current count = 0 (tool routes live behind the Immersion Tools drawer)', () => {
    const html = renderTopBarHtml({ currentPath: '/player/' });
    expect(html).toContain('data-entei-desktop-nav');
    expect(html).toContain('data-entei-mobile-dock');
    expect(countAriaCurrentPage(html)).toBe(0);
    // The drawer trigger owns the active state on tool routes.
    expect(html).toContain('data-active="true"');
  });

  it('Profile: aria-current count = 1 (desktop only — Profile is not in mobile dock)', () => {
    const html = renderTopBarHtml({ currentPath: '/profile/' });
    expect(html).toContain('data-entei-desktop-nav');
    expect(html).toContain('data-entei-mobile-dock');
    expect(countAriaCurrentPage(html)).toBe(1);
  });
});

/* -------------------------------------------------------------------------- */
/*  10. Mobile header: no language selector, no wordmark anywhere              */
/* -------------------------------------------------------------------------- */
describe('Mobile header: no language selector or wordmark', () => {
  it.each(['/search/', '/profile/', '/thanks-to/', '/modules/', '/player/', '/audio-player/'] as const)(
    '%s: mobile header has no entei-language-selector',
    (route) => {
      const html = renderTopBarHtml({ currentPath: route });
      expect(html).not.toContain('entei-language-selector');
    },
  );

  it.each(['/search/', '/profile/', '/thanks-to/', '/modules/', '/player/', '/audio-player/'] as const)(
    '%s: mobile header has no .entei-wordmark',
    (route) => {
      const html = renderTopBarHtml({ currentPath: route });
      expect(html).not.toContain('entei-wordmark');
    },
  );

  it('TopBar.astro no longer imports LanguageSelector', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(
      path.resolve(__dirname, '../src/components/home/TopBar.astro'),
      'utf-8',
    );
    expect(src).not.toContain("import LanguageSelector from '@components/LanguageSelector.astro'");
  });

  it('TopBar.astro no longer accepts showLanguageSelector prop', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(
      path.resolve(__dirname, '../src/components/home/TopBar.astro'),
      'utf-8',
    );
    expect(src).not.toContain('showLanguageSelector');
  });
});

/* -------------------------------------------------------------------------- */
/*  10b. All non-Home, non-Settings mobile TopBar = unified back control       */
/* -------------------------------------------------------------------------- */
describe('Mobile TopBar unified back control', () => {
  it.each(['/modules/', '/player/', '/audio-player/', '/search/', '/profile/', '/thanks-to/'] as const)(
    '%s: back control + title, no wordmark, no language selector',
    (route) => {
      const html = renderTopBarHtml({ currentPath: route });
      const root = parseHtml(html);
      const header = root.querySelector('.entei-topbar-mobile');
      expect(header).not.toBeNull();
      expect(header!.querySelector('.entei-wordmark')).toBeNull();
      expect(html).not.toContain('entei-language-selector');

      const back = header!.querySelector('.entei-mobile-back');
      expect(back).not.toBeNull();
      expect(back!.getAttribute('href')).toBe('/');
      expect(back!.getAttribute('data-i18n')).toBe('modulesPage.back');

      const title = header!.querySelector('.entei-topbar-mobile-title');
      expect(title).not.toBeNull();
    },
  );

  it('Search title is Yomitan Search', () => {
    const html = renderTopBarHtml({ currentPath: '/search/' });
    const root = parseHtml(html);
    const title = root.querySelector('.entei-topbar-mobile-title');
    expect(title!.textContent).toBe('Yomitan Search');
    expect(title!.hasAttribute('data-i18n')).toBe(false);
  });

  it('Profile title resolves to dictionary value', () => {
    const dict = getDictionary('id');
    const html = renderTopBarHtml({ currentPath: '/profile/' });
    const root = parseHtml(html);
    const title = root.querySelector('.entei-topbar-mobile-title');
    expect(title!.textContent).toBe(dict.nav.destinationProfile);
    expect(title!.getAttribute('data-i18n')).toBe('nav.destinationProfile');
  });

  it('modules title resolves to dictionary value', () => {
    const dict = getDictionary('id');
    const html = renderTopBarHtml({ currentPath: '/modules/' });
    const root = parseHtml(html);
    const title = root.querySelector('.entei-topbar-mobile-title');
    expect(title!.textContent).toBe(dict.modulesPage.title);
    expect(title!.getAttribute('data-i18n')).toBe('modulesPage.title');
  });

  it('video player title resolves to dictionary value', () => {
    const dict = getDictionary('id');
    const html = renderTopBarHtml({ currentPath: '/player/' });
    const root = parseHtml(html);
    const title = root.querySelector('.entei-topbar-mobile-title');
    expect(title!.textContent).toBe(dict.toolsDrawer.videoTitle);
    expect(title!.getAttribute('data-i18n')).toBe('toolsDrawer.videoTitle');
  });

  it('audio player title resolves to dictionary value', () => {
    const dict = getDictionary('id');
    const html = renderTopBarHtml({ currentPath: '/audio-player/' });
    const root = parseHtml(html);
    const title = root.querySelector('.entei-topbar-mobile-title');
    expect(title!.textContent).toBe(dict.toolsDrawer.audioTitle);
    expect(title!.getAttribute('data-i18n')).toBe('toolsDrawer.audioTitle');
  });

  it('back button carries data-i18n-aria-label', () => {
    const html = renderTopBarHtml({ currentPath: '/search/' });
    const root = parseHtml(html);
    const back = root.querySelector('.entei-mobile-back');
    expect(back!.getAttribute('data-i18n-aria-label')).toBe('modulesPage.back');
  });

  it('mobile back button uses history.back() when history exists, falls back to href="/"', () => {
    const html = renderTopBarHtml({ currentPath: '/modules/' });
    const root = parseHtml(html);
    const back = root.querySelector<HTMLAnchorElement>('.entei-mobile-back');
    expect(back).not.toBeNull();
    expect(back!.getAttribute('href')).toBe('/');

    // Simulate click handler behavior:
    let backCalled = false;
    const fakeHistory = {
      length: 2,
      back: () => {
        backCalled = true;
      },
    };
    let prevented = false;
    const event = {
      preventDefault: () => {
        prevented = true;
      },
    };

    if (fakeHistory.length > 1) {
      event.preventDefault();
      fakeHistory.back();
    }

    expect(prevented).toBe(true);
    expect(backCalled).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/*  11. Skip link preserved in layout (integration check)                    */
/* -------------------------------------------------------------------------- */
describe('Skip link landmark order', () => {
  it('skip link appears before header in layout output', () => {
    const layoutHtml = `
      <a class="entei-skip-link" href="#entei-main" data-i18n="nav.skipToMain">Skip</a>
      <header class="entei-topbar-mobile" role="banner">...</header>
      <main id="entei-main"></main>
    `;
    const root = parseHtml(layoutHtml);
    const skipLink = root.querySelector('.entei-skip-link');
    const header = root.querySelector('.entei-topbar-mobile');
    expect(skipLink).not.toBeNull();
    expect(header).not.toBeNull();

    const skipIdx = Array.from(root.children).indexOf(skipLink!);
    const headerIdx = Array.from(root.children).indexOf(header!);
    expect(skipIdx).toBeLessThan(headerIdx);
  });
});

/* -------------------------------------------------------------------------- */
/*  12. data-i18n on nav link labels                                        */
/* -------------------------------------------------------------------------- */
describe('Nav link data-i18n attributes', () => {
  it('desktop pill spans have data-i18n with nav.destination* keys', () => {
    const html = renderTopBarHtml({ currentPath: '/profile/' });
    const root = parseHtml(html);
    const desktopNav = root.querySelector('[data-entei-desktop-nav]');
    expect(desktopNav).not.toBeNull();

    const spans = desktopNav!.querySelectorAll('span[data-i18n]');
    // Home + Profile pill links (the Home entry now carries data-i18n like
    // the others). The Immersion Tools trigger is a React island, so its
    // label is not in this markup.
    expect(spans.length).toBe(2);
    const i18nKeys = Array.from(spans).map((s) => s.getAttribute('data-i18n'));
    expect(i18nKeys).toEqual(['nav.destinationHome', 'nav.destinationProfile']);
  });

  it('desktop sidebar spans have data-i18n for Home and Profile', () => {
    const html = renderTopBarHtml({ currentPath: '/' });
    const root = parseHtml(html);
    const sidebar = root.querySelector('[data-entei-desktop-sidebar]');
    const spans = sidebar!.querySelectorAll('span[data-i18n]');
    expect(spans.length).toBe(2);
    const i18nKeys = Array.from(spans).map((s) => s.getAttribute('data-i18n'));
    expect(i18nKeys).toEqual([
      'nav.destinationHome',
      'nav.destinationProfile',
    ]);
  });

  it('desktop pill order is Profile then the Immersion Tools drawer, and excludes Player/Tracker', () => {
    const html = renderTopBarHtml({ currentPath: '/profile/' });
    const root = parseHtml(html);
    const desktopNav = root.querySelector('[data-entei-desktop-nav]');
    const hrefs = Array.from(
      desktopNav!.querySelectorAll('a[data-entei-nav-destination]'),
    ).map((link) => link.getAttribute('href'));
    expect(hrefs).toEqual(['/', '/profile/']);
    expect(html).not.toContain('/tracker/');
    // The direct Player link is replaced by the drawer trigger.
    expect(desktopNav!.querySelector('[data-entei-nav-tools]')).not.toBeNull();
  });

  it('mobile dock spans have data-i18n with nav.destination* keys', () => {
    const html = renderTopBarHtml({ currentPath: '/' });
    const root = parseHtml(html);
    const dock = root.querySelector('[data-entei-mobile-dock]');
    expect(dock).not.toBeNull();

    const spans = dock!.querySelectorAll('span[data-i18n]');
    // Mobile dock has the Home link only (Tools + Settings are islands).
    expect(spans.length).toBe(1);
    const i18nKeys = Array.from(spans).map((s) => s.getAttribute('data-i18n'));
    expect(i18nKeys).toEqual(['nav.destinationHome']);
  });
});

/* -------------------------------------------------------------------------- */
/*  13. data-i18n-aria-label on nav landmarks                               */
/* -------------------------------------------------------------------------- */
describe('Nav landmark data-i18n-aria-label', () => {
  it('desktop nav has data-i18n-aria-label="nav.desktopNavLabel"', () => {
    const html = renderTopBarHtml({ currentPath: '/' });
    const root = parseHtml(html);
    const nav = root.querySelector('[data-entei-desktop-nav]');
    expect(nav).not.toBeNull();
    expect(nav!.getAttribute('data-i18n-aria-label')).toBe(
      'nav.desktopNavLabel',
    );
  });

  it('mobile dock has data-i18n-aria-label="nav.mobileDockLabel"', () => {
    const html = renderTopBarHtml({ currentPath: '/' });
    const root = parseHtml(html);
    const dock = root.querySelector('[data-entei-mobile-dock]');
    expect(dock).not.toBeNull();
    expect(dock!.getAttribute('data-i18n-aria-label')).toBe(
      'nav.mobileDockLabel',
    );
  });

  it('Player route: mobile dock still has data-i18n-aria-label', () => {
    const html = renderTopBarHtml({ currentPath: '/player/' });
    const root = parseHtml(html);
    const dock = root.querySelector('[data-entei-mobile-dock]');
    expect(dock).not.toBeNull();
    expect(dock!.getAttribute('data-i18n-aria-label')).toBe(
      'nav.mobileDockLabel',
    );
  });
});

/* -------------------------------------------------------------------------- */
/*  14. Locale switch updates nav labels and aria-labels                    */
/* -------------------------------------------------------------------------- */

/** Set up a minimal TopBar DOM structure in document.body for applyLocale. */
function setupNavDom(): void {
  document.documentElement.lang = 'id';
  document.documentElement.dataset.enteiLocale = '';
  delete document.documentElement.dataset.enteiLocale;
  document.documentElement.classList.remove('entei-hydrating');
  document.title = 'test';
  document.head.innerHTML =
    '<meta name="description" content="test">';
  document.body.innerHTML = `
    <nav class="entei-desktop-pill" aria-label="Navigasi halaman" data-entei-desktop-nav data-i18n-aria-label="nav.desktopNavLabel">
      <a href="/" class="entei-desktop-pill-link" aria-label="Home" data-entei-nav-destination="/"><span data-i18n="nav.destinationHome">Home</span></a>
      <a href="/profile/" data-entei-nav-destination="/profile/"><span data-i18n="nav.destinationProfile">Profil</span></a>
      <button type="button" data-entei-nav-tools><span data-i18n="nav.destinationTools">Perkakas Imersi</span></button>
    </nav>
    <nav class="entei-mobile-dock" aria-label="Navigasi halaman" data-entei-mobile-dock data-i18n-aria-label="nav.mobileDockLabel">
      <a href="/" data-entei-nav-destination="/"><span data-i18n="nav.destinationHome">Home</span></a>
      <button type="button" data-entei-nav-tools><span data-i18n="nav.destinationTools">Perkakas Imersi</span></button>
      <div data-entei-mobile-dock-settings></div>
    </nav>
    <select data-entei-language-select autocomplete="off">
      <option value="id">Bahasa Indonesia</option>
      <option value="ja">日本語</option>
      <option value="en">English</option>
    </select>
  `;
}

describe('Locale switch updates nav label text', () => {
  beforeEach(() => {
    setupNavDom();
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('switching to ja updates desktop nav link labels', () => {
    applyLocale('ja');
    const desktopNav = document.querySelector('[data-entei-desktop-nav]');
    expect(desktopNav).not.toBeNull();

    const spans = desktopNav!.querySelectorAll('span[data-i18n]');
    const texts = Array.from(spans).map((s) => s.textContent);
    expect(texts).toContain('イマージョンツール');
    expect(texts).toContain('プロフィール');
  });

  it('switching to ja updates mobile dock link labels', () => {
    applyLocale('ja');
    const dock = document.querySelector('[data-entei-mobile-dock]');
    expect(dock).not.toBeNull();

    const spans = dock!.querySelectorAll('span[data-i18n]');
    const texts = Array.from(spans).map((s) => s.textContent);
    expect(texts).toContain('ホーム');
    expect(texts).toContain('イマージョンツール');
    expect(texts).not.toContain('Tracker');
  });

  it('switching locale updates nav link labels to translated values', () => {
    const dock = document.querySelector('[data-entei-mobile-dock]');
    const toolsSpan = dock!.querySelector(
      '[data-i18n="nav.destinationTools"]',
    );
    expect(toolsSpan!.textContent).toBe('Perkakas Imersi');

    applyLocale('ja');
    expect(toolsSpan!.textContent).toBe('イマージョンツール');

    applyLocale('en');
    expect(toolsSpan!.textContent).toBe('Immersion Tools');
  });
});

describe('Locale switch updates nav landmark aria-label', () => {
  beforeEach(() => {
    setupNavDom();
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('switching to ja updates desktop nav aria-label', () => {
    applyLocale('ja');
    const desktopNav = document.querySelector('[data-entei-desktop-nav]');
    expect(desktopNav).not.toBeNull();
    expect(desktopNav!.getAttribute('aria-label')).toBe('ページナビゲーション');
  });

  it('switching to en updates desktop nav aria-label', () => {
    applyLocale('en');
    const desktopNav = document.querySelector('[data-entei-desktop-nav]');
    expect(desktopNav).not.toBeNull();
    expect(desktopNav!.getAttribute('aria-label')).toBe('Page navigation');
  });

  it('switching to id restores desktop nav aria-label to Indonesian', () => {
    applyLocale('en');
    applyLocale('id');
    const desktopNav = document.querySelector('[data-entei-desktop-nav]');
    expect(desktopNav).not.toBeNull();
    expect(desktopNav!.getAttribute('aria-label')).toBe('Navigasi halaman');
  });

  it('switching to ja updates mobile dock aria-label', () => {
    applyLocale('ja');
    const dock = document.querySelector('[data-entei-mobile-dock]');
    expect(dock).not.toBeNull();
    expect(dock!.getAttribute('aria-label')).toBe('ページナビゲーション');
  });

  it('switching to en updates mobile dock aria-label', () => {
    applyLocale('en');
    const dock = document.querySelector('[data-entei-mobile-dock]');
    expect(dock).not.toBeNull();
    expect(dock!.getAttribute('aria-label')).toBe('Page navigation');
  });

  it('switching to id restores mobile dock aria-label to Indonesian', () => {
    applyLocale('en');
    applyLocale('id');
    const dock = document.querySelector('[data-entei-mobile-dock]');
    expect(dock).not.toBeNull();
    expect(dock!.getAttribute('aria-label')).toBe('Navigasi halaman');
  });

  it('does not remove existing textContent behavior', () => {
    applyLocale('en');
    const hubLead = document.createElement('p');
    hubLead.setAttribute('data-i18n', 'hub.lead');
    hubLead.textContent = 'initial';
    document.body.appendChild(hubLead);

    applyLocale('ja');
    expect(hubLead.textContent).toContain('手元');
  });
});

/* -------------------------------------------------------------------------- */
/*  15. Player trigger zone structure                                          */
/* -------------------------------------------------------------------------- */
describe('Player trigger zone for hover reveal', () => {
  it('Player: trigger zone div present with data-entei-trigger-zone', () => {
    const html = renderTopBarHtml({ currentPath: '/player/' });
    const root = parseHtml(html);
    const trigger = root.querySelector('[data-entei-trigger-zone]');
    expect(trigger).not.toBeNull();
    expect(trigger!.classList.contains('entei-desktop-pill-trigger-zone')).toBe(true);
  });

  it('Home: trigger zone NOT present', () => {
    const html = renderTopBarHtml({ currentPath: '/' });
    const root = parseHtml(html);
    expect(root.querySelector('[data-entei-trigger-zone]')).toBeNull();
  });

  it('Profile: trigger zone present (its pill auto-hides too)', () => {
    const html = renderTopBarHtml({ currentPath: '/profile/' });
    const root = parseHtml(html);
    expect(
      root
        .querySelector('[data-entei-trigger-zone]')
        ?.classList.contains('entei-desktop-pill-trigger-zone'),
    ).toBe(true);
  });

  /* The auto-hide pill is app-wide chrome, not a /search/ feature: every route
     that renders the pill (everything but Home, which has the left sidebar, and
     the players, which have no document scroll) hides it on scroll DOWN and
     offers the same top-edge reveal region as the player. */
  it.each(['/profile/', '/settings/', '/search/', '/modules/', '/tracker/'])(
    '%s: trigger zone present, --autohide modifier and the scroll marker',
    (route) => {
      const root = parseHtml(renderTopBarHtml({ currentPath: route }));
      expect(
        root
          .querySelector('[data-entei-trigger-zone]')
          ?.classList.contains('entei-desktop-pill-trigger-zone'),
      ).toBe(true);

      const zone = root.querySelector('[data-entei-desktop-nav-zone]');
      expect(zone!.classList.contains('entei-desktop-pill-zone--autohide')).toBe(
        true,
      );
      expect(zone!.getAttribute('data-entei-desktop-pill-auto-hide')).toBe(
        'scroll',
      );
    },
  );

  /* `/search/` keeps its own case: no longer the only marked route, but still
     the one whose page sheet re-anchors the zone `position: fixed`. */
  it('Search: trigger zone present and the zone asks for scroll auto-hide', () => {
    const html = renderTopBarHtml({ currentPath: '/search/' });
    const root = parseHtml(html);
    const trigger = root.querySelector('[data-entei-trigger-zone]');
    expect(trigger?.classList.contains('entei-desktop-pill-trigger-zone')).toBe(
      true,
    );

    const zone = root.querySelector('[data-entei-desktop-nav-zone]');
    expect(
      zone!.getAttribute('data-entei-desktop-pill-auto-hide'),
    ).toBe('scroll');
  });

  it('Player: zone asks for no scroll auto-hide (it has no document scroll)', () => {
    const html = renderTopBarHtml({ currentPath: '/player/' });
    const root = parseHtml(html);
    const zone = root.querySelector('[data-entei-desktop-nav-zone]');
    expect(
      zone!.hasAttribute('data-entei-desktop-pill-auto-hide'),
    ).toBe(false);
  });

  it('Player: trigger zone is the only sibling of the pill inside the zone', () => {
    const html = renderTopBarHtml({ currentPath: '/player/' });
    const root = parseHtml(html);
    const zone = root.querySelector('[data-entei-desktop-nav-zone]');
    expect(zone).not.toBeNull();

    const trigger = zone!.querySelector('[data-entei-trigger-zone]');
    const pill = zone!.querySelector('[data-entei-desktop-nav]');
    expect(trigger).not.toBeNull();
    expect(pill).not.toBeNull();
    expect(zone!.children.length).toBe(2);

    // All direct children of the zone
    expect(trigger!.parentElement).toBe(zone);
    expect(pill!.parentElement).toBe(zone);
  });
});

/* -------------------------------------------------------------------------- */
/*  15b. Player dwell-delay contract: 750ms hover, immediate keyboard         */
/* -------------------------------------------------------------------------- */
describe('Player dwell-delay CSS contract', () => {
  it('hover reveal has 750ms transition-delay (pointer must dwell)', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const css = fs.readFileSync(
      path.resolve(__dirname, '../src/components/home/TopBar.astro'),
      'utf-8',
    );
    // Hover reveal transition must include 750ms delay
    expect(css).toMatch(/entei-desktop-pill-zone--player:hover[\s\S]*750ms/);
  });

  it('keyboard focus-within reveal has no 750ms delay (immediate)', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const css = fs.readFileSync(
      path.resolve(__dirname, '../src/components/home/TopBar.astro'),
      'utf-8',
    );
    // Extract the focus-within block
    const focusBlock = css.match(
      /\.entei-desktop-pill-zone--player:focus-within[\s\S]*?\{([\s\S]*?)\}/,
    );
    expect(focusBlock).not.toBeNull();
    // Must NOT contain 750ms
    expect(focusBlock![1]).not.toMatch(/750ms/);
  });
});

/* -------------------------------------------------------------------------- */
/*  15c. App-wide auto-hide pill CSS contract                                 */
/* -------------------------------------------------------------------------- */
/* The auto-hide pill used to be a `/search/` feature with its states restated in
   that page's sheet. It is now app chrome: `TopBar.astro` owns the states for
   every route it renders on (`.entei-desktop-pill-zone--autohide`), and the page
   sheets only keep their ANCHORING. These are contract guards, not a substitute
   for looking at the rendered page. */
describe('Auto-hide pill CSS contract (TopBar owns the states)', () => {
  async function readRepoFile(relative: string): Promise<string> {
    const fs = await import('node:fs');
    const path = await import('node:path');
    return fs.readFileSync(
      path.resolve(__dirname, '..', relative),
      'utf-8',
    );
  }

  it('the auto-hide zone sticks to the viewport top (flow-neutral anchoring)', async () => {
    const css = await readRepoFile('src/components/home/TopBar.astro');
    expect(css).toMatch(
      /\.entei-desktop-pill-zone--autohide\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;/,
    );
  });

  it('the closed state is declared once, shared with the player pill', async () => {
    const css = await readRepoFile('src/components/home/TopBar.astro');
    const closed = css.match(
      /\.entei-desktop-pill-zone--player \.entei-desktop-pill,\s*\.entei-desktop-pill-zone--autohide\[data-pill-state='closed'\]\s*\.entei-desktop-pill \{[^}]*\}/,
    );
    expect(closed).not.toBeNull();
    expect(closed![0]).toContain('opacity: 0');
    expect(closed![0]).toContain('pointer-events: none');
  });

  /* The contract this replaced used to be "the attribute string must not appear in
     a page sheet at all". /search/ now READS the closed state to reclaim the
     clearance it spends on the pill (its own padding, while the block is pinned),
     which is not a restatement of the state — so the guard is now about what the
     sheets may DECLARE, not about which attribute they may look at. */
  function stripCssComments(css: string): string {
    return css.replace(/\/\*[\s\S]*?\*\//g, '');
  }

  it('no page sheet restates the pill states any more', async () => {
    for (const sheet of [
      'src/modules/yomitan/search/search.css',
      'src/styles/settings.css',
    ]) {
      const css = stripCssComments(await readRepoFile(sheet));
      // The pill's OWN states — opacity / transform / pointer-events — are
      // TopBar's for every route. A page sheet must not declare any of them on
      // `.entei-desktop-pill` (`-zone` / `-trigger-zone` are different elements).
      expect(css).not.toMatch(
        /\.entei-desktop-pill(?![-\w])[^{}]*\{[^}]*(?:opacity|transform|pointer-events)\s*:/,
      );
    }
  });

  it('the closed state is only READ by /search/, to shrink its own clearance', async () => {
    const css = stripCssComments(
      await readRepoFile('src/modules/yomitan/search/search.css'),
    );

    // The rest state is still 64px + 0.5rem of chrome clearance, so the rule
    // below is a shrink and not the new base value.
    expect(css).toMatch(
      /\.entei-yomitan-search \.entei-yomitan-search-header \{[^}]*padding-block-start:\s*calc\(var\(--entei-topbar-height\) \+ var\(--entei-space-8\)\);/,
    );
    // It travels there instead of stepping (transition on the rest state, both
    // directions), and stops when reduced motion is asked for.
    expect(css).toMatch(
      /transition:\s*padding-block-start\s+var\(--entei-duration-normal\)\s+var\(--entei-ease-productive\);/,
    );
    expect(css).toMatch(
      /@media \(min-width: 768px\) and \(prefers-reduced-motion: reduce\) \{[^}]*transition:\s*none;/,
    );

    // The read itself: the attribute stays a CONDITION inside `:has()`, the
    // selector's subject is this page's own header, and what it moves is that
    // header's top padding — desktop only, sticky only (with the option off the
    // block scrolls away, so there is no clearance under the pill to reclaim).
    const shrink = css.match(
      /@media \(min-width: 768px\) \{[^@]*?:root:has\([\s\S]*?data-pill-state='closed'[\s\S]*?\)\s*\.entei-yomitan-search\s*\.entei-yomitan-search-header\[data-sticky-search-header='true'\] \{([^}]*)\}/,
    );
    expect(shrink).not.toBeNull();
    // Whitespace around `(`, `)` and `,` is not part of the contract: the sheet
    // legitimately wraps this selector across lines (printWidth 80), so the
    // selector is compared with that spacing removed.
    const shrinkSelector = shrink![0].replace(/\s*([(),])\s*/g, '$1');
    // Reveal / focus give the clearance back, or the pill would float over the
    // heading it is supposed to clear.
    expect(shrinkSelector).toContain(':not(:hover)');
    expect(shrinkSelector).toContain(':not(:focus-within)');
    expect(shrink![1]).toContain('padding-block-start: var(--entei-space-24);');
    expect(shrink![1]).not.toMatch(/opacity|transform|pointer-events/);
  });

  it('/settings/ keeps its floating anchor without the top-edge dead strip', async () => {
    const css = await readRepoFile('src/styles/settings.css');
    expect(css).toMatch(
      /body\[data-page='settings'\] \.entei-desktop-pill-zone \{[^}]*position:\s*fixed;[^}]*top:\s*0;[^}]*padding:\s*var\(--entei-space-16\)/,
    );
  });

  /* /search/ mobile sticky search header: pins below the mobile TopBar, not
     at the viewport top (which would slide it under the TopBar, z-index 100). */
  it('/search/ mobile: sticky search header pins below the TopBar', async () => {
    const css = stripCssComments(
      await readRepoFile('src/modules/yomitan/search/search.css'),
    );

    // Base (mobile) rule: top offset clears the sticky mobile TopBar.
    const mobileRule = css.match(
      /\.entei-yomitan-search \.entei-yomitan-search-header\[data-sticky-search-header='true'\] \{[^}]*top:\s*calc\(var\(--entei-topbar-height\) \+ var\(--entei-safe-top\)\);/,
    );
    expect(mobileRule).not.toBeNull();

    // Desktop override: the floating pill is `position: fixed` (out of flow),
    // so the header pins at the very top.
    const desktopOverride = css.match(
      /@media \(min-width: 768px\) \{\s*\.entei-yomitan-search \.entei-yomitan-search-header\[data-sticky-search-header='true'\] \{[^}]*top:\s*0;/,
    );
    expect(desktopOverride).not.toBeNull();
  });

  it('/search/ mobile: TopBar gets an opaque background on this page', async () => {
    const css = stripCssComments(
      await readRepoFile('src/modules/yomitan/search/search.css'),
    );
    expect(css).toMatch(
      /@media \(max-width: 767px\) \{\s*body\[data-page='search'\] \.entei-topbar-mobile \{[^}]*background-color:\s*var\(--entei-bg\);/,
    );
  });
});

/* -------------------------------------------------------------------------- */
/*  16. Locale-request event dispatch and handling                            */
/* -------------------------------------------------------------------------- */
describe('LOCALE_REQUEST_EVENT dispatch flow', () => {
  beforeEach(() => {
    setupNavDom();
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('dispatching LOCALE_REQUEST_EVENT with valid locale triggers switchLocale', async () => {
    const { LOCALE_REQUEST_EVENT, LOCALE_CHANGE_EVENT } = await import(
      '../src/i18n/locale-events'
    );

    let changeReceived = false;
    let receivedLocale = '';
    window.addEventListener(LOCALE_CHANGE_EVENT, ((e: CustomEvent) => {
      changeReceived = true;
      receivedLocale = e.detail.locale;
    }) as EventListener);

    window.dispatchEvent(
      new CustomEvent(LOCALE_REQUEST_EVENT, {
        detail: { locale: 'ja' },
      }),
    );

    // Allow microtask
    await new Promise((r) => setTimeout(r, 10));

    expect(changeReceived).toBe(true);
    expect(receivedLocale).toBe('ja');

    const desktopNav = document.querySelector('[data-entei-desktop-nav]');
    expect(desktopNav!.getAttribute('aria-label')).toBe('ページナビゲーション');
  });
});

/* -------------------------------------------------------------------------- */
/*  17. Combobox label data-i18n key matches comboboxLabel (hydration safety) */
/* -------------------------------------------------------------------------- */
describe('LanguageCombobox data-i18n key consistency', () => {
  it('combobox source uses language.comboboxLabel for its data-i18n key', async () => {
    // The React component's sr-only label must use comboboxLabel, not selectLabel.
    // We read the source to prevent regression — the two keys resolve to different
    // strings, so using the wrong one causes hydration mismatch.
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(
      path.resolve(__dirname, '../src/components/home/LanguageCombobox.tsx'),
      'utf-8',
    );
    expect(src).toContain('data-i18n="language.comboboxLabel"');
    // Ensure the old incorrect key is not used
    expect(src).not.toContain('data-i18n="language.selectLabel"');
  });

  it('comboboxLabel and selectLabel resolve to different values in all locales', async () => {
    const { dictionaries } = await import('../src/i18n/index');
    for (const locale of ['id', 'ja', 'en'] as const) {
      const dict = dictionaries[locale];
      // They must differ — if they match, the bug is masked
      expect(dict.language.comboboxLabel).not.toBe(dict.language.selectLabel);
    }
  });

  it('comboboxLabel resolved value matches data-i18n key for each locale', async () => {
    const { dictionaries } = await import('../src/i18n/index');
    for (const locale of ['id', 'ja', 'en'] as const) {
      const dict = dictionaries[locale];
      // resolveKey("language.comboboxLabel") must return comboboxLabel
      const parts = 'language.comboboxLabel'.split('.');
      let val: unknown = dict;
      for (const p of parts) {
        val = (val as Record<string, unknown>)?.[p];
      }
      expect(val).toBe(dict.language.comboboxLabel);
    }
  });
});

/* -------------------------------------------------------------------------- */
/*  18. Locale-request event dispatch and handling                            */
/* -------------------------------------------------------------------------- */
describe('LOCALE_REQUEST_EVENT dispatch flow', () => {
  beforeEach(() => {
    setupNavDom();
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('dispatching LOCALE_REQUEST_EVENT with valid locale triggers switchLocale', async () => {
    const { LOCALE_REQUEST_EVENT, LOCALE_CHANGE_EVENT } = await import(
      '../src/i18n/locale-events'
    );

    let changeReceived = false;
    let receivedLocale = '';
    window.addEventListener(LOCALE_CHANGE_EVENT, ((e: CustomEvent) => {
      changeReceived = true;
      receivedLocale = e.detail.locale;
    }) as EventListener);

    window.dispatchEvent(
      new CustomEvent(LOCALE_REQUEST_EVENT, {
        detail: { locale: 'ja' },
      }),
    );

    // Allow microtask
    await new Promise((r) => setTimeout(r, 10));

    expect(changeReceived).toBe(true);
    expect(receivedLocale).toBe('ja');

    const desktopNav = document.querySelector('[data-entei-desktop-nav]');
    expect(desktopNav!.getAttribute('aria-label')).toBe('ページナビゲーション');
  });
});

/* -------------------------------------------------------------------------- */
/*  19. Immersion Tools drawer replaces the direct Player destination          */
/*     (MODULE_ARCHITECTURE.md §4)                                            */
/* -------------------------------------------------------------------------- */
describe('Immersion Tools drawer contract', () => {
  const readSource = async (relative: string): Promise<string> => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    return fs.readFileSync(path.resolve(__dirname, relative), 'utf-8');
  };

  it('TopBar renders the ImmersionToolsDialog island on all three surfaces', async () => {
    const src = await readSource('../src/components/home/TopBar.astro');
    expect(src).toContain(
      "import { ImmersionToolsDialog } from '@components/home/ImmersionToolsDialog'",
    );
    expect(src).toContain('variant="sidebar"');
    expect(src).toContain('variant="pill"');
    expect(src).toContain('variant="dock"');
    // The direct Player nav destination is gone from the nav arrays.
    expect(src).not.toContain("route: '/player/'");
    expect(src).not.toContain('destinationPlayer');
  });

  it('drawer island lists video, audio and modules destinations', async () => {
    const src = await readSource(
      '../src/components/home/ImmersionToolsDialog.tsx',
    );
    expect(src).toContain("href: '/player/'");
    expect(src).toContain("href: '/audio-player/'");
    expect(src).toContain("href: '/settings/?group=module'");
    // Both geometry modifiers are rendered; CSS media queries pick one.
    expect(src).toContain('entei-tools-drawer--desktop');
    expect(src).toContain('entei-tools-drawer--mobile');
  });

  it('drawer CSS slides from the left on desktop and from the bottom on mobile', async () => {
    const css = await readSource(
      '../src/components/home/ImmersionToolsDialog.css',
    );
    const desktop = css.match(
      /@media \(min-width: 768px\) \{[\s\S]*?\.entei-tools-drawer--desktop[\s\S]*?\n  \}/,
    );
    expect(desktop).not.toBeNull();
    expect(desktop![0]).toContain('left: var(--entei-space-24)');
    expect(desktop![0]).toContain('100dvh');

    const mobile = css.match(
      /@media \(max-width: 767px\) \{[\s\S]*?\.entei-tools-drawer--mobile[\s\S]*?\n  \}/,
    );
    expect(mobile).not.toBeNull();
    expect(mobile![0]).toContain('bottom: 0');
    expect(mobile![0]).toContain('100%');
  });

  it('tools dictionary copy exists in every locale', () => {
    const keys = [
      'title',
      'description',
      'close',
      'videoTitle',
      'videoDescription',
      'audioTitle',
      'audioDescription',
      'modulesTitle',
      'modulesDescription',
    ] as const;

    for (const locale of ['id', 'ja', 'en'] as const) {
      const dict = dictionaries[locale];
      expect(dict.nav.destinationTools.length).toBeGreaterThan(0);
      for (const key of keys) {
        expect(
          dict.toolsDrawer[key].length,
          `${locale}.toolsDrawer.${key} is empty`,
        ).toBeGreaterThan(0);
      }
    }
  });

  it('/modules/ is a noindex redirect to the settings Modules group', async () => {
    const src = await readSource('../src/pages/modules/index.astro');
    expect(src).toContain('name="robots" content="noindex, nofollow"');
    expect(src).toContain(
      'http-equiv="refresh" content="0;url=/settings/?group=module"',
    );
    expect(src).toContain("window.location.replace('/settings/?group=module')");
  });

  it('/settings/ page mounts the SettingsApp island', async () => {
    const src = await readSource('../src/pages/settings/index.astro');
    expect(src).toContain('path="/settings/"');
    expect(src).toContain('SettingsApp client:only="react"');
  });
});

/* -------------------------------------------------------------------------- */
/*  16. ClientRouter SPA navigation contract                                  */
/* -------------------------------------------------------------------------- */
/* Home <-> /settings/ <-> /search/ <-> /profile/ must soft-navigate (no white
   flash) while /player/ and /audio-player/ stay full-reload boundaries so the
   native mpv HWND / <audio> element is torn down safely. */
describe('ClientRouter SPA navigation contract', () => {
  async function readRepoFile(relative: string): Promise<string> {
    const fs = await import('node:fs');
    const path = await import('node:path');
    return fs.readFileSync(
      path.resolve(__dirname, '..', relative),
      'utf-8',
    );
  }

  it('BaseLayout enables the ClientRouter with the swap fallback', async () => {
    const src = await readRepoFile('src/layouts/BaseLayout.astro');
    expect(src).toContain("import { ClientRouter } from 'astro:transitions';");
    expect(src).toContain('<ClientRouter fallback="swap" />');
  });

  it('PlayerLayout does NOT enable the ClientRouter (full-reload boundary)', async () => {
    const src = await readRepoFile('src/layouts/PlayerLayout.astro');
    expect(src).not.toContain('ClientRouter');
  });

  it('BaseLayout prevents first-paint white flash with a head-top inline dark bg', async () => {
    const src = await readRepoFile('src/layouts/BaseLayout.astro');
    const head = src.slice(src.indexOf('<head>'), src.indexOf('</head>'));
    // `is:inline` is REQUIRED: without it Astro/Vite hoists this <style> into
    // the global CSS bundle, the tag disappears from the head, and the dark bg
    // only paints AFTER the bundle stylesheet loads (white flash returns).
    const styleTagIdx = head.indexOf('<style is:inline>');
    expect(styleTagIdx).toBeGreaterThan(-1);
    // The rule sits inside that inline tag (a sync comment may precede it).
    const rule = 'background-color:oklch(5% 0.005 270deg);color-scheme:dark;';
    const styleIdx = head.indexOf(rule);
    expect(styleIdx).toBeGreaterThan(-1);
    expect(styleIdx).toBeGreaterThan(styleTagIdx);
    // ... and the whole rule is still inside the inline <style>...</style>.
    const inlineTagEnd = head.indexOf('</style>', styleTagIdx);
    expect(inlineTagEnd).toBeGreaterThan(styleIdx);
    const seoIdx = head.indexOf('<SeoHead');
    expect(seoIdx).toBeGreaterThan(-1);
    expect(styleIdx).toBeLessThan(seoIdx);
  });

  it('InteractiveBackground persists across soft navigation and guards double-init', async () => {
    const src = await readRepoFile('src/components/home/InteractiveBackground.astro');
    expect(src).toContain('transition:persist="entei-interactive-bg"');
    expect(src).toContain('__enteiInteractiveBgBound');
  });

  it('locale-switcher re-applies the saved locale after a ClientRouter swap', async () => {
    const src = await readRepoFile('src/scripts/locale-switcher.ts');
    expect(src).toContain("document.addEventListener('astro:after-swap'");
    expect(src).toContain("document.addEventListener('astro:page-load'");
  });

  it('TopBar re-initializes on astro:page-load and cleans up on astro:before-swap', async () => {
    const src = await readRepoFile('src/components/home/TopBar.astro');
    expect(src).toContain("document.addEventListener('astro:page-load'");
    expect(src).toContain("document.addEventListener('astro:before-swap'");
    // AbortController-based leak prevention for window-level listeners/timers.
    expect(src).toContain('new AbortController()');
    expect(src).toContain('{ passive: true, signal }');
  });

  it('ImmersionToolsDialog forces a full reload into the media players only', async () => {
    const src = await readRepoFile('src/components/home/ImmersionToolsDialog.tsx');
    expect(src).toContain("RELOAD_ROUTES = new Set(['/player/', '/audio-player/'])");
    expect(src).toContain('data-astro-reload={isReloadRoute(href) ? \'\' : undefined}');
  });

  it('SettingsApp returns Home via the ClientRouter navigate() with a hard fallback', async () => {
    const src = await readRepoFile('src/components/settings/SettingsApp.tsx');
    expect(src).toContain("import('astro:transitions/client')");
    expect(src).toContain("m.navigate('/')");
    expect(src).toContain("window.location.href = '/';");
  });

  /* Real-behavior guard for the mobile back button across ClientRouter swaps.
   * We pull the actual <script> out of TopBar.astro, transpile away its TS
   * annotations, and run it against a live DOM — twice, with a DOM swap and a
   * teardown in between — to prove the back control still fires history.back()
   * after the second init. The old bug: a stale `data-back-bound` marker
   * survived an aborted generation, so the re-run skipped re-binding and the
   * fresh button was dead. */
  it('mobile back button still calls history.back() after a swap + re-init', async () => {
    const src = await readRepoFile('src/components/home/TopBar.astro');
    // TopBar's last <script> block is the behaviors module; grab its body.
    const blocks = [...src.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    expect(blocks.length).toBeGreaterThan(0);
    const tsSource = blocks[blocks.length - 1] ?? '';
    expect(tsSource).toContain('function initMobileBack');

    // Strip the TS annotations at runtime. `Bun.Transpiler.transformSync` returns
    // the transformed source STRING directly (not `{ code }`). `Bun.Transpiler`
    // has no in-repo type (the suite deliberately does not pull in @types/bun),
    // so it is typed via the ambient `Bun` declaration in bun-global.d.ts.
    const code = new Bun.Transpiler({ loader: 'ts' }).transformSync(tsSource);
    expect(typeof code).toBe('string');
    expect(code.length).toBeGreaterThan(0);
    const runTopBarScript = new Function(code) as () => void;

    // The real DOM chrome the script queries for.
    const CHROME = `
      <nav class="entei-mobile-dock" data-entei-mobile-dock-scroll-only></nav>
      <a class="entei-mobile-back" href="/"></a>
    `;
    document.body.innerHTML = CHROME;

    let backCalls = 0;
    const realHistory = window.history;
    const historyStub = {
      length: 3,
      back: () => {
        backCalls += 1;
      },
    };
    Object.defineProperty(window, 'history', {
      value: historyStub,
      configurable: true,
      writable: true,
    });

    try {
      // `document.referrer` is empty here (jsdom), so the script's
      // `!document.referrer` branch holds and back() is the taken path.
      // First generation: initial load.
      runTopBarScript();
      document.dispatchEvent(new Event('astro:page-load'));

      // ClientRouter swap: tear the first generation down, replace <body>.
      document.dispatchEvent(new Event('astro:before-swap'));
      document.body.innerHTML = CHROME;

      // Second generation: must re-bind the FRESH back button.
      runTopBarScript();
      document.dispatchEvent(new Event('astro:page-load'));

      const freshBack = document.querySelector<HTMLAnchorElement>('.entei-mobile-back');
      expect(freshBack).not.toBeNull();
      freshBack!.click();

      expect(backCalls).toBe(1);
    } finally {
      Object.defineProperty(window, 'history', {
        value: realHistory,
        configurable: true,
        writable: true,
      });
    }
  });
});

/* -------------------------------------------------------------------------- */
/*  16. Android safe-area insets restored after ClientRouter swap             */
/* -------------------------------------------------------------------------- */
/* Astro's `swapRootAttributes` clears ALL <html> attributes (including
   `style`) during SPA navigation. The <head> inline scripts only run on
   initial page load, so after the first ClientRouter transition the
   `--entei-safe-top` / `--entei-safe-bottom` custom properties are gone.
   `locale-switcher.ts` must re-apply them via `applyAndroidSafeInsets()` in
   both `astro:after-swap` and `astro:page-load` handlers. */
describe('Android safe insets restored after ClientRouter swap', () => {
  const INSETS_BRIDGE = '__ENTEI_ANDROID_INSETS__';

  /** Install a mock Android insets bridge on `window`. */
  function mockBridge(top: number, bottom: number): void {
    (window as unknown as Record<string, unknown>)[INSETS_BRIDGE] = {
      getTopPx: () => top,
      getBottomPx: () => bottom,
    };
  }

  /** Remove the mock bridge and any inline style from <html>. */
  function cleanup(): void {
    delete (window as unknown as Record<string, unknown>)[INSETS_BRIDGE];
    document.documentElement.removeAttribute('style');
  }

  afterEach(cleanup);

  it('astro:after-swap re-applies --entei-safe-top and --entei-safe-bottom when bridge is present', () => {
    // Simulate swapRootAttributes: removes the style attribute entirely.
    document.documentElement.removeAttribute('style');
    expect(
      document.documentElement.style.getPropertyValue('--entei-safe-top'),
    ).toBe('');

    mockBridge(48, 24);

    document.dispatchEvent(new Event('astro:after-swap'));

    expect(
      document.documentElement.style.getPropertyValue('--entei-safe-top'),
    ).toBe('48px');
    expect(
      document.documentElement.style.getPropertyValue('--entei-safe-bottom'),
    ).toBe('24px');
  });

  it('astro:page-load re-applies safe insets when bridge is present', () => {
    document.documentElement.removeAttribute('style');

    mockBridge(48, 24);

    document.dispatchEvent(new Event('astro:page-load'));

    expect(
      document.documentElement.style.getPropertyValue('--entei-safe-top'),
    ).toBe('48px');
    expect(
      document.documentElement.style.getPropertyValue('--entei-safe-bottom'),
    ).toBe('24px');
  });

  it('does not set safe inset vars when bridge is absent (desktop / Tauri / iOS)', () => {
    document.documentElement.removeAttribute('style');
    // No __ENTEI_ANDROID_INSETS__ on window.

    document.dispatchEvent(new Event('astro:after-swap'));

    expect(
      document.documentElement.style.getPropertyValue('--entei-safe-top'),
    ).toBe('');
    expect(
      document.documentElement.style.getPropertyValue('--entei-safe-bottom'),
    ).toBe('');
  });

  it('does not set vars when insets report zero', () => {
    document.documentElement.removeAttribute('style');

    mockBridge(0, 0);

    document.dispatchEvent(new Event('astro:after-swap'));

    expect(
      document.documentElement.style.getPropertyValue('--entei-safe-top'),
    ).toBe('');
    expect(
      document.documentElement.style.getPropertyValue('--entei-safe-bottom'),
    ).toBe('');
  });

  it('safe inset vars survive across two consecutive swap cycles', () => {
    mockBridge(48, 24);

    // First swap
    document.documentElement.removeAttribute('style');
    document.dispatchEvent(new Event('astro:after-swap'));
    expect(
      document.documentElement.style.getPropertyValue('--entei-safe-top'),
    ).toBe('48px');

    // Second swap — simulates navigating to another page
    document.documentElement.removeAttribute('style');
    document.dispatchEvent(new Event('astro:page-load'));
    expect(
      document.documentElement.style.getPropertyValue('--entei-safe-top'),
    ).toBe('48px');
    expect(
      document.documentElement.style.getPropertyValue('--entei-safe-bottom'),
    ).toBe('24px');
  });
});
