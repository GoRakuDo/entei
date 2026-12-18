/**
 * `/settings/` page vs settings MODAL — which route mounts which (source-level).
 * ---------------------------------------------------------------------------
 * The modal is scoped by MOUNT POINT, not by a runtime route check: the island
 * only exists in `PlayerLayout.astro`. That is what makes every other page
 * (Home, Profile, Tracker, `/settings/` itself) keep navigating to the settings
 * page with no conditional code in the shared chrome.
 *
 * These are static facts about the shipped `.astro` files, so they are asserted
 * against the source (the same approach as `settings-drilldown.test.ts`) —
 * there is no runtime seam to import in a jsdom test.
 */

import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const readRepoFile = (relative: string): string =>
  fs.readFileSync(path.resolve(__dirname, '..', relative), 'utf-8');

const playerLayout = readRepoFile('src/layouts/PlayerLayout.astro');
const baseLayout = readRepoFile('src/layouts/BaseLayout.astro');
const settingsPage = readRepoFile('src/pages/settings/index.astro');
const playerPage = readRepoFile('src/pages/player/index.astro');
const audioPlayerPage = readRepoFile('src/pages/audio-player/index.astro');

describe('settings modal — mount point', () => {
  it('PlayerLayout mounts the modal island (covers /player/ and /audio-player/)', () => {
    expect(playerLayout).toContain('PlayerSettingsModal');
    expect(playerLayout).toMatch(
      /<PlayerSettingsModal client:only="react" locale=\{locale\} \/>/,
    );
  });

  it('the two player routes are the ones that use PlayerLayout', () => {
    expect(playerPage).toContain('PlayerLayout');
    expect(audioPlayerPage).toContain('PlayerLayout');
  });

  it('BaseLayout (Home / Profile / Tracker / …) mounts no modal', () => {
    expect(baseLayout).not.toContain('PlayerSettingsModal');
  });

  it('the /settings/ page renders the standalone surface (embedded NOT set)', () => {
    expect(settingsPage).toContain('<SettingsApp client:only="react"');
    // The `embedded` prop is what turns the page surface into a modal body.
    expect(settingsPage).not.toMatch(/<SettingsApp[^>]*embedded/);
    expect(settingsPage).not.toContain('PlayerSettingsModal');
  });

  it('PlayerLayout ships the settings surface stylesheets', () => {
    expect(playerLayout).toContain("@styles/settings.css");
    expect(playerLayout).toContain("@styles/modules.css");
  });
});

describe('settings modal — shared chrome is untouched', () => {
  const titleBar = readRepoFile('src/components/layout/TitleBar.astro');
  const topBar = readRepoFile('src/components/home/TopBar.astro');

  it('TitleBar keeps a plain link to /settings/ (no modal branch)', () => {
    expect(titleBar).toContain('data-entei-nav-destination="/settings/"');
    expect(titleBar).not.toContain('PlayerSettingsModal');
  });

  it('TopBar keeps a plain link to /settings/ (no modal branch)', () => {
    expect(topBar).toContain('data-entei-nav-settings');
    expect(topBar).not.toContain('PlayerSettingsModal');
  });
});