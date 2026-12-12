/**
 * Player drop-path resolution — the REAL event order, replayed.
 * ---------------------------------------------------------------------------
 * On the desktop, a dropped local media file has two halves that arrive in
 * either order:
 *
 *   DOM side   — the `File` (no absolute path) via the `drop` handler
 *   native side — `tauri://drag-drop` carrying `Z:\…\file.mkv`
 *
 * The bug this file pins was measured on a real WebView2: the DOM `File`
 * arrived first, 150 ms later the native path, and — because the recorded drop
 * stayed valid for 60 s and a lone path was accepted without a basename match —
 * a SECOND drop inside that window resolved its `File` to the FIRST file's
 * path, so libmpv opened the previous episode while the UI named the new one.
 *
 * Every test below drives the real production path:
 *   `installTauriDragDropPaths()` (the subscribers that record the paths)
 *   → `resolveDroppedFilePath()` (the 150 ms second chance)
 *   → `resolvePhysicalPath()` (what `selectLocalMedia` is handed).
 * Only the Tauri event bridge and `__TAURI_INTERNALS__` are fakes; the timing
 * is real (a 40 ms delayed native event lands inside the 150 ms window), so the
 * race is reproduced rather than assumed.
 *
 * `mock.module` is used for the two `@tauri-apps/api` modules: it is the only
 * way to observe WHICH listener the bridge installed and to fire it on cue.
 * The suite runs with `--isolate`, so these mocks never reach another file.
 * ---------------------------------------------------------------------------
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';

type WebviewDropPayload =
  | { type: 'enter'; paths: string[] }
  | { type: 'over'; position: { x: number; y: number } }
  | { type: 'drop'; paths: string[] }
  | { type: 'leave' };

type WebviewHandler = (event: { payload: WebviewDropPayload }) => void;
type LegacyHandler = (event: { payload: Record<string, unknown> }) => void;

const bridge = {
  webviewHandler: null as WebviewHandler | null,
  legacyHandlers: new Map<string, LegacyHandler>(),
  webviewUnlisten: 0,
  legacyUnlisten: 0,
  reset(): void {
    this.webviewHandler = null;
    this.legacyHandlers.clear();
    this.webviewUnlisten = 0;
    this.legacyUnlisten = 0;
  },
};

mock.module('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (handler: WebviewHandler) => {
      bridge.webviewHandler = handler;
      return () => {
        bridge.webviewUnlisten += 1;
      };
    },
  }),
}));

mock.module('@tauri-apps/api/event', () => ({
  TauriEvent: {
    DRAG_ENTER: 'tauri://drag-enter',
    DRAG_OVER: 'tauri://drag-over',
    DRAG_DROP: 'tauri://drag-drop',
    DRAG_LEAVE: 'tauri://drag-leave',
  },
  listen: async (eventName: string, handler: LegacyHandler) => {
    bridge.legacyHandlers.set(eventName, handler);
    return () => {
      bridge.legacyUnlisten += 1;
    };
  },
}));

const tauri = await import('@/features/player/tauri-bridge');

/** Let the bridge's async `listen` registrations settle. */
const settle = (ms = 10): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const droppedFile = (name: string): File => new File(['x'], name);

/** Fire the modern per-webview event. */
function fireWebview(payload: WebviewDropPayload): void {
  bridge.webviewHandler?.({ payload });
}

/** Fire one of the legacy global events. */
function fireLegacy(eventName: string, payload: Record<string, unknown>): void {
  bridge.legacyHandlers.get(eventName)?.({ payload });
}

/** A `File` with no path resolved, as WebView2 really reports a dropped file. */
const fileWithNoPath = (): File => droppedFile('ep01.mkv');

/**
 * Every install in a test is torn down in `afterEach`, so one failing
 * assertion can never leave the module-global cache (or the subscriber count)
 * dirty for the next test.
 */
const installed: Array<() => void> = [];

function install(): () => void {
  const off = tauri.installTauriDragDropPaths();
  installed.push(off);
  return off;
}

beforeEach(() => {
  bridge.reset();
  (globalThis as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
    invoke: async () => null,
  };
});

afterEach(() => {
  for (const off of installed.splice(0)) off();
  delete (globalThis as unknown as { __TAURI_INTERNALS__?: unknown })
    .__TAURI_INTERNALS__;
});

describe('drop-path resolution — DOM `File` first, native path later', () => {
  it('resolves the path that arrives inside the 150 ms retry window', async () => {
    install();
    await settle();

    const file = fileWithNoPath();
    // The DOM side won the race: no path is known when the `File` reaches the
    // player, which is exactly what `handleMediaSelect` sees.
    expect(tauri.resolvePhysicalPath(file)).toBeNull();

    // The native event lands a few frames later, still inside the window.
    setTimeout(() => fireLegacy('tauri://drag-drop', { paths: ['Z:\\Anime\\ep01.mkv'] }), 40);
    const result = await tauri.resolveDroppedFilePath(file);

    // `selectLocalMedia` receives this path, so libmpv opens the right file.
    expect(result).toEqual({ status: 'resolved', path: 'Z:\\Anime\\ep01.mkv' });
  });

  it('the fast path never waits when the native path already arrived', async () => {
    install();
    await settle();
    fireLegacy('tauri://drag-drop', { paths: ['Z:\\Anime\\ep01.mkv'] });

    const started = Date.now();
    const result = await tauri.resolveDroppedFilePath(fileWithNoPath());
    expect(result).toEqual({ status: 'resolved', path: 'Z:\\Anime\\ep01.mkv' });
    // No retry window was entered.
    expect(Date.now() - started).toBeLessThan(100);
  });

  it('reports missing when the native path never arrives', async () => {
    install();
    await settle();
    expect(
      await tauri.resolveDroppedFilePath(fileWithNoPath(), { retryMs: 5 }),
    ).toEqual({ status: 'missing' });
  });
});

describe('drop-path resolution — a second drop never inherits the first path', () => {
  it('does not answer B with A\'s still-fresh path', async () => {
    install();
    await settle();

    // Drop A (a.mkv) — its path is recorded and stays valid for the TTL.
    fireLegacy('tauri://drag-drop', { paths: ['Z:\\Anime\\a.mkv'] });
    expect(tauri.resolvePhysicalPath(droppedFile('a.mkv'))).toBe('Z:\\Anime\\a.mkv');

    // Drop B within the same second: its `File` is named b.mkv, so A's path
    // must NOT be used — that was the 60 s TTL + lone-path bug.
    const fileB = droppedFile('b.mkv');
    expect(tauri.resolvePhysicalPath(fileB)).toBeNull();
    expect(
      await tauri.resolveDroppedFilePath(fileB, { retryMs: 5 }),
    ).toEqual({ status: 'missing' });

    // B's own native event then arrives and wins.
    const pending = tauri.resolveDroppedFilePath(fileB);
    setTimeout(() => fireLegacy('tauri://drag-drop', { paths: ['Z:\\Anime\\b.mkv'] }), 40);
    expect(await pending).toEqual({ status: 'resolved', path: 'Z:\\Anime\\b.mkv' });
  });

  it('a POSIX path stays case-sensitive', async () => {
    install();
    await settle();
    fireLegacy('tauri://drag-drop', { paths: ['/mnt/nas/ep01.mkv'] });
    expect(tauri.resolvePhysicalPath(droppedFile('EP01.MKV'))).toBeNull();
    expect(tauri.resolvePhysicalPath(droppedFile('ep01.mkv'))).toBe(
      '/mnt/nas/ep01.mkv',
    );
  });
});

describe('drop-path resolution — an ambiguous basename is never guessed', () => {
  it('answers nothing when two dropped paths share one basename', async () => {
    install();
    await settle();

    // Two files with the same name in different folders, dropped together.
    // `File.name` cannot tell them apart, and picking the first one makes libmpv
    // open `Z:\\A\\ep01.mkv` for the file the UI named `Z:\\B\\ep01.mkv`.
    fireLegacy('tauri://drag-drop', {
      paths: ['Z:\\A\\ep01.mkv', 'Z:\\B\\ep01.mkv'],
    });

    expect(tauri.resolvePhysicalPath(droppedFile('ep01.mkv'))).toBeNull();
    // The retry keeps the same fail-closed answer: no path is ever invented.
    expect(
      await tauri.resolveDroppedFilePath(droppedFile('ep01.mkv'), {
        retryMs: 5,
      }),
    ).toEqual({ status: 'missing' });

    // An unambiguous name in the SAME drop still resolves — the rule is about
    // ambiguity, not about dropping several files.
    fireLegacy('tauri://drag-drop', {
      paths: ['Z:\\A\\ep01.mkv', 'Z:\\B\\ep02.mkv'],
    });
    expect(tauri.resolvePhysicalPath(droppedFile('ep02.mkv'))).toBe(
      'Z:\\B\\ep02.mkv',
    );
  });
});

describe('drop-path resolution — stale paths are invalidated', () => {
  it('clears the cache on an empty drop payload', async () => {
    install();
    await settle();
    fireLegacy('tauri://drag-drop', { paths: ['Z:\\Anime\\ep01.mkv'] });
    expect(tauri.resolvePhysicalPath(droppedFile('ep01.mkv'))).toBe(
      'Z:\\Anime\\ep01.mkv',
    );

    fireLegacy('tauri://drag-drop', { paths: [] });
    expect(tauri.resolvePhysicalPath(droppedFile('ep01.mkv'))).toBeNull();
  });

  it('clears the cache when a new drag starts or the drag is cancelled', async () => {
    install();
    await settle();

    fireLegacy('tauri://drag-drop', { paths: ['Z:\\Anime\\ep01.mkv'] });
    fireWebview({ type: 'enter', paths: ['Z:\\Anime\\ep01.mkv'] });
    expect(tauri.resolvePhysicalPath(droppedFile('ep01.mkv'))).toBeNull();

    fireWebview({ type: 'drop', paths: ['Z:\\Anime\\ep01.mkv'] });
    expect(tauri.resolvePhysicalPath(droppedFile('ep01.mkv'))).toBe(
      'Z:\\Anime\\ep01.mkv',
    );
    // `leave` is the cancelled drag.
    fireWebview({ type: 'leave' });
    expect(tauri.resolvePhysicalPath(droppedFile('ep01.mkv'))).toBeNull();

    // The legacy bridge reports the cancellation on its own channel.
    fireLegacy('tauri://drag-drop', { paths: ['Z:\\Anime\\ep01.mkv'] });
    fireLegacy('tauri://drag-leave', {});
    expect(tauri.resolvePhysicalPath(droppedFile('ep01.mkv'))).toBeNull();
  });

  it('a trailing `over` does not erase the drop that just landed', async () => {
    install();
    await settle();

    // The legacy `drag-drop` (which carries the paths) has been observed to
    // arrive FIRST, so the position-only `over` events of the same drag can
    // still be in flight. Clearing on them would drop the paths and cost the
    // file its absolute path — `over` therefore clears nothing.
    fireLegacy('tauri://drag-drop', { paths: ['Z:\\Anime\\ep01.mkv'] });
    fireWebview({ type: 'over', position: { x: 10, y: 10 } });
    expect(tauri.resolvePhysicalPath(droppedFile('ep01.mkv'))).toBe(
      'Z:\\Anime\\ep01.mkv',
    );

    // `enter` of the NEXT drag still invalidates the previous drop.
    fireWebview({ type: 'enter', paths: ['Z:\\Anime\\ep02.mkv'] });
    expect(tauri.resolvePhysicalPath(droppedFile('ep01.mkv'))).toBeNull();
  });
});

describe('drop-path resolution — a recorded path answers exactly one `File`', () => {
  it('does not hand a second drop the path the first one consumed', async () => {
    install();
    await settle();

    // Drop A records `Z:\Anime\ep01.mkv`.
    fireLegacy('tauri://drag-drop', { paths: ['Z:\\Anime\\ep01.mkv'] });
    expect(tauri.resolvePhysicalPath(droppedFile('ep01.mkv'))).toBe(
      'Z:\\Anime\\ep01.mkv',
    );

    // Drop B has the SAME basename, and its `enter` never arrives (a fast
    // second drag can beat the event). The record must not answer B: that is
    // the previous episode under the new file's name.
    expect(tauri.resolvePhysicalPath(droppedFile('ep01.mkv'))).toBeNull();
    expect(
      await tauri.resolveDroppedFilePath(droppedFile('ep01.mkv'), {
        retryMs: 5,
      }),
    ).toEqual({ status: 'missing' });

    // B's own native path still wins when it lands.
    const pending = tauri.resolveDroppedFilePath(droppedFile('ep01.mkv'));
    setTimeout(
      () => fireLegacy('tauri://drag-drop', { paths: ['Z:\\Other\\ep01.mkv'] }),
      40,
    );
    expect(await pending).toEqual({
      status: 'resolved',
      path: 'Z:\\Other\\ep01.mkv',
    });
  });

  it('a multi-file drop still resolves each of its own names once', async () => {
    install();
    await settle();
    fireLegacy('tauri://drag-drop', {
      paths: ['Z:\\A\\ep01.mkv', 'Z:\\A\\ep02.mkv'],
    });

    expect(tauri.resolvePhysicalPath(droppedFile('ep01.mkv'))).toBe(
      'Z:\\A\\ep01.mkv',
    );
    expect(tauri.resolvePhysicalPath(droppedFile('ep02.mkv'))).toBe(
      'Z:\\A\\ep02.mkv',
    );
    // Both are spent now: a third `File` of either name is not guessed.
    expect(tauri.resolvePhysicalPath(droppedFile('ep01.mkv'))).toBeNull();
    expect(tauri.resolvePhysicalPath(droppedFile('ep02.mkv'))).toBeNull();
  });
});

describe('drop-path resolution — subscription lifetime', () => {
  it('unsubscribes every listener it installed', async () => {
    const off = install();
    await settle();
    expect(bridge.webviewHandler).not.toBeNull();
    expect([...bridge.legacyHandlers.keys()].sort()).toEqual([
      'tauri://drag-drop',
      'tauri://drag-enter',
      'tauri://drag-leave',
    ]);

    off();
    // Both event sources are released: the modern per-webview listener and the
    // three legacy global ones.
    expect(bridge.webviewUnlisten).toBe(1);
    expect(bridge.legacyUnlisten).toBe(3);
    // A second call is a no-op (React can tear one effect down twice).
    off();
    expect(bridge.webviewUnlisten).toBe(1);
    expect(bridge.legacyUnlisten).toBe(3);
  });

  it('overlapping players share the recorded drop until the last one unmounts', async () => {
    // A route swap mounts the next Player before the old one unmounts: the two
    // instances share the module's drop cache, so one teardown must not wipe
    // the other's drop.
    const first = install();
    const second = install();
    await settle();
    // The newest install owns the handler map; fire through it once.
    fireLegacy('tauri://drag-drop', { paths: ['Z:\\Anime\\ep01.mkv'] });

    first();
    expect(tauri.resolvePhysicalPath(droppedFile('ep01.mkv'))).toBe(
      'Z:\\Anime\\ep01.mkv',
    );
    second();
    expect(tauri.resolvePhysicalPath(droppedFile('ep01.mkv'))).toBeNull();
  });

  it('marks a superseded retry instead of resolving it', async () => {
    install();
    await settle();
    // A newer pick claimed the flow while this one was waiting: it must select
    // nothing at all, so the `File` never reaches `selectLocalMedia`.
    expect(
      await tauri.resolveDroppedFilePath(fileWithNoPath(), {
        retryMs: 5,
        isCurrent: () => false,
      }),
    ).toEqual({ status: 'superseded' });
  });
});
