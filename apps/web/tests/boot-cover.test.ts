/**
 * Boot cover release controller — unit tests (fake timers).
 * ---------------------------------------------------------------------------
 * Covers the release contract: ready event + fonts + minimum display time,
 * the safety timeout, and the SPA leftover-cover removal.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import {
  BOOT_APP_READY_ATTR,
  BOOT_COMPLETE_EVENT,
  BOOT_COVER_FADE_MS,
  BOOT_COVER_LEAVE_CLASS,
  BOOT_COVER_MIN_MS,
  BOOT_COVER_TIMEOUT_MS,
  BOOT_DONE_CLASS,
  BOOT_READY_EVENT,
  BOOT_SHOWN_STORAGE_KEY,
  dispatchAppReady,
  startBootCover,
} from '@/features/boot/boot-cover';

function mountCover(waitForAppReady: boolean): HTMLElement {
  document.body.innerHTML = `<div class="entei-boot-cover" data-entei-boot${
    waitForAppReady ? ' data-wait-for-app-ready="true"' : ''
  }></div>`;
  return document.querySelector<HTMLElement>('[data-entei-boot]')!;
}

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '';
  sessionStorage.clear();
  document.documentElement.classList.remove(BOOT_DONE_CLASS);
  document.documentElement.removeAttribute(BOOT_APP_READY_ATTR);
});

afterEach(() => {
  document.body.innerHTML = '';
  sessionStorage.clear();
  document.documentElement.classList.remove(BOOT_DONE_CLASS);
  document.documentElement.removeAttribute(BOOT_APP_READY_ATTR);
  delete (document as unknown as { fonts?: unknown }).fonts;
  vi.useRealTimers();
});

describe('startBootCover (waitForAppReady)', () => {
  it('releases only after app-ready, minimum duration and fade', () => {
    const cover = mountCover(true);
    startBootCover();

    // Minimum display elapses, but the page has not signalled ready yet.
    vi.advanceTimersByTime(BOOT_COVER_MIN_MS);
    expect(cover.isConnected).toBe(true);
    expect(cover.classList.contains(BOOT_COVER_LEAVE_CLASS)).toBe(false);

    dispatchAppReady();
    expect(cover.classList.contains(BOOT_COVER_LEAVE_CLASS)).toBe(true);
    expect(cover.isConnected).toBe(true);

    vi.advanceTimersByTime(BOOT_COVER_FADE_MS - 1);
    expect(cover.isConnected).toBe(true);
    vi.advanceTimersByTime(1);
    expect(cover.isConnected).toBe(false);
    expect(document.documentElement.classList.contains(BOOT_DONE_CLASS)).toBe(true);
  });

  it('holds the minimum display time even when ready fires immediately', () => {
    const cover = mountCover(true);
    startBootCover();
    dispatchAppReady();

    vi.advanceTimersByTime(BOOT_COVER_MIN_MS - 1);
    expect(cover.classList.contains(BOOT_COVER_LEAVE_CLASS)).toBe(false);

    vi.advanceTimersByTime(1);
    expect(cover.classList.contains(BOOT_COVER_LEAVE_CLASS)).toBe(true);
    vi.advanceTimersByTime(BOOT_COVER_FADE_MS);
    expect(cover.isConnected).toBe(false);
  });

  it('waits for document.fonts.ready before releasing', async () => {
    const cover = mountCover(true);
    let resolveFonts: () => void = () => {};
    const ready = new Promise<void>((resolve) => {
      resolveFonts = resolve;
    });
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: { ready },
    });

    startBootCover();
    dispatchAppReady();
    vi.advanceTimersByTime(BOOT_COVER_MIN_MS);
    expect(cover.classList.contains(BOOT_COVER_LEAVE_CLASS)).toBe(false);

    resolveFonts();
    await flushMicrotasks();
    expect(cover.classList.contains(BOOT_COVER_LEAVE_CLASS)).toBe(true);
    vi.advanceTimersByTime(BOOT_COVER_FADE_MS);
    expect(cover.isConnected).toBe(false);
  });

  it('always releases at the safety timeout without a ready signal', () => {
    const cover = mountCover(true);
    startBootCover();

    vi.advanceTimersByTime(BOOT_COVER_TIMEOUT_MS - 1);
    expect(cover.classList.contains(BOOT_COVER_LEAVE_CLASS)).toBe(false);

    vi.advanceTimersByTime(1);
    expect(cover.classList.contains(BOOT_COVER_LEAVE_CLASS)).toBe(true);
    vi.advanceTimersByTime(BOOT_COVER_FADE_MS);
    expect(cover.isConnected).toBe(false);
    expect(document.documentElement.classList.contains(BOOT_DONE_CLASS)).toBe(true);
  });

  it('emits entei:boot-complete once the cover is removed', () => {
    const cover = mountCover(true);
    const completed = vi.fn();
    window.addEventListener(BOOT_COMPLETE_EVENT, completed, { once: true });
    startBootCover();
    dispatchAppReady();
    vi.advanceTimersByTime(BOOT_COVER_MIN_MS + BOOT_COVER_FADE_MS);
    expect(cover.isConnected).toBe(false);
    expect(completed).toHaveBeenCalledTimes(1);
  });
});

describe('startBootCover (auto-ready pages)', () => {
  it('releases after load + first paint + minimum duration, no app-ready event', () => {
    const cover = mountCover(false);
    startBootCover();

    vi.advanceTimersByTime(BOOT_COVER_MIN_MS - 1);
    expect(cover.classList.contains(BOOT_COVER_LEAVE_CLASS)).toBe(false);

    vi.advanceTimersByTime(1);
    expect(cover.classList.contains(BOOT_COVER_LEAVE_CLASS)).toBe(true);
    vi.advanceTimersByTime(BOOT_COVER_FADE_MS);
    expect(cover.isConnected).toBe(false);
  });
});

describe('startBootCover (SPA leftover)', () => {
  it('removes a swapped-in cover immediately when the app already booted', () => {
    document.documentElement.classList.add(BOOT_DONE_CLASS);
    const cover = mountCover(false);
    startBootCover();
    expect(cover.isConnected).toBe(false);
    expect(cover.classList.contains(BOOT_COVER_LEAVE_CLASS)).toBe(false);
  });

  it('removes a leftover cover on the next astro:page-load once boot is done', () => {
    document.documentElement.classList.add(BOOT_DONE_CLASS);
    const cover = mountCover(false);
    document.dispatchEvent(new Event('astro:page-load'));
    expect(cover.isConnected).toBe(false);
    expect(document.querySelector('[data-entei-boot]')).toBeNull();
  });

  it('does not start a second controller for the same cover', () => {
    const cover = mountCover(true);
    startBootCover();
    const secondCleanup = startBootCover();
    secondCleanup();
    // The first controller is still alive: ready + min + fade releases it.
    dispatchAppReady();
    vi.advanceTimersByTime(BOOT_COVER_MIN_MS + BOOT_COVER_FADE_MS);
    expect(cover.isConnected).toBe(false);
  });
});

describe('app-ready before the cover controller registers', () => {
  it('treats an already-set data-entei-app-ready as ready (no 3s wait)', () => {
    const cover = mountCover(true);
    document.documentElement.setAttribute(BOOT_APP_READY_ATTR, '1');
    startBootCover();

    // Ready immediately, but still held by the minimum display time.
    vi.advanceTimersByTime(BOOT_COVER_MIN_MS - 1);
    expect(cover.classList.contains(BOOT_COVER_LEAVE_CLASS)).toBe(false);

    vi.advanceTimersByTime(1);
    expect(cover.classList.contains(BOOT_COVER_LEAVE_CLASS)).toBe(true);
    vi.advanceTimersByTime(BOOT_COVER_FADE_MS);
    expect(cover.isConnected).toBe(false);
  });
});

describe('boot cover shows once per session', () => {
  it('records the session mark once the cover is shown and removed', () => {
    const cover = mountCover(true);
    startBootCover();
    expect(sessionStorage.getItem(BOOT_SHOWN_STORAGE_KEY)).toBeNull();
    dispatchAppReady();
    vi.advanceTimersByTime(BOOT_COVER_MIN_MS + BOOT_COVER_FADE_MS);
    expect(cover.isConnected).toBe(false);
    expect(sessionStorage.getItem(BOOT_SHOWN_STORAGE_KEY)).toBe('1');
  });

  it('hides the cover immediately on a later full load in the same session', () => {
    sessionStorage.setItem(BOOT_SHOWN_STORAGE_KEY, '1');
    const cover = mountCover(true);
    startBootCover();
    // No animation, no waiting for app-ready / min duration / safety timeout.
    expect(cover.isConnected).toBe(false);
    expect(cover.classList.contains(BOOT_COVER_LEAVE_CLASS)).toBe(false);
    expect(document.documentElement.classList.contains(BOOT_DONE_CLASS)).toBe(true);

    // Even a cover swapped in afterwards stays hidden.
    const next = mountCover(false);
    startBootCover();
    expect(next.isConnected).toBe(false);
  });
});

describe('dispatchAppReady', () => {
  it('dispatches the shared entei:app-ready event', () => {
    const listener = vi.fn();
    window.addEventListener(BOOT_READY_EVENT, listener, { once: true });
    dispatchAppReady();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('records readiness on <html> so a late listener still sees it', () => {
    dispatchAppReady();
    expect(document.documentElement.getAttribute(BOOT_APP_READY_ATTR)).toBe('1');
  });
});
