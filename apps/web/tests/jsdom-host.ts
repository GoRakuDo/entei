/**
 * Host DOM for component tests — installed only when the runner has none.
 * ---------------------------------------------------------------------------
 * `bun test`'s `environment = "jsdom"` (bunfig.toml) is what normally gives
 * every test file a `document`. On a runner where that environment does not
 * materialise (bun 1.4.5 installs no DOM even for a scratch project, measured
 * 2026-11), every `@testing-library/react` render dies on `document is not
 * defined` — the test is fine, the host is missing.
 *
 * This module closes that gap instead of leaving the assertions unrunnable: it
 * builds ONE jsdom window and promotes its realm onto `globalThis`, which is
 * exactly what the test environment would have done. It must be imported
 * BEFORE `@testing-library/react` (module evaluation order), and it does
 * nothing when a DOM is already present, so the same file still runs under the
 * real environment untouched.
 *
 * Only what a React/Radix tree touches is promoted (`jsdom` itself supplies
 * the rest): the realm's constructors and helpers, `window`, `document`, plus
 * the one browser API jsdom does not implement — `ResizeObserver`.
 */

import { JSDOM } from 'jsdom';

const HOST_URL = 'http://localhost/player/';

/**
 * Host capabilities bun must KEEP (see the promotion loop below).
 */
const HOST_OWNED = new Set([
  'globalThis',
  'global',
  'process',
  'Buffer',
  'console',
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'clearInterval',
  'setImmediate',
  'clearImmediate',
  'queueMicrotask',
  'fetch',
  'crypto',
  'performance',
  'structuredClone',
  'URL',
  'URLSearchParams',
  'TextEncoder',
  'TextDecoder',
  'ReadableStream',
  'WritableStream',
  'TransformStream',
  'WebSocket',
  'navigator',
  'require',
  'module',
  'exports',
  '__dirname',
  '__filename',
  'Bun',
  'atob',
  'btoa',
]);

type Globals = Record<string, unknown>;

/** The raw jsdom window (before the public proxy view) for host tweaks. */
let hostWindow: Globals | undefined;

function installResizeObserverStub(): void {
  const globals = globalThis as unknown as Globals;
  if ('ResizeObserver' in globals) return;
  class StubResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  globals.ResizeObserver = StubResizeObserver;
  if (hostWindow) hostWindow.ResizeObserver = StubResizeObserver;
}

if (typeof (globalThis as unknown as Globals).document === 'undefined') {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: HOST_URL,
    pretendToBeVisual: true,
  });
  const win = dom.window as unknown as Globals;
  hostWindow = win;
  const globals = globalThis as unknown as Globals;
  Object.defineProperty(globals, '__jsdomWindowRef', { configurable: true, value: win });

  /* Promote the window's own members (Element, HTMLElement, Node, Event,
     MouseEvent, MutationObserver, getComputedStyle, localStorage, …), replacing
     bun's same-named ones: bun also ships its own `Event` / `EventTarget`, and
     a node from the jsdom document rejects an event built by another realm's
     constructor (`parameter 1 is not of type 'Event'` — measured while Radix
     dispatched its dismiss / focus-outside events). Timers, network, encoding
     and `navigator` stay bun's: jsdom's are bound to a window event loop this
     test does not run. */
  /* Promote the window's own members and its prototype chain (addEventListener,
     dispatchEvent, getComputedStyle, …) — bun already ships its own
     `EventTarget` methods on globalThis, and a jsdom node rejects an event
     dispatched through bun's native EventTarget (`must be an instance of
     Event`). Timers, network, encoding and `navigator` stay bun's: jsdom's
     are bound to a window event loop this test does not run. */
  const promoted = new Set<PropertyKey>();
  for (let source: unknown = win; source && source !== Object.prototype; ) {
    for (const key of Object.getOwnPropertyNames(source)) {
      if (promoted.has(key) || key === 'constructor' || HOST_OWNED.has(key)) continue;
      promoted.add(key);
      try {
        const raw = win[key];
        // jsdom Window methods brand-check their receiver (`this`), so a
        // function copied off the window object must stay bound to it.
        // Constructors (Event, Element, …) have a `prototype` and must NOT
        // be bound.
        const value =
          typeof raw === 'function' && raw.prototype === undefined ? raw.bind(win) : raw;
        Object.defineProperty(globals, key, {
          configurable: true,
          writable: true,
          value,
        });
      } catch {
        /* non-configurable host property — leave the host's own binding */
      }
    }
    source = Object.getPrototypeOf(source);
  }
  Object.defineProperty(globals, 'document', {
    configurable: true,
    writable: true,
    value: win.document,
  });

  /* `window` is a view over BOTH realms. In the real jsdom environment Bun
     installs, `window` and `globalThis` are the same object, so a test that
     sets `globalThis.__TAURI_INTERNALS__` is seen by source that reads
     `window.__TAURI_INTERNALS__`, and vice versa. Our fallback host promotes
     jsdom members onto `globalThis`; this proxy closes the remaining gap for
     writes in either direction and for jsdom-only properties. */
  const boundCache = new Map<PropertyKey, unknown>();
  const windowProxy = new Proxy(win, {
    get(target, prop) {
      if (Object.prototype.hasOwnProperty.call(globalThis, prop)) {
        return (globalThis as unknown as Globals)[prop as string];
      }
      const value = Reflect.get(target, prop, target);
      if (typeof value === 'function' && value.prototype === undefined) {
        if (!boundCache.has(prop)) boundCache.set(prop, value.bind(target));
        return boundCache.get(prop);
      }
      return value;
    },
    set(_target, prop, value) {
      (globalThis as unknown as Globals)[prop as string] = value;
      return true;
    },
    has(_target, prop) {
      return prop in globalThis || prop in win;
    },
    deleteProperty(_target, prop) {
      delete (globalThis as unknown as Globals)[prop as string];
      return true;
    },
    defineProperty(_target, prop, descriptor) {
      Object.defineProperty(globalThis, prop, descriptor);
      return true;
    },
    ownKeys(target) {
      const keys = new Set<string | symbol>();
      for (const key of Reflect.ownKeys(target)) {
        if (typeof key !== 'number') keys.add(key);
      }
      for (const key of Reflect.ownKeys(globalThis)) {
        if (typeof key !== 'number') keys.add(key);
      }
      return [...keys];
    },
    getOwnPropertyDescriptor(target, prop) {
      const globalDescriptor = Object.getOwnPropertyDescriptor(globalThis, prop);
      if (globalDescriptor) return { ...globalDescriptor, configurable: true };
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  Object.defineProperty(globals, 'window', {
    configurable: true,
    writable: true,
    value: windowProxy,
  });

  /* Bun's `URL.createObjectURL` only accepts Bun's own `Blob`. This host keeps
     jsdom's `Blob` / `File` (so jsdom's `FileReader` accepts them) and JSdom's
     `URL` has no `createObjectURL` at all — so give the kept Bun `URL` a blob
     URL registry that accepts the jsdom realm's blobs. */
  const URLClass = (globalThis as unknown as { URL: typeof URL }).URL;
  const nativeCreateObjectURL = URLClass.createObjectURL?.bind(URLClass);
  const nativeRevokeObjectURL = URLClass.revokeObjectURL?.bind(URLClass);
  const blobUrls = new Map<string, unknown>();
  let blobSeq = 0;
  URLClass.createObjectURL = ((value: unknown): string => {
    if (value instanceof (win.Blob as new (...args: never[]) => unknown)) {
      const url = `blob:${HOST_URL}${++blobSeq}`;
      blobUrls.set(url, value);
      return url;
    }
    if (nativeCreateObjectURL) return nativeCreateObjectURL(value as Blob);
    throw new TypeError('createObjectURL expects a Blob object');
  }) as typeof URL.createObjectURL;
  URLClass.revokeObjectURL = ((url: string): void => {
    if (blobUrls.delete(url)) return;
    nativeRevokeObjectURL?.(url);
  }) as typeof URL.revokeObjectURL;

  /* Keep assertion failure messages small: Bun's `expect(el).toBeNull()`
     serialises the received jsdom node (including React's `__reactFiber$` /
     `__reactProps$` expandos), which produced a 91 MB error string and blocked
     the event loop for >1s per poll — long enough to stall RTL's `waitFor` and
     let its timeout win. A short inspect representation keeps the failure
     instant and readable. */
  const inspectSymbols = [
    Symbol.for('bun.inspect.custom'),
    Symbol.for('nodejs.util.inspect.custom'),
  ];
  const nodePrototype = (win.Node as { prototype: object } | undefined)?.prototype;
  for (const inspectSymbol of inspectSymbols) {
    if (!nodePrototype || inspectSymbol in nodePrototype) continue;
    Object.defineProperty(nodePrototype, inspectSymbol, {
      configurable: true,
      value(this: { nodeName?: string }) {
        return `<${(this.nodeName ?? 'node').toLowerCase()}>`;
      },
    });
  }
}

installResizeObserverStub();