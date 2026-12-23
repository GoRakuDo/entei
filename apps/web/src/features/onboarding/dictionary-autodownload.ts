/**
 * Yomitan dictionary auto-download client (post-password onboarding step).
 * ---------------------------------------------------------------------------
 * Thin client boundary over the native download/import pipeline shipped by
 * `plugins/tauri-plugin-modules`:
 *
 *   - command `plugin:modules|yomitan_autodownload_probe`
 *       → { ok: boolean, hasDictionary: boolean, contentLength?, filename? }
 *         (never rejects natively). `hasDictionary` is true when the dictionary
 *         DB already holds a dictionary or a previous autodownload finished;
 *         the step then leaves to Home without showing the confirm screen.
 *   - command `plugin:modules|yomitan_autodownload_install`
 *       → { ok?: boolean, skipped?: boolean, error?: string, ... }
 *         (never rejects natively; every outcome is carried in the value)
 *   - event   `yomitan-autodownload:progress` → { phase, percent }
 *       phase: 'downloading' | 'extracting' | 'importing'
 *
 * The probe is fail-closed on purpose: a missing command, an offline node, a
 * timeout or an unconfigured dictionary link all resolve to
 * `{ available: false, hasDictionary: false }`, and the onboarding flow
 * silently proceeds home instead of showing an error screen.
 * The install is fail-closed too: `{ ok: false }` (or a rejected/missing
 * command) rejects `start()`, so the UI swaps to its failure state and
 * Lanjutkan still exits home.
 */
import { listen } from '@tauri-apps/api/event';
import { isAndroid, isTauri } from '@/features/player/tauri-bridge';
import { tracedInvoke } from '@/features/trace/trace-logger';

export const DICTIONARY_AUTODOWNLOAD_PROBE_COMMAND =
  'plugin:modules|yomitan_autodownload_probe';
export const DICTIONARY_AUTODOWNLOAD_INSTALL_COMMAND =
  'plugin:modules|yomitan_autodownload_install';
export const DICTIONARY_AUTODOWNLOAD_PROGRESS_EVENT = 'yomitan-autodownload:progress';

export type DictionarySetupPhase = 'downloading' | 'extracting' | 'importing';

export interface DictionarySetupProgress {
  phase: DictionarySetupPhase | 'done';
  percent: number;
}

/** `yomitan_autodownload_probe` outcome (already fail-closed). */
export interface DictionaryProbeResult {
  /** True when the runtime can reach the fixed dictionary bundle link. */
  available: boolean;
  /** True when the dictionary DB already holds a dictionary or a download finished. */
  hasDictionary: boolean;
}

export interface DictionaryAutodownloadClient {
  /** True when this runtime can serve the autodownload (desktop Tauri only). */
  supported(): boolean;
  /** Probe whether a dictionary link is configured and reachable. */
  probe(): Promise<DictionaryProbeResult>;
  /** Start the install; rejects when the pipeline fails to start. */
  start(): Promise<void>;
  /** Subscribe to progress events; returns the unsubscribe function. */
  subscribe(listener: (progress: DictionarySetupProgress) => void): () => void;
}

const PHASES: readonly DictionarySetupProgress['phase'][] = [
  'downloading',
  'extracting',
  'importing',
  'done',
];

function clampPercent(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, n));
}

/** Narrow an untrusted event payload; `null` means "not a progress report". */
function parseProgress(raw: unknown): DictionarySetupProgress | null {
  if (raw === null || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const rawPhase = record.phase;
  const phase = typeof rawPhase === 'string' ? rawPhase.toLowerCase() : '';
  if (!PHASES.includes(phase as DictionarySetupProgress['phase'])) return null;
  return {
    phase: phase as DictionarySetupProgress['phase'],
    percent: clampPercent(record.percent),
  };
}

/** `yomitan_autodownload_probe` reply → fail-closed outcome. */
function parseProbeResult(raw: unknown): DictionaryProbeResult {
  if (raw !== null && typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    return {
      available: record.ok === true,
      hasDictionary: record.hasDictionary === true,
    };
  }
  return { available: false, hasDictionary: false };
}

interface InstallOutcome {
  ok: boolean;
  skipped: boolean;
  error?: string;
}

/**
 * `yomitan_autodownload_install` reply → outcome.
 *
 * `{ ok: true, dictionaries }` is a completed install, `{ skipped: true }` is
 * an already-imported dictionary, `{ ok: false, error }` is a failure. Anything
 * else (null, a non-object, a missing `ok`) is treated as a failure so a broken
 * bridge can never report success.
 */
function parseInstallResult(raw: unknown): InstallOutcome {
  if (raw === null || typeof raw !== 'object') {
    return { ok: false, skipped: false };
  }
  const record = raw as Record<string, unknown>;
  return {
    ok: record.ok === true,
    skipped: record.skipped === true,
    error: typeof record.error === 'string' ? record.error : undefined,
  };
}

/**
 * Live listeners for synthetic completion reports.
 *
 * The native side only emits `downloading` / `extracting` / `importing`; a
 * skipped install emits no progress event at all, and a completed one may not
 * report a final 100%. Emitting `done` ourselves once `start()` resolves keeps
 * the step from hanging on its last percent.
 */
const progressListeners = new Set<(progress: DictionarySetupProgress) => void>();

function emitDone(): void {
  const done: DictionarySetupProgress = { phase: 'done', percent: 100 };
  for (const listener of progressListeners) listener(done);
}

export const dictionaryAutodownloadClient: DictionaryAutodownloadClient = {
  supported: () => isTauri() && !isAndroid(),

  probe: async () => {
    if (!dictionaryAutodownloadClient.supported()) {
      return { available: false, hasDictionary: false };
    }
    try {
      return parseProbeResult(await tracedInvoke(DICTIONARY_AUTODOWNLOAD_PROBE_COMMAND));
    } catch {
      // Missing command / offline / timeout / unconfigured link: proceed home silently.
      return { available: false, hasDictionary: false };
    }
  },

  start: async () => {
    if (!dictionaryAutodownloadClient.supported()) {
      throw new Error('yomitan autodownload is only available on desktop Tauri');
    }
    const result = parseInstallResult(await tracedInvoke(DICTIONARY_AUTODOWNLOAD_INSTALL_COMMAND));
    if (!result.ok && !result.skipped) {
      throw new Error(result.error ?? 'yomitan autodownload failed');
    }
    emitDone();
  },

  subscribe: (listener) => {
    progressListeners.add(listener);
    let disposed = false;
    let off: (() => void) | null = null;
    if (dictionaryAutodownloadClient.supported()) {
      void listen<unknown>(DICTIONARY_AUTODOWNLOAD_PROGRESS_EVENT, (event) => {
        const progress = parseProgress(event.payload);
        if (progress !== null) listener(progress);
      })
        .then((unlisten) => {
          if (disposed) unlisten();
          else off = unlisten;
        })
        .catch(() => {
          // No event bridge: the step stays on its last reported progress.
        });
    }
    return () => {
      progressListeners.delete(listener);
      disposed = true;
      off?.();
      off = null;
    };
  },
};
