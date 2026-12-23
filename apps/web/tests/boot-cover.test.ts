/**
 * Boot cover release controller — unit tests (fake timers).
 * ---------------------------------------------------------------------------
 * Covers the release contract: ready event + fonts + minimum display time,
 * the safety timeout, and the SPA leftover-cover removal.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import {
  BOOT_COMPLETE_EVENT,
  BOOT_COVER_FADE_MS,
  BOOT_COVER_LEAVE_CLASS,
  BOOT_COVER_MIN_MS,
  BOOT_COVER_TIMEOUT_MS,
  BOOT_DONE_CLASS,
  BOOT_READY_EVENT,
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
  document.documentElement.classList.remove(BOOT_DONE_CLASS);
});

afterEach(() => {
  document.body.innerHTML = '';
  document.documentElement.classList.remove(BOOT_DONE_CLASS);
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
});

describe('dispatchAppReady', () => {
  it('dispatches the shared entei:app-ready event', () => {
    const listener = vi.fn();
    window.addEventListener(BOOT_READY_EVENT, listener, { once: true });
    dispatchAppReady();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
