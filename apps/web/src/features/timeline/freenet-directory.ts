/**
 * Freenet directory ("案内板") resolution — the fixed-key bulletin board.
 * ---------------------------------------------------------------------------
 * Design: `docs/FREENET_ACTIVITY_AND_DECAY.md` §0.
 *
 * One single directory contract (fixed key, no parameters) holds a signed
 * state pointing at everything else: the timeline default contract id, the
 * shard ids, the retired ids to keep reading during migration, and the
 * presence contract code hash. The Rust command `freenet_directory_get`
 * verifies the state (`directory_is_valid`) before returning it, so this
 * module never re-validates signatures — it only narrows shapes.
 *
 * Resolution order (fail-soft, never throws):
 *   1. fresh localStorage cache (`entei.freenet.directory.v1`, TTL 1h) —
 *      no node round trip;
 *   2. `freenet_directory_get` (re-fetched on launch / after TTL);
 *   3. stale cache when the fetch failed;
 *   4. pinned fallback constants (`timeline-shards.ts`) when nothing is
 *      cached yet and the command is unavailable (older app build / browser).
 *
 * The fallback keeps the client working exactly as it did before the
 * directory existed, so an older exe without the command never breaks.
 * ---------------------------------------------------------------------------
 */

import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '@/features/player/tauri-bridge';
import {
  FREENET_RETIRED_TIMELINE_CONTRACT_IDS,
  FREENET_TIMELINE_SHARD_IDS,
} from './timeline-shards';

/** localStorage key holding the cached directory state. */
export const FREENET_DIRECTORY_STORAGE_KEY = 'entei.freenet.directory.v1';

/** How long a cached directory state is used without asking the node again. */
export const FREENET_DIRECTORY_CACHE_TTL_MS = 60 * 60 * 1000;

/** Timeline pointers from the directory state (snake_case = wire shape). */
export interface FreenetDirectoryTimeline {
  default: string;
  shards: string[];
  retired: string[];
}

/** Presence contract pointer from the directory state. */
export interface FreenetDirectoryPresence {
  code: string;
}

/** Directory state as verified and returned by `freenet_directory_get`. */
export interface FreenetDirectoryState {
  schema_version: number;
  version: number;
  admins: string[];
  timeline: FreenetDirectoryTimeline;
  presence: FreenetDirectoryPresence;
  updated_at: number;
  pubkey: string;
  sig: string;
}

/** Reply of `freenet_directory_get` (`state: null` = never published). */
export interface FreenetDirectoryReply {
  contract_id: string;
  state: FreenetDirectoryState | null;
}

/** One cached directory state with the epoch ms it was fetched at. */
export interface FreenetDirectoryCacheEntry {
  state: FreenetDirectoryState;
  fetchedAt: number;
}

/** Resolved timeline/presence targets for the client. */
export interface ResolvedTimelineTargets {
  /** Where the targets came from (`cache` = localStorage, live or stale). */
  source: 'directory' | 'cache' | 'fallback';
  defaultContractId: string;
  /** Shard label (`''` default, `'0'`, `'1'`, …) → contract instance id. */
  shardIds: Readonly<Record<string, string>>;
  retiredContractIds: readonly string[];
  /** Presence contract code hash (base58), or `null` when unknown. */
  presenceCode: string | null;
  /**
   * True when the targets come from a STALE cache entry (TTL expired and the
   * node fetch failed). The client keeps them for now but re-resolves on the
   * next reconnect.
   */
  stale?: boolean;
}

/** Minimal storage face so tests need no DOM globals. */
export interface FreenetDirectoryStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ResolveTimelineTargetsDeps {
  /** Injectable `freenet_directory_get` (tests). */
  fetchDirectory?: () => Promise<FreenetDirectoryReply | null>;
  /** Injectable storage (tests); `null` disables the cache. */
  storage?: FreenetDirectoryStorage | null;
  now?: () => number;
  ttlMs?: number;
}

function defaultStorage(): FreenetDirectoryStorage | null {
  return typeof localStorage !== 'undefined' ? localStorage : null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const text = nonEmptyString(item);
    if (text !== null) out.push(text);
  }
  return out;
}

/** Narrow one directory state; `null` when the shape is unusable. */
export function parseDirectoryState(value: unknown): FreenetDirectoryState | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  const timelineRaw = raw.timeline;
  if (typeof timelineRaw !== 'object' || timelineRaw === null) return null;
  const timeline = timelineRaw as Record<string, unknown>;
  const timelineDefault = nonEmptyString(timeline.default);
  if (timelineDefault === null) return null;
  const presenceRaw = raw.presence;
  if (typeof presenceRaw !== 'object' || presenceRaw === null) return null;
  const presence = presenceRaw as Record<string, unknown>;
  // Only schema_version 1 is accepted (fail-closed on an unknown layout).
  if (raw.schema_version !== 1) return null;
  const schemaVersion = 1;
  const version =
    typeof raw.version === 'number' && Number.isFinite(raw.version)
      ? raw.version
      : 0;
  const updatedAt =
    typeof raw.updated_at === 'number' && Number.isFinite(raw.updated_at)
      ? raw.updated_at
      : 0;
  const admins = stringList(raw.admins);
  const shards = stringList(timeline.shards);
  const retired = stringList(timeline.retired);
  // Contract caps (MAX_ADMINS / MAX_TIMELINE_IDS): fail-closed, never truncate.
  if (admins.length > 8) return null;
  if (shards.length > 64 || retired.length > 64) return null;
  return {
    schema_version: schemaVersion,
    version,
    admins,
    timeline: {
      default: timelineDefault,
      shards,
      retired,
    },
    presence: {
      code: nonEmptyString(presence.code) ?? '',
    },
    updated_at: updatedAt,
    pubkey: typeof raw.pubkey === 'string' ? raw.pubkey : '',
    sig: typeof raw.sig === 'string' ? raw.sig : '',
  };
}

/** Parse the `freenet_directory_get` reply; `null` when unusable. */
export function parseDirectoryReply(value: unknown): FreenetDirectoryReply | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  const contractId = nonEmptyString(raw.contract_id);
  if (contractId === null) return null;
  if (raw.state === null || raw.state === undefined) {
    return { contract_id: contractId, state: null };
  }
  const state = parseDirectoryState(raw.state);
  return state === null ? null : { contract_id: contractId, state };
}

/** Read the localStorage cache; `null` when absent or corrupt. */
export function readDirectoryCache(
  storage: FreenetDirectoryStorage | null = defaultStorage(),
): FreenetDirectoryCacheEntry | null {
  if (storage === null) return null;
  try {
    const text = storage.getItem(FREENET_DIRECTORY_STORAGE_KEY);
    if (text === null) return null;
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return null;
    const raw = parsed as Record<string, unknown>;
    const fetchedAt =
      typeof raw.fetchedAt === 'number' && Number.isFinite(raw.fetchedAt)
        ? raw.fetchedAt
        : null;
    const state = parseDirectoryState(raw.state);
    if (fetchedAt === null || state === null) return null;
    return { state, fetchedAt };
  } catch {
    return null;
  }
}

/** Persist the cache (fail-soft: storage errors leave it uncached). */
export function writeDirectoryCache(
  entry: FreenetDirectoryCacheEntry,
  storage: FreenetDirectoryStorage | null = defaultStorage(),
): void {
  if (storage === null) return;
  try {
    storage.setItem(FREENET_DIRECTORY_STORAGE_KEY, JSON.stringify(entry));
  } catch {
    // Storage unavailable/full: the resolved targets stay in memory only.
  }
}

export function isDirectoryCacheFresh(
  entry: FreenetDirectoryCacheEntry | null,
  nowMs: number,
  ttlMs: number = FREENET_DIRECTORY_CACHE_TTL_MS,
): boolean {
  if (entry === null) return false;
  if (nowMs - entry.fetchedAt < ttlMs) return true;
  // A future fetchedAt (clock moved back) is still usable rather than
  // infinitely stale.
  return entry.fetchedAt > nowMs;
}

/** Targets from the pinned fallback constants. */
export function fallbackTimelineTargets(): ResolvedTimelineTargets {
  return {
    source: 'fallback',
    defaultContractId: FREENET_TIMELINE_SHARD_IDS[''] as string,
    shardIds: { ...FREENET_TIMELINE_SHARD_IDS },
    retiredContractIds: FREENET_RETIRED_TIMELINE_CONTRACT_IDS,
    presenceCode: null,
  };
}

/**
 * Map a directory state onto client targets. `timeline.shards` are the
 * ADDITIONAL shards (the default is `timeline.default`), indexed as labels
 * `'0'`, `'1'`, … — the same labels the timeline client already uses.
 */
export function targetsFromDirectoryState(
  state: FreenetDirectoryState,
  source: ResolvedTimelineTargets['source'],
  stale = false,
): ResolvedTimelineTargets {
  const defaultContractId =
    nonEmptyString(state.timeline.default) ??
    (FREENET_TIMELINE_SHARD_IDS[''] as string);
  const shardIds: Record<string, string> = { '': defaultContractId };
  state.timeline.shards.forEach((id, index) => {
    const contractId = nonEmptyString(id);
    if (contractId !== null) shardIds[String(index)] = contractId;
  });
  return {
    source,
    defaultContractId,
    shardIds,
    // An empty retired list in the directory is a valid declaration: do NOT
    // backfill the pinned list here (fallback targets carry it themselves).
    retiredContractIds: [...state.timeline.retired],
    presenceCode: nonEmptyString(state.presence.code),
    stale,
  };
}

/** `freenet_directory_get` over Tauri; `null` outside Tauri or on failure. */
async function fetchDirectoryFromNode(): Promise<FreenetDirectoryReply | null> {
  if (!isTauri()) return null;
  try {
    const raw = await invoke<unknown>('freenet_directory_get');
    return parseDirectoryReply(raw);
  } catch {
    // Older app build without the command, node offline, or invalid state:
    // the caller falls back to cache/constants.
    return null;
  }
}

/**
 * Resolve timeline/presence targets: fresh cache → fetch → stale cache →
 * pinned fallback. Never throws.
 */
export async function resolveTimelineTargets(
  deps: ResolveTimelineTargetsDeps = {},
): Promise<ResolvedTimelineTargets> {
  const now = deps.now ?? Date.now;
  const ttlMs = deps.ttlMs ?? FREENET_DIRECTORY_CACHE_TTL_MS;
  const storage = deps.storage === undefined ? defaultStorage() : deps.storage;
  const nowMs = now();
  const cached = readDirectoryCache(storage);
  if (cached !== null && isDirectoryCacheFresh(cached, nowMs, ttlMs)) {
    return targetsFromDirectoryState(cached.state, 'cache', false);
  }
  const fetchDirectory = deps.fetchDirectory ?? fetchDirectoryFromNode;
  let reply: FreenetDirectoryReply | null = null;
  try {
    reply = await fetchDirectory();
  } catch {
    reply = null;
  }
  if (reply !== null && reply.state !== null) {
    writeDirectoryCache({ state: reply.state, fetchedAt: nowMs }, storage);
    return targetsFromDirectoryState(reply.state, 'directory');
  }
  if (cached !== null) {
    return targetsFromDirectoryState(cached.state, 'cache', true);
  }
  return fallbackTimelineTargets();
}
