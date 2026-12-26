/**
 * Freenet presence — per-author last-active declarations.
 * ---------------------------------------------------------------------------
 * Design: `docs/FREENET_ACTIVITY_AND_DECAY.md` §2.
 *
 * Presence lives in its OWN small contract per author (`parameters` = the
 * author's 32-byte identity id), never mixed into the timeline contract: one
 * last-write-wins record `{schema_version, author, version, at, pubkey, sig}`
 * whose `version` must strictly increase (replay cannot roll it back).
 *
 * Rust signs (`freenet_presence_sign`), derives each author's instance id
 * (`freenet_presence_instance_id`) and hosts the instance
 * (`freenet_presence_contract_put`). THIS module reads/writes those instances
 * over the SAME serialized WS client the profiles use (`FreenetProfileClient`).
 *
 * Decay rules implemented here are pure and conservative:
 * - **LWW by `version`** when merging copies of a record (`at` only breaks a
 *   version tie, then `sig`);
 * - a future `at` is clamped to `now + 5 min`, so a clock-skewed or dishonest
 *   record cannot claim permanent activity;
 * - an author whose presence could NOT be fetched is treated as **Active**
 *   (never decayed) — a missing record is an ordinary P2P state, not proof of
 *   dormancy;
 * - local rows (no `authorId`) are never decayed (`filterDormantAuthors`
 *   keeps them).
 * ---------------------------------------------------------------------------
 */

import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '@/features/player/tauri-bridge';
import {
  FreenetProfileClient,
  type FreenetContractStateRead,
} from './freenet-profile';
import {
  fetchFreenetIdentityStatus,
  isUnknownExpectedAuthorArg,
} from './freenet-identity';
import { trace } from '@/features/trace/trace-logger';

/** Future `at` values are clamped to `now + this` (5 minutes). */
export const FREENET_PRESENCE_FUTURE_SKEW_MS = 5 * 60 * 1000;

/** Dormant after this much silence: the 30-day activity rule. */
export const FREENET_PRESENCE_DORMANT_MS = 30 * 24 * 60 * 60 * 1000;

/** Bounded parallel presence fetches (max in flight at once). */
export const FREENET_PRESENCE_FETCH_CONCURRENCY = 4;

/** One author's presence record as the contract stores it. */
export interface FreenetPresenceState {
  schema_version: number;
  author: string;
  version: number;
  at: number;
  pubkey: string;
  sig: string;
}

const textDecoder = new TextDecoder();

function decodeBytes(bytes: number[] | Uint8Array | null | undefined): string {
  if (bytes === null || bytes === undefined) return '';
  const view = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  return textDecoder.decode(view).replace(/\x00/g, '');
}

function isLowerHex(value: string): boolean {
  return value.length > 0 && value.length % 2 === 0 && /^[0-9a-f]+$/.test(value);
}

/** Narrow one presence record; `null` when a field is missing/out of bounds. */
export function parseFreenetPresence(raw: unknown): FreenetPresenceState | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const { schema_version, author, version, at, pubkey, sig } = record;
  if (schema_version !== 1) return null;
  if (typeof author !== 'string' || author.length === 0 || author.length > 128) {
    return null;
  }
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return null;
  }
  if (typeof at !== 'number' || !Number.isInteger(at) || at < 0) return null;
  if (typeof pubkey !== 'string' || !isLowerHex(pubkey) || pubkey.length > 128) {
    return null;
  }
  if (typeof sig !== 'string' || !isLowerHex(sig) || sig.length > 512) return null;
  return { schema_version: 1, author, version, at, pubkey, sig };
}

/** Decode contract state bytes; empty/`null` = never published yet. */
export function parseFreenetPresenceState(
  bytes: number[] | Uint8Array | null | undefined,
): FreenetPresenceState | null {
  const text = decodeBytes(bytes).trim();
  if (text.length === 0 || text === 'null') return null;
  try {
    return parseFreenetPresence(JSON.parse(text) as unknown);
  } catch {
    return null;
  }
}

/**
 * LWW winner between two records of the same author: `version` primary, `at`
 * secondary, `sig` as the deterministic tie-break.
 */
export function presenceWins(
  candidate: FreenetPresenceState,
  current: FreenetPresenceState,
): boolean {
  if (candidate.version !== current.version) {
    return candidate.version > current.version;
  }
  if (candidate.at !== current.at) return candidate.at > current.at;
  return candidate.sig > current.sig;
}

/** Clamp a future `at` to `now + 5 min` (non-finite/negative → 0). */
export function clampPresenceAt(at: number, nowMs: number): number {
  if (!Number.isFinite(at) || at < 0) return 0;
  const ceiling = nowMs + FREENET_PRESENCE_FUTURE_SKEW_MS;
  return at > ceiling ? ceiling : at;
}

/**
 * Resolve the winning presence per author from a list of records, returning
 * the clamped `lastActiveAt` (epoch ms) per author.
 */
export function resolvePresenceLastActive(
  states: readonly FreenetPresenceState[],
  nowMs: number,
): Map<string, number> {
  const winners = new Map<string, FreenetPresenceState>();
  for (const state of states) {
    const current = winners.get(state.author);
    if (current === undefined || presenceWins(state, current)) {
      winners.set(state.author, state);
    }
  }
  const out = new Map<string, number>();
  for (const [author, state] of winners) {
    out.set(author, clampPresenceAt(state.at, nowMs));
  }
  return out;
}

/**
 * Whether an author with this resolved `lastActiveAt` is dormant: strictly
 * more than 30 days of silence. Exactly 30 days stays Active (design: Active =
 * 直近30日以内, Dormant = 31日以上). Unknown (`undefined` / non-finite) is
 * ALWAYS Active — a presence that could not be fetched must not decay posts.
 */
export function isPresenceDormant(
  lastActiveAt: number | undefined,
  nowMs: number,
): boolean {
  if (lastActiveAt === undefined || !Number.isFinite(lastActiveAt)) return false;
  return nowMs - lastActiveAt > FREENET_PRESENCE_DORMANT_MS;
}

/**
 * Drop items whose author is dormant (30-day rule). Items without an
 * `authorId` (local-only rows) and authors missing from `lastActiveByAuthor`
 * (presence could not be fetched → Active) are kept unchanged.
 */
export function filterDormantAuthors<T extends { authorId?: string | null }>(
  items: readonly T[],
  lastActiveByAuthor: ReadonlyMap<string, number>,
  nowMs: number,
): T[] {
  return items.filter((item) => {
    const authorId = item.authorId;
    if (typeof authorId !== 'string' || authorId.length === 0) return true;
    if (!lastActiveByAuthor.has(authorId)) return true;
    return !isPresenceDormant(lastActiveByAuthor.get(authorId), nowMs);
  });
}

/* ------------------------------------------------------------------------ */
/* Client                                                                   */
/* ------------------------------------------------------------------------ */

/** The slice of `FreenetProfileClient` this module drives (injectable). */
export type FreenetPresenceTransport = Pick<
  FreenetProfileClient,
  'getState' | 'publishState' | 'disconnect'
>;

export interface FreenetPresenceClientDeps {
  transport?: FreenetPresenceTransport;
  /** Injectable `invoke` (tests). */
  invokeCommand?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  /** Whether the Tauri runtime is present (tests). */
  runtimeAvailable?: () => boolean;
  fetchStatus?: () => Promise<{ unlocked: boolean; authorId: string | null } | null>;
  now?: () => number;
}

/**
 * Read/publish client for per-author presence contracts.
 *
 * Fail-soft like the rest of the timeline: every method resolves to
 * `null` / `false`, never throws. Fetched records are kept in memory (LWW
 * winner per author) and exposed as `authorId → lastActiveAt`.
 */
export class FreenetPresenceClient {
  private readonly transport: FreenetPresenceTransport;
  private readonly ownsTransport: boolean;
  private readonly invokeCommand: (
    command: string,
    args?: Record<string, unknown>,
  ) => Promise<unknown>;
  private readonly runtimeAvailable: () => boolean;
  private readonly fetchStatus: () => Promise<{
    unlocked: boolean;
    authorId: string | null;
  } | null>;
  private readonly now: () => number;
  /** LWW-winning presence record per author. */
  private readonly records = new Map<string, FreenetPresenceState>();
  /** Clamped lastActiveAt per author (only for records we actually fetched). */
  private readonly lastActive = new Map<string, number>();
  /** In-flight fetch per author (dedupes concurrent loads). */
  private readonly inflight = new Map<string, Promise<number | null>>();
  /** Authors already visited this session (skip repeated loads). */
  private readonly visited = new Set<string>();

  constructor(deps: FreenetPresenceClientDeps = {}) {
    this.ownsTransport = deps.transport === undefined;
    this.transport = deps.transport ?? new FreenetProfileClient();
    this.invokeCommand = deps.invokeCommand ?? ((command, args) => invoke(command, args));
    this.runtimeAvailable = deps.runtimeAvailable ?? isTauri;
    this.fetchStatus = deps.fetchStatus ?? fetchFreenetIdentityStatus;
    this.now = deps.now ?? Date.now;
  }

  /** The presence contract instance id for one author, or `null`. */
  async instanceIdFor(authorId: string): Promise<string | null> {
    if (authorId.length === 0 || !this.runtimeAvailable()) return null;
    try {
      const raw = await this.invokeCommand('freenet_presence_instance_id', {
        authorId,
      });
      return typeof raw === 'string' && raw.trim().length > 0
        ? raw.trim()
        : null;
    } catch {
      return null;
    }
  }

  /** The winning presence record fetched so far for one author, or `null`. */
  presenceFor(authorId: string): FreenetPresenceState | null {
    return this.records.get(authorId) ?? null;
  }

  /** Clamped lastActiveAt for one author; `undefined` = never fetched (Active). */
  lastActiveFor(authorId: string): number | undefined {
    return this.lastActive.get(authorId);
  }

  /** Snapshot of `authorId → lastActiveAt` for the authors fetched so far. */
  lastActiveMap(): Map<string, number> {
    return new Map(this.lastActive);
  }

  /**
   * Fetch one author's presence. Returns the clamped `lastActiveAt`, or `null`
   * when the record could not be fetched/parsed (caller treats that author as
   * Active) or the instance has never been published.
   */
  async fetchAuthorLastActive(authorId: string): Promise<number | null> {
    if (authorId.length === 0) return null;
    const running = this.inflight.get(authorId);
    if (running !== undefined) return running;
    const request = this.fetchAuthorLastActiveOnce(authorId).finally(() => {
      if (this.inflight.get(authorId) === request) {
        this.inflight.delete(authorId);
      }
    });
    this.inflight.set(authorId, request);
    return request;
  }

  private async fetchAuthorLastActiveOnce(authorId: string): Promise<number | null> {
    try {
      const instanceId = await this.instanceIdFor(authorId);
      if (instanceId === null) return null;
      const read: FreenetContractStateRead = await this.transport.getState(instanceId);
      // A FAILED read (offline / unreadable instance) is NOT cached as visited,
      // so a later load retries it. A readable answer (even "never published")
      // is final enough to skip re-fetching this session.
      if (!read.ok) return null;
      this.visited.add(authorId);
      if (read.state === null) return null;
      const parsed = parseFreenetPresenceState(read.state);
      if (parsed === null || parsed.author !== authorId) return null;
      const current = this.records.get(authorId);
      const winner =
        current === undefined || presenceWins(parsed, current) ? parsed : current;
      this.records.set(authorId, winner);
      const clamped = clampPresenceAt(winner.at, this.now());
      const previous = this.lastActive.get(authorId);
      if (previous === undefined || clamped > previous) {
        this.lastActive.set(authorId, clamped);
      }
      return this.lastActive.get(authorId) ?? clamped;
    } catch (error) {
      trace('home', 'freenet_presence_get', {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /** Whether an author was already fetched this session. */
  hasVisited(authorId: string): boolean {
    return this.visited.has(authorId);
  }

  /** Forget a visited author so the next load fetches it again. */
  forgetVisited(authorId: string): void {
    this.visited.delete(authorId);
  }

  /**
   * Fetch presence for a set of authors in BOUNDED parallel (4 at a time) and
   * return `authorId → lastActiveAt`. Already-visited authors are skipped
   * (cached), in-flight fetches are shared, and authors whose fetch failed are
   * simply absent from the map (= Active for `filterDormantAuthors`).
   */
  async loadLastActive(authorIds: readonly string[]): Promise<Map<string, number>> {
    const unique = [
      ...new Set(authorIds.filter((id) => id.length > 0)),
    ].filter((id) => !this.visited.has(id) && !this.inflight.has(id));
    const concurrency = Math.min(FREENET_PRESENCE_FETCH_CONCURRENCY, unique.length);
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < unique.length) {
        const authorId = unique[cursor] as string;
        cursor += 1;
        await this.fetchAuthorLastActive(authorId);
      }
    };
    await Promise.all(
      Array.from({ length: concurrency }, () => worker()),
    );
    return new Map(this.lastActive);
  }

  /**
   * Publish this device's own presence ONCE per startup (caller invokes once):
   * read the current record for `version + 1`, sign via
   * `freenet_presence_sign`, ensure the instance is hosted via
   * `freenet_presence_contract_put`, then write over WS. Fail-soft: any
   * failure resolves `false` and never throws.
   */
  async publishOwnPresence(): Promise<boolean> {
    try {
      if (!this.runtimeAvailable()) return false;
      const status = await this.fetchStatus();
      if (status === null || !status.unlocked || status.authorId === null) {
        return false;
      }
      const authorId = status.authorId;
      const nowMs = this.now();
      let version = 1;
      let instanceId = await this.instanceIdFor(authorId);
      // Best-effort read of the current version (a missing/unreadable record
      // starts at 1; a real conflict is retried on the next launch).
      const current = this.records.get(authorId);
      if (current !== undefined) {
        version = current.version + 1;
      } else if (instanceId !== null) {
        try {
          const read = await this.transport.getState(instanceId);
          if (read.ok && read.state !== null) {
            const parsed = parseFreenetPresenceState(read.state);
            if (parsed !== null && parsed.author === authorId) {
              this.records.set(authorId, parsed);
              version = parsed.version + 1;
            }
          }
        } catch {
          // Fall back to version 1 (fail-soft).
        }
      }
      let signedRaw: unknown;
      try {
        signedRaw = await this.invokeCommand('freenet_presence_sign', {
          version,
          at: nowMs,
          expectedAuthorId: authorId,
        });
      } catch (error) {
        if (!isUnknownExpectedAuthorArg(error)) return false;
        signedRaw = await this.invokeCommand('freenet_presence_sign', {
          version,
          at: nowMs,
        });
      }
      const signed = parseFreenetPresence(signedRaw);
      if (signed === null || signed.author !== authorId) return false;
      // Host the per-author instance (idempotent). Its reply carries the
      // authoritative instance id; otherwise keep the derived one.
      try {
        const put = await this.invokeCommand('freenet_presence_contract_put', {
          authorId,
        });
        if (
          typeof put === 'object' &&
          put !== null &&
          typeof (put as Record<string, unknown>).contract_id === 'string' &&
          ((put as Record<string, unknown>).contract_id as string).length > 0
        ) {
          instanceId = (put as Record<string, unknown>).contract_id as string;
        }
      } catch {
        // Hosting may already be done by the node; the write below decides.
      }
      if (instanceId === null) {
        instanceId = await this.instanceIdFor(authorId);
      }
      if (instanceId === null) return false;
      const published = await this.transport.publishState(
        instanceId,
        JSON.stringify(signed),
      );
      if (published) {
        this.records.set(authorId, signed);
        this.lastActive.set(authorId, clampPresenceAt(signed.at, nowMs));
      }
      trace('home', 'freenet_presence_publish', {
        ok: published,
        version,
      });
      return published;
    } catch (error) {
      trace('home', 'freenet_presence_publish', {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /** Close the owned WS transport (safe to call repeatedly). */
  disconnect(): void {
    if (this.ownsTransport) this.transport.disconnect();
  }
}

let startupPublishDone = false;
let startupPublishInFlight: Promise<boolean> | null = null;

/**
 * Process-wide "publish my presence once on startup" wrapper: the first
 * SUCCESS marks the startup publish done; a failure leaves it retryable (a
 * later call publishes again). Concurrent calls share the in-flight attempt.
 * Fail-soft (never throws).
 */
export async function publishOwnPresenceOnStartup(
  client: FreenetPresenceClient,
): Promise<boolean> {
  if (startupPublishDone) return false;
  if (startupPublishInFlight !== null) return startupPublishInFlight;
  const attempt = (async () => {
    try {
      const ok = await client.publishOwnPresence();
      if (ok) startupPublishDone = true;
      return ok;
    } catch {
      return false;
    } finally {
      startupPublishInFlight = null;
    }
  })();
  startupPublishInFlight = attempt;
  return attempt;
}

/** Test hook: forget that startup publish already ran. */
export function resetPresenceStartupPublishForTests(): void {
  startupPublishDone = false;
  startupPublishInFlight = null;
}
