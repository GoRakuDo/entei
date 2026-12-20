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
 * 5. `import.meta.glob` is still unavailable under `bun test` on Bun 1.5.0
 *    (`typeof import.meta.glob === 'undefined'`), so the shim and the
 *    `module-(overlays|registry)` source transform remain required. The
 *    `Bun.plugin` registration is gated on that check: registering any plugin
 *    disables `--aot` (silently, no warning), so when a future Bun exposes
 *    `import.meta.glob` the plugin is simply never registered.
 */

import './jsdom-host';
import { afterEach, beforeEach, expect } from 'bun:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Bun 1.5 still has no `import.meta.glob` under `bun test`. */
const needsImportMetaGlobShim = typeof (import.meta as unknown as { glob?: unknown }).glob !== 'function';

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

// Only register the plugin when the transform is actually needed: `Bun.plugin`
// turns `--aot` off for the whole run, so an unconditional (no-op) plugin
// would quietly cost every test file its precompiled module path.
if (needsImportMetaGlobShim) {
  bunRuntime.plugin({
    name: 'import-meta-glob-shim',
    setup(build) {
      build.onLoad({ filter: /module-(overlays|registry)\.(tsx?|ts)$/ }, async (args) => {
        const source = await bunRuntime.file(args.path).text();
        const loader = args.path.endsWith('.tsx') ? 'tsx' : 'ts';
        const contents = source.replace(
          /\bimport\.meta\.glob\b/g,
          '(globalThis as any).__enteiImportMetaGlob',
        );
        return { contents, loader };
      });
    },
  });
}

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
