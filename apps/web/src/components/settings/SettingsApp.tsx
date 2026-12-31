/**
 * SettingsApp — the `/settings/` dedicated settings page (React island).
 * ---------------------------------------------------------------------------
 * Replaces the former settings MODALS (EizouSettingsDialog +
 * PlayerSettingsDialog + SettingsTabs) with one full-page, two-pane surface:
 *
 * - Desktop (≥768px): Shadcn-Sidebar-style left nav tree + wide content pane.
 *   Groups: General / Appearance / Modules (every REGISTERED module whose
 *   manifest declares a settings tree).
 * - Mobile (<768px): hierarchical DRILL-DOWN. The bare `/settings/` URL is
 *   the full-screen top-level MENU (General / Appearance / Anki / Modules);
 *   tapping a row opens its detail pane, and the Modules row expands its
 *   child list inline (Yomitan / Jimaku.cc / Nadeshiko). Every detail pane
 *   carries a "← Back" control. Menu ⇄ detail is CSS-toggled from state
 *   (data-depth on the shell), so a resize never needs a re-render.
 *   Desktop keeps BOTH panes always, so a `null` group resolves to General
 *   there (`effectiveGroup`) while mobile leaves it null (= menu screen).
 *
 * PERSISTENCE (hybrid, no manual Save button): `initSettingsSync()` installs a
 * localStorage write interceptor that mirrors every settings key to the
 * embedded SQLite `kv_store` on desktop and seeds the cache from it on mount.
 * Every control below writes through the existing per-feature store
 * (preferences / jimaku / nadeshiko / modules / anki-miner), so a change is
 * saved the moment it happens — localStorage in the browser, localStorage +
 * SQLite on desktop. See features/settings/settings-store.ts.
 *
 * The dict is re-derived from `locale` on the client (see `getDictionary`
 * below), so the island follows `entei:locale-change` for live language
 * switching (React text is outside the `[data-i18n]` pass).
 * ---------------------------------------------------------------------------
 */

'use client';

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { AnkiConnectionCard } from '@/components/settings/AnkiConnectionCard';
import { AnkiCardManagementsCard } from '@/components/settings/AnkiCardManagementsCard';
import { AnkiDenChouInstallerCard } from '@/components/settings/AnkiDenChouInstallerCard';
import { AnkiFieldProfilesCard } from '@/components/settings/AnkiFieldProfilesCard';
import { AnkiMiscellaneousCard } from '@/components/settings/AnkiMiscellaneousCard';
import { FreenetShareCard } from '@/components/settings/FreenetShareCard';
import {
  ArrowLeft,
  Blocks,
  BrainCircuit,
  ChevronDown,
  ChevronRight,
  Download,
  FolderDown,
  Globe,
  Keyboard,
  Languages,
  Magnet,
  MessageSquareText,
  Palette,
  Puzzle,
  type LucideIcon,
} from 'lucide-react';
import { PlayingCardsFan } from '@/components/settings/PlayingCardsFan';
import {
  SubtitleAppearanceTab,
  type SubtitleAppearanceSettings,
} from '@/components/player/SubtitleAppearanceTab';
import {
  ModuleSettingsRenderer,
  moduleHasSettings,
} from '@/components/settings/ModuleSettingsRenderer';
import { LanguageCombobox } from '@/components/home/LanguageCombobox';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/player/ui/breadcrumb';
import { Switch } from '@/components/player/ui/switch';
import { buildShortcuts } from '@/features/player/player-shortcuts';
import {
  getDefaultSubtitleVerticalPosition,
  readPlayerPreferences,
  writePlayerPreferences,
} from '@/features/player/preferences';
import {
  getRegisteredModules,
  type EnteiModuleId,
  type EnteiModuleManifest,
  type ModuleEnabledState,
  readModuleState,
  toggleModuleState,
  writeModuleState,
} from '@/features/modules/modules-store';
import { MODULES_CHANGED_EVENT } from '@/features/modules/use-module-registry';
import { initSettingsSync } from '@/features/settings/settings-store';
import { SettingsButton } from '@/components/settings/SettingsButton';
import {
  LOCALE_CHANGE_EVENT,
  type LocaleChangeDetail,
} from '@i18n/locale-events';
import { getDictionary } from '@i18n/index';
import { getSavedLocale } from '@i18n/preferences';
import type { Dictionary, Locale } from '@i18n/types';

const DEFAULT_SUBTITLE_SETTINGS: SubtitleAppearanceSettings = {
  fontSize: 18,
  textColor: 'oklch(98% 0 0deg)',
  backgroundColor: 'oklch(0% 0 0 / 0.72)',
  backgroundPadding: 8,
  verticalPosition: getDefaultSubtitleVerticalPosition(),
  syncMode: 'auto',
};

/** Top-level settings groups. */
type SettingsGroup = 'general' | 'appearance' | 'anki' | 'module';

/**
 * Which module page is open (`item === null` = the Modules landing grid).
 *
 * OPEN-ENDED on purpose: the sidebar and the grid are both driven by the
 * registry, so an imported `*.module.json` navigates here without a code
 * change. A module's settings come from its own manifest; modules without one
 * are not offered a page at all.
 */
interface SettingsSelection {
  /** `null` = the top-level MENU (bare `/settings/`). On mobile that screen is
   *  the full-screen list of groups; on desktop it falls back to General. */
  group: SettingsGroup | null;
  item: string | null;
}

const VALID_GROUPS: readonly SettingsGroup[] = [
  'general',
  'appearance',
  'anki',
  'module',
];

/** Lucide icon per manifest `icon` name (manifests stay serializable). */
const MODULE_ICONS: Record<string, LucideIcon> = {
  Download: Download,
  Magnet: Magnet,
  BookOpen: Puzzle,
  MessageSquareText: MessageSquareText,
  BrainCircuit: BrainCircuit,
  Blocks: Blocks,
};

/** localStorage key persisting the desktop sidebar's collapsed state. */
const SIDEBAR_COLLAPSED_KEY = 'entei.settings.sidebarCollapsed';

/**
 * Window custom event bridging the title-bar sidebar toggle (an Astro island
 * outside this React tree) to `toggleSidebar`. The title bar dispatches it;
 * this component listens so both controls drive one source of truth.
 */
const SETTINGS_SIDEBAR_TOGGLE_EVENT = 'entei:settings-sidebar-toggle';

/** localStorage key persisting the desktop "Modul" accordion open state. */
const MODULE_EXPANDED_KEY = 'entei.settings.moduleExpanded';

/**
 * Read a persisted boolean localStorage flag (SSR-safe, never throws).
 *
 * A stored value that is neither `true` nor `false` (hand-edited, stale) falls
 * back to the caller's default instead of silently coercing to `false`.
 */
function readBoolFlag(key: string, defaultVal: boolean): boolean {
  if (typeof window === 'undefined') return defaultVal;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return defaultVal;
  } catch {
    return defaultVal;
  }
}

/**
 * Persist a boolean localStorage flag (mirrors to the desktop DB on write).
 * An unavailable localStorage degrades to memory-only for this session.
 */
function writeBoolFlag(key: string, value: boolean): void {
  try {
    window.localStorage.setItem(key, String(value));
  } catch {
    /* localStorage unavailable — in-memory only, still works this session */
  }
}

/** Parse `?group=&item=` into a validated selection.
 *
 *  A missing/invalid `group` means the TOP-LEVEL MENU (`/settings/`), not
 *  General: mobile needs that bare URL to be the menu screen, and desktop
 *  resolves the menu to General at render time (see `effectiveGroup`). */
function readSelectionFromUrl(): SettingsSelection {
  if (typeof window === 'undefined') return { group: null, item: null };
  const params = new URLSearchParams(window.location.search);
  const group = params.get('group') as SettingsGroup | null;
  const item = params.get('item');
  if (!group || !VALID_GROUPS.includes(group)) {
    return { group: null, item: null };
  }
  if (group === 'module' && item !== null && item !== '') {
    // Any registered module id is addressable; the landing grid stays at null.
    return { group: 'module', item };
  }
  return { group, item: null };
}

/** Resolve a manifest's localized name (dictionary key or literal). */
function moduleName(
  module: EnteiModuleManifest,
  dict: Dictionary['modulesPage'],
): string {
  if (module.nameKey !== undefined) {
    const localized: string | undefined = (
      dict as unknown as Record<string, unknown>
    )[module.nameKey] as string | undefined;
    if (typeof localized === 'string' && localized !== '') return localized;
  }
  return module.name ?? module.id;
}

/** Resolve a manifest's localized description. */
function moduleDescription(
  module: EnteiModuleManifest,
  dict: Dictionary['modulesPage'],
): string {
  if (module.descriptionKey !== undefined) {
    const localized: string | undefined = (
      dict as unknown as Record<string, unknown>
    )[module.descriptionKey] as string | undefined;
    if (typeof localized === 'string' && localized !== '') return localized;
  }
  return module.description ?? '';
}

/** Whether the mobile shell should show the top-level MENU (vs a detail pane).
 *  The bare `/settings/` URL (`group === null`) IS the menu screen; every
 *  group — including the Modules landing — is a detail pane. */
function isMobileMenu(selection: SettingsSelection): boolean {
  return selection.group === null;
}

/** Media query separating the drill-down mobile shell from the two-pane one. */
const MOBILE_MEDIA_QUERY = '(max-width: 767px)';

/**
 * History state this island writes on every push/replace.
 *
 * `enteiFromMenu` means "the entry directly BELOW this one is the settings
 * menu". The drill-down's "←" needs that: returning to the menu by PUSHING a
 * menu entry leaves the detail behind in the stack, so the menu's own "←"
 * would step back INTO the pane the user just left. Knowing the parent is the
 * menu lets "←" use `history.back()` there instead.
 */
interface SettingsHistoryState {
  enteiFromMenu?: boolean;
}

/** Options for `navigate` (URL/state writes). */
interface NavigateOptions {
  /** Replace the current history entry instead of stacking a new one. */
  replace?: boolean;
  /** Override "the entry below is the menu" (defaults to "we were on it"). */
  fromMenu?: boolean;
}

/** Current viewport is the drill-down mobile shell (SSR-safe, never throws). */
function isMobileViewport(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(MOBILE_MEDIA_QUERY).matches
  );
}

export interface SettingsAppProps {
  /** Static-page locale (the island re-syncs on `entei:locale-change`). */
  locale: Locale;
  /**
   * Render this settings surface INSIDE a modal instead of owning a route.
   *
   * `/player/` and `/audio-player/` open the same tree in a Dialog
   * (`components/player/PlayerSettingsModal.tsx`), so the island must stop
   * behaving like a page while it is embedded:
   *
   * - `navigate()` updates ONLY the internal selection. No `pushState`, no
   *   `/settings/` URL: the player's own route stays untouched, and the
   *   browser Back button keeps meaning what it meant before the modal opened.
   * - `popstate` is not observed (this island wrote no history entries).
   * - The top-level "←" closes the modal via `onClose` (there is no page
   *   to leave); deeper levels still walk up to the modal's own menu.
   * - The desktop sidebar rail and the Modul accordion are never persisted:
   *   `entei.settings.sidebarCollapsed` / `entei.settings.moduleExpanded`
   *   belong to `/settings/`, and opening the modal there must not change
   *   what the page will look like next time. The sidebar is pinned open and
   *   the accordion is memory-only for the lifetime of the dialog.
   *
   * Default `false` = the `/settings/` page, whose behaviour is unchanged.
   */
  embedded?: boolean;
  /**
   * Called when the top-level "←" is pressed in embedded mode (closes the
   * hosting modal). Ignored outside embedded mode.
   */
  onClose?: () => void;
}

export function SettingsApp({
  locale: initialLocale,
  embedded = false,
  onClose,
}: SettingsAppProps) {
  const [selection, setSelection] = useState<SettingsSelection>(() =>
    readSelectionFromUrl(),
  );
  const [locale, setLocale] = useState<Locale>(initialLocale);
  /* Re-derive the full dictionary from `locale` so the ENTIRE settings page
     follows live language switches. No dictionary is accepted as a prop: a
     static one (e.g. `getDictionary('id')`) is always Indonesian regardless
     of the active locale, which is why the whole settings page used to render
     in Indonesian even when the user had switched to Japanese or English. */
  const dict = useMemo(() => getDictionary(locale), [locale]);
  /* The merged registry: built-in manifests + imported `*.module.json`. The
     sidebar submenu AND the landing grid both derive from it, so a newly
     imported module appears in both with no page-side wiring. */
  const [modules, setModules] = useState<EnteiModuleManifest[]>(() =>
    getRegisteredModules(),
  );
  const [moduleState, setModuleState] = useState<ModuleEnabledState>(() =>
    readModuleState(),
  );
  /* Drill-down vs two-pane. Mobile keeps the bare `/settings/` URL as the
     menu screen and gives every group a back control; desktop always renders
     both panes, so it resolves a `null` group to General instead. */
  const [isMobile, setIsMobile] = useState<boolean>(() => isMobileViewport());
  /* Desktop sidebar collapsed state (icon-only rail) — persisted so the
     choice survives reloads. Mobile ignores it (drill-down owns the nav). */
  /* Embedded (modal) keeps the sidebar pinned open: the collapsed rail is a
     `/settings/` page affordance, and its persisted flag must not be read (a
     stored `true` would open the modal in a state the user never chose there)
     nor written (closing the modal must leave the page exactly as it was). */
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() =>
    embedded ? false : readBoolFlag(SIDEBAR_COLLAPSED_KEY, false),
  );
  /* Modules group accordion (desktop sidebar). true = children visible.
     Toggling the Modules row collapses/expands the registered module list.
     Embedded starts expanded and stays memory-only (same reason as above). */
  const [moduleExpanded, setModuleExpanded] = useState<boolean>(() =>
    embedded ? true : readBoolFlag(MODULE_EXPANDED_KEY, true),
  );

  const toggleModuleExpanded = useCallback(() => {
    setModuleExpanded((prev) => {
      const next = !prev;
      if (!embedded) writeBoolFlag(MODULE_EXPANDED_KEY, next);
      return next;
    });
  }, [embedded]);

  /* Ensure-expanded helper (entering the Modules group) — also persisted, but
     only when it is actually collapsed (no needless localStorage + DB write). */
  const expandModules = useCallback(() => {
    setModuleExpanded((prev) => {
      if (prev) return prev;
      if (!embedded) writeBoolFlag(MODULE_EXPANDED_KEY, true);
      return true;
    });
  }, [embedded]);

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      if (!embedded) writeBoolFlag(SIDEBAR_COLLAPSED_KEY, next);
      return next;
    });
  }, [embedded]);

  /* Title-bar sidebar toggle (/settings/ only): the window title bar sits
     outside this island, so its `entei-settings-sidebar-toggle` button bridges
     here through a window custom event. Reusing the same `toggleSidebar`
     keeps the title-bar control and the sidebar's own collapse button in sync
     (both flip `sidebarCollapsed` and persist it). */
  useEffect(() => {
    /* Embedded: the modal's sidebar is pinned open, so the title-bar toggle
       (which only exists on `/settings/` anyway) must not collapse it. */
    if (embedded) return;
    window.addEventListener(
      SETTINGS_SIDEBAR_TOGGLE_EVENT,
      toggleSidebar as EventListener,
    );
    return () =>
      window.removeEventListener(
        SETTINGS_SIDEBAR_TOGGLE_EVENT,
        toggleSidebar as EventListener,
      );
  }, [toggleSidebar, embedded]);

  /* Track the mobile breakpoint so the nav's active row and the Modul row's
     click behaviour match the layout that is actually on screen. */
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mediaQuery = window.matchMedia(MOBILE_MEDIA_QUERY);
    const handleChange = (event: MediaQueryListEvent) =>
      setIsMobile(event.matches);
    mediaQuery.addEventListener('change', handleChange);
    return () => mediaQuery.removeEventListener('change', handleChange);
  }, []);

  /* Locale changes are dispatched by `locale-switcher.applyLocale()` when the
     saved preference is applied on load (BEFORE this island hydrates, so the
     mount-time listener misses it) and on every user switch. Re-read the saved
     preference once on mount so the island starts on the user's actual locale
     instead of the static `id` it was server-rendered with. */
  useEffect(() => {
    setLocale(getSavedLocale());
  }, []);

  /* Activate hybrid persistence (localStorage + desktop SQLite) and follow
     locale changes so the React-rendered labels switch live. */
  useEffect(() => {
    void initSettingsSync().then(() => {
      /* The DB→cache seed has settled, so the flags may have changed under us
         (desktop DB restored a value the cache lacked) — re-read them now.
         Embedded never re-reads them: the modal pins its own nav state and
         must not adopt the page's stored rail/accordion values mid-session. */
      if (embedded) return;
      setSidebarCollapsed(readBoolFlag(SIDEBAR_COLLAPSED_KEY, false));
      setModuleExpanded(readBoolFlag(MODULE_EXPANDED_KEY, true));
    });
    /* A module's own settings payload belongs to its renderer (it seeds itself
       from the desktop DB when its page opens), so this island holds no module
       settings state of its own. */
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<LocaleChangeDetail>).detail;
      if (!detail) return;
      setLocale(detail.locale);
    };
    window.addEventListener(LOCALE_CHANGE_EVENT, handler);
    return () => window.removeEventListener(LOCALE_CHANGE_EVENT, handler);
  }, [embedded]);

  /* Keep the registry fresh: cross-tab toggles (`storage`) and same-tab
     imports (`entei:modules-changed`). */
  useEffect(() => {
    const sync = () => {
      setModules(getRegisteredModules());
      setModuleState(readModuleState());
    };
    window.addEventListener('storage', sync);
    window.addEventListener(MODULES_CHANGED_EVENT, sync);
    return () => {
      window.removeEventListener('storage', sync);
      window.removeEventListener(MODULES_CHANGED_EVENT, sync);
    };
  }, []);

  /* Live subtitle appearance — reads/writes the player prefs store so the
     player picks the values up on its next mount. */
  const [subtitleSettings, setSubtitleSettings] =
    useState<SubtitleAppearanceSettings>(() => {
      const prefs = readPlayerPreferences();
      return {
        fontSize: prefs.subtitleFontSize,
        textColor: prefs.subtitleTextColor,
        backgroundColor: prefs.subtitleBackgroundColor,
        backgroundPadding: prefs.subtitleBackgroundPadding,
        verticalPosition: prefs.subtitleVerticalPosition,
        syncMode: prefs.subtitleSyncMode,
      };
    });

  const handleSubtitleChange = useCallback(
    (settings: Partial<SubtitleAppearanceSettings>) => {
      setSubtitleSettings((prev) => ({ ...prev, ...settings }));
      // NOTE: every field MUST have an explicit mapping line here — the key
      // names differ between SubtitleAppearanceSettings (fontSize) and
      // PlayerPreferences (subtitleFontSize). A plain spread silently drops
      // every change (a real bug fixed on 2026-08-13).
      const prefs = readPlayerPreferences();
      writePlayerPreferences({
        ...prefs,
        ...(settings.fontSize !== undefined && { subtitleFontSize: settings.fontSize }),
        ...(settings.textColor !== undefined && { subtitleTextColor: settings.textColor }),
        ...(settings.backgroundColor !== undefined && { subtitleBackgroundColor: settings.backgroundColor }),
        ...(settings.backgroundPadding !== undefined && { subtitleBackgroundPadding: settings.backgroundPadding }),
        ...(settings.verticalPosition !== undefined && { subtitleVerticalPosition: settings.verticalPosition }),
        ...(settings.syncMode !== undefined && { subtitleSyncMode: settings.syncMode }),
      });
    },
    [],
  );

  const handleSubtitleReset = useCallback(() => {
    setSubtitleSettings(DEFAULT_SUBTITLE_SETTINGS);
    const prefs = readPlayerPreferences();
    writePlayerPreferences({
      ...prefs,
      subtitleFontSize: DEFAULT_SUBTITLE_SETTINGS.fontSize,
      subtitleTextColor: DEFAULT_SUBTITLE_SETTINGS.textColor,
      subtitleBackgroundColor: DEFAULT_SUBTITLE_SETTINGS.backgroundColor,
      subtitleBackgroundPadding: DEFAULT_SUBTITLE_SETTINGS.backgroundPadding,
      subtitleVerticalPosition: DEFAULT_SUBTITLE_SETTINGS.verticalPosition,
      subtitleSyncMode: DEFAULT_SUBTITLE_SETTINGS.syncMode ?? 'auto',
    });
  }, []);

  const handleModuleToggle = useCallback(
    (id: EnteiModuleId) => {
      const next = toggleModuleState(moduleState, id);
      setModuleState(next);
      writeModuleState(next);
    },
    [moduleState],
  );

  /* Navigate: update state + the URL so deep links and browser Back work.
     `group === null` targets the bare `/settings/` (the mobile menu screen).

     EMBEDDED (player modal): state only. The modal is opened over the player's
     own route, so writing `/settings/?group=…` would (a) reveal a route the
     user never asked for if they then reload, and (b) leave a stray history
     entry behind every click inside the modal. */
  const navigate = useCallback(
    (
      group: SettingsGroup | null,
      item: string | null,
      options: NavigateOptions = {},
    ) => {
      setSelection({ group, item });
      if (embedded) return;
      const params = new URLSearchParams();
      if (group !== null) {
        params.set('group', group);
        if (group === 'module' && item) params.set('item', item);
      }
      const query = params.toString();
      const url = query === '' ? '/settings/' : `/settings/?${query}`;
      const state: SettingsHistoryState = {
        enteiFromMenu:
          options.fromMenu ?? (group !== null && selection.group === null),
      };
      if (options.replace === true) {
        window.history.replaceState(state, '', url);
      } else {
        window.history.pushState(state, '', url);
      }
    },
    [selection.group, embedded],
  );

  /* Browser Back / Forward re-read the URL. Embedded wrote no history entries,
     so the player's own Back must stay completely its own business. */
  useEffect(() => {
    if (embedded) return;
    const onPopState = () => setSelection(readSelectionFromUrl());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [embedded]);

  /* Guard: if URL addresses a module without settings (or unknown module),
     redirect cleanly to the Modules landing grid. */
  useEffect(() => {
    if (selection.group === 'module' && selection.item !== null) {
      const target = modules.find((m) => m.id === selection.item);
      if (!target || !moduleHasSettings(target)) {
        navigate('module', null);
      }
    }
  }, [selection, modules, navigate]);

  const settings = dict.settingsPage;
  const playerUI = dict.playerUI;

  const navGroups = useMemo(
    () =>
      [
        { id: 'general' as const, label: settings.general, Icon: Globe },
        { id: 'appearance' as const, label: settings.appearance, Icon: Palette },
        { id: 'anki' as const, label: settings.anki, Icon: PlayingCardsFan },
        { id: 'module' as const, label: settings.module, Icon: Blocks },
      ],
    [settings.general, settings.appearance, settings.anki, settings.module],
  );

  /* Sidebar submenu rows — one per REGISTERED module WITH SETTINGS, so an
     imported manifest with settings shows up under Modul automatically, while
     modules without settings (yt-dlp, torrent) stay off the sidebar. */
  const moduleChildren = useMemo(
    () =>
      modules
        .filter(moduleHasSettings)
        .map((module) => {
          const Icon =
            (module.icon !== undefined ? MODULE_ICONS[module.icon] : undefined) ??
            Blocks;
          return {
            id: module.id,
            label: moduleName(module, dict.modulesPage),
            Icon,
            iconPath: module.iconPath,
          };
        }),
    [modules, dict.modulesPage],
  );

  /* Manifest for the page currently open (null on the landing grid). */
  const selectedModule = useMemo(
    () =>
      selection.item === null
        ? undefined
        : modules.find((module) => module.id === selection.item),
    [modules, selection.item],
  );

  /* Desktop is always two-pane, so the bare `/settings/` URL renders General
     in the right pane (and marks Umum active). Mobile instead treats the bare
     URL as the menu screen, so it must NOT resolve a default group. */
  const effectiveGroup: SettingsGroup | null =
    selection.group ?? (isMobile ? null : 'general');

  /* Mobile header title — names the screen the user is currently on. */
  const mobileTitle = (() => {
    switch (selection.group) {
      case null:
        return settings.title;
      case 'general':
        return settings.general;
      case 'appearance':
        return settings.appearance;
      case 'anki':
        return settings.anki;
      case 'module':
        return selectedModule
          ? moduleName(selectedModule, dict.modulesPage)
          : settings.module;
    }
  })();

  /* Mobile header trail (Shadcn Breadcrumb, e.g. `Pengaturan > Anki`).
     The trailing crumb is always the screen the user is on and carries no
     action; every crumb before it navigates back up one level. The top-level
     MENU screen is the root of the drill-down, so it has no trail at all and
     keeps a plain title. */
  const mobileCrumbs: ReadonlyArray<{ label: string; onSelect?: () => void }> =
    selection.group === null
      ? []
      : [
          { label: settings.title, onSelect: () => navigate(null, null) },
          ...(selection.group === 'module' && selectedModule !== undefined
            ? [
                {
                  label: settings.module,
                  onSelect: () => navigate('module', null),
                },
              ]
            : []),
          { label: mobileTitle },
        ];

  return (
    <div
      className={`entei-settings-shell${embedded ? ' entei-settings-shell--embedded' : ''}`}
      data-depth={isMobileMenu(selection) ? 'menu' : 'detail'}
      data-collapsed={sidebarCollapsed ? 'true' : undefined}
    >
      {/* Mobile drill-down back control (hidden on desktop via CSS).
          Embedded at the modal's top level the button closes the dialog via
          `onClose`; deeper levels (and the standalone `/settings/` page) walk
          up the drill-down with `backToMenu`. */}
      <div className="entei-settings-mobile-header">
        <div className="entei-settings-mobile-bar">
        {embedded && selection.group === null ? (
          <button
            type="button"
            className="entei-settings-back"
            onClick={() => onClose?.()}
            aria-label={settings.back}
          >
            <ArrowLeft className="entei-settings-back-icon" aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            className="entei-settings-back"
            onClick={backToMenu}
            aria-label={settings.back}
          >
            <ArrowLeft className="entei-settings-back-icon" aria-hidden="true" />
          </button>
        )}
        {mobileCrumbs.length === 0 ? (
          <span className="entei-settings-mobile-title">{settings.title}</span>
        ) : (
          <div className="entei-settings-mobile-title">
            <Breadcrumb className="entei-settings-breadcrumb">
              <BreadcrumbList className="entei-settings-breadcrumb-list">
                {mobileCrumbs.map((crumb, index) => (
                  <Fragment key={`${index}-${crumb.label}`}>
                    {index > 0 && (
                      <BreadcrumbSeparator className="entei-settings-breadcrumb-separator">
                        <ChevronRight size={14} aria-hidden="true" />
                      </BreadcrumbSeparator>
                    )}
                    <BreadcrumbItem className="entei-settings-breadcrumb-item">
                      {crumb.onSelect === undefined ? (
                        <BreadcrumbPage className="entei-settings-breadcrumb-current">
                          {crumb.label}
                        </BreadcrumbPage>
                      ) : (
                        <BreadcrumbLink
                          asChild
                          className="entei-settings-breadcrumb-link"
                        >
                          <button type="button" onClick={crumb.onSelect}>
                            <span className="entei-settings-breadcrumb-link-text">
                              {crumb.label}
                            </span>
                          </button>
                        </BreadcrumbLink>
                      )}
                    </BreadcrumbItem>
                  </Fragment>
                ))}
              </BreadcrumbList>
            </Breadcrumb>
          </div>
        )}
        </div>
      </div>

      {/* ------------------------------------------------------------------
       * LEFT NAV — sidebar tree (desktop) / menu + submenu (mobile).
       * --------------------------------------------------------------- */}
      <nav className="entei-settings-nav" aria-label={settings.title}>
        {/* The collapse toggle now lives in the window title bar (desktop
            Tauri only), so the sidebar no longer renders its own header row.
            Both used to flip `sidebarCollapsed`; keeping a second control here
            duplicated the affordance the user asked to remove. */}

        {navGroups.map(({ id, label, Icon }) => {
          const isModule = id === 'module';
          /* On the mobile menu screen nothing is "current" — every row is a
             flat destination. Desktop always has a pane open, so the
             effective group (General by default) carries the pill. */
          const isActive =
            effectiveGroup === id && (!isModule || selection.item === null);
          const Chevron = isModule && moduleExpanded ? ChevronDown : ChevronRight;
          const childrenId = `entei-settings-nav-${id}-children`;

          /* Plain groups: one row button, one destination. */
          if (!isModule) {
            return (
              <div className="entei-settings-nav-group" key={id}>
                <button
                  type="button"
                  className="entei-settings-nav-item"
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => navigate(id, null)}
                >
                  <Icon className="entei-settings-nav-icon" aria-hidden="true" />
                  <span>{label}</span>
                </button>
              </div>
            );
          }

          /* Modul splits the click responsibilities across TWO sibling
             buttons (never a nested <button>, which is invalid and
             unreachable by keyboard/screen readers):
               - the label button NAVIGATES (mobile: drill into the Modules
                 screen with the ON/OFF shelf; desktop: the existing
                 landing/accordion behaviour),
               - the chevron button opens/closes the inline child list
                 (Yomitan / Jimaku.cc / Nadeshiko), which stays reachable on
                 a phone because the menu screen keeps it inline. */
          return (
            <div className="entei-settings-nav-group" key={id}>
              <div className="entei-settings-nav-row">
                <button
                  type="button"
                  className="entei-settings-nav-item"
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => {
                    if (isMobile) {
                      // Mobile: every group — Modules included — is a detail
                      // pane, so a tap drills in. The accordion is not lost:
                      // the chevron beside this row owns it.
                      navigate('module', null);
                      return;
                    }
                    if (selection.group === 'module' && selection.item === null) {
                      // Already on the Modules landing — toggle the accordion collapse
                      toggleModuleExpanded();
                    } else {
                      // On a child page (Yomitan/Jimaku/Nadeshiko) or entering from another group —
                      // ensure expanded and navigate to the Modules landing page
                      expandModules();
                      navigate('module', null);
                    }
                  }}
                >
                  <Icon className="entei-settings-nav-icon" aria-hidden="true" />
                  <span>{label}</span>
                </button>
                <button
                  type="button"
                  className="entei-settings-nav-chevron-toggle"
                  aria-expanded={moduleExpanded}
                  aria-controls={childrenId}
                  aria-label={`${label} — ${settings.opensSubmenu}`}
                  onClick={toggleModuleExpanded}
                >
                  <Chevron
                    className="entei-settings-nav-chevron"
                    aria-hidden="true"
                  />
                </button>
              </div>

              {/* Children render inline on BOTH layouts: desktop collapses them
                  via the group row, mobile expands them inside the menu
                  screen (the drill-down keeps the nav visible at that depth). */}
              {moduleExpanded && (
                <div className="entei-settings-nav-children" id={childrenId}>
                  {moduleChildren.map(
                    ({ id: childId, label: childLabel, Icon: ChildIcon, iconPath }) => {
                      const childActive =
                        selection.group === 'module' &&
                        selection.item === childId;
                      return (
                        <button
                          key={childId}
                          type="button"
                          className="entei-settings-nav-item entei-settings-nav-item--child"
                          aria-current={childActive ? 'page' : undefined}
                          onClick={() => navigate('module', childId)}
                        >
                          {iconPath ? (
                            <img
                              src={iconPath}
                              alt=""
                              className="entei-settings-nav-icon entei-settings-nav-icon--img"
                              aria-hidden="true"
                            />
                          ) : (
                            <ChildIcon
                              className="entei-settings-nav-icon"
                              aria-hidden="true"
                            />
                          )}
                          <span>{childLabel}</span>
                        </button>
                      );
                    },
                  )}
                </div>
              )}
            </div>
          );
        })}
      </nav>

      {/* ------------------------------------------------------------------
       * CONTENT PANE
       * --------------------------------------------------------------- */}
      <div className="entei-settings-content">
        {effectiveGroup === 'general' && (
          <div className="entei-settings-section-stack">
            {/* Language */}
            <section className="entei-settings-section-card entei-settings-section-card--language">
              <h3 className="entei-settings-label">
                <Languages aria-hidden="true" />
                <span>{dict.language.selectLabel}</span>
              </h3>
              <LanguageCombobox
                currentLocale={locale}
                selectLabel={dict.language.selectLabel}
              />
            </section>

            {/* Freenet share size (% of free storage) */}
            <FreenetShareCard dict={dict.freenetShare} />

            {/* Keyboard shortcuts reference */}
            <section className="entei-settings-section-card">
              <h3 className="entei-settings-label">
                <Keyboard size={18} aria-hidden="true" />{' '}
                {playerUI.settingsShortcuts}
              </h3>
              <div className="entei-settings-shortcuts-list">
                {buildShortcuts(playerUI).map((s) => (
                  <div key={s.key} className="entei-settings-shortcut-row">
                    <kbd className="entei-shortcut-key">{s.key}</kbd>
                    <span className="entei-shortcut-desc">{s.desc}</span>
                  </div>
                ))}
              </div>
            </section>
          </div>
        )}

        {effectiveGroup === 'appearance' && (
          <div className="entei-settings-section-stack">
            <SubtitleAppearanceTab
              dict={playerUI}
              settings={subtitleSettings}
              onChange={handleSubtitleChange}
              onReset={handleSubtitleReset}
            />
          </div>
        )}

        {/* Anki — connection, card managements, field profiles, DenChou
            installer, miscellaneous */}
        {effectiveGroup === 'anki' && (
          <div className="entei-settings-section-stack">
            <AnkiConnectionCard dict={dict.ankiConnection} notEditable={dict.yomitanSettings.notEditable} />
            <AnkiCardManagementsCard dict={dict.ankiCardManagements} />
            <AnkiFieldProfilesCard dict={dict.ankiFieldProfiles} />
            <AnkiDenChouInstallerCard dict={dict.ankiDenChouInstaller} />
            <AnkiMiscellaneousCard dict={dict.ankiMiscellaneous} />
          </div>
        )}

        {/* Modules landing: core-module switches in 2-column grid. */}
        {effectiveGroup === 'module' && selection.item === null && (
          <div className="entei-settings-section-stack">
            <div className="entei-modules-toolbar">
              <SettingsButton
                icon={FolderDown}
                disabled
                title={dict.modulesPage.importHint}
              >
                {dict.modulesPage.importLabel}
              </SettingsButton>
            </div>
            <ul className="entei-modules-grid">
              {modules.map((module) => {
                const isOn = moduleState[module.id] === true;
                const name = moduleName(module, dict.modulesPage);
                const Icon =
                  (module.icon !== undefined
                    ? MODULE_ICONS[module.icon]
                    : undefined) ?? Blocks;
                const badgeText = module.builtIn
                  ? `${dict.modulesPage.builtIn} ・ ${module.author} ・ v${module.version}`
                  : `${module.author} ・ v${module.version}`;
                return (
                  <li className="entei-module-card" key={module.id}>
                    <span className="entei-module-icon" aria-hidden="true">
                      {module.iconPath ? (
                        <img
                          src={module.iconPath}
                          alt=""
                          className="entei-module-icon-img"
                        />
                      ) : (
                        <Icon size={20} />
                      )}
                    </span>
                    <div className="entei-module-head">
                      <h3 className="entei-module-name" title={name}>
                        {name}
                      </h3>
                      <span className="entei-module-badge">{badgeText}</span>
                    </div>
                    <div className="entei-module-toggle">
                      <Switch
                        id={`entei-module-switch-${module.id}`}
                        checked={isOn}
                        onCheckedChange={() => handleModuleToggle(module.id)}
                        aria-label={name}
                      />
                    </div>
                    <p className="entei-module-description">
                      {moduleDescription(module, dict.modulesPage)}
                    </p>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {/* ----------------------------------------------------------------
         * MODULE DETAIL PANE
         *
         * Only modules with settings resolve here. The duplicate ModuleHeader
         * card is removed (the switch lives on the landing grid); the body is
         * the module's own settings directly.
         *
         * ONE call for every module: the manifest decides what is drawn (its own
         * descriptor tree, plus whatever host-owned editor a row's `source`
         * binds), so this page never names a module by id.
         * ------------------------------------------------------------- */}
        {effectiveGroup === 'module' &&
          selection.item !== null &&
          selectedModule !== undefined &&
          moduleHasSettings(selectedModule) && (
            <div className="entei-settings-section-stack">
              <ModuleSettingsRenderer
                module={selectedModule}
                dict={dict}
                onNavigate={(target) => navigate(target as SettingsGroup, null)}
              />
            </div>
          )}
      </div>
    </div>
  );

  function backToMenu() {
    /* EMBEDDED (player modal): there is no history of our own to walk and no
       page to leave — deeper levels climb to the modal's menu; the top-level
       button closes the dialog through `onClose` (see the header). */
    if (embedded) {
      if (selection.group === 'module' && selection.item !== null) {
        navigate('module', null);
        return;
      }
      if (selection.group !== null) navigate(null, null);
      return;
    }

    /* True when the entry below the current one is the settings menu (every
       entry this island pushes records that). */
    const fromMenu =
      (window.history.state as SettingsHistoryState | null)?.enteiFromMenu ===
      true;

    // Mobile drill-down, deepest level: inside a module's own settings page
    // (e.g. /settings/?group=module&item=yomitan) → back to the Modules grid.
    // REPLACE so the grid takes this pane's slot and inherits its parent —
    // otherwise the grid's own "←" would step back into this pane.
    if (selection.group === 'module' && selection.item !== null) {
      navigate('module', null, { replace: true, fromMenu });
      return;
    }

    // Any other group (General / Appearance / Anki / Modules grid) → back to
    // the top-level menu list at the bare `/settings/` URL. When the menu is
    // literally the entry below, step back to it instead of pushing a second
    // menu entry on top of the pane we are leaving. When arriving via deep link
    // (fromMenu is false), replace so history.back() from the menu leaves settings.
    if (selection.group !== null) {
      if (fromMenu) {
        window.history.back();
        return;
      }
      navigate(null, null, { replace: true });
      return;
    }

    // Already on the top-level menu: leave the settings page (browser history,
    // falling back to Home when the page was opened directly).
    if (typeof window !== 'undefined') {
      if (
        window.history.length > 1 &&
        (!document.referrer || document.referrer.startsWith(window.location.origin))
      ) {
        window.history.back();
      } else {
        // ClientRouter SPA return to Home when available; hard navigation as a
        // safe fallback (tests / non-Astro hosts / if navigate() rejects).
        void import('astro:transitions/client')
          .then((m) => {
            m.navigate('/');
          })
          .catch(() => {
            window.location.href = '/';
          });
      }
    }
  }
}
