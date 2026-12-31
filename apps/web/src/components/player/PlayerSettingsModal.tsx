/**
 * PlayerSettingsModal — the settings MODAL for `/player/` and `/audio-player/`.
 * ---------------------------------------------------------------------------
 * Every other route keeps navigating to the dedicated `/settings/` page. The
 * two player routes instead open the SAME settings surface in a dialog, because
 * leaving the player to change a subtitle colour loses the loaded media.
 *
 * There is no second settings implementation: the dialog body is
 * `<SettingsApp embedded />` — the `/settings/` tree itself (nav, General,
 * Appearance, Anki, module pages, hybrid persistence), told not to touch the
 * URL or the page-owned localStorage flags. See `SettingsAppProps.embedded`.
 *
 * WHY the click interception lives here
 * -------------------------------------
 * The player's "settings" affordance is not React: it is the shared chrome —
 * `TitleBar.astro`'s desktop nav link (`data-entei-nav-destination="/settings/"`)
 * and `TopBar.astro`'s mobile dock link (`data-entei-nav-settings`). Both
 * components are used by every page, so they are NOT modified: this island is
 * mounted only by `PlayerLayout.astro`, so the interception exists on the two
 * player routes and nowhere else. On any other route (and on `/settings/`
 * itself) there is no island, no listener, and navigation is unchanged.
 *
 * The selector matches those two attributes EXACTLY — `[data-entei-nav-settings]`
 * and `[data-entei-nav-destination="/settings/"]` — so Home (`/`), Profile,
 * Immersion Tools and every other nav control keep their own behaviour.
 * ---------------------------------------------------------------------------
 */

'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { setAndroidStatusBarVisibleDirect } from '@/features/player/tauri-bridge';
import { shouldShowPlayerStatusBar } from '@/features/player/control-helpers';
import {
  LOCALE_CHANGE_EVENT,
  type LocaleChangeDetail,
} from '@i18n/locale-events';
import { getDictionary } from '@i18n/index';
import type { Locale } from '@i18n/types';
import { SettingsApp } from '@/components/settings/SettingsApp';
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from '@/components/player/ui/dialog';

/**
 * The SETTINGS nav controls, and only them.
 *
 * - `[data-entei-nav-settings]` — the mobile dock's settings entry (TopBar).
 * - `[data-entei-nav-destination="/settings/"]` — the desktop title-bar nav
 *   entry (TitleBar). The attribute value is matched literally, so the Home
 *   (`/`) and Profile (`/profile/`) entries can never match.
 */
export const SETTINGS_NAV_SELECTOR =
  '[data-entei-nav-settings], [data-entei-nav-destination="/settings/"]';

/**
 * The settings nav control a click landed in (or on), else `null`.
 *
 * Pure DOM lookup, exported so the "opens the modal / leaves navigation alone"
 * contract can be tested without mounting the settings tree.
 */
export function findSettingsNavTrigger(
  target: EventTarget | null,
): Element | null {
  if (!(target instanceof Element)) return null;
  return target.closest(SETTINGS_NAV_SELECTOR);
}

/** A plain primary click = "open the modal here, stay on this route". */
function isPlainClick(event: MouseEvent): boolean {
  return (
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

/**
 * On Android the Player route keeps the system status bar only while the video
 * is empty in portrait; loaded media hides it in portrait and landscape, and
 * landscape rotation / fullscreen (`PlayerApp`) always hide it. Opening the
 * settings modal always shows the bar so the dialog background reaches the
 * top; closing restores the current player state ONLY on `/player/`
 * (loaded media → hidden, empty portrait → visible, landscape/fullscreen →
 * hidden). `/audio-player/` already shows the bar and must not be touched.
 */
function isVideoPlayerRoute(): boolean {
  return (
    typeof window !== 'undefined' && /^\/player(?:\/|$)/.test(window.location.pathname)
  );
}

/** `PlayerApp` marks `<html>` with `entei-video-loaded` once media is loaded. */
function isVideoMediaLoaded(): boolean {
  return (
    typeof document !== 'undefined' &&
    document.documentElement.classList.contains('entei-video-loaded')
  );
}

function restoreVideoPlayerStatusBar(): void {
  if (isVideoPlayerRoute()) {
    void setAndroidStatusBarVisibleDirect(
      shouldShowPlayerStatusBar(undefined, isVideoMediaLoaded()),
    );
  }
}

export interface PlayerSettingsModalProps {
  /** Static-page locale; the modal follows `entei:locale-change` like the page. */
  locale: Locale;
}

export function PlayerSettingsModal({
  locale: initialLocale,
}: PlayerSettingsModalProps) {
  const [open, setOpen] = useState(false);
  const [locale, setLocale] = useState<Locale>(initialLocale);
  /** True only while THIS modal is the one that showed the status bar. */
  const wasOpenRef = useRef(false);
  /* Only the dialog's own chrome (title / close label) is read from this
     dictionary — `SettingsApp` re-derives its own from the same locale. */
  const dict = useMemo(() => getDictionary(locale), [locale]);

  /* Live language switching: the island is outside the `[data-i18n]` pass, so
     it follows the same event the settings page does. */
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<LocaleChangeDetail>).detail;
      if (!detail) return;
      setLocale(detail.locale);
    };
    window.addEventListener(LOCALE_CHANGE_EVENT, handler);
    return () => window.removeEventListener(LOCALE_CHANGE_EVENT, handler);
  }, []);

  /* Show the Android status bar while the modal is open; restore the
     immersive /player/ hidden state when it closes or unmounts open. */
  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      void setAndroidStatusBarVisibleDirect(true);
    } else if (wasOpenRef.current) {
      wasOpenRef.current = false;
      restoreVideoPlayerStatusBar();
    }
  }, [open]);

  useEffect(
    () => () => {
      if (!wasOpenRef.current) return;
      wasOpenRef.current = false;
      restoreVideoPlayerStatusBar();
    },
    [],
  );

  /**
   * Take over the settings nav click: open the dialog instead of navigating.
   *
   * Capture phase on `document`, so the link's default navigation and any
   * router-level handler never run. Only the settings entries are claimed —
   * every other click passes straight through untouched.
   *
   * Modified clicks (Ctrl/Cmd/Shift/Alt, middle button) are left alone: the
   * browser's "open in new tab" intent is not something a modal can honour.
   */
  const handleDocumentClick = useCallback((event: MouseEvent) => {
    if (event.defaultPrevented) return;
    if (!isPlainClick(event)) return;
    if (findSettingsNavTrigger(event.target) === null) return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(true);
  }, []);

  useEffect(() => {
    document.addEventListener('click', handleDocumentClick, true);
    return () =>
      document.removeEventListener('click', handleDocumentClick, true);
  }, [handleDocumentClick]);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        className="entei-player-settings-dialog"
        closeLabel={dict.playerUI.dialogClose}
        showCloseLabel
        /* The dialog has no visible title block of its own (the settings nav
           IS the header), so no description is advertised. */
        aria-describedby={undefined}
      >
        <DialogTitle className="entei-sr-only">
          {dict.settingsPage.title}
        </DialogTitle>
        {/* Radix unmounts the content when closed, so every open starts from a
            freshly mounted settings tree (its selection resets to the menu /
            General — never a stale pane from the previous visit). */}
        <SettingsApp embedded locale={locale} onClose={() => setOpen(false)} />
      </DialogContent>
    </Dialog>
  );
}
