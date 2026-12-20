/**
 * Freenet timeline transport — the P2P half of the Home feed.
 * ---------------------------------------------------------------------------
 * Phase 2 of `docs/FREENET_SOCIAL_TIMELINE.md`: the Home timeline reads and
 * writes a real Freenet contract through the local node's WebSocket API
 * (`ws://127.0.0.1:7509/v1/contract/command`).
 *
 * The contract (`crates/entei-freenet-contract`) stores a bare JSON array of
 * posts, newest first:
 *
 *   [{ "id": string, "author": string, "message": string, "created_at": ms }]
 *
 * and a delta is a single post object (or an array of them). `created_at` is
 * epoch **milliseconds**, matching `TimelinePost.createdAt`.
 *
 * Design rules:
 * - **Best effort, never fatal.** A missing local node is a normal state: every
 *   method resolves to an empty/false value instead of throwing, so the feed
 *   keeps working exactly as it did offline (no toasts, no error UI).
 * - **Gets are serialized.** The stdlib carries NO request id: every response on
 *   one socket is matched to the oldest outstanding request, whatever contract it
 *   was for. Two concurrent gets would therefore resolve each other's response
 *   (and a get racing a subscribe could consume its reply). One queue, one
 *   outstanding get.
 * - **Notifications are only an optimisation.** A 60 s re-GET reconciles
 *   anything a dropped update notification missed.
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
  deriveHandle,
  mergePostsById,
  mergeTimelinePosts,
  type TimelinePost,
} from './timeline-store';

/** The published timeline contract instance (see docs §6.4). */
export const FREENET_TIMELINE_CONTRACT_ID =
  '2CPEvAEPAWFLcwFEyFynbLZB741qSPnUUugjghXbQLby';

/**
 * Contract-side byte caps (`crates/entei-freenet-contract/src/lib.rs`,
 * `MAX_MESSAGE_BYTES` / `MAX_AUTHOR_BYTES`). A delta that breaks either is
 * rejected fail-closed by every replica, so the client truncates BEFORE it
 * publishes instead of discovering the rejection as a silent no-op.
 */
export const FREENET_MAX_MESSAGE_BYTES = 360;
export const FREENET_MAX_AUTHOR_BYTES = 64;

/** Default local-node WebSocket endpoint. */
export const FREENET_TIMELINE_DEFAULT_WS_URL =
  'ws://127.0.0.1:7509/v1/contract/command';

/** How long `connect()` waits for the socket's OPEN before giving up. */
export const FREENET_TIMELINE_CONNECT_TIMEOUT_MS = 5_000;

/** Reconciliation cadence for the re-GET fallback (Raven uses the same idea). */
export const FREENET_TIMELINE_REFRESH_MS = 60_000;

/** Avatar shown for a post that arrived over the network. */
export const FREENET_REMOTE_AVATAR = '/avatars/1.webp';

/** A post exactly as the contract stores it (`created_at` is epoch ms). */
export interface FreenetPost {
  id: string;
  author: string;
  message: string;
  created_at: number;
}

/**
 * The node endpoint, overridable for a non-default local port
 * (`VITE_FREENET_TIMELINE_WS_URL`). Read lazily so a test can change the
 * environment before the first client is built.
 */
export function resolveFreenetTimelineWsUrl(): string {
  const env = (
    import.meta as ImportMeta & { env?: Record<string, string | undefined> }
  ).env;
  const override = env?.VITE_FREENET_TIMELINE_WS_URL;
  return typeof override === 'string' && override.length > 0
    ? override
    : FREENET_TIMELINE_DEFAULT_WS_URL;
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

/** Validate and narrow one wire post; `null` when a required field is wrong. */
function normalizePost(value: unknown): FreenetPost | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  // Truncate to the contract's byte caps: an over-long peer post is stored as
  // its truncated form here rather than poisoning the whole feed, and the caps
  // are BYTES (Japanese text fills them sooner than Latin), so slicing by
  // character would not do.
  const author = truncateUtf8(
    typeof raw.author === 'string' ? raw.author.trim() : '',
    FREENET_MAX_AUTHOR_BYTES,
  );
  const message = truncateUtf8(
    typeof raw.message === 'string' ? raw.message : '',
    FREENET_MAX_MESSAGE_BYTES,
  );
  const createdAt = raw.created_at;
  // The blank check uses `trim()` (the contract's own rule) while the stored
  // text keeps its surrounding spaces, exactly as the author wrote it.
  if (id.length === 0 || author.length === 0 || message.trim().length === 0) {
    return null;
  }
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) {
    return null;
  }
  return { id, author, message, created_at: createdAt };
}

/**
 * Cut `value` to at most `maxBytes` UTF-8 bytes without splitting a code point
 * (a broken surrogate would be re-encoded as U+FFFD and change the post).
 */
export function truncateUtf8(value: string, maxBytes: number): string {
  if (utf8Length(value) <= maxBytes) return value;
  let out = '';
  let bytes = 0;
  // `for...of` walks code points, so an astral character (surrogate pair in
  // UTF-16, 4 bytes in UTF-8) is kept or dropped whole.
  for (const char of value) {
    const size = utf8Length(char);
    if (bytes + size > maxBytes) break;
    out += char;
    bytes += size;
  }
  return out;
}

function utf8Length(value: string): number {
  return textEncoder.encode(value).length;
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
 * Parse contract state bytes into posts. Accepts a serialized array (the state
 * shape) or a single object (the delta shape), returns `[]` for anything
 * unreadable, and drops only the individual posts whose fields are unusable —
 * one corrupt entry never discards the whole feed.
 */
export function parseFreenetState(
  bytes: number[] | Uint8Array | null | undefined,
): FreenetPost[] {
  const text = decodeBytes(bytes).trim();
  if (text.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return [];
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const posts: FreenetPost[] = [];
  for (const item of list) {
    const post = normalizePost(item);
    if (post !== null) posts.push(post);
  }
  return posts;
}

/** Wire post → the feed's post shape (handle derived, avatar defaulted). */
export function freenetPostToTimelinePost(post: FreenetPost): TimelinePost {
  return {
    id: post.id,
    authorName: post.author,
    authorHandle: deriveHandle(post.author),
    avatar: FREENET_REMOTE_AVATAR,
    message: post.message,
    createdAt: post.created_at,
  };
}

/**
 * Feed post → wire post, so a local write reaches the network unchanged.
 *
 * Truncated to the contract's byte caps: the composer limits the draft by
 * CHARACTERS (`TIMELINE_POST_MAX_LENGTH`), and 360 Japanese characters are over
 * three times the contract's 360-byte budget, so a post that passes the composer
 * would otherwise be rejected by every replica as an invalid delta and vanish
 * from the network while staying in the local feed.
 */
export function timelinePostToFreenetPost(post: TimelinePost): FreenetPost {
  return {
    id: post.id,
    author: truncateUtf8(post.authorHandle, FREENET_MAX_AUTHOR_BYTES),
    message: truncateUtf8(post.message, FREENET_MAX_MESSAGE_BYTES),
    created_at: post.createdAt,
  };
}

/**
 * The contract's winner rule, applied to feed posts.
 *
 * `crates/entei-freenet-contract` resolves two bodies claiming one id by the
 * total order `(created_at, author, message)` — a pure function of the two
 * records, so every replica picks the same winner regardless of arrival order.
 * This mirrors it exactly (`author` is the wire `authorHandle`, and the string
 * comparison is UTF-8 byte order). Using "first one wins" here instead would
 * let this client keep a body the rest of the network has already replaced.
 */
function postWins(candidate: TimelinePost, current: TimelinePost): boolean {
  if (candidate.createdAt !== current.createdAt) {
    return candidate.createdAt > current.createdAt;
  }
  const byAuthor = compareUtf8(candidate.authorHandle, current.authorHandle);
  if (byAuthor !== 0) return byAuthor > 0;
  return compareUtf8(candidate.message, current.message) > 0;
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
 * carrying only its wire fields — `author` is the derived handle and there is no
 * avatar — so a remote-wins merge would silently rewrite the reader's own post
 * from `Yosia` / their chosen avatar into `@yosia` / `/avatars/1.webp` the moment
 * the 60 s re-GET returned it. The remote copy still supplies every id this
 * device has never seen, which is the only thing it knows that local does not.
 */
export function mergeFeedPosts(
  local: readonly TimelinePost[],
  remote: readonly TimelinePost[],
): TimelinePost[] {
  return mergeTimelinePosts(mergePostsById(local, remote));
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

export interface FreenetTimelineClientOptions {
  /** WebSocket endpoint; defaults to `resolveFreenetTimelineWsUrl()`. */
  url?: string;
  /** Contract instance id; defaults to `FREENET_TIMELINE_CONTRACT_ID`. */
  contractId?: string;
}

/** Receives remote posts from the subscription (and the 60 s re-GET). */
export type FreenetPostsListener = (posts: readonly FreenetPost[]) => void;

/**
 * WebSocket client for the timeline contract.
 *
 * Every method is fail-safe: an unreachable node yields `false` / `[]`, never a
 * throw, so callers do not need try/catch around the P2P path.
 */
export class FreenetTimelineClient {
  private readonly url: string;
  private readonly contractId: string;
  private api: FreenetWsApi | null = null;
  private key: ContractKey | null = null;
  /** Resolves the pending `connect()` when the socket opens (or fails). */
  private settleOpen: ((opened: boolean) => void) | null = null;
  private connectPromise: Promise<boolean> | null = null;
  /** Tail of the serialized get queue (never rejects). */
  private getQueue: Promise<unknown> = Promise.resolve();
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private listener: FreenetPostsListener | null = null;
  private disposed = false;

  constructor(options: FreenetTimelineClientOptions = {}) {
    this.url = options.url ?? resolveFreenetTimelineWsUrl();
    this.contractId = options.contractId ?? FREENET_TIMELINE_CONTRACT_ID;
  }

  /** True once the socket is open and the contract key is built. */
  get isConnected(): boolean {
    return this.api !== null && this.key !== null;
  }

  /** The contract key handed to every request (instance and code share bytes). */
  private buildKey(): ContractKey | null {
    try {
      const bytes = ContractKey.fromInstanceId(this.contractId).bytes();
      // A single-instance contract is addressed by its instance id in both
      // slots; this is the shape the local node accepts (verified on-node).
      return new ContractKey(bytes, bytes);
    } catch {
      return null;
    }
  }

  private handler(): ResponseHandler {
    return {
      onOpen: () => {
        this.settle(true);
      },
      onClose: () => {
        // The node went away (or the port never accepted us): drop the session
        // so the next `loadState()` reports "offline" instead of hanging.
        this.api = null;
        this.settle(false);
      },
      onContractPut: () => {},
      onContractGet: () => {},
      onContractUpdate: () => {},
      onContractUpdateNotification: (notification) => {
        const extracted = extractUpdateBytes(notification.update);
        if (extracted === null) return;
        this.emit(parseFreenetState(extracted.bytes));
      },
      onContractNotFound: () => {},
      onDelegateResponse: () => {},
      onErr: () => {
        // Best effort: a host error is not surfaced to the reader.
      },
    };
  }

  private settle(opened: boolean): void {
    const settle = this.settleOpen;
    this.settleOpen = null;
    settle?.(opened);
  }

  private emit(posts: FreenetPost[]): void {
    if (posts.length === 0) return;
    this.listener?.(posts);
  }

  /**
   * Open the socket and wait for OPEN (5 s). Resolves `false` — never rejects —
   * when no local node answers, which is the ordinary offline case.
   */
  async connect(): Promise<boolean> {
    if (this.api !== null && this.key !== null) return true;
    if (this.connectPromise !== null) return this.connectPromise;
    this.connectPromise = this.open();
    return this.connectPromise;
  }

  private async open(): Promise<boolean> {
    if (this.disposed) return false;
    const key = this.buildKey();
    if (key === null) return false;

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const opened = new Promise<boolean>((resolve) => {
        this.settleOpen = resolve;
      });
      const api = new FreenetWsApi(new URL(this.url), this.handler(), '');
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(
          () => resolve(false),
          FREENET_TIMELINE_CONNECT_TIMEOUT_MS,
        );
      });
      const ok = await Promise.race([opened, timeout]);
      if (!ok || this.disposed) {
        // Release the socket we opened: a timed-out connect would otherwise
        // keep retrying in the background for the whole session.
        void api.disconnect(new DisconnectRequest()).catch(() => undefined);
        this.connectPromise = null;
        return false;
      }
      this.api = api;
      this.key = key;
      return true;
    } catch {
      this.connectPromise = null;
      return false;
    } finally {
      this.settleOpen = null;
      if (timer !== null) clearTimeout(timer);
    }
  }

  private enqueueGet(): Promise<{ state: number[] }> {
    const api = this.api;
    const key = this.key;
    if (api === null || key === null) return Promise.reject(new Error('offline'));
    const run = this.getQueue.then(() => api.get(new GetRequest(key, false)));
    // Keep the queue alive after a failed get; the caller sees the failure.
    this.getQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Current contract state as posts; `[]` when offline or unreadable. */
  async loadState(): Promise<FreenetPost[]> {
    if (!this.isConnected) return [];
    try {
      const response = await this.enqueueGet();
      return parseFreenetState(response.state);
    } catch {
      return [];
    }
  }

  /**
   * Follow the contract. `onPosts` receives whatever each update notification
   * (and the 60 s reconciliation) brought in, so the caller merges by id rather
   * than replacing the feed.
   */
  async subscribe(onPosts: FreenetPostsListener): Promise<boolean> {
    this.listener = onPosts;
    this.startRefreshLoop();
    const api = this.api;
    const key = this.key;
    if (api === null || key === null) return false;
    try {
      await api.subscribe(new SubscribeRequest(key, []));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Re-GET on a timer. Notifications can be lost (the node only forwards what
   * its peers push), so this reconciles the feed. It does **not** reconnect a
   * closed socket: an offline session stays offline until the page is
   * remounted, which keeps a node-less browser from retrying forever.
   */
  private startRefreshLoop(): void {
    if (this.refreshTimer !== null) return;
    this.refreshTimer = setInterval(() => {
      void this.loadState().then((posts) => this.emit(posts));
    }, FREENET_TIMELINE_REFRESH_MS);
  }

  /** Publish one post as a delta. `false` means the write did not happen. */
  async publishPost(post: FreenetPost): Promise<boolean> {
    const api = this.api;
    const key = this.key;
    if (api === null || key === null) return false;
    try {
      const payload = Array.from(
        new TextEncoder().encode(JSON.stringify(post)),
      );
      const update = new UpdateData(
        UpdateDataType.DeltaUpdate,
        new DeltaUpdate(payload),
      );
      await api.update(new UpdateRequest(key, update));
      return true;
    } catch {
      return false;
    }
  }

  /** Stop the refresh loop and close the socket. Safe to call repeatedly. */
  disconnect(): void {
    this.disposed = true;
    this.listener = null;
    if (this.refreshTimer !== null) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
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
