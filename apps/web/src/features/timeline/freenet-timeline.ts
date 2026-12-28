/**
 * Freenet timeline transport — daily Board + append-only chunk contracts.
 * ---------------------------------------------------------------------------
 * Design: `docs/FREENET_DAILY_TIMELINE.md`.
 *
 * - **Board contract** (one per UTC day, parameters `YYYY-MM-DD`): append-only
 *   `{ "chunks": ["YYYY-MM-DD HH:MM:SS.MS", ...] }` (no signature, 10 MiB cap).
 * - **Chunk contract** (parameters = a 23-char UTC label): `{ schema_version: 1,
 *   records: [TimelineRecord, ...] }` (signed records, 10 MiB cap, no record
 *   count cap).
 * - A record is `post` | `reply` | `like` | `delete` | `purge`:
 *   - `post`: top-level, `parent: null`, no `reply_to_copy`;
 *   - `reply`: `parent` = parent record id + inline `reply_to_copy` snapshot;
 *   - `like`: `parent` = target record id, `message: "like"`, no copy;
 *   - `delete`: `parent` = deleted record id, `message: "delete"`, no copy.
 *     Authorized only for the target's author or the embedded owner identity;
 *     merging drops the target record from the live list (marker stays);
 *   - `purge`: `parent` = `delete` marker id, `message: "purge"`, no copy.
 *     Authorized only for the delete marker's author or the embedded owner
 *     identity; merging removes the marker from the live list (the purge
 *     record itself stays live and the deleted target stays hidden).
 *
 * Client responsibilities (the deterministic contract has no clock):
 * - top-level `post` records may only be written to TODAY's UTC day;
 * - replies/likes may target any day (they update that day's board/chunk);
 * - writes go to the LAST chunk of the target day's Board; if the chunk rejects
 *   the update as over its 10 MiB state cap, a new chunk label (that moment's
 *   UTC time) is appended to the Board and the write is retried there.
 *
 * Transport rules are the same as the previous timeline client: best effort,
 * never throws to callers, serialized GET queue (stdlib has no request id),
 * forever reconnect with backoff, 60 s re-GET reconciliation, notifications are
 * only an optimisation.
 *
 * The legacy v2/v3 wire post parser + merge helpers stay here for migration and
 * the person-box mirror (that contract still stores the legacy post shape).
 * ---------------------------------------------------------------------------
 */

import {
  ContractKey,
  DeltaUpdate,
  DisconnectRequest,
  FreenetWsApi,
  GetRequest,
  SubscribeRequest,
  UpdateData,
  UpdateDataType,
  UpdateRequest,
  type ResponseHandler,
} from '@freenetorg/freenet-stdlib';

import {
  FREENET_MAX_AUTHOR_BYTES,
  FREENET_MAX_HANDLE_BYTES,
  FREENET_MAX_MESSAGE_BYTES,
  FREENET_MAX_NAME_BYTES,
  FREENET_MAX_PUBKEY_HEX_BYTES,
  FREENET_MAX_RECORD_ID_BYTES,
  FREENET_MAX_SIG_HEX_BYTES,
  FREENET_TIMELINE_MAX_DECOMPRESSED_BYTES,
  utf8Length,
} from './freenet-limits';
import {
  cancelTimelineOutboxByTarget,
  enqueueTimelineOutbox,
  listTimelineOutbox,
  mergePostsById,
  mergeTimelinePosts,
  removeTimelineOutbox,
  updateTimelineOutboxState,
  type TimelineComment,
  type TimelinePost,
} from './timeline-store';
import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '@/features/player/tauri-bridge';
import { trace } from '@/features/trace/trace-logger';

/* ------------------------------------------------------------------------ */
/* Shared transport constants + limits                                       */
/* ------------------------------------------------------------------------ */

export {
  FREENET_MAX_AUTHOR_BYTES,
  FREENET_MAX_AVATAR_BYTES,
  FREENET_MAX_HANDLE_BYTES,
  FREENET_MAX_MESSAGE_BYTES,
  FREENET_MAX_NAME_BYTES,
  FREENET_MAX_PARENT_BYTES,
  FREENET_MAX_PUBKEY_HEX_BYTES,
  FREENET_MAX_RECORD_ID_BYTES,
  FREENET_MAX_SIG_HEX_BYTES,
  FREENET_TIMELINE_MAX_DECOMPRESSED_BYTES,
  FREENET_TIMELINE_MAX_STATE_BYTES,
  truncateUtf8,
  utf8Length,
} from './freenet-limits';

export const FREENET_TIMELINE_SCHEMA_VERSION = 1;

/** Default local-node WebSocket endpoint. */
export const FREENET_TIMELINE_DEFAULT_WS_URL =
  'ws://127.0.0.1:7509/v1/contract/command';

/** How long one connection attempt waits for the socket's OPEN. */
export const FREENET_TIMELINE_CONNECT_TIMEOUT_MS = 5_000;

/** Default read window: today + the previous 6 UTC days (7 days total). */
export const FREENET_TIMELINE_DEFAULT_RECENT_DAYS = 7;

/** Reconciliation cadence for the re-GET fallback. */
export const FREENET_TIMELINE_REFRESH_MS = 60_000;

/**
 * Upper bound for ONE contract GET before that read fails closed.
 * The stdlib socket has its own 30 s timeout; waiting that long on an empty
 * Board stalls the whole startup read. A timeout is an ERROR (never `empty`),
 * so previously known records are retained and `partial: true` is reported.
 */
export const FREENET_TIMELINE_GET_TIMEOUT_MS = 6_000;

/**
 * Parallel day pipelines per full read. `FreenetWsApi` matches GET responses
 * by contract instance key (`pendingGets` keyed by instance id), so reads of
 * DIFFERENT days' Boards/chunks can be in flight together; the same-key chain
 * (Board → its chunks) stays sequential per day.
 */
const FREENET_TIMELINE_READ_CONCURRENCY = 3;

/** First reconnect delay (1 s), doubling per failed attempt. */
export const FREENET_TIMELINE_RECONNECT_BASE_MS = 1_000;

/** Reconnect ceiling: past this the loop keeps retrying every 2 m 30 s. */
export const FREENET_TIMELINE_RECONNECT_MAX_MS = 150_000;

/** Upward-only jitter, so a fleet of tabs does not retry in lockstep. */
export const FREENET_TIMELINE_RECONNECT_JITTER = 0.2;

/** Avatar shown for a post that arrived over the network. */
export const FREENET_REMOTE_AVATAR = '/avatars/1.webp';

/**
 * Delay before reconnect attempt `attempt` (0-based): 1 s, 2 s, 4 s, ...
 * capped at 2 m 30 s, with upward-only jitter.
 */
export function freenetReconnectDelay(
  attempt: number,
  random: () => number = Math.random,
): number {
  const index = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  const base = Math.min(
    FREENET_TIMELINE_RECONNECT_BASE_MS * 2 ** Math.min(index, 16),
    FREENET_TIMELINE_RECONNECT_MAX_MS,
  );
  const sample = random();
  const noise = Number.isFinite(sample) ? Math.min(Math.max(sample, 0), 1) : 0;
  return Math.min(
    Math.round(base * (1 + noise * FREENET_TIMELINE_RECONNECT_JITTER)),
    FREENET_TIMELINE_RECONNECT_MAX_MS,
  );
}

import { isEbCompressedState } from './freenet-eb1';
const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

function decodeBytes(bytes: number[] | Uint8Array | null | undefined): string {
  if (bytes === null || bytes === undefined) return '';
  const view = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  return textDecoder.decode(view).replace(/\x00/g, '');
}

function isLowerHex(value: string): boolean {
  return value.length > 0 && value.length % 2 === 0 && /^[0-9a-f]+$/.test(value);
}

/** Canonical 64-lowercase-hex record id shape. */
export function isCanonicalIdHex(value: string): boolean {
  return value.length === FREENET_MAX_RECORD_ID_BYTES && /^[0-9a-f]{64}$/.test(value);
}

/** Alias used by person-bundle / migration (same 64-hex shape). */
export const isCanonicalPostIdHex = isCanonicalIdHex;

/** Human-readable failure reason, clipped for the trace journal. */
export function freenetErrorReason(error: unknown): string {
  let text = '';
  try {
    if (error instanceof Error) text = error.message;
    else if (typeof error === 'string') text = error;
    else if (error !== null && typeof error === 'object' && 'cause' in error) {
      const cause = (error as { cause?: unknown }).cause;
      text = typeof cause === 'string' ? cause : String(cause);
    } else {
      text = String(error);
    }
  } catch {
    text = 'unknown error';
  }
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/** Local client-API token for this app process (raw invoke, never traced). */
let freenetNodeToken = '';
let freenetNodeTokenRequest: Promise<void> | null = null;

export async function ensureFreenetNodeToken(): Promise<void> {
  if (freenetNodeToken.length > 0 || !isTauri()) return;
  if (freenetNodeTokenRequest === null) {
    freenetNodeTokenRequest = invoke<string>('freenet_node_ws_token')
      .then((token) => {
        if (typeof token === 'string' && token.length > 0) {
          freenetNodeToken = token;
        }
      })
      .catch(() => undefined)
      .finally(() => {
        freenetNodeTokenRequest = null;
      });
  }
  await freenetNodeTokenRequest;
}

/** Node endpoint (+ process nodeToken when available). */
export function resolveFreenetTimelineWsUrl(): string {
  const env = (
    import.meta as ImportMeta & { env?: Record<string, string | undefined> }
  ).env;
  const override = env?.VITE_FREENET_TIMELINE_WS_URL;
  const base =
    typeof override === 'string' && override.length > 0
      ? override
      : FREENET_TIMELINE_DEFAULT_WS_URL;
  if (freenetNodeToken.length === 0) return base;
  const url = new URL(base);
  url.searchParams.set('nodeToken', freenetNodeToken);
  return url.toString();
}

/* ------------------------------------------------------------------------ */
/* UTC day + chunk label helpers                                             */
/* ------------------------------------------------------------------------ */

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

/** Current chunk contract code hash (v4 immutable logical id). */
export const FREENET_TIMELINE_CURRENT_CHUNK_CODE_HASH =
  '1bf56d444b3d6c2fa393ecdd939bd8e70c50efc8b21eba837ecae5642a2aaaa4';

/** Current Board contract code hash (CRDT set-union, numeric branch order). */
export const FREENET_TIMELINE_CURRENT_BOARD_CODE_HASH =
  '8a4e0e29bad16592888b9312c12d80ba55609f1f61e75d667e369cd8b5a1648f';

/** UTC day label `YYYY-MM-DD` for an epoch-ms timestamp. */
export function utcDayLabel(ms: number): string {
  const date = new Date(ms);
  return `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1, 2)}-${pad(
    date.getUTCDate(),
    2,
  )}`;
}

/** Chunk label `YYYY-MM-DD HH:MM:SS.MS` (UTC) for an epoch-ms timestamp. */
export function chunkLabelForMs(ms: number): string {
  const date = new Date(Math.floor(ms));
  return `${utcDayLabel(ms)} ${pad(date.getUTCHours(), 2)}:${pad(
    date.getUTCMinutes(),
    2,
  )}:${pad(date.getUTCSeconds(), 2)}.${pad(date.getUTCMilliseconds(), 3)}`;
}

/** First chunk label of a UTC day (`00:00:00.000`). */
export function initialChunkLabel(day: string): string {
  return `${day} 00:00:00.000`;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 1:
    case 3:
    case 5:
    case 7:
    case 8:
    case 10:
    case 12:
      return 31;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    case 2:
      return isLeapYear(year) ? 29 : 28;
    default:
      return 0;
  }
}

/** True for a real calendar date `YYYY-MM-DD` (year 1..9999). */
export function isValidDayLabel(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7));
  const date = Number(day.slice(8, 10));
  if (year < 1 || month < 1 || month > 12) return false;
  return date >= 1 && date <= daysInMonth(year, month);
}

/**
 * True for a valid chunk label, matching the contract byte-for-byte:
 * - `YYYY-MM-DD HH:MM:SS.mmm` (23 ASCII bytes), or
 * - same-millisecond branch `YYYY-MM-DD HH:MM:SS.mmm-<N>` where `N` is
 *   `1..=9999` with no leading zero (`-0`, `-01`, `-10000` rejected).
 */
export function isValidChunkLabel(label: string): boolean {
  if (label.length < 23 || label.length > 28) return false;
  if (
    label[4] !== '-' ||
    label[7] !== '-' ||
    label[10] !== ' ' ||
    label[13] !== ':' ||
    label[16] !== ':' ||
    label[19] !== '.'
  ) {
    return false;
  }
  const date = label.slice(0, 10);
  const hour = label.slice(11, 13);
  const minute = label.slice(14, 16);
  const second = label.slice(17, 19);
  const ms = label.slice(20, 23);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  if (!/^\d{2}$/.test(hour) || !/^\d{2}$/.test(minute) || !/^\d{2}$/.test(second)) {
    return false;
  }
  if (!/^\d{3}$/.test(ms)) return false;
  if (!isValidDayLabel(date)) return false;
  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return false;
  if (label.length === 23) return true;
  if (label[23] !== '-') return false;
  const suffix = label.slice(24);
  if (suffix.length < 1 || suffix.length > 4) return false;
  if (suffix[0] === '0' || !/^\d+$/.test(suffix)) return false;
  const branch = Number(suffix);
  return branch >= 1 && branch <= 9999;
}

/** Numeric branch of a label (0 for base, 1..=9999 for `-N`). */
export function chunkLabelBranch(label: string): number {
  if (label.length <= 23 || label[23] !== '-') return 0;
  const suffix = label.slice(24);
  if (!/^\d+$/.test(suffix)) return 0;
  const value = Number(suffix);
  return Number.isSafeInteger(value) && value >= 1 && value <= 9999 ? value : 0;
}

function chunkLabelTimePrefix(label: string): string {
  return label.length >= 23 ? label.slice(0, 23) : label;
}

/** Contract canonical label order: `(23-byte time prefix, numeric branch, raw)`. */
export function compareChunkLabels(a: string, b: string): number {
  const ta = chunkLabelTimePrefix(a);
  const tb = chunkLabelTimePrefix(b);
  if (ta !== tb) return ta < tb ? -1 : 1;
  const ba = chunkLabelBranch(a);
  const bb = chunkLabelBranch(b);
  if (ba !== bb) return ba - bb;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Sort + dedupe labels in contract canonical ascending order (latest last). */
export function sortChunkLabels(labels: readonly string[]): string[] {
  return [...new Set(labels)].sort(compareChunkLabels);
}

function chunkLabelMs(label: string): number | null {
  const prefix = chunkLabelTimePrefix(label);
  if (!isValidChunkLabel(prefix)) return null;
  const parsed = Date.parse(`${prefix.replace(' ', 'T')}Z`);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The next chunk label for `day`, strictly after `lastLabel` in the contract's
 * canonical order. Same-millisecond collisions and the `23:59:59.999`
 * saturation use the `-1`, `-2`, ... branch suffix instead of sticking.
 */
export function nextChunkLabel(
  day: string,
  lastLabel: string | null,
  nowMs: number,
): string | null {
  const baseMs = Math.floor(nowMs);
  const candidate =
    utcDayLabel(baseMs) === day
      ? chunkLabelForMs(baseMs)
      : `${day} ${chunkLabelForMs(baseMs).slice(11)}`;
  if (lastLabel === null || compareChunkLabels(candidate, lastLabel) > 0) {
    return candidate;
  }
  const prefix = chunkLabelTimePrefix(lastLabel);
  const branch = chunkLabelBranch(lastLabel);
  if (branch < 9999) return `${prefix}-${branch + 1}`;
  const lastMs = chunkLabelMs(prefix);
  if (lastMs !== null) {
    const nextMs = lastMs + 1;
    if (utcDayLabel(nextMs) === day) return chunkLabelForMs(nextMs);
  }
  // 23:59:59.999-9999 is the final valid label of a UTC day: fail explicitly.
  return null;
}

/**
 * Read window: tomorrow (+1 for clock-skewed peers) down to `count - 1` days
 * ago, newest first. Example for count 7: `[today+1, today, ..., today-6]`.
 */
export function recentUtcDays(nowMs: number, count: number): string[] {
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 1;
  const days: string[] = [];
  const dayMs = 24 * 60 * 60 * 1000;
  for (let offset = 1; offset >= -(n - 1); offset -= 1) {
    days.push(utcDayLabel(nowMs + offset * dayMs));
  }
  return days;
}

/** Legacy exported guard kept for back-compat; publish no longer rejects past-day posts. */
export function canPublishTopLevelPost(
  createdAtMs: number,
  nowMs: number = Date.now(),
): boolean {
  return utcDayLabel(createdAtMs) === utcDayLabel(nowMs);
}

/* ------------------------------------------------------------------------ */
/* New daily record types                                                    */
/* ------------------------------------------------------------------------ */

export type FreenetRecordKind = 'post' | 'reply' | 'like' | 'delete' | 'purge';

/** Embedded app-owner (moderator) identity id; mirrors `OWNER_AUTHOR_ID` in the
 * timeline contract (same value as the directory contract's ROOT_ADMIN_ID). */
export const FREENET_OWNER_AUTHOR_ID =
  '63iTh6HKfjp9i2XFbmKauPLzU2wyFEQuEGYb4EDvygyr';

export interface FreenetReplyToCopy {
  id: string;
  author: string;
  name: string;
  handle: string;
  message: string;
  created_at: number;
}

/** One timeline record exactly as the chunk contract stores it. */
export interface FreenetTimelineRecord {
  id: string;
  kind: FreenetRecordKind;
  author: string;
  name: string;
  handle: string;
  message: string;
  created_at: number;
  parent: string | null;
  reply_to_copy: FreenetReplyToCopy | null;
  /** v4 optional comment toggle (missing = contract default open). */
  comments_enabled?: boolean;
  /** v4 optional forward-compatible extension bag (signed when present). */
  extra?: Record<string, unknown>;
  pubkey: string;
  sig: string;
}

/** Chunk state / delta envelope. */
export interface FreenetTimelineState {
  schema_version: 1;
  records: FreenetTimelineRecord[];
}

/** Board contract state (`{chunks:[...]}`, no schema_version). */
export interface FreenetBoardState {
  chunks: string[];
}

/** Legacy v3 wire post shape (person-box mirror + migration input only). */
export interface FreenetPost {
  id: string;
  author: string;
  handle: string;
  message: string;
  created_at: number;
  parent: string | null;
  comments_enabled?: boolean;
  pubkey: string;
  sig: string;
}

/* ------------------------------------------------------------------------ */
/* Parsing                                                                   */
/* ------------------------------------------------------------------------ */

function nonEmptyWithin(value: string, maxBytes: number): boolean {
  return value.trim().length > 0 && utf8Length(value) <= maxBytes;
}

const FREENET_MAX_EXTRA_BYTES = 4096;

function extraKeysArePrintableAscii(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(extraKeysArePrintableAscii);
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      // Mirror the contract's `key.bytes().all(...)`: an empty key passes.
      for (const ch of key) {
        const code = ch.codePointAt(0) ?? 0;
        if (code < 0x21 || code > 0x7e) return false;
      }
      if (!extraKeysArePrintableAscii(child)) return false;
    }
  }
  return true;
}

/** Canonical JSON (sorted object keys) for extra comparison/size checks. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function parseExtraField(
  value: unknown,
): { ok: true; extra: Record<string, unknown> | undefined } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, extra: undefined };
  if (typeof value !== 'object' || Array.isArray(value)) return { ok: false };
  const candidate = value as Record<string, unknown>;
  if (!extraKeysArePrintableAscii(candidate)) return { ok: false };
  try {
    if (utf8Length(canonicalJson(candidate)) > FREENET_MAX_EXTRA_BYTES) {
      return { ok: false };
    }
  } catch {
    return { ok: false };
  }
  return { ok: true, extra: candidate };
}

/** Narrow a `reply_to_copy` snapshot (shape only, mirroring the contract). */
export function parseReplyToCopy(value: unknown): FreenetReplyToCopy | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const author = typeof raw.author === 'string' ? raw.author.trim() : '';
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const handle = typeof raw.handle === 'string' ? raw.handle.trim() : '';
  const message = typeof raw.message === 'string' ? raw.message : '';
  const createdAt = raw.created_at;
  if (!isCanonicalIdHex(id)) return null;
  if (!nonEmptyWithin(author, FREENET_MAX_AUTHOR_BYTES)) return null;
  if (!nonEmptyWithin(name, FREENET_MAX_NAME_BYTES)) return null;
  if (!nonEmptyWithin(handle, FREENET_MAX_HANDLE_BYTES)) return null;
  if (!nonEmptyWithin(message, FREENET_MAX_MESSAGE_BYTES)) return null;
  if (typeof createdAt !== 'number' || !Number.isInteger(createdAt) || createdAt < 0) {
    return null;
  }
  return { id, author, name, handle, message, created_at: createdAt };
}

/** Narrow one wire TimelineRecord; `null` when a field/shape is invalid. */
export function parseFreenetTimelineRecord(
  value: unknown,
): FreenetTimelineRecord | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const kind = raw.kind;
  const author = typeof raw.author === 'string' ? raw.author.trim() : '';
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const handle = typeof raw.handle === 'string' ? raw.handle.trim() : '';
  const message = typeof raw.message === 'string' ? raw.message : '';
  const pubkey = typeof raw.pubkey === 'string' ? raw.pubkey.trim() : '';
  const sig = typeof raw.sig === 'string' ? raw.sig.trim() : '';
  const createdAt = raw.created_at;
  if (!isCanonicalIdHex(id)) return null;
  if (
    kind !== 'post' &&
    kind !== 'reply' &&
    kind !== 'like' &&
    kind !== 'delete' &&
    kind !== 'purge'
  ) {
    return null;
  }
  if (!nonEmptyWithin(author, FREENET_MAX_AUTHOR_BYTES)) return null;
  if (!nonEmptyWithin(name, FREENET_MAX_NAME_BYTES)) return null;
  if (!nonEmptyWithin(handle, FREENET_MAX_HANDLE_BYTES)) return null;
  if (!nonEmptyWithin(message, FREENET_MAX_MESSAGE_BYTES)) return null;
  if (typeof createdAt !== 'number' || !Number.isInteger(createdAt) || createdAt < 0) {
    return null;
  }
  if (
    !isLowerHex(pubkey) ||
    pubkey.length > FREENET_MAX_PUBKEY_HEX_BYTES ||
    !isLowerHex(sig) ||
    sig.length > FREENET_MAX_SIG_HEX_BYTES
  ) {
    return null;
  }
  const rawParent = raw.parent;
  let parent: string | null = null;
  if (rawParent !== undefined && rawParent !== null && rawParent !== '') {
    if (typeof rawParent !== 'string') return null;
    if (!isCanonicalIdHex(rawParent) || rawParent === id) return null;
    parent = rawParent;
  }
  const replyToCopy =
    raw.reply_to_copy === undefined || raw.reply_to_copy === null
      ? null
      : parseReplyToCopy(raw.reply_to_copy);
  if (raw.reply_to_copy !== undefined && raw.reply_to_copy !== null && replyToCopy === null) {
    return null;
  }
  // v4 optional fields: comments_enabled (only `post` may be true) and extra.
  let commentsEnabled: boolean | undefined;
  if (raw.comments_enabled !== undefined && raw.comments_enabled !== null) {
    if (typeof raw.comments_enabled !== 'boolean') return null;
    if (raw.comments_enabled === true && kind !== 'post') return null;
    commentsEnabled = raw.comments_enabled;
  }
  const parsedExtra = parseExtraField(raw.extra);
  if (!parsedExtra.ok) return null;
  if (kind === 'post') {
    if (parent !== null || replyToCopy !== null) return null;
  } else if (kind === 'reply') {
    // Contract v2: reply_to_copy.id must equal the signed parent id.
    if (parent === null || replyToCopy === null || replyToCopy.id !== parent) {
      return null;
    }
  } else if (kind === 'like') {
    if (parent === null || replyToCopy !== null || message !== 'like') return null;
  } else if (kind === 'delete') {
    if (parent === null || replyToCopy !== null || message !== 'delete') return null;
  } else {
    if (parent === null || replyToCopy !== null || message !== 'purge') return null;
  }
  const parsedRecord: FreenetTimelineRecord = {
    id,
    kind,
    author,
    name,
    handle,
    message,
    created_at: createdAt,
    parent,
    reply_to_copy: replyToCopy,
    pubkey,
    sig,
  };
  if (commentsEnabled !== undefined) parsedRecord.comments_enabled = commentsEnabled;
  if (parsedExtra.extra !== undefined) parsedRecord.extra = parsedExtra.extra;
  return parsedRecord;
}

export type FreenetTimelineStateKind = 'empty' | 'ok' | 'invalid';

export interface FreenetTimelineStateParseResult {
  kind: FreenetTimelineStateKind;
  state: FreenetTimelineState;
}

const EMPTY_STATE = (): FreenetTimelineState => ({
  schema_version: FREENET_TIMELINE_SCHEMA_VERSION,
  records: [],
});

/**
 * Forward-compatible envelope schema check: any positive safe integer is
 * accepted, so a rolled-back / older client can still read a chunk written by
 * a newer generation (`schema_version: 2`, ...) instead of losing every
 * record. Corrupt explicit values (0, negative, fractional, non-number, null)
 * fail closed; an absent field is legacy-compatible and defaults to 1 (mirrors
 * Rust `#[serde(default = "default_schema_version")]`).
 */
function isForwardCompatibleSchemaVersion(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** Parse chunk state/delta bytes fail-closed (mirrors the contract). */
export function parseFreenetTimelineStateDetailed(
  bytes: number[] | Uint8Array | null | undefined,
): FreenetTimelineStateParseResult {
  const size =
    bytes === null || bytes === undefined
      ? 0
      : bytes instanceof Uint8Array
        ? bytes.byteLength
        : bytes.length;
  if (size > FREENET_TIMELINE_MAX_DECOMPRESSED_BYTES) {
    return { kind: 'invalid', state: EMPTY_STATE() };
  }
  // The stored state is `EB2` blocks (`b"EB2"` + brotli JSON blocks; legacy
  // `EB1` single stream is also possible). Browsers cannot decompress brotli
  // here. Callers must decode through the Rust command before parsing.
  if (isEbCompressedState(bytes)) {
    return { kind: 'invalid', state: EMPTY_STATE() };
  }
  const text = decodeBytes(bytes).trim();
  if (text.length === 0) {
    return { kind: 'empty', state: EMPTY_STATE() };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { kind: 'invalid', state: EMPTY_STATE() };
  }
  // A freshly PUT contract can serve `"null"` as its initial state.
  if (parsed === null) {
    return { kind: 'empty', state: EMPTY_STATE() };
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { kind: 'invalid', state: EMPTY_STATE() };
  }
  const raw = parsed as Record<string, unknown>;
  // Absent schema_version is legacy-compatible (defaults to 1); an explicit
  // corrupt value stays fail-closed.
  if (
    raw.schema_version !== undefined &&
    !isForwardCompatibleSchemaVersion(raw.schema_version)
  ) {
    return { kind: 'invalid', state: EMPTY_STATE() };
  }
  if (!Array.isArray(raw.records)) {
    return { kind: 'invalid', state: EMPTY_STATE() };
  }
  const records: FreenetTimelineRecord[] = [];
  const seen = new Set<string>();
  for (const item of raw.records) {
    const record = parseFreenetTimelineRecord(item);
    if (record === null || seen.has(record.id)) {
      return { kind: 'invalid', state: EMPTY_STATE() };
    }
    seen.add(record.id);
    records.push(record);
  }
  return {
    kind: 'ok',
    state: { schema_version: FREENET_TIMELINE_SCHEMA_VERSION, records },
  };
}

/** Parse chunk state bytes (empty on unreadable; use Detailed to distinguish). */
export function parseFreenetTimelineState(
  bytes: number[] | Uint8Array | null | undefined,
): FreenetTimelineState {
  return parseFreenetTimelineStateDetailed(bytes).state;
}

/** Records-only view of chunk state bytes. */
export function parseFreenetState(
  bytes: number[] | Uint8Array | null | undefined,
): FreenetTimelineRecord[] {
  return parseFreenetTimelineState(bytes).records;
}

export interface FreenetBoardStateParseResult {
  kind: FreenetTimelineStateKind;
  state: FreenetBoardState;
}

/** Parse Board state bytes `{chunks:[...]}` (validated against `day`). */
export function parseFreenetBoardStateDetailed(
  bytes: number[] | Uint8Array | null | undefined,
  day?: string,
): FreenetBoardStateParseResult {
  const size =
    bytes === null || bytes === undefined
      ? 0
      : bytes instanceof Uint8Array
        ? bytes.byteLength
        : bytes.length;
  if (size > FREENET_TIMELINE_MAX_DECOMPRESSED_BYTES) {
    return { kind: 'invalid', state: { chunks: [] } };
  }
  if (isEbCompressedState(bytes)) {
    return { kind: 'invalid', state: { chunks: [] } };
  }
  const text = decodeBytes(bytes).trim();
  if (text.length === 0) {
    return { kind: 'empty', state: { chunks: [] } };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { kind: 'invalid', state: { chunks: [] } };
  }
  // Board PUT initial state is `null` (treated as unpublished/empty).
  if (parsed === null) {
    return { kind: 'empty', state: { chunks: [] } };
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { kind: 'invalid', state: { chunks: [] } };
  }
  const raw = parsed as Record<string, unknown>;
  // Board states historically omit schema_version; when present it must be a
  // positive safe integer (a future value is read forward-compatibly).
  if (
    raw.schema_version !== undefined &&
    !isForwardCompatibleSchemaVersion(raw.schema_version)
  ) {
    return { kind: 'invalid', state: { chunks: [] } };
  }
  if (!Array.isArray(raw.chunks)) {
    return { kind: 'invalid', state: { chunks: [] } };
  }
  const chunks: string[] = [];
  const seen = new Set<string>();
  // Order is not constrained (only format/date match + no duplicates).
  for (const item of raw.chunks) {
    if (typeof item !== 'string' || !isValidChunkLabel(item)) {
      return { kind: 'invalid', state: { chunks: [] } };
    }
    if (day !== undefined && item.slice(0, 10) !== day) {
      return { kind: 'invalid', state: { chunks: [] } };
    }
    if (seen.has(item)) {
      return { kind: 'invalid', state: { chunks: [] } };
    }
    seen.add(item);
    chunks.push(item);
  }
  // Board state order is free on read; expose the contract's canonical order
  // `(23-byte time prefix, numeric branch)` so the latest label is last.
  return { kind: 'ok', state: { chunks: sortChunkLabels(chunks) } };
}

/** Legacy v3/v2 wire post parser (person-box mirror + legacy migration). */
export function parseSignedFreenetPost(value: unknown): FreenetPost | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const author = typeof raw.author === 'string' ? raw.author.trim() : '';
  const handle = typeof raw.handle === 'string' ? raw.handle.trim() : '';
  const message = typeof raw.message === 'string' ? raw.message : '';
  const pubkey = typeof raw.pubkey === 'string' ? raw.pubkey.trim() : '';
  const sig = typeof raw.sig === 'string' ? raw.sig.trim() : '';
  const createdAt = raw.created_at;
  const rawParent = raw.parent;
  let parent: string | null = null;
  if (rawParent !== undefined && rawParent !== null && rawParent !== '') {
    if (typeof rawParent !== 'string') return null;
    if (!isCanonicalIdHex(rawParent) || rawParent === id) return null;
    parent = rawParent;
  }
  if (!isCanonicalIdHex(id)) return null;
  if (!nonEmptyWithin(author, FREENET_MAX_AUTHOR_BYTES)) return null;
  if (!nonEmptyWithin(handle, FREENET_MAX_HANDLE_BYTES)) return null;
  if (!nonEmptyWithin(message, FREENET_MAX_MESSAGE_BYTES)) return null;
  if (
    !isLowerHex(pubkey) ||
    pubkey.length > FREENET_MAX_PUBKEY_HEX_BYTES ||
    !isLowerHex(sig) ||
    sig.length > FREENET_MAX_SIG_HEX_BYTES
  ) {
    return null;
  }
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return null;
  return {
    id,
    author,
    handle,
    message,
    created_at: createdAt,
    parent,
    comments_enabled: raw.comments_enabled !== false,
    pubkey,
    sig,
  };
}

/* ------------------------------------------------------------------------ */
/* Pure merging / projection                                                 */
/* ------------------------------------------------------------------------ */

function pushLenPrefixedBytes(out: number[], bytes: readonly number[]): void {
  const len = bytes.length;
  out.push((len >>> 24) & 0xff, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff);
  for (const byte of bytes) out.push(byte);
}

function pushLenPrefixedText(out: number[], text: string): void {
  pushLenPrefixedBytes(out, Array.from(textEncoder.encode(text)));
}

function pushU64Be(out: number[], value: number): void {
  const v = BigInt(Math.max(0, Math.trunc(value)));
  for (let shift = 56; shift >= 0; shift -= 8) {
    out.push(Number((v >> BigInt(shift)) & 0xffn));
  }
}

/** Contract `record_order_key`: signing_payload ‖ lp(pubkey) (content only). */
export function freenetRecordOrderKey(record: FreenetTimelineRecord): number[] {
  const out: number[] = [];
  pushLenPrefixedText(out, record.id);
  pushLenPrefixedText(out, record.kind);
  pushLenPrefixedText(out, record.author);
  pushLenPrefixedText(out, record.name);
  pushLenPrefixedText(out, record.handle);
  pushLenPrefixedText(out, record.message);
  pushU64Be(out, record.created_at);
  pushLenPrefixedText(out, record.parent ?? '');
  const copy = record.reply_to_copy;
  if (copy === null || copy === undefined) {
    out.push(0);
  } else {
    out.push(1);
    pushLenPrefixedText(out, copy.id);
    pushLenPrefixedText(out, copy.author);
    pushLenPrefixedText(out, copy.name);
    pushLenPrefixedText(out, copy.handle);
    pushLenPrefixedText(out, copy.message);
    pushU64Be(out, copy.created_at);
  }
  out.push(
    record.comments_enabled === false
      ? 1
      : record.comments_enabled === true
        ? 2
        : 0,
  );
  if (record.extra !== undefined && record.extra !== null) {
    out.push(1);
    pushLenPrefixedText(out, canonicalJson(record.extra));
  } else {
    out.push(0);
  }
  pushLenPrefixedText(out, record.pubkey);
  return out;
}

/** Contract `record_wins`: same-id candidate replaces current iff key is larger. */
export function freenetRecordWins(
  candidate: FreenetTimelineRecord,
  current: FreenetTimelineRecord,
): boolean {
  const a = freenetRecordOrderKey(candidate);
  const b = freenetRecordOrderKey(current);
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    if (a[i] !== b[i]) return (a[i] as number) > (b[i] as number);
  }
  return a.length > b.length;
}

function recordEquals(
  a: FreenetTimelineRecord,
  b: FreenetTimelineRecord,
): boolean {
  if (
    a.id !== b.id ||
    a.kind !== b.kind ||
    a.author !== b.author ||
    a.name !== b.name ||
    a.handle !== b.handle ||
    a.message !== b.message ||
    a.created_at !== b.created_at ||
    a.parent !== b.parent ||
    a.pubkey !== b.pubkey ||
    a.sig !== b.sig
  ) {
    return false;
  }
  if ((a.comments_enabled ?? null) !== (b.comments_enabled ?? null)) return false;
  if (canonicalJson(a.extra ?? null) !== canonicalJson(b.extra ?? null)) return false;
  const x = a.reply_to_copy;
  const y = b.reply_to_copy;
  if (x === null || y === null) return x === y;
  return (
    x.id === y.id &&
    x.author === y.author &&
    x.name === y.name &&
    x.handle === y.handle &&
    x.message === y.message &&
    x.created_at === y.created_at
  );
}

function compareRecordsNewestFirst(
  a: FreenetTimelineRecord,
  b: FreenetTimelineRecord,
): number {
  if (a.created_at !== b.created_at) return b.created_at - a.created_at;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/** True when `deleteAuthor` may delete a record authored by `targetAuthor`. */
export function freenetDeleteIsAuthorized(
  targetAuthor: string,
  deleteAuthor: string,
): boolean {
  return (
    deleteAuthor === targetAuthor || deleteAuthor === FREENET_OWNER_AUTHOR_ID
  );
}

/** True when `purgeAuthor` may purge a `delete` marker signed by `deleteAuthor`. */
export function freenetPurgeIsAuthorized(
  deleteAuthor: string,
  purgeAuthor: string,
): boolean {
  return freenetDeleteIsAuthorized(deleteAuthor, purgeAuthor);
}

/**
 * Live view of a record list, mirroring the contract's delete + purge pass:
 * - an unauthorized `delete` marker is dropped; an authorized one hides its
 *   target (a `delete` marker is never tombstoned by a delete);
 * - an authorized `purge` hides its target `delete` marker from the view while
 *   the purge record itself stays; the deleted target stays hidden;
 * - an unauthorized `purge` (or one naming an existing non-delete record) is
 *   dropped; a purge whose marker is absent stays pending.
 */
export function effectiveFreenetRecords(
  records: readonly FreenetTimelineRecord[],
): FreenetTimelineRecord[] {
  const byId = new Map<string, FreenetTimelineRecord>();
  for (const record of records) byId.set(record.id, record);
  const dropped = new Set<string>();
  const tombstoned = new Set<string>();
  for (const record of records) {
    if (record.kind !== 'delete' || record.parent === null) continue;
    const target = byId.get(record.parent);
    if (target === undefined) continue;
    if (!freenetDeleteIsAuthorized(target.author, record.author)) {
      dropped.add(record.id);
    } else if (target.kind !== 'delete') {
      tombstoned.add(target.id);
    }
  }
  const purged = new Set<string>();
  for (const record of records) {
    if (record.kind !== 'purge' || record.parent === null) continue;
    if (dropped.has(record.id) || tombstoned.has(record.id)) continue;
    const target = byId.get(record.parent);
    if (target === undefined) continue;
    if (target.kind !== 'delete') {
      dropped.add(record.id);
    } else if (freenetPurgeIsAuthorized(target.author, record.author)) {
      purged.add(target.id);
    } else {
      dropped.add(record.id);
    }
  }
  if (dropped.size === 0 && tombstoned.size === 0 && purged.size === 0) {
    return [...records];
  }
  return records.filter(
    (record) =>
      !dropped.has(record.id) &&
      !tombstoned.has(record.id) &&
      !purged.has(record.id),
  );
}

/** Merge record lists, deduplicating by id; newest first. A valid `delete`
 *  removes its target record entirely (canonical state keeps only markers). */
export function mergeTimelineRecords(
  current: readonly FreenetTimelineRecord[],
  incoming: readonly FreenetTimelineRecord[],
): FreenetTimelineRecord[] {
  const byId = new Map<string, FreenetTimelineRecord>();
  for (const record of current) byId.set(record.id, record);
  for (const record of incoming) {
    const existing = byId.get(record.id);
    if (existing === undefined) {
      byId.set(record.id, record);
    } else if (!recordEquals(existing, record) && freenetRecordWins(record, existing)) {
      // Same id, different mutable metadata: deterministic contract winner.
      byId.set(record.id, record);
    }
  }
  const merged = [...byId.values()];
  return effectiveFreenetRecords(merged).sort(compareRecordsNewestFirst);
}

export const mergeRemoteRecords = mergeTimelineRecords;

/** Wire record → feed post shape (kind is ignored by callers where relevant). */
export function freenetRecordToTimelinePost(
  record: FreenetTimelineRecord,
): TimelinePost {
  return {
    id: record.id,
    authorName: record.name,
    authorHandle: record.handle.startsWith('@')
      ? record.handle
      : `@${record.handle}`,
    authorId: record.author,
    avatar: FREENET_REMOTE_AVATAR,
    message: record.message,
    createdAt: record.created_at,
    ...(record.parent !== null ? { parentId: record.parent } : {}),
    // v4: explicit false disables comments; missing/null keeps the default open.
    commentsEnabled: record.comments_enabled !== false,
    wireHandle: record.handle,
    sig: record.sig,
    pubkey: record.pubkey,
  };
}

/** Legacy wire post → feed post (kept for tests / old adapters). */
export function freenetPostToTimelinePost(post: FreenetPost): TimelinePost {
  return {
    id: post.id,
    authorName: post.handle,
    authorHandle: post.handle.startsWith('@')
      ? post.handle
      : `@${post.handle}`,
    authorId: post.author,
    avatar: FREENET_REMOTE_AVATAR,
    message: post.message,
    createdAt: post.created_at,
    ...(post.parent !== null ? { parentId: post.parent } : {}),
    commentsEnabled: post.comments_enabled !== false,
    wireHandle: post.handle,
    sig: post.sig,
    pubkey: post.pubkey,
  };
}

function postWins(candidate: TimelinePost, current: TimelinePost): boolean {
  if (candidate.createdAt !== current.createdAt) {
    return candidate.createdAt > current.createdAt;
  }
  const fieldsC = [
    candidate.authorId ?? '',
    candidate.message,
    candidate.parentId ?? '',
    candidate.wireHandle ?? candidate.authorHandle,
    candidate.sig ?? '',
    candidate.pubkey ?? '',
  ];
  const fieldsA = [
    current.authorId ?? '',
    current.message,
    current.parentId ?? '',
    current.wireHandle ?? current.authorHandle,
    current.sig ?? '',
    current.pubkey ?? '',
  ];
  for (let i = 0; i < fieldsC.length; i += 1) {
    if (fieldsC[i] !== fieldsA[i]) return (fieldsC[i] as string) > (fieldsA[i] as string);
  }
  return false;
}

/** Union remote posts into the feed list by id, newest first. */
export function mergeRemotePosts(
  base: readonly TimelinePost[],
  remote: readonly TimelinePost[],
): TimelinePost[] {
  const byId = new Map<string, TimelinePost>();
  for (const post of base) byId.set(post.id, post);
  for (const post of remote) {
    const current = byId.get(post.id);
    if (current === undefined || postWins(post, current)) byId.set(post.id, post);
  }
  return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt);
}

export interface MergeFeedOptions {
  selfAuthorId?: string | null;
}

/** Local posts + remote posts unioned by id with local copy winning. */
export function mergeFeedPosts(
  local: readonly TimelinePost[],
  remote: readonly TimelinePost[],
  options: MergeFeedOptions = {},
): TimelinePost[] {
  const selfAuthorId = options.selfAuthorId ?? null;
  const contentKey = (post: TimelinePost): string =>
    `${post.createdAt}\u0000${post.message}`;
  const claimedByAuthor = new Set<string>();
  const localContents = new Set<string>();
  for (const post of local) {
    const content = contentKey(post);
    localContents.add(content);
    if (post.authorId !== undefined) {
      claimedByAuthor.add(`${content}\u0000${post.authorId}`);
    }
  }
  const fresh = remote.filter((post) => {
    const content = contentKey(post);
    if (claimedByAuthor.has(`${content}\u0000${post.authorId}`)) return false;
    return !(selfAuthorId !== null && post.authorId === selfAuthorId && localContents.has(content));
  });
  return mergeTimelinePosts(mergePostsById(local, fresh));
}

/**
 * Like summary from append-only `kind:"like"` records: unique authors count and
 * whether `selfAuthorId` is among them (gold Active button).
 */
export function summarizeRecordLikes(
  records: readonly FreenetTimelineRecord[],
  targetId: string,
  selfAuthorId: string | null,
): { count: number; active: boolean } {
  const authors = new Set<string>();
  for (const record of records) {
    if (record.kind === 'like' && record.parent === targetId && record.author.length > 0) {
      authors.add(record.author);
    }
  }
  return {
    count: authors.size,
    active: selfAuthorId !== null && authors.has(selfAuthorId),
  };
}

export const computeLikeSummary = summarizeRecordLikes;

/** Group reply records by parent id; `reply_to_copy` keeps orphans displayable. */
export function repliesByParent(
  records: readonly FreenetTimelineRecord[],
): Map<string, TimelineComment[]> {
  const byParent = new Map<string, TimelineComment[]>();
  for (const record of records) {
    if (record.kind !== 'reply' || record.parent === null) continue;
    const comment: TimelineComment = {
      id: record.id,
      postId: record.parent,
      author: {
        name: record.name,
        handle: record.handle.startsWith('@') ? record.handle : `@${record.handle}`,
        avatar: FREENET_REMOTE_AVATAR,
      },
      text: record.message,
      createdAt: record.created_at,
      authorId: record.author,
      wireId: record.id,
      sig: record.sig,
      pubkey: record.pubkey,
      ...(record.reply_to_copy !== null
        ? { replyToCopy: record.reply_to_copy }
        : {}),
    };
    const list = byParent.get(record.parent);
    if (list === undefined) byParent.set(record.parent, [comment]);
    else list.push(comment);
  }
  return byParent;
}

/** Merge local replies with remote reply comments, oldest first. */
export function mergeThreadComments(
  localComments: readonly TimelineComment[],
  remoteComments: readonly TimelineComment[],
  options: { postId: string; selfAuthorId?: string | null },
): TimelineComment[] {
  const selfAuthorId = options.selfAuthorId ?? null;
  const result: TimelineComment[] = localComments
    .filter((comment) => comment.postId === options.postId)
    .map((comment) => ({ ...comment }));
  const claimedWireIds = new Set<string>();
  for (const comment of result) {
    if (comment.wireId !== undefined) claimedWireIds.add(comment.wireId);
  }
  for (const remote of remoteComments) {
    if (claimedWireIds.has(remote.id)) continue;
    if (
      selfAuthorId !== null &&
      remote.authorId === selfAuthorId &&
      remote.wireId !== undefined
    ) {
      const echoIndex = result.findIndex(
        (comment) =>
          comment.wireId === undefined &&
          comment.createdAt === remote.createdAt &&
          comment.text === remote.text,
      );
      if (echoIndex !== -1) {
        const local = result[echoIndex] as TimelineComment;
        result[echoIndex] = {
          ...local,
          wireId: remote.id,
          authorId: remote.authorId,
          ...(remote.sig !== undefined ? { sig: remote.sig } : {}),
          ...(remote.pubkey !== undefined ? { pubkey: remote.pubkey } : {}),
        };
        claimedWireIds.add(remote.id);
        continue;
      }
    }
    if (
      result.some(
        (comment) =>
          comment.id === remote.id ||
          (comment.wireId !== undefined && comment.wireId === remote.id),
      )
    ) {
      continue;
    }
    result.push({ ...remote });
  }
  return result.sort((a, b) => a.createdAt - b.createdAt);
}

/* ------------------------------------------------------------------------ */
/* Update payload extraction                                                 */
/* ------------------------------------------------------------------------ */

interface UpdatePayloadBytes {
  delta?: number[] | null;
  state?: number[] | null;
}

export function extractUpdateBytes(
  update: UpdateData,
): { bytes: number[]; kind: 'delta' | 'state' } | null {
  const payload = update.updateData as unknown as UpdatePayloadBytes | null;
  if (update.updateDataType === UpdateDataType.DeltaUpdate) {
    const delta = payload?.delta;
    return delta !== null && delta !== undefined
      ? { bytes: delta, kind: 'delta' }
      : null;
  }
  if (update.updateDataType === UpdateDataType.StateUpdate) {
    const state = payload?.state;
    return state !== null && state !== undefined
      ? { bytes: state, kind: 'state' }
      : null;
  }
  return null;
}

/* ------------------------------------------------------------------------ */
/* Own record ids (profile history source)                                   */
/* ------------------------------------------------------------------------ */

export const OWN_RECORD_IDS_STORAGE_KEY = 'entei.freenet.own-record-ids.v1';

export function readOwnRecordIds(): string[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(OWN_RECORD_IDS_STORAGE_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (typeof item === 'string' && isCanonicalIdHex(item) && !seen.has(item)) {
        seen.add(item);
        ids.push(item);
      }
    }
    return ids;
  } catch {
    return [];
  }
}

/** Remember one signed record id authored by this device (append-only). */
export function recordOwnRecordId(id: string): void {
  if (!isCanonicalIdHex(id)) return;
  try {
    if (typeof localStorage === 'undefined') return;
    const ids = readOwnRecordIds();
    if (ids.includes(id)) return;
    ids.push(id);
    localStorage.setItem(OWN_RECORD_IDS_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // Storage unavailable: history misses this id until the next publish.
  }
}

/* ------------------------------------------------------------------------ */
/* Client types + contract id resolver                                       */
/* ------------------------------------------------------------------------ */

export type FreenetConnection = Pick<
  FreenetWsApi,
  'get' | 'subscribe' | 'update' | 'disconnect'
>;

export type FreenetConnectionFactory = (
  url: string,
  handler: ResponseHandler,
) => FreenetConnection;

interface SocketHolder {
  socket: FreenetConnection | null;
  error?: string;
}

export type FreenetConnectionStatus = 'online' | 'offline';

export interface FreenetPublishOutcome {
  postId: string;
  ok: boolean;
  queued: boolean;
  flushed: boolean;
  ms: number;
  reason?: string;
  saved?: boolean | null;
  /** UTC day label of the target Board (new daily timeline). */
  day?: string;
  /** Target chunk label inside that day's Board. */
  chunk?: string;
}

/** Key for the durable publish queue in localStorage (v3 = new record shape). */
export const FREENET_PENDING_PUBLISHES_KEY = 'entei.freenet.pending-publishes.v3';
export const FREENET_PENDING_PUBLISHES_V1_KEY =
  'entei.freenet.pending-publishes.v1';
export const FREENET_PENDING_PUBLISHES_QUARANTINE_KEY =
  'entei.freenet.pending-publishes.quarantine';

export interface FreenetKeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

/** One queued record and the UTC day whose Board it should be written to. */
export interface PendingPublishEntry {
  record: FreenetTimelineRecord;
  day?: string;
  /** Optional local row id for outbox cancellation (wire id is `record.id`). */
  localId?: string;
}

export interface FreenetPendingStore {
  load(): PendingPublishEntry[];
  save(entries: readonly PendingPublishEntry[]): void;
  clear?(): void;
}

function quarantinePendingRaw(
  storage: FreenetKeyValueStorage,
  raw: string,
  quarantineKey: string = FREENET_PENDING_PUBLISHES_QUARANTINE_KEY,
): void {
  try {
    const existing = storage.getItem(quarantineKey);
    let list: string[] = [];
    if (existing !== null) {
      try {
        const parsed: unknown = JSON.parse(existing);
        list = Array.isArray(parsed)
          ? parsed.filter((item): item is string => typeof item === 'string')
          : [existing];
      } catch {
        list = [existing];
      }
    }
    if (!list.includes(raw)) list.push(raw);
    storage.setItem(quarantineKey, JSON.stringify(list));
  } catch {
    // Storage unavailable/full: best effort.
  }
}

function parsePendingEntry(value: unknown): PendingPublishEntry | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  // Accept either `{record, day}` or a bare record (still valid new shape).
  const recordCandidate = 'record' in raw ? raw.record : value;
  const record = parseFreenetTimelineRecord(recordCandidate);
  if (record === null) return null;
  const day = typeof raw.day === 'string' && isValidDayLabel(raw.day) ? raw.day : undefined;
  const localId =
    typeof raw.localId === 'string' && raw.localId.length > 0 ? raw.localId : undefined;
  return {
    record,
    ...(day !== undefined ? { day } : {}),
    ...(localId !== undefined ? { localId } : {}),
  };
}

function parsePendingArray(
  raw: string,
  storage: FreenetKeyValueStorage,
): { ok: boolean; entries: PendingPublishEntry[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    quarantinePendingRaw(storage, raw);
    return { ok: false, entries: [] };
  }
  if (!Array.isArray(parsed)) {
    quarantinePendingRaw(storage, raw);
    return { ok: false, entries: [] };
  }
  const entries: PendingPublishEntry[] = [];
  for (const item of parsed) {
    const entry = parsePendingEntry(item);
    if (entry !== null) entries.push(entry);
    else {
      try {
        quarantinePendingRaw(storage, JSON.stringify(item));
      } catch {
        quarantinePendingRaw(storage, String(item));
      }
    }
  }
  return { ok: true, entries };
}

/** localStorage-backed pending-publish queue (fail-closed). */
export function createLocalStoragePendingStore(
  storage?: FreenetKeyValueStorage | null,
): FreenetPendingStore | null {
  const resolved =
    storage !== undefined
      ? storage
      : typeof localStorage !== 'undefined'
        ? localStorage
        : null;
  if (resolved === null) return null;
  const removeBrokenKey = (raw: string): void => {
    quarantinePendingRaw(resolved, raw);
    try {
      resolved.removeItem?.(FREENET_PENDING_PUBLISHES_KEY);
    } catch {
      // Storage unavailable: nothing else to clean.
    }
  };
  return {
    load() {
      try {
        const raw = resolved.getItem(FREENET_PENDING_PUBLISHES_KEY);
        if (raw === null) return [];
        const parsed = parsePendingArray(raw, resolved);
        if (!parsed.ok) {
          removeBrokenKey(raw);
          return [];
        }
        return parsed.entries;
      } catch {
        return [];
      }
    },
    save(entries) {
      try {
        const raw = resolved.getItem(FREENET_PENDING_PUBLISHES_KEY);
        if (raw !== null) {
          let validArray = false;
          try {
            validArray = Array.isArray(JSON.parse(raw));
          } catch {
            validArray = false;
          }
          if (!validArray) removeBrokenKey(raw);
        }
        resolved.setItem(FREENET_PENDING_PUBLISHES_KEY, JSON.stringify(entries));
      } catch {
        // Storage unavailable/full: memory only.
      }
    },
    clear() {
      try {
        resolved.removeItem?.(FREENET_PENDING_PUBLISHES_KEY);
      } catch {
        // Storage unavailable: nothing else to clean.
      }
    },
  };
}

export function readPendingFreenetPublishes(
  store: FreenetPendingStore | null = createLocalStoragePendingStore(),
): PendingPublishEntry[] {
  return store === null ? [] : store.load();
}

export function enqueuePendingFreenetRecord(
  record: FreenetTimelineRecord,
  day?: string,
  store: FreenetPendingStore | null = createLocalStoragePendingStore(),
): boolean {
  if (store === null) return false;
  try {
    const pending = store.load();
    if (pending.some((item) => item.record.id === record.id)) return true;
    const entry: PendingPublishEntry =
      day !== undefined && isValidDayLabel(day) ? { record, day } : { record };
    store.save([...pending, entry]);
    return true;
  } catch {
    return false;
  }
}

/** Back-compat name for callers queueing a signed record. */
export function enqueuePendingFreenetPost(
  record: FreenetTimelineRecord,
  day?: string,
  store: FreenetPendingStore | null = createLocalStoragePendingStore(),
): boolean {
  return enqueuePendingFreenetRecord(record, day, store);
}

/**
 * Tauri command names for the Board/chunk contract instance ids + hosting.
 * Kept in ONE place: src-tauri owns the actual derivations (JS has no blake3).
 *
 * TODO(src-tauri): align these command names/args with the Board/chunk IPC
 * when it lands. Every call is fail-soft (null / ignored), so an older binary
 * simply stays offline for the P2P feed without crashing.
 */
export const FREENET_TIMELINE_COMMANDS = {
  boardContractId: 'freenet_timeline_board_contract_id',
  chunkContractId: 'freenet_timeline_chunk_contract_id',
  boardContractPut: 'freenet_timeline_board_contract_put',
  chunkContractPut: 'freenet_timeline_contract_put',
  decodeState: 'freenet_timeline_state_decode',
  decodeBoardState: 'freenet_timeline_board_state_decode',
  decodeRetiredState: 'freenet_retired_timeline_state_records',
  retiredContractIds: 'freenet_retired_timeline_contract_ids',
  recordValid: 'freenet_timeline_record_is_valid',
  deltaEncode: 'freenet_timeline_delta_encode',
  boardAppendChunks: 'freenet_timeline_board_append_chunks',
  retiredIdsForLabels: 'freenet_timeline_retired_ids_for_labels',
} as const;

/**
 * Decode EB2 (`b"EB2"` + brotli blocks) / legacy EB1 (`b"EB1"` + brotli JSON)
 * contract state bytes through Rust, because browsers have no brotli decoder.
 * Returns the canonical JSON text, or `null` when the command is unavailable
 * (fail-soft: legacy raw JSON still parses; an undecodable compressed state is
 * treated as invalid, never as empty).
 *
 * Aligned with src-tauri `freenet_timeline_state_decode(state: Vec<u8>) ->
 * Result<String, String>` (returns decoded JSON for EB2 + EB1 + legacy JSON).
 * Accepts a string JSON reply, a UTF-8 byte array, or a parsed JSON value.
 */
function normalizeDecodedStateReply(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.length > 0) return raw;
  if (Array.isArray(raw)) return textDecoder.decode(Uint8Array.from(raw as number[]));
  if (raw instanceof Uint8Array) return textDecoder.decode(raw);
  if (raw !== null && typeof raw === 'object') return JSON.stringify(raw);
  return null;
}

/**
 * Decode EB2/EB1 chunk state bytes through `freenet_timeline_state_decode`.
 * Returns decoded JSON text, or `null` when unavailable (fail-soft).
 */
export async function decodeFreenetTimelineStateBytes(
  bytes: number[] | Uint8Array,
): Promise<string | null> {
  if (!isTauri()) return null;
  try {
    const raw = await invoke<unknown>(FREENET_TIMELINE_COMMANDS.decodeState, {
      state: Array.from(bytes),
    });
    return normalizeDecodedStateReply(raw);
  } catch {
    return null;
  }
}

/**
 * Normalize an IPC reply carrying raw delta bytes (number[] / Uint8Array).
 * Returns `null` when the reply is unusable.
 */
function normalizeDeltaBytesReply(raw: unknown): number[] | null {
  if (Array.isArray(raw)) return raw as number[];
  if (raw instanceof Uint8Array) return Array.from(raw);
  return null;
}

/**
 * Encode timeline chunk records as an `EB2` delta payload (`b"EB2"` + brotli
 * q5 blocks, compressed in parallel on all cores by the native Rust plugin).
 * The contract decompresses the blocks only to validate them and appends them
 * verbatim, so it never compresses. Returns `null` when unavailable (then the
 * caller falls back to a legacy plain-JSON delta, which the contract still
 * accepts as a raw block).
 */
export async function encodeFreenetTimelineDeltaBytes(
  records: readonly FreenetTimelineRecord[],
): Promise<number[] | null> {
  if (!isTauri()) return null;
  try {
    const raw = await invoke<unknown>(FREENET_TIMELINE_COMMANDS.deltaEncode, {
      records,
    });
    return normalizeDeltaBytesReply(raw);
  } catch {
    return null;
  }
}

/**
 * Decode EB1 Board state bytes through `freenet_timeline_board_state_decode`.
 * Board state `{chunks}` is a different envelope from chunk `{records}` and
 * must NOT go through the chunk decoder (which validates the records format).
 */
export async function decodeFreenetBoardStateBytes(
  bytes: number[] | Uint8Array,
): Promise<string | null> {
  if (!isTauri()) return null;
  try {
    const raw = await invoke<unknown>(FREENET_TIMELINE_COMMANDS.decodeBoardState, {
      state: Array.from(bytes),
    });
    return normalizeDecodedStateReply(raw);
  } catch {
    return null;
  }
}

/**
 * Every RETIRED timeline contract instance id, read from Rust (single source
 * of truth: the web layer keeps NO hardcoded retired list, so a rotation only
 * appends its new retired id to `RETIRED_TIMELINE_CONTRACT_IDS` and the
 * migration covers it automatically). Failed/unavailable command → `[]`.
 */
export async function fetchRetiredTimelineContractIds(): Promise<string[]> {
  if (!isTauri()) return [];
  try {
    const raw = await invoke<unknown>(FREENET_TIMELINE_COMMANDS.retiredContractIds);
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (item): item is string => typeof item === 'string' && item.length > 0,
    );
  } catch {
    return [];
  }
}

export interface RetiredTimelineIdsResult {
  ids: string[];
  /** False when the Rust command failed / returned an unexpected shape. */
  ok: boolean;
}

/**
 * Derive the retired chunk instance ids for a set of chunk labels through
 * `freenet_timeline_retired_ids_for_labels` and REPORT whether the command
 * succeeded (fail-closed distinction: an invoke failure must not look like a
 * "no retired ids" answer).
 */
export async function resolveRetiredTimelineContractIdsForLabels(
  labels: readonly string[],
): Promise<RetiredTimelineIdsResult> {
  if (!isTauri()) return { ids: [], ok: true };
  if (labels.length === 0) return { ids: [], ok: true };
  try {
    const raw = await invoke<unknown>(FREENET_TIMELINE_COMMANDS.retiredIdsForLabels, {
      labels: [...labels],
    });
    if (!Array.isArray(raw)) return { ids: [], ok: false };
    const ids = raw.filter(
      (item): item is string => typeof item === 'string' && item.length > 0,
    );
    return { ids, ok: true };
  } catch (error) {
    trace('home', 'freenet_retired_ids_for_labels_failed', {
      labels: labels.length,
      reason: freenetErrorReason(error),
    });
    return { ids: [], ok: false };
  }
}

/**
 * Derive the retired chunk instance ids for a set of chunk labels through
 * `freenet_timeline_retired_ids_for_labels` (single source: Rust's retired
 * code-hash list). Invalid labels are ignored fail-closed by Rust.
 *
 * Returns only the ids (empty on failure); migration uses
 * `resolveRetiredTimelineContractIdsForLabels` so an invoke failure surfaces
 * as `dynamicIdsUnavailable`.
 */
export async function fetchRetiredTimelineContractIdsForLabels(
  labels: readonly string[],
): Promise<string[]> {
  return (await resolveRetiredTimelineContractIdsForLabels(labels)).ids;
}

/**
 * Lenient decode of a RETIRED timeline contract's stored state to
 * `{schema_version: 1, records: [...]}` JSON text. Unlike
 * `decodeFreenetTimelineStateBytes` (current fail-closed rules) this accepts a
 * retired generation's records (old signing domain / id derivation) and KEEPS
 * delete+purge markers. `null` when unavailable (fail-closed).
 */
export async function decodeRetiredTimelineStateBytes(
  bytes: readonly number[],
): Promise<string | null> {
  if (!isTauri()) return null;
  try {
    const raw = await invoke<unknown>(FREENET_TIMELINE_COMMANDS.decodeRetiredState, {
      state: Array.from(bytes),
    });
    return normalizeDecodedStateReply(raw);
  } catch {
    return null;
  }
}

/**
 * Whether one record is valid under the CURRENT contract rules (shape,
 * canonical id, author derivation, current signing domain): the single
 * authority for the migration's "republish verbatim" test.
 */
export async function verifyFreenetTimelineRecord(
  record: FreenetTimelineRecord,
): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const raw = await invoke<unknown>(FREENET_TIMELINE_COMMANDS.recordValid, {
      record,
    });
    return raw === true;
  } catch {
    return false;
  }
}

/** Injectable resolution of Board/chunk contract instance ids. */
export interface TimelineContractResolver {
  boardContractId(day: string): Promise<string | null>;
  chunkContractId(label: string): Promise<string | null>;
  /**
   * Host/PUT the Board instance before any update uses it. MUST be awaited
   * before the first update (PUT can take seconds; an update before the code
   * is present fails with `originator missing contract code`). Returning
   * `false` aborts the write (fail-soft); `void`/`undefined` is treated as
   * success for older test doubles.
   */
  requestBoardPut?: (
    day: string,
  ) => Promise<boolean | void> | boolean | void;
  /** Host/PUT the chunk instance before any update uses it (awaited). */
  requestChunkPut?: (
    label: string,
  ) => Promise<boolean | void> | boolean | void;
  /**
   * Board delta append (set-union CRDT) via `freenet_timeline_board_append_chunks`.
   * Returns `false` on failure; `void`/`true` means the node accepted it.
   */
  appendBoardChunks?: (
    day: string,
    labels: readonly string[],
  ) => Promise<boolean | void> | boolean | void;
}

const defaultContractResolver: TimelineContractResolver = {
  async boardContractId(day) {
    if (!isTauri()) return null;
    try {
      const raw = await invoke<string>(FREENET_TIMELINE_COMMANDS.boardContractId, {
        date: day,
      });
      return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
    } catch {
      return null;
    }
  },
  async chunkContractId(label) {
    if (!isTauri()) return null;
    try {
      const raw = await invoke<string>(FREENET_TIMELINE_COMMANDS.chunkContractId, {
        label,
      });
      return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
    } catch {
      return null;
    }
  },
  async requestBoardPut(day) {
    return invokeContractPut(
      FREENET_TIMELINE_COMMANDS.boardContractPut,
      { date: day },
    );
  },
  async requestChunkPut(label) {
    return invokeContractPut(
      FREENET_TIMELINE_COMMANDS.chunkContractPut,
      { label },
    );
  },
  async appendBoardChunks(day, labels) {
    return invokeContractPut(FREENET_TIMELINE_COMMANDS.boardAppendChunks, {
      date: day,
      chunks: [...labels],
    });
  },
};

/** Await one PUT command and interpret its `{ok, error}` reply fail-soft. */
async function invokeContractPut(
  command: string,
  args: Record<string, unknown>,
): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const raw = await invoke<unknown>(command, args);
    if (raw !== null && typeof raw === 'object' && 'ok' in raw) {
      const ok = (raw as { ok?: unknown }).ok;
      if (ok === true) return true;
      const reason = (raw as { error?: unknown }).error;
      trace('home', 'freenet_contract_put', {
        ok: false,
        command,
        ...(typeof reason === 'string' && reason.length > 0
          ? { reason: reason.slice(0, 200) }
          : {}),
      });
      return false;
    }
    return true;
  } catch (error) {
    trace('home', 'freenet_contract_put', {
      ok: false,
      command,
      reason: freenetErrorReason(error),
    });
    return false;
  }
}

/** True when an update rejection is the structured chunk capacity overflow. */
export function isChunkCapError(error: unknown): boolean {
  return freenetErrorReason(error).includes('CHUNK_CAPACITY_EXCEEDED');
}

/** True when a GET rejection means the contract is not (yet) hosted. */
export function isContractMissingError(error: unknown): boolean {
  const reason = freenetErrorReason(error);
  // The ring not being ready is transport-level, never "contract missing": a
  // peer-less node returns EmptyRing / "peer has not joined the network yet"
  // even when the contract exists on the network.
  if (/EmptyRing|PeerNotJoined|peer has not joined/i.test(reason)) {
    return false;
  }
  return /not found|unknown contract|no such contract|not hosted|does not exist/i.test(
    reason,
  );
}

/* ------------------------------------------------------------------------ */
/* Signing / publish helper contracts (pure deps)                            */
/* ------------------------------------------------------------------------ */

export interface TimelinePublishIdentity {
  unlocked: boolean;
  authorId: string | null;
}

export interface SignTimelineRecordInput {
  kind: FreenetRecordKind;
  created_at: number;
  name: string;
  handle: string;
  message: string;
  parent?: string | null;
  reply_to_copy?: FreenetReplyToCopy | null;
  expectedAuthorId?: string;
  commentsEnabled?: boolean;
  extra?: Record<string, unknown> | null;
}

export interface FreenetPublishRecordResult {
  published: boolean;
  queued: boolean;
  reason?: string;
  saved?: boolean | null;
  day?: string;
  chunk?: string;
}

type PublishCallableResult = boolean | FreenetPublishRecordResult;

function interpretPublishResult(value: PublishCallableResult): {
  published: boolean;
  queued: boolean;
  reason?: string;
} {
  if (typeof value === 'boolean') {
    return value
      ? { published: true, queued: false }
      : { published: false, queued: false, reason: 'publish-failed' };
  }
  const published = value.published === true;
  const queued = value.queued === true;
  if (value.reason !== undefined) {
    return { published, queued, reason: value.reason };
  }
  return published
    ? { published, queued }
    : queued
      ? { published, queued, reason: 'queued' }
      : { published, queued, reason: 'publish-failed' };
}

export interface PublishTimelinePostInput {
  message: string;
  name: string;
  handle: string;
  createdAt: number;
  localId?: string;
  commentsEnabled?: boolean;
  extra?: Record<string, unknown> | null;
}

export interface PublishTimelinePostDeps {
  client: Pick<FreenetTimelineClient, 'publishRecord'> | null;
  fetchStatus: () => Promise<TimelinePublishIdentity | null>;
  signRecord: (input: SignTimelineRecordInput) => Promise<FreenetTimelineRecord | null>;
  queueRecord?: (entry: PendingPublishEntry) => boolean;
}

export interface PublishTimelinePostResult {
  record: FreenetTimelineRecord | null;
  published: boolean;
  queued?: boolean;
  reason?: string;
}

/** Sign and publish one top-level post to its created_at UTC day Board. */
export async function publishTimelinePost(
  input: PublishTimelinePostInput,
  deps: PublishTimelinePostDeps,
): Promise<PublishTimelinePostResult> {
  const message = input.message.trim();
  if (message.length === 0) {
    return { record: null, published: false, reason: 'empty' };
  }
  const status = await deps.fetchStatus();
  if (status === null || !status.unlocked || status.authorId === null) {
    return { record: null, published: false, reason: 'no-identity' };
  }
  let signed: FreenetTimelineRecord | null = null;
  try {
    signed = await deps.signRecord({
      kind: 'post',
      created_at: input.createdAt,
      name: input.name,
      handle: input.handle,
      message,
      parent: null,
      reply_to_copy: null,
      expectedAuthorId: status.authorId,
      ...(input.commentsEnabled !== undefined
        ? { commentsEnabled: input.commentsEnabled }
        : {}),
      ...(input.extra !== undefined && input.extra !== null
        ? { extra: input.extra }
        : {}),
    });
  } catch {
    signed = null;
  }
  if (signed === null) {
    return { record: null, published: false, reason: 'sign-failed' };
  }
  const day = utcDayLabel(signed.created_at);
  if (deps.client === null) {
    const queued =
      deps.queueRecord?.({
        record: signed,
        day,
        ...(input.localId !== undefined ? { localId: input.localId } : {}),
      }) ?? false;
    return queued
      ? { record: signed, published: false, queued: true, reason: 'queued' }
      : { record: signed, published: false, reason: 'offline' };
  }
  let outcome: { published: boolean; queued: boolean; reason?: string };
  try {
    outcome = interpretPublishResult(
      await deps.client.publishRecord(signed, day, input.localId),
    );
  } catch {
    outcome = { published: false, queued: false, reason: 'publish-failed' };
  }
  if (outcome.published) {
    return { record: signed, published: true, queued: false };
  }
  return {
    record: signed,
    published: false,
    queued: outcome.queued === true,
    ...(outcome.queued === true
      ? { reason: 'queued' }
      : { reason: outcome.reason ?? 'publish-failed' }),
  };
}

export interface PublishTimelineReplyInput {
  parentCanonicalId: string;
  replyToCopy: FreenetReplyToCopy;
  message: string;
  name: string;
  handle: string;
  createdAt: number;
  localId?: string;
}

export interface PublishTimelineReplyDeps {
  client: Pick<FreenetTimelineClient, 'publishRecord'> | null;
  fetchStatus: () => Promise<TimelinePublishIdentity | null>;
  signRecord: (input: SignTimelineRecordInput) => Promise<FreenetTimelineRecord | null>;
  queueRecord?: (entry: PendingPublishEntry) => boolean;
}

export interface PublishTimelineReplyResult {
  signed: FreenetTimelineRecord | null;
  published: boolean;
  queued?: boolean;
  reason?: string;
}

/** Sign and publish one reply record (with inline `reply_to_copy`). */
export async function publishTimelineReply(
  input: PublishTimelineReplyInput,
  deps: PublishTimelineReplyDeps,
): Promise<PublishTimelineReplyResult> {
  if (!isCanonicalIdHex(input.parentCanonicalId)) {
    return { signed: null, published: false, reason: 'invalid-parent' };
  }
  if (input.replyToCopy.id !== input.parentCanonicalId) {
    return { signed: null, published: false, reason: 'invalid-parent' };
  }
  const message = input.message.trim();
  if (message.length === 0) {
    return { signed: null, published: false, reason: 'empty' };
  }
  const status = await deps.fetchStatus();
  if (status === null || !status.unlocked || status.authorId === null) {
    return { signed: null, published: false, reason: 'no-identity' };
  }
  let signed: FreenetTimelineRecord | null = null;
  try {
    signed = await deps.signRecord({
      kind: 'reply',
      created_at: input.createdAt,
      name: input.name,
      handle: input.handle,
      message,
      parent: input.parentCanonicalId,
      reply_to_copy: input.replyToCopy,
      expectedAuthorId: status.authorId,
    });
  } catch {
    signed = null;
  }
  if (signed === null) {
    return { signed: null, published: false, reason: 'sign-failed' };
  }
  const day = utcDayLabel(input.replyToCopy.created_at);
  if (deps.client === null) {
    const queued =
      deps.queueRecord?.({
        record: signed,
        day,
        ...(input.localId !== undefined ? { localId: input.localId } : {}),
      }) ?? false;
    return queued
      ? { signed, published: false, queued: true, reason: 'queued' }
      : { signed, published: false, reason: 'offline' };
  }
  let outcome: { published: boolean; queued: boolean; reason?: string };
  try {
    outcome = interpretPublishResult(
      await deps.client.publishRecord(signed, day, input.localId),
    );
  } catch {
    outcome = { published: false, queued: false, reason: 'publish-failed' };
  }
  if (outcome.published) return { signed, published: true, queued: false };
  return {
    signed,
    published: false,
    queued: outcome.queued === true,
    ...(outcome.queued === true
      ? { reason: 'queued' }
      : { reason: outcome.reason ?? 'publish-failed' }),
  };
}

export interface PublishTimelineLikeInput {
  targetId: string;
  targetCreatedAt?: number;
  name: string;
  handle: string;
  createdAt: number;
  localId?: string;
}

export interface PublishTimelineLikeDeps {
  client: Pick<FreenetTimelineClient, 'publishRecord'> | null;
  fetchStatus: () => Promise<TimelinePublishIdentity | null>;
  signRecord: (input: SignTimelineRecordInput) => Promise<FreenetTimelineRecord | null>;
  queueRecord?: (entry: PendingPublishEntry) => boolean;
}

export interface PublishTimelineLikeResult {
  record: FreenetTimelineRecord | null;
  published: boolean;
  queued?: boolean;
  reason?: string;
}

/** Sign and append one `like` record for `targetId`. */
export async function publishTimelineLike(
  input: PublishTimelineLikeInput,
  deps: PublishTimelineLikeDeps,
): Promise<PublishTimelineLikeResult> {
  if (!isCanonicalIdHex(input.targetId)) {
    return { record: null, published: false, reason: 'invalid-id' };
  }
  const status = await deps.fetchStatus();
  if (status === null || !status.unlocked || status.authorId === null) {
    return { record: null, published: false, reason: 'no-identity' };
  }
  let signed: FreenetTimelineRecord | null = null;
  try {
    signed = await deps.signRecord({
      kind: 'like',
      created_at: input.createdAt,
      name: input.name,
      handle: input.handle,
      message: 'like',
      parent: input.targetId,
      reply_to_copy: null,
      expectedAuthorId: status.authorId,
    });
  } catch {
    signed = null;
  }
  if (signed === null) {
    return { record: null, published: false, reason: 'sign-failed' };
  }
  const day =
    input.targetCreatedAt !== undefined
      ? utcDayLabel(input.targetCreatedAt)
      : utcDayLabel(input.createdAt);
  if (deps.client === null) {
    const queued =
      deps.queueRecord?.({
        record: signed,
        day,
        ...(input.localId !== undefined ? { localId: input.localId } : {}),
      }) ?? false;
    return queued
      ? { record: signed, published: false, queued: true, reason: 'queued' }
      : { record: signed, published: false, reason: 'offline' };
  }
  let outcome: { published: boolean; queued: boolean; reason?: string };
  try {
    outcome = interpretPublishResult(
      await deps.client.publishRecord(signed, day, input.localId),
    );
  } catch {
    outcome = { published: false, queued: false, reason: 'publish-failed' };
  }
  if (outcome.published) return { record: signed, published: true, queued: false };
  return {
    record: signed,
    published: false,
    queued: outcome.queued === true,
    ...(outcome.queued === true
      ? { reason: 'queued' }
      : { reason: outcome.reason ?? 'publish-failed' }),
  };
}

export interface PublishTimelineDeleteInput {
  targetId: string;
  targetCreatedAt?: number;
  name: string;
  handle: string;
  createdAt: number;
  localId?: string;
}

export interface PublishTimelineDeleteDeps {
  client: Pick<FreenetTimelineClient, 'publishRecord'> | null;
  fetchStatus: () => Promise<TimelinePublishIdentity | null>;
  signRecord: (input: SignTimelineRecordInput) => Promise<FreenetTimelineRecord | null>;
  queueRecord?: (entry: PendingPublishEntry) => boolean;
}

export interface PublishTimelineDeleteResult {
  record: FreenetTimelineRecord | null;
  published: boolean;
  queued?: boolean;
  reason?: string;
}

/** Sign and append one `delete` marker for `targetId`. */
export async function publishTimelineDelete(
  input: PublishTimelineDeleteInput,
  deps: PublishTimelineDeleteDeps,
): Promise<PublishTimelineDeleteResult> {
  if (!isCanonicalIdHex(input.targetId)) {
    return { record: null, published: false, reason: 'invalid-id' };
  }
  const status = await deps.fetchStatus();
  if (status === null || !status.unlocked || status.authorId === null) {
    return { record: null, published: false, reason: 'no-identity' };
  }
  let signed: FreenetTimelineRecord | null = null;
  try {
    signed = await deps.signRecord({
      kind: 'delete',
      created_at: input.createdAt,
      name: input.name,
      handle: input.handle,
      message: 'delete',
      parent: input.targetId,
      reply_to_copy: null,
      expectedAuthorId: status.authorId,
    });
  } catch {
    signed = null;
  }
  if (signed === null) {
    return { record: null, published: false, reason: 'sign-failed' };
  }
  const day =
    input.targetCreatedAt !== undefined
      ? utcDayLabel(input.targetCreatedAt)
      : utcDayLabel(input.createdAt);
  if (deps.client === null) {
    const queued =
      deps.queueRecord?.({
        record: signed,
        day,
        ...(input.localId !== undefined ? { localId: input.localId } : {}),
      }) ?? false;
    return queued
      ? { record: signed, published: false, queued: true, reason: 'queued' }
      : { record: signed, published: false, reason: 'offline' };
  }
  let outcome: { published: boolean; queued: boolean; reason?: string };
  try {
    outcome = interpretPublishResult(
      await deps.client.publishRecord(signed, day, input.localId),
    );
  } catch {
    outcome = { published: false, queued: false, reason: 'publish-failed' };
  }
  if (outcome.published) return { record: signed, published: true, queued: false };
  return {
    record: signed,
    published: false,
    queued: outcome.queued === true,
    ...(outcome.queued === true
      ? { reason: 'queued' }
      : { reason: outcome.reason ?? 'publish-failed' }),
  };
}

/** Short alias requested by the client API (`publishDelete(id)`). */
export const publishDelete = publishTimelineDelete;

export interface PublishTimelinePurgeInput {
  /** Id of the `delete` marker to purge. */
  deleteRecordId: string;
  /** UTC day (`YYYY-MM-DD`) of the chunk that holds the marker (required). */
  day: string;
  name: string;
  handle: string;
  createdAt: number;
  localId?: string;
}

export interface PublishTimelinePurgeDeps {
  client: Pick<FreenetTimelineClient, 'publishRecord'> | null;
  fetchStatus: () => Promise<TimelinePublishIdentity | null>;
  signRecord: (input: SignTimelineRecordInput) => Promise<FreenetTimelineRecord | null>;
  queueRecord?: (entry: PendingPublishEntry) => boolean;
}

export interface PublishTimelinePurgeResult {
  record: FreenetTimelineRecord | null;
  published: boolean;
  queued?: boolean;
  reason?: string;
}

/**
 * Owner-only helper: sign and append one `purge` record for the `delete`
 * marker `deleteRecordId`, removing the marker from every device's live view.
 * Refuses when the unlocked identity is not the embedded owner identity.
 */
export async function publishTimelinePurge(
  input: PublishTimelinePurgeInput,
  deps: PublishTimelinePurgeDeps,
): Promise<PublishTimelinePurgeResult> {
  if (!isCanonicalIdHex(input.deleteRecordId)) {
    return { record: null, published: false, reason: 'invalid-id' };
  }
  const status = await deps.fetchStatus();
  if (status === null || !status.unlocked || status.authorId === null) {
    return { record: null, published: false, reason: 'no-identity' };
  }
  if (status.authorId !== FREENET_OWNER_AUTHOR_ID) {
    return { record: null, published: false, reason: 'not-owner' };
  }
  let signed: FreenetTimelineRecord | null = null;
  try {
    signed = await deps.signRecord({
      kind: 'purge',
      created_at: input.createdAt,
      name: input.name,
      handle: input.handle,
      message: 'purge',
      parent: input.deleteRecordId,
      reply_to_copy: null,
      expectedAuthorId: status.authorId,
    });
  } catch {
    signed = null;
  }
  if (signed === null) {
    return { record: null, published: false, reason: 'sign-failed' };
  }
  // The purge must land in the chunk that holds the delete marker — guessing
  // today's day would leave an older marker pending forever.
  const day = input.day;
  if (day === undefined || !isValidDayLabel(day)) {
    return { record: null, published: false, reason: 'missing-day' };
  }
  if (deps.client === null) {
    const queued =
      deps.queueRecord?.({
        record: signed,
        day,
        ...(input.localId !== undefined ? { localId: input.localId } : {}),
      }) ?? false;
    return queued
      ? { record: signed, published: false, queued: true, reason: 'queued' }
      : { record: signed, published: false, reason: 'offline' };
  }
  let outcome: { published: boolean; queued: boolean; reason?: string };
  try {
    outcome = interpretPublishResult(
      await deps.client.publishRecord(signed, day, input.localId),
    );
  } catch {
    outcome = { published: false, queued: false, reason: 'publish-failed' };
  }
  if (outcome.published) return { record: signed, published: true, queued: false };
  return {
    record: signed,
    published: false,
    queued: outcome.queued === true,
    ...(outcome.queued === true
      ? { reason: 'queued' }
      : { reason: outcome.reason ?? 'publish-failed' }),
  };
}

/* ------------------------------------------------------------------------ */
/* Client                                                                    */
/* ------------------------------------------------------------------------ */

export type FreenetPostsListener = (
  records: readonly FreenetTimelineRecord[],
) => void;

export interface FreenetTimelineClientOptions {
  url?: string;
  createConnection?: FreenetConnectionFactory;
  onStatus?: (status: FreenetConnectionStatus) => void;
  pendingStore?: FreenetPendingStore | null;
  onPublish?: (outcome: FreenetPublishOutcome) => void;
  /** Contract id resolver (Board/chunk); tests inject a fake. */
  resolveContracts?: TimelineContractResolver;
  /** How many UTC days (today + previous) are read and merged. Default 7. */
  recentDays?: number;
  /** Clock injection for tests. */
  now?: () => number;
  /** Chunk EB1 state decoder override (tests); defaults to the Rust IPC command. */
  decodeStateBytes?: (bytes: number[] | Uint8Array) => Promise<string | null>;
  /** Board EB1 state decoder override (tests); defaults to its own Rust command. */
  decodeBoardStateBytes?: (
    bytes: number[] | Uint8Array,
  ) => Promise<string | null>;
  /**
   * Chunk delta encoder override (tests); defaults to the Rust IPC command
   * (`freenet_timeline_delta_encode`). `null` falls back to a legacy plain-JSON
   * delta.
   */
  encodeDeltaBytes?: (
    records: readonly FreenetTimelineRecord[],
  ) => Promise<number[] | Uint8Array | null>;
  /** Per-contract GET timeout (ms); defaults to `FREENET_TIMELINE_GET_TIMEOUT_MS`. */
  getTimeoutMs?: number;
}

const defaultConnectionFactory: FreenetConnectionFactory = (url, handler) =>
  new FreenetWsApi(new URL(url), handler, '');

const OUTBOX_MAX_ATTEMPTS = 8;
const OUTBOX_BACKOFF_BASE_MS = 5_000;
const OUTBOX_BACKOFF_MAX_MS = 5 * 60_000;

interface TimelineOutboxRow {
  recordId: string;
  wireId: string | null;
  kind: string;
  authorId: string;
  targetDay: string;
  payloadJson: string;
  state: 'pending' | 'sent' | 'stored' | 'failed_permanent';
  attempts: number;
  lastError: string | null;
  nextRetryAt: number;
  createdAt: number;
}

function outboxBackoffMs(attempts: number): number {
  const index = Math.max(0, attempts - 1);
  return Math.min(OUTBOX_BACKOFF_BASE_MS * 2 ** Math.min(index, 12), OUTBOX_BACKOFF_MAX_MS);
}

function isPermanentPublishFailure(reason: string): boolean {
  return /invalid|malformed|unauthorized|not authorized|not-a-|missing-day|bad-record|payload/i.test(
    reason,
  );
}

function keyBytesToHex(key: unknown): string | null {
  if (key === null || key === undefined) return null;
  try {
    const raw = (key as { bytes?: () => unknown }).bytes?.();
    if (raw === null || raw === undefined) return null;
    const bytes = Array.from(raw as Iterable<number>);
    return bytes.map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

export class FreenetTimelineClient {
  private readonly url: string;
  private readonly createConnection: FreenetConnectionFactory;
  private readonly resolveContracts: TimelineContractResolver;
  private readonly recentDays: number;
  private readonly now: () => number;
  private readonly decodeStateBytes: (
    bytes: number[] | Uint8Array,
  ) => Promise<string | null>;
  private readonly decodeBoardStateBytes: (
    bytes: number[] | Uint8Array,
  ) => Promise<string | null>;
  private readonly encodeDeltaBytes: (
    records: readonly FreenetTimelineRecord[],
  ) => Promise<number[] | Uint8Array | null>;
  private readonly onStatus: ((status: FreenetConnectionStatus) => void) | null;
  private readonly pendingStore: FreenetPendingStore | null;
  private readonly onPublish: ((outcome: FreenetPublishOutcome) => void) | null;
  private readonly getTimeoutMs: number;
  /** Shared in-flight full-window read so concurrent callers never double-GET. */
  private recentReadInFlight: Promise<{
    kind: 'ok' | 'empty' | 'invalid' | 'error';
    state: FreenetTimelineState;
  }> | null = null;
  private pendingPublishes: PendingPublishEntry[] = [];
  private api: FreenetConnection | null = null;
  private pendingSocket: FreenetConnection | null = null;
  /** Whether a contract key is usable (connection is open). */
  private connected = false;
  private settleOpen: ((opened: boolean) => void) | null = null;
  private connectPromise: Promise<boolean> | null = null;
  private subscribing: Promise<boolean> | null = null;
  private subscribeQueue: Promise<unknown> = Promise.resolve();
  /** In-flight GET per contract key (dedupes retries after a timeout). */
  private readonly inFlightGets = new Map<string, Promise<{ state: number[] }>>();
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private wakeListeners: Array<() => void> = [];
  private attempt = 0;
  private subscribed = false;
  private status: FreenetConnectionStatus | null = null;
  private listener: FreenetPostsListener | null = null;
  private disposed = false;
  /** record id → { day, chunk label } learned by reading/publishing. */
  private readonly recordChunk = new Map<string, { day: string; label: string }>();
  /** Accumulated records per UTC day (retains previous data on read failures). */
  private readonly knownByDay = new Map<string, FreenetTimelineRecord[]>();
  private readonly readChunkLabels = new Set<string>();
  private readonly pendingLocalIds = new Map<string, string>();
  private readonly pendingNextRetry = new Map<string, number>();
  private subscribedBoardDay: string | null = null;
  private subscribedBoardKeyHex: string | null = null;
  private readonly subscribedChunkKeys = new Map<string, { day: string; label: string }>();
  private subscriptionTargetsPromise: Promise<void> | null = null;
  private flushInFlight: Promise<void> | null = null;
  private outboxRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private legacyMigrated = false;

  constructor(options: FreenetTimelineClientOptions = {}) {
    this.url = options.url ?? '';
    this.createConnection = options.createConnection ?? defaultConnectionFactory;
    this.resolveContracts = options.resolveContracts ?? defaultContractResolver;
    this.recentDays = options.recentDays ?? FREENET_TIMELINE_DEFAULT_RECENT_DAYS;
    this.now = options.now ?? (() => Date.now());
    this.decodeStateBytes = options.decodeStateBytes ?? decodeFreenetTimelineStateBytes;
    this.decodeBoardStateBytes =
      options.decodeBoardStateBytes ?? decodeFreenetBoardStateBytes;
    this.encodeDeltaBytes =
      options.encodeDeltaBytes ?? encodeFreenetTimelineDeltaBytes;
    this.onStatus = options.onStatus ?? null;
    this.pendingStore = options.pendingStore ?? null;
    this.onPublish = options.onPublish ?? null;
    this.getTimeoutMs = options.getTimeoutMs ?? FREENET_TIMELINE_GET_TIMEOUT_MS;
    this.pendingPublishes = this.dedupePending(this.pendingStore?.load() ?? []);
  }

  private dedupePending(entries: readonly PendingPublishEntry[]): PendingPublishEntry[] {
    const seen = new Set<string>();
    const out: PendingPublishEntry[] = [];
    for (const entry of entries) {
      if (seen.has(entry.record.id)) continue;
      seen.add(entry.record.id);
      out.push(entry);
    }
    return out;
  }

  /** Migrate the legacy localStorage queue into the SQLite outbox once. */
  private async migrateLegacyPending(): Promise<void> {
    if (this.legacyMigrated) return;
    this.legacyMigrated = true;
    const legacy = this.pendingStore?.load() ?? [];
    for (const entry of legacy) {
      await this.rememberPending(entry, entry.localId);
    }
    if (legacy.length > 0) this.pendingStore?.clear?.();
  }

  private async rememberPending(
    entry: PendingPublishEntry,
    localId?: string,
  ): Promise<void> {
    if (!this.pendingPublishesHas(entry.record.id)) {
      this.pendingPublishes = [...this.pendingPublishes, entry];
    }
    if (localId !== undefined && localId.length > 0) {
      const previousLocalId = this.pendingLocalIds.get(entry.record.id);
      this.pendingLocalIds.set(entry.record.id, localId);
      if (previousLocalId !== undefined && previousLocalId !== localId) {
        try {
          await removeTimelineOutbox(previousLocalId);
        } catch {
          // Best effort: old row may already be gone.
        }
      }
    }
    this.pendingNextRetry.delete(entry.record.id);
    const targetDay =
      entry.day !== undefined && isValidDayLabel(entry.day)
        ? entry.day
        : utcDayLabel(entry.record.created_at);
    const effectiveLocalId = localId ?? this.pendingLocalIds.get(entry.record.id);
    const recordId =
      effectiveLocalId !== undefined && effectiveLocalId.length > 0
        ? effectiveLocalId
        : entry.record.id;
    if (recordId !== entry.record.id) {
      // Clean up an older row keyed by the raw wire id to prevent duplicates.
      try {
        await removeTimelineOutbox(entry.record.id);
      } catch {
        // Best effort: old row may already be gone.
      }
    }
    try {
      const row = await enqueueTimelineOutbox({
        recordId,
        wireId: entry.record.id,
        kind: entry.record.kind,
        authorId: entry.record.author,
        targetDay,
        payloadJson: JSON.stringify(entry.record),
        createdAt: this.now(),
      });
      if (row !== null && row !== undefined && row.state === 'failed_permanent') {
        await updateTimelineOutboxState({
          recordId: row.recordId,
          state: 'pending',
          attempts: 0,
          lastError: null,
          nextRetryAt: 0,
        });
      }
    } catch {
      // Outbox storage unavailable: keep the in-memory mirror.
    }
  }

  private pendingPublishesHas(wireId: string): boolean {
    return this.pendingPublishes.some((item) => item.record.id === wireId);
  }

  private async forgetPending(recordIdOrWireId: string): Promise<void> {
    const wireIdsToRemove = new Set<string>();
    const outboxIds = new Set<string>([recordIdOrWireId]);
    if (this.pendingLocalIds.has(recordIdOrWireId)) {
      const localId = this.pendingLocalIds.get(recordIdOrWireId);
      wireIdsToRemove.add(recordIdOrWireId);
      if (localId !== undefined) outboxIds.add(localId);
      this.pendingLocalIds.delete(recordIdOrWireId);
    }
    for (const [wireId, localId] of this.pendingLocalIds.entries()) {
      if (localId === recordIdOrWireId) {
        wireIdsToRemove.add(wireId);
        outboxIds.add(wireId);
        outboxIds.add(localId);
        this.pendingLocalIds.delete(wireId);
      }
    }
    for (const wireId of wireIdsToRemove) outboxIds.add(wireId);
    this.pendingPublishes = this.pendingPublishes.filter(
      (item) =>
        item.record.id !== recordIdOrWireId && !wireIdsToRemove.has(item.record.id),
    );
    for (const id of outboxIds) {
      try {
        await removeTimelineOutbox(id);
      } catch {
        // Best effort: row may already be gone / storage unavailable.
      }
    }
  }

  /** Cancel every unsent queued post/reply matching a local id or wire id. */
  async cancelPendingRecord(recordIdOrLocalId: string): Promise<number> {
    const before = this.pendingPublishes.length;
    const matchingWireIds = new Set<string>();
    for (const [wireId, localId] of this.pendingLocalIds.entries()) {
      if (wireId === recordIdOrLocalId || localId === recordIdOrLocalId) {
        matchingWireIds.add(wireId);
        this.pendingLocalIds.delete(wireId);
      }
    }
    this.pendingPublishes = this.pendingPublishes.filter(
      (item) =>
        item.record.id !== recordIdOrLocalId && !matchingWireIds.has(item.record.id),
    );
    const removedMirror = before - this.pendingPublishes.length;
    try {
      const canceled = await cancelTimelineOutboxByTarget(recordIdOrLocalId);
      return canceled > 0 ? canceled : removedMirror;
    } catch {
      return removedMirror;
    }
  }

  get pendingPublishCount(): number {
    return this.pendingPublishes.length;
  }

  get isConnected(): boolean {
    return this.api !== null && this.connected;
  }

  private keyFor(contractId: string): ContractKey | null {
    try {
      const bytes = ContractKey.fromInstanceId(contractId).bytes();
      return new ContractKey(bytes, bytes);
    } catch {
      return null;
    }
  }

  private handler(holder: SocketHolder): ResponseHandler {
    const isCurrent = (): boolean =>
      holder.socket === null ||
      holder.socket === this.api ||
      holder.socket === this.pendingSocket;
    return {
      onOpen: () => {
        holder.error = undefined;
        if (!isCurrent()) return;
        this.settle(true);
      },
      onClose: (code: number, reason: string) => {
        holder.error = `close ${code}${reason ? `: ${reason}` : ''}`;
        if (!isCurrent()) return;
        this.handleConnectionLost(holder.error);
      },
      onContractPut: () => {},
      onContractGet: () => {},
      onContractUpdate: () => {},
      onContractUpdateNotification: (notification) => {
        void this.handleUpdateNotification(notification);
      },
      onContractNotFound: () => {},
      onDelegateResponse: () => {},
      onErr: (response) => {
        holder.error = `host error: ${freenetErrorReason(response)}`;
        trace('home', 'freenet_ws_host_error', { reason: holder.error });
      },
    };
  }

  private settle(opened: boolean): void {
    const settle = this.settleOpen;
    this.settleOpen = null;
    settle?.(opened);
  }

  private emit(records: readonly FreenetTimelineRecord[]): void {
    // Callers emit only on a successful read (`ok`/`empty`) or a decoded
    // notification; failures retain `knownByDay` and never emit an empty wipe.
    this.listener?.(records);
  }

  private allKnownRecords(): FreenetTimelineRecord[] {
    const flat: FreenetTimelineRecord[] = [];
    for (const list of this.knownByDay.values()) flat.push(...list);
    return mergeTimelineRecords([], flat);
  }

  private mergeKnownDay(day: string, records: readonly FreenetTimelineRecord[]): FreenetTimelineRecord[] {
    const prev = this.knownByDay.get(day) ?? [];
    const merged = mergeTimelineRecords(prev, records);
    if (merged.length > 0 || records.length > 0 || this.knownByDay.has(day)) {
      this.knownByDay.set(day, merged);
    }
    return merged;
  }

  private async decodeNotificationChunkState(
    bytes: number[],
  ): Promise<FreenetTimelineState | null> {
    let parsedBytes = bytes;
    if (isEbCompressedState(bytes)) {
      const text = await this.decodeStateBytes(bytes);
      if (text === null) return null;
      parsedBytes = Array.from(textEncoder.encode(text));
    }
    const parsed = parseFreenetTimelineStateDetailed(parsedBytes);
    if (parsed.kind === 'ok' || parsed.kind === 'empty') return parsed.state;
    return null;
  }

  private async decodeNotificationBoardState(
    bytes: number[],
  ): Promise<FreenetBoardState | null> {
    let parsedBytes = bytes;
    if (isEbCompressedState(bytes)) {
      const text = await this.decodeBoardStateBytes(bytes);
      if (text === null) return null;
      parsedBytes = Array.from(textEncoder.encode(text));
    }
    const parsed = parseFreenetBoardStateDetailed(parsedBytes);
    if (parsed.kind === 'ok' || parsed.kind === 'empty') return parsed.state;
    return null;
  }

  private async handleUpdateNotification(
    notification: Parameters<ResponseHandler['onContractUpdateNotification']>[0],
  ): Promise<void> {
    const extracted = extractUpdateBytes(notification.update);
    if (extracted === null) return;
    const keyHex = keyBytesToHex(notification.key);
    if (keyHex !== null && keyHex === this.subscribedBoardKeyHex) {
      const board = await this.decodeNotificationBoardState(extracted.bytes);
      if (board !== null) {
        const day = this.subscribedBoardDay ?? utcDayLabel(this.now());
        const labels = sortChunkLabels(board.chunks);
        const latest = labels.at(-1);
        if (typeof latest === 'string') await this.subscribeChunkLabel(day, latest);
        // Lightweight: read ONLY unseen chunk labels from the notification
        // instead of re-reading the full 8-day window on every burst.
        const unseen = labels.filter((label) => !this.readChunkLabels.has(label));
        if (unseen.length > 0) {
          const collected: FreenetTimelineRecord[] = [];
          for (const label of unseen) {
            const chunk = await this.readChunkDetailed(label);
            if (chunk.kind === 'invalid' || chunk.kind === 'error') continue;
            this.readChunkLabels.add(label);
            for (const record of chunk.records) {
              this.recordChunk.set(record.id, { day, label });
              collected.push(record);
            }
          }
          if (collected.length > 0) {
            this.mergeKnownDay(day, collected);
            this.emit(this.allKnownRecords());
          }
        }
      }
      return;
    }
    const chunkInfo = keyHex !== null ? this.subscribedChunkKeys.get(keyHex) : undefined;
    if (chunkInfo !== undefined) {
      const state = await this.decodeNotificationChunkState(extracted.bytes);
      if (state !== null) {
        this.readChunkLabels.add(chunkInfo.label);
        for (const record of state.records) {
          this.recordChunk.set(record.id, { day: chunkInfo.day, label: chunkInfo.label });
        }
        this.mergeKnownDay(chunkInfo.day, state.records);
        this.emit(this.allKnownRecords());
        return;
      }
      const result = await this.readRecentStateDetailed();
      if (result.kind === 'ok' || result.kind === 'empty') {
        this.emit(result.state.records);
      }
      return;
    }
    if (keyHex !== null) return;
    // Test doubles without a key: decode through the same Rust decoders by
    // shape, never by string-sniffing `"chunks"`.
    const chunkState = await this.decodeNotificationChunkState(extracted.bytes);
    if (chunkState !== null) {
      const day = utcDayLabel(this.now());
      this.mergeKnownDay(day, chunkState.records);
      this.emit(this.allKnownRecords());
      return;
    }
    const boardState = await this.decodeNotificationBoardState(extracted.bytes);
    if (boardState !== null) {
      const result = await this.readRecentStateDetailed();
      if (result.kind === 'ok' || result.kind === 'empty') {
        this.emit(result.state.records);
      }
    }
  }

  private async subscribeChunkLabel(day: string, label: string): Promise<void> {
    for (const info of this.subscribedChunkKeys.values()) {
      if (info.label === label) return;
    }
    const chunkId = await this.resolveContracts.chunkContractId(label);
    const chunkKey = chunkId === null ? null : this.keyFor(chunkId);
    if (chunkKey === null) return;
    try {
      await this.enqueueSubscribe(chunkKey);
      const hex = keyBytesToHex(chunkKey);
      if (hex !== null) this.subscribedChunkKeys.set(hex, { day, label });
    } catch {
      // Best effort: refresh loop retries.
    }
  }

  private async ensureSubscriptionTargets(): Promise<void> {
    if (!this.isConnected || this.api === null) return;
    if (this.subscriptionTargetsPromise !== null) return this.subscriptionTargetsPromise;
    const run = this.ensureSubscriptionTargetsInternal();
    const tracked = run.finally(() => {
      if (this.subscriptionTargetsPromise === tracked) this.subscriptionTargetsPromise = null;
    });
    this.subscriptionTargetsPromise = tracked;
    return tracked;
  }

  private async ensureSubscriptionTargetsInternal(): Promise<void> {
    const today = utcDayLabel(this.now());
    if (this.subscribedBoardDay !== today || this.subscribedBoardKeyHex === null) {
      const boardId = await this.resolveContracts.boardContractId(today);
      const boardKey = boardId === null ? null : this.keyFor(boardId);
      if (boardKey === null) return;
      try {
        await this.enqueueSubscribe(boardKey);
      } catch {
        // Refresh loop retries.
        return;
      }
      this.subscribedBoardDay = today;
      this.subscribedBoardKeyHex = keyBytesToHex(boardKey);
      this.subscribed = true;
      this.attempt = 0;
      this.markOnline();
      this.startRefreshLoop();
    }
    const board = await this.readBoardDetailed(today);
    if (board.kind === 'ok') {
      const latest = sortChunkLabels(board.chunks).at(-1);
      if (typeof latest === 'string') await this.subscribeChunkLabel(today, latest);
    }
  }

  async connect(): Promise<boolean> {
    if (this.api !== null && this.connected) return true;
    if (this.connectPromise !== null) return this.connectPromise;
    await this.migrateLegacyPending();
    const attempt = this.open();
    this.connectPromise = attempt;
    try {
      return await attempt;
    } finally {
      if (this.connectPromise === attempt) this.connectPromise = null;
    }
  }

  private async open(): Promise<boolean> {
    if (this.disposed) return false;
    await ensureFreenetNodeToken();
    const url = this.url.length > 0 ? this.url : resolveFreenetTimelineWsUrl();
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let api: FreenetConnection | null = null;
    let holder: SocketHolder | null = null;
    try {
      const opened = new Promise<boolean>((resolve) => {
        this.settleOpen = resolve;
      });
      holder = { socket: null };
      api = this.createConnection(url, this.handler(holder));
      holder.socket = api;
      this.pendingSocket = api;
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), FREENET_TIMELINE_CONNECT_TIMEOUT_MS);
      });
      const ok = await Promise.race([opened, timeout]);
      if (!ok || this.disposed) {
        const reason = holder.error ?? (this.disposed ? 'disposed' : 'connect timeout');
        void api.disconnect(new DisconnectRequest()).catch(() => undefined);
        trace('home', 'freenet_ws_connect', {
          ok: false,
          ms: Date.now() - startedAt,
          reason,
        });
        return false;
      }
      this.api = api;
      this.connected = true;
      trace('home', 'freenet_ws_connect', { ok: true, ms: Date.now() - startedAt });
      return true;
    } catch (error) {
      if (api !== null) {
        try {
          void api.disconnect(new DisconnectRequest()).catch(() => undefined);
        } catch {
          // Already closed.
        }
      }
      trace('home', 'freenet_ws_connect', {
        ok: false,
        ms: Date.now() - startedAt,
        reason: freenetErrorReason(error),
      });
      return false;
    } finally {
      if (api !== null && this.pendingSocket === api) this.pendingSocket = null;
      this.settleOpen = null;
      if (timer !== null) clearTimeout(timer);
    }
  }

  private enqueueGet(key: ContractKey): Promise<{ state: number[] }> {
    const api = this.api;
    if (api === null) return Promise.reject(new Error('offline'));
    // FreenetWsApi resolves GET responses by contract instance key, so
    // concurrent reads of different contracts are safe (and parallel day
    // reads depend on it). Same-key callers share ONE in-flight request, so a
    // retry after a 6 s timeout never races a stale response.
    const keyHex = keyBytesToHex(key);
    if (keyHex !== null) {
      const existing = this.inFlightGets.get(keyHex);
      if (existing !== undefined) return existing;
    }
    const run = api.get(new GetRequest(key, false));
    if (keyHex !== null) {
      this.inFlightGets.set(keyHex, run);
      const clear = () => {
        if (this.inFlightGets.get(keyHex) === run) this.inFlightGets.delete(keyHex);
      };
      void run.then(clear, clear);
    }
    return run;
  }

  /** Bounded wait for one GET; a timeout rejects (fail-closed, never empty). */
  private async withGetTimeout<T>(promise: Promise<T>): Promise<T> {
    const timeoutMs = this.getTimeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<T>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('get timeout')), timeoutMs);
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  private enqueueSubscribe(key: ContractKey): Promise<unknown> {
    const api = this.api;
    if (api === null) return Promise.reject(new Error('offline'));
    const run = this.subscribeQueue.then(() => api.subscribe(new SubscribeRequest(key, [])));
    this.subscribeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async readContractBytes(
    contractId: string,
    stateKind: 'board' | 'chunk' = 'chunk',
  ): Promise<
    | { kind: 'ok'; bytes: number[] }
    | { kind: 'empty' }
    | { kind: 'invalid' }
    | { kind: 'error'; reason: string }
  > {
    const key = this.keyFor(contractId);
    if (key === null) return { kind: 'error', reason: 'invalid contract id' };
    let state: number[];
    try {
      const response = await this.withGetTimeout(this.enqueueGet(key));
      state = response.state;
    } catch (error) {
      if (isContractMissingError(error)) return { kind: 'empty' };
      return { kind: 'error', reason: freenetErrorReason(error) };
    }
    if (isEbCompressedState(state)) {
      const text =
        stateKind === 'board'
          ? await this.decodeBoardStateBytes(state)
          : await this.decodeStateBytes(state);
      if (text === null) {
        trace('home', 'freenet_state_decode_unavailable', {
          contractId,
          stateKind,
          bytes: state.length,
        });
        return { kind: 'invalid' };
      }
      return { kind: 'ok', bytes: Array.from(textEncoder.encode(text)) };
    }
    return { kind: 'ok', bytes: state };
  }

  private async readBoardDetailed(day: string): Promise<{
    kind: 'ok' | 'empty' | 'invalid' | 'error';
    chunks: string[];
  }> {
    const contractId = await this.resolveContracts.boardContractId(day);
    if (contractId === null) return { kind: 'error', chunks: [] };
    const read = await this.readContractBytes(contractId, 'board');
    if (read.kind === 'empty') return { kind: 'empty', chunks: [] };
    if (read.kind === 'invalid') return { kind: 'invalid', chunks: [] };
    if (read.kind === 'error') return { kind: 'error', chunks: [] };
    const parsed = parseFreenetBoardStateDetailed(read.bytes, day);
    if (parsed.kind === 'invalid') return { kind: 'invalid', chunks: [] };
    if (parsed.kind === 'empty') return { kind: 'empty', chunks: [] };
    return { kind: 'ok', chunks: parsed.state.chunks };
  }

  private async readChunkDetailed(label: string): Promise<{
    kind: 'ok' | 'empty' | 'invalid' | 'error';
    records: FreenetTimelineRecord[];
  }> {
    const contractId = await this.resolveContracts.chunkContractId(label);
    if (contractId === null) return { kind: 'error', records: [] };
    const read = await this.readContractBytes(contractId);
    if (read.kind === 'empty') return { kind: 'empty', records: [] };
    if (read.kind === 'invalid') return { kind: 'invalid', records: [] };
    if (read.kind === 'error') return { kind: 'error', records: [] };
    const parsed = parseFreenetTimelineStateDetailed(read.bytes);
    if (parsed.kind === 'empty') return { kind: 'empty', records: [] };
    if (parsed.kind === 'invalid') return { kind: 'invalid', records: [] };
    return { kind: 'ok', records: parsed.state.records };
  }

  private async readDayIntoKnown(
    day: string,
    options: { progressive?: boolean } = {},
  ): Promise<{
    kind: 'ok' | 'empty' | 'invalid' | 'error';
    records: FreenetTimelineRecord[];
    chunksRead: number;
  }> {
    const board = await this.readBoardDetailed(day);
    if (board.kind === 'invalid') {
      return { kind: 'invalid', records: [], chunksRead: 0 };
    }
    if (board.kind === 'error') {
      return { kind: 'error', records: [], chunksRead: 0 };
    }
    if (board.kind === 'empty') {
      const prev = this.knownByDay.get(day) ?? [];
      if (prev.length > 0) return { kind: 'ok', records: prev, chunksRead: 0 };
      this.knownByDay.set(day, []);
      return { kind: 'empty', records: [], chunksRead: 0 };
    }
    let anyInvalid = false;
    let anyError = false;
    let chunksRead = 0;
    const collected: FreenetTimelineRecord[] = [];
    const progressive = options.progressive === true;
    for (const label of board.chunks) {
      chunksRead += 1;
      const chunk = await this.readChunkDetailed(label);
      if (chunk.kind === 'invalid') {
        anyInvalid = true;
        continue;
      }
      if (chunk.kind === 'error') {
        anyError = true;
        continue;
      }
      this.readChunkLabels.add(label);
      if (chunk.kind === 'empty') continue;
      for (const record of chunk.records) {
        this.recordChunk.set(record.id, { day, label });
        collected.push(record);
      }
      // Progressive display: emit the moment the first chunk yields records,
      // without waiting for the remaining days to finish.
      if (progressive && collected.length > 0) {
        this.mergeKnownDay(day, collected);
        collected.length = 0;
        this.emit(this.allKnownRecords());
      }
    }
    const merged = this.mergeKnownDay(day, collected);
    if (merged.length > 0) {
      return { kind: 'ok', records: merged, chunksRead };
    }
    if (anyInvalid) return { kind: 'invalid', records: [], chunksRead };
    if (anyError) return { kind: 'error', records: [], chunksRead };
    return { kind: 'empty', records: [], chunksRead };
  }

  private async readRecentStateDetailed(options: { force?: boolean } = {}): Promise<{
    kind: 'ok' | 'empty' | 'invalid' | 'error';
    state: FreenetTimelineState;
  }> {
    const force = options.force === true;
    if (!force && this.recentReadInFlight !== null) return this.recentReadInFlight;
    const run = this.readRecentStateDetailedInternal();
    if (force) return run;
    const tracked = run.finally(() => {
      if (this.recentReadInFlight === tracked) this.recentReadInFlight = null;
    });
    this.recentReadInFlight = tracked;
    return tracked;
  }

  private async readRecentStateDetailedInternal(): Promise<{
    kind: 'ok' | 'empty' | 'invalid' | 'error';
    state: FreenetTimelineState;
  }> {
    if (!this.isConnected) return { kind: 'error', state: EMPTY_STATE() };
    const startedAt = Date.now();
    const days = recentUtcDays(this.now(), this.recentDays);
    let anyInvalid = false;
    let anyError = false;
    let chunksRead = 0;
    const results: Array<{
      kind: 'ok' | 'empty' | 'invalid' | 'error';
      records: FreenetTimelineRecord[];
      chunksRead: number;
    }> = new Array(days.length);
    let cursor = 0;
    const workerCount = Math.min(FREENET_TIMELINE_READ_CONCURRENCY, days.length);
    const workers: Array<Promise<void>> = [];
    for (let i = 0; i < workerCount; i += 1) {
      workers.push(
        (async () => {
          while (cursor < days.length) {
            const index = cursor;
            cursor += 1;
            const day = days[index];
            if (day === undefined) continue;
            results[index] = await this.readDayIntoKnown(day, {
              progressive: true,
            });
          }
        })(),
      );
    }
    await Promise.all(workers);
    for (const dayResult of results) {
      if (dayResult === undefined) continue;
      chunksRead += dayResult.chunksRead;
      if (dayResult.kind === 'invalid') anyInvalid = true;
      else if (dayResult.kind === 'error') anyError = true;
    }
    const records = this.allKnownRecords();
    const state: FreenetTimelineState = {
      schema_version: FREENET_TIMELINE_SCHEMA_VERSION,
      records,
    };
    const hadFailure = anyInvalid || anyError;
    const partial = hadFailure && records.length > 0;
    trace('home', 'freenet_ws_get', {
      ok: !hadFailure || partial,
      partial,
      ms: Date.now() - startedAt,
      records: records.length,
      chunks: chunksRead,
      days: days.length,
    });
    if (records.length > 0) return { kind: 'ok', state };
    if (anyInvalid) return { kind: 'invalid', state: EMPTY_STATE() };
    if (anyError) return { kind: 'error', state: EMPTY_STATE() };
    return { kind: 'empty', state };
  }

  /** Records currently known to this client (no network read). */
  getKnownRecords(): FreenetTimelineRecord[] {
    return this.allKnownRecords();
  }

  /**
   * On-demand read of one arbitrary UTC day (past or future). Records are
   * union-merged into the client's accumulated state and emitted.
   */
  async loadDay(day: string): Promise<FreenetTimelineRecord[]> {
    if (!this.isConnected || !isValidDayLabel(day)) return [];
    const result = await this.readDayIntoKnown(day);
    if (result.kind === 'ok') this.emit(this.allKnownRecords());
    return result.records;
  }

  /** On-demand read of several UTC days; returns the union of their records. */
  async loadDays(days: readonly string[]): Promise<FreenetTimelineRecord[]> {
    if (!this.isConnected) return [];
    const collected: FreenetTimelineRecord[] = [];
    for (const day of days) {
      if (!isValidDayLabel(day)) continue;
      const result = await this.readDayIntoKnown(day);
      collected.push(...result.records);
    }
    const merged = mergeTimelineRecords([], collected);
    if (merged.length > 0) this.emit(this.allKnownRecords());
    return merged;
  }

  async loadState(): Promise<FreenetTimelineRecord[]> {
    return (await this.loadFullState()).records;
  }

  async loadFullState(): Promise<FreenetTimelineState> {
    const result = await this.readRecentStateDetailed();
    if (result.kind === 'ok' || result.kind === 'empty') return result.state;
    return EMPTY_STATE();
  }

  async loadFullStateDetailed(): Promise<{
    kind: 'ok' | 'empty' | 'invalid' | 'error';
    state: FreenetTimelineState;
  }> {
    return this.readRecentStateDetailed();
  }

  /** Raw bytes of ANY contract instance (retired contract migration). */
  async getContractStateBytes(contractId: string): Promise<number[] | null> {
    if (!this.isConnected) return null;
    const read = await this.readContractBytes(contractId);
    return read.kind === 'ok' ? read.bytes : null;
  }

  /**
   * RAW (still encoded) state of ANY contract instance, for the
   * retired-contract migration. Unlike `getContractStateBytes` this does NOT
   * run the current strict chunk decode: a retired generation's records fail
   * the current rules, so the migration decodes leniently in Rust.
   */
  async getContractRawState(
    contractId: string,
  ): Promise<
    | { kind: 'ok'; bytes: number[] }
    | { kind: 'empty' }
    | { kind: 'error'; reason: string }
  > {
    if (!this.isConnected) return { kind: 'error', reason: 'offline' };
    const key = this.keyFor(contractId);
    if (key === null) return { kind: 'error', reason: 'invalid contract id' };
    try {
      const response = await this.withGetTimeout(this.enqueueGet(key));
      return { kind: 'ok', bytes: response.state };
    } catch (error) {
      if (isContractMissingError(error)) return { kind: 'empty' };
      return { kind: 'error', reason: freenetErrorReason(error) };
    }
  }

  async subscribe(onRecords: FreenetPostsListener): Promise<boolean> {
    if (this.disposed) return false;
    this.listener = onRecords;
    this.attachWakeListeners();
    const connected = await this.connect();
    if (this.disposed) return false;
    if (!connected || !(await this.ensureSubscribed())) {
      this.markOffline();
      this.scheduleReconnect();
      return false;
    }
    await this.flushPending();
    if (this.disposed) return false;
    const initial = await this.readRecentStateDetailed();
    if (initial.kind === 'ok' || initial.kind === 'empty') {
      this.emit(initial.state.records);
    }
    return true;
  }

  async refresh(): Promise<boolean> {
    if (this.disposed) return false;
    this.cancelReconnect();
    this.attempt = 0;
    const connected = await this.connect();
    if (this.disposed) return false;
    if (!connected) {
      this.markOffline();
      this.scheduleReconnect();
      return false;
    }
    if (!(await this.ensureSubscribed())) {
      this.markOffline();
      this.scheduleReconnect();
      return false;
    }
    await this.flushPending();
    if (this.disposed) return false;
    const refreshed = await this.readRecentStateDetailed({ force: true });
    if (refreshed.kind === 'ok' || refreshed.kind === 'empty') {
      this.emit(refreshed.state.records);
    }
    return true;
  }

  private async ensureSubscribed(): Promise<boolean> {
    if (this.subscribed) return true;
    return this.startSubscription();
  }

  private startSubscription(): Promise<boolean> {
    if (this.subscribing !== null) return this.subscribing;
    const run = this.sendSubscribe().then(
      (ok) => {
        this.subscribing = null;
        if (!ok) this.subscribed = false;
        return ok;
      },
      () => {
        this.subscribing = null;
        this.subscribed = false;
        return false;
      },
    );
    this.subscribing = run;
    return run;
  }

  private async sendSubscribe(): Promise<boolean> {
    if (this.api === null) return false;
    const startedAt = Date.now();
    const today = utcDayLabel(this.now());
    const boardId = await this.resolveContracts.boardContractId(today);
    if (boardId === null) {
      trace('home', 'freenet_ws_subscribe', {
        ok: false,
        ms: Date.now() - startedAt,
        reason: 'board-unavailable',
      });
      return false;
    }
    const boardKey = this.keyFor(boardId);
    if (boardKey === null) return false;
    try {
      await this.enqueueSubscribe(boardKey);
      trace('home', 'freenet_ws_subscribe', {
        ok: true,
        ms: Date.now() - startedAt,
        day: today,
      });
    } catch (error) {
      // Same local-GET fallback by observing whether the node can serve the
      // board (a freshly created day has no peers yet).
      const read = await this.readBoardDetailed(today);
      trace('home', 'freenet_ws_subscribe', {
        ok: read.kind === 'ok' || read.kind === 'empty',
        ms: Date.now() - startedAt,
        fallback: 'local-get',
        reason: freenetErrorReason(error),
      });
      if (read.kind === 'error' || read.kind === 'invalid') return false;
    }
    this.subscribed = true;
    this.attempt = 0;
    this.markOnline();
    this.startRefreshLoop();
    this.subscribedBoardDay = today;
    this.subscribedBoardKeyHex = keyBytesToHex(boardKey);
    await this.ensureSubscriptionTargets();
    return true;
  }

  private handleConnectionLost(reason?: string): void {
    const dropped = this.api;
    this.api = null;
    this.connected = false;
    this.subscribed = false;
    this.subscribedBoardDay = null;
    this.subscribedBoardKeyHex = null;
    this.subscribedChunkKeys.clear();
    this.stopRefreshLoop();
    this.settle(false);
    if (dropped !== null) {
      trace('home', 'freenet_ws_disconnected', {
        reason: reason ?? 'connection lost',
      });
      try {
        void dropped.disconnect(new DisconnectRequest()).catch(() => undefined);
      } catch {
        // Already closed.
      }
    }
    if (this.disposed || this.listener === null) return;
    this.markOffline();
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.retryTimer !== null || this.listener === null) return;
    const delay = freenetReconnectDelay(this.attempt);
    this.attempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.disposed) return;
      void this.reconnect();
    }, delay);
  }

  private cancelReconnect(): void {
    if (this.retryTimer === null) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private async reconnect(): Promise<void> {
    const connected = await this.connect();
    if (this.disposed) return;
    if (!connected || !(await this.ensureSubscribed())) {
      this.markOffline();
      this.scheduleReconnect();
      return;
    }
    await this.flushPending();
    if (this.disposed) return;
    const state = await this.readRecentStateDetailed();
    if (state.kind === 'ok' || state.kind === 'empty') {
      this.emit(state.state.records);
    }
  }

  private markOffline(): void {
    this.subscribed = false;
    if (this.status === 'offline') return;
    this.status = 'offline';
    this.onStatus?.('offline');
  }

  private markOnline(): void {
    if (this.status === 'online') return;
    this.status = 'online';
    this.onStatus?.('online');
  }

  private attachWakeListeners(): void {
    if (this.wakeListeners.length > 0) return;
    if (typeof window === 'undefined') return;
    const wake = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void this.refresh();
    };
    const online = () => {
      void this.refresh();
    };
    window.addEventListener('online', online);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', wake);
    }
    this.wakeListeners = [
      () => window.removeEventListener('online', online),
      () => {
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', wake);
        }
      },
    ];
  }

  private detachWakeListeners(): void {
    for (const off of this.wakeListeners) off();
    this.wakeListeners = [];
  }

  private startRefreshLoop(): void {
    if (this.refreshTimer !== null) return;
    this.refreshTimer = setInterval(() => {
      void (async () => {
        const result = await this.readRecentStateDetailed();
        if (result.kind === 'ok' || result.kind === 'empty') {
          this.emit(result.state.records);
        }
        await this.ensureSubscriptionTargets();
        await this.flushPending();
      })();
    }, FREENET_TIMELINE_REFRESH_MS);
  }

  private stopRefreshLoop(): void {
    if (this.refreshTimer === null) return;
    clearInterval(this.refreshTimer);
    this.refreshTimer = null;
  }

  private encodeDelta(obj: unknown): UpdateData {
    const payload = Array.from(textEncoder.encode(JSON.stringify(obj)));
    return new UpdateData(UpdateDataType.DeltaUpdate, new DeltaUpdate(payload));
  }

  private reportPublish(outcome: FreenetPublishOutcome): void {
    trace('home', 'freenet_ws_publish', { ...outcome });
    this.onPublish?.(outcome);
  }

  /** Append one new chunk label to a day's Board (append-only prefix). */
  private async appendBoardLabel(
    day: string,
    labels: readonly string[],
  ): Promise<boolean> {
    const api = this.api;
    if (api === null) return false;
    const sortedLabels = sortChunkLabels(labels);
    if (sortedLabels.length === 0) return false;
    const append = this.resolveContracts.appendBoardChunks;
    let accepted = false;
    if (append !== undefined) {
      try {
        const result = await append(day, sortedLabels);
        accepted = result !== false;
      } catch (error) {
        trace('home', 'freenet_board_append', {
          ok: false,
          day,
          label: sortedLabels.join(','),
          reason: freenetErrorReason(error),
        });
        return false;
      }
    } else {
      // Legacy test doubles without the Rust append command: send the delta as
      // a set-union of the latest board plus the new labels.
      const boardId = await this.resolveContracts.boardContractId(day);
      const key = boardId === null ? null : this.keyFor(boardId);
      if (key === null) return false;
      const current = await this.readBoardDetailed(day);
      if (current.kind === 'invalid') return false;
      const candidate = {
        chunks: sortChunkLabels([
          ...(current.kind === 'ok' ? current.chunks : []),
          ...sortedLabels,
        ]),
      };
      try {
        await api.update(new UpdateRequest(key, this.encodeDelta(candidate)));
        accepted = true;
      } catch (error) {
        trace('home', 'freenet_board_append', {
          ok: false,
          day,
          label: sortedLabels.join(','),
          reason: freenetErrorReason(error),
        });
        return false;
      }
    }
    if (!accepted) {
      trace('home', 'freenet_board_append', {
        ok: false,
        day,
        label: sortedLabels.join(','),
        reason: 'append-command-failed',
      });
      return false;
    }
    // Confirm the board now names every label before any chunk write.
    const after = await this.readBoardDetailed(day);
    const ok =
      after.kind === 'ok' &&
      sortedLabels.every((label) => after.chunks.includes(label));
    trace('home', 'freenet_board_append', { ok, day, label: sortedLabels.join(',') });
    return ok;
  }

  /**
   * Create the next chunk for `day`: re-GET the latest Board, generate the
   * candidate label (branch-safe), append via the CRDT delta command, and
   * confirm before returning the label.
   */
  private async createNextChunk(day: string): Promise<string | null> {
    let latest = await this.readBoardDetailed(day);
    if (latest.kind === 'error') {
      const putOk = await this.resolveContracts.requestBoardPut?.(day);
      if (putOk === false) return null;
      latest = await this.readBoardDetailed(day);
    }
    if (latest.kind === 'invalid') return null;
    const labels = latest.kind === 'ok' ? sortChunkLabels(latest.chunks) : [];
    const candidate = nextChunkLabel(day, labels.at(-1) ?? null, this.now());
    if (candidate === null || !isValidChunkLabel(candidate)) return null;
    const appended = await this.appendBoardLabel(day, [candidate]);
    if (!appended) return null;
    return candidate;
  }

  /** Last chunk label for `day`, creating the initial chunk on first write. */
  private async resolveWriteChunk(
    day: string,
  ): Promise<{ labels: string[]; label: string } | null> {
    const prePutOk = await this.resolveContracts.requestBoardPut?.(day);
    if (prePutOk === false) return null;
    const board = await this.readBoardDetailed(day);
    if (board.kind === 'invalid') return null;
    if (
      board.kind === 'error' ||
      board.kind === 'empty' ||
      board.chunks.length === 0
    ) {
      const label = initialChunkLabel(day);
      const appended = await this.appendBoardLabel(day, [label]);
      if (!appended) return null;
      return { labels: [label], label };
    }
    const labels = sortChunkLabels(board.chunks);
    const label = labels.at(-1) as string;
    return { labels, label };
  }

  private async updateChunkRecord(
    label: string,
    record: FreenetTimelineRecord,
  ): Promise<
    | { ok: true; saved: boolean | null }
    | { ok: false; cap: boolean; reason: string }
  > {
    const api = this.api;
    if (api === null) return { ok: false, cap: false, reason: 'offline' };
    const chunkId = await this.resolveContracts.chunkContractId(label);
    const key = chunkId === null ? null : this.keyFor(chunkId);
    if (key === null) return { ok: false, cap: false, reason: 'chunk-unavailable' };
    const putOk = await this.resolveContracts.requestChunkPut?.(label);
    if (putOk === false) {
      return { ok: false, cap: false, reason: 'chunk-put-failed' };
    }
    // Chunk deltas are sent as `EB2` brotli blocks built by the native plugin
    // (the contract never compresses; it validates and appends the blocks
    // verbatim). If the encoder command is unavailable, fall back to a legacy
    // plain-JSON delta (the contract stores it as one raw block).
    const encoded = await this.encodeDeltaBytes([record]);
    const payload =
      encoded !== null
        ? Array.from(encoded)
        : Array.from(
            textEncoder.encode(
              JSON.stringify({
                schema_version: FREENET_TIMELINE_SCHEMA_VERSION,
                records: [record],
              }),
            ),
          );
    const request = new UpdateRequest(
      key,
      new UpdateData(UpdateDataType.DeltaUpdate, new DeltaUpdate(payload)),
    );
    let lastError: unknown = null;
    let updated = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await api.update(request);
        updated = true;
        break;
      } catch (error) {
        lastError = error;
        // Capacity overflow is not a transient failure: let the caller start
        // a new chunk immediately instead of retrying the same full chunk.
        if (isChunkCapError(error)) break;
      }
    }
    if (!updated) {
      const reason = freenetErrorReason(lastError);
      return { ok: false, cap: isChunkCapError(lastError), reason };
    }
    const saved = await this.verifySaved(label, record);
    return { ok: true, saved };
  }

  private async verifySaved(
    label: string,
    record: FreenetTimelineRecord,
  ): Promise<boolean | null> {
    const chunk = await this.readChunkDetailed(label);
    if (chunk.kind === 'invalid' || chunk.kind === 'error') return null;
    const stored = chunk.records.find((item) => item.id === record.id);
    if (stored === undefined) return false;
    return recordEquals(stored, record);
  }

  private async publishRecordToDay(
    record: FreenetTimelineRecord,
    day: string,
  ): Promise<
    | { ok: true; day: string; chunk: string; saved: boolean }
    | { ok: false; reason: string }
  > {
    const write = await this.resolveWriteChunk(day);
    if (write === null) return { ok: false, reason: 'board-unavailable' };
    const knownChunk =
      record.kind === 'post' || record.parent === null
        ? undefined
        : this.recordChunk.get(record.parent);
    let target =
      knownChunk !== undefined && knownChunk.day === day
        ? knownChunk.label
        : write.label;
    let result = await this.updateChunkRecord(target, record);
    if (!result.ok && result.cap) {
      const next = await this.createNextChunk(day);
      if (next === null) return { ok: false, reason: 'board-append-failed' };
      target = next;
      result = await this.updateChunkRecord(target, record);
    }
    if (!result.ok) return { ok: false, reason: result.reason };
    // Delivery is complete ONLY on an explicit `saved === true` verification;
    // null/unknown (GET error or decode failure) must stay queued.
    if (result.saved !== true) {
      return {
        ok: false,
        reason: result.saved === false ? 'not persisted' : 'unverified',
      };
    }
    this.recordChunk.set(record.id, { day, label: target });
    this.readChunkLabels.add(target);
    this.mergeKnownDay(day, [record]);
    void this.subscribeChunkLabel(day, target);
    // Published records are already in the client's known state: notify the
    // live listener immediately so callers never need a full-window re-read.
    this.emit(this.allKnownRecords());
    return { ok: true, day, chunk: target, saved: true };
  }

  private targetDayFor(
    record: FreenetTimelineRecord,
    dayOverride?: string,
  ): string {
    if (record.kind === 'post') return utcDayLabel(record.created_at);
    if (dayOverride !== undefined && isValidDayLabel(dayOverride)) return dayOverride;
    const parentId = record.parent ?? '';
    const known = this.recordChunk.get(parentId);
    if (known !== undefined) return known.day;
    return utcDayLabel(record.created_at);
  }

  /**
   * Publish one signed record to its target day's Board+chunk. Top-level posts
   * always go to their `created_at` UTC day (no past-day discard).
   */
  async publishRecord(
    record: FreenetTimelineRecord,
    dayOverride?: string,
    localId?: string,
  ): Promise<FreenetPublishRecordResult | boolean> {
    const startedAt = Date.now();
    const day = this.targetDayFor(record, dayOverride);
    const api = this.api;
    if (api === null || !this.connected) {
      await this.rememberPending({ record, day }, localId);
      this.scheduleReconnect();
      this.reportPublish({
        postId: record.id,
        ok: false,
        queued: true,
        flushed: false,
        ms: Date.now() - startedAt,
        reason: 'offline',
        day,
      });
      return { published: false, queued: true, reason: 'offline', day };
    }
    const result = await this.publishRecordToDay(record, day);
    if (!result.ok) {
      await this.rememberPending({ record, day }, localId);
      this.scheduleReconnect();
      this.reportPublish({
        postId: record.id,
        ok: false,
        queued: true,
        flushed: false,
        ms: Date.now() - startedAt,
        reason: result.reason,
        day,
      });
      return { published: false, queued: true, reason: result.reason, day };
    }
    await this.forgetPending(record.id);
    this.reportPublish({
      postId: record.id,
      ok: true,
      queued: false,
      flushed: false,
      ms: Date.now() - startedAt,
      saved: result.saved,
      day: result.day,
      chunk: result.chunk,
    });
    return {
      published: true,
      queued: false,
      saved: result.saved,
      day: result.day,
      chunk: result.chunk,
    };
  }

  /**
   * Publish one already-signed record WITHOUT queueing on failure (migration
   * replay).
   */
  async publishRecordNow(
    record: FreenetTimelineRecord,
    dayOverride?: string,
  ): Promise<boolean> {
    const startedAt = Date.now();
    if (this.api === null || !this.connected) return false;
    const day = this.targetDayFor(record, dayOverride);
    const result = await this.publishRecordToDay(record, day);
    const ok = result.ok;
    trace('home', 'freenet_ws_publish', {
      postId: record.id,
      ok,
      queued: false,
      flushed: false,
      ms: Date.now() - startedAt,
      ...(result.ok
        ? { saved: result.saved, day: result.day, chunk: result.chunk }
        : { reason: result.reason, day }),
    });
    return ok;
  }

  private async loadOutboxWorkItems(): Promise<
    Array<{
      recordId: string;
      record: FreenetTimelineRecord;
      day: string;
      attempts: number;
    }>
  > {
    const now = this.now();
    const items: Array<{
      recordId: string;
      record: FreenetTimelineRecord;
      day: string;
      attempts: number;
    }> = [];
    const storageAvailable =
      isTauri() || (typeof localStorage !== 'undefined' && localStorage !== null);
    let outboxAvailable = false;
    const pendingEntries: PendingPublishEntry[] = [];
    const seenWireIds = new Set<string>();
    if (storageAvailable) {
      try {
        const rows = (await listTimelineOutbox({
          includeFailedPermanent: false,
          dueBefore: now,
          limit: 1000,
        })) as TimelineOutboxRow[];
        outboxAvailable = true;
        for (const row of rows) {
          if (row.state !== 'pending') continue;
          let record: FreenetTimelineRecord | null = null;
          try {
            record = parseFreenetTimelineRecord(JSON.parse(row.payloadJson));
          } catch {
            record = null;
          }
          if (record === null) {
            try {
              await updateTimelineOutboxState({
                recordId: row.recordId,
                state: 'failed_permanent',
                attempts: row.attempts + 1,
                lastError: 'invalid-payload',
                nextRetryAt: 0,
              });
            } catch {
              // Row cleanup is best effort.
            }
            continue;
          }
          if (row.wireId !== null && row.wireId !== row.recordId) {
            this.pendingLocalIds.set(row.wireId, row.recordId);
          }
          const day = isValidDayLabel(row.targetDay)
            ? row.targetDay
            : this.targetDayFor(record);
          seenWireIds.add(record.id);
          pendingEntries.push({ record, day });
          if (row.nextRetryAt > now) {
            this.pendingNextRetry.set(record.id, row.nextRetryAt);
            continue;
          }
          this.pendingNextRetry.delete(record.id);
          items.push({ recordId: row.recordId, record, day, attempts: row.attempts });
        }
      } catch {
        outboxAvailable = false;
      }
    }
    // Merge in-memory mirror entries not represented in the outbox list
    // (e.g. outbox persistence failed) so they are never silently dropped.
    for (const entry of this.pendingPublishes) {
      if (seenWireIds.has(entry.record.id)) continue;
      const day = this.targetDayFor(entry.record, entry.day);
      pendingEntries.push({ record: entry.record, day });
      const retryAt = this.pendingNextRetry.get(entry.record.id);
      if (retryAt !== undefined && retryAt > now) continue;
      items.push({
        recordId: this.pendingLocalIds.get(entry.record.id) ?? entry.record.id,
        record: entry.record,
        day,
        attempts: 0,
      });
    }
    if (outboxAvailable) {
      this.pendingPublishes = pendingEntries;
      return items;
    }
    return this.pendingPublishes.map((entry) => ({
      recordId: this.pendingLocalIds.get(entry.record.id) ?? entry.record.id,
      record: entry.record,
      day: this.targetDayFor(entry.record, entry.day),
      attempts: 0,
    }));
  }

  /** Fully serialized outbox flush (concurrent calls await one Promise). */
  async flushPending(): Promise<void> {
    if (this.disposed) return;
    if (this.flushInFlight !== null) return this.flushInFlight;
    const run = this.flushPendingInternal();
    const tracked = run.finally(() => {
      if (this.flushInFlight === tracked) this.flushInFlight = null;
    });
    this.flushInFlight = tracked;
    return tracked;
  }

  private async flushPendingInternal(): Promise<void> {
    if (this.disposed) return;
    const api = this.api;
    if (api === null || !this.connected) return;
    await this.migrateLegacyPending();
    const items = await this.loadOutboxWorkItems();
    if (items.length === 0) return;
    let earliestRetryMs: number | null = null;
    for (const item of items) {
      if (this.disposed || this.api === null || !this.connected) break;
      const startedAt = Date.now();
      const record = item.record;
      const day = this.targetDayFor(record, item.day);
      const result = await this.publishRecordToDay(record, day);
      if (result.ok) {
        try {
          await updateTimelineOutboxState({
            recordId: item.recordId,
            state: 'sent',
            attempts: item.attempts,
            lastError: null,
            nextRetryAt: 0,
          });
        } catch {
          // Row may not exist in storage-less fallback.
        }
        await this.forgetPending(item.recordId);
        this.pendingNextRetry.delete(record.id);
        this.reportPublish({
          postId: record.id,
          ok: true,
          queued: false,
          flushed: true,
          ms: Date.now() - startedAt,
          saved: result.saved,
          day: result.day,
          chunk: result.chunk,
        });
        continue;
      }
      const attempts = item.attempts + 1;
      const permanent =
        attempts >= OUTBOX_MAX_ATTEMPTS || isPermanentPublishFailure(result.reason);
      const retryDelay = outboxBackoffMs(attempts);
      const nextRetryAt = permanent ? 0 : this.now() + retryDelay;
      try {
        await updateTimelineOutboxState({
          recordId: item.recordId,
          state: permanent ? 'failed_permanent' : 'pending',
          attempts,
          lastError: result.reason,
          nextRetryAt,
        });
      } catch {
        // Storage-less fallback still updates the in-memory mirror.
      }
      if (permanent) {
        this.pendingPublishes = this.pendingPublishes.filter(
          (entry) => entry.record.id !== record.id,
        );
        this.pendingNextRetry.delete(record.id);
      } else {
        this.pendingNextRetry.set(record.id, nextRetryAt);
      }
      if (!permanent && (earliestRetryMs === null || retryDelay < earliestRetryMs)) {
        earliestRetryMs = retryDelay;
      }
      this.reportPublish({
        postId: record.id,
        ok: false,
        queued: !permanent,
        flushed: true,
        ms: Date.now() - startedAt,
        reason: result.reason,
        day,
      });
      // Continue with the next entry: one failure must never head-block.
    }
    if (earliestRetryMs !== null) this.scheduleOutboxRetry(earliestRetryMs);
  }

  private scheduleOutboxRetry(delayMs: number): void {
    if (this.disposed || this.outboxRetryTimer !== null) return;
    this.outboxRetryTimer = setTimeout(() => {
      this.outboxRetryTimer = null;
      if (this.disposed) return;
      void this.flushPending();
    }, Math.max(1, delayMs));
    (this.outboxRetryTimer as unknown as { unref?: () => void }).unref?.();
  }

  disconnect(): void {
    this.disposed = true;
    this.listener = null;
    this.subscribed = false;
    this.subscribedBoardDay = null;
    this.subscribedBoardKeyHex = null;
    this.subscribedChunkKeys.clear();
    this.cancelReconnect();
    if (this.outboxRetryTimer !== null) {
      clearTimeout(this.outboxRetryTimer);
      this.outboxRetryTimer = null;
    }
    this.detachWakeListeners();
    this.stopRefreshLoop();
    const api = this.api;
    this.api = null;
    this.connected = false;
    this.connectPromise = null;
    this.settle(false);
    if (api !== null) {
      try {
        void api.disconnect(new DisconnectRequest()).catch(() => undefined);
      } catch {
        // Already closed.
      }
    }
  }
}
