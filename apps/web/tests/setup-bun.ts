/**
 * Bun test preload (loaded via `bunfig.toml` → `[test].preload`).
 * ---------------------------------------------------------------------------
 * Runs once per test file, before any test module is imported.
 *
 * Environment shims live here:
 *
 * 1. `@testing-library/react` registers its automatic `cleanup()` by checking
 *    for a global `afterEach` *at module-evaluation time*. Bun exposes the
 *    test API only through `bun:test` (there are no `globalThis.describe/
 *    it/expect/afterEach` globals), so without this shim the auto-cleanup is
 *    silently skipped and rendered trees leak between tests in the same file.
 *
 * 2. `@testing-library/jest-dom` matchers (`toBeInTheDocument`, …) are
 *    extended onto Bun's `expect` once, so test files no longer need
 *    `import '@testing-library/jest-dom/vitest'`.
 *
 * 3. React's passive effects (`useEffect`) are flushed before an async query
 *    resolves. Bun's scheduler runs the passive-effect task *after* the task
 *    that commits the DOM, so `findBy*`/`waitFor` can resolve while a
 *    component's effects (audio registration, IntersectionObserver attach)
 *    are still pending — the test then interacts with a tree whose effects
 *    have not run. Node's scheduler happened to win that race; Bun's does
 *    not. One extra `act()` pass in `asyncWrapper` closes the gap for every
 *    `findBy*`/`waitFor` call in the suite.
 *
 * 4. `window.matchMedia` is (re)installed as a plain function. jsdom has no
 *    implementation, so files assign their own mock and then call
 *    `vi.restoreAllMocks()`, which leaves a function that returns
 *    `undefined`. The jsdom `window` object is reused across files in one
 *    `bun test` run, so that broken value leaks into the next file.
 *
 * 5. Bun 1.4.5 regressed the `bun:test` `vi` surface that 1.4.4 exposed:
 *    `vi.hoisted`, `vi.stubGlobal`, `vi.unstubAllGlobals`, `vi.mocked`,
 *    `vi.waitFor`, `vi.runAllTicks`, `vi.advanceTimersByTimeAsync`, and
 *    `vi.spyOn(obj, prop, 'get' | 'set')` are gone (measured 1.4.5 /
 *    a7733435c), even though the suite compiles against `bun-test.d.ts`.
 *    The shims below restore that surface on the `vi` object, and the
 *    source transform restores `vi.hoisted`'s hoisting semantics (Bun's
 *    transpiler no longer lifts those initialisers above imports, so a
 *    hoisted `vi.mock` factory would hit a TDZ ReferenceError).
 */

import './jsdom-host';
import { afterEach, beforeEach, expect, vi, jest } from 'bun:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// `vi.hoisted` initialisers are moved to the very top of the file by the
// transform below, before the `bun:test` import binding exists — they reach
// the same object through this global instead.
const viObject = vi as unknown as AnyVi;
/** Bun 1.4.5 regressed the `vi` surface 1.4.4 exposed (see the file header). */
const needsBun145Shims = typeof viObject.hoisted !== 'function';
/** Bun 1.4.5 also dropped `import.meta.glob` (1.4.4 had it natively). */
const needsImportMetaGlobShim = typeof (import.meta as unknown as { glob?: unknown }).glob !== 'function';

(globalThis as unknown as Record<string, unknown>).__bunTestVi = vi;
if (needsBun145Shims) {
  // RTL's `waitFor` feature-detects Jest fake timers via the free `jest` global
  // and then calls `jest.advanceTimersByTime(...)`. Bun 1.4.5's fake timers set
  // `setTimeout.clock` (so detection succeeds) but expose no global `jest` →
  // ReferenceError. Publishing bun:test's `jest` restores the 1.4.4 surface.
  (globalThis as unknown as Record<string, unknown>).jest = jest;
}

/**
 * Bun 1.4.5 no longer hoists `const x = vi.hoisted(...)` above imports. Move
 * each top-level `const NAME = vi.hoisted(...)` statement to the top of the
 * file and point its `vi.` references at the preload's already-initialised
 * `vi`. Test files that do not use `vi.hoisted` are returned untouched.
 */
function hoistViHoisted(source: string): string {
  if (!source.includes('vi.hoisted')) return source;

  const declaration = /^const\s+[A-Za-z_$][\w$]*\s*=\s*vi\.hoisted\s*\(/gm;
  const hoisted: string[] = [];
  let result = '';
  let cursor = 0;

  for (let match = declaration.exec(source); match; match = declaration.exec(source)) {
    const start = match.index;
    const open = source.indexOf('(', start + match[0].length - 1);
    let depth = 0;
    let end = -1;
    let quote: string | null = null;
    for (let i = open; i < source.length; i += 1) {
      const ch = source[i];
      if (quote) {
        if (ch === '\\') i += 1;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') quote = ch;
      else if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end < 0) break;
    if (source[end] === ';') end += 1;
    if (source[end] === '\r') end += 1;
    if (source[end] === '\n') end += 1;

    const statement = source
      .slice(start, end)
      .replace(/(?<![\w$.])vi\./g, '(__bunTestVi as typeof vi).');
    hoisted.push(statement.trimEnd());
    result += source.slice(cursor, start);
    cursor = end;
  }

  if (hoisted.length === 0) return source;
  result += source.slice(cursor);
  return `${hoisted.join('\n')}\n${result}`;
}

interface BunRuntime {
  plugin(options: {
    name: string;
    setup(build: {
      onLoad(
        options: { filter: RegExp },
        callback: (args: { path: string }) => Promise<{ contents: string; loader: 'ts' | 'tsx' }>,
      ): void;
    }): void;
  }): void;
  file(path: string): { text(): Promise<string> };
  Glob: new (pattern: string) => {
    scanSync(options: { cwd: string; onlyFiles: boolean }): Iterable<string>;
  };
}

const bunRuntime = Bun as unknown as BunRuntime;

bunRuntime.plugin({
  name: 'bun-145-shims',
  setup(build) {
    if (needsBun145Shims) {
      build.onLoad({ filter: /[\\/]tests[\\/].*\.(ts|tsx)$/ }, async (args) => {
        const source = await bunRuntime.file(args.path).text();
        const loader = args.path.endsWith('.tsx') ? 'tsx' : 'ts';
        if (args.path.endsWith('.d.ts') || !source.includes('vi.hoisted')) {
          return { contents: source, loader };
        }
        return { contents: hoistViHoisted(source), loader };
      });
      // Bun 1.4.5 resolves a `vi.mock('@/…/db')` against the resolved FILE, so a
      // relative `./db` import inside an app module silently resolves to the mock
      // namespace and dies on `Export named 'isTrackerDBReady' not found` when the
      // test's factory only mocks the functions it exercises (Bun 1.4.4 matched
      // the caller's specifier string, leaving `./db` real). A query suffix gives
      // old-db-gate the real module again, restoring the 1.4.4 behaviour.
      build.onLoad({ filter: /old-db-gate\.ts$/ }, async (args) => {
        const source = await bunRuntime.file(args.path).text();
        return {
          contents: source.replace(/from '\.\/db'/g, "from './db?__entei_real'"),
          loader: 'ts',
        };
      });
    }
    if (needsImportMetaGlobShim) {
      build.onLoad({ filter: /module-(overlays|registry)\.(tsx?|ts)$/ }, async (args) => {
        const source = await bunRuntime.file(args.path).text();
        const loader = args.path.endsWith('.tsx') ? 'tsx' : 'ts';
        const contents = source.replace(
          /\bimport\.meta\.glob\b/g,
          '(globalThis as any).__enteiImportMetaGlob',
        );
        return { contents, loader };
      });
    }
  },
});

/** App root (parent of `tests/`), used by the `import.meta.glob` shim. */
const appRoot = resolve((import.meta as unknown as { dir: string }).dir, '..');

(globalThis as unknown as Record<string, unknown>).__enteiImportMetaGlob = (
  pattern: string,
  options: { eager?: boolean; import?: string } = {},
): Record<string, unknown> => {
  const prefix = pattern.startsWith('/') ? '/' : '';
  const glob = new bunRuntime.Glob(pattern.replace(/^\/+/, ''));
  const keys = [...glob.scanSync({ cwd: appRoot, onlyFiles: true })].map(
    (rel) => `${prefix}${rel.replace(/\\/g, '/')}`,
  );
  keys.sort();
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    const absolute = resolve(appRoot, key.replace(/^\/+/, ''));
    if (options.eager) {
      const loaded = require(absolute) as Record<string, unknown>;
      result[key] = options.import === 'default' ? (loaded.default ?? loaded) : loaded;
    } else {
      result[key] = () =>
        import(pathToFileURL(absolute).href).then((loaded) =>
          options.import === 'default' ? (loaded.default ?? loaded) : loaded,
        );
    }
  }
  return result;
};

// Dynamic imports on purpose: on Bun 1.4.5 static import evaluation order is
// not source order (measured 2026-11), so `@testing-library/dom` (pulled in by
// both `@testing-library/react` and `@testing-library/jest-dom/matchers`) can
// evaluate BEFORE `./jsdom-host` installs `document`. `screen` binds to
// `document.body` once at module init and then throws for every query forever.
// Importing them after the host guarantees a `document` exists at that moment.
const { act, configure } = await import('@testing-library/react');
const jestDomMatchers = await import('@testing-library/jest-dom/matchers');

// Bun's `expect.extend` is jest-compatible; jest-dom's matcher object is
// shaped for exactly that contract.
expect.extend(jestDomMatchers as unknown as Record<string, never>);

const globals = globalThis as unknown as Record<string, unknown>;

// Expose the lifecycle hooks globally so library auto-registration (RTL's
// cleanup in particular) finds them.
globals.afterEach = afterEach;
globals.beforeEach = beforeEach;

// Required for React's `act()` to flush effects synchronously instead of
// queueing them onto the scheduler (RTL only sets this for the duration of
// its own wrappers; the custom asyncWrapper below needs it around them).
globals.IS_REACT_ACT_ENVIRONMENT = true;

configure({
  // Bun runs test files in parallel workers, so a `waitFor`/`findBy*` poll can
  // sit behind other files' work on a loaded machine. RTL's 1s default is too
  // tight for that; 3s still fails fast on a genuinely broken assertion.
  asyncUtilTimeout: 3000,
  // Mirrors RTL's default asyncWrapper (act environment disabled while the
  // query polls, so async updates don't warn) and adds one flush pass: the
  // extra `act()` drains the passive effects scheduled by the commit that
  // the query just observed.
  asyncWrapper: async (callback) => {
    let result: unknown;
    globals.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      result = await callback();
    } finally {
      globals.IS_REACT_ACT_ENVIRONMENT = true;
    }
    await act(async () => {});
    return result as never;
  },
});

if (typeof window !== 'undefined') {
  const matchMedia = (query: string): MediaQueryList =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList;

  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: matchMedia,
  });

  if (!('ResizeObserver' in window)) {
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    Object.defineProperty(window, 'ResizeObserver', {
      configurable: true,
      writable: true,
      value: MockResizeObserver,
    });
    (globalThis as unknown as Record<string, unknown>).ResizeObserver = MockResizeObserver;
  }
}

/* -------------------------------------------------------------------------
 * Bun 1.4.5 `vi` compatibility shims
 * ---------------------------------------------------------------------- */

type AnyVi = Record<string, unknown>;

viObject.hoisted ??= <T>(fn: () => T): T => fn();

viObject.mocked ??= <T>(value: T): T => value;

// --- stubGlobal / unstubAllGlobals ---------------------------------------
interface StubbedProperty {
  target: object;
  name: string;
  descriptor: PropertyDescriptor | undefined;
}
const stubbed = new Map<string, StubbedProperty[]>();

function stubOne(target: object, name: string, value: unknown): void {
  let records = stubbed.get(name);
  if (!records) {
    records = [];
    stubbed.set(name, records);
  }
  if (!records.some((record) => record.target === target)) {
    records.push({ target, name, descriptor: Object.getOwnPropertyDescriptor(target, name) });
  }
  Object.defineProperty(target, name, {
    configurable: true,
    writable: true,
    enumerable: true,
    value,
  });
}

viObject.stubGlobal ??= (name: string, value: unknown): void => {
  stubOne(globalThis, name, value);
  const win = (globalThis as unknown as { window?: unknown }).window;
  if (win && typeof win === 'object' && win !== globalThis) stubOne(win, name, value);
};

viObject.unstubAllGlobals ??= (): void => {
  for (const records of stubbed.values()) {
    for (const record of records.reverse()) {
      if (record.descriptor) Object.defineProperty(record.target, record.name, record.descriptor);
      else delete (record.target as Record<string, unknown>)[record.name];
    }
  }
  stubbed.clear();
};

// --- spyOn accessor support ----------------------------------------------
/** True when the host `vi.spyOn` natively handles `spyOn(obj, prop, 'get')`. */
let nativeSpyOnSupportsAccessors = false;
try {
  const probeTarget = {
    get probeValue(): number {
      return 1;
    },
  };
  const probeSpy = (viObject.spyOn as (...args: unknown[]) => { mockRestore?: () => void })(
    probeTarget,
    'probeValue',
    'get',
  );
  nativeSpyOnSupportsAccessors = typeof probeSpy?.mockRestore === 'function';
  probeSpy?.mockRestore?.();
} catch {
  nativeSpyOnSupportsAccessors = false;
}

if (!nativeSpyOnSupportsAccessors) {
  // --- spyOn accessor support ----------------------------------------------
  const accessorRestores: Array<() => void> = [];
  const originalSpyOn = (viObject.spyOn as (...args: unknown[]) => unknown).bind(vi);

  viObject.spyOn = (obj: unknown, prop: PropertyKey, accessType?: 'get' | 'set'): unknown => {
    if (accessType === 'get' || accessType === 'set') {
      const ownDescriptor = Object.getOwnPropertyDescriptor(obj as object, prop);
      let descriptor = ownDescriptor;
      if (!descriptor || (!descriptor.get && !descriptor.set)) {
        // The `window` view reports the promoted globalThis descriptor (a data
        // snapshot), while jsdom's own Window instance/prototype holds the real
        // accessor (e.g. `scrollY`).
        const rawWindow = (globalThis as unknown as { __jsdomWindowRef?: object }).__jsdomWindowRef;
        if (rawWindow && obj === (globalThis as unknown as { window?: unknown }).window) {
          for (
            let source: object | null = rawWindow;
            source && !(descriptor?.get || descriptor?.set);
            source = Object.getPrototypeOf(source)
          ) {
            const candidate = Object.getOwnPropertyDescriptor(source, prop);
            if (candidate && (candidate.get || candidate.set)) {
              descriptor = candidate;
              break;
            }
          }
        }
      }
      if (!descriptor || (!descriptor.get && !descriptor.set)) {
        // Accessors such as `document.visibilityState` live on the prototype.
        for (
          let proto = Object.getPrototypeOf(obj as object);
          proto && !(descriptor?.get || descriptor?.set);
          proto = Object.getPrototypeOf(proto)
        ) {
          const candidate = Object.getOwnPropertyDescriptor(proto, prop);
          if (candidate && (candidate.get || candidate.set)) {
            descriptor = candidate;
            break;
          }
        }
      }
      if (descriptor && (descriptor.get || descriptor.set)) {
        const original = (accessType === 'get' ? descriptor.get : descriptor.set) as unknown as
          | ((this: unknown, ...args: unknown[]) => unknown)
          | undefined;
        const spy = vi.fn(function (this: unknown, ...args: unknown[]) {
          return original?.apply(this, args);
        });
        let restored = false;
        const restore = (): void => {
          if (restored) return;
          restored = true;
          if (ownDescriptor) Object.defineProperty(obj as object, prop, ownDescriptor);
          else delete (obj as Record<PropertyKey, unknown>)[prop];
        };
        try {
          Object.defineProperty(spy, 'mockRestore', {
            configurable: true,
            writable: true,
            value: restore,
          });
        } catch {
          /* mock object may not allow redefining mockRestore; restoreAllMocks still works */
        }
        accessorRestores.push(restore);
        Object.defineProperty(obj as object, prop, {
          configurable: true,
          enumerable: ownDescriptor?.enumerable ?? true,
          [accessType]: function (this: unknown, ...args: unknown[]) {
            return spy.apply(this, args);
          },
          ...(accessType === 'get'
            ? descriptor.set
              ? { set: descriptor.set }
              : {}
            : descriptor.get
              ? { get: descriptor.get }
              : {}),
        });
        return spy;
      }
    }
    const ownDescriptor = Object.getOwnPropertyDescriptor(obj as object, prop);
    const spy = originalSpyOn(obj, prop, accessType);
    // Bun 1.4.5's `spyOn` on a Proxy (our `window` view) does not replace the
    // property: it leaves the original binding in place so calls never reach the
    // spy (`window.confirm`, `window.dispatchEvent`, …). Re-install the mock
    // explicitly when that happens and track its restore.
    if (obj && typeof obj === 'object' && (obj as Record<PropertyKey, unknown>)[prop] !== spy) {
      let descriptor = ownDescriptor;
      for (let proto = Object.getPrototypeOf(obj); proto; proto = Object.getPrototypeOf(proto)) {
        const candidate = Object.getOwnPropertyDescriptor(proto, prop);
        if (candidate) {
          descriptor ??= candidate;
          break;
        }
      }
      const restore = (): void => {
        if (ownDescriptor) Object.defineProperty(obj as object, prop, ownDescriptor);
        else delete (obj as Record<PropertyKey, unknown>)[prop];
      };
      try {
        Object.defineProperty(obj as object, prop, {
          configurable: true,
          writable: true,
          enumerable: descriptor?.enumerable ?? true,
          value: spy,
        });
        accessorRestores.push(restore);
      } catch {
        /* non-configurable property — leave the host binding */
      }
    }
    return spy;
  };

  const originalRestoreAllMocks = (viObject.restoreAllMocks as () => unknown).bind(vi);
  viObject.restoreAllMocks = (): unknown => {
    while (accessorRestores.length > 0) accessorRestores.pop()?.();
    return originalRestoreAllMocks();
  };

}

// --- timers ---------------------------------------------------------------
const fakeNow = (): number => {
  const now = (jest as unknown as { now?: () => number }).now;
  return typeof now === 'function' ? now.call(jest) : Date.now();
};

const flushMicrotasks = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
};

viObject.runAllTicks ??= (): void => {};

viObject.advanceTimersByTimeAsync ??= async (ms: number): Promise<void> => {
  if (!vi.isFakeTimers()) {
    await flushMicrotasks();
    return;
  }
  await flushMicrotasks();
  if (ms <= 0) {
    // Bun's fake timers schedule `setTimeout(fn, 0)` at +1 ms and
    // `advanceTimersByTime(0)` still settles it.
    vi.advanceTimersByTime(0);
    await flushMicrotasks();
    return;
  }
  const end = fakeNow() + ms;
  // A sentinel timer at the deadline makes `advanceTimersToNextTimer` stop
  // either at a real timer before it (after which microtasks are flushed so
  // async continuations can schedule their follow-up timers) or at the
  // deadline itself — never overshooting past `end`.
  for (let guard = 0; guard < 100_000; guard += 1) {
    await flushMicrotasks();
    const now = fakeNow();
    if (now >= end) break;
    let sentinelFired = false;
    const sentinel = setTimeout(() => {
      sentinelFired = true;
    }, end - now);
    vi.advanceTimersToNextTimer();
    if (sentinelFired) break;
    clearTimeout(sentinel);
  }
  await flushMicrotasks();
};

// --- waitFor --------------------------------------------------------------
viObject.waitFor ??= async <T>(
  callback: () => T | Promise<T>,
  options: { timeout?: number; interval?: number } = {},
): Promise<T> => {
  const timeout = options.timeout ?? 1000;
  const interval = options.interval ?? 50;
  const start = Date.now();
  for (;;) {
    try {
      return await callback();
    } catch (error) {
      if (Date.now() - start >= timeout) throw error;
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
  }
};

viObject.resetModules ??= (): void => {
  for (const key of Object.keys(require.cache)) {
    if (key.includes(`${'tests'}`) || key.includes('apps\\web\\src') || key.includes('apps/web/src')) {
      delete require.cache[key];
    }
  }
};
