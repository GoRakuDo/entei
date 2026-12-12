/**
 * Window reveal → Rust `WINDOW_EVER_SHOWN` latch (unit).
 * ---------------------------------------------------------------------------
 * `src-tauri/src/lib.rs` runs a 3s startup watchdog that re-shows the main
 * window ONLY while `WINDOW_EVER_SHOWN` is `false`. A visible window means "the
 * user hid it" once that flag is set, so the flag must be set by the layer that
 * actually put the window on screen.
 *
 * `getCurrentWindow().show()` is a `core:window:allow-show` plugin call, so the
 * app crate never sees its result — the frontend therefore reports a successful
 * `show()` through the `mark_window_shown` command. These tests pin exactly
 * that contract:
 *
 *   1. `show()` resolved      → `mark_window_shown` is invoked (the flag latches)
 *   2. `show()` rejected      → `mark_window_shown` is NOT invoked, the failure
 *                               is journaled as `app/window_show_failed`
 *   3. the latch IPC failing  → journaled as `app/window_mark_shown_failed`,
 *                               never thrown at the caller
 *   4. two reveal requests    → one `show()`, so one latch report
 *
 * Only the Tauri window/core/runtime bridges are fakes; the 200ms fallback and
 * the rAF race are the real module timers, and the assertions are made on the
 * IPC commands the module actually emitted.
 * ---------------------------------------------------------------------------
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test';

const state = {
  showCalls: 0,
  showFails: false,
  latchFails: false,
  invocations: [] as string[],
  traces: [] as string[],
};

mock.module('@/features/player/tauri-bridge', () => ({
  isTauri: () => true,
}));

mock.module('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    show: (): Promise<void> => {
      state.showCalls += 1;
      return state.showFails
        ? Promise.reject(new Error('show denied'))
        : Promise.resolve();
    },
  }),
}));

mock.module('@tauri-apps/api/core', () => ({
  invoke: (cmd: string): Promise<unknown> => {
    state.invocations.push(cmd);
    return state.latchFails
      ? Promise.reject(new Error('ipc unavailable'))
      : Promise.resolve(null);
  },
}));

mock.module('@/features/trace/trace-logger', () => ({
  trace: (_channel: string, event: string): void => {
    state.traces.push(event);
  },
  traceError: (): void => {},
  tracedInvoke: (): Promise<unknown> =>
    Promise.reject(new Error('unused in this test')),
}));

const { resetRevealStateForTests, revealWindowAfterFirstPaint } = await import(
  '@/features/window/reveal-window'
);

/** Long enough for the 200ms fallback timer and the IPC microtasks to settle. */
const settle = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 250);
  });

beforeEach(() => {
  resetRevealStateForTests();
  state.showCalls = 0;
  state.showFails = false;
  state.latchFails = false;
  state.invocations = [];
  state.traces = [];
});

describe('reveal-window latch', () => {
  it('reports mark_window_shown after a successful show', async () => {
    revealWindowAfterFirstPaint();
    await settle();

    expect(state.showCalls).toBe(1);
    expect(state.invocations).toEqual(['mark_window_shown']);
    expect(state.traces).not.toContain('window_show_failed');
  });

  it('never latches when show rejected and journals the failure', async () => {
    state.showFails = true;
    revealWindowAfterFirstPaint();
    await settle();

    expect(state.showCalls).toBe(1);
    expect(state.invocations).toEqual([]);
    expect(state.traces).toContain('window_show_failed');
  });

  it('journals a failing latch report instead of throwing', async () => {
    state.latchFails = true;
    revealWindowAfterFirstPaint();
    await settle();

    expect(state.invocations).toEqual(['mark_window_shown']);
    expect(state.traces).toContain('window_mark_shown_failed');
    expect(state.traces).not.toContain('window_show_failed');
  });

  it('reports the latch once even when the reveal is requested twice', async () => {
    revealWindowAfterFirstPaint();
    revealWindowAfterFirstPaint();
    await settle();

    expect(state.showCalls).toBe(1);
    expect(state.invocations).toEqual(['mark_window_shown']);
  });
});
