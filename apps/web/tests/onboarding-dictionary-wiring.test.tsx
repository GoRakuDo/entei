/**
 * Onboarding — Yomitan dictionary autodownload client wiring.
 * ---------------------------------------------------------------------------
 * `dictionary-autodownload.ts` is the thin boundary between the onboarding
 * dictionary step and the real `plugins/tauri-plugin-modules` commands:
 *
 *   - `plugin:modules|yomitan_autodownload_probe` (no args) → `{ ok }`
 *   - `plugin:modules|yomitan_autodownload_install` (no args) → `{ ok | skipped | error }`
 *   - event `yomitan-autodownload:progress` → `{ phase, percent }`
 *
 * What this covers: the exact command names, the argument-less calls, the
 * progress-event subscription and its unlisten, the fail-closed probe
 * (`true` only for `ok: true`), and the step's real exits when the probe says
 * false (silent pass-through) or the install answers `{ ok: false }` (error
 * screen with Lanjutkan).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DictionarySetupStep } from '@/components/onboarding/DictionarySetupStep';
import { getDictionary } from '@i18n/index';
import {
  DICTIONARY_AUTODOWNLOAD_INSTALL_COMMAND,
  DICTIONARY_AUTODOWNLOAD_PROBE_COMMAND,
  DICTIONARY_AUTODOWNLOAD_PROGRESS_EVENT,
  dictionaryAutodownloadClient,
} from '@/features/onboarding/dictionary-autodownload';

type EventHandler = (event: { event: string; id: number; payload: unknown }) => void;

interface InvokeCall {
  command: string;
  args: Record<string, unknown> | undefined;
}

interface InternalsWindow {
  __TAURI_INTERNALS__?: {
    invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    transformCallback?: (callback: EventHandler, once?: boolean) => number;
  };
  __TAURI_EVENT_PLUGIN_INTERNALS__?: {
    unregisterListener: (event: string, eventId: number) => void;
  };
}

function internals(): InternalsWindow {
  return globalThis as unknown as InternalsWindow;
}

interface RuntimeOptions {
  probe?: unknown;
  install?: unknown;
  /** Make the probe/install invoke reject (unregistered command, runtime gone). */
  rejectProbe?: boolean;
  rejectInstall?: boolean;
}

/** Installs a fake Tauri runtime and records every IPC call the client makes. */
function installRuntime(options: RuntimeOptions = {}): {
  calls: InvokeCall[];
  handlers: EventHandler[];
  unregistered: { event: string; eventId: number }[];
} {
  const calls: InvokeCall[] = [];
  const handlers: EventHandler[] = [];
  const unregistered: { event: string; eventId: number }[] = [];
  internals().__TAURI_INTERNALS__ = {
    transformCallback: (callback: EventHandler) => {
      handlers.push(callback);
      return handlers.length - 1;
    },
    invoke: vi.fn(async (command: string, args?: Record<string, unknown>) => {
      calls.push({ command, args });
      if (command === DICTIONARY_AUTODOWNLOAD_PROBE_COMMAND) {
        if (options.rejectProbe) throw new Error('command not found');
        return 'probe' in options ? options.probe : { ok: false };
      }
      if (command === DICTIONARY_AUTODOWNLOAD_INSTALL_COMMAND) {
        if (options.rejectInstall) throw new Error('command not found');
        return 'install' in options ? options.install : { ok: true };
      }
      if (command === 'plugin:event|listen') return 1;
      return null;
    }),
  };
  internals().__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: (event: string, eventId: number) => {
      unregistered.push({ event, eventId });
    },
  };
  return { calls, handlers, unregistered };
}

/** Poll until `check` holds — the event API registration resolves asynchronously. */
async function until(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

const idCopy = getDictionary('id').onboarding;

beforeEach(() => {
  document.documentElement.lang = 'id';
});

afterEach(() => {
  cleanup();
  delete internals().__TAURI_INTERNALS__;
  delete internals().__TAURI_EVENT_PLUGIN_INTERNALS__;
  vi.restoreAllMocks();
});

describe('dictionaryAutodownloadClient — runtime support', () => {
  it('is unsupported outside Tauri and fails closed without invoking anything', async () => {
    delete internals().__TAURI_INTERNALS__;

    expect(dictionaryAutodownloadClient.supported()).toBe(false);
    expect(await dictionaryAutodownloadClient.probe()).toEqual({
      available: false,
      hasDictionary: false,
    });
    await expect(dictionaryAutodownloadClient.start()).rejects.toThrow();
  });
});

describe('dictionaryAutodownloadClient — probe wiring', () => {
  it('invokes yomitan_autodownload_probe with no arguments', async () => {
    const { calls } = installRuntime({ probe: { ok: true, contentLength: 42 } });

    expect(dictionaryAutodownloadClient.supported()).toBe(true);
    expect(await dictionaryAutodownloadClient.probe()).toEqual({
      available: true,
      hasDictionary: false,
    });

    const probe = calls.find((c) => c.command === DICTIONARY_AUTODOWNLOAD_PROBE_COMMAND);
    expect(probe?.args).toBeUndefined();
    expect(calls.filter((c) => c.command === DICTIONARY_AUTODOWNLOAD_INSTALL_COMMAND)).toHaveLength(0);
  });

  it('carries hasDictionary from the probe reply and treats it fail-closed', async () => {
    installRuntime({ probe: { ok: false, hasDictionary: true } });
    expect(await dictionaryAutodownloadClient.probe()).toEqual({
      available: false,
      hasDictionary: true,
    });

    delete internals().__TAURI_INTERNALS__;
    installRuntime({ probe: { ok: true, hasDictionary: 'true' } });
    expect(await dictionaryAutodownloadClient.probe()).toEqual({
      available: true,
      hasDictionary: false,
    });
  });

  it('is fail-closed for ok:false, malformed replies and rejected probes', async () => {
    const unavailable = { available: false, hasDictionary: false };
    for (const reply of [
      { ok: false },
      null,
      'ok',
      {},
      { ok: 'true' },
      { available: true },
    ]) {
      installRuntime({ probe: reply });
      expect(await dictionaryAutodownloadClient.probe()).toEqual(unavailable);
      delete internals().__TAURI_INTERNALS__;
    }

    installRuntime({ rejectProbe: true });
    expect(await dictionaryAutodownloadClient.probe()).toEqual(unavailable);
  });
});

describe('dictionaryAutodownloadClient — install wiring', () => {
  it('invokes yomitan_autodownload_install with no arguments and resolves on ok:true', async () => {
    const { calls } = installRuntime({ install: { ok: true, dictionaries: [] } });

    await expect(dictionaryAutodownloadClient.start()).resolves.toBeUndefined();

    const install = calls.find((c) => c.command === DICTIONARY_AUTODOWNLOAD_INSTALL_COMMAND);
    expect(install?.args).toBeUndefined();
    expect(calls.filter((c) => c.command === DICTIONARY_AUTODOWNLOAD_PROBE_COMMAND)).toHaveLength(0);
  });

  it('treats skipped:true as success and reports done to subscribers', async () => {
    installRuntime({ install: { skipped: true } });
    const seen: string[] = [];
    const stop = dictionaryAutodownloadClient.subscribe((p) => seen.push(p.phase));

    await dictionaryAutodownloadClient.start();

    expect(seen).toEqual(['done']);
    stop();
  });

  it('rejects on ok:false and on malformed replies (unregistered command included)', async () => {
    installRuntime({ install: { ok: false, error: 'download failed' } });
    await expect(dictionaryAutodownloadClient.start()).rejects.toThrow('download failed');

    delete internals().__TAURI_INTERNALS__;
    installRuntime({ install: null });
    await expect(dictionaryAutodownloadClient.start()).rejects.toThrow();

    delete internals().__TAURI_INTERNALS__;
    installRuntime({ rejectInstall: true });
    await expect(dictionaryAutodownloadClient.start()).rejects.toThrow();
  });
});

describe('dictionaryAutodownloadClient — progress subscription', () => {
  it('listens to yomitan-autodownload:progress and delivers parsed phases only', async () => {
    const { calls, handlers } = installRuntime();
    const seen: { phase: string; percent: number }[] = [];
    const stop = dictionaryAutodownloadClient.subscribe((p) => seen.push(p));

    await until(() => calls.some((c) => c.command === 'plugin:event|listen'), 'listen');
    const listenCall = calls.find((c) => c.command === 'plugin:event|listen');
    expect(listenCall?.args?.event).toBe(DICTIONARY_AUTODOWNLOAD_PROGRESS_EVENT);

    handlers[0]?.(
      {
        event: DICTIONARY_AUTODOWNLOAD_PROGRESS_EVENT,
        id: 1,
        payload: { phase: 'downloading', percent: 37 },
      },
    );
    handlers[0]?.(
      {
        event: DICTIONARY_AUTODOWNLOAD_PROGRESS_EVENT,
        id: 1,
        payload: { phase: 'extracting', percent: 48 },
      },
    );
    handlers[0]?.(
      { event: DICTIONARY_AUTODOWNLOAD_PROGRESS_EVENT, id: 1, payload: { phase: 'nope', percent: 5 } },
    );
    handlers[0]?.(
      { event: DICTIONARY_AUTODOWNLOAD_PROGRESS_EVENT, id: 1, payload: { phase: 'importing', percent: 97 } },
    );

    expect(seen).toEqual([
      { phase: 'downloading', percent: 37 },
      { phase: 'extracting', percent: 48 },
      { phase: 'importing', percent: 97 },
    ]);
    stop();
  });

  it('unlistens when the caller unsubscribes', async () => {
    const { calls, unregistered } = installRuntime();
    const stop = dictionaryAutodownloadClient.subscribe(() => {});

    await until(() => calls.some((c) => c.command === 'plugin:event|listen'), 'listen');
    stop();

    await until(() => unregistered.length > 0, 'unlisten');
    expect(unregistered).toEqual([
      { event: DICTIONARY_AUTODOWNLOAD_PROGRESS_EVENT, eventId: 1 },
    ]);
    expect(calls.map((c) => c.command)).toContain('plugin:event|unlisten');
  });
});

describe('dictionary step — real client exits', () => {
  it('passes through silently when the real probe answers ok:false', async () => {
    const { calls } = installRuntime({ probe: { ok: false } });
    const onFinish = vi.fn();
    const { container } = render(
      <DictionarySetupStep copy={idCopy} client={dictionaryAutodownloadClient} onFinish={onFinish} />,
    );

    await waitFor(() => expect(onFinish).toHaveBeenCalledTimes(1));
    expect(container).toBeEmptyDOMElement();
    expect(calls.some((c) => c.command === DICTIONARY_AUTODOWNLOAD_PROBE_COMMAND)).toBe(true);
    expect(calls.some((c) => c.command === DICTIONARY_AUTODOWNLOAD_INSTALL_COMMAND)).toBe(false);
  });

  it('passes through silently when a dictionary already exists (hasDictionary:true)', async () => {
    installRuntime({ probe: { ok: false, hasDictionary: true } });
    const onFinish = vi.fn();
    const { container } = render(
      <DictionarySetupStep copy={idCopy} client={dictionaryAutodownloadClient} onFinish={onFinish} />,
    );

    await waitFor(() => expect(onFinish).toHaveBeenCalledTimes(1));
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByText('Mau Import Kamus Yomitan untuk Pemula?')).not.toBeInTheDocument();
  });

  it('shows the error screen with Lanjutkan when the real install answers ok:false', async () => {
    installRuntime({ probe: { ok: true }, install: { ok: false, error: 'download failed' } });
    const onFinish = vi.fn();
    render(
      <DictionarySetupStep copy={idCopy} client={dictionaryAutodownloadClient} onFinish={onFinish} />,
    );

    fireEvent.click(await screen.findByTestId('onboarding-dictionary-yes'));

    expect(await screen.findByText('Gagal Menyiapkan Kamus Yomitan')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('onboarding-dictionary-continue'));
    expect(onFinish).toHaveBeenCalledTimes(1);
  });
});
