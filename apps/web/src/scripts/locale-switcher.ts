import { getDictionary, getMetadata, isLocale } from '@i18n/index';
import { getSavedLocale, writePreference } from '@i18n/preferences';
import type { Locale } from '@i18n/types';
import {
  type LocaleChangeDetail,
  LOCALE_CHANGE_EVENT,
  type LocaleRequestDetail,
  LOCALE_REQUEST_EVENT,
} from '@i18n/locale-events';

/**
 * Entei Locale Switcher
 * -----------------------------------------------------------------------------
 * Runs as a module script at end of <body>. Handles:
 * 1. Applying the saved locale (set by the inline <head> script as
 *    `data-entei-locale` on <html>) to all `[data-i18n]` elements.
 * 2. Updating `<html lang>`, `<title>`, and `<meta name="description">`.
 * 3. Syncing the Language Selector `<select>` to the current locale.
 * 4. Listening for user-initiated locale changes and persisting them.
 * 5. Dispatching `entei:locale-change` CustomEvent after successful application
 *    so client-side components (React Player) can react to locale changes.
 *
 * PHASE0.md 8.192-225 — single URL `/`, no locale routing.
 * PHASE0.md 8.223 — FOUC must not be visually noticeable.
 * ---------------------------------------------------------------------------*/

const ROOT = document.documentElement;

/**
 * Apply a locale to the document: update text, lang, title, description,
 * and the Language Selector value. Does NOT persist — call `switchLocale`
 * for user-initiated changes.
 */
export function applyLocale(locale: Locale): void {
  // 2026-08-26: tutorial pages (/xx-tutorial/eizoudendenshi/) ship their own
  // per-locale static HTML (marked with `data-static-locale` on <html> by
  // BaseLayout). They ARE their locale — the saved preference must never
  // rewrite title/lang/copy there. In-page language links handle switching.
  // This single guard makes every mutation path inert: init, the selector
  // change handler, island LOCALE_REQUEST events, and bfcache pageshow.
  if (ROOT.hasAttribute('data-static-locale')) {
    return;
  }

  const dictionary = getDictionary(locale);
  const metadata = getMetadata(locale);

  ROOT.lang = locale;

  document.title = metadata.title;
  const descriptionMeta = document.querySelector<HTMLMetaElement>(
    'meta[name="description"]',
  );
  if (descriptionMeta) {
    descriptionMeta.content = metadata.description;
  }

  const translatable = document.querySelectorAll<HTMLElement>('[data-i18n]');
  translatable.forEach((element) => {
    const key = element.dataset.i18n;
    if (key === undefined) {
      return;
    }
    const text = resolveKey(dictionary, key);
    if (text !== null) {
      element.textContent = text;
    }
  });

  // Update aria-label on elements with data-i18n-aria-label (nav landmarks).
  const ariaLabelElements = document.querySelectorAll<HTMLElement>(
    '[data-i18n-aria-label]',
  );
  ariaLabelElements.forEach((element) => {
    const key = element.dataset.i18nAriaLabel;
    if (key === undefined) {
      return;
    }
    const text = resolveKey(dictionary, key);
    if (text !== null) {
      element.setAttribute('aria-label', text);
    }
  });

  const select = document.querySelector<HTMLSelectElement>(
    '[data-entei-language-select]',
  );
  if (select) {
    select.value = locale;
  }

  // Dispatch CustomEvent so React components can listen for locale changes.
  const detail: LocaleChangeDetail = { locale, dictionary };
  window.dispatchEvent(
    new CustomEvent<LocaleChangeDetail>(LOCALE_CHANGE_EVENT, { detail }),
  );
}

/**
 * Resolve a dot-notation key (e.g. `"hub.systemLabel"`) against the dictionary.
 * Returns `null` if the key path does not resolve to a string.
 */
export function resolveKey(dictionary: unknown, key: string): string | null {
  const parts = key.split('.');
  let current: unknown = dictionary;
  for (const part of parts) {
    if (
      typeof current === 'object' &&
      current !== null &&
      part in (current as Record<string, unknown>)
    ) {
      current = (current as Record<string, unknown>)[part];
    } else {
      return null;
    }
  }
  return typeof current === 'string' ? current : null;
}

/**
 * User-initiated locale change: apply to the document and persist.
 * Persistence failure does not block the in-page switch (PHASE0.md 8.224).
 */
export function switchLocale(locale: Locale): void {
  applyLocale(locale);
  writePreference(locale);
}

/**
 * Re-apply Android safe-area insets to `<html>` after a ClientRouter swap.
 *
 * Astro's `swapRootAttributes` resets ALL `<html>` attributes (including
 * `style`) during SPA navigation, wiping the CSS custom properties that the
 * `<head>` inline scripts pinned at 0 ms. This function reads the
 * `__ENTEI_ANDROID_INSETS__` bridge (injected by MainActivity.kt before the
 * first page load) and restores `--entei-safe-top` / `--entei-safe-bottom`.
 * No-op on desktop / Tauri / iOS where the bridge is undefined.
 */
export function applyAndroidSafeInsets(): void {
  try {
    const insets = (
      window as unknown as {
        __ENTEI_ANDROID_INSETS__?: {
          getTopPx?: () => number;
          getBottomPx?: () => number;
        };
      }
    ).__ENTEI_ANDROID_INSETS__;
    if (
      !insets ||
      typeof insets.getTopPx !== 'function' ||
      typeof insets.getBottomPx !== 'function'
    ) {
      return;
    }
    const top = Number(insets.getTopPx());
    const bottom = Number(insets.getBottomPx());
    const rootStyle = document.documentElement.style;
    if (Number.isFinite(top) && top > 0) {
      rootStyle.setProperty('--entei-safe-top', top + 'px');
    }
    if (Number.isFinite(bottom) && bottom > 0) {
      rootStyle.setProperty('--entei-safe-bottom', bottom + 'px');
    }
  } catch {
    /* Bridge missing or threw — keep env()/0px CSS defaults */
  }
}

/** Reveal the page after hydration (removes FOUC hiding class). */
function revealPage(): void {
  ROOT.classList.remove('entei-hydrating');
  delete ROOT.dataset.enteiLocale;
}

function init(): void {
  // 2026-08-26: on static-locale tutorial pages, skip applying the saved
  // preference entirely — applyLocale() also refuses to mutate these pages,
  // so no DOM text can be rewritten after load. The selector below stays
  // bound so a choice made here is persisted for Home; persistence only.
  //
  // ALWAYS read the SAVED locale (localStorage, fallback 'id') — never
  // getCurrentLocale(). revealPage() deletes `data-entei-locale` after the
  // first apply, so re-reading the dataset on a second init (astro:page-load
  // after a ClientRouter swap) would fall back to 'id' and roll the page back
  // to Indonesian even though the user saved 'ja'/'en'.
  if (!ROOT.hasAttribute('data-static-locale')) {
    applyLocale(getSavedLocale());
  }

  // Re-bind the in-page Language Selector on every astro:page-load — ClientRouter
  // replaces <body> on SPA navigation, so the previous <select> (and its
  // 'change' listener) is discarded with the old DOM. The dataset guard keeps
  // this idempotent for the SAME selector (e.g. the initial-load path where
  // both the module bootstrap and astro:page-load run init): without it the
  // 'change' listener would stack and each user switch would fire
  // entei:locale-change / writePreference more than once.
  const select = document.querySelector<HTMLSelectElement>(
    '[data-entei-language-select]',
  );
  if (select && !select.dataset.localeBound) {
    select.dataset.localeBound = 'true';
    select.addEventListener('change', (event) => {
      const target = event.target as HTMLSelectElement;
      if (isLocale(target.value)) {
        switchLocale(target.value);
      }
    });
  }

  // Restore Android safe-area insets wiped by Astro's swapRootAttributes.
  applyAndroidSafeInsets();

  revealPage();
}

// ---------------------------------------------------------------------------
// Listener registration — ALL window/document-level listeners are registered
// EXACTLY ONCE at module evaluation. Module scripts are evaluated a single time
// per document (ClientRouter SPA navigation swaps <body> but does NOT re-run
// module scripts), so top-level registration here can never stack duplicates.
// Per-DOM work (locale text re-apply, selector re-bind) happens inside init()
// / onSwapLocale(), which are invoked from the astro lifecycle events below.
// ---------------------------------------------------------------------------

/** Apply the saved locale to the freshly-swapped DOM and reveal the page. */
function onSwapLocale(): void {
  // The swapped-in <body> is server-rendered (Indonesian) HTML. Re-apply the
  // SAVED locale immediately (before paint) so there is no flash of
  // unlocalized content. applyLocale() reads localStorage, NOT the dataset,
  // so it is unaffected by revealPage() having cleared data-entei-locale.
  // On static-locale pages applyLocale() is inert and we only reveal.
  if (!ROOT.hasAttribute('data-static-locale')) {
    applyLocale(getSavedLocale());
  }
  // Restore Android safe-area insets wiped by Astro's swapRootAttributes.
  applyAndroidSafeInsets();
  revealPage();
}

// Locale-request events from React islands (LanguageCombobox) — single source
// of truth for locale switching. window survives SPA swaps, so one registration
// serves every page.
window.addEventListener(LOCALE_REQUEST_EVENT, ((event: CustomEvent<LocaleRequestDetail>) => {
  if (event.detail?.locale && isLocale(event.detail.locale)) {
    switchLocale(event.detail.locale);
  }
}) as EventListener);

// Re-apply locale on browser back/forward (bfcache restore). Registered once;
// the handler reads fresh state on every invocation.
window.addEventListener('pageshow', (event: PageTransitionEvent) => {
  if (event.persisted) {
    const locale = getSavedLocale();
    applyLocale(locale);
  }
});

// ClientRouter SPA navigation: the new <body> arrives as server-rendered
// (Indonesian) HTML. Immediately re-apply the saved locale and reveal — this
// runs BEFORE astro:page-load and before the new page paints, so there is no
// flash of unlocalized content.
document.addEventListener('astro:after-swap', onSwapLocale);

// astro:page-load fires on the INITIAL load as well as after every SPA
// navigation, so it is the single re-initialization hook for per-DOM work
// (locale text + selector binding). init() is idempotent.
document.addEventListener('astro:page-load', init);

// Initial load: module scripts are deferred, so the DOM is already parsed by
// the time this runs. astro:page-load also covers this case, but firing init
// here keeps behavior identical for environments/tests where the astro event
// may not be dispatched.
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
