/**
 * Dropped media → which pick actually reaches libmpv (integration).
 * ---------------------------------------------------------------------------
 * The unit suite (`player-drop-path-retry.test.ts`) pins the drop-path resolver
 * in isolation. This file pins the REAL PlayerApp wiring around it, because the
 * two defects it covers live in the ©refs that are only incremented inside the
 * component:
 *
 *   1. `dropPathRetryRef` / `mediaSelectEpochRef` — a pick that is still waiting
 *      its 150 ms second chance must be superseded by a newer pick, so
 *      `plugin:mpv|mpv_load` is sent for the NEW file only. (A superseded retry
 *      that still selected would make libmpv open the previous episode.)
 *   2. `mountedRef` — a retry that resolves AFTER the Player unmounted must
 *      select nothing. Its `mpv_load` would land after the route-exit
 *      `mpv_release`, re-binding `:mpv` and handing the next Player's engine a
 *      stale path.
 *
 * Only the Tauri event bridges and `__TAURI_INTERNALS__` are fakes: the DOM
 * `drop` really fires through `handleDrop`, the 150 ms retry really waits on a
 * (fake) clock, and the assertions are made on the IPC commands the app
 * actually emitted plus the real trace journal (`media_select`,
 * `media_physical_path_missing`).
 * ---------------------------------------------------------------------------
 */
import { afterEach, beforeEach, describe, expect, it, mock, vi } from 'bun:test';
import { act, cleanup, render } from '@testing-library/react';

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
  reset(): void {
    this.webviewHandler = null;
    this.legacyHandlers.clear();
  },
};

mock.module('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (handler: WebviewHandler) => {
      bridge.webviewHandler = handler;
      return () => {};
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
    return () => {};
  },
}));

// The native torrent session is irrelevant here; an inactive stub keeps the
// mount from touching the companion.
vi.mock('@/features/player/use-torrent-session', () => ({
  useTorrentSession: () => ({
    active: false,
    id: null,
    mediaUrl: null,
    videoIndex: null,
    subtitleUrl: null,
    beginSession: vi.fn(),
    cancelActiveSession: vi.fn(() => Promise.resolve()),
    endSession: vi.fn(),
    attachMediaElement: vi.fn(),
  }),
}));

const tauri = await import('@/features/player/tauri-bridge');
const traces = await import('@/features/trace/trace-logger');
const PlayerApp = (await import('@/components/player/PlayerApp')).default;

interface InvokeCall {
  cmd: string;
  args: Record<string, unknown> | undefined;
}

let invokes: InvokeCall[] = [];

function installTauriRuntime(): void {
  (
    globalThis as unknown as { __TAURI_INTERNALS__?: unknown }
  ).__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, args?: Record<string, unknown>) => {
      invokes.push({ cmd, args });
      return null;
    },
    convertFileSrc: (path: string) => `http://asset.localhost/${encodeURIComponent(path)}`,
  };
}

/** Commands the app actually sent to libmpv. */
function mpvLoadUrls(): unknown[] {
  return invokes
    .filter((call) => call.cmd === 'plugin:mpv|mpv_load')
    .map((call) => call.args?.url);
}

/** Journal rows for one event name (the real `trace()` ring, not a spy). */
function traceRows(event: string) {
  return traces.getTraceRecent().filter((row) => row.event === event);
}

/** A dropped `File`: WebView2 exposes no absolute path on it. */
const droppedFile = (name: string): File => new File(['x'], name);

/**
 * Fire a real DOM `drop` on the Player root — the same handler a user's drop
 * reaches (`onDrop={handleDrop}`), with `dataTransfer.files` populated.
 *
 * The event is dispatched on the root element itself (React listens on the
 * root container, so a bubbling event from the root still reaches it); it must
 * not be dispatched on RTL's wrapper div, which is the PARENT of the tree.
 */
function dropFiles(container: HTMLElement, files: File[]): void {
  const root = container.querySelector('[data-entei-player-root]');
  if (root === null) throw new Error('player root not rendered');
  const event = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', {
    value: { files, items: [], types: ['Files'] },
  });
  act(() => {
    root.dispatchEvent(event);
  });
}

function fireLegacy(eventName: string, payload: Record<string, unknown>): void {
  act(() => {
    bridge.legacyHandlers.get(eventName)?.({ payload });
  });
}

/** Advance the fake clock and flush the microtasks the awaits scheduled. */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  bridge.reset();
  invokes = [];
  traces.resetTraceState();
  installTauriRuntime();
  window.matchMedia =
    window.matchMedia ||
    ((query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }) as unknown as typeof window.matchMedia);
  // jsdom implements neither object-URL API, and every local pick builds one.
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn(() => 'blob:mock-media'),
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(new Response('{}', { status: 200 }))),
  );
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (globalThis as unknown as { __TAURI_INTERNALS__?: unknown })
    .__TAURI_INTERNALS__;
});

describe('a newer pick supersedes a waiting retry (real PlayerApp wiring)', () => {
  it('loads only the newest file into libmpv', async () => {
    const { container } = render(<PlayerApp />);
    await advance(0);

    // The native event can beat the DOM drop (measured on WebView2), so B's
    // absolute path is already recorded when its `File` arrives.
    fireLegacy('tauri://drag-drop', { paths: ['Z:\\Anime\\b.mkv'] });

    // Drop A: no path yet → the 150 ms second chance starts.
    dropFiles(container, [droppedFile('ep01.mkv')]);
    await advance(10);
    expect(mpvLoadUrls()).toEqual([]);

    // Drop B inside A's retry window. B's path is known, so it is selected
    // synchronously and becomes the newest pick.
    dropFiles(container, [droppedFile('b.mkv')]);
    await advance(0);
    expect(mpvLoadUrls()).toEqual(['Z:\\Anime\\b.mkv']);

    // A's retry resolves now. It must select NOTHING: no second `mpv_load`
    // (libmpv would otherwise be pointed at the superseded file) and no
    // `media_select` row for A.
    await advance(400);
    expect(mpvLoadUrls()).toEqual(['Z:\\Anime\\b.mkv']);
    expect(traceRows('media_select').map((row) => row.data.name)).toEqual([
      'b.mkv',
    ]);
  });
});

describe('an ambiguous drop never guesses a path', () => {
  it('falls back to `blob:` instead of loading a guessed file', async () => {
    const { container } = render(<PlayerApp />);
    await advance(0);

    // Two dropped files with the SAME basename in different folders. `File.name`
    // cannot tell them apart, so this `File` must never be answered with a
    // guessed absolute path (libmpv would open the wrong episode).
    fireLegacy('tauri://drag-drop', {
      paths: ['Z:\\A\\ep01.mkv', 'Z:\\B\\ep01.mkv'],
    });
    dropFiles(container, [droppedFile('ep01.mkv')]);
    await advance(400);

    expect(mpvLoadUrls()).toEqual([]);
    // The pick reported the missing path, so the downstream consequences (no
    // embedded-subtitle extraction, no libmpv audio sync) stay traceable.
    expect(traceRows('media_physical_path_missing')).toHaveLength(1);
  });
});

describe('a retry that resolves after unmount selects nothing', () => {
  it('never sends `mpv_load` for the released engine', async () => {
    // A second subscriber (a route swap: the next Player mounts before the old
    // one unmounts) keeps the recorded drop alive across the unmount, so the
    // retry really does resolve a usable absolute path afterwards — otherwise
    // the test would pass for the wrong reason.
    const sharedDrop = tauri.installTauriDragDropPaths();
    const { container, unmount } = render(<PlayerApp />);
    await advance(0);

    dropFiles(container, [droppedFile('ep01.mkv')]);
    await advance(20);
    // The native path lands inside the retry window.
    fireLegacy('tauri://drag-drop', { paths: ['Z:\\Anime\\ep01.mkv'] });
    await advance(20);

    // The route leaves while the retry is still waiting.
    act(() => {
      unmount();
    });

    // The retry resolves at 150 ms. Without the mount guard this would select
    // the file and send `mpv_load` into the engine `mpv_release` just tore down.
    await advance(400);
    expect(mpvLoadUrls()).toEqual([]);
    expect(traceRows('media_select')).toHaveLength(0);

    // Release the extra subscriber last, so the drop cache outlived the unmount
    // for the whole retry (that is what makes the guard load-bearing here).
    sharedDrop();
  });
});
