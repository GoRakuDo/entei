/**
 * Freenet transport status — the small debug surface behind the settings row.
 * ---------------------------------------------------------------------------
 * The trace journal carries the detailed timeline (connect / subscribe / get /
 * publish with durations and reasons), but the reader cannot open a JSONL file
 * from the settings page. This module keeps the LAST publish outcome in
 * localStorage so the Freenet card can show "last publish: 14:05 / failed"
 * without reading the trace.
 *
 * Fail-soft on purpose: no storage, corrupt JSON or a wrong shape reads as the
 * empty status instead of throwing into the UI.
 * ---------------------------------------------------------------------------
 */

import type { FreenetPublishOutcome } from './freenet-timeline';
import type { FreenetKeyValueStorage } from './freenet-timeline';

/** Storage face we need (localStorage satisfies it). */
type StatusStorage = FreenetKeyValueStorage & {
  removeItem?: (key: string) => void;
};

/** localStorage key for the last publish outcome (not secret). */
export const FREENET_TRANSPORT_STATUS_KEY = 'entei.freenet.transport-status.v1';

/** What the settings debug row can show about publishing. */
export interface FreenetTransportStatus {
  /** Epoch ms of the last publish attempt (direct or flushed), or null. */
  lastPublishAt: number | null;
  /** Whether that attempt was acknowledged AND confirmed by a GET. */
  lastPublishOk: boolean | null;
  /** Failure reason of the last failed attempt, or null. */
  lastPublishError: string | null;
  /** Wire id (`blake3` hex) of the last post attempted, or null. */
  lastPublishPostId: string | null;
}

const EMPTY_STATUS: FreenetTransportStatus = {
  lastPublishAt: null,
  lastPublishOk: null,
  lastPublishError: null,
  lastPublishPostId: null,
};

function storageOrNull(): StatusStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

/** Read the persisted transport status (empty when absent/corrupt). */
export function readFreenetTransportStatus(): FreenetTransportStatus {
  const storage = storageOrNull();
  if (storage === null) return { ...EMPTY_STATUS };
  try {
    const raw = storage.getItem(FREENET_TRANSPORT_STATUS_KEY);
    if (raw === null) return { ...EMPTY_STATUS };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      lastPublishAt:
        typeof parsed.lastPublishAt === 'number' &&
        Number.isFinite(parsed.lastPublishAt)
          ? parsed.lastPublishAt
          : null,
      lastPublishOk:
        typeof parsed.lastPublishOk === 'boolean' ? parsed.lastPublishOk : null,
      lastPublishError:
        typeof parsed.lastPublishError === 'string'
          ? parsed.lastPublishError
          : null,
      lastPublishPostId:
        typeof parsed.lastPublishPostId === 'string'
          ? parsed.lastPublishPostId
          : null,
    };
  } catch {
    return { ...EMPTY_STATUS };
  }
}

/** Merge one publish outcome into the persisted status. */
export function applyFreenetPublishOutcome(
  outcome: FreenetPublishOutcome,
  nowMs: number = Date.now(),
): FreenetTransportStatus {
  const next: FreenetTransportStatus = {
    lastPublishAt: nowMs,
    lastPublishOk: outcome.ok,
    lastPublishError: outcome.ok ? null : (outcome.reason ?? 'failed'),
    lastPublishPostId: outcome.postId,
  };
  const storage = storageOrNull();
  if (storage !== null) {
    try {
      storage.setItem(FREENET_TRANSPORT_STATUS_KEY, JSON.stringify(next));
    } catch {
      // Storage unavailable/full: the row just misses this update.
    }
  }
  return next;
}

/** Test-only helper: drop the stored record. */
export function clearFreenetTransportStatus(): void {
  const storage = storageOrNull();
  if (storage === null) return;
  try {
    storage.removeItem?.(FREENET_TRANSPORT_STATUS_KEY);
  } catch {
    // ignore
  }
}
