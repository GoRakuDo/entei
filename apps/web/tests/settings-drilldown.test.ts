/**
 * Settings mobile drill-down contract (unit, source-level).
 * ---------------------------------------------------------------------------
 * The `/settings/` shell has two layouts driven by ONE state:
 *
 * - Desktop (≥768px): always two panes, so a bare `/settings/` URL must still
 *   paint General in the content pane (`effectiveGroup` fallback).
 * - Mobile (<768px): the bare `/settings/` URL IS the full-screen menu of
 *   groups. Selecting a group drills into its detail pane — the Modul row
 *   included, so a phone can reach the ON/OFF module shelf — while the
 *   chevron button beside it opens the inline child list.
 *
 * These are the invariants that were broken before (the bare URL used to
 * resolve straight to `general`, so mobile opened General's detail pane and
 * never showed the menu). They are asserted against the shipped source because
 * the behaviour is a pure state/URL mapping with no runtime seam to import.
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const readRepoFile = (relative: string): string =>
  fs.readFileSync(path.resolve(__dirname, '..', relative), 'utf-8');

const appSource = readRepoFile('src/components/settings/SettingsApp.tsx');
const settingsCss = readRepoFile('src/styles/settings.css');

/** Slice a top-level function/const body out of a source file. */
function bodyOf(source: string, signature: string): string {
  const start = source.indexOf(signature);
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf('\n}', start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

/** Slice the `@media (max-width: 767px)` block that contains `marker`.
 *  Nested rules are indented, so a `}` at column 0 closes the media block. */
function mobileBlockContaining(source: string, marker: string): string {
  const header = '@media (max-width: 767px) {';
  for (let at = source.indexOf(header); at !== -1; ) {
    const end = source.indexOf('\n}', at);
    expect(end).toBeGreaterThan(at);
    const block = source.slice(at, end);
    if (block.includes(marker)) return block;
    at = source.indexOf(header, at + 1);
  }
  throw new Error(`no mobile block contains ${marker}`);
}

describe('Settings mobile drill-down — selection state', () => {
  it('a bare /settings/ URL is the MENU, not General', () => {
    const body = bodyOf(appSource, 'function readSelectionFromUrl()');
    // No default group: the mobile menu screen is `group: null`.
    expect(body).not.toContain("group: 'general'");
    expect(body).toContain('{ group: null, item: null }');
  });

  it('the mobile menu depth is exactly "no group selected"', () => {
    const body = bodyOf(appSource, 'function isMobileMenu(');
    expect(body).toContain('return selection.group === null;');
  });

  it('desktop resolves a missing group to General at render time', () => {
    // `isMobile ? null : 'general'` — desktop keeps both panes, mobile keeps
    // the menu. A plain `?? 'general'` would re-break the mobile menu.
    expect(appSource).toMatch(
      /selection\.group \?\? \(isMobile \? null : 'general'\)/,
    );
  });

  it('navigating to the menu pushes the parameterless /settings/ URL', () => {
    const body = bodyOf(appSource, 'const navigate = useCallback(');
    expect(body).toContain("query === '' ? '/settings/' : `/settings/?${query}`");
    // No `group` param is written for the menu (it would re-open a detail).
    expect(body).toContain('if (group !== null) {');
  });
});

describe('Settings mobile drill-down — back navigation', () => {
  const back = appSource.slice(appSource.indexOf('function backToMenu()'));

  it('embedded top-level ← closes the modal via onClose', () => {
    // The top-level `Pengaturan` screen inside the player modal shows the
    // same ← control, wired to `onClose` (the dialog's close callback).
    expect(appSource).toContain(
      'embedded && selection.group === null ? (',
    );
    expect(appSource).toContain('onClick={() => onClose?.()}');
  });

  it('standalone /settings/ top level keeps its leave-page back path', () => {
    // Outside embedded mode the header falls through to `backToMenu` (the
    // page-leaving path), never to `onClose`.
    expect(appSource).toMatch(
      /\)\s*:\s*\(\s*<button[\s\S]*?onClick=\{backToMenu\}/,
    );
  });

  it('a module settings page backs out to the Modules grid', () => {
    expect(back).toContain("navigate('module', null, { replace: true, fromMenu })");
  });

  it('any group backs out to the top-level menu', () => {
    expect(back).toContain('navigate(null, null, { replace: true })');
  });

  it('returning to the menu does not stack a second menu entry', () => {
    // When the entry below IS the menu, "←" pops instead of pushing — so the
    // menu's own "←" leaves the page instead of re-entering the pane.
    expect(back).toContain('if (fromMenu) {');
    expect(back).toContain('window.history.back()');
  });

  it('the top-level menu backs out of the settings page entirely', () => {
    expect(back).toContain("window.location.href = '/'");
  });
});

describe('Settings mobile drill-down — Modul row (drill-in + accordion)', () => {
  it('tapping Modul on mobile drills into the Modules screen', () => {
    const start = appSource.indexOf('if (isMobile) {');
    expect(start).toBeGreaterThan(-1);
    const branch = appSource.slice(start, start + 400);
    // Was `toggleModuleExpanded()` — a dead end: the shelf was unreachable.
    expect(branch).toContain("navigate('module', null);");
    expect(branch).toContain('return;');
    expect(branch).not.toContain('toggleModuleExpanded();');
  });

  it('the chevron is its own sibling button, not nested in the label button', () => {
    // A <button> inside a <button> is invalid HTML and unreachable by
    // keyboard/screen readers, so the row is a flex container of two buttons.
    expect(appSource).toContain('className="entei-settings-nav-row"');
    const toggleStart = appSource.indexOf(
      'className="entei-settings-nav-chevron-toggle"',
    );
    expect(toggleStart).toBeGreaterThan(-1);
    const toggle = appSource.slice(toggleStart, toggleStart + 500);
    expect(toggle).toContain('onClick={toggleModuleExpanded}');
    expect(toggle).toContain('aria-expanded={moduleExpanded}');
    expect(toggle).toContain('aria-controls={childrenId}');
  });

  it('the mobile stylesheet keeps the chevron and child list visible', () => {
    // Both used to be `display: none` under the mobile breakpoint, which is
    // what made the Modul row a dead end on phones. The desktop collapsed
    // rail still hides them (a different, scoped rule).
    const mobile = mobileBlockContaining(
      settingsCss,
      ".entei-settings-shell[data-depth='menu']",
    );
    expect(mobile).not.toMatch(
      /\.entei-settings-nav-chevron\s*\{\s*display:\s*none/,
    );
    expect(mobile).not.toMatch(
      /\.entei-settings-nav-children\s*\{\s*display:\s*none/,
    );
  });

  it('menu and detail panes still toggle from data-depth', () => {
    expect(settingsCss).toContain(
      ".entei-settings-shell[data-depth='menu'] .entei-settings-content",
    );
    expect(settingsCss).toContain(
      ".entei-settings-shell[data-depth='detail'] .entei-settings-nav",
    );
  });

  it('the Modul row splits into a label button and a chevron toggle', () => {
    // Both halves keep a real 44px tap target: the label navigates, the
    // chevron only opens the submenu.
    expect(settingsCss).toMatch(
      /\.entei-settings-nav-row\s*\{[^}]*display:\s*flex;/,
    );
    expect(settingsCss).toMatch(
      /\.entei-settings-nav-row \.entei-settings-nav-item\s*\{[^}]*flex:\s*1 1 auto;/,
    );
    expect(settingsCss).toMatch(
      /\.entei-settings-nav-chevron-toggle\s*\{[^}]*width:\s*var\(--entei-touch-min\)/,
    );
    // On mobile the surface pill moves to the ROW so the two buttons read as
    // one control while each keeps its own action.
    const mobile = mobileBlockContaining(
      settingsCss,
      ".entei-settings-shell[data-depth='menu']",
    );
    expect(mobile).toMatch(
      /\.entei-settings-nav-row\s*\{[^}]*background-color:\s*var\(--entei-surface\)/,
    );
  });

  it('mobile menu sets gap to 16px and nav item background to --entei-surface with border', () => {
    const mobile = mobileBlockContaining(
      settingsCss,
      ".entei-settings-shell[data-depth='menu']",
    );
    expect(mobile).toMatch(
      /\.entei-settings-nav\s*\{[^}]*gap:\s*var\(--entei-space-16\)/,
    );
    expect(mobile).toMatch(
      /\.entei-settings-nav-group\s*\{[^}]*gap:\s*var\(--entei-space-16\)/,
    );
    expect(mobile).toMatch(
      /\.entei-settings-nav-children\s*\{[^}]*gap:\s*var\(--entei-space-16\)/,
    );
    expect(mobile).toMatch(
      /\.entei-settings-nav-item\s*\{[^}]*background-color:\s*var\(--entei-surface\)/,
    );
    expect(mobile).toMatch(
      /\.entei-settings-nav-item\s*\{[^}]*border:\s*1px solid oklch\(100% 0 0deg \/ 0\.08\)/,
    );
    expect(mobile).toMatch(
      /\.entei-settings-shell\[data-depth='menu'\]\s*\.entei-settings-nav-item\[aria-current='page'\]\s*\{[^}]*background-color:\s*var\(--entei-surface\)/,
    );
  });

  it('desktop stylesheet keeps base rules intact with zero regressions', () => {
    // Base nav item remains transparent pill with no border
    expect(settingsCss).toMatch(
      /\.entei-settings-nav-item\s*\{[^}]*border:\s*none;/,
    );
    expect(settingsCss).toMatch(
      /\.entei-settings-nav-item\s*\{[^}]*background:\s*none;/,
    );
    expect(settingsCss).toMatch(
      /\.entei-settings-nav\s*\{[^}]*gap:\s*var\(--entei-space-8\);/,
    );
  });
});

describe('Settings mobile drill-down — breadcrumb header', () => {
  const trail = appSource.slice(
    appSource.indexOf('const mobileCrumbs'),
    appSource.indexOf('return (', appSource.indexOf('const mobileCrumbs')),
  );

  it('the header renders the Shadcn Breadcrumb primitives', () => {
    expect(appSource).toContain("from '@/components/player/ui/breadcrumb'");
    for (const part of [
      '<Breadcrumb',
      '<BreadcrumbList',
      '<BreadcrumbItem',
      '<BreadcrumbLink',
      '<BreadcrumbPage',
      '<BreadcrumbSeparator',
    ]) {
      expect(appSource).toContain(part);
    }
  });

  it('the top-level MENU screen has no trail (bare title only)', () => {
    // `group === null` is the menu — it is the root, so a breadcrumb would
    // have nothing to point at.
    expect(trail).toContain('selection.group === null');
    expect(trail).toContain('? []');
    expect(appSource).toContain(
      '<span className="entei-settings-mobile-title">{settings.title}</span>',
    );
  });

  it('every detail pane gets an interactive settings root crumb', () => {
    expect(trail).toContain('label: settings.title, onSelect: () => navigate(null, null)');
    // A module settings page inserts the Modules level between root and page.
    expect(trail).toContain("navigate('module', null)");
    // The trailing crumb is the current screen and is not clickable.
    expect(trail).toContain('{ label: mobileTitle }');
  });

  it('the breadcrumb stylesheet keeps the trail on one line and truncated', () => {
    expect(settingsCss).toMatch(
      /\.entei-settings-breadcrumb-list\s*\{[^}]*flex-wrap:\s*nowrap;/,
    );
    expect(settingsCss).toMatch(
      /\.entei-settings-breadcrumb-list\s*\{[^}]*gap:\s*var\(--entei-space-8\);/,
    );
    expect(settingsCss).toMatch(
      /\.entei-settings-breadcrumb-separator svg\s*\{[^}]*width:\s*14px;/,
    );
    // The current crumb stays on one line. It is never the level that yields
    // space — that contract lives in the `:last-child` / `:first-child` tests
    // below, so no ellipsis mechanism is asserted on it here.
    expect(settingsCss).toMatch(
      /\.entei-settings-breadcrumb-current\s*\{[^}]*white-space:\s*nowrap;/,
    );
  });

  /** Body of a single rule, keyed by its exact selector. */
  function ruleBody(selector: string): string {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = settingsCss.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
    expect(match).not.toBeNull();
    const body = match?.[1];
    if (body === undefined) throw new Error(`no rule body for ${selector}`);
    return body;
  }

  it('the ROOT crumb is the one that shrinks and ellipsizes', () => {
    // Regression: the shrink used to sit on `:last-child`, so a 3-level trail
    // on a phone rendered `Pengaturan > Modul > Yo…` — it hid the page the
    // user is actually looking at. Space must come from the LEFT instead.
    const root = ruleBody('.entei-settings-breadcrumb-item:first-child:not(:last-child)');
    expect(root).toMatch(/flex:\s*0 1 auto;/);
    expect(root).toMatch(/min-width:\s*0;/);

    // Every other level keeps its intrinsic width.
    const base = ruleBody('.entei-settings-breadcrumb-item');
    expect(base).toMatch(/flex:\s*0 0 auto;/);
    expect(base).toMatch(/min-width:\s*auto;/);
  });

  it('the CURRENT page (last crumb) never shrinks', () => {
    const last = ruleBody('.entei-settings-breadcrumb-item:last-child');
    expect(last).toMatch(/flex:\s*0 0 auto;/);
    expect(last).not.toMatch(/flex:\s*1 1 auto;/);
    expect(last).not.toMatch(/min-width:\s*0;/);
    // Guard: a single crumb wider than the pill clips, never escapes it.
    expect(last).toMatch(/max-width:\s*100%;/);
  });

  it('the label ellipsizes through a min-width: 0 chain (li → button → span)', () => {
    // Shrinking a flex item below its content width needs `min-width: 0` at
    // EVERY level: the <li>, the <button> inside it, and the label <span>.
    // The span is what actually clips, because Chromium will not apply
    // `text-overflow` to a <button>'s bare text node.
    const link = ruleBody('.entei-settings-breadcrumb-link');
    expect(link).toMatch(/display:\s*flex;/);
    expect(link).toMatch(/max-width:\s*100%;/);
    expect(link).toMatch(/min-width:\s*0;/);

    const text = ruleBody('.entei-settings-breadcrumb-link-text');
    expect(text).toMatch(/min-width:\s*0;/);
    expect(text).toMatch(/overflow:\s*hidden;/);
    expect(text).toMatch(/text-overflow:\s*ellipsis;/);
    expect(text).toMatch(/white-space:\s*nowrap;/);
    expect(appSource).toContain(
      '<span className="entei-settings-breadcrumb-link-text">',
    );
  });

  it('the mobile header is one unified pill with a truly centred title', () => {
    const bar = ruleBody('.entei-settings-mobile-bar');
    expect(bar).toMatch(/display:\s*grid;/);
    expect(bar).toMatch(
      /grid-template-columns:\s*var\(--entei-touch-min\)\s+minmax\(0,\s*1fr\)\s+var\(--entei-touch-min\);/,
    );
    expect(bar).toMatch(/height:\s*var\(--entei-touch-min\);/);
    expect(bar).toMatch(/border:\s*none;/);
    expect(bar).toMatch(
      /box-shadow:\s*inset 0 0 0 1px oklch\(100% 0 0deg \/ 0\.08\);/,
    );
    expect(bar).toMatch(/border-radius:\s*var\(--entei-radius-pill\);/);
    expect(bar).toMatch(/background-color:\s*transparent;/);

    // The title sits in the middle track, so the 44px back button does not
    // push it off-centre; it no longer carries its own border.
    const title = ruleBody('.entei-settings-mobile-title');
    expect(title).toMatch(/grid-column:\s*2;/);
    expect(title).toMatch(/justify-content:\s*center;/);
    expect(title).toMatch(/border:\s*none;/);

    // The back button keeps its 44px touch target without its own frame.
    const back = ruleBody('.entei-settings-back');
    expect(back).toMatch(/width:\s*var\(--entei-touch-min\);/);
    expect(back).toMatch(/height:\s*100%;/);
    expect(back).toMatch(/border:\s*none;/);
  });
});
