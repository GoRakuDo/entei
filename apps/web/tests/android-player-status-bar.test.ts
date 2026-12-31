/**
 * Android Player status-bar contract.
 * ---------------------------------------------------------------------------
 * `/player/` keeps the Android system status bar visible only when the video
 * is empty in portrait; loaded media hides it in portrait and landscape alike,
 * as do landscape rotation and document fullscreen (immersive playback).
 * `bindPlayerStatusBar` wires that state to a `setVisible` callback and
 * re-applies it on orientation / fullscreen changes; closing the settings
 * modal restores that same current state.
 */
import './jsdom-host';

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  bindPlayerStatusBar,
  shouldShowPlayerStatusBar,
} from '@/features/player/control-helpers';

interface FakeMediaQueryList {
  matches: boolean;
  media: string;
  listeners: Set<() => void>;
  addEventListener(type: string, fn: () => void): void;
  removeEventListener(type: string, fn: () => void): void;
  setMatches(next: boolean): void;
}

interface FakeDocument {
  fullscreenElement: Element | null;
  webkitFullscreenElement?: Element | null;
  listeners: Map<string, Set<() => void>>;
  addEventListener(type: string, fn: () => void): void;
  removeEventListener(type: string, fn: () => void): void;
  emit(type: string): void;
}

function makeFakeMatchMedia(initialLandscape: boolean): {
  matchMedia: (query: string) => MediaQueryList;
  setLandscape: (landscape: boolean) => void;
  listenerCount: () => number;
} {
  let landscape = initialLandscape;
  const mql: FakeMediaQueryList = {
    matches: landscape,
    media: '(orientation: landscape)',
    listeners: new Set(),
    addEventListener(type, fn) {
      if (type === 'change') mql.listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'change') mql.listeners.delete(fn);
    },
    setMatches(next) {
      mql.matches = next;
      for (const fn of [...mql.listeners]) fn();
    },
  };
  return {
    matchMedia: () => mql as unknown as MediaQueryList,
    setLandscape: (next) => {
      landscape = next;
      mql.setMatches(next);
    },
    listenerCount: () => mql.listeners.size,
  };
}

function makeFakeDocument(): FakeDocument {
  const doc: FakeDocument = {
    fullscreenElement: null,
    listeners: new Map(),
    addEventListener(type, fn) {
      const set = doc.listeners.get(type) ?? new Set();
      set.add(fn);
      doc.listeners.set(type, set);
    },
    removeEventListener(type, fn) {
      doc.listeners.get(type)?.delete(fn);
    },
    emit(type) {
      for (const fn of [...(doc.listeners.get(type) ?? [])]) fn();
    },
  };
  return doc;
}

describe('shouldShowPlayerStatusBar', () => {
  it('is true in portrait', () => {
    const { matchMedia } = makeFakeMatchMedia(false);
    const doc = makeFakeDocument();
    expect(
      shouldShowPlayerStatusBar({
        matchMedia,
        document: doc as unknown as Document,
      }),
    ).toBe(true);
  });

  it('is false in landscape', () => {
    const { matchMedia } = makeFakeMatchMedia(true);
    const doc = makeFakeDocument();
    expect(
      shouldShowPlayerStatusBar({
        matchMedia,
        document: doc as unknown as Document,
      }),
    ).toBe(false);
  });

  it('is false in document fullscreen', () => {
    const { matchMedia } = makeFakeMatchMedia(false);
    const doc = makeFakeDocument();
    doc.fullscreenElement = document.body;
    expect(
      shouldShowPlayerStatusBar({
        matchMedia,
        document: doc as unknown as Document,
      }),
    ).toBe(false);
  });

  it('is false when landscape and fullscreen', () => {
    const { matchMedia } = makeFakeMatchMedia(true);
    const doc = makeFakeDocument();
    doc.webkitFullscreenElement = document.body;
    expect(
      shouldShowPlayerStatusBar({
        matchMedia,
        document: doc as unknown as Document,
      }),
    ).toBe(false);
  });

  it('is false in portrait when media is loaded', () => {
    const { matchMedia } = makeFakeMatchMedia(false);
    const doc = makeFakeDocument();
    expect(
      shouldShowPlayerStatusBar(
        { matchMedia, document: doc as unknown as Document },
        true,
      ),
    ).toBe(false);
  });

  it('is false in landscape when media is loaded', () => {
    const { matchMedia } = makeFakeMatchMedia(true);
    const doc = makeFakeDocument();
    expect(
      shouldShowPlayerStatusBar(
        { matchMedia, document: doc as unknown as Document },
        true,
      ),
    ).toBe(false);
  });

  it('returns to the portrait default when media is cleared', () => {
    const { matchMedia } = makeFakeMatchMedia(false);
    const doc = makeFakeDocument();
    expect(
      shouldShowPlayerStatusBar(
        { matchMedia, document: doc as unknown as Document },
        false,
      ),
    ).toBe(true);
  });
});

describe('bindPlayerStatusBar', () => {
  it('applies the portrait state immediately on bind', () => {
    const { matchMedia } = makeFakeMatchMedia(false);
    const doc = makeFakeDocument();
    const calls: boolean[] = [];

    const unbind = bindPlayerStatusBar((v) => calls.push(v), {
      matchMedia,
      document: doc as unknown as Document,
    });
    unbind();

    expect(calls).toEqual([true]);
  });

  it('hides on landscape change and shows again when back to portrait', () => {
    const { matchMedia, setLandscape } = makeFakeMatchMedia(false);
    const doc = makeFakeDocument();
    const calls: boolean[] = [];

    const unbind = bindPlayerStatusBar((v) => calls.push(v), {
      matchMedia,
      document: doc as unknown as Document,
    });
    setLandscape(true);
    setLandscape(false);
    unbind();

    expect(calls).toEqual([true, false, true]);
  });

  it('hides on fullscreenchange and shows again on exit', () => {
    const { matchMedia } = makeFakeMatchMedia(false);
    const doc = makeFakeDocument();
    const calls: boolean[] = [];

    const unbind = bindPlayerStatusBar((v) => calls.push(v), {
      matchMedia,
      document: doc as unknown as Document,
    });
    doc.fullscreenElement = document.body;
    doc.emit('fullscreenchange');
    doc.fullscreenElement = null;
    doc.emit('fullscreenchange');
    unbind();

    expect(calls).toEqual([true, false, true]);
  });

  it('reacts to the webkit-prefixed fullscreen event too', () => {
    const { matchMedia } = makeFakeMatchMedia(false);
    const doc = makeFakeDocument();
    const calls: boolean[] = [];

    const unbind = bindPlayerStatusBar((v) => calls.push(v), {
      matchMedia,
      document: doc as unknown as Document,
    });
    doc.webkitFullscreenElement = document.body;
    doc.emit('webkitfullscreenchange');
    unbind();

    expect(calls).toEqual([true, false]);
  });

  it('hides the bar immediately in portrait when media is loaded', () => {
    const { matchMedia } = makeFakeMatchMedia(false);
    const doc = makeFakeDocument();
    const calls: boolean[] = [];

    const unbind = bindPlayerStatusBar(
      (v) => calls.push(v),
      { matchMedia, document: doc as unknown as Document },
      true,
    );
    unbind();

    expect(calls).toEqual([false]);
  });

  it('hides the bar on orientation changes while media stays loaded', () => {
    const { matchMedia, setLandscape } = makeFakeMatchMedia(false);
    const doc = makeFakeDocument();
    const calls: boolean[] = [];

    const unbind = bindPlayerStatusBar(
      (v) => calls.push(v),
      { matchMedia, document: doc as unknown as Document },
      true,
    );
    setLandscape(true);
    setLandscape(false);
    unbind();

    expect(calls).toEqual([false, false, false]);
  });

  it('removes every listener when unbound', () => {
    const { matchMedia, setLandscape, listenerCount } =
      makeFakeMatchMedia(false);
    const doc = makeFakeDocument();
    const calls: boolean[] = [];

    const unbind = bindPlayerStatusBar((v) => calls.push(v), {
      matchMedia,
      document: doc as unknown as Document,
    });
    expect(listenerCount()).toBe(1);
    expect(doc.listeners.get('fullscreenchange')?.size).toBe(1);
    expect(doc.listeners.get('webkitfullscreenchange')?.size).toBe(1);

    unbind();
    expect(listenerCount()).toBe(0);
    expect(doc.listeners.get('fullscreenchange')?.size).toBe(0);
    expect(doc.listeners.get('webkitfullscreenchange')?.size).toBe(0);

    setLandscape(true);
    doc.fullscreenElement = document.body;
    doc.emit('fullscreenchange');
    expect(calls).toEqual([true]);
  });
});

describe('controls layer padding CSS contract', () => {
  const webRoot = fileURLToPath(new URL('..', import.meta.url));
  const css = readFileSync(join(webRoot, 'src/styles/player.css'), 'utf8');

  it('keeps the base controls layer inset at 16px on all four sides', () => {
    expect(css).toMatch(
      /\.entei-controls-layer \{[^}]*padding: var\(--entei-space-16\);/,
    );
  });

  it('tightens only block padding to 8px in mobile portrait', () => {
    expect(css).toMatch(
      /@media \(max-width: 767px\) and \(orientation: portrait\) \{\s*\.entei-controls-layer \{[^}]*padding-block: var\(--entei-space-8\);/,
    );
    expect(css).not.toMatch(/\.entei-controls-layer \{[^}]*padding-inline:/);
  });

  it('has no portrait-safe-top padding-top override on the controls layer', () => {
    expect(css).not.toMatch(
      /\.entei-controls-layer \{\s*padding-top:/,
    );
    expect(css).not.toMatch(
      /@media \(orientation: portrait\) \{\s*body:not\(\.entei-fullscreen-active\) \.entei-controls-layer/,
    );
  });
});
