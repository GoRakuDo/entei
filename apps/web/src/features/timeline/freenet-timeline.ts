/**
 * Freenet timeline transport — the P2P half of the Home feed.
 * ---------------------------------------------------------------------------
 * Phase 2 of `docs/FREENET_SOCIAL_TIMELINE.md`: the Home timeline reads and
 * writes a real Freenet contract through the local node's WebSocket API
 * (`ws://127.0.0.1:7509/v1/contract/command`).
 *
 * The contract (`crates/entei-freenet-contract`) stores one JSON object
 * (docs §10.15, v3):
 *
 *   { "posts": [{ "id", "author", "handle", "message", "created_at",
 *                 "parent", "pubkey", "sig" }],
 *     "likes": [{ "author", "liked_post_ids": [...], "updated_at",
 *                 "version", "pubkey", "sig" }] }
 *
 * `author` is the identity id (base58 of the author's key-set id), `handle` is
 * the signed display name, `parent` is the parent post's canonical id for a
 * reply (null for top-level), and `pubkey`/`sig` are the hex-encoded key set
 * and signature the contract verifies. A delta uses the same envelope with one
 * array omitted (`{"posts":[post]}` or `{"likes":[like_set]}`). `created_at`
 * is epoch **milliseconds**, matching `TimelinePost.createdAt`.
 *
 * **JS never builds or signs a wire post/like set.** The signing commands in
 * `src-tauri/src/freenet_identity.rs` build the canonical payloads through
 * `entei_freenet_contract::post_signing_payload` /
 * `like_set_signing_payload` and return the finished wire record, which is
 * published unchanged (`freenet-identity.ts`).
 *
 * Design rules:
 * - **Best effort, never fatal.** A missing local node is a normal state: every
 *   method resolves to an empty/false value instead of throwing, so the feed
 *   keeps working exactly as it did offline (no toasts, no error UI).
 * - **Reconnect forever.** A failed attempt is not the end of the session: the
 *   client retries with exponential backoff (1 s → 30 s, capped) until
 *   `disconnect()`, and a reconnect re-subscribes and re-GETs. A node that is
 *   still starting (the Android cold start compiles the contract before it
 *   listens) is therefore picked up instead of leaving the feed silently
 *   offline for the whole session.
 * - **Gets are serialized.** The stdlib carries NO request id: every response on
 *   one socket is matched to the oldest outstanding request, whatever contract it
 *   was for. Two concurrent gets would therefore resolve each other's response
 *   (and a get racing a subscribe could consume its reply). One queue, one
 *   outstanding get.
 * - **Notifications are only an optimisation.** A 60 s re-GET (and the re-GET
 *   after every reconnect) reconciles anything a dropped update notification
 *   missed.
 * - Parsing lives in the pure `parseFreenetState` / `mergeRemotePosts`
 *   helpers so the wire format is testable without a socket.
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
  FREENET_MAX_AVATAR_BYTES,
  FREENET_MAX_HANDLE_BYTES,
  FREENET_MAX_LIKED_POST_ID_BYTES,
  FREENET_MAX_LIKES_PER_SET,
  FREENET_MAX_LIKE_SETS,
  FREENET_MAX_MESSAGE_BYTES,
  FREENET_MAX_PARENT_BYTES,
  FREENET_MAX_PUBKEY_HEX_BYTES,
  FREENET_MAX_SIG_HEX_BYTES,
  truncateUtf8,
  utf8Length,
} from './freenet-limits';
import {
  mergePostsById,
  mergeTimelinePosts,
  type TimelineComment,
  type TimelinePost,
} from './timeline-store';
import {
  isShardCapacityError,
  isShardFullError,
  isShardMissingError,
  timelineShardLimit,
  timelineShards,
  writeShardCandidates,
  type TimelineShardDefinition,
  type TimelineShardKind,
  type TimelineShardOccupancy,
} from './timeline-shards';
import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '@/features/player/tauri-bridge';
import { trace } from '@/features/trace/trace-logger';
import {
  resolveTimelineTargets,
  type ResolvedTimelineTargets,
} from './freenet-directory';

/** Result of the Tauri command that PUTs the timeline contract onto the ring. */
export interface FreenetTimelineContractPutResult {
  ok: boolean;
  skipped: boolean;
  contract_id?: string;
  wasm_bytes?: number;
  error?: string | null;
}

const contractPutInFlight = new Set<string>();

/**
 * Ask the local node to PUT the timeline contract WASM onto the ring
 * (`freenet_timeline_contract_put`, idempotent: `skipped: true` when already
 * hosted). Fail-soft and non-blocking: trace only, never awaited by the
 * session. No-op outside Tauri (plain browser has no node).
 *
 * A non-default shard (`shardLabel` `"0"`, `"1"`, ...) is PUT with
 * `{ label: shardLabel }` so the node hosts that shard instance too. The
 * command is being extended in src-tauri: on an older command that does not
 * accept the argument the invoke rejects, which is traced and ignored
 * (fail-soft, existing behaviour unchanged). The default shard keeps the
 * no-argument call so the existing command signature works as before.
 */
function requestTimelineContractPut(shardLabel = ''): void {
  const inflightKey = shardLabel;
  if (!isTauri() || contractPutInFlight.has(inflightKey)) return;
  contractPutInFlight.add(inflightKey);
  const startedAt = Date.now();
  const request =
    shardLabel.length > 0
      ? invoke<FreenetTimelineContractPutResult>('freenet_timeline_contract_put', {
          label: shardLabel,
        })
      : invoke<FreenetTimelineContractPutResult>('freenet_timeline_contract_put');
  void request
    .then((result) => {
      const put = result ?? null;
      trace('home', 'freenet_timeline_contract_put', {
        ok: put?.ok === true,
        skipped: put?.skipped === true,
        ms: Date.now() - startedAt,
        ...(shardLabel.length > 0 ? { shard: shardLabel } : {}),
        ...(put?.wasm_bytes !== undefined ? { wasm_bytes: put.wasm_bytes } : {}),
        ...(typeof put?.error === 'string' && put.error.length > 0
          ? { reason: put.error.slice(0, 200) }
          : {}),
      });
    })
    .catch((error: unknown) => {
      trace('home', 'freenet_timeline_contract_put', {
        ok: false,
        skipped: false,
        ms: Date.now() - startedAt,
        ...(shardLabel.length > 0 ? { shard: shardLabel } : {}),
        reason: freenetErrorReason(error),
      });
    })
    .finally(() => {
      contractPutInFlight.delete(inflightKey);
    });
}

/**
 * The published timeline contract instance (default shard, empty parameters;
 * see docs §6.4 / §10.15 and `timeline-shards.ts` for the shard keys).
 */
export const FREENET_TIMELINE_CONTRACT_ID =
  'AA18pHL1JrKqnX33t1ttrv8ZKUHgW3CdmJE5iaBjxiN6';

/**
 * Timeline shard layout helpers (`resolveWriteShard`, shard keys). Re-exported
 * so callers who already import the transport get them from one place.
 */
export {
  FREENET_RETIRED_TIMELINE_CONTRACT_IDS,
  FREENET_TIMELINE_SHARD_CAPACITY,
  FREENET_TIMELINE_SHARD_IDS,
  FREENET_TIMELINE_SHARD_LABELS,
  isShardCapacityError,
  isShardFullError,
  isShardMissingError,
  resolveWriteShard,
  timelineShardContractId,
  timelineShardLimit,
  timelineShards,
  writeShardCandidates,
  type TimelineShardDefinition,
  type TimelineShardKind,
  type TimelineShardOccupancy,
} from './timeline-shards';

/** Directory (案内板) target resolution, re-exported for callers. */
export {
  FREENET_DIRECTORY_CACHE_TTL_MS,
  FREENET_DIRECTORY_STORAGE_KEY,
  fallbackTimelineTargets,
  resolveTimelineTargets,
  type ResolvedTimelineTargets,
} from './freenet-directory';

/**
 * Contract-side byte caps, re-exported from their single source
 * (`freenet-limits.ts`, shared with the composer budget in `timeline-store.ts`).
 * A delta that breaks either is rejected fail-closed by every replica, so the
 * client truncates BEFORE it publishes instead of discovering the rejection as
 * a silent no-op.
 */
export {
  FREENET_MAX_AUTHOR_BYTES,
  FREENET_MAX_AVATAR_BYTES,
  FREENET_MAX_HANDLE_BYTES,
  FREENET_MAX_LIKED_POST_ID_BYTES,
  FREENET_MAX_LIKES_PER_SET,
  FREENET_MAX_LIKE_SETS,
  FREENET_MAX_MESSAGE_BYTES,
  FREENET_MAX_PARENT_BYTES,
  FREENET_MAX_PUBKEY_HEX_BYTES,
  FREENET_MAX_SIG_HEX_BYTES,
  truncateUtf8,
  utf8Length,
};

/** Default local-node WebSocket endpoint. */
export const FREENET_TIMELINE_DEFAULT_WS_URL =
  'ws://127.0.0.1:7509/v1/contract/command';

/** How long one connection attempt waits for the socket's OPEN. */
export const FREENET_TIMELINE_CONNECT_TIMEOUT_MS = 5_000;

/** Reconciliation cadence for the re-GET fallback (Raven uses the same idea). */
export const FREENET_TIMELINE_REFRESH_MS = 60_000;

/** First reconnect delay (1 s), doubling per failed attempt. */
export const FREENET_TIMELINE_RECONNECT_BASE_MS = 1_000;

/** Reconnect ceiling: past this the loop keeps retrying every 2 m 30 s. */
export const FREENET_TIMELINE_RECONNECT_MAX_MS = 150_000;

/** Upward-only jitter, so a fleet of tabs does not retry in lockstep. */
export const FREENET_TIMELINE_RECONNECT_JITTER = 0.2;

/**
 * Delay before reconnect attempt `attempt` (0-based): 1 s, 2 s, 4 s, 8 s,
 * 16 s, 32 s, 64 s, 128 s, then 2 m 30 s for every attempt after that.
 *
 * Jitter is ADDITIVE and clamped to the ceiling, which keeps the schedule
 * monotonic (a later attempt never waits less than an earlier one) — a full
 * random jitter would break that and let a fresh client out-wait a retried one.
 */
export function freenetReconnectDelay(
  attempt: number,
  random: () => number = Math.random,
): number {
  const index = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  // The exponent is capped so `2 ** index` cannot reach Infinity.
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

/** Avatar shown for a post that arrived over the network. */
export const FREENET_REMOTE_AVATAR = '/avatars/1.webp';

/** A post/reply exactly as the contract stores it (`created_at` is epoch ms). */
export interface FreenetPost {
  /** Canonical id: hex of `blake3(author ‖ created_at_be ‖ len(parent) ‖ parent ‖ message)`. */
  id: string;
  /** Identity id: base58 of the author's key-set id (NOT a display name). */
  author: string;
  /** Signed display handle (`@yosia`). */
  handle: string;
  message: string;
  created_at: number;
  /** Parent post's canonical id for a reply; `null` = top-level post. */
  parent: string | null;
  /**
   * Per-post comment opt-in (docs/FREENET_ACTIVITY_AND_DECAY.md §3).
   * Optional/unsigned: absent = `false` (older records and pre-flag local
   * storage). A reply (`parent` non-null) must always be `false`.
   */
  comments_enabled?: boolean;
  /** Hex `VerifyingKeySet::to_bytes()`. */
  pubkey: string;
  /** Hex `SignatureSet::to_bytes()` over the canonical payload. */
  sig: string;
}

/** One identity's like state, as stored in the v3 contract (LWW per author). */
export interface FreenetLikeSet {
  /** Identity id: base58 of the liker's key-set id. */
  author: string;
  /** Canonical post ids currently liked (sorted ascending, unique). */
  liked_post_ids: string[];
  /** Last change, epoch milliseconds (secondary LWW key). */
  updated_at: number;
  /** Monotonic per-identity counter (primary LWW key). */
  version: number;
  /** Hex `VerifyingKeySet::to_bytes()`. */
  pubkey: string;
  /** Hex `SignatureSet::to_bytes()` over the like-set payload. */
  sig: string;
}

/** Contract state / delta envelope (v3): both collections, either may be empty. */
export interface FreenetTimelineState {
  posts: FreenetPost[];
  likes: FreenetLikeSet[];
}

/**
 * Local client-API token for this app process. The in-process node refuses any
 * client-API WebSocket that does not present it as `?nodeToken=`, so other
 * local processes cannot update/put/subscribe. Fetched once through the raw
 * `invoke` (never traced), kept in memory, never logged.
 */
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

/**
 * The node endpoint, overridable for a non-default local port
 * (`VITE_FREENET_TIMELINE_WS_URL`). Read lazily so a test can change the
 * environment before the first client is built. Appends the process's
 * `nodeToken` once fetched (the app's own node requires it).
 */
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

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

/**
 * Decode contract bytes to text. The node pads some payloads with NUL bytes, so
 * they are stripped before parsing rather than left to break `JSON.parse`.
 */
function decodeBytes(bytes: number[] | Uint8Array | null | undefined): string {
  if (bytes === null || bytes === undefined) return '';
  const view = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  return textDecoder.decode(view).replace(/\x00/g, '');
}

/** Lowercase hex of an even length (the encoding the Rust side emits). */
function isLowerHex(value: string): boolean {
  return value.length > 0 && value.length % 2 === 0 && /^[0-9a-f]+$/.test(value);
}

/**
 * A canonical post id shape: exactly 64 lowercase hex chars. Mirrors the
 * contract's `is_canonical_post_id_hex` (liked ids and reply parents).
 */
export function isCanonicalPostIdHex(value: string): boolean {
  return (
    value.length === FREENET_MAX_LIKED_POST_ID_BYTES && /^[0-9a-f]{64}$/.test(value)
  );
}

/**
 * Human-readable failure reason for the trace journal: the message of an
 * Error / a host `{ cause }` object / a string, clipped so a giant payload
 * cannot bloat the log. Never throws (tracing is best-effort).
 */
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

/** Validate and narrow one wire post; `null` when a field is missing or out of
 * bounds.
 *
 * This is fail-closed to mirror the contract (`docs` §10.3): a post from the
 * pre-signature wire format (no `handle`/`pubkey`/`sig`) is dropped rather
 * than shown, and an over-cap post is dropped rather than truncated — cutting
 * a signed message would display text no signature covers. "`pubkey`/`sig`
 * 欠如（旧形式）を拒否" is exactly this rule.
 */
export function parseSignedFreenetPost(value: unknown): FreenetPost | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const author = typeof raw.author === 'string' ? raw.author.trim() : '';
  const handle = typeof raw.handle === 'string' ? raw.handle.trim() : '';
  // The body keeps its surrounding spaces (they are part of what was signed);
  // only the blank check below trims, exactly like the contract.
  const message = typeof raw.message === 'string' ? raw.message : '';
  const pubkey = typeof raw.pubkey === 'string' ? raw.pubkey.trim() : '';
  const sig = typeof raw.sig === 'string' ? raw.sig.trim() : '';
  const createdAt = raw.created_at;
  // v3: parent is null/absent/empty (top-level) or a 64-lowercase-hex id.
  const rawParent = raw.parent;
  let parent: string | null = null;
  if (rawParent !== undefined && rawParent !== null && rawParent !== '') {
    if (typeof rawParent !== 'string') return null;
    if (!isCanonicalPostIdHex(rawParent) || rawParent.length > FREENET_MAX_PARENT_BYTES) {
      return null;
    }
    if (rawParent === id) return null;
    parent = rawParent;
  }
  if (id.length === 0) return null;
  if (author.length === 0 || utf8Length(author) > FREENET_MAX_AUTHOR_BYTES) {
    return null;
  }
  if (handle.length === 0 || utf8Length(handle) > FREENET_MAX_HANDLE_BYTES) {
    return null;
  }
  if (message.trim().length === 0 || utf8Length(message) > FREENET_MAX_MESSAGE_BYTES) {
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
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) {
    return null;
  }
  const commentsEnabled = raw.comments_enabled === true;
  return {
    id,
    author,
    handle,
    message,
    created_at: createdAt,
    parent,
    comments_enabled: commentsEnabled,
    pubkey,
    sig,
  };
}

/**
 * Validate and narrow one wire like set (fail-closed, mirroring the v3
 * contract): author/pubkey/sig shapes and caps, `updated_at`/`version` non-
 * negative finite integers, and `liked_post_ids` a sorted unique list of
 * canonical 64-hex post ids within `MAX_LIKES_PER_SET`.
 */
export function parseSignedFreenetLikeSet(value: unknown): FreenetLikeSet | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  const author = typeof raw.author === 'string' ? raw.author.trim() : '';
  const pubkey = typeof raw.pubkey === 'string' ? raw.pubkey.trim() : '';
  const sig = typeof raw.sig === 'string' ? raw.sig.trim() : '';
  const updatedAt = raw.updated_at;
  const version = raw.version;
  if (author.length === 0 || utf8Length(author) > FREENET_MAX_AUTHOR_BYTES) {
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
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt < 0) {
    return null;
  }
  if (typeof version !== 'number' || !Number.isFinite(version) || version < 0) {
    return null;
  }
  if (!Array.isArray(raw.liked_post_ids)) return null;
  if (raw.liked_post_ids.length > FREENET_MAX_LIKES_PER_SET) return null;
  const liked: string[] = [];
  let previous: string | null = null;
  for (const item of raw.liked_post_ids) {
    if (typeof item !== 'string' || !isCanonicalPostIdHex(item)) return null;
    // Strictly ascending == sorted + unique (canonical signed form).
    if (previous !== null && previous >= item) return null;
    previous = item;
    liked.push(item);
  }
  return {
    author,
    liked_post_ids: liked,
    updated_at: updatedAt,
    version,
    pubkey,
    sig,
  };
}

/**
 * Compare two strings by their UTF-8 bytes — the order the CONTRACT compares
 * them in (Rust `String` ordering is byte ordering). JavaScript's `<` compares
 * UTF-16 code units, which disagrees for astral characters versus BMP
 * characters above U+E000, so using it here would let two peers pick different
 * winners for the same post id and diverge.
 */
function compareUtf8(a: string, b: string): number {
  if (a === b) return 0;
  const left = textEncoder.encode(a);
  const right = textEncoder.encode(b);
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    if (left[index] !== right[index]) {
      return (left[index] as number) < (right[index] as number) ? -1 : 1;
    }
  }
  return left.length < right.length ? -1 : 1;
}

/**
 * Parse status of contract state bytes: `ok` (readable v3 envelope), `empty`
 * (no bytes yet — the contract was never published) or `invalid` (corrupt JSON,
 * retired v2 bare array/object, or a non-envelope value). Callers MUST NOT
 * treat `invalid` as `empty`: emitting `{posts:[],likes:[]}` would wipe the
 * existing feed/cache, so an invalid state is ignored (kept as-is).
 */
export type FreenetTimelineStateKind = 'empty' | 'ok' | 'invalid';

export interface FreenetTimelineStateParseResult {
  kind: FreenetTimelineStateKind;
  state: FreenetTimelineState;
}

const EMPTY_TIMELINE_STATE_VALUE: FreenetTimelineState = { posts: [], likes: [] };

/**
 * Parse contract state bytes and report whether they were empty, readable, or
 * invalid. Only the v3 object envelope `{ posts: [...], likes: [...] }` is
 * accepted; a v2 bare array is `invalid` (never dropped as if empty).
 */
export function parseFreenetTimelineStateDetailed(
  bytes: number[] | Uint8Array | null | undefined,
): FreenetTimelineStateParseResult {
  const text = decodeBytes(bytes).trim();
  if (text.length === 0) {
    return { kind: 'empty', state: { ...EMPTY_TIMELINE_STATE_VALUE } };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { kind: 'invalid', state: { ...EMPTY_TIMELINE_STATE_VALUE } };
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed)
  ) {
    return { kind: 'invalid', state: { ...EMPTY_TIMELINE_STATE_VALUE } };
  }
  const raw = parsed as Record<string, unknown>;
  if (!Array.isArray(raw.posts) && !Array.isArray(raw.likes)) {
    return { kind: 'invalid', state: { ...EMPTY_TIMELINE_STATE_VALUE } };
  }
  const posts: FreenetPost[] = [];
  if (Array.isArray(raw.posts)) {
    for (const item of raw.posts) {
      const post = parseSignedFreenetPost(item);
      if (post !== null) posts.push(post);
    }
  }
  const likes: FreenetLikeSet[] = [];
  if (Array.isArray(raw.likes)) {
    for (const item of raw.likes) {
      const likeSet = parseSignedFreenetLikeSet(item);
      if (likeSet !== null) likes.push(likeSet);
    }
  }
  return { kind: 'ok', state: { posts, likes } };
}

/**
 * Parse v3 contract state bytes into posts + like sets. Returns empty
 * collections for anything unreadable (existing contract); use
 * `parseFreenetTimelineStateDetailed` when empty vs invalid must be told apart.
 */
export function parseFreenetTimelineState(
  bytes: number[] | Uint8Array | null | undefined,
): FreenetTimelineState {
  return parseFreenetTimelineStateDetailed(bytes).state;
}

/**
 * Posts-only view of contract state (kept for the feed pipeline). Accepts the
 * v3 envelope `{ posts, likes }`; a bare array/single post from v2 parses to
 * `[]` because the contract no longer emits it.
 */
export function parseFreenetState(
  bytes: number[] | Uint8Array | null | undefined,
): FreenetPost[] {
  return parseFreenetTimelineState(bytes).posts;
}

/** Wire post → the feed's post shape (handle displayed, avatar defaulted). */
export function freenetPostToTimelinePost(post: FreenetPost): TimelinePost {
  return {
    id: post.id,
    // `author` is now the identity id (base58 key-set hash), so the display
    // name comes from the signed `handle` instead.
    authorName: post.handle,
    // The wire handle is already `@slug` (`deriveHandle` output, computed by
    // the composer before signing), so it is used verbatim — re-deriving it
    // would double the `@`.
    authorHandle: post.handle.startsWith('@') ? post.handle : `@${post.handle}`,
    // The signing identity id. Only this id can tell "my own post echoing
    // back" from "someone else posted the same text at the same millisecond"
    // (`mergeFeedPosts`).
    authorId: post.author,
    avatar: FREENET_REMOTE_AVATAR,
    message: post.message,
    createdAt: post.created_at,
    // v3 reply link: only carried when this post is a reply.
    ...(post.parent !== null ? { parentId: post.parent } : {}),
    // Per-post comment opt-in (absent on the wire = false).
    commentsEnabled: post.comments_enabled === true,
    // Wire fields so `postWins` matches the contract's total order exactly:
    // the raw wire handle is compared, NOT the display-normalized `@handle`.
    wireHandle: post.handle,
    sig: post.sig,
    pubkey: post.pubkey,
  };
}

/**
 * The contract's winner rule, applied to feed posts.
 *
 * `crates/entei-freenet-contract` resolves two bodies claiming one id by the
 * total order
 * `(created_at, author, message, parent, handle, sig, pubkey)` — a pure
 * function of the two records, so every replica picks the same winner
 * regardless of arrival order. This mirrors it exactly: `author` is the
 * identity id (`authorId`, NOT the display handle), string comparison is UTF
 * 8 byte order, and missing local-only fields compare as `''`.
 */
function postWins(candidate: TimelinePost, current: TimelinePost): boolean {
  if (candidate.createdAt !== current.createdAt) {
    return candidate.createdAt > current.createdAt;
  }
  const candidateFields = [
    candidate.authorId ?? '',
    candidate.message,
    candidate.parentId ?? '',
    // Raw wire handle (contract compares `handle` verbatim); local rows have
    // no wire handle, so fall back to the display handle.
    candidate.wireHandle ?? candidate.authorHandle,
    candidate.sig ?? '',
    candidate.pubkey ?? '',
  ];
  const currentFields = [
    current.authorId ?? '',
    current.message,
    current.parentId ?? '',
    current.wireHandle ?? current.authorHandle,
    current.sig ?? '',
    current.pubkey ?? '',
  ];
  for (let index = 0; index < candidateFields.length; index += 1) {
    const by = compareUtf8(
      candidateFields[index] as string,
      currentFields[index] as string,
    );
    if (by !== 0) return by > 0;
  }
  // `comments_enabled` is LAST in the contract's total order; compare as a
  // boolean (`false < true`), never as a stringified value.
  const candidateComments = candidate.commentsEnabled === true;
  const currentComments = current.commentsEnabled === true;
  if (candidateComments !== currentComments) return candidateComments;
  return false;
}

/**
 * Union remote posts into the feed list by id, using the contract's winner rule
 * so a re-delivered or conflicting copy converges the way every other replica
 * converges. Newest first.
 *
 * Remote posts are not persisted, so this runs on every notification.
 */
export function mergeRemotePosts(
  base: readonly TimelinePost[],
  remote: readonly TimelinePost[],
): TimelinePost[] {
  const byId = new Map<string, TimelinePost>();
  for (const post of base) byId.set(post.id, post);
  for (const post of remote) {
    const current = byId.get(post.id);
    if (current === undefined || postWins(post, current)) {
      byId.set(post.id, post);
    }
  }
  return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt);
}

/* ------------------------------------------------------------------------ */
/* Feed composition                                                          */
/* ------------------------------------------------------------------------ */

/**
 * The Home feed: this device's posts (plus the bundled seeds) and everything
 * that arrived over Freenet, unioned by id with the LOCAL copy winning, then
 * sorted newest first.
 *
 * Local wins deliberately. A post this device wrote comes back over the network
 * carrying only its wire fields — the display name is the derived handle and
 * there is no avatar — so a remote-wins merge would silently rewrite the
 * reader's own post from `Yosia` / their chosen avatar into `@yosia` /
 * `/avatars/1.webp` the moment the 60 s re-GET returned it. The remote copy
 * still supplies every id this device has never seen, which is the only thing
 * it knows that local does not.
 *
 * A network copy of our OWN post also has a different id than the local row:
 * the local store's id is assigned by SQLite (or `local-…` in the browser),
 * while the wire id is the canonical `blake3(author ‖ created_at_be ‖ message)`
 * the signer computed (docs §10.3). So an id-only union would show every post
 * twice once it echoes back.
 *
 * The echo test is therefore two-sided and identity-based:
 *
 *  1. a local post that carries an `authorId` claims
 *     `(createdAt, message, authorId)`;
 *  2. with the device's own identity (`selfAuthorId`, from
 *     `freenet_identity_status`) a remote post signed by that identity whose
 *     `(createdAt, message)` matches a local post is also an echo — this is the
 *     path that survives a restart, because a local row read back from storage
 *     has no `authorId`.
 *
 * Keying on the SIGNING IDENTITY (never on the display fields alone) is
 * deliberate: `handle` is self-declared, so a different person may legitimately
 * post the same text in the same millisecond under the same handle, and a
 * `(createdAt, handle, message)` key would silently swallow their post as
 * "mine".
 */
export interface MergeFeedOptions {
  /**
   * This device's Freenet identity id, when it has one. Lets an echo of our own
   * post be recognised even when the local row predates the identity tag.
   */
  selfAuthorId?: string | null;
}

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

/* ------------------------------------------------------------------------ */
/* v3 replies and LikeSets                                                  */
/* ------------------------------------------------------------------------ */

/** Compare two string arrays lexicographically (UTF-8 order, then length). */
function compareStringLists(
  candidate: readonly string[],
  current: readonly string[],
): number {
  const shared = Math.min(candidate.length, current.length);
  for (let index = 0; index < shared; index += 1) {
    const by = compareUtf8(candidate[index] as string, current[index] as string);
    if (by !== 0) return by;
  }
  return candidate.length - current.length;
}

/**
 * Contract LWW winner for two like sets of the SAME author: `version` is the
 * primary key, `updated_at` the secondary, then `liked_post_ids` and `sig` as
 * the total-order tie-break (docs §10.15.5).
 */
function likeSetWins(candidate: FreenetLikeSet, current: FreenetLikeSet): boolean {
  if (candidate.version !== current.version) {
    return candidate.version > current.version;
  }
  if (candidate.updated_at !== current.updated_at) {
    return candidate.updated_at > current.updated_at;
  }
  const byIds = compareStringLists(candidate.liked_post_ids, current.liked_post_ids);
  if (byIds !== 0) return byIds > 0;
  return compareUtf8(candidate.sig, current.sig) > 0;
}

/**
 * Winner rule for two wire posts claiming the same id — the contract's total
 * order `(created_at, author, message, parent, handle, sig, pubkey)` in UTF-8
 * byte order (used when merging shards that both hold the same id).
 */
function wirePostWins(candidate: FreenetPost, current: FreenetPost): boolean {
  if (candidate.created_at !== current.created_at) {
    return candidate.created_at > current.created_at;
  }
  const candidateFields = [
    candidate.author,
    candidate.message,
    candidate.parent ?? '',
    candidate.handle,
    candidate.sig,
    candidate.pubkey,
  ];
  const currentFields = [
    current.author,
    current.message,
    current.parent ?? '',
    current.handle,
    current.sig,
    current.pubkey,
  ];
  for (let index = 0; index < candidateFields.length; index += 1) {
    const by = compareUtf8(
      candidateFields[index] as string,
      currentFields[index] as string,
    );
    if (by !== 0) return by > 0;
  }
  const candidateComments = candidate.comments_enabled === true;
  const currentComments = current.comments_enabled === true;
  if (candidateComments !== currentComments) return candidateComments;
  return false;
}

/** Merge wire posts from several shards by id (contract winner), order kept. */
function mergeShardPosts(lists: readonly (readonly FreenetPost[])[]): FreenetPost[] {
  const byId = new Map<string, FreenetPost>();
  for (const list of lists) {
    for (const post of list) {
      const current = byId.get(post.id);
      if (current === undefined || wirePostWins(post, current)) {
        byId.set(post.id, post);
      }
    }
  }
  return [...byId.values()];
}

/** Resolve the winning LikeSet per author across a list of records. */
export function resolveWinningLikeSets(
  likes: readonly FreenetLikeSet[],
): FreenetLikeSet[] {
  const byAuthor = new Map<string, FreenetLikeSet>();
  for (const candidate of likes) {
    const current = byAuthor.get(candidate.author);
    if (current === undefined || likeSetWins(candidate, current)) {
      byAuthor.set(candidate.author, candidate);
    }
  }
  return [...byAuthor.values()];
}

/** Merge incoming LikeSets into the known list, keeping the LWW winner per author. */
export function mergeLikeSets(
  current: readonly FreenetLikeSet[],
  incoming: readonly FreenetLikeSet[],
): FreenetLikeSet[] {
  return resolveWinningLikeSets([...current, ...incoming]);
}

/** The winning LikeSet of one author, or `null` when that author has none. */
export function winningLikeSetForAuthor(
  likes: readonly FreenetLikeSet[],
  authorId: string,
): FreenetLikeSet | null {
  return (
    resolveWinningLikeSets(likes).find((item) => item.author === authorId) ?? null
  );
}

/**
 * Set or clear one canonical post id in a LikeSet's sorted unique id list —
 * the desired state, never a blind toggle (so a legacy-fallback press and the
 * published LikeSet can never disagree).
 */
export function setLikedPostId(
  ids: readonly string[],
  postId: string,
  liked: boolean,
): string[] {
  const next = liked
    ? [...ids, postId]
    : ids.filter((id) => id !== postId);
  return [...new Set(next)].sort();
}

function sameIdList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/** Inputs for deriving one post's displayed like state (pure, testable). */
export interface PostLikeStateInput {
  /** Feed post id (local row id or canonical id). */
  postId: string;
  /** Canonical Freenet post id, or `null` when the mapping is not known yet. */
  canonicalId: string | null;
  /** Winning LikeSets per author (v3 contract state). */
  winningLikeSets: readonly FreenetLikeSet[];
  /** This device's signing identity id, when known. */
  selfAuthorId: string | null;
  /** Own person box likes view (reflection-only), or `null` when absent. */
  bundleLikedPostIds: readonly string[] | null;
  /** Local legacy/fallback liked ids. */
  legacyLikedIds: readonly string[];
  /** Dev seed baseline for this post (0 when seeds are disabled). */
  seedBaseline: number;
}

/**
 * Derive one post's like state and count.
 *
 * The v3 LikeSet is the contract's source of truth: when this identity has a
 * winning LikeSet, it decides `ownLiked` and the person box likes view is only
 * a fallback for when no LikeSet exists yet. Count = seed baseline + one per
 * winning LikeSet containing the post + own fallback like (never double-counted
 * against our own LikeSet).
 */
export function derivePostLikeState(
  input: PostLikeStateInput,
): { liked: boolean; count: number } {
  const canonicalId = input.canonicalId;
  const ownSet =
    input.selfAuthorId === null
      ? undefined
      : input.winningLikeSets.find(
          (item) => item.author === input.selfAuthorId,
        );
  const ownInSets =
    canonicalId !== null &&
    ownSet !== undefined &&
    ownSet.liked_post_ids.includes(canonicalId);
  const ownInBundle =
    canonicalId !== null &&
    input.bundleLikedPostIds !== null &&
    input.bundleLikedPostIds.includes(canonicalId);
  // Contract LikeSet wins; the box view is only used when no own LikeSet exists.
  const ownLiked = ownSet !== undefined ? ownInSets : ownInBundle;
  const likeSetCount =
    canonicalId === null
      ? 0
      : input.winningLikeSets.filter((item) =>
          item.liked_post_ids.includes(canonicalId),
        ).length;
  const otherLikeSetCount = likeSetCount - (ownInSets ? 1 : 0);
  const legacyLiked =
    input.legacyLikedIds.includes(input.postId) ||
    (canonicalId !== null && input.legacyLikedIds.includes(canonicalId));
  const liked = ownLiked || legacyLiked;
  const count =
    input.seedBaseline +
    otherLikeSetCount +
    (ownLiked ? 1 : 0) +
    (legacyLiked && !ownLiked ? 1 : 0);
  return { liked, count };
}

/** Identity facts the publish helpers need (injected so they stay testable). */
export interface TimelinePublishIdentity {
  unlocked: boolean;
  authorId: string | null;
}

/** Injected deps for publishing a like-set update. */
export interface PublishTimelineLikeDeps {
  client: Pick<FreenetTimelineClient, 'publishLikeSet'> | null;
  /**
   * Read the contract's CURRENT LikeSets (one GET). `null` means the read
   * failed and the publish must not proceed on stale version knowledge.
   */
  readLikeSets: () => Promise<readonly FreenetLikeSet[] | null>;
  fetchStatus: () => Promise<TimelinePublishIdentity | null>;
  signLikeSet: (input: {
    liked_post_ids: string[];
    updated_at: number;
    version: number;
    /** Author the LIKE belongs to; Rust refuses to sign under another key. */
    expectedAuthorId?: string;
  }) => Promise<FreenetLikeSet | null>;
}

/** Injected deps for publishing a reply post. */
export interface PublishTimelineReplyDeps {
  client: Pick<FreenetTimelineClient, 'publishPost'> | null;
  fetchStatus: () => Promise<TimelinePublishIdentity | null>;
  signPost: (input: {
    created_at: number;
    handle: string;
    message: string;
    parent?: string | null;
    authorId: string | null;
    expectedAuthorId?: string;
  }) => Promise<FreenetPost | null>;
  /**
   * Durable fallback queue used when no client instance exists yet: the signed
   * reply is stored so the next live session flushes it instead of losing it.
   */
  queuePost?: (post: FreenetPost) => boolean;
}

export interface PublishTimelineLikeResult {
  likeSet: FreenetLikeSet | null;
  published: boolean;
  reason?: string;
}

/**
 * Shared LikeSet publish core: read the contract's current LikeSets (GET), pick
 * the newest revision between contract and local cache, and hand the computed
 * desired id list to sign+publish with `version = max(contract, local) + 1`.
 */
async function publishLikeSetDesired(
  input: {
    localLikeSets: readonly FreenetLikeSet[];
    now: number;
    computeIds: (base: readonly string[]) => string[];
  },
  deps: PublishTimelineLikeDeps,
): Promise<PublishTimelineLikeResult> {
  const status = await deps.fetchStatus();
  if (status === null || !status.unlocked || status.authorId === null) {
    return { likeSet: null, published: false, reason: 'no-identity' };
  }
  let contractLikes: readonly FreenetLikeSet[] | null;
  try {
    contractLikes = await deps.readLikeSets();
  } catch {
    contractLikes = null;
  }
  if (contractLikes === null) {
    return { likeSet: null, published: false, reason: 'state-unavailable' };
  }
  // Re-check the identity AFTER the GET await: an identity switch/lock while
  // the read was in flight must not sign the old author's list with another
  // key (same guard as `flushPendingTimelineLikes`).
  let statusAfterGet: TimelinePublishIdentity | null = null;
  try {
    statusAfterGet = await deps.fetchStatus();
  } catch {
    statusAfterGet = null;
  }
  if (
    statusAfterGet === null ||
    !statusAfterGet.unlocked ||
    statusAfterGet.authorId === null
  ) {
    return { likeSet: null, published: false, reason: 'no-identity' };
  }
  if (statusAfterGet.authorId !== status.authorId) {
    return { likeSet: null, published: false, reason: 'identity-changed' };
  }
  const contractPrevious = winningLikeSetForAuthor(contractLikes, status.authorId);
  const localPrevious = winningLikeSetForAuthor(input.localLikeSets, status.authorId);
  let previous: FreenetLikeSet | null = contractPrevious;
  if (
    localPrevious !== null &&
    (previous === null || likeSetWins(localPrevious, previous))
  ) {
    previous = localPrevious;
  }
  const baseIds = previous?.liked_post_ids ?? [];
  const nextIds = input.computeIds(baseIds);
  if (previous !== null && sameIdList(nextIds, previous.liked_post_ids)) {
    // "No change" is only true when the CONTRACT already holds this state: a
    // newer local cache value that never reached the contract must still be
    // signed and published instead of being reported as already published.
    if (
      contractPrevious !== null &&
      sameIdList(nextIds, contractPrevious.liked_post_ids)
    ) {
      return { likeSet: contractPrevious, published: true };
    }
  }
  if (previous === null && nextIds.length === 0) {
    return { likeSet: null, published: true };
  }
  if (nextIds.length > FREENET_MAX_LIKES_PER_SET) {
    return { likeSet: null, published: false, reason: 'too-many-likes' };
  }
  const version = (previous?.version ?? 0) + 1;
  const updated_at = Math.max(input.now, previous?.updated_at ?? 0);
  let signed: FreenetLikeSet | null = null;
  try {
    signed = await deps.signLikeSet({
      liked_post_ids: nextIds,
      updated_at,
      version,
      expectedAuthorId: status.authorId,
    });
  } catch {
    signed = null;
  }
  if (signed === null) {
    return { likeSet: null, published: false, reason: 'sign-failed' };
  }
  if (deps.client === null) {
    return { likeSet: signed, published: false, reason: 'offline' };
  }
  let published = false;
  try {
    published = await deps.client.publishLikeSet(signed);
  } catch {
    published = false;
  }
  return published
    ? { likeSet: signed, published: true }
    : { likeSet: signed, published: false, reason: 'publish-failed' };
}

/** Canonical (64-hex) deduplicated ids from an arbitrary legacy id list. */
function canonicalLikedIds(ids: readonly string[]): string[] {
  return [...new Set(ids.filter((id) => isCanonicalPostIdHex(id)))].sort();
}

/**
 * Canonicalize the legacy local liked-id list using the local-id → canonical
 * post-id map: canonical ids pass through, mapped local row ids resolve to
 * their canonical id, and anything else (dev seeds, unpublished local rows) is
 * dropped. Shared by like publish (legacy fold) and migration so the set that
 * is folded into the LikeSet is exactly the set pruned from the local store.
 */
export function canonicalLegacyLikeIds(
  legacyIds: readonly string[],
  canonicalIds: Readonly<Record<string, string>>,
): string[] {
  const resolved = new Set<string>();
  for (const id of legacyIds) {
    if (isCanonicalPostIdHex(id)) {
      resolved.add(id);
      continue;
    }
    const mapped = canonicalIds[id];
    if (mapped !== undefined && isCanonicalPostIdHex(mapped)) {
      resolved.add(mapped);
    }
  }
  return [...resolved].sort();
}

/**
 * Legacy liked ids that are now represented in the v3 LikeSet and can be
 * pruned from the local fallback store (canonical ids and mapped local rows).
 */
export function pruneMigratedLikedIds(
  legacyIds: readonly string[],
  canonicalIds: Readonly<Record<string, string>>,
): string[] {
  return legacyIds.filter((id) => {
    if (isCanonicalPostIdHex(id)) return false;
    const mapped = canonicalIds[id];
    return mapped === undefined || !isCanonicalPostIdHex(mapped);
  });
}

/**
 * Publish this identity's LikeSet so `postId` is in the DESIRED state
 * (`liked: true` = add, `liked: false` = remove). The base is the contract's
 * current winning set (GET before signing) union any not-yet-migrated legacy
 * canonical ids, so a legacy-fallback press is folded into the LikeSet instead
 * of being blindly toggled against the wrong state.
 */
export async function publishTimelineLike(
  input: {
    postId: string;
    liked: boolean;
    /** Legacy local liked ids to fold into the base before applying `liked`. */
    legacyIds?: readonly string[];
    likeSets: readonly FreenetLikeSet[];
    now: number;
  },
  deps: PublishTimelineLikeDeps,
): Promise<PublishTimelineLikeResult> {
  if (!isCanonicalPostIdHex(input.postId)) {
    return { likeSet: null, published: false, reason: 'invalid-id' };
  }
  const legacy = canonicalLikedIds(input.legacyIds ?? []);
  return publishLikeSetDesired(
    {
      localLikeSets: input.likeSets,
      now: input.now,
      computeIds: (base) =>
        setLikedPostId(
          [...new Set([...base, ...legacy])],
          input.postId,
          input.liked,
        ),
    },
    deps,
  );
}

export interface PublishTimelineReplyResult {
  signed: FreenetPost | null;
  published: boolean;
  /** True when the signed reply went into the durable queue instead of now. */
  queued?: boolean;
  reason?: string;
}

/**
 * Sign and publish one reply against its parent's canonical id (`parent` is
 * part of the signed v3 payload, so it can never be re-parented).
 */
export async function publishTimelineReply(
  input: {
    parentCanonicalId: string;
    message: string;
    handle: string;
    createdAt: number;
  },
  deps: PublishTimelineReplyDeps,
): Promise<PublishTimelineReplyResult> {
  if (!isCanonicalPostIdHex(input.parentCanonicalId)) {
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
  let signed: FreenetPost | null = null;
  try {
    signed = await deps.signPost({
      created_at: input.createdAt,
      handle: input.handle,
      message,
      parent: input.parentCanonicalId,
      authorId: status.authorId,
      expectedAuthorId: status.authorId,
    });
  } catch {
    signed = null;
  }
  if (signed === null) {
    return { signed: null, published: false, reason: 'sign-failed' };
  }
  if (deps.client === null) {
    let queued = false;
    try {
      queued = deps.queuePost?.(signed) ?? false;
    } catch {
      queued = false;
    }
    return queued
      ? { signed, published: false, queued: true, reason: 'queued' }
      : { signed, published: false, reason: 'offline' };
  }
  let published = false;
  try {
    published = await deps.client.publishPost(signed);
  } catch {
    published = false;
  }
  return published
    ? { signed, published: true }
    : { signed, published: false, reason: 'publish-failed' };
}

export interface MigrateLegacyLikeSetResult {
  /** Signed/stored LikeSet to adopt, or `null` when nothing could be signed. */
  likeSet: FreenetLikeSet | null;
  /** True once the legacy ids are represented in the contract LikeSet. */
  migrated: boolean;
  /** Legacy ids that could not be placed in a LikeSet (non-canonical ids). */
  dropped: number;
  reason?: string;
}

/**
 * Carry the legacy local `likedIds` into the v3 LikeSet: canonicalize, union
 * with the author's current winning set (contract GET + local cache), sign and
 * publish. Non-canonical ids (seeds, local row ids) cannot live in a LikeSet
 * and are reported as `dropped` (counted once per distinct id).
 */
export async function migrateLegacyLikeSet(
  input: {
    legacyIds: readonly string[];
    likeSets: readonly FreenetLikeSet[];
    now: number;
  },
  deps: PublishTimelineLikeDeps,
): Promise<MigrateLegacyLikeSetResult> {
  const nonCanonical = new Set(
    input.legacyIds.filter((id) => !isCanonicalPostIdHex(id)),
  );
  const dropped = nonCanonical.size;
  const canonical = canonicalLikedIds(input.legacyIds);
  if (canonical.length === 0) {
    return { likeSet: null, migrated: false, dropped };
  }
  const result = await publishLikeSetDesired(
    {
      localLikeSets: input.likeSets,
      now: input.now,
      computeIds: (base) =>
        [...new Set([...base, ...canonical])].sort(),
    },
    deps,
  );
  if (result.published) {
    return { likeSet: result.likeSet, migrated: true, dropped };
  }
  // Not migrated: the signed value MUST NOT be adopted by callers (only the
  // contract's state is authoritative), so return no likeSet on failure.
  return {
    likeSet: null,
    migrated: false,
    dropped,
    ...(result.reason !== undefined ? { reason: result.reason } : {}),
  };
}

/* ------------------------------------------------------------------------ */
/* Durable pending-like queue (offline desired state)                       */
/* ------------------------------------------------------------------------ */

/** One like press waiting to reach the contract (desired state, not a toggle). */
export interface PendingLikeEntry {
  /** Canonical post id the press applies to (64-hex). */
  postId: string;
  /** Desired state: true = liked, false = not liked. */
  liked: boolean;
  /** Epoch ms when the press was queued (ordering / supersede marker). */
  queuedAt: number;
  /**
   * Identity id that made the press: a queued like is only ever published
   * under the identity that pressed it (never re-signed by another identity).
   */
  authorId: string;
}

/** Persistence port for the pending-like queue (injectable for tests). */
export interface FreenetPendingLikeStore {
  load(): PendingLikeEntry[];
  save(entries: readonly PendingLikeEntry[]): void;
}

/** localStorage key for the durable pending-like queue. */
export const FREENET_PENDING_LIKES_KEY = 'entei.freenet.pending-likes.v1';

/** Quarantine key for raw pending-like entries that failed validation. */
export const FREENET_PENDING_LIKES_QUARANTINE_KEY =
  'entei.freenet.pending-likes.quarantine';

/** Validate one stored entry; `null` when invalid. */
function parsePendingLikeEntry(value: unknown): PendingLikeEntry | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  const postId = typeof raw.postId === 'string' ? raw.postId : '';
  if (!isCanonicalPostIdHex(postId)) return null;
  if (typeof raw.liked !== 'boolean') return null;
  const authorId = typeof raw.authorId === 'string' ? raw.authorId : '';
  if (authorId.length === 0 || utf8Length(authorId) > FREENET_MAX_AUTHOR_BYTES) {
    return null;
  }
  const queuedAt =
    typeof raw.queuedAt === 'number' && Number.isFinite(raw.queuedAt)
      ? raw.queuedAt
      : 0;
  return { postId, liked: raw.liked, queuedAt, authorId };
}

/**
 * localStorage-backed pending-like queue (fail-soft, mirrors the pending
 * publish store): unreadable payloads are quarantined and never leave the
 * queue permanently unwritable — the next save recovers the key while the
 * original payload stays in the quarantine key.
 */
export function createLocalStoragePendingLikeStore(
  storage?: FreenetKeyValueStorage | null,
): FreenetPendingLikeStore | null {
  const resolved =
    storage !== undefined
      ? storage
      : typeof localStorage !== 'undefined'
        ? localStorage
        : null;
  if (resolved === null) return null;
  return {
    load() {
      try {
        const raw = resolved.getItem(FREENET_PENDING_LIKES_KEY);
        if (raw === null) return [];
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          quarantinePendingRaw(
            resolved,
            raw,
            FREENET_PENDING_LIKES_QUARANTINE_KEY,
          );
          return [];
        }
        if (!Array.isArray(parsed)) {
          quarantinePendingRaw(
            resolved,
            raw,
            FREENET_PENDING_LIKES_QUARANTINE_KEY,
          );
          return [];
        }
        const entries: PendingLikeEntry[] = [];
        const seen = new Map<string, number>();
        for (const item of parsed) {
          const entry = parsePendingLikeEntry(item);
          if (entry === null) {
            // Quarantine the raw item (e.g. a legacy entry with no authorId)
            // before it is dropped by the next save.
            try {
              quarantinePendingRaw(
                resolved,
                JSON.stringify(item),
                FREENET_PENDING_LIKES_QUARANTINE_KEY,
              );
            } catch {
              quarantinePendingRaw(
                resolved,
                String(item),
                FREENET_PENDING_LIKES_QUARANTINE_KEY,
              );
            }
            continue;
          }
          const key = `${entry.authorId}\u0000${entry.postId}`;
          const existingIndex = seen.get(key);
          if (existingIndex !== undefined) {
            // Duplicate (author, post): the NEWEST queuedAt wins.
            const existing = entries[existingIndex] as PendingLikeEntry;
            if (entry.queuedAt > existing.queuedAt) {
              entries[existingIndex] = entry;
            }
            continue;
          }
          seen.set(key, entries.length);
          entries.push(entry);
        }
        return entries;
      } catch {
        return [];
      }
    },
    save(entries) {
      try {
        const raw = resolved.getItem(FREENET_PENDING_LIKES_KEY);
        if (raw !== null) {
          let parsed: unknown;
          let corrupt = false;
          try {
            parsed = JSON.parse(raw);
          } catch {
            corrupt = true;
          }
          if (corrupt || !Array.isArray(parsed)) {
            // Quarantine the unreadable payload, then recover the key so a
            // new entry can actually be persisted (enqueue never no-ops).
            quarantinePendingRaw(
              resolved,
              raw,
              FREENET_PENDING_LIKES_QUARANTINE_KEY,
            );
          }
        }
        resolved.setItem(
          FREENET_PENDING_LIKES_KEY,
          JSON.stringify(entries),
        );
      } catch {
        // Storage unavailable/full: the queue stays in memory for this session.
      }
    },
  };
}

/** Queued like presses, as persisted (empty without storage). */
export function readPendingFreenetLikes(
  store: FreenetPendingLikeStore | null = createLocalStoragePendingLikeStore(),
): PendingLikeEntry[] {
  return store === null ? [] : store.load();
}

/**
 * Upsert one desired like state in the durable queue: the latest press per
 * (author, post) wins (so repeated offline toggles collapse into one state).
 */
export function enqueuePendingFreenetLike(
  entry: PendingLikeEntry,
  store: FreenetPendingLikeStore | null = createLocalStoragePendingLikeStore(),
): boolean {
  if (
    store === null ||
    !isCanonicalPostIdHex(entry.postId) ||
    entry.authorId.length === 0
  ) {
    return false;
  }
  try {
    const pending = store
      .load()
      .filter(
        (item) =>
          !(item.postId === entry.postId && item.authorId === entry.authorId),
      );
    store.save([...pending, entry]);
    return true;
  } catch {
    return false;
  }
}

/** Remove one author's queued like for a post (a direct publish superseded it). */
export function removePendingFreenetLike(
  postId: string,
  authorId: string,
  store: FreenetPendingLikeStore | null = createLocalStoragePendingLikeStore(),
): boolean {
  if (store === null) return false;
  try {
    const pending = store.load();
    const next = pending.filter(
      (item) => !(item.postId === postId && item.authorId === authorId),
    );
    if (next.length === pending.length) return false;
    store.save(next);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove exactly one processed entry from the LIVE store (read-modify-write),
 * so an entry appended while the flush was awaiting is never overwritten.
 */
function removeProcessedPendingLike(
  store: FreenetPendingLikeStore,
  entry: PendingLikeEntry,
): void {
  try {
    const pending = store.load();
    const next = pending.filter(
      (item) =>
        !(
          item.postId === entry.postId &&
          item.authorId === entry.authorId &&
          item.queuedAt === entry.queuedAt
        ),
    );
    if (next.length !== pending.length) store.save(next);
  } catch {
    // Best effort: the entry stays queued and is retried next flush.
  }
}

export interface FlushPendingLikesResult {
  /** Entries that reached the contract (or already matched it) in this flush. */
  flushed: PendingLikeEntry[];
  /** LikeSets adopted from the flushed publishes (contract winners). */
  likeSets: FreenetLikeSet[];
  /** Entries still queued (offline, other identity, or a failure stopped the flush). */
  remaining: number;
  /** Entries still queued for `input.authorId` (drives retry scheduling). */
  remainingForAuthor: number;
}

/**
 * Flush the durable pending-like queue against a live session, in order. Only
 * entries belonging to `authorId` are processed (another identity's entries
 * are kept untouched, never re-signed under the current identity). Each entry
 * goes through the same GET-before-sign desired-state publish as an online
 * like (folding `legacyIds` the same way). Stops at the first failure (keeps
 * the rest queued), drops entries the contract can never accept (`invalid-id`),
 * and removes processed entries with a live read-modify-write so concurrent
 * appends survive.
 */
export async function flushPendingTimelineLikes(
  input: {
    /** Current known LikeSets (local cache); refreshed by the flush results. */
    likeSets: () => readonly FreenetLikeSet[];
    now?: () => number;
    /** Identity the flush is running for (entries of other identities stay). */
    authorId: string;
    /** Legacy canonical liked ids to fold into the base (same as online like). */
    legacyIds?: readonly string[];
  },
  deps: PublishTimelineLikeDeps,
  store: FreenetPendingLikeStore | null = createLocalStoragePendingLikeStore(),
): Promise<FlushPendingLikesResult> {
  const result: FlushPendingLikesResult = {
    flushed: [],
    likeSets: [],
    remaining: 0,
    remainingForAuthor: 0,
  };
  if (store === null) return result;
  // Never sign an entry under a different identity: the status is checked
  // BEFORE signing too (not only before the GET), so an identity switch while
  // the contract GET was in flight cannot sign the old liked list with the new
  // key. A mismatch yields `null` (treated as sign-failed, entry kept).
  const guardedDeps: PublishTimelineLikeDeps = {
    ...deps,
    fetchStatus: async () => {
      let status: TimelinePublishIdentity | null = null;
      try {
        status = await deps.fetchStatus();
      } catch {
        status = null;
      }
      if (
        status === null ||
        !status.unlocked ||
        status.authorId !== input.authorId
      ) {
        return null;
      }
      return status;
    },
    signLikeSet: async (signInput) => {
      let status: TimelinePublishIdentity | null = null;
      try {
        status = await deps.fetchStatus();
      } catch {
        status = null;
      }
      if (
        status === null ||
        !status.unlocked ||
        status.authorId !== input.authorId
      ) {
        return null;
      }
      return deps.signLikeSet(signInput);
    },
  };
  const entries = store.load();
  for (const entry of entries) {
    if (entry.authorId !== input.authorId) continue;
    const localLikeSets = [...input.likeSets(), ...result.likeSets];
    let outcome: PublishTimelineLikeResult;
    try {
      outcome = await publishTimelineLike(
        {
          postId: entry.postId,
          liked: entry.liked,
          ...(input.legacyIds !== undefined
            ? { legacyIds: input.legacyIds }
            : {}),
          likeSets: localLikeSets,
          now: (input.now ?? Date.now)(),
        },
        guardedDeps,
      );
    } catch {
      break;
    }
    if (outcome.published) {
      if (outcome.likeSet !== null) result.likeSets.push(outcome.likeSet);
      removeProcessedPendingLike(store, entry);
      result.flushed.push(entry);
      continue;
    }
    if (outcome.reason === 'invalid-id') {
      // The contract can never accept this entry: drop it instead of wedging
      // every later queued like behind it.
      removeProcessedPendingLike(store, entry);
      continue;
    }
    break;
  }
  const after = store.load();
  result.remaining = after.length;
  result.remainingForAuthor = after.filter(
    (item) => item.authorId === input.authorId,
  ).length;
  return result;
}

/**
 * Group remote reply posts (`parent` set) by their parent id once, mapping
 * each to the feed's comment shape. Building this map once per remote-state
 * change keeps per-post thread lookups O(1) instead of O(remote posts).
 */
export function repliesByParent(
  remotePosts: readonly TimelinePost[],
): Map<string, TimelineComment[]> {
  const byParent = new Map<string, TimelineComment[]>();
  for (const post of remotePosts) {
    if (post.parentId === undefined) continue;
    const comment: TimelineComment = {
      id: post.id,
      postId: post.parentId,
      author: {
        name: post.authorName,
        handle: post.authorHandle,
        avatar: post.avatar,
      },
      text: post.message,
      createdAt: post.createdAt,
      ...(post.authorId !== undefined ? { authorId: post.authorId } : {}),
      wireId: post.id,
      ...(post.sig !== undefined ? { sig: post.sig } : {}),
      ...(post.pubkey !== undefined ? { pubkey: post.pubkey } : {}),
    };
    const list = byParent.get(post.parentId);
    if (list === undefined) byParent.set(post.parentId, [comment]);
    else list.push(comment);
  }
  return byParent;
}

/**
 * Merge this device's replies with remote reply posts, oldest first. A local
 * reply's echo (same `wireId`, or same self author + time + text when the
 * wire id has not been recorded yet) is deduped and the local copy enriched.
 */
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

/**
 * The two payload shapes we read out of an update notification. The stdlib's
 * generated `UpdateDataT.updateData` is an untagged union of six flatbuffer
 * classes, so it is narrowed structurally here (the discriminant lives on
 * `updateDataType`, one field up).
 */
interface UpdatePayloadBytes {
  delta?: number[] | null;
  state?: number[] | null;
}

/**
 * Bytes carried by an update notification: a delta (the normal case — one post
 * object) or a full state (when the contract converged by re-state). `null`
 * when the union member carries nothing usable.
 */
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
/* Client                                                                    */
/* ------------------------------------------------------------------------ */

/** The subset of `FreenetWsApi` this client drives (injectable for tests). */
export type FreenetConnection = Pick<
  FreenetWsApi,
  'get' | 'subscribe' | 'update' | 'disconnect'
>;

export type FreenetConnectionFactory = (
  url: string,
  handler: ResponseHandler,
) => FreenetConnection;

/** Mutable slot so a socket's handler can recognise its own socket. */
interface SocketHolder {
  socket: FreenetConnection | null;
  /** Last transport reason (close code/reason or host error), for the trace. */
  error?: string;
}

/** Session status, for trace only — never shown to the reader. */
export type FreenetConnectionStatus = 'online' | 'offline';

/**
 * Outcome of one publish attempt, handed to `onPublish` so the caller (and
 * the settings debug row) can show what happened without parsing the trace.
 */
export interface FreenetPublishOutcome {
  postId: string;
  /** The node accepted and stored the delta. */
  ok: boolean;
  /** The post is in the retry queue (it was offline or the update failed). */
  queued: boolean;
  /** True when this send came from the queue flush, not a direct publish. */
  flushed: boolean;
  ms: number;
  /** Failure reason when `ok` is false. */
  reason?: string;
  /** Post-publish GET confirmation (null when the verify GET failed). */
  saved?: boolean | null;
  /** Shard label the write landed on (omitted = default shard `''`). */
  shard?: string;
}

/** Key for the durable publish queue in localStorage.
 *
 * **v2**: the queue used to be `entei.freenet.pending-publishes.v1` and could
 * hold old-domain (v2) signed posts (and, during the interim v3 UI wiring, a
 * mix with v3-signed posts). The v3 contract (parent + new domain) permanently
 * rejects old-domain posts, and `flushPending` stops at the first failure — a
 * stale entry at the head of the queue would wedge every later post. Bumping
 * the key discards the old queue outright instead of replaying it into v3.
 */
export const FREENET_PENDING_PUBLISHES_KEY = 'entei.freenet.pending-publishes.v2';

/** Legacy v1 queue key. Unreadable entries are quarantined (never dropped). */
export const FREENET_PENDING_PUBLISHES_V1_KEY =
  'entei.freenet.pending-publishes.v1';

/** Quarantine key for raw entries that failed validation/were unreadable. */
export const FREENET_PENDING_PUBLISHES_QUARANTINE_KEY =
  'entei.freenet.pending-publishes.quarantine';

/** Minimal storage surface so tests can supply a fake without DOM globals. */
export interface FreenetKeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

/** Persistence port for the pending-publish queue. */
export interface FreenetPendingStore {
  load(): FreenetPost[];
  save(posts: readonly FreenetPost[]): void;
}

/** Move one raw entry/payload into the quarantine key (append-only, never throws). */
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
        if (Array.isArray(parsed)) {
          list = parsed.filter((item): item is string => typeof item === 'string');
        } else {
          list = [existing];
        }
      } catch {
        list = [existing];
      }
    }
    if (!list.includes(raw)) list.push(raw);
    storage.setItem(quarantineKey, JSON.stringify(list));
  } catch {
    // Storage unavailable/full: best effort, never throw into the transport.
  }
}

/** Parse one stored queue array; valid posts + raw rejected entries. */
function parsePendingArray(
  raw: string,
  storage: FreenetKeyValueStorage,
): { ok: boolean; posts: FreenetPost[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    quarantinePendingRaw(storage, raw);
    return { ok: false, posts: [] };
  }
  if (!Array.isArray(parsed)) {
    quarantinePendingRaw(storage, raw);
    return { ok: false, posts: [] };
  }
  const posts: FreenetPost[] = [];
  for (const item of parsed) {
    const post = parseSignedFreenetPost(item);
    if (post !== null) {
      posts.push(post);
    } else {
      try {
        quarantinePendingRaw(storage, JSON.stringify(item));
      } catch {
        quarantinePendingRaw(storage, String(item));
      }
    }
  }
  return { ok: true, posts };
}

/**
 * localStorage-backed pending-publish queue (fail-closed).
 * - Unreadable/corrupt stored payloads are quarantined and `save` refuses to
 *   overwrite them (existing data is never destroyed).
 * - Individual entries that fail validation are quarantined raw before the
 *   valid ones are kept, so nothing is silently discarded.
 * - Legacy v1 queue entries that validate are migrated into v2 (union with any
 *   existing v2 entries) instead of being dropped wholesale.
 * Returns `null` outside a browser (or when the caller passes `null` explicitly),
 * in which case the client keeps the queue in memory only.
 */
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
  return {
    load() {
      try {
        const raw = resolved.getItem(FREENET_PENDING_PUBLISHES_KEY);
        let posts: FreenetPost[] = [];
        if (raw !== null) {
          const parsed = parsePendingArray(raw, resolved);
          if (!parsed.ok) return [];
          posts = parsed.posts;
        }
        // Legacy v1 → v2: keep every entry that validates, union by id.
        const legacyRaw = resolved.getItem(FREENET_PENDING_PUBLISHES_V1_KEY);
        if (legacyRaw !== null) {
          const legacy = parsePendingArray(legacyRaw, resolved);
          if (legacy.ok) {
            const seen = new Set(posts.map((post) => post.id));
            const merged = [...posts];
            for (const post of legacy.posts) {
              if (seen.has(post.id)) continue;
              seen.add(post.id);
              merged.push(post);
            }
            if (legacy.posts.length > 0) {
              try {
                resolved.setItem(FREENET_PENDING_PUBLISHES_KEY, JSON.stringify(merged));
                if (typeof resolved.removeItem === 'function') {
                  resolved.removeItem(FREENET_PENDING_PUBLISHES_V1_KEY);
                } else {
                  resolved.setItem(FREENET_PENDING_PUBLISHES_V1_KEY, '[]');
                }
              } catch {
                // Keep both keys in place: nothing lost, retried next load.
              }
            }
            posts = merged;
          }
        }
        return posts;
      } catch {
        return [];
      }
    },
    save(posts) {
      try {
        // Never overwrite an existing payload we cannot parse.
        const raw = resolved.getItem(FREENET_PENDING_PUBLISHES_KEY);
        if (raw !== null) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            quarantinePendingRaw(resolved, raw);
            return;
          }
          if (!Array.isArray(parsed)) {
            quarantinePendingRaw(resolved, raw);
            return;
          }
        }
        resolved.setItem(
          FREENET_PENDING_PUBLISHES_KEY,
          JSON.stringify(posts),
        );
      } catch {
        // Storage unavailable/full: the queue stays in memory for this session.
      }
    },
  };
}

/** Posts still waiting to be published, as persisted by the queue. */
export function readPendingFreenetPublishes(
  store: FreenetPendingStore | null = createLocalStoragePendingStore(),
): FreenetPost[] {
  return store === null ? [] : store.load();
}

/**
 * Append one already-signed post to the durable pending-publish queue without
 * a live client (e.g. a reply signed while the session object was not built
 * yet). The next constructed client loads the queue and flushes it.
 */
export function enqueuePendingFreenetPost(
  post: FreenetPost,
  store: FreenetPendingStore | null = createLocalStoragePendingStore(),
): boolean {
  if (store === null) return false;
  try {
    const pending = store.load();
    if (pending.some((item) => item.id === post.id)) return true;
    store.save([...pending, post]);
    return true;
  } catch {
    return false;
  }
}

export interface FreenetTimelineClientOptions {
  /** WebSocket endpoint; defaults to `resolveFreenetTimelineWsUrl()`. */
  url?: string;
  /** Contract instance id; defaults to `FREENET_TIMELINE_CONTRACT_ID`. */
  contractId?: string;
  /**
   * Directory target resolver (tests / injection). Defaults to
   * `resolveTimelineTargets()` — the fixed-key directory state, falling back
   * to the pinned constants when unavailable.
   */
  resolveTargets?: () => Promise<ResolvedTimelineTargets>;
  /** Socket factory; defaults to a real `FreenetWsApi`. */
  createConnection?: FreenetConnectionFactory;
  /** Trace sink for the retry loop (`online` / `offline`). */
  onStatus?: (status: FreenetConnectionStatus) => void;
  /**
   * Durable queue for posts published while offline. Omitted/null = memory
   * only (tests); the app passes a localStorage-backed store so a post made
   * before the node joined the ring still publishes on the next launch.
   */
  pendingStore?: FreenetPendingStore | null;
  /** Receives every publish outcome (direct or flushed), for the trace/UI. */
  onPublish?: (outcome: FreenetPublishOutcome) => void;
}

const defaultConnectionFactory: FreenetConnectionFactory = (url, handler) =>
  new FreenetWsApi(new URL(url), handler, '');

/**
 * Receives remote posts and like sets from the subscription (and the 60 s
 * re-GET). `likes` is optional so older callers that only consume posts keep
 * working unchanged.
 */
export type FreenetPostsListener = (
  posts: readonly FreenetPost[],
  likes?: readonly FreenetLikeSet[],
) => void;

/**
 * WebSocket client for the timeline contract.
 *
 * Every method is fail-safe: an unreachable node yields `false` / `[]`, never a
 * throw, so callers do not need try/catch around the P2P path.
 */
export class FreenetTimelineClient {
  private readonly url: string;
  /** Explicit constructor override (tests); `null` = resolve via directory. */
  private readonly explicitContractId: string | null;
  private readonly createConnection: FreenetConnectionFactory;
  private readonly resolveTargets: () => Promise<ResolvedTimelineTargets>;
  /** Contract id resolved from the directory (or fallback) at connect time. */
  private resolvedContractId: string | null = null;
  private readonly onStatus: ((status: FreenetConnectionStatus) => void) | null;
  private readonly pendingStore: FreenetPendingStore | null;
  private readonly onPublish: ((outcome: FreenetPublishOutcome) => void) | null;
  /** Signed posts waiting for a live session (survives reconnects). */
  private pendingPublishes: FreenetPost[] = [];
  private api: FreenetConnection | null = null;
  /**
   * The socket of an in-flight `open()`. The stdlib fires `open` asynchronously,
   * i.e. AFTER `this.api` is still null — without this the handler's
   * `isCurrent()` check rejected our own OPEN event, the attempt timed out after
   * 5 s and the client stayed offline forever.
   */
  private pendingSocket: FreenetConnection | null = null;
  /** Default-shard contract key (kept for existing single-shard paths). */
  private key: ContractKey | null = null;
  /** Last observed post/like counts per shard label (missing = 0/0). */
  private shardOccupancy = new Map<string, { posts: number; likes: number }>();
  /** Non-default shards we already asked the live session to subscribe to. */
  private subscribedShards = new Set<string>();
  /** Shard contract ids resolved from Rust/directory; `null` = pinned map. */
  private shardIds: Readonly<Record<string, string>> | null = null;
  /**
   * True when the layout came from the directory: use ONLY its declared
   * shards (never backfill missing labels from the pinned constants).
   */
  private exactShardLayout = false;
  private shardIdsResolved = false;
  private shardIdsResolving: Promise<void> | null = null;
  /** Resolves the pending `connect()` when the socket opens (or fails). */
  private settleOpen: ((opened: boolean) => void) | null = null;
  /** The in-flight attempt, shared by concurrent callers (never cached). */
  private connectPromise: Promise<boolean> | null = null;
  /**
   * The in-flight `api.subscribe()` call. `subscribe()` and `refresh()` share
   * the same `connect()` (pull spam), so without this both continuations would
   * send a second subscribe — and the stdlib carries no request id, so the
   * second reply would be matched to the wrong outstanding request.
   */
  private subscribing: Promise<boolean> | null = null;
  /** Tail of the serialized get queue (never rejects). */
  private getQueue: Promise<unknown> = Promise.resolve();
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  /** Pending backoff timer; `null` when no retry is scheduled. */
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bound wake listeners, removed on `disconnect()`. */
  private wakeListeners: Array<() => void> = [];
  /** Consecutive failed attempts since the session last went healthy. */
  private attempt = 0;
  private subscribed = false;
  /** Last status handed to `onStatus` (duplicates are suppressed). */
  private status: FreenetConnectionStatus | null = null;
  private listener: FreenetPostsListener | null = null;
  private disposed = false;

  constructor(options: FreenetTimelineClientOptions = {}) {
    this.url = options.url ?? '';
    this.explicitContractId = options.contractId ?? null;
    this.createConnection =
      options.createConnection ?? defaultConnectionFactory;
    this.resolveTargets = options.resolveTargets ?? (() => resolveTimelineTargets());
    this.onStatus = options.onStatus ?? null;
    this.pendingStore = options.pendingStore ?? null;
    this.onPublish = options.onPublish ?? null;
    this.pendingPublishes = this.dedupePending(
      this.pendingStore?.load() ?? [],
    );
  }

  /** Deduplicate queued posts by id, keeping insertion order. */
  private dedupePending(posts: readonly FreenetPost[]): FreenetPost[] {
    const seen = new Set<string>();
    const out: FreenetPost[] = [];
    for (const post of posts) {
      if (seen.has(post.id)) continue;
      seen.add(post.id);
      out.push(post);
    }
    return out;
  }

  /** Remember a signed post and persist it, unless it is already queued. */
  private rememberPending(post: FreenetPost): void {
    if (this.pendingPublishes.some((item) => item.id === post.id)) return;
    this.pendingPublishes = [...this.pendingPublishes, post];
    this.pendingStore?.save(this.pendingPublishes);
  }

  /** Drop a post from the queue (sent successfully) and persist. */
  private forgetPending(postId: string): void {
    const next = this.pendingPublishes.filter((item) => item.id !== postId);
    if (next.length === this.pendingPublishes.length) return;
    this.pendingPublishes = next;
    this.pendingStore?.save(this.pendingPublishes);
  }

  /** Number of posts waiting for a live session (for the debug row). */
  get pendingPublishCount(): number {
    return this.pendingPublishes.length;
  }

  /** True once the socket is open and the contract key is built. */
  get isConnected(): boolean {
    return this.api !== null && this.key !== null;
  }

  /** Build the contract key for one shard instance id. */
  private buildKeyFor(contractId: string): ContractKey | null {
    try {
      const bytes = ContractKey.fromInstanceId(contractId).bytes();
      // A single-instance contract is addressed by its instance id in both
      // slots; this is the shape the local node accepts (verified on-node).
      return new ContractKey(bytes, bytes);
    } catch {
      return null;
    }
  }

  /** Effective default contract id (explicit > resolved directory > pinned). */
  private defaultContractId(): string {
    return (
      this.explicitContractId ??
      this.resolvedContractId ??
      FREENET_TIMELINE_CONTRACT_ID
    );
  }

  /** The contract key handed to every request (instance and code share bytes). */
  private buildKey(): ContractKey | null {
    return this.buildKeyFor(this.defaultContractId());
  }

  /** Known shards in read/write order (default shard honours the resolved id). */
  private shardDefinitions(): readonly TimelineShardDefinition[] {
    if (this.exactShardLayout) {
      return timelineShards(this.defaultContractId(), this.shardIds ?? {}, {
        exact: true,
      });
    }
    return timelineShards(this.defaultContractId(), this.shardIds ?? undefined);
  }

  /**
   * Resolve shard contract ids through `freenet_timeline_shard_id` (Tauri
   * command, `label: Option<String>` → contract id string). Fail-soft: any
   * label the command cannot answer (unavailable/older build, plain browser)
   * keeps the pinned fallback map value. Runs once per client.
   */
  private async resolveShardIds(): Promise<void> {
    if (this.shardIdsResolved) return;
    if (this.shardIdsResolving !== null) return this.shardIdsResolving;
    const run = (async () => {
      // 1. Directory (案内板): the fixed-key source of truth for the timeline
      //    contract ids, shards and retired list. Fail-soft — a missing
      //    command/state returns the pinned fallback targets.
      let targets: ResolvedTimelineTargets | null = null;
      try {
        targets = await this.resolveTargets();
      } catch {
        targets = null;
      }
      if (targets !== null && targets.source !== 'fallback') {
        this.exactShardLayout = true;
        if (this.explicitContractId === null) {
          this.resolvedContractId = targets.defaultContractId;
        }
        const resolved: Record<string, string> = {};
        for (const [label, id] of Object.entries(targets.shardIds)) {
          const trimmed = id.trim();
          if (label.length > 0 && trimmed.length > 0) resolved[label] = trimmed;
        }
        this.shardIds = Object.keys(resolved).length > 0 ? resolved : null;
        trace('home', 'freenet_timeline_shard_ids', {
          ok: true,
          source: targets.source,
          shards: Object.keys(resolved).length,
        });
        // A STALE cache is applied now but re-resolved on the next reconnect;
        // only a live directory / fresh cache settles the resolution.
        if (targets.stale !== true) this.shardIdsResolved = true;
        return;
      }
      // 2. Pinned fallback (older exe without the directory command, or the
      //    node could not answer): NEVER settle — the next reconnect retries.
      this.exactShardLayout = false;
      this.resolvedContractId = null;
      // Drop any previously-resolved shard map so a stale directory layout is
      // never reused after falling back to the pinned constants.
      this.shardIds = null;
      if (!isTauri()) {
        // Plain browser: pinned fallback map is final.
        this.shardIdsResolved = true;
        return;
      }
      const resolved: Record<string, string> = {};
      let any = false;
      for (const def of timelineShards(this.defaultContractId())) {
        try {
          const raw = await invoke<string>('freenet_timeline_shard_id', {
            label: def.label === '' ? null : def.label,
          });
          if (typeof raw === 'string' && raw.trim().length > 0) {
            resolved[def.label] = raw.trim();
            any = true;
          }
        } catch {
          // Command unavailable: keep the pinned fallback id for this label.
        }
      }
      if (any) {
        this.shardIds = resolved;
      }
      trace('home', 'freenet_timeline_shard_ids', {
        ok: any,
        source: 'fallback',
      });
    })().finally(() => {
      this.shardIdsResolving = null;
    });
    this.shardIdsResolving = run;
    await run;
  }

  /** Snapshot of shard definitions + last-observed occupancy. */
  private shardOccupancies(): TimelineShardOccupancy[] {
    return this.shardDefinitions().map((def) => {
      const counts = this.shardOccupancy.get(def.label);
      return {
        ...def,
        posts: counts?.posts ?? 0,
        likes: counts?.likes ?? 0,
      };
    });
  }

  /** Remember one shard's observed collection sizes. */
  private recordOccupancy(
    label: string,
    counts: { posts: readonly unknown[]; likes: readonly unknown[] },
  ): void {
    this.shardOccupancy.set(label, {
      posts: counts.posts.length,
      likes: counts.likes.length,
    });
  }

  /**
   * Whether the LAST OBSERVED occupancy of a shard is already at the cap for
   * the collection. Used with an `InvalidState` rejection (the contract's
   * wording carries no reason) to confirm a real capacity overflow before
   * marking the shard full for the session.
   */
  private shardAtCapacity(
    candidate: TimelineShardOccupancy,
    kind: TimelineShardKind,
  ): boolean {
    const limit = timelineShardLimit(kind);
    return kind === 'post' ? candidate.posts >= limit : candidate.likes >= limit;
  }

  /** Mark a shard full for one collection after an InvalidState rejection. */
  private markShardFull(label: string, kind: TimelineShardKind): void {
    const current = this.shardOccupancy.get(label) ?? { posts: 0, likes: 0 };
    this.shardOccupancy.set(
      label,
      kind === 'post'
        ? { posts: timelineShardLimit('post'), likes: current.likes }
        : { posts: current.posts, likes: timelineShardLimit('like') },
    );
  }

  /** Shards to try for one write (resolved target, then later shards). */
  private writeCandidates(kind: TimelineShardKind): TimelineShardOccupancy[] {
    return writeShardCandidates(this.shardOccupancies(), kind);
  }

  /**
   * Handler bound to ONE socket. A socket we already dropped (a timed-out
   * attempt) can still deliver a late OPEN/CLOSE/error; without the identity
   * check such a ghost event would tear down the NEW session.
   */
  private handler(holder: SocketHolder): ResponseHandler {
    // `holder.socket` is null only while the factory is still running (the
    // node can answer OPEN synchronously), which can only be this attempt.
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
        // The node went away (or the port never accepted us): drop the session
        // so the next `loadState()` reports "offline" instead of hanging, and
        // let the retry loop bring it back.
        this.handleConnectionLost(holder.error);
      },
      onContractPut: () => {},
      onContractGet: () => {},
      onContractUpdate: () => {},
      onContractUpdateNotification: (notification) => {
        // Content, not session state: a notification from a socket we dropped
        // is still a real post or like set, and the caller merges by id/author.
        const extracted = extractUpdateBytes(notification.update);
        if (extracted === null) return;
        const parsed = parseFreenetTimelineStateDetailed(extracted.bytes);
        // Invalid bytes are NOT an empty contract: keep whatever is shown.
        if (parsed.kind !== 'ok') return;
        this.emit(parsed.state.posts, parsed.state.likes);
      },
      onContractNotFound: () => {},
      onDelegateResponse: () => {},
      onErr: (response) => {
        // A host-level ERROR frame is per-request (contract not found, a
        // rejected delta, a rate limit): the socket is still open and usable,
        // e.g. the subscribe network op rejects while the local node continues
        // to serve the contract. Only `onClose` ends the session; tearing down
        // here also dropped the very socket the local-GET fallback needs.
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

  private emit(
    posts: FreenetPost[],
    likes: FreenetLikeSet[] = [],
  ): void {
    if (posts.length === 0 && likes.length === 0) return;
    this.listener?.(posts, likes);
  }

  /**
   * One connection attempt, waiting up to 5 s for OPEN. Resolves `false` —
   * never rejects — when no local node answers, which is the ordinary offline
   * case. Retrying is the caller's job (`subscribe` / `refresh` / the loop).
   */
  async connect(): Promise<boolean> {
    if (this.api !== null && this.key !== null) return true;
    if (this.connectPromise !== null) return this.connectPromise;
    const attempt = this.open();
    this.connectPromise = attempt;
    try {
      return await attempt;
    } finally {
      // Never cache the result: a resolved `true` would answer the NEXT attempt
      // after the socket has already closed.
      if (this.connectPromise === attempt) this.connectPromise = null;
    }
  }

  private async open(): Promise<boolean> {
    if (this.disposed) return false;
    await ensureFreenetNodeToken();
    // Resolve the directory/shard ids FIRST: the default contract key must be
    // built from the resolved targets, not the pinned constant.
    await this.resolveShardIds();
    const key = this.buildKey();
    if (key === null) return false;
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
        timer = setTimeout(
          () => resolve(false),
          FREENET_TIMELINE_CONNECT_TIMEOUT_MS,
        );
      });
      const ok = await Promise.race([opened, timeout]);
      if (!ok || this.disposed) {
        const reason =
          holder.error ?? (this.disposed ? 'disposed' : 'connect timeout');
        // Release the socket we opened: a timed-out attempt must not keep
        // half-open sockets piling up while the retry loop runs.
        void api.disconnect(new DisconnectRequest()).catch(() => undefined);
        trace('home', 'freenet_ws_connect', {
          ok: false,
          ms: Date.now() - startedAt,
          reason,
        });
        return false;
      }
      this.api = api;
      this.key = key;
      trace('home', 'freenet_ws_connect', {
        ok: true,
        ms: Date.now() - startedAt,
      });
      // The session is live: ask the node (idempotently) to host the contract
      // on the ring. Fire-and-forget so a node that cannot PUT it never blocks
      // the subscribe/GET that follows.
      requestTimelineContractPut();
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

  /**
   * Best-effort subscribe to one non-default shard. Serialized on the get
   * queue (the stdlib matches responses to the oldest outstanding request, so
   * a subscribe must never race a GET). Failures are traced and ignored.
   */
  private requestShardSubscription(def: TimelineShardDefinition): void {
    if (this.subscribedShards.has(def.label)) return;
    const api = this.api;
    const key = this.buildKeyFor(def.contractId);
    if (api === null || key === null) return;
    this.subscribedShards.add(def.label);
    const startedAt = Date.now();
    const run = this.getQueue.then(async () => {
      try {
        await api.subscribe(new SubscribeRequest(key, []));
        trace('home', 'freenet_ws_subscribe', {
          ok: true,
          ms: Date.now() - startedAt,
          shard: def.label,
        });
      } catch (error) {
        // Allow a later attempt (the shard may become hostable/subscribable).
        this.subscribedShards.delete(def.label);
        trace('home', 'freenet_ws_subscribe', {
          ok: false,
          ms: Date.now() - startedAt,
          shard: def.label,
          reason: freenetErrorReason(error),
        });
      }
    });
    this.getQueue = run.then(
      () => undefined,
      () => undefined,
    );
  }

  private enqueueGet(key?: ContractKey): Promise<{ state: number[] }> {
    const api = this.api;
    const requestKey = key ?? this.key;
    if (api === null || requestKey === null) {
      return Promise.reject(new Error('offline'));
    }
    const run = this.getQueue.then(() => api.get(new GetRequest(requestKey, false)));
    // Keep the queue alive after a failed get; the caller sees the failure.
    this.getQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Read every known shard in order and merge what they hold.
   *
   * The walk stops at the first shard that is not at the 200-record cap for
   * either collection: shards fill sequentially, so a non-full shard means no
   * later shard has data yet (keeps the ordinary case at ONE GET). An uncreated
   * shard (GET not-found / empty bytes) ends the walk without clearing data
   * from the shards that did answer. `invalid` or a read error on any visited
   * shard aborts with that kind so callers never emit an empty collection.
   */
  private async readFullStateDetailed(): Promise<{
    kind: 'ok' | 'empty' | 'invalid' | 'error';
    state: FreenetTimelineState;
  }> {
    if (!this.isConnected) {
      return { kind: 'error', state: { posts: [], likes: [] } };
    }
    const startedAt = Date.now();
    const postLists: FreenetPost[][] = [];
    const likeLists: FreenetLikeSet[][] = [];
    let readShards = 0;
    let anyOk = false;
    let sawMissingError = false;
    for (const def of this.shardDefinitions()) {
      const key = this.buildKeyFor(def.contractId);
      if (key === null) {
        trace('home', 'freenet_ws_get', {
          ok: false,
          ms: Date.now() - startedAt,
          reason: 'invalid shard contract id',
        });
        return { kind: 'error', state: { posts: [], likes: [] } };
      }
      readShards += 1;
      let response: { state: number[] };
      try {
        response = await this.enqueueGet(key);
      } catch (error) {
        if (isShardMissingError(error)) {
          // Uncreated later shard: keep the data read so far, do not wipe it.
          // If NOTHING was read yet this is a not-found/unhosted error, not
          // proof of an empty contract — fail closed as `error`.
          this.shardOccupancy.delete(def.label);
          sawMissingError = true;
          trace('home', 'freenet_ws_get', {
            ok: true,
            ms: Date.now() - startedAt,
            shard: def.label,
            missing: true,
          });
          break;
        }
        trace('home', 'freenet_ws_get', {
          ok: false,
          ms: Date.now() - startedAt,
          shard: def.label,
          reason: freenetErrorReason(error),
        });
        return { kind: 'error', state: { posts: [], likes: [] } };
      }
      const parsed = parseFreenetTimelineStateDetailed(response.state);
      if (parsed.kind === 'invalid') {
        trace('home', 'freenet_ws_get', {
          ok: true,
          ms: Date.now() - startedAt,
          posts: 0,
          likes: 0,
          shard: def.label,
          invalid: true,
        });
        // Invalid bytes are NOT an empty contract: keep whatever is shown.
        return { kind: 'invalid', state: { posts: [], likes: [] } };
      }
      if (parsed.kind === 'empty') {
        // Never-published shard: treat as uncreated and stop walking.
        this.shardOccupancy.delete(def.label);
        break;
      }
      anyOk = true;
      // A non-default shard that answered ok is hosted: try to subscribe to it
      // too so its notifications arrive. Fail-soft (serialized on the get
      // queue); a shard the node cannot subscribe to falls back to the 60 s
      // re-GET reconciliation.
      if (def.label.length > 0) this.requestShardSubscription(def);
      this.recordOccupancy(def.label, parsed.state);
      postLists.push(parsed.state.posts);
      likeLists.push(parsed.state.likes);
      const limit = timelineShardLimit('post');
      const shardFull =
        parsed.state.posts.length >= limit ||
        parsed.state.likes.length >= timelineShardLimit('like');
      if (!shardFull) break;
    }
    const state: FreenetTimelineState = {
      posts: mergeShardPosts(postLists),
      likes: resolveWinningLikeSets(likeLists.flat()),
    };
    trace('home', 'freenet_ws_get', {
      ok: true,
      ms: Date.now() - startedAt,
      posts: state.posts.length,
      likes: state.likes.length,
      shards: readShards,
    });
    if (!anyOk && sawMissingError) {
      // A GET error (even "not found") is NOT an empty contract; only a shard
      // that answered with empty bytes counts as uncreated (`empty`).
      return { kind: 'error', state };
    }
    return { kind: anyOk ? 'ok' : 'empty', state };
  }

  /** Current contract state as posts; `[]` when offline or unreadable. */
  async loadState(): Promise<FreenetPost[]> {
    return (await this.loadFullState()).posts;
  }

  /**
   * Current contract state (posts + like sets) merged across shards; empty
   * collections when offline or unreadable (existing contract). Internal emit
   * paths use `readFullStateDetailed` so invalid bytes never replace shown
   * state.
   */
  async loadFullState(): Promise<FreenetTimelineState> {
    const result = await this.readFullStateDetailed();
    if (result.kind === 'ok' || result.kind === 'empty') return result.state;
    return { posts: [], likes: [] };
  }

  /**
   * Current contract state WITH its read status (`ok` / `empty` / `invalid` /
   * `error`). Callers that must tell "the shards are empty" from "the read
   * failed" (e.g. migration dedupe) use this instead of `loadFullState()`'s
   * fail-open empty result.
   */
  async loadFullStateDetailed(): Promise<{
    kind: 'ok' | 'empty' | 'invalid' | 'error';
    state: FreenetTimelineState;
  }> {
    return this.readFullStateDetailed();
  }

  /**
   * Raw state bytes of ANY contract instance (e.g. a retired timeline
   * contract being migrated). `null` when offline, when the node cannot serve
   * the instance (purged/missing), or the read failed. Serialized on the same
   * get queue as every other read, so it never races a subscribe/GET.
   */
  async getContractStateBytes(contractId: string): Promise<number[] | null> {
    if (!this.isConnected) return null;
    const key = this.buildKeyFor(contractId);
    if (key === null) return null;
    try {
      const response = await this.enqueueGet(key);
      return response.state;
    } catch {
      return null;
    }
  }

  /**
   * Current LikeSets merged across shards, or `null` when offline or a shard
   * read was invalid/failed. Used before signing a like-set revision so
   * `version` is always derived from the contract's current winner rather than
   * a local cache alone.
   */
  async fetchLikeSets(): Promise<FreenetLikeSet[] | null> {
    if (!this.isConnected) return null;
    const result = await this.readFullStateDetailed();
    if (result.kind === 'invalid' || result.kind === 'error') return null;
    return result.state.likes;
  }

  /**
   * Follow the contract. `onPosts` receives whatever each update notification
   * (and the 60 s reconciliation) brought in, so the caller merges by id rather
   * than replacing the feed.
   *
   * A failed attempt does NOT end the session: the client keeps retrying with
   * exponential backoff until `disconnect()`, so a node that is still booting
   * (the Android cold start compiles the contract before it listens) is picked
   * up the moment it comes up. Resolves `true` only when the subscription is
   * live on the first attempt.
   */
  async subscribe(onPosts: FreenetPostsListener): Promise<boolean> {
    // BEFORE any listener/timer is installed: `disconnect()` is final, and a
    // subscribe after it must not leave a 60 s interval and wake listeners
    // behind for the rest of the session.
    if (this.disposed) return false;
    this.listener = onPosts;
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
    const initial = await this.readFullStateDetailed();
    if (initial.kind === 'ok') this.emit(initial.state.posts, initial.state.likes);
    return true;
  }

  /**
   * Pull-to-refresh entry point: "try the node again, now".
   *
   * Disconnected → cancels the pending backoff and retries immediately, then
   * re-subscribes and re-GETs so the posts missed while offline come back.
   * Connected → re-GETs the contract. Resolves whether the session is live; it
   * never throws and never blocks the UI for longer than one attempt.
   */
  async refresh(): Promise<boolean> {
    if (this.disposed) return false;
    this.cancelReconnect();
    // A human asked, so restart the schedule from the shortest delay.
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
    const refreshed = await this.readFullStateDetailed();
    if (refreshed.kind === 'ok') {
      this.emit(refreshed.state.posts, refreshed.state.likes);
    }
    return true;
  }

  /** Subscribe once the socket is open, no matter how many callers ask. */
  private async ensureSubscribed(): Promise<boolean> {
    if (this.subscribed) return true;
    return this.startSubscription();
  }

  /**
   * Send the one outstanding subscribe. Memoized: `subscribe()` and
   * `refresh()` share the same `connect()`, so both continuations see
   * `subscribed === false` and would otherwise send TWO subscribe requests on a
   * socket that carries no request id.
   */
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

  /** The actual subscribe request. `false` means the session is not usable. */
  private async sendSubscribe(): Promise<boolean> {
    const api = this.api;
    const key = this.key;
    if (api === null || key === null) return false;
    const startedAt = Date.now();
    try {
      await api.subscribe(new SubscribeRequest(key, []));
      trace('home', 'freenet_ws_subscribe', {
        ok: true,
        ms: Date.now() - startedAt,
      });
    } catch (error) {
      trace('home', 'freenet_ws_subscribe', {
        ok: false,
        ms: Date.now() - startedAt,
        reason: freenetErrorReason(error),
      });
      // The stdlib `subscribe` promise rejects when the NETWORK subscribe op
      // cannot find a peer hosting the contract — but the local node still
      // hosts it and already registered our listener before starting that
      // network op. This is the ordinary state right after a contract rotation
      // (no peer has the new instance yet) and used to pin the feed offline
      // for the whole session, blocking the very publish that would propagate
      // the contract. A local GET is the decisive check: if the node answers
      // with a state, the session is usable (publish/migrate now, reconcile
      // with the 60 s re-GET).
      const fallbackStartedAt = Date.now();
      try {
        const response = await this.enqueueGet();
        const parsed = parseFreenetTimelineStateDetailed(response.state);
        trace('home', 'freenet_ws_subscribe', {
          ok: true,
          ms: Date.now() - fallbackStartedAt,
          fallback: 'local-get',
          localPosts: parsed.state.posts.length,
          localLikeSets: parsed.state.likes.length,
        });
      } catch (fallbackError) {
        trace('home', 'freenet_ws_subscribe', {
          ok: false,
          ms: Date.now() - fallbackStartedAt,
          fallback: 'local-get',
          reason: freenetErrorReason(fallbackError),
        });
        return false;
      }
    }
    this.subscribed = true;
    // Healthy again: the next failure starts over at 1 s.
    this.attempt = 0;
    this.markOnline();
    // Reconciliation is only meaningful while a session exists.
    this.startRefreshLoop();
    return true;
  }

  /**
   * The node dropped us (WS close / error). Drop the session and fall back into
   * the same backoff path; with no listener there is nothing to feed, so a
   * publish-only client stays quiet.
   */
  private handleConnectionLost(reason?: string): void {
    const dropped = this.api;
    this.api = null;
    this.key = null;
    this.subscribed = false;
    this.subscribedShards.clear();
    // The reconciliation interval belongs to a LIVE session: stop it with the
    // session. Each tick is a no-op while offline (`loadState()` returns `[]`
    // once `api` is null, so there is no stray GET), but a surviving timer
    // would outlive the socket it was armed for, and the reconnected session's
    // `startRefreshLoop()` would early-return on it instead of arming a fresh
    // loop. Stopping it here keeps "one interval, owned by the current session"
    // true for both paths.
    this.stopRefreshLoop();
    this.settle(false);
    // `api` is cleared BEFORE closing so the socket's own onClose is recognised
    // as stale (see `handler`), and a socket that errored without closing is
    // not left dangling.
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

  /** Arm the next attempt. Repeated calls are coalesced into one timer. */
  private scheduleReconnect(): void {
    if (this.disposed || this.retryTimer !== null || this.listener === null) {
      return;
    }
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

  /** One retry cycle: connect, re-subscribe, then take the missed posts back. */
  private async reconnect(): Promise<void> {
    const connected = await this.connect();
    if (this.disposed) return;
    if (!connected || !(await this.ensureSubscribed())) {
      this.markOffline();
      this.scheduleReconnect();
      return;
    }
    // Resubscribed: the notifications that arrived while offline are gone, so
    // the whole state is read once (merges by id on the caller's side).
    await this.flushPending();
    if (this.disposed) return;
    const state = await this.readFullStateDetailed();
    if (state.kind === 'ok') this.emit(state.state.posts, state.state.likes);
  }

  /**
   * Offline transition. THE only place that reports "offline", and it is
   * edge-triggered: an already-offline client stays silent, so a node that
   * keeps failing produces ONE trace line instead of one per attempt (the
   * failure paths below overlap by design — connect, subscribe, close and the
   * retry cycle can all notice the same outage).
   */
  private markOffline(): void {
    this.subscribed = false;
    if (this.status === 'offline') return;
    this.status = 'offline';
    this.onStatus?.('offline');
  }

  /** Online transition: emitted once, the moment a subscription goes live. */
  private markOnline(): void {
    if (this.status === 'online') return;
    this.status = 'online';
    this.onStatus?.('online');
  }

  /**
   * Retry the moment the environment says the node may be back: the browser
   * regained its network, or the tab became visible again after being
   * backgrounded (a sleeping phone drops the socket without an error).
   */
  private attachWakeListeners(): void {
    if (this.wakeListeners.length > 0) return;
    if (typeof window === 'undefined') return;
    const wake = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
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

  /**
   * Re-GET on a timer. Notifications can be lost (the node only forwards what
   * its peers push), so this reconciles the feed while the session is live. A
   * closed socket is the retry loop's business, not this timer's — which is why
   * `handleConnectionLost()` stops it, so the interval never outlives the
   * session that armed it.
   */
  private startRefreshLoop(): void {
    if (this.refreshTimer !== null) return;
    this.refreshTimer = setInterval(() => {
      void this.readFullStateDetailed().then((result) => {
        if (result.kind === 'ok') {
          this.emit(result.state.posts, result.state.likes);
        }
      });
    }, FREENET_TIMELINE_REFRESH_MS);
  }

  /** Stop the reconciliation timer (idempotent). */
  private stopRefreshLoop(): void {
    if (this.refreshTimer === null) return;
    clearInterval(this.refreshTimer);
    this.refreshTimer = null;
  }

  /** Encode one signed post as the v3 delta envelope the contract accepts. */
  private deltaFor(post: FreenetPost): UpdateData {
    const payload = Array.from(
      new TextEncoder().encode(JSON.stringify({ posts: [post] })),
    );
    return new UpdateData(UpdateDataType.DeltaUpdate, new DeltaUpdate(payload));
  }

  /** Encode one signed like set as the v3 delta envelope. */
  private likeSetDeltaFor(likeSet: FreenetLikeSet): UpdateData {
    const payload = Array.from(
      new TextEncoder().encode(JSON.stringify({ likes: [likeSet] })),
    );
    return new UpdateData(UpdateDataType.DeltaUpdate, new DeltaUpdate(payload));
  }

  /** Report one publish outcome to both the trace journal and the caller. */
  private reportPublish(outcome: FreenetPublishOutcome): void {
    trace('home', 'freenet_ws_publish', { ...outcome });
    this.onPublish?.(outcome);
  }

  /**
   * Confirm the EXACT post (not just its id) is in the state the node now
   * serves. Two valid records can share an id while differing in `handle` or
   * `sig`; if the node kept the losing body, an id-only check would report
   * `saved: true` for a post that was actually replaced. Comparing every
   * wire field is equivalent to matching the contract content digest.
   * `null` means the verification GET itself failed.
   */
  private async verifySaved(
    post: FreenetPost,
    shard: TimelineShardDefinition,
  ): Promise<boolean | null> {
    const key = this.buildKeyFor(shard.contractId);
    if (key === null) return null;
    try {
      const response = await this.enqueueGet(key);
      const parsed = parseFreenetTimelineStateDetailed(response.state);
      // Unreadable state cannot confirm the write — report `null` (unknown)
      // instead of pretending the post was lost.
      if (parsed.kind === 'invalid') return null;
      if (parsed.kind === 'ok') this.recordOccupancy(shard.label, parsed.state);
      const stored = parsed.state.posts.find(
        (item) => item.id === post.id,
      );
      if (stored === undefined) return false;
      return (
        stored.id === post.id &&
        stored.author === post.author &&
        stored.handle === post.handle &&
        stored.message === post.message &&
        stored.created_at === post.created_at &&
        stored.parent === post.parent &&
        (stored.comments_enabled === true) === (post.comments_enabled === true) &&
        stored.pubkey === post.pubkey &&
        stored.sig === post.sig
      );
    } catch {
      return null;
    }
  }

  /**
   * Confirm the exact like-set revision is in the state the node now serves
   * (LWW winner by author; comparing updated_at/version/ids avoids accepting a
   * different revision). `null` when the verification GET itself failed.
   */
  private async verifyLikeSetSaved(
    likeSet: FreenetLikeSet,
    shard: TimelineShardDefinition,
  ): Promise<boolean | null> {
    const key = this.buildKeyFor(shard.contractId);
    if (key === null) return null;
    try {
      const response = await this.enqueueGet(key);
      const parsed = parseFreenetTimelineStateDetailed(response.state);
      if (parsed.kind === 'invalid') return null;
      if (parsed.kind === 'ok') this.recordOccupancy(shard.label, parsed.state);
      const stored = parsed.state.likes.find(
        (item) => item.author === likeSet.author,
      );
      if (stored === undefined) return false;
      return (
        stored.updated_at === likeSet.updated_at &&
        stored.version === likeSet.version &&
        stored.liked_post_ids.length === likeSet.liked_post_ids.length &&
        stored.liked_post_ids.every((id, index) => id === likeSet.liked_post_ids[index])
      );
    } catch {
      return null;
    }
  }

  /**
   * Send one post delta to the resolved write shard, falling back to later
   * shards when a shard rejects the update as full (`InvalidState`). Returns
   * the shard that accepted it and the verification GET result.
   */
  private async tryUpdatePost(
    post: FreenetPost,
    api: FreenetConnection,
  ): Promise<
    | { ok: true; shard: TimelineShardOccupancy; saved: boolean | null }
    | { ok: false; reason: string }
  > {
    const rejectedInvalidState: string[] = [];
    for (const candidate of this.writeCandidates('post')) {
      const key = this.buildKeyFor(candidate.contractId);
      if (key === null) continue;
      try {
        await api.update(new UpdateRequest(key, this.deltaFor(post)));
      } catch (error) {
        if (isShardFullError(error)) {
          // The contract's InvalidState carries no reason. Mark the shard full
          // immediately only when capacity is confirmed (capacity message or
          // known occupancy at the cap); otherwise failover to the next
          // candidate and confirm AFTER another shard actually accepts the
          // same delta (below). A rejection that never failovers marks nothing.
          if (
            isShardCapacityError(error) ||
            this.shardAtCapacity(candidate, 'post')
          ) {
            this.markShardFull(candidate.label, 'post');
          } else {
            rejectedInvalidState.push(candidate.label);
          }
          continue;
        }
        return { ok: false, reason: freenetErrorReason(error) };
      }
      // A write to a non-default shard asks the node to host that shard on the
      // ring (fire-and-forget, fail-soft).
      if (candidate.label.length > 0) {
        requestTimelineContractPut(candidate.label);
      }
      const saved = await this.verifySaved(post, candidate);
      if (saved !== false) {
        for (const label of rejectedInvalidState) {
          this.markShardFull(label, 'post');
        }
      }
      return { ok: true, shard: candidate, saved };
    }
    return { ok: false, reason: 'shards-full' };
  }

  /** Like-set counterpart of `tryUpdatePost`. */
  private async tryUpdateLikeSet(
    likeSet: FreenetLikeSet,
    api: FreenetConnection,
  ): Promise<
    | { ok: true; shard: TimelineShardOccupancy; saved: boolean | null }
    | { ok: false; reason: string }
  > {
    const rejectedInvalidState: string[] = [];
    for (const candidate of this.writeCandidates('like')) {
      const key = this.buildKeyFor(candidate.contractId);
      if (key === null) continue;
      try {
        await api.update(new UpdateRequest(key, this.likeSetDeltaFor(likeSet)));
      } catch (error) {
        if (isShardFullError(error)) {
          if (
            isShardCapacityError(error) ||
            this.shardAtCapacity(candidate, 'like')
          ) {
            this.markShardFull(candidate.label, 'like');
          } else {
            rejectedInvalidState.push(candidate.label);
          }
          continue;
        }
        return { ok: false, reason: freenetErrorReason(error) };
      }
      if (candidate.label.length > 0) {
        requestTimelineContractPut(candidate.label);
      }
      const saved = await this.verifyLikeSetSaved(likeSet, candidate);
      if (saved !== false) {
        for (const label of rejectedInvalidState) {
          this.markShardFull(label, 'like');
        }
      }
      return { ok: true, shard: candidate, saved };
    }
    return { ok: false, reason: 'shards-full' };
  }

  /**
   * Publish one post as a delta. `false` means the write did not happen NOW —
   * the signed post is queued and sent as soon as the session is live.
   *
   * The queue is what makes a post published while the node is not joined (or
   * the socket is down) survive: previously the write was simply dropped and
   * the author's post never reached the P2P timeline.
   */
  async publishPost(post: FreenetPost): Promise<boolean> {
    const startedAt = Date.now();
    const api = this.api;
    if (api === null || this.key === null) {
      this.rememberPending(post);
      this.scheduleReconnect();
      this.reportPublish({
        postId: post.id,
        ok: false,
        queued: true,
        flushed: false,
        ms: Date.now() - startedAt,
        reason: 'offline',
      });
      return false;
    }
    const result = await this.tryUpdatePost(post, api);
    if (!result.ok) {
      this.rememberPending(post);
      this.scheduleReconnect();
      this.reportPublish({
        postId: post.id,
        ok: false,
        queued: true,
        flushed: false,
        ms: Date.now() - startedAt,
        reason: result.reason,
      });
      return false;
    }
    if (result.saved === false) {
      // The node acknowledged the delta but its state does not contain the
      // post (or kept a different body with the same id): keep it queued
      // rather than pretending the publish landed.
      this.rememberPending(post);
      this.scheduleReconnect();
      this.reportPublish({
        postId: post.id,
        ok: false,
        queued: true,
        flushed: false,
        ms: Date.now() - startedAt,
        reason: 'not persisted',
        saved: false,
        ...(result.shard.label.length > 0 ? { shard: result.shard.label } : {}),
      });
      return false;
    }
    this.forgetPending(post.id);
    this.reportPublish({
      postId: post.id,
      ok: true,
      queued: false,
      flushed: false,
      ms: Date.now() - startedAt,
      saved: result.saved,
      ...(result.shard.label.length > 0 ? { shard: result.shard.label } : {}),
    });
    return true;
  }

  /**
   * Publish one already-signed record WITHOUT queueing on failure. Used to
   * replay records read from a retired contract into the current one: a
   * legacy record the current contract rejects must never enter the durable
   * outbox (it would sit at the head and wedge every later post).
   */
  async publishPostNow(post: FreenetPost): Promise<boolean> {
    const startedAt = Date.now();
    const api = this.api;
    if (api === null || this.key === null) return false;
    const result = await this.tryUpdatePost(post, api);
    const ok = result.ok && result.saved !== false;
    trace('home', 'freenet_ws_publish', {
      postId: post.id,
      ok,
      queued: false,
      flushed: false,
      ms: Date.now() - startedAt,
      ...(result.ok
        ? {
            saved: result.saved,
            ...(result.shard.label.length > 0 ? { shard: result.shard.label } : {}),
          }
        : { reason: result.reason }),
    });
    return ok;
  }

  /**
   * Publish one signed like set (v3 LWW record). Best effort like `publishPost`
   * but not queued offline: the caller always holds the current full list, so
   * the next toggle produces a newer `updated_at`/`version` anyway. `false`
   * means the write did not land now.
   */
  async publishLikeSet(likeSet: FreenetLikeSet): Promise<boolean> {
    const startedAt = Date.now();
    const api = this.api;
    if (api === null || this.key === null) {
      trace('home', 'freenet_ws_publish_like_set', {
        author: likeSet.author,
        ok: false,
        ms: Date.now() - startedAt,
        reason: 'offline',
      });
      return false;
    }
    const result = await this.tryUpdateLikeSet(likeSet, api);
    trace('home', 'freenet_ws_publish_like_set', {
      author: likeSet.author,
      ok: result.ok && result.saved !== false,
      ms: Date.now() - startedAt,
      ...(result.ok
        ? {
            saved: result.saved,
            ...(result.shard.label.length > 0 ? { shard: result.shard.label } : {}),
          }
        : { reason: result.reason }),
    });
    return result.ok && result.saved !== false;
  }

  /**
   * Send every queued post on a live session, in order. Stops at the first
   * failure (the rest stay queued and the retry loop is re-armed).
   */
  private async flushPending(): Promise<void> {
    if (this.disposed || this.pendingPublishes.length === 0) return;
    const api = this.api;
    if (api === null || this.key === null) return;
    while (this.pendingPublishes.length > 0) {
      const post = this.pendingPublishes[0];
      if (post === undefined) break;
      const startedAt = Date.now();
      const result = await this.tryUpdatePost(post, api);
      if (!result.ok) {
        this.reportPublish({
          postId: post.id,
          ok: false,
          queued: true,
          flushed: true,
          ms: Date.now() - startedAt,
          reason: result.reason,
        });
        this.scheduleReconnect();
        return;
      }
      if (result.saved === false) {
        this.rememberPending(post);
        this.reportPublish({
          postId: post.id,
          ok: false,
          queued: true,
          flushed: true,
          ms: Date.now() - startedAt,
          reason: 'not persisted',
          saved: false,
          ...(result.shard.label.length > 0 ? { shard: result.shard.label } : {}),
        });
        this.scheduleReconnect();
        return;
      }
      this.forgetPending(post.id);
      this.reportPublish({
        postId: post.id,
        ok: true,
        queued: false,
        flushed: true,
        ms: Date.now() - startedAt,
        saved: result.saved,
        ...(result.shard.label.length > 0 ? { shard: result.shard.label } : {}),
      });
    }
  }

  /**
   * Stop the retry loop, the refresh loop and the wake listeners, then close
   * the socket. Safe to call repeatedly; nothing is retried after it.
   */
  disconnect(): void {
    this.disposed = true;
    this.listener = null;
    this.subscribed = false;
    this.subscribedShards.clear();
    this.cancelReconnect();
    this.detachWakeListeners();
    this.stopRefreshLoop();
    const api = this.api;
    this.api = null;
    this.key = null;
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
